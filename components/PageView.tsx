import { useEffect, useRef } from 'react'
import type { PageInput } from '@/lib/operation'
import { bindPageInput } from './PageInput'
import styles from './LoginDialog.module.css'

export type Connection = 'connecting' | 'connected' | 'disconnected'

export default function PageView({
  id,
  token,
  onChange,
}: {
  id: number
  token: string
  onChange: (state: Connection) => void
}) {
  const frame = useRef<HTMLCanvasElement>(null)
  const keyboard = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const canvas = frame.current!
    const input = keyboard.current!
    const ctx = canvas.getContext('2d', { alpha: false })!
    const url = new URL('/api/runs/' + id + '/desktop', location.origin)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(url, 'binary')
    let stopped = false
    let first = true
    let decoding = false
    let next: Blob | undefined
    const unbind = bindPageInput(canvas, input, (message: PageInput) => {
      if (!first && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
    })
    const timer = window.setTimeout(failed, 20000)
    function stop() {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      unbind()
      ws.close()
    }
    function failed() {
      if (stopped) return
      stop()
      onChange('disconnected')
    }

    // Skip superseded frames instead of building a queue of decoders on slow
    // clients. A resize updates the canvas and its pointer mapping together.
    async function paint() {
      decoding = true
      while (next && !stopped) {
        const blob = next
        next = undefined
        const bitmap = await createImageBitmap(blob)
        try {
          if (stopped) return
          if (first || canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width
            canvas.height = bitmap.height
            canvas.style.width = 'min(100%, ' + (100 * bitmap.width) / bitmap.height + 'cqh)'
          }
          ctx.drawImage(bitmap, 0, 0)
        } finally {
          bitmap.close()
        }
        if (first) {
          first = false
          clearTimeout(timer)
          onChange('connected')
          // Never steal focus from the REPL, editor or inspector.
          if (
            document.activeElement === canvas.closest('dialog') &&
            canvas.getClientRects().length &&
            !matchMedia('(pointer:coarse)').matches
          )
            input.focus({ preventScroll: true })
        }
      }
      decoding = false
    }
    ws.onopen = () => {
      if (!stopped) ws.send(token)
    }
    ws.onclose = ws.onerror = failed
    ws.onmessage = (event) => {
      if (stopped || !(event.data instanceof Blob)) return
      next = event.data
      if (!decoding) void paint().catch(failed)
    }
    return stop
  }, [id, token, onChange])
  return (
    <div className={styles.screen}>
      <canvas ref={frame} aria-label="任务浏览器" />
      <textarea
        ref={keyboard}
        className={styles.keyboard}
        aria-label="网页输入"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
      />
    </div>
  )
}
