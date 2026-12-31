import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import {
  CheckCircle2,
  CircleAlert,
  ClipboardPaste,
  Home,
  LoaderCircle,
  Monitor,
  PanelBottom,
  PanelRight,
  RefreshCw,
} from 'lucide-react'
import PageView, { type Connection } from './PageView'
import type { Run, Template } from '@/lib/types'
import { MAX_PASTE_LENGTH } from '@/lib/types'
import { errorOf, isBusy, request } from './DashboardData'
import { Deadline, Divider, useOperationLayout } from './OperationLayout'
import { useOperation } from './useOperation'
import DebugConsole from './DebugConsole'
import DevTools from './DevTools'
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

export default function LoginDialog({
  visible,
  session,
  latest,
  name,
  template,
  refresh,
  loadError,
  onClose,
}: {
  visible: boolean
  session: LoginSession
  latest?: Run
  name?: string
  template?: Template
  refresh: () => Promise<void>
  loadError: string
  onClose: () => void
}) {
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
  const usable = !ended && !closing && run.status === 'running' && !!run.loginReady
  const op = useOperation(run.id, session.token, usable, ended)
  const ready = usable && !op.replaced
  const connected = ready && connection === 'connected'
  const disconnected = ready && connection === 'disconnected'
  const layout = useOperationLayout()
  const disabled = !ready || !op.online || op.busy
  const active = ready && visible

  function activity(e: SyntheticEvent) {
    if (e.isTrusted) op.activity()
  }

  useEffect(() => {
    if (!visible) {
      setConnection('connecting')
      return
    }
    const el = dialog.current!
    el.showModal()
    // Avoid focusing the stop button while the user waits for the desktop.
    el.focus()
    return () => el.close()
  }, [visible])
  useEffect(() => {
    if (ended) rememberLogin()
  }, [ended])

  async function paste(value?: string) {
    const keyboard = viewer.current?.querySelector('textarea')
    if (!connected || !keyboard || pasting) return
    const originalFocus = document.activeElement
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
      if (
        !keyboard.isConnected ||
        !keyboard.getClientRects().length ||
        document.hidden ||
        document.activeElement !== originalFocus
      )
        return
      if (!text) return setPasteError('剪贴板里没有可粘贴的纯文本。')
      if (text.length > MAX_PASTE_LENGTH) return setPasteError('一次最多粘贴 16384 个字符。')
      await request('runs/' + run.id + '/paste', 'POST', { token: session.token, text })
    } catch (e) {
      setPasteError(errorOf(e))
    } finally {
      setPasting(false)
      if (keyboard.isConnected && originalFocus === document.activeElement)
        keyboard.focus({ preventScroll: true })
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
    ? run.message || '手动操作已结束，可在运行记录查看结果。'
    : op.replaced
      ? '其他窗口已接管本次操作。需要重新连接时，请刷新页面。'
      : closing
        ? stopping === 'save'
          ? '正在保存浏览器资料…'
          : '正在结束手动操作…'
        : run.status === 'queued'
          ? '正在排队，等待浏览器空闲…'
          : !ready
            ? '正在准备任务浏览器…'
            : disconnected
              ? '网页画面已断开，可在超时前重新连接。'
              : '正在连接网页画面…'

  return (
    <dialog
      ref={dialog}
      aria-label="手动操作"
      className={styles.dialog}
      onPointerDownCapture={activity}
      onPointerMoveCapture={activity}
      onWheelCapture={activity}
      onKeyDownCapture={activity}
      onInputCapture={activity}
      onCancel={(event) => {
        event.preventDefault()
        if (ended || op.replaced) onClose()
      }}
    >
      <header className={styles.header}>
        <div className={styles.title}>
          <Monitor size={18} />
          <h2>手动操作</h2>
          <strong title={name}>{name}</strong>
          {template && <span>{new URL(template.url).host}</span>}
        </div>
        {ready && (
          <>
            <div className={styles.actions}>
              <button
                aria-label="刷新网页"
                title="刷新当前网页"
                disabled={disabled}
                onClick={() => op.issue({ type: 'reload' })}
              >
                <RefreshCw size={15} />
                <span>刷新</span>
              </button>
              <button
                aria-label="返回入口"
                title="打开模板入口页"
                disabled={disabled}
                onClick={() => op.issue({ type: 'home' })}
              >
                <Home size={15} />
                <span>入口</span>
              </button>
              <button
                type="button"
                aria-label="粘贴"
                disabled={pasting || !connected || !layout.web}
                title="将本机剪贴板的纯文本粘贴到远端输入框（Ctrl+V 或 ⌘V）"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void paste()}
              >
                {pasting ? <LoaderCircle size={15} className={s.spin} /> : <ClipboardPaste size={15} />}{' '}
                <span>粘贴</span>
              </button>
            </div>
            <nav aria-label="调试面板" className={styles.panels}>
              {layout.mobile && (
                <button aria-label="网页" aria-pressed={layout.web} onClick={() => layout.choose('web')}>
                  <Monitor size={15} />
                  网页
                </button>
              )}
              <button
                aria-label="DevTools"
                aria-pressed={layout.devtools}
                onClick={() => layout.choose('devtools')}
              >
                <PanelRight size={15} />
                DevTools
              </button>
              <button
                aria-label="控制台"
                aria-pressed={layout.console}
                onClick={() => layout.choose('console')}
              >
                <PanelBottom size={15} />
                控制台
              </button>
            </nav>
          </>
        )}
      </header>
      <div
        className={styles.workspace}
        style={{
          gridTemplateRows:
            ready && layout.console && !layout.mobile
              ? layout.height + 'fr 6px ' + (100 - layout.height) + 'fr'
              : 'minmax(0,1fr)',
        }}
      >
        <div
          className={styles.upper}
          hidden={ready && !layout.web && !layout.devtools}
          style={{
            gridTemplateColumns:
              ready && layout.devtools && !layout.mobile
                ? layout.width + 'fr 6px ' + (100 - layout.width) + 'fr'
                : 'minmax(0,1fr)',
          }}
        >
          <div
            ref={viewer}
            hidden={ready && !layout.web}
            className={styles.viewer}
            aria-busy={pasting}
            data-desktop={ready ? connection : undefined}
            onKeyDownCapture={(e) => {
              // Prevent Tab or Enter from changing the destination during a pending paste.
              // Still forward key releases to clear modifiers.
              if (pasting) {
                e.stopPropagation()
                e.preventDefault()
                return
              }
              // Let native paste produce text once, without sending the shortcut to the page.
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
            {active && !disconnected && (
              <PageView id={run.id} token={session.token} onChange={setConnection} />
            )}
            {!connected && (
              <div role="status" className={styles.notice}>
                {ended ? (
                  run.status === 'success' ? (
                    <CheckCircle2 size={26} color="var(--ok)" />
                  ) : (
                    <CircleAlert size={26} />
                  )
                ) : disconnected || op.replaced ? (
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
          {ready && layout.devtools && !layout.mobile && <Divider layout={layout} axis="width" />}
          {active && (layout.mounted || layout.devtools) && (
            <div className={styles.tools} hidden={!layout.devtools}>
              <DevTools id={run.id} token={session.token} onActivity={op.activity} />
            </div>
          )}
        </div>
        {ready && layout.console && !layout.mobile && <Divider layout={layout} axis="height" />}
        {!ended && <DebugConsole op={op} template={template?.script} visible={active && layout.console} />}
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
        {ended || op.replaced ? (
          <button className={s.primary} onClick={onClose} aria-label="关闭">
            关闭
          </button>
        ) : (
          <>
            <div className={styles.status}>
              <span className={styles.indicator} data-online={connected}>
                <i />
                {connected
                  ? '已连接'
                  : disconnected
                    ? '已断开'
                    : closing
                      ? '正在结束'
                      : run.status === 'queued'
                        ? '排队中'
                        : '连接中'}
              </span>
              {ready && op.clock && <Deadline timer={op.clock} />}
              {ready && !op.online && <span>正在连接调试服务…</span>}
              {ready && op.online && op.busy && <span>执行中…</span>}
            </div>
            <span className={styles.note}>网页和脚本操作会实际生效，其他任务排队等待。</span>
            <button
              className={s.secondary}
              disabled={!!closing}
              aria-label="提前结束"
              title="停止操作，浏览器中已经写入的资料可能保留"
              onClick={() => void end(false)}
            >
              {run.status === 'queued' ? '取消排队' : '提前结束'}
            </button>
            <button
              className={s.primary}
              disabled={!connected || op.busy}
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
