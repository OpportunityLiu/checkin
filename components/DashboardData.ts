import { useCallback, useEffect, useRef, useState } from 'react'
import type { Run, RunState, Schedule, Snapshot, Task, TaskInput } from '@/lib/types'

export async function request<T>(
  path: string,
  method = 'GET',
  data?: unknown,
  version?: number,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch('/api/' + path, {
    method,
    signal,
    cache: 'no-store',
    headers: {
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(version === undefined ? {} : { 'If-Match': '"' + version + '"' }),
    },
    body: JSON.stringify(data),
  })
  if (response.status === 204) return undefined as T
  const body = await response.json().catch(() => null)
  if (!response.ok || body === null) throw new Error(body?.error || '服务暂时不可用，请稍后重试。')
  return body as T
}

export function errorOf(e: unknown) {
  return e instanceof Error ? e.message : '操作失败，请重试。'
}

export function useSnapshot() {
  const [state, setState] = useState<Snapshot>()
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++sequence.current
    try {
      const data = await request<Snapshot>('state?summary=1')
      if (id !== sequence.current) return
      setState(data)
      setError('')
    } catch (e) {
      if (id === sequence.current) setError(errorOf(e))
    }
  }, [])

  useEffect(() => {
    const events = new EventSource('/api/events')
    const onFocus = () => {
      void refresh()
    }
    events.onopen = events.onmessage = onFocus
    const timer = window.setInterval(() => {
      if (events.readyState !== EventSource.OPEN) void refresh()
    }, 6000)
    void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      ++sequence.current
      events.close()
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  return { state, error, refresh }
}

export function elapsed(run: Run) {
  if (!run.startedAt || !run.endedAt) return ''
  return ((run.endedAt - run.startedAt) / 1000).toFixed(1) + ' 秒'
}

export const statuses: Record<RunState, string> = {
  queued: '排队中',
  running: '运行中',
  success: '签到成功',
  already: '今日已签到',
  failed: '失败',
  cancelled: '已取消',
  login_required: '需要登录',
  manual_required: '需要人工处理',
  unconfirmed: '未确认',
}
export function isBusy(run?: Run) {
  return run?.status === 'running' || run?.status === 'queued'
}
export function isAlert(run?: Run) {
  return !!run && ['failed', 'login_required', 'manual_required', 'unconfirmed'].includes(run.status)
}
export function scheduleText(s: Schedule) {
  if (s.points.length > 2) return '每天 ' + s.points.length + ' 个时间点'
  return '每天 ' + s.points.map((p) => p.time).join('、')
}

export function togglePayload(task: Task): TaskInput {
  return {
    name: task.name,
    templateId: task.templateId,
    schedule: task.schedule,
    screenshot: task.screenshot,
    enabled: !task.enabled,
    variables: Object.fromEntries(task.variableNames.map((key) => [key, ''])),
  }
}
