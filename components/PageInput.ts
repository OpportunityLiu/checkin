import type { PageInput } from '@/lib/operation'

type Button = 'left' | 'middle' | 'right'
type Point = { x: number; y: number }
type Send = (input: PageInput) => void
const buttons: Button[] = ['left', 'middle', 'right']

function coordinates(canvas: HTMLCanvasElement, event: MouseEvent): Point {
  const rect = canvas.getBoundingClientRect()
  const project = (position: number, size: number, extent: number) =>
    Math.max(0, Math.min(extent - 1, Math.floor((position * extent) / size)))
  return {
    x: project(event.clientX - rect.left, rect.width, canvas.width),
    y: project(event.clientY - rect.top, rect.height, canvas.height),
  }
}

function bindPointer(canvas: HTMLCanvasElement, input: HTMLTextAreaElement, send: Send, signal: AbortSignal) {
  const opts = { signal }
  let press: { id: number; button: Button; clicks: number } | undefined
  let touch: { previous: Point; scrolled: boolean } | undefined
  let lastClick: { button: Button; time: number; point: Point; clicks: number } | undefined
  const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

  function focus(e: PointerEvent) {
    // Position the IME candidate window near the last interaction.
    const box = input.parentElement!.getBoundingClientRect()
    input.style.left = e.clientX - box.left + 'px'
    input.style.top = e.clientY - box.top + 'px'
    input.focus({ preventScroll: true })
  }
  function down(e: PointerEvent, point: Point, button: Button) {
    const clicks =
      lastClick &&
      lastClick.button === button &&
      e.timeStamp - lastClick.time < 450 &&
      distance(point, lastClick.point) < 6
        ? (lastClick.clicks % 3) + 1
        : 1
    lastClick = { button, time: e.timeStamp, point, clicks }
    press = { id: e.pointerId, button, clicks }
    send({ type: 'down', ...point, button, clicks })
  }
  canvas.addEventListener('contextmenu', (e) => e.preventDefault(), opts)
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (!e.isPrimary || !buttons[e.button]) return
      e.preventDefault()
      canvas.setPointerCapture(e.pointerId)
      const point = coordinates(canvas, e)
      if (e.pointerType === 'touch') {
        touch = { previous: point, scrolled: false }
        return
      }
      focus(e)
      down(e, point, buttons[e.button])
    },
    opts,
  )
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (!e.isPrimary) return
      const point = coordinates(canvas, e)
      if (e.pointerType === 'touch') {
        if (!touch || (!touch.scrolled && distance(point, touch.previous) < 9)) return
        send({
          type: 'wheel',
          ...point,
          deltaX: touch.previous.x - point.x,
          deltaY: touch.previous.y - point.y,
        })
        touch = { previous: point, scrolled: true }
      } else {
        send({ type: 'move', ...point, button: press?.button ?? 'left', clicks: 0 })
      }
    },
    opts,
  )
  canvas.addEventListener(
    'pointerup',
    (e) => {
      if (!e.isPrimary) return
      let point = coordinates(canvas, e)
      if (touch && e.pointerType === 'touch') {
        const tap = touch
        touch = undefined
        if (tap.scrolled) return
        point = tap.previous
        focus(e)
        down(e, point, 'left')
      }
      if (press?.id !== e.pointerId) return
      send({ type: 'up', ...point, button: press.button, clicks: press.clicks })
      press = undefined
    },
    opts,
  )
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const scale =
        e.deltaMode === 1
          ? 16
          : e.deltaMode === 2
            ? canvas.height
            : canvas.width / canvas.getBoundingClientRect().width
      send({ type: 'wheel', ...coordinates(canvas, e), deltaX: e.deltaX * scale, deltaY: e.deltaY * scale })
    },
    { signal, passive: false },
  )
  return () => {
    touch = undefined
    press = undefined
    lastClick = undefined
  }
}

function bindKeyboard(input: HTMLTextAreaElement, send: Send, signal: AbortSignal) {
  const opts = { signal }
  const pressed = new Set<string>()
  let composing = false
  let committed = ''
  let timer: number | undefined
  function key(event: KeyboardEvent) {
    const token = event.code || event.key
    const down = event.type === 'keydown'
    if (down) {
      if (event.isComposing || composing || event.keyCode === 229 || event.key === 'Dead') return
      event.preventDefault()
      if (event.key.length > 1 && Array.from(event.key).length === 1) {
        send({ type: 'text', text: event.key })
        return
      }
      pressed.add(token)
    } else if (!pressed.delete(token)) return
    const modifiers =
      (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    send({
      type: down ? 'keyDown' : 'keyUp',
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      modifiers,
      repeat: event.repeat,
    })
  }
  input.addEventListener('keydown', key, opts)
  input.addEventListener('keyup', key, opts)
  input.addEventListener(
    'compositionstart',
    () => {
      composing = true
    },
    opts,
  )
  input.addEventListener(
    'compositionend',
    (e) => {
      if (!composing) return
      composing = false
      input.value = ''
      if (!e.data) return
      send({ type: 'text', text: e.data })
      // Safari may emit one more input with the same commit in this turn.
      committed = e.data
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        committed = ''
      }, 0)
    },
    opts,
  )
  // Software keyboards may send only beforeinput and input events.
  input.addEventListener(
    'beforeinput',
    (e) => {
      if (composing || e.isComposing) return
      const key =
        e.inputType === 'deleteContentBackward'
          ? 'Backspace'
          : e.inputType === 'insertLineBreak'
            ? 'Enter'
            : undefined
      if (!key) return
      e.preventDefault()
      for (const type of ['keyDown', 'keyUp'] as const)
        send({ type, key, code: key, keyCode: key === 'Enter' ? 13 : 8, modifiers: 0, repeat: false })
    },
    opts,
  )
  input.addEventListener(
    'input',
    (event) => {
      const e = event as InputEvent
      if (composing || e.isComposing) return
      const text = e.data ?? input.value
      input.value = ''
      if (
        text &&
        text !== committed &&
        e.inputType !== 'insertFromPaste' &&
        e.inputType !== 'insertCompositionText'
      )
        send({ type: 'text', text })
    },
    opts,
  )
  return () => {
    clearTimeout(timer)
    composing = false
    committed = ''
    pressed.clear()
    input.value = ''
  }
}

export function bindPageInput(canvas: HTMLCanvasElement, input: HTMLTextAreaElement, send: Send) {
  const listeners = new AbortController()
  const { signal } = listeners
  const releasePointer = bindPointer(canvas, input, send, signal)
  const releaseKeyboard = bindKeyboard(input, send, signal)
  function blur() {
    releasePointer()
    releaseKeyboard()
    send({ type: 'blur' })
  }
  input.addEventListener('blur', blur, { signal })
  canvas.addEventListener('pointercancel', blur, { signal })
  window.addEventListener('blur', blur, { signal })
  return () => {
    listeners.abort()
    blur()
  }
}
