import { useEffect, useRef, useState } from 'react'
import s from './Dashboard.module.css'

export default function DevTools({
  id,
  token,
  onActivity,
}: {
  id: number
  token: string
  onActivity: () => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const activity = useRef(onActivity)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState(false)
  useEffect(() => {
    activity.current = onActivity
  }, [onActivity])

  useEffect(() => {
    if (error) return
    const iframe = frame.current!
    const url = new URL('/api/runs/' + id + '/devtools', location.origin)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    let stopped = false
    let socket: WebSocket | undefined
    let channel: MessageChannel | undefined
    const fail = () => {
      if (!stopped) setError(true)
    }
    const timer = window.setTimeout(fail, 20_000)
    function ready(event: MessageEvent) {
      if (
        socket ||
        event.source !== iframe.contentWindow ||
        event.origin !== location.origin ||
        event.data !== 'checkin-ready'
      )
        return
      const connection = new WebSocket(url)
      socket = connection
      const { port1, port2 } = (channel = new MessageChannel())
      connection.onerror = connection.onclose = fail
      connection.onopen = () => {
        if (stopped) return
        connection.send(token)
        iframe.contentWindow?.postMessage('checkin-cdp', location.origin, [port2])
      }
      port1.onmessage = ({ data }) => {
        if (stopped || connection.readyState !== WebSocket.OPEN) return
        if (typeof data === 'string') connection.send(data)
        else if (data?.activity) activity.current()
        else connection.close()
      }
      connection.onmessage = ({ data }) => {
        clearTimeout(timer)
        port1.postMessage(data)
      }
    }
    window.addEventListener('message', ready)
    iframe.src = '/devtools/inspector.html?ws=checkin.invalid/page'
    return () => {
      stopped = true
      clearTimeout(timer)
      window.removeEventListener('message', ready)
      socket?.close()
      channel?.port1.close()
    }
  }, [id, token, retry, error])

  if (error)
    return (
      <div role="alert">
        DevTools 连接已断开。
        <button
          className={s.link}
          onClick={() => {
            setError(false)
            setRetry(retry + 1)
          }}
        >
          重新连接 DevTools
        </button>
      </div>
    )
  return (
    <iframe
      title="Chrome DevTools"
      ref={frame}
      sandbox="allow-scripts allow-same-origin allow-downloads"
      style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
    />
  )
}
