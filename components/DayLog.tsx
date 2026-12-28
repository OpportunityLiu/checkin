import { memo, useEffect, useRef, useState } from 'react'
import { CornerUpLeft, Download, ImageIcon, LoaderCircle } from 'lucide-react'
import type { Run } from '@/lib/types'
import { isUnread, type HistoryDay } from '@/lib/history'
import { elapsed, errorOf, isBusy, request } from './DashboardData'
import { shortDate } from './HistoryCalendar'
import { useTime } from './Time'
import { ErrorNote, Status } from './Shell'
import shared from './Dashboard.module.css'
import s from './History.module.css'

function triggerLabel(run: Run) {
  if (run.trigger === 'retry') return '重试 ' + run.retryAttempt
  if (run.trigger === 'login') return '登录'
  if (run.trigger === 'manual') return '手动'
  return '定时'
}

// Keep the most recent completed read visible while new log lines arrive.
const LogOutput = memo(function LogOutput({ run }: { run: Run }) {
  const { clock } = useTime()
  return (
    <div className={s.lines}>
      {!run.logs.length && <span>{isBusy(run) ? '等待日志…' : '无日志输出'}</span>}
      {run.logs.map((line, i) => (
        <div key={i}>
          <time>{clock(line.at)}</time>
          <span>{line.message}</span>
        </div>
      ))}
    </div>
  )
})

function RunDetails({
  summary,
  detail,
  error,
  retry,
  selected,
  onSelect,
}: {
  summary: Run
  detail?: Run
  error?: string
  retry: () => void
  selected: boolean
  onSelect: (id: number) => void
}) {
  const { date } = useTime()
  const [showImage, setShowImage] = useState(false)
  const run = detail?.endedAt ? detail : summary
  const { id, retryOf } = run
  const info = [
    triggerLabel(run),
    date(run.startedAt ?? run.createdAt),
    elapsed(run),
    detail && detail.logs.length + ' 条日志',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <article data-run-id={id} className={s.run} aria-label={'运行记录 #' + id} data-selected={selected}>
      <div className={s.result} data-result>
        <span className={s.outcome}>
          {isUnread(summary) && <i className={shared.unread} data-unread title="失败待查看" />}
          <Status run={run} />
        </span>
        <span className={s.message}>{run.message}</span>
        <span className={s.actions}>
          <button title={info} aria-label={'定位运行记录 #' + id} onClick={() => onSelect(id)}>
            <span>{triggerLabel(run)}</span> #{id}
          </button>
          {retryOf != null && (
            <button
              title="查看上一次失败的运行记录"
              aria-label={'查看来源 #' + retryOf}
              onClick={() => onSelect(retryOf)}
            >
              <CornerUpLeft size={14} />
            </button>
          )}
          {run.screenshot && (
            <button
              title={showImage ? '收起失败截图' : '查看失败截图'}
              aria-expanded={showImage}
              onClick={() => setShowImage((v) => !v)}
            >
              <ImageIcon size={15} />
            </button>
          )}
          <a href={'/api/runs/' + id + '/logs'} download title="下载日志" aria-label={'下载日志 #' + id}>
            <Download size={15} />
          </a>
        </span>
      </div>
      {detail && <LogOutput run={detail} />}
      {error ? (
        <ErrorNote>
          {error}
          <button className={shared.link} onClick={retry}>
            重新加载
          </button>
        </ErrorNote>
      ) : (
        !detail && <LoaderCircle className={shared.spin} aria-label="加载日志" size={16} />
      )}
      {showImage && (
        <a className={s.image} href={'/api/runs/' + id + '/screenshot'} rel="noreferrer" target="_blank">
          <img src={'/api/runs/' + id + '/screenshot'} alt="本次运行失败时的截图" />
        </a>
      )}
    </article>
  )
}

function current(detail: Run | undefined, summary: Run) {
  return (
    detail &&
    (detail.endedAt || detail.status === summary.status || summary.status === 'queued') &&
    (detail.logVersion ?? 0) >= (summary.logVersion ?? 0)
  )
}

// The component is keyed by calendar day. Bound parallel reads, abort them on
// date changes, and coalesce live updates instead of restarting a large download.
function useDayLogs(records: Run[]) {
  const [details, setDetails] = useState(() => new Map<number, Run>())
  const [errors, setErrors] = useState(() => new Map<number, string>())
  const active = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  useEffect(() => {
    if (active.current) return
    const batch = records.filter((r) => !errors.has(r.id) && !current(details.get(r.id), r)).slice(0, 6)
    if (!batch.length) return
    const controller = new AbortController()
    active.current = controller
    Promise.allSettled(
      batch.map((r) => request<Run>('runs/' + r.id, 'GET', undefined, undefined, controller.signal)),
    ).then((results) => {
      if (controller.signal.aborted) return
      active.current = null
      const next = new Map(details)
      const failed = new Map<number, string>()
      for (const [i, result] of results.entries()) {
        if (result.status === 'fulfilled') next.set(result.value.id, result.value)
        else failed.set(batch[i].id, errorOf(result.reason))
      }
      if (failed.size) setErrors((prior) => new Map([...prior, ...failed]))
      setDetails(next)
    })
  }, [records, details, errors])
  return {
    details,
    errors,
    retry: () => setErrors(new Map()),
    ready: records.every((r) => current(details.get(r.id), r)),
  }
}

export default function DayLog({
  day,
  selected,
  onSelect,
  refresh,
  historyReady,
  reloadHistory,
}: {
  day: HistoryDay
  selected?: number
  onSelect: (id: number) => void
  refresh: () => Promise<void>
  historyReady: boolean
  reloadHistory: () => void
}) {
  const { timeZone } = useTime()
  const { records } = day
  const { details, errors, retry, ready } = useDayLogs(records)
  const section = useRef<HTMLElement>(null)
  const located = useRef<number | undefined>(undefined)
  const [reviewError, setReviewError] = useState('')
  const taskId = records[0].taskId
  const failures =
    ready && historyReady
      ? records
          .filter(isUnread)
          .map((r) => r.id)
          .join(',')
      : ''

  useEffect(() => {
    // Live log updates must not pull the reader back to the selected row.
    if (!selected) located.current = undefined
    if (!selected || !ready || located.current === selected) return
    located.current = selected
    section.current
      ?.querySelector('[data-selected="true"] [data-result]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [selected, ready])

  useEffect(() => {
    if (!failures || reviewError) return
    const drawer = section.current?.closest('dialog')
    if (!drawer) return
    let sent = false
    // Test the actual scroll boundary after layout, including short days where
    // all the content already fits. Never acknowledge a placeholder or hidden tab.
    const check = () => {
      if (
        sent ||
        !drawer.open ||
        document.hidden ||
        drawer.scrollHeight - drawer.scrollTop > drawer.clientHeight + 1
      )
        return
      sent = true
      request('tasks/' + taskId + '/review', 'POST', { runIds: failures.split(',').map(Number) })
        .then(refresh)
        .catch((e) => setReviewError(errorOf(e)))
    }
    const resize = new ResizeObserver(check)
    resize.observe(drawer)
    resize.observe(section.current!)
    drawer.addEventListener('scroll', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      resize.disconnect()
      drawer.removeEventListener('scroll', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [failures, taskId, refresh, reviewError])

  return (
    <section className={s.dayLog} ref={section} aria-label="执行日志">
      <div className={s.heading}>
        <h3>{shortDate(day.key)} · 执行日志</h3>
        <span>{records.length} 次运行</span>
        <span>{timeZone}</span>
      </div>
      <div className={s.terminal}>
        {records.map((run) => (
          <RunDetails
            key={run.id}
            summary={run}
            detail={details.get(run.id)}
            error={errors.get(run.id)}
            retry={() => {
              reloadHistory()
              retry()
            }}
            selected={selected === run.id}
            onSelect={onSelect}
          />
        ))}
      </div>
      {reviewError && (
        <ErrorNote>
          {reviewError}
          <button className={shared.link} onClick={() => setReviewError('')}>
            重试
          </button>
        </ErrorNote>
      )}
    </section>
  )
}
