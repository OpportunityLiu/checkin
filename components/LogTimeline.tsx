import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, LoaderCircle } from 'lucide-react'
import { isUnread, timelineDays, type HistoryDay } from '@/lib/history'
import type { Run, Snapshot } from '@/lib/types'
import { errorOf, isBusy, request } from './DashboardData'
import { RunDetails, useRunDetails } from './DayLog'
import { Legend, shortDate, tones } from './HistoryCalendar'
import { useNavigation } from './Navigation'
import { ErrorNote } from './Shell'
import { useTime, useToday } from './Time'
import shared from './Dashboard.module.css'
import s from './History.module.css'

// A collapsed failure is only a preview. Acknowledge an opened run when the
// end of its actual output is visible, independently of other tasks on the day.
function ReviewEnd({ run, refresh }: { run: Run; refresh: () => Promise<void> }) {
  const end = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (error) return
    let visible = false
    let sent = false
    const check = () => {
      if (sent || !visible || document.hidden) return
      sent = true
      request('tasks/' + run.taskId + '/review', 'POST', { runIds: [run.id] })
        .then(refresh)
        .catch((e) => setError(errorOf(e)))
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      check()
    })
    observer.observe(end.current!)
    document.addEventListener('visibilitychange', check)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', check)
    }
  }, [run.id, run.taskId, refresh, error])
  return error ? (
    <ErrorNote>
      {error}
      <button className={shared.link} onClick={() => setError('')}>
        重试
      </button>
    </ErrorNote>
  ) : (
    <div ref={end} />
  )
}

function DayRail({
  days,
  today,
  active,
  jump,
}: {
  days: HistoryDay[]
  today: string
  active: string
  jump: (key: string) => void
}) {
  return (
    <nav className={s.rail} aria-label="日志日历">
      {days.map(({ key, records, tone, unread }, i) => {
        const status = tone ? records.length + ' 次运行 · ' + tones[tone] : '暂无记录'
        const pending = unread ? ' · ' + unread + ' 条失败待查看' : ''
        const label = key === today ? '今天' : Number(key.slice(5, 7)) + '/' + Number(key.slice(8))
        return (
          <button
            key={key}
            data-day={key}
            data-tone={tone}
            disabled={!records.length && key !== today}
            data-mark={i === 0 || key.endsWith('-01') || (i % 5 === 0 && i < days.length - 2)}
            aria-label={key + '，' + status + pending}
            aria-current={key === today ? 'date' : undefined}
            aria-pressed={key === active}
            onClick={() => jump(key)}
          >
            <span className={s.tickLabel}>
              <span>{label}</span>
              <span>{key === today ? '今' : key.slice(8)}</span>
            </span>
            <span className={s.tick} />
            {unread > 0 && <i className={shared.unread} data-unread aria-hidden />}
            <span aria-hidden className={s.tooltip}>
              {shortDate(key)} · {status}
              {pending}
            </span>
          </button>
        )
      })}
    </nav>
  )
}

const TimelineRow = memo(function TimelineRow({
  run,
  name,
  detail,
  error,
  retry,
  expanded,
  toggle,
  refresh,
}: {
  run: Run
  name: string
  detail?: Run
  error?: string
  retry: () => void
  expanded: boolean
  toggle: (id: number) => void
  refresh: () => Promise<void>
}) {
  const { navigate } = useNavigation()
  return (
    <RunDetails
      summary={run}
      taskName={name}
      expanded={expanded}
      onToggle={() => toggle(run.id)}
      detail={detail}
      error={error}
      retry={retry}
      onSelect={(id) => navigate('tasks/' + run.taskId + '/history/' + id)}
    >
      {isUnread(run) && detail?.endedAt && <ReviewEnd run={run} refresh={refresh} />}
    </RunDetails>
  )
})

export default function LogTimeline({
  snapshot,
  refresh,
}: {
  snapshot: Snapshot
  refresh: () => Promise<void>
}) {
  const { day, timeZone } = useTime()
  const today = useToday()
  const { rememberLogDay, logDay } = useNavigation()
  const [records, setRecords] = useState<Run[]>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [expanded, setExpanded] = useState<number[]>([])
  const toggle = useCallback((id: number) => {
    setExpanded((ids) => (ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id]))
  }, [])
  const [active, setActive] = useState(today)
  const viewport = useRef<HTMLDivElement>(null)
  const positioned = useRef(false)
  const target = useRef<number | null>(null)
  const { runs, tasks } = snapshot
  // SSE also fires for each individual log line. Only refresh the whole
  // timeline when a run changes state or the set of unread failures changes.
  const version =
    runs.map((r) => r.id + r.status + (isBusy(r) ? '' : r.logVersion)).join() +
    '/' +
    tasks.map((t) => t.id + ':' + t.unreadFailures).join()
  useEffect(() => {
    const controller = new AbortController()
    request<Run[]>('runs', 'GET', undefined, undefined, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setRecords(data)
        setError('')
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorOf(e))
      })
    return () => controller.abort()
  }, [version, today, reload])

  const days = useMemo(() => timelineDays(records ?? [], day, today), [records, day, today])
  const names = new Map(tasks.map((t) => [t.id, t.name]))
  const live = new Map(runs.filter(isBusy).map((r) => [r.id, r]))
  const opened = (records ?? []).filter((r) => expanded.includes(r.id)).map((r) => live.get(r.id) ?? r)
  const { details, errors, retry } = useRunDetails(opened)
  const ready = !!records
  function jump(key: string) {
    const node = viewport.current
    const group = node?.querySelector<HTMLElement>('[data-log-day="' + key + '"]')
    if (!node || !group) return
    node.scrollTop = group.offsetTop
    // Several short dates may share the same last scroll position.
    target.current = node.scrollTop
    setActive(key)
  }
  useLayoutEffect(() => {
    if (!ready || positioned.current) return
    positioned.current = true
    const anchor = days.find((d) => d.key === logDay && d.records.length)
    jump(anchor?.key ?? today)
  }, [ready, today, logDay, days])
  useLayoutEffect(() => {
    if (ready) rememberLogDay(active)
  }, [active, ready, rememberLogDay])
  function track() {
    const node = viewport.current!
    if (target.current === node.scrollTop) return
    target.current = null
    if (node.scrollHeight - node.scrollTop <= node.clientHeight + 1) return setActive(today)
    let key = ''
    for (const section of node.querySelectorAll<HTMLElement>('[data-log-day]')) {
      if (section.offsetTop > node.scrollTop + 2) break
      key = section.dataset.logDay!
    }
    if (key) setActive(key)
  }

  return (
    <>
      <div className={s.toolbar}>
        <h1>总日志</h1>
        <span className={s.zone}>近 30 天 · {timeZone}</span>
        <Legend label="按每个任务当天最后一次运行汇总" />
        <button className={shared.secondary} onClick={() => jump(today)} disabled={!ready}>
          <CalendarDays size={15} />
          回到今天
        </button>
      </div>
      {error && (
        <ErrorNote>
          {error}
          <button className={shared.link} onClick={() => setReload((v) => v + 1)}>
            重新加载
          </button>
        </ErrorNote>
      )}
      {!records && !error && (
        <div className={shared.loading}>
          <LoaderCircle size={20} className={shared.spin} />
          加载运行记录…
        </div>
      )}
      {records && (
        <div className={s.timeline}>
          <div
            className={s.viewport}
            ref={viewport}
            data-log-scroll
            onScroll={track}
            role="region"
            aria-label="总日志"
            tabIndex={0}
          >
            {days
              .filter((d) => d.records.length || d.key === today)
              .map((d) => (
                <section
                  key={d.key}
                  className={s.group}
                  data-log-day={d.key}
                  data-current={active === d.key}
                  aria-label={d.key}
                >
                  <header className={s.dayTitle}>
                    <h2>{shortDate(d.key)}</h2>
                    {d.key === today && <span className={s.today}>今天</span>}
                    <span>{d.records.length} 次运行</span>
                    {d.unread > 0 && <span className={s.unreadCount}>{d.unread} 条失败待查看</span>}
                  </header>
                  {!d.records.length ? (
                    <div className={s.noRuns}>今天暂无运行记录</div>
                  ) : (
                    <div className={s.terminal}>
                      {d.records.map((run) => (
                        <TimelineRow
                          key={run.id}
                          run={run}
                          name={names.get(run.taskId) ?? '任务 #' + run.taskId}
                          expanded={expanded.includes(run.id)}
                          toggle={toggle}
                          detail={details.get(run.id)}
                          error={errors.get(run.id)}
                          retry={retry}
                          refresh={refresh}
                        />
                      ))}
                    </div>
                  )}
                </section>
              ))}
          </div>
          <DayRail days={days} today={today} active={active} jump={jump} />
        </div>
      )}
    </>
  )
}
