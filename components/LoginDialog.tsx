import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleAlert, ClipboardPaste, LoaderCircle, Monitor, RefreshCw } from 'lucide-react'
import type RFB from '@novnc/novnc'
import type { Run } from '@/lib/types'
import { MAX_PASTE_LENGTH } from '@/lib/types'
import { errorOf, isBusy, request } from './DashboardData'
import { useTime } from './Time'
import { ErrorNote } from './Shell'
import s from './Dashboard.module.css'
import styles from './LoginDialog.module.css'

export type LoginSession = { run: Run; token: string }
const sessionKey = 'checkin.manualLogin'

// Only the initiating tab needs the temporary control token, including on reload.
export function rememberLogin(session?: LoginSession) {
  try {
    if (session)
      sessionStorage.setItem(sessionKey, JSON.stringify({ id: session.run.id, token: session.token }))
    else sessionStorage.removeItem(sessionKey)
  } catch {
    // A tab with browser storage disabled can still finish the current login.
  }
}

export function resumeLogin(runs: Run[]): LoginSession | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(sessionKey) || 'null')
    const run = runs.find((r) => r.id === saved?.id && r.trigger === 'login' && isBusy(r))
    if (run && typeof saved.token === 'string' && /^[a-f0-9]{64}$/.test(saved.token))
      return { run, token: saved.token }
  } catch {
    // Ignore stale or malformed session data.
  }
  rememberLogin()
}

type Connection = 'connecting' | 'connected' | 'disconnected'

function Desktop({
  id,
  token,
  onChange,
}: {
  id: number
  token: string
  onChange: (state: Connection) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const target = ref.current!
    let client: RFB | undefined
    let socket: WebSocket | undefined
    let stopped = false

    function stop() {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      client?.disconnect()
      socket?.close()
    }
    function failed() {
      if (stopped) return
      stop()
      onChange('disconnected')
    }
    const timer = window.setTimeout(failed, 20000)
    async function connect() {
      const { default: RFB } = await import('@novnc/novnc')
      if (stopped) return
      const url = new URL('/api/runs/' + id + '/desktop', window.location.origin)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const channel = new WebSocket(url, 'binary')
      socket = channel
      channel.onclose = channel.onerror = failed
      channel.onopen = () => {
        if (stopped) return
        try {
          // Authenticate before handing the open channel to noVNC. Never put
          // the temporary token in URLs, HTTP headers or the clipboard.
          channel.send(token)
          client = new RFB(target, channel)
          client.scaleViewport = true
          client.background = '#171b2a'
          client.addEventListener('disconnect', () => {
            client = undefined
            failed()
          })
          client.addEventListener('connect', () => {
            if (stopped) return
            clearTimeout(timer)
            onChange('connected')
            client?.focus({ preventScroll: true })
          })
        } catch {
          failed()
        }
      }
    }
    void connect().catch(failed)
    return stop
  }, [id, token, onChange])

  return <div ref={ref} className={styles.screen} aria-label="任务浏览器" />
}

export default function LoginDialog({
  session,
  latest,
  name,
  url,
  refresh,
  loadError,
  onClose,
}: {
  session: LoginSession
  latest?: Run
  name?: string
  url?: string
  refresh: () => Promise<void>
  loadError: string
  onClose: () => void
}) {
  const { clock, timeZone } = useTime()
  const dialog = useRef<HTMLDialogElement>(null)
  const viewer = useRef<HTMLDivElement>(null)
  const [pasting, setPasting] = useState(false)
  const [connection, setConnection] = useState<Connection>('connecting')
  const [stopping, setStopping] = useState<'save' | 'cancel'>()
  const [error, setError] = useState('')
  const [pasteError, setPasteError] = useState('')
  const run = latest?.id === session.run.id ? latest : session.run
  // A scheduled run can replace the finished login in the next snapshot.
  const ended = !name || !isBusy(run) || (!!latest && latest.id > run.id)
  const closing = stopping || run.cancelRequested
  const ready = !ended && !closing && run.status === 'running' && run.loginReady
  const connected = ready && connection === 'connected'
  const disconnected = ready && connection === 'disconnected'

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    // Avoid focusing the stop button while the user waits for the desktop.
    el.focus()
    return () => el.close()
  }, [])
  useEffect(() => {
    if (ended) rememberLogin()
  }, [ended])

  async function paste(value?: string) {
    const canvas = viewer.current?.querySelector('canvas')
    if (!connected || !canvas || pasting) return
    setPasting(true)
    setPasteError('')
    try {
      let text = value
      if (text === undefined) {
        try {
          text = await navigator.clipboard.readText()
        } catch {
          setPasteError('浏览器未允许读取剪贴板，请点击远端输入框后按 Ctrl+V 或 ⌘V。')
          return
        }
      }
      // A permissions prompt can outlive the desktop that opened it.
      if (!canvas.isConnected || document.hidden) return
      if (!text) return setPasteError('剪贴板里没有可粘贴的纯文本。')
      if (text.length > MAX_PASTE_LENGTH) return setPasteError('一次最多粘贴 16384 个字符。')
      await request('runs/' + run.id + '/paste', 'POST', { token: session.token, text })
    } catch (e) {
      setPasteError(errorOf(e))
    } finally {
      setPasting(false)
      if (canvas.isConnected) canvas.focus({ preventScroll: true })
    }
  }

  async function end(save: boolean) {
    if (closing || ended) return
    setError('')
    setStopping(save ? 'save' : 'cancel')
    try {
      const path = 'runs/' + run.id
      if (save) await request(path + '/finish-login', 'POST', { token: session.token })
      else await request(path + '/cancel', 'POST')
    } catch (e) {
      setError(errorOf(e))
      setStopping(undefined)
      setConnection('connecting')
    }
    await refresh()
  }

  const notice = ended
    ? run.message || '手动登录已结束，可在运行记录查看结果。'
    : closing
      ? stopping === 'save'
        ? '正在保存浏览器资料…'
        : '正在结束手动登录…'
      : run.status === 'queued'
        ? '正在排队，等待浏览器空闲…'
        : !ready
          ? '正在准备任务浏览器…'
          : disconnected
            ? '桌面连接已断开，可在超时前重新连接。'
            : '正在连接桌面…'

  return (
    <dialog
      ref={dialog}
      aria-label="手动登录"
      className={styles.dialog}
      onCancel={(event) => {
        event.preventDefault()
        if (ended) onClose()
      }}
    >
      <header className={styles.header}>
        <Monitor size={19} />
        <h2>手动登录</h2>
        <strong>{name}</strong>
        {url && <span>{new URL(url).host}</span>}
        {connected && (
          <button
            type="button"
            aria-label="粘贴"
            disabled={pasting}
            title="将本机剪贴板的纯文本粘贴到远端输入框（Ctrl+V 或 ⌘V）"
            className={`${s.secondary} ${styles.paste}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void paste()}
          >
            {pasting ? <LoaderCircle size={15} className={s.spin} /> : <ClipboardPaste size={15} />} 粘贴
          </button>
        )}
      </header>
      <div
        ref={viewer}
        className={styles.viewer}
        aria-busy={pasting}
        data-desktop={ready ? connection : undefined}
        onKeyDownCapture={(e) => {
          // Prevent Tab or Enter from changing the destination during a pending paste.
          // Key releases must still reach noVNC to clear modifiers.
          if (pasting) {
            e.stopPropagation()
            e.preventDefault()
            return
          }
          // Let the browser produce its native paste event before noVNC eats the shortcut.
          if (!connected || e.altKey) return
          if (
            ((e.ctrlKey || e.metaKey) && (e.code === 'KeyV' || e.key.toLowerCase() === 'v')) ||
            (e.shiftKey && e.key === 'Insert')
          )
            e.stopPropagation()
        }}
        onPasteCapture={(e) => {
          if (!connected) return
          e.preventDefault()
          e.stopPropagation()
          void paste(e.clipboardData.getData('text/plain'))
        }}
      >
        {ready && !disconnected && <Desktop id={run.id} token={session.token} onChange={setConnection} />}
        {!connected && (
          <div role="status" className={styles.notice}>
            {ended ? (
              run.status === 'success' ? (
                <CheckCircle2 size={26} color="var(--ok)" />
              ) : (
                <CircleAlert size={26} />
              )
            ) : disconnected ? (
              <CircleAlert size={26} />
            ) : (
              <LoaderCircle size={26} className={s.spin} />
            )}
            {notice}
            {disconnected && (
              <button className={s.secondary} onClick={() => setConnection('connecting')}>
                <RefreshCw size={15} />
                重新连接
              </button>
            )}
          </div>
        )}
      </div>
      {connected && pasteError && <ErrorNote>{pasteError}</ErrorNote>}
      {(error || loadError) && (
        <ErrorNote>
          {error || loadError}
          {loadError && (
            <button className={s.link} onClick={() => void refresh()}>
              刷新状态
            </button>
          )}
        </ErrorNote>
      )}
      <footer className={styles.footer}>
        {ended ? (
          <button className={s.primary} onClick={onClose} aria-label="关闭">
            关闭
          </button>
        ) : (
          <>
            <p className={s.hint}>
              浏览器会先显示，页面加载后请核对域名再登录。期间其他任务排队等待。
              <br />
              启动后 10 分钟自动结束{run.startedAt && `（${timeZone} ${clock(run.startedAt + 600000)}）`}
              。提前结束也可能保留已写入的资料。
            </p>
            <button
              className={s.secondary}
              disabled={!!closing}
              aria-label="提前结束"
              onClick={() => void end(false)}
            >
              {run.status === 'queued' ? '取消排队' : '提前结束'}
            </button>
            <button
              className={s.primary}
              disabled={!connected}
              aria-label="保存并退出"
              onClick={() => void end(true)}
            >
              保存并退出
            </button>
          </>
        )}
      </footer>
    </dialog>
  )
}
