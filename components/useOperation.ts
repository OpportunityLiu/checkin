import { useCallback, useEffect, useRef, useState } from 'react'
import type { OperationCommand, OperationEvent } from '@/lib/operation'

type SessionState = Extract<OperationEvent, { type: 'state' }>
export type OperationClock = Pick<SessionState, 'idleAt' | 'deadline'> & { offset: number }
export type ConsoleLine = {
  level: Extract<OperationEvent, { type: 'output' }>['level'] | 'INPUT'
  message: string
}

// This channel lives as long as the operation, including when the user closes
// the console or navigates back to the list. Never queue a command for retry.
export function useOperation(id: number, token: string, ready: boolean, ended: boolean) {
  const socket = useRef<WebSocket | null>(null)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [online, setOnline] = useState(false)
  const [replaced, setReplaced] = useState(false)
  const [clock, setClock] = useState<OperationClock>()
  const [lines, setLines] = useState<ConsoleLine[]>([])
  const append = useCallback((line: ConsoleLine) => setLines((prev) => [...prev, line]), [])

  useEffect(() => {
    if (ended) setLines([])
    if (!ready) {
      setOnline(false)
      return
    }
    let retry: number
    let stopped = false
    let backoff = 1000
    function connect() {
      const url = new URL('/api/runs/' + id + '/repl', window.location.href)
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const channel = new WebSocket(url)
      const timeout = window.setTimeout(() => channel.close(), 12000)
      channel.onopen = () => {
        if (!stopped) channel.send(token)
      }
      channel.onmessage = (event) => {
        if (stopped) return
        const data: OperationEvent = JSON.parse(event.data)
        if (data.type === 'state') {
          clearTimeout(timeout)
          backoff = 1000
          socket.current = channel
          setOnline(true)
          // An activity response may have been in flight when we submitted a
          // command. Only the Worker's busy transition acknowledges that command.
          if (data.busy) pending.current = false
          setBusy(data.busy || pending.current)
          setClock({ idleAt: data.idleAt, deadline: data.deadline, offset: data.now - Date.now() })
        } else if (data.type === 'output') append(data)
        else if (data.type === 'reset') append({ level: 'INFO', message: '已重置脚本环境，网页保持不变' })
      }
      channel.onclose = ({ code }) => {
        clearTimeout(timeout)
        if (stopped) return
        socket.current = null
        pending.current = false
        setOnline(false)
        // A second tab took over. Automatic retries would disconnect each
        // other and interrupt input in both tabs.
        if (code === 4001) {
          setReplaced(true)
          return
        }
        retry = window.setTimeout(connect, backoff)
        backoff = Math.min(backoff * 2, 10000)
      }
      close = () => {
        clearTimeout(timeout)
        channel.close()
      }
    }
    let close: () => void
    connect()
    return () => {
      stopped = true
      clearTimeout(retry)
      close()
      socket.current = null
      pending.current = false
    }
  }, [id, token, ready, ended, append])

  const lastActivity = useRef(0)
  const activity = useCallback(() => {
    const ws = socket.current
    if (document.hidden || ws?.readyState !== WebSocket.OPEN || Date.now() - lastActivity.current < 5000)
      return
    lastActivity.current = Date.now()
    ws.send(JSON.stringify({ type: 'activity' }))
  }, [])

  function issue(command: OperationCommand) {
    const ws = socket.current
    if (ws?.readyState !== WebSocket.OPEN || busy || pending.current) return false
    const frame = JSON.stringify(command)
    if (new TextEncoder().encode(frame).byteLength > 512 * 1024) {
      append({ level: 'ERROR', message: '调试指令超过 512 KiB，请分段执行。' })
      return false
    }
    pending.current = true
    setBusy(true)
    ws.send(frame)
    if (command.type === 'eval')
      append({ level: 'INPUT', message: command.mode === 'repl' ? command.code : '运行整段脚本' })
    return true
  }

  return { online, busy, replaced, clock, lines, activity, issue, clear: () => setLines([]) }
}

export type Operation = ReturnType<typeof useOperation>
