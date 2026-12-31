// Disposable runtime container only. All services, website and browser profiles are local fixtures.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { binaryInfo } from 'cloakbrowser'
import puppeteer from 'puppeteer-core'
import WebSocket from 'ws'
import { authorization, fixtureUser, startTestProxy } from './proxy.mjs'

const dir = mkdtempSync(join(tmpdir(), 'checkin-login-'))
const proxy = await startTestProxy()
const { origin, call } = proxy
const timeZone = 'Australia/Adelaide'
const paths = []
const pasteSamples = [' clip-key-中文🧪!@#$% ', 'clip-button-尾部+&=🔵 ']
let stall
let redirect
const errorPath = '/error?ticket=private-navigation-marker'
const fixture = createServer(async (req, res) => {
  paths.push(req.url)
  if (req.url === errorPath) return res.destroy()
  if (req.url !== '/') return res.writeHead(204).end()
  if (redirect) return res.writeHead(302, { Location: redirect }).end()
  if (stall) {
    await stall.promise
    if (res.destroyed) return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><body>Press G to select green
    <form><input type="password" autocomplete="off"><button>Submit</button></form>
    <script>
      const field = document.querySelector('input')
      const samples = ${JSON.stringify(pasteSamples)}
      let settled
      field.addEventListener('input', () => {
        clearTimeout(settled)
        settled = setTimeout(() => {
          const result = field.value === samples[0] ? 'key' : field.value === samples.join('') ? 'button' : 'wrong'
          fetch('/paste/' + result)
        }, 180)
      })
      field.form.addEventListener('submit', (event) => {
        event.preventDefault()
        fetch('/paste/submit')
      })
      window.addEventListener('keydown', (event) => {
        if (event.key.toLowerCase() !== 'g') return
        event.preventDefault()
        localStorage.setItem('preferredColor', 'green')
        document.body.style.background = 'green'
        field.focus()
        fetch('/selected')
      })
      fetch('/ready')
    </script>`)
})
let child
let browser
const output = []

async function start() {
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  child = spawn('./scripts/entrypoint.sh', ['all'], {
    env: { ...process.env, TZ: timeZone, CHECKIN_DATA_DIR: dir, CHECKIN_ORIGIN: origin },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', (data) => output.push(data))
  }
  await until('启动应用', async () =>
    call('state').then(
      (s) => s.workerOnline,
      () => false,
    ),
  )
  const state = await call('state')
  assert.equal(state.tasks.length, 0, '应使用空白临时数据库')
  assert.equal(state.timeZone, timeZone)
  const template = await call('templates', {
    name: '本机颜色偏好',
    url: 'http://127.0.0.1:' + fixture.address().port + '/',
    script: `await fetch('/template')
      const ok = await page.evaluate(() => localStorage.getItem('preferredColor') === 'green')
      return { status: ok ? 'success' : 'failed', message: ok ? '已保存绿色' : '颜色不符' }`,
  })
  return call('tasks', {
    templateId: template.id,
    name: '偏好测试',
    variables: {},
    enabled: false,
    screenshot: true,
    schedule: { points: [{ time: '08:00', sigma: 20, tau: 20, before: 60, after: 120 }] },
  })
}
async function until(label, check, timeout = 30000) {
  const limit = Date.now() + timeout
  do {
    if (child.exitCode !== null) throw new Error('应用提前退出')
    const answer = await check()
    if (answer) return answer
    await sleep(150)
  } while (Date.now() < limit)
  throw new Error('超时 ' + label)
}
const latest = async (id) => (await call('state')).runs.find((r) => r.id === id)
const ended = (id, timeout) =>
  until(
    '等待运行结束 #' + id,
    async () => {
      const run = await latest(id)
      return run?.endedAt && run
    },
    timeout,
  )
function desktopStopped() {
  return !readdirSync('/proc').some((pid) => {
    if (!/^\d+$/.test(pid)) return false
    try {
      const cmd = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')[0]
      return ['Xvfb', 'x11vnc'].includes(basename(cmd))
    } catch {
      return false
    }
  })
}

async function exerciseUI(task) {
  browser = await puppeteer.launch({
    executablePath: binaryInfo().binaryPath,
    pipe: true,
    defaultViewport: { width: 1440, height: 960 },
  })
  const page = await browser.newPage()
  await page
    .browserContext()
    .setPermission(
      origin,
      { permission: { name: 'clipboard-read' }, state: 'granted' },
      { permission: { name: 'clipboard-write' }, state: 'granted' },
    )
  await page.authenticate(fixtureUser)
  page.setDefaultTimeout(30000)
  page.on('pageerror', (error) => output.push('UI ' + error.message + '\n'))
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  const startLogin = await page.waitForSelector('tr button[aria-label="手动登录"]:enabled', { visible: true })
  const started = page.waitForResponse(
    (r) => r.url() === origin + '/api/tasks/' + task.id + '/login' && r.request().method() === 'POST',
  )
  stall = Promise.withResolvers()
  await startLogin.click()
  const response = await started
  assert.equal(response.status(), 202)
  const { run, token } = await response.json()
  assert.equal(run.trigger, 'login')
  const dialog = 'dialog[open][aria-label="手动登录"]'
  const target = dialog + ' [data-desktop="connected"] canvas'
  await until('入口请求到达', () => paths.includes('/'))
  await page.waitForSelector(target, { visible: true })
  const active = await latest(run.id)
  assert.ok(active.loginReady)
  assert.ok(!paths.includes('/ready'))
  stall.resolve()
  stall = undefined
  await until('加载模拟首页', () => paths.includes('/ready'))
  console.log('PASS: noVNC connects before the login page sends its first response')
  const deadline = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    timeStyle: 'medium',
    hourCycle: 'h23',
  }).format(active.startedAt + 600_000)
  const footer = await page.$eval(dialog + ' footer', (el) => el.textContent)
  assert.ok(footer.includes(timeZone) && footer.includes(deadline), '登录截止时间应使用服务时区')
  assert.ok(!desktopStopped())
  assert.ok(proxy.upgrades.has('/api/runs/' + run.id + '/desktop'), '桌面连接应经过代理认证')
  const loginUrl = origin + '/#/tasks/' + task.id + '/login'
  const runIds = async () => (await call('state')).runs.map((r) => r.id)
  assert.ok(page.url() === loginUrl, '登录链接只能包含任务路径')
  await page.goBack()
  await page.waitForSelector(dialog, { hidden: true })
  await page.waitForSelector('tr button[aria-label="返回登录"]:enabled')
  assert.ok((await latest(run.id)).loginReady, '后退应保留正在运行的登录浏览器')
  await page.goForward()
  await page.waitForSelector(target, { visible: true })
  assert.ok(page.url() === loginUrl)
  assert.deepEqual(await runIds(), [run.id], '前进应重连原任务')
  await page.reload({ waitUntil: 'domcontentloaded' })
  const canvas = await page.waitForSelector(target, { visible: true })
  assert.deepEqual(await runIds(), [run.id], '刷新页面应重新连接原任务')
  // Send a real key through the noVNC canvas. The test page, not the template, persists the preference.
  await canvas.click()
  const pasteButton = dialog + ' button[aria-label="粘贴"]:enabled'
  await page.evaluate(() => navigator.clipboard.writeText('no-focused-input'))
  await page.click(pasteButton)
  const note = await page.waitForSelector(dialog + ' [role="alert"]', { timeout: 6000 })
  assert.match(await note.evaluate((el) => el.textContent), /先点击远端输入框/)
  await page.keyboard.press('g')
  await until('桌面按键送达模拟页', () => paths.includes('/selected'), 6000)
  await page.waitForFunction(
    (surface) => {
      const [r, g, b] = surface.getContext('2d').getImageData(620, 410, 1, 1).data
      return g > 90 && r < 40 && b < 40
    },
    { timeout: 6000 },
    canvas,
  )
  // The local headless browser and the worker's virtual display have independent clipboards.
  const pasteEvents = () => paths.filter((path) => path.startsWith('/paste/'))
  await page.evaluate((text) => navigator.clipboard.writeText(text), pasteSamples[0])
  const clipboardRead = (state) =>
    page.browserContext().setPermission(origin, { permission: { name: 'clipboard-read' }, state })
  await clipboardRead('denied')
  await page.click(pasteButton)
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.textContent.includes('Ctrl+V'),
    { timeout: 6000 },
    dialog + ' [role="alert"]',
  )
  assert.deepEqual(pasteEvents(), [])
  // Delay one request so an immediate Tab cannot move the remote caret during transit.
  await page.evaluate(() => {
    const send = window.fetch
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith('/paste')) {
        window.fetch = send
        await new Promise((resolve) => {
          window.releasePaste = resolve
        })
      }
      return send(...args)
    }
  })
  await page.keyboard.down('Control')
  await page.keyboard.press('v')
  await page.keyboard.up('Control')
  await page.waitForFunction(() => !!window.releasePaste, { timeout: 6000 })
  await page.keyboard.press('Tab')
  await page.evaluate(() => window.releasePaste())
  await until('快捷键粘贴到远端输入框', () => pasteEvents().length, 6000)
  assert.deepEqual(pasteEvents(), ['/paste/key'])
  await clipboardRead('granted')
  await page.evaluate((text) => navigator.clipboard.writeText(text), pasteSamples[1])
  await page.click(pasteButton)
  await until('按钮粘贴到远端输入框', () => pasteEvents().length > 1, 6000)
  assert.deepEqual(pasteEvents(), ['/paste/key', '/paste/button'])
  await page.click(dialog + ' button[aria-label="保存并退出"]:enabled')
  const saved = await ended(run.id)
  assert.equal(saved.status, 'success', saved.message)
  assert.equal(saved.screenshot, false)
  assert.equal(saved.loginReady, false)
  assert.ok(!paths.includes('/template'), '手动登录不应执行模板脚本')
  await until('回收登录桌面', desktopStopped, 5000)
  await page.waitForSelector(dialog + ' button[aria-label="关闭"]', { visible: true })
  assert.ok(page.url() === loginUrl)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('main [role="alert"]')
  await page.waitForSelector('tr button[aria-label="手动登录"]:enabled')
  await page.waitForSelector(dialog, { hidden: true })
  assert.deepEqual(await runIds(), [run.id], '过期登录链接不应再次运行')
  console.log('PASS: login back/forward, reconnect on refresh and expired link')
  await browser.close()
  browser = null
  const normal = await call('tasks/' + task.id + '/run', {})
  const check = await ended(normal.id)
  assert.equal(check.status, 'success', check.message)
  assert.equal(check.message, '已保存绿色')
  assert.equal(paths.filter((p) => p === '/template').length, 1)
  const history = JSON.stringify(await call('tasks/' + task.id + '/runs'))
  for (const value of [token, 'clip-key-', 'clip-button-', 'no-focused-input']) {
    assert.ok(!history.includes(value))
    assert.ok(!output.join('').includes(value))
  }
  assert.ok(!output.join('').includes('undefined'))
  console.log(
    'PASS: native Ctrl+V and paste button preserve Unicode and spaces without duplication or submit',
  )
  console.log('PASS: task login, real noVNC keyboard input, graceful close, clean headless profile reuse')
  return token
}

function desktop(id, browserOrigin = origin, authenticated = true) {
  return new WebSocket(origin.replace(/^http/, 'ws') + '/api/runs/' + id + '/desktop', 'binary', {
    origin: browserOrigin,
    headers: authenticated ? { Authorization: authorization } : {},
    handshakeTimeout: 5000,
  })
}
// Inspect only the local test's authorization boundary. No application data may precede authentication.
async function rejected(id, token, browserOrigin = origin) {
  const socket = desktop(id, browserOrigin)
  let bytes = 0
  let denied = false
  let opened = false
  let closed = false
  socket.on('open', () => {
    opened = true
    if (token) socket.send(token)
  })
  socket.on('message', (data) => {
    bytes += data.length
  })
  socket.on('error', (err) => {
    denied = /Unexpected server response: (4\d\d)/.test(err.message)
  })
  socket.once('close', () => {
    closed = true
  })
  try {
    await until('拒绝未授权连接', () => closed, 12000)
    assert.equal(bytes, 0, '被拒绝的连接不应收到 RFB 数据')
    assert.ok(opened || denied, '需要实际验证拒绝请求，网络错误不能当作通过')
  } finally {
    socket.terminate()
  }
}
async function connectAndCancel(run, token) {
  const socket = desktop(run.id)
  try {
    const firstFrame = once(socket, 'message', { signal: AbortSignal.timeout(8000) })
    socket.on('open', () => socket.send(token))
    const [data, binary] = await firstFrame
    assert.equal(binary, true)
    assert.match(data.toString('ascii'), /^RFB /)
    const close = once(socket, 'close', { signal: AbortSignal.timeout(10000) })
    await call('runs/' + run.id + '/cancel', {})
    await close
    assert.equal((await ended(run.id)).status, 'cancelled')
  } finally {
    socket.terminate()
  }
}
async function exerciseBoundary(task, previousToken) {
  const { run, token } = await call('tasks/' + task.id + '/login', {})
  await until('第二次手动登录就绪', async () => (await latest(run.id))?.loginReady)
  const unauthenticated = desktop(run.id, origin, false)
  await assert.rejects(once(unauthenticated, 'open'), /Unexpected server response: 401/)
  await rejected(run.id, token, 'https://different.invalid')
  await rejected(run.id, previousToken)
  await rejected(run.id, undefined)
  await connectAndCancel(run, token)
  await rejected(run.id, token)
  await until('取消后回收登录桌面', desktopStopped, 5000)
  assert.ok(!JSON.stringify(await call('state')).includes(token))
  assert.ok(!output.join('').includes(token))
  console.log(
    'PASS: proxy authentication, desktop origin, missing and stale token rejection, cancellation and desktop cleanup',
  )
}

async function exitWhileLoading(task, save) {
  stall = Promise.withResolvers()
  const start = paths.length
  const { run, token } = await call('tasks/' + task.id + '/login', {})
  await until('等待模拟网站开始加载', () => paths.slice(start).includes('/'))
  await until('入口未响应时桌面仍就绪', async () => (await latest(run.id)).loginReady)
  if (save) await call('runs/' + run.id + '/finish-login', { token })
  else await call('runs/' + run.id + '/cancel', {})
  const result = await ended(run.id, 8000)
  assert.equal(result.status, save ? 'success' : 'cancelled')
  assert.ok(!result.logs.some((l) => /net::ERR_|Target closed/.test(l.message)))
  stall.resolve()
  stall = undefined
  assert.ok(desktopStopped())
  assert.ok(!readdirSync(tmpdir()).some((name) => name.startsWith('checkin-display-')))
  assert.ok(!readdirSync(dir).some((name) => name.endsWith('.sock')))
  assert.equal((await call('state')).workerOnline, true)
  console.log('PASS: pending navigation releases the browser and display on', save ? 'save' : 'cancel')
}

async function navigationFailures(task) {
  const login = () => call('tasks/' + task.id + '/login', {})
  redirect = errorPath
  const { run, token } = await login()
  await until('入口页网络错误已记录', async () =>
    (await latest(run.id)).logs.some((line) => /\[WARN\].*入口页.*net::ERR_/.test(line.message)),
  )
  assert.ok((await latest(run.id)).loginReady)
  await connectAndCancel(run, token)

  redirect = origin + errorPath
  const blocked = await ended((await login()).run.id)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.message, /其他站点/)
  const history = JSON.stringify(await call('tasks/' + task.id + '/runs'))
  for (const value of ['private-navigation-marker', 'http://127.0.0.1:', token]) {
    assert.ok(!history.includes(value))
    assert.ok(!output.join('').includes(value))
  }
  console.log('PASS: network failures keep the desktop available, foreign redirects stop, logs omit URLs')
}

try {
  const task = await start()
  const previousToken = await exerciseUI(task)
  await exerciseBoundary(task, previousToken)
  await exitWhileLoading(task, false)
  await exitWhileLoading(task, true)
  await navigationFailures(task)
} catch (error) {
  console.error(
    output
      .join('')
      .replace(/[a-f0-9]{64}/gi, '[redacted]')
      .slice(-3000),
  )
  throw error
} finally {
  await browser?.close().catch(() => {})
  proxy.close()
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
  fixture.closeAllConnections()
  fixture.close()
  rmSync(dir, { recursive: true, force: true })
}
