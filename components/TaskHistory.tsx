import { useEffect, useState } from 'react'
import { LoaderCircle, PencilLine } from 'lucide-react'
import type { Run, Task } from '@/lib/types'
import { historyDays, isUnread } from '@/lib/history'
import { errorOf, request } from './DashboardData'
import { useTime, useToday } from './Time'
import { Dialog, ErrorNote } from './Shell'
import { useNavigation } from './Navigation'
import { RunButton } from './Dashboard'
import { HistoryCalendar } from './HistoryCalendar'
import DayLog from './DayLog'
import s from './Dashboard.module.css'

export default function TaskHistory({
  task,
  latest,
  onClose,
  selected,
  refresh,
  onRun,
  onCancel,
  waiting,
  error,
}: {
  task: Task
  latest?: Run
  onClose: () => void
  selected?: number
  refresh: () => Promise<void>
  onRun: () => void
  onCancel: (id: number) => void
  waiting: boolean
  error: string
}) {
  const { date, day } = useTime()
  const today = useToday()
  const [folded, setFolded] = useState<number[]>([])
  const [history, setHistory] = useState<Run[]>()
  const [loadError, setLoadError] = useState('')
  const { replace, navigate } = useNavigation()
  const [reload, setReload] = useState(0)
  const retry = task.enabled ? task.retry : null
  const id = latest?.id

  useEffect(() => {
    let disposed = false
    request<Run[]>('tasks/' + task.id + '/runs?summary=1')
      .then((result) => {
        if (!disposed) {
          setHistory(result)
          setLoadError('')
        }
      })
      .catch((e) => {
        if (!disposed) setLoadError(errorOf(e))
      })
    return () => {
      disposed = true
    }
  }, [task.id, task.unreadFailures, id, latest?.status, retry?.runId, reload])

  const records = (history ?? []).filter((r) => r.taskId === task.id && r.id !== id)
  if (latest) records.push(latest)
  records.sort((a, b) => b.id - a.id)
  const days = historyDays(records, day, today)
  const run = selected ? records.find((r) => r.id === selected) : records[0]
  const current = run && days.find((d) => d.key === day(run.createdAt))
  const select = (runId: number) => {
    setFolded((ids) => ids.filter((id) => id !== runId))
    replace(`tasks/${task.id}/history/${runId}`)
  }
  const showUnread = () => {
    const target = records.find(isUnread)
    if (!target) return
    select(target.id)
    if (target.id === selected)
      document.querySelector('[data-selected="true"] [data-result]')?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <Dialog title={task.name} onClose={onClose} wide>
      <div className={s.historyBody}>
        <div className={s.historyTools}>
          <h2>运行记录</h2>
          <button className={s.secondary} onClick={() => navigate(`tasks/${task.id}/edit`)}>
            <PencilLine size={15} />
            编辑任务
          </button>
          <RunButton run={latest} waiting={waiting} onRun={onRun} onCancel={onCancel} />
        </div>
        {retry && (
          <div className={s.retryNotice}>
            <span>
              #{retry.runId} 失败 · 第 {retry.attempt} 次自动重试 {date(retry.at)}
            </span>
            <button className={s.link} disabled={waiting} onClick={() => onCancel(retry.runId)}>
              取消重试
            </button>
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
        {loadError && (
          <ErrorNote>
            {loadError}
            <button className={s.link} onClick={() => setReload((r) => r + 1)}>
              重试
            </button>
          </ErrorNote>
        )}
        <HistoryCalendar
          days={days}
          today={today}
          selected={current?.key}
          onSelect={select}
          onUnread={showUnread}
        />
        {!history && !loadError && !run && <LoaderCircle className={s.spin} aria-label="加载中" size={20} />}
        {history && !run && (
          <p className={s.noMatch}>
            {selected ? '这条运行记录已过期或不存在。' : '还没有运行记录'}
            {selected && (
              <button className={s.link} onClick={() => replace(`tasks/${task.id}/history`)}>
                查看最新记录
              </button>
            )}
          </p>
        )}
        {current && history && (
          <DayLog
            key={current.key}
            day={current}
            selected={selected}
            folded={folded}
            onToggle={(id) =>
              setFolded((ids) => (ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id]))
            }
            onSelect={select}
            refresh={refresh}
            historyReady={!loadError && records.filter(isUnread).length === task.unreadFailures}
            reloadHistory={() => setReload((r) => r + 1)}
          />
        )}
      </div>
    </Dialog>
  )
}
