// The embedded frontend receives only the page protocol. The parent owns
// Checkin authentication and the real WebSocket, including on reconnection.
;(() => {
  let port
  let connection
  // DevTools normally stores its console history in the host's localStorage.
  // Keep preferences and history local to this frame, away from Checkin data.
  for (const field of ['localStorage', 'sessionStorage']) {
    const values = Object.create(null)
    const methods = {
      getItem: (key) => values[key] ?? null,
      setItem: (key, value) => {
        values[key] = String(value)
      },
      removeItem: (key) => {
        delete values[key]
      },
      clear: () => {
        for (const key of Object.keys(values)) delete values[key]
      },
      key: (index) => Object.keys(values)[index] ?? null,
    }
    Object.defineProperty(window, field, {
      value: new Proxy(values, {
        get: (_, key) => (key === 'length' ? Object.keys(values).length : (methods[key] ?? values[key])),
      }),
    })
  }
  let last = 0
  const activity = (event) => {
    if (!event.isTrusted || Date.now() - last < 3000) return
    last = Date.now()
    port?.postMessage({ activity: true })
  }
  for (const type of ['keydown', 'pointerdown', 'pointermove', 'wheel', 'input'])
    document.addEventListener(type, activity, { capture: true, passive: true })
  const connect = () => {
    if (!port || !connection) return
    port.onmessage = ({ data }) => {
      if (typeof data === 'string') connection?.onmessage?.({ data })
      else connection?.onclose?.()
    }
    queueMicrotask(() => connection?.onopen?.())
  }
  window.addEventListener('message', (event) => {
    if (port || event.source !== parent || event.origin !== location.origin || event.data !== 'checkin-cdp')
      return
    port = event.ports[0]
    connect()
  })
  window.WebSocket = class {
    constructor(url) {
      if (url !== 'ws://checkin.invalid/page' || connection) throw Error('Unsupported DevTools target')
      connection = this
      connect()
    }
    send(message) {
      port.postMessage(message)
    }
    close() {
      connection = undefined
      port?.postMessage(null)
      port?.close()
      queueMicrotask(() => this.onclose?.())
    }
  }
  parent.postMessage('checkin-ready', location.origin)
})()
