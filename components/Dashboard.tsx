import { NavLink, useNavigation } from './Navigation'
import { filters } from './Routes'
import {
  AlarmClock,
  ArrowUpRight,
  CircleAlert,
  CirclePlay,
  Clock3,
  CodeXml,
  Copy,
  History,
  ListChecks,
  LoaderCircle,
  LogIn,
  PencilLine,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import type { Run, Snapshot, Task, Template } from '@/lib/types'
import { isAlert, isBusy, scheduleText } from './DashboardData'
import { useTime } from './Time'
import { EmptyArt, Status } from './Shell'
import s from './Dashboard.module.css'

function SearchBox({
  value,
  onChange,
  label,
}: {
  value: string
  onChange: (v: string) => void
  label: string
}) {
  return (
    <div className={s.search}>
      <Search size={16} />
      <input
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && (
        <button className={s.icon} aria-label="清空搜索" onClick={() => onChange('')}>
          <X size={15} />
        </button>
      )}
    </div>
  )
}

function EmptyState({ needTemplate, onCreate }: { needTemplate: boolean; onCreate: () => void }) {
  return (
    <div className={s.empty}>
      <EmptyArt template={needTemplate} />
      <h2>{needTemplate ? '从第一个模板开始' : '还没有签到任务'}</h2>
      <p>
        {needTemplate
          ? '在模板中编写签到脚本，再为不同账号分别创建任务。'
          : '选择已有模板，设置任务变量和运行时间。'}
      </p>
      <button className={s.primary} onClick={onCreate}>
        <Plus size={17} />
        {needTemplate ? '新建模板' : '新建任务'}
      </button>
    </div>
  )
}

export function RunButton({
  run,
  waiting,
  onRun,
  onCancel,
}: {
  run?: Run
  waiting?: boolean
  onRun: () => void
  onCancel: (id: number) => void
}) {
  const busy = isBusy(run)
  const disabled = waiting || (busy && run?.cancelRequested)
  const Icon = disabled ? LoaderCircle : busy ? Square : Play
  return (
    <button
      className={s.runBtn}
      disabled={disabled}
      onClick={() => (busy && run ? onCancel(run.id) : onRun())}
    >
      <Icon size={14} className={disabled ? s.spin : undefined} />
      {busy ? (run?.cancelRequested ? '取消中' : '取消') : '运行'}
    </button>
  )
}

function nextRun({ name, enabled, nextAt, retry }: Task) {
  if (!enabled) return null
  if (retry && (nextAt == null || retry.at < nextAt)) return { name, at: retry.at, retry }
  return nextAt == null ? null : { name, at: nextAt, retry: null }
}

export function TaskTable({
  snapshot,
  latest,
  waiting,
  onToggle,
  onRun,
  onLogin,
  loginTaskId,
  onCancel,
}: {
  snapshot: Snapshot
  latest: Map<number, Run>
  waiting: boolean
  onToggle: (task: Task) => void
  onRun: (task: Task) => void
  onLogin: (task: Task) => void
  loginTaskId?: number
  onCancel: (id: number) => void
}) {
  const { templates, tasks } = snapshot
  const { date, timeZone } = useTime()
  const {
    route: { filter, query },
    updateList,
    navigate,
  } = useNavigation()
  const onCreate = () => navigate('tasks/new')
  const names = new Map(templates.map((t) => [t.id, t.name]))
  const needle = query.trim().toLowerCase()
  const needsAttention = (task: Task) => task.unreadFailures > 0 || isAlert(latest.get(task.id))
  const visible = tasks.filter(
    (t) =>
      (filter === 'all' || (filter === 'alert' ? needsAttention(t) : t.enabled === (filter === 'active'))) &&
      [t.name, names.get(t.templateId)].some((name) => name?.toLowerCase().includes(needle)),
  )
  const next = tasks
    .map(nextRun)
    .filter((n) => n !== null)
    .sort((a, b) => a.at - b.at)[0]
  const alerts = tasks.filter(needsAttention).length
  const active = tasks.filter((t) => isBusy(latest.get(t.id))).length

  return (
    <>
      <div className={s.pageTitle}>
        <h1>签到任务</h1>
        {!!tasks.length && (
          <button className={s.primary} onClick={onCreate}>
            <Plus size={17} />
            新建任务
          </button>
        )}
      </div>
      <div className={s.metrics}>
        <div>
          <ListChecks />
          <span>全部任务</span>
          <strong>{tasks.length}</strong>
        </div>
        <div>
          <CirclePlay />
          <span>运行与排队</span>
          <strong>{active}</strong>
        </div>
        <div data-warn={alerts > 0}>
          <CircleAlert />
          <span>待处理</span>
          <strong>{alerts}</strong>
        </div>
        <div title={next?.name}>
          <AlarmClock />
          <span>
            下次运行 · {next?.retry && '重试 · '}
            {timeZone}
          </span>
          <strong className={s.next}>{next ? date(next.at) : '—'}</strong>
        </div>
      </div>
      {!tasks.length ? (
        <EmptyState
          needTemplate={!templates.length}
          onCreate={templates.length ? onCreate : () => navigate('templates/new')}
        />
      ) : (
        <section className={s.panel} aria-label="任务列表">
          <div className={s.toolbar}>
            <div className={s.tabs}>
              {(Object.keys(filters) as (keyof typeof filters)[]).map((k) => (
                <button key={k} aria-pressed={filter === k} onClick={() => updateList({ filter: k })}>
                  {filters[k]}
                </button>
              ))}
            </div>
            <SearchBox label="搜索任务或模板" value={query} onChange={(query) => updateList({ query })} />
          </div>
          {!visible.length ? (
            <div className={s.noMatch}>未找到符合条件的任务</div>
          ) : (
            <table className={`${s.table} ${s.tasks}`}>
              <thead>
                <tr>
                  <th>任务 / 模板</th>
                  <th>执行计划</th>
                  <th>最近运行</th>
                  <th>启用</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((task) => {
                  const run = latest.get(task.id)
                  const upcoming = nextRun(task)
                  return (
                    <tr key={task.id}>
                      <td>
                        <NavLink className={s.name} to={`tasks/${task.id}/history`} title={task.name}>
                          {task.name}
                        </NavLink>
                        <small>{names.get(task.templateId)}</small>
                      </td>
                      <td data-label="执行计划">
                        <span title={'基准时间 ' + task.schedule.points.map((p) => p.time).join('、')}>
                          {scheduleText(task.schedule)}
                        </span>
                        {upcoming && (
                          <small className={s.upcoming}>
                            {upcoming.retry ? `第 ${upcoming.retry.attempt} 次重试` : '下次'}{' '}
                            <span>{date(upcoming.at)}</span>
                          </small>
                        )}
                      </td>
                      <td data-label="最近运行">
                        <Status run={run} />
                        {run && <small>{date(run.startedAt ?? run.createdAt)}</small>}
                      </td>
                      <td data-label="调度">
                        <button
                          className={s.toggle}
                          role="switch"
                          aria-checked={task.enabled}
                          aria-label={task.name + ' 定时调度'}
                          title={task.enabled ? '暂停调度' : '启用调度'}
                          disabled={waiting || isBusy(run)}
                          onClick={() => onToggle(task)}
                        />
                      </td>
                      <td>
                        <div className={s.actions}>
                          <RunButton
                            run={run}
                            waiting={waiting}
                            onRun={() => onRun(task)}
                            onCancel={onCancel}
                          />
                          <button
                            className={`${s.secondary} ${s.loginBtn}`}
                            aria-label={task.id === loginTaskId ? '返回操作' : '手动操作'}
                            title={
                              loginTaskId && task.id !== loginTaskId
                                ? '请先结束当前标签页中的手动操作'
                                : '打开任务浏览器，登录或调试脚本'
                            }
                            disabled={
                              waiting ||
                              ((!!loginTaskId || isBusy(run)) && task.id !== loginTaskId) ||
                              !snapshot.workerOnline
                            }
                            onClick={() => onLogin(task)}
                          >
                            <LogIn size={15} />
                            {task.id === loginTaskId ? '返回操作' : '手动操作'}
                          </button>
                          <button
                            className={`${s.icon} ${s.historyButton}`}
                            title={
                              task.unreadFailures
                                ? `运行记录 · ${task.unreadFailures} 条失败待查看`
                                : '运行记录'
                            }
                            aria-label="运行记录"
                            aria-description={
                              task.unreadFailures ? `${task.unreadFailures} 条失败待查看` : undefined
                            }
                            onClick={() => navigate(`tasks/${task.id}/history`)}
                          >
                            <History size={17} />
                            {task.unreadFailures > 0 && <i className={s.unread} data-unread aria-hidden />}
                          </button>
                          <button
                            className={s.icon}
                            title="编辑任务"
                            aria-label="编辑任务"
                            onClick={() => navigate(`tasks/${task.id}/edit`)}
                          >
                            <PencilLine size={17} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </section>
      )}
    </>
  )
}

export function TemplateTable({
  snapshot,
  onDelete,
}: {
  snapshot: Snapshot
  onDelete: (template: Template) => void
}) {
  const { date, timeZone } = useTime()
  const updatedLabel = '更新时间 · ' + timeZone
  const {
    route: { query },
    updateList,
    navigate,
  } = useNavigation()
  const templates = snapshot.templates.filter((t) =>
    [t.name, t.url].some((v) => v.toLowerCase().includes(query.trim().toLowerCase())),
  )
  return (
    <>
      <div className={s.pageTitle}>
        <h1>签到模板</h1>
        {!!snapshot.templates.length && (
          <button className={s.primary} onClick={() => navigate('templates/new')}>
            <Plus size={17} />
            新建模板
          </button>
        )}
      </div>
      {!snapshot.templates.length ? (
        <EmptyState needTemplate onCreate={() => navigate('templates/new')} />
      ) : (
        <section className={s.panel} aria-label="模板列表">
          <div className={s.toolbar}>
            <h2>
              全部模板 <span>{snapshot.templates.length}</span>
            </h2>
            <SearchBox label="搜索模板或网址" value={query} onChange={(query) => updateList({ query })} />
          </div>
          {!templates.length ? (
            <div className={s.noMatch}>未找到符合条件的模板</div>
          ) : (
            <table className={s.table}>
              <thead>
                <tr>
                  <th>模板 / 入口网址</th>
                  <th>关联任务</th>
                  <th>{updatedLabel}</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {templates.map((t) => {
                  const used = snapshot.tasks.filter((task) => task.templateId === t.id).length
                  return (
                    <tr key={t.id}>
                      <td>
                        <div className={s.template}>
                          <CodeXml size={18} />
                          <div>
                            <NavLink className={s.name} title={t.name} to={`templates/${t.id}/edit`}>
                              {t.name}
                            </NavLink>
                            <small title={t.url}>{t.url}</small>
                          </div>
                        </div>
                      </td>
                      <td data-label="关联任务">{used} 个任务</td>
                      <td data-label={updatedLabel}>
                        <span className={s.inline}>
                          <Clock3 size={14} />
                          {date(t.updatedAt)}
                        </span>
                      </td>
                      <td>
                        <div className={s.actions}>
                          <button
                            className={s.runBtn}
                            onClick={() => navigate(`templates/${t.id}/tasks/new`)}
                          >
                            <ArrowUpRight size={15} />
                            新建任务
                          </button>
                          <button
                            className={s.icon}
                            title="编辑模板"
                            aria-label="编辑模板"
                            onClick={() => navigate(`templates/${t.id}/edit`)}
                          >
                            <PencilLine size={17} />
                          </button>
                          <button
                            className={s.icon}
                            title="复制模板"
                            aria-label="复制模板"
                            onClick={() => navigate(`templates/${t.id}/copy`)}
                          >
                            <Copy size={17} />
                          </button>
                          <button
                            className={s.icon}
                            title={used ? '请先删除关联任务' : '删除模板'}
                            aria-label="删除模板"
                            disabled={!!used}
                            onClick={() => onDelete(t)}
                          >
                            <Trash2 size={17} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </section>
      )}
    </>
  )
}
