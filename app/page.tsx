'use client'

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { LoaderCircle } from 'lucide-react'
import type { Run, Snapshot, Task, TaskInput, Template, TemplateInput } from '@/lib/types'
import { ErrorNote, Header } from '@/components/Shell'
import { NavigationProvider, useNavigation } from '@/components/Navigation'
import { TimeProvider } from '@/components/Time'
import { routeTitle, type Route } from '@/components/Routes'
import { TaskTable, TemplateTable } from '@/components/Dashboard'
import { errorOf, isBusy, request, togglePayload, useSnapshot } from '@/components/DashboardData'
import TaskForm from '@/components/TaskForm'
import TaskHistory from '@/components/TaskHistory'
import LogTimeline from '@/components/LogTimeline'
import LoginDialog, { rememberLogin, resumeLogin, type LoginSession } from '@/components/LoginDialog'
import s from '@/components/Dashboard.module.css'

const TemplateEditor = dynamic(() => import('@/components/TemplateEditor'), {
  ssr: false,
  loading: () => <div className={s.loading}>正在加载编辑器…</div>,
})

export default function Page() {
  return (
    <NavigationProvider>
      <Dashboard />
    </NavigationProvider>
  )
}

function useRouteSource({ view, path }: Route, state?: Snapshot) {
  // Keep the original If-Match version through SSE updates and deletions until the editor closes.
  const [pinned, setPinned] = useState<{ path: string; task?: Task; template?: Template }>()
  if (pinned?.path === path) return { ...pinned, missing: false }

  const taskId = 'taskId' in view ? view.taskId : undefined
  const templateId = 'templateId' in view ? view.templateId : undefined
  const task = taskId ? state?.tasks.find((t) => t.id === taskId) : undefined
  const template = templateId ? state?.templates.find((t) => t.id === templateId) : undefined
  const missing = (!!taskId && !task) || (!!templateId && !template)
  if (state && !missing && (view.kind === 'form' || view.kind === 'editor')) {
    setPinned({ path, task, template })
  } else if (pinned) {
    setPinned(undefined)
  }
  return { task, template, missing }
}

function Dashboard() {
  const { route, navigate, replace, close, finishTask } = useNavigation()
  const { view, tab, path } = route
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const pending = useRef(false)
  const { state, error: loadError, refresh } = useSnapshot()
  const [session, setSession] = useState<LoginSession | null>()
  const latest = new Map<number, Run>()
  state?.runs.forEach((r) => {
    const current = latest.get(r.taskId)
    if (!current || current.id < r.id) latest.set(r.taskId, r)
  })

  const { task, template, missing: missingSource } = useRouteSource(route, state)
  const loginRun = session && latest.get(session.run.taskId)
  const activeLogin =
    session &&
    (!loginRun || loginRun.id < session.run.id || (loginRun.id === session.run.id && isBusy(loginRun)))
      ? session.run.taskId
      : undefined
  const showLogin = view.kind === 'login' && session?.run.taskId === view.taskId
  const operatedTask = session && state?.tasks.find((t) => t.id === session.run.taskId)

  useEffect(() => {
    if (!state) return
    if (session === undefined) setSession(resumeLogin(state.runs) ?? null)
    else if (session && !showLogin && !activeLogin) {
      rememberLogin()
      setSession(null)
    }
  }, [state, session, activeLogin, showLogin])

  useEffect(() => setError(''), [path])
  const missingLogin = view.kind === 'login' && session !== undefined && !showLogin
  const missing = !!state && (missingSource || missingLogin)
  const ready = !!state && !missing
  const editing = view.kind === 'editor' && ready
  const title = routeTitle(route, ready)
  const name = task?.name ?? template?.name

  async function perform(action: () => Promise<unknown>) {
    if (pending.current) return
    pending.current = true
    setWaiting(true)
    setError('')
    try {
      await action()
      await refresh()
    } catch (e) {
      setError(errorOf(e))
    } finally {
      pending.current = false
      setWaiting(false)
    }
  }

  function run(task: Task) {
    void perform(async () => {
      const from = location.hash
      await request('tasks/' + task.id + '/run', 'POST')
      if (location.hash !== from) return
      const history = `tasks/${task.id}/history`
      if (view.kind === 'history') replace(history)
      else navigate(history)
    })
  }
  function cancel(id: number) {
    void perform(() => request('runs/' + id + '/cancel', 'POST'))
  }
  function login(task: Task) {
    const path = `tasks/${task.id}/login`
    if (activeLogin === task.id) return navigate(path)
    if (activeLogin) return
    void perform(async () => {
      const from = location.hash
      const next = await request<LoginSession>(`tasks/${task.id}/login`, 'POST')
      rememberLogin(next)
      setSession(next)
      if (from === location.hash) navigate(path)
    })
  }

  async function saveTemplate(data: TemplateInput) {
    if (view.kind !== 'editor') return
    if (template && !view.duplicate)
      await request('templates/' + template.id, 'PUT', data, template.updatedAt)
    else await request('templates', 'POST', data)
    await refresh()
    close(true)
  }

  async function saveTask(data: TaskInput, start: boolean) {
    const saved = task
      ? await request<Task>('tasks/' + task.id, 'PUT', data, task.updatedAt)
      : await request<Task>('tasks', 'POST', data)
    await refresh()
    if (start) {
      finishTask(`tasks/${saved.id}/history`)
      void perform(() => request('tasks/' + saved.id + '/run', 'POST'))
    } else if (tab === 'templates') replace('tasks')
    else close(true)
  }

  return (
    <TimeProvider timeZone={state?.timeZone}>
      <title>{[name, title, 'Checkin'].filter(Boolean).join(' · ')}</title>
      <Header tab={tab} editing={editing ? title : undefined} online={state?.workerOnline} />
      {editing ? (
        <TemplateEditor
          key={path}
          title={title}
          initial={
            view.duplicate && template
              ? { ...template, name: template.name.slice(0, 77).toWellFormed() + ' 副本' }
              : template
          }
          onSave={saveTemplate}
          onCancel={() => close()}
        />
      ) : (
        <main className={s.main} data-logs={tab === 'logs'}>
          {missing && (
            <ErrorNote>
              {view.kind === 'login' ? '此标签页没有可恢复的手动操作窗口。' : '该任务或模板已不存在。'}
              <button className={s.link} onClick={() => replace(tab)}>
                返回列表
              </button>
            </ErrorNote>
          )}
          {(loadError || error) && (
            <ErrorNote>
              {loadError || error}
              <button
                className={s.link}
                onClick={() => {
                  setError('')
                  void refresh()
                }}
              >
                刷新
              </button>
            </ErrorNote>
          )}
          {!state && !loadError && (
            <div className={s.loading}>
              <LoaderCircle size={22} className={s.spin} />
              加载中…
            </div>
          )}
          {state &&
            (tab === 'logs' ? (
              <LogTimeline snapshot={state} refresh={refresh} />
            ) : tab === 'tasks' ? (
              <TaskTable
                snapshot={state}
                latest={latest}
                waiting={waiting}
                onRun={run}
                onLogin={login}
                loginTaskId={activeLogin}
                onCancel={cancel}
                onToggle={(task) =>
                  void perform(() => request('tasks/' + task.id, 'PUT', togglePayload(task), task.updatedAt))
                }
              />
            ) : (
              <TemplateTable
                snapshot={state}
                onDelete={(template) => {
                  if (window.confirm('确定删除模板「' + template.name + '」？'))
                    void perform(() =>
                      request('templates/' + template.id, 'DELETE', undefined, template.updatedAt),
                    )
                }}
              />
            ))}
        </main>
      )}
      {view.kind === 'form' && ready && (
        <TaskForm
          key={path}
          task={task}
          templates={state.templates}
          templateId={view.templateId}
          busy={!!task && isBusy(latest.get(task.id))}
          onClose={() => close()}
          onSave={saveTask}
          onClearProfile={(task) =>
            request('tasks/' + task.id + '/profile', 'DELETE', undefined, task.updatedAt)
          }
          onDelete={async (task) => {
            await request('tasks/' + task.id, 'DELETE', undefined, task.updatedAt)
            finishTask('tasks')
            await refresh()
          }}
        />
      )}
      {session && operatedTask && (
        <LoginDialog
          key={session.run.id}
          visible={showLogin}
          session={session}
          latest={latest.get(operatedTask.id)}
          name={operatedTask.name}
          template={state?.templates.find((t) => t.id === operatedTask.templateId)}
          refresh={refresh}
          loadError={loadError}
          onClose={() => close()}
        />
      )}
      {view.kind === 'history' && task && (
        <TaskHistory
          key={task.id}
          task={task}
          selected={view.runId}
          latest={latest.get(task.id)}
          refresh={refresh}
          onClose={() => close()}
          onRun={() => run(task)}
          onCancel={cancel}
          waiting={waiting}
          error={error || loadError}
        />
      )}
    </TimeProvider>
  )
}
