import { readFileSync } from 'node:fs'
import { pasteText } from './desktop'
import { Store } from './store'
import { logClock } from './timezone'
import { MAX_PASTE_LENGTH } from './types'
import { AppError } from './validation'

const noCache = { 'Cache-Control': 'private, no-store' }
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: noCache })
let singleton: Store | undefined

function checkOrigin(req: Request) {
  const host = req.headers.get('host')
  const origin = req.headers.get('origin')
  const configured = process.env.CHECKIN_ORIGIN
  const expected = configured ? new URL(configured).origin : 'http://' + host
  if (
    !host ||
    (configured
      ? host !== new URL(configured).host
      : !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) ||
    (req.method !== 'GET' && origin !== expected) ||
    (origin && origin !== expected) ||
    req.headers.get('sec-fetch-site') === 'cross-site'
  ) {
    throw new AppError('请求来源不匹配，请检查 CHECKIN_ORIGIN 配置', 403)
  }
}
function version(req: Request) {
  const match = /^"(\d+)"$/.exec(req.headers.get('if-match') ?? '')
  if (!match) throw new AppError('请刷新页面后重试', 428)
  return Number(match[1])
}
async function data(req: Request) {
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json')
    throw new AppError('需要 JSON 请求', 415)
  const limit = 512 * 1024
  if (Number(req.headers.get('content-length')) > limit) throw new AppError('请求过大', 413)
  const reader = req.body?.getReader()
  if (!reader) throw new AppError('空请求')
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    length += value.length
    if (length > limit) {
      await reader.cancel()
      throw new AppError('请求过大', 413)
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new AppError('无效的 JSON')
  }
}
function events(store: Store, signal: AbortSignal) {
  let timer: NodeJS.Timeout | undefined
  const stop = () => {
    clearInterval(timer)
    signal.removeEventListener('abort', stop)
  }
  const stream = new ReadableStream({
    start(controller) {
      let previous = '',
        last = 0
      const encoder = new TextEncoder()
      const poll = () => {
        if (signal.aborted) {
          stop()
          return
        }
        try {
          const { revision, workerOnline } = store.runtime()
          const stamp = String(revision) + workerOnline
          if (previous !== stamp || Date.now() - last >= 15000) {
            controller.enqueue(encoder.encode(previous === stamp ? ': ping\n\n' : 'data: refresh\n\n'))
            previous = stamp
            last = Date.now()
          }
        } catch {
          stop()
          controller.close()
        }
      }
      signal.addEventListener('abort', stop, { once: true })
      timer = setInterval(poll, 900)
      poll()
    },
    cancel: stop,
  })
  return new Response(stream, {
    headers: { ...noCache, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' },
  })
}

function downloadLogs(store: Store, id: number) {
  const { timeZone } = store.runtime()
  const run = store.runHeader(id)
  const encoder = new TextEncoder()
  // The header pins the last log ID, so downloads of active runs have a fixed end.
  function* lines() {
    yield `Checkin task=${run.taskId} run=${run.id} trigger=${run.trigger} (${timeZone})\n`
    for (const line of store.logEntries(run)) yield logClock.format(line.at) + ' ' + line.message + '\n'
    if (run.endedAt) yield logClock.format(run.endedAt) + ' '
    yield 'status=' + run.status + ' ' + run.message + '\n'
  }
  const source = lines()
  return new Response(
    new ReadableStream({
      pull(controller) {
        const item = source.next()
        if (item.done) controller.close()
        else controller.enqueue(encoder.encode(item.value))
      },
      cancel() {
        source.return()
      },
    }),
    {
      headers: {
        ...noCache,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="checkin-task-${run.taskId}-run-${run.id}.txt"`,
        'X-Content-Type-Options': 'nosniff',
      },
    },
  )
}

export async function handle(req: Request, path: string[], override?: Store) {
  try {
    checkOrigin(req)
    const store = override ?? (singleton ??= new Store())
    const [area, rawId, action, extra] = path
    const method = req.method
    const summary = new URL(req.url).searchParams.get('summary') === '1'
    if (path.length === 1) {
      if (method === 'GET' && area === 'events') return events(store, req.signal)
      if (method === 'GET' && area === 'state') return json(store.snapshot(summary))
      if (method === 'GET' && area === 'runs') return json(store.runSummaries())
      if (method === 'POST' && area === 'tasks') return json(store.saveTask(await data(req)), 201)
      if (method === 'POST' && area === 'templates') return json(store.saveTemplate(await data(req)), 201)
    }
    if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(+rawId) || extra)
      throw new AppError('接口不存在', 404)
    const id = Number(rawId)
    if (!action && (area === 'templates' || area === 'tasks')) {
      const task = area === 'tasks'
      if (method === 'PUT')
        return json(
          task
            ? store.saveTask(await data(req), id, version(req))
            : store.saveTemplate(await data(req), id, version(req)),
        )
      if (method === 'DELETE') {
        if (task) store.deleteTask(id, version(req))
        else store.deleteTemplate(id, version(req))
        return new Response(null, { status: 204, headers: noCache })
      }
    }
    if (area === 'tasks' && method === 'DELETE' && action === 'profile') {
      await store.clearProfile(id, version(req))
      return new Response(null, { status: 204, headers: noCache })
    }
    if (area === 'tasks' && method === 'POST' && action === 'run') return json(store.manual(id), 202)
    if (area === 'tasks' && method === 'POST' && action === 'login') return json(store.login(id), 202)
    if (area === 'tasks' && method === 'POST' && action === 'review') {
      const body = await data(req)
      store.review(id, body?.runIds)
      return new Response(null, { status: 204, headers: noCache })
    }
    if (area === 'tasks' && method === 'GET' && action === 'runs') return json(store.history(id, summary))
    if (area === 'runs' && method === 'GET' && !action) return json(store.run(id))
    if (area === 'runs' && method === 'GET' && action === 'logs') return downloadLogs(store, id)
    if (area === 'runs' && method === 'POST' && action === 'paste') {
      const body = await data(req)
      if (!store.loginAuthorized(id, body?.token)) throw new AppError('操作窗口不可用或授权已失效', 403)
      if (typeof body.text !== 'string' || !body.text || body.text.length > MAX_PASTE_LENGTH)
        throw new AppError('请粘贴 1 至 16384 个字符的纯文本')
      const result = await pasteText(store.dir, id, body.text)
      if (result === 'focus') throw new AppError('请先点击远端输入框，再粘贴', 409)
      if (result !== 'ok') throw new AppError('未能确认粘贴结果，请检查远端输入框', 503)
      return new Response(null, { status: 204, headers: noCache })
    }
    if (area === 'runs' && method === 'POST' && action === 'finish-login') {
      const body = await data(req)
      return json(store.finishLogin(id, body?.token), 202)
    }
    if (area === 'runs' && method === 'POST' && action === 'cancel') return json(store.cancel(id))
    if (
      area === 'runs' &&
      method === 'GET' &&
      action === 'screenshot' &&
      store.runHeader(id, true).screenshot
    ) {
      return new Response(readFileSync(store.artifact(id)), {
        headers: { ...noCache, 'Content-Type': 'image/png' },
      })
    }
    throw new AppError('未找到资源', 404)
  } catch (e) {
    if (e instanceof AppError) return json({ error: e.message }, e.status)
    console.error('Checkin API error:', (e as NodeJS.ErrnoException).code ?? 'unknown')
    return json({ error: '操作失败，请检查数据目录、密钥与服务日志' }, 500)
  }
}
