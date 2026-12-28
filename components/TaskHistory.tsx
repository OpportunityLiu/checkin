import { memo, useEffect, useRef, useState } from 'react'
import { Download, ImageIcon, LoaderCircle, PencilLine } from 'lucide-react'
import type { Run, Task } from '@/lib/types'
import { elapsed, errorOf, isBusy, request } from './DashboardData'
import { useTime } from './Time'
import { Dialog, ErrorNote, Status } from './Shell'
import { useNavigation } from './Navigation'
import { RunButton } from './Dashboard'
import s from './Dashboard.module.css'

function triggerLabel(run: Run) {
  if (run.trigger === 'retry') return `第 ${run.retryAttempt} 次自动重试`
  if (run.trigger === 'login') return '手动登录'
  if (run.trigger === 'manual') return '手动运行'
  return '定时运行'
}

// Other tasks may be emitting events while the user reads a long log.
const LogOutput = memo(function LogOutput({ run }: { run: Run }) {
  const { clock } = useTime()
  return (
    <div className={s.terminal}>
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

function RunDetails({ summary }: { summary: Run }) {
  const { clock } = useTime()
  const { replace } = useNavigation()
  const { id, status, logVersion } = summary
  const [detail, setDetail] = useState<Run>()
  const [loadError, setLoadError] = useState('')
  const [showImage, setShowImage] = useState(false)
  const refresh = useRef(() => {})

  useEffect(() => {
    let disposed = false
    let loading = false
    let pending = false
    // A large log may take longer to load than the interval between updates.
    // Finish the current read, then catch up with a single request.
    refresh.current = async () => {
      pending = true
      if (loading) return
      loading = true
      do {
        pending = false
        try {
          const result = await request<Run>('runs/' + id)
          if (disposed) return
          setDetail(result)
          setLoadError('')
        } catch (e) {
          if (disposed) return
          setLoadError(errorOf(e))
        }
      } while (pending)
      loading = false
    }
    return () => {
      disposed = true
    }
  }, [id])

  useEffect(() => {
    refresh.current()
  }, [id, status, logVersion])

  const run = detail?.endedAt ? detail : summary
  return (
    <>
      <div className={s.summary} aria-live="polite">
        <div className={s.summaryTop}>
          <Status run={run} />
          {run.trigger === 'retry' && run.retryOf != null && (
            <button
              className={s.link}
              title="查看上一次失败的运行记录"
              onClick={() => replace(`tasks/${run.taskId}/history/${run.retryOf}`)}
            >
              来源 #{run.retryOf}
            </button>
          )}
          {run.startedAt && <span>{clock(run.startedAt)} 开始</span>}
          {run.endedAt && <span>{elapsed(run)}</span>}
        </div>
        {run.message && <div className={s.result}>{run.message}</div>}
      </div>
      <div className={s.logHeader}>
        <h3>执行日志</h3>
        {detail && <span>{detail.logs.length} 条</span>}
        <a className={s.link} href={'/api/runs/' + id + '/logs'} download>
          <Download size={15} />
          下载日志
        </a>
      </div>
      {loadError && (
        <ErrorNote>
          {loadError}
          <button className={s.link} onClick={() => refresh.current()}>
            重试
          </button>
        </ErrorNote>
      )}
      {!detail && !loadError && <LoaderCircle className={s.spin} aria-label="加载日志" size={20} />}
      {detail && <LogOutput run={detail} />}
      {run.screenshot && (
        <>
          <button className={s.secondary} onClick={() => setShowImage((v) => !v)}>
            <ImageIcon size={16} />
            {showImage ? '收起失败截图' : '查看失败截图'}
          </button>
          {showImage && (
            <a href={'/api/runs/' + id + '/screenshot'} rel="noreferrer" target="_blank">
              <img src={'/api/runs/' + id + '/screenshot'} alt="本次运行失败时的截图" />
            </a>
          )}
        </>
      )}
    </>
  )
}

export default function TaskHistory({
  task,
  latest,
  onClose,
  selected,
  onRun,
  onCancel,
  waiting,
  error,
}: {
  task: Task
  latest?: Run
  onClose: () => void
  selected?: number
  onRun: () => void
  onCancel: (id: number) => void
  waiting: boolean
  error: string
}) {
  const { date, timeZone } = useTime()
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
  }, [task.id, id, retry?.runId, reload])

  const records = (history ?? []).filter((r) => r.taskId === task.id && r.id !== id)
  if (latest) records.push(latest)
  records.sort((a, b) => b.id - a.id)
  const run = selected ? records.find((r) => r.id === selected) : records[0]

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
        {run && (
          <>
            <select
              className={s.picker}
              aria-label="查看运行记录"
              value={run.id}
              onChange={(e) => replace(`tasks/${task.id}/history/${e.target.value}`)}
            >
              {records.map((r) => (
                <option key={r.id} value={r.id}>
                  #{r.id}　{triggerLabel(r)}　{date(r.createdAt)}
                </option>
              ))}
            </select>
            <RunDetails key={run.id} summary={run} />
          </>
        )}
        <p className={s.hint}>保留最近 30 天的记录，时区为 {timeZone}。</p>
      </div>
    </Dialog>
  )
}
