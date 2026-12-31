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
const variableValue = 'fixture-private-value'
const dialog = 'dialog[open][aria-label="手动操作"]'
const target = dialog + ' [data-desktop="connected"] canvas'
const input = dialog + ' textarea[aria-label="REPL输入"]:not([readonly]):enabled'
const log = dialog + ' [role="log"][aria-label="调试输出"]'
const tools = dialog + ' iframe[title="Chrome DevTools"]'
const button = (name) => dialog + ' button[aria-label="' + name + '"]:enabled'
const pasteSamples = [' clip-key-中文🧪!@#$% ', 'clip-button-尾部+&=🔵 ']
const imeSample = '输入测试'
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
  res.end(`<!doctype html><title>Fixture desktop</title><body id="fixture-body">Press G to select green
    <form><input type="password" autocomplete="off"><button>Submit</button></form>
    <script>
      const field = document.querySelector('input')
      const samples = ${JSON.stringify(pasteSamples)}
      const ime = ${JSON.stringify(imeSample)}
      let settled
      field.addEventListener('input', () => {
        clearTimeout(settled)
        settled = setTimeout(() => {
          const result = field.value === samples[0] ? 'key' : field.value === samples.join('') ? 'button'
            : field.value === samples.join('') + ime ? 'ime' : 'wrong'
          fetch('/paste/' + result)
        }, 180)
      })
      field.form.addEventListener('submit', (event) => {
        event.preventDefault()
        fetch('/paste/submit')
      })
      let dragging = false
      window.addEventListener('pointerdown', (event) => {
        dragging = Math.abs(event.clientX / innerWidth - 0.25) < 0.03 && Math.abs(event.clientY / innerHeight - 0.5) < 0.03
      })
      window.addEventListener('pointerup', (event) => {
        if (dragging && Math.abs(event.clientX / innerWidth - 0.75) < 0.03) fetch('/drag')
        dragging = false
      })
      window.addEventListener('click', (event) => {
        if (Math.abs(event.clientX / innerWidth - 0.5) < 0.03 && Math.abs(event.clientY / innerHeight - 0.5) < 0.03) fetch('/click')
      })
      window.addEventListener('wheel', (event) => {
        if (event.deltaY > 0) fetch('/wheel')
      })
      window.addEventListener('keydown', (event) => {
        if (event.key.toLowerCase() !== 'g') return
        event.preventDefault()
        localStorage.setItem('preferredColor', 'green')
        document.body.style.background = 'green'
        field.focus()
        fetch('/selected')
      })
      console.log('fixture-page-visible')
      fetch('/first-document-request')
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
    env: { ...process.env, TZ: timeZone, LOCALE: 'de-DE', CHECKIN_DATA_DIR: dir, CHECKIN_ORIGIN: origin },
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
    variables: { sample: variableValue },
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
      return basename(cmd) === 'Xvfb'
    } catch {
      return false
    }
  })
}

async function waitLog(page, text) {
  await page.waitForFunction(
    (selector, expected) =>
      [...document.querySelectorAll(selector)].some((el) => el.textContent.includes(expected)),
    { timeout: 10000 },
    log + ' [data-level]:not([data-level="INPUT"])',
    text,
  )
}

async function evaluateLine(page, code, expected) {
  const field = await page.waitForSelector(input, { visible: true })
  await field.focus()
  await page.keyboard.sendCharacter(code)
  await page.waitForSelector(button('执行命令'))
  // DevTools can take focus while its iframe finishes loading after a refresh.
  await field.press('Enter')
  await waitLog(page, expected)
}

async function exerciseRepl(page) {
  await page.click(button('控制台'))
  await evaluateLine(
    page,
    "await page.evaluate(() => { const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions(); return [navigator.language, locale, timeZone].join('|') })",
    'de-DE|de-DE|' + timeZone,
  )
  await evaluateLine(
    page,
    "const checkpoint = await page.title(); log('debug-local-only', vars.sample); checkpoint",
    'Fixture desktop',
  )
  await waitLog(page, 'debug-local-only ***')
  await evaluateLine(page, 'checkpoint.toUpperCase()', 'FIXTURE DESKTOP')
  const field = await page.waitForSelector(input)
  await field.press('ArrowUp')
  assert.equal(await field.evaluate((el) => el.value), 'checkpoint.toUpperCase()')
  await field.press('ArrowDown')
  assert.equal(await field.evaluate((el) => el.value), '')
  await evaluateLine(page, "throw Error('recover-' + (20 + 22))", 'recover-42')
  await evaluateLine(
    page,
    "const response = await fetch('/from-worker?key=' + vars.sample); response.status + 1",
    '205',
  )
  const fetchOutput = log + ' [data-level="FETCH"]'
  assert.match(
    await page.$eval(fetchOutput, (el) => el.textContent),
    /GET [^\s?]*\/from-worker\s+204\s+\d+ ms/,
  )
  assert.ok(!(await page.$eval(dialog, (el, value) => el.textContent.includes(value), variableValue)))
  const trace = dialog + ' input[aria-label="请求摘要"]'
  await page.click(trace)
  await evaluateLine(page, "await fetch('/no-trace'); 111 * 111", '12321')
  assert.ok(paths.includes('/no-trace'))
  assert.equal((await page.$$(fetchOutput)).length, 1)
  await page.click(button('脚本编辑器'))
  await page.waitForSelector(dialog + ' .monaco-editor .view-line')
  await page.click(button('载入模板'))
  await page.waitForFunction(() =>
    window.monaco?.editor.getEditors().some((ed) => ed.getValue().includes('/template')),
  )
  await page.evaluate(() => {
    const ed = window.monaco.editor.getEditors().find((editor) => editor.getValue().includes('/template'))
    ed.setValue(
      "await fetch('/whole-only')\nlog('selection-' + (10 + 1))\nreturn {status:'success', message:'whole-' + (10 + 2)}",
    )
    ed.setSelection({
      startLineNumber: 2,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: ed.getModel().getLineMaxColumn(2),
    })
    ed.focus()
  })
  await page.keyboard.down('Control')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Control')
  await waitLog(page, 'selection-11')
  assert.ok(!paths.includes('/whole-only'))
  await (await page.waitForSelector(button('运行整段'))).click()
  await waitLog(page, 'whole-12')
  assert.equal(paths.filter((path) => path === '/whole-only').length, 1)
  await page.click(button('脚本编辑器'))
  console.log(
    'PASS: persistent REPL, recovery after errors, private values, optional fetch trace, Monaco selection and full script',
  )
}

async function dragDivider(page, orientation) {
  const selector = dialog + ' [role="separator"][aria-orientation="' + orientation + '"]'
  const divider = await page.waitForSelector(selector, { visible: true })
  const pos = await divider.boundingBox()
  const x = pos.x + pos.width / 2
  const y = pos.y + pos.height / 2
  const vertical = orientation === 'vertical'
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - (vertical ? 90 : 0), y - (vertical ? 0 : 40), { steps: 5 })
  await page.mouse.up()
  const coord = vertical ? 'x' : 'y'
  await page.waitForFunction(
    (sel, key, before) => document.querySelector(sel).getBoundingClientRect()[key] < before - 20,
    {},
    selector,
    coord,
    pos[coord],
  )
}

async function exerciseDevTools(page, id) {
  await page.click(button('DevTools'))
  const frameElement = await page.waitForSelector(tools, { visible: true })
  await dragDivider(page, 'vertical')
  const frame = await frameElement.contentFrame()
  const show = async (panel) => {
    const tab = await frame.waitForSelector('pierce/#tab-' + panel, { visible: true })
    await tab.click()
  }
  await show('elements')
  await frame.waitForSelector('::-p-text(fixture-body)', { visible: true })
  assert.equal(new URL(frame.url()).origin, origin)
  assert.ok(proxy.upgrades.has('/api/runs/' + id + '/devtools'))
  await show('network')
  await frame.waitForSelector('::-p-text(first-document-request)', { visible: true })
  await show('console')
  await frame.waitForSelector('::-p-text(fixture-page-visible)', { visible: true })
  const prompt = await frame.waitForSelector('pierce/.cm-content[contenteditable="true"]', { visible: true })
  await prompt.click()
  await page.keyboard.type('document.body.dataset.probe = document.body.id.toUpperCase()')
  await page.keyboard.press('Enter')
  await frame.waitForSelector('::-p-text(FIXTURE-BODY)', { visible: true })
  await evaluateLine(page, 'await page.evaluate(() => document.body.dataset.probe)', 'FIXTURE-BODY')
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  assert.ok(!stored.includes('dataset.probe') && !stored.includes('debug-local-only'))
  await show('sources')
  await frame.waitForSelector('pierce/#tab-sources[aria-selected="true"]', { visible: true })
  console.log(
    'PASS: local Chrome DevTools connects to the task page, including events before the panel opens',
  )
}

async function exerciseDebugging(page, id) {
  await exerciseRepl(page)
  assert.ok(proxy.upgrades.has('/api/runs/' + id + '/repl'))
  await dragDivider(page, 'horizontal')
  await exerciseDevTools(page, id)
  const divider = dialog + ' [role="separator"][aria-orientation="vertical"]'
  const width = await page.$eval(divider, (el) => el.getAttribute('aria-valuenow'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector(target, { visible: true })
  await page.waitForSelector(tools, { visible: true })
  await page.waitForSelector(divider + '[aria-valuenow="' + width + '"]')
  await evaluateLine(page, "checkpoint + '-again'", 'Fixture desktop-again')
  assert.equal(paths.filter((p) => p === '/').length, 1, '重连和脚本调试不得重新访问入口')
  assert.equal(paths.filter((p) => p === '/whole-only').length, 1, '重连不得再次发送已执行的代码')
  await (await page.waitForSelector(button('重置环境'))).click()
  await waitLog(page, '已重置脚本环境')
  await evaluateLine(page, 'typeof checkpoint', '"undefined"')
  await page.click(button('清空输出'))
  await page.waitForFunction(
    (sel) => !document.querySelector(sel)?.textContent.includes('desktop-again'),
    {},
    log,
  )
  const viewport = page.viewport()
  for (const [width, height] of [
    [390, 840],
    [320, 560],
  ]) {
    await page.setViewport({ ...viewport, width, height })
    await page.waitForSelector(button('网页'))
    for (const tab of ['控制台', 'DevTools', '网页']) {
      await page.click(button(tab))
      await page.waitForSelector(button(tab) + '[aria-pressed="true"]')
      assert.ok(await page.$eval(dialog, (el) => el.scrollWidth <= el.clientWidth + 1))
    }
  }
  await page.setViewport(viewport)
  await page.waitForSelector(target, { visible: true })
  console.log(
    'PASS: splitters, layout persistence, reconnect without replay, environment reset and mobile tabs',
  )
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
  const startLogin = await page.waitForSelector('tr button[aria-label="手动操作"]:enabled', { visible: true })
  const started = page.waitForResponse(
    (r) => r.url() === origin + '/api/tasks/' + task.id + '/login' && r.request().method() === 'POST',
  )
  stall = Promise.withResolvers()
  await startLogin.click()
  const response = await started
  assert.equal(response.status(), 202)
  const { run, token } = await response.json()
  assert.equal(run.trigger, 'login')
  await until('入口请求到达', () => paths.includes('/'))
  await page.waitForSelector(target, { visible: true })
  const active = await latest(run.id)
  assert.ok(active.loginReady)
  assert.ok(!paths.includes('/ready'))
  stall.resolve()
  stall = undefined
  await until('加载模拟首页', () => paths.includes('/ready'))
  console.log('PASS: CDP canvas connects before the login page sends its first response')
  const deadline = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    timeStyle: 'medium',
    hourCycle: 'h23',
  }).format(active.startedAt + 3_600_000)
  await page.waitForFunction(
    (selector, expected) => document.querySelector(selector)?.textContent.includes(expected),
    {},
    dialog + ' footer',
    timeZone + ' ' + deadline,
  )
  assert.ok(
    await page.$eval(dialog, (el) => el.offsetWidth === innerWidth && el.offsetHeight === innerHeight),
  )
  assert.ok(await page.$(button('控制台') + '[aria-pressed="false"]'))
  assert.ok(await page.$(button('DevTools') + '[aria-pressed="false"]'))
  assert.equal(await page.$(tools), null, '默认不加载 DevTools')
  assert.ok(!desktopStopped())
  assert.ok(proxy.upgrades.has('/api/runs/' + run.id + '/desktop'), '桌面连接应经过代理认证')
  const loginUrl = origin + '/#/tasks/' + task.id + '/login'
  const runIds = async () => (await call('state')).runs.map((r) => r.id)
  assert.ok(page.url() === loginUrl, '登录链接只能包含任务路径')
  await page.goBack()
  await page.waitForSelector(dialog, { hidden: true })
  await page.waitForSelector('tr button[aria-label="返回操作"]:enabled')
  assert.ok((await latest(run.id)).loginReady, '后退应保留正在运行的登录浏览器')
  await page.goForward()
  await page.waitForSelector(target, { visible: true })
  assert.ok(page.url() === loginUrl)
  assert.deepEqual(await runIds(), [run.id], '前进应重连原任务')
  await page.reload({ waitUntil: 'domcontentloaded' })
  const canvas = await page.waitForSelector(target, { visible: true })
  assert.deepEqual(await runIds(), [run.id], '刷新页面应重新连接原任务')
  // The remote page checks the scaled coordinates, not just local mouse events.
  const { x, y, width, height } = await canvas.boundingBox()
  await page.mouse.move(x + width / 4, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + (3 * width) / 4, y + height / 2, { steps: 5 })
  await page.mouse.up()
  await until('网页收到拖动', () => paths.includes('/drag'), 6000)
  await canvas.click()
  await until('网页收到点击', () => paths.includes('/click'), 6000)
  await page.mouse.wheel({ deltaY: 120 })
  await until('网页收到滚轮', () => paths.includes('/wheel'), 6000)
  const pasteButton = dialog + ' button[aria-label="粘贴"]:enabled'
  await page.evaluate(() => navigator.clipboard.writeText('no-focused-input'))
  await page.click(pasteButton)
  const note = await page.waitForSelector(dialog + ' [role="alert"]', { timeout: 6000 })
  assert.match(await note.evaluate((el) => el.textContent), /先点击远端输入框/)
  await page.keyboard.press('g')
  await until('键盘输入送达模拟页', () => paths.includes('/selected'), 6000)
  await page.waitForFunction(
    (surface) => {
      const [r, g, b] = surface
        .getContext('2d')
        .getImageData(surface.width / 2, surface.height / 2, 1, 1).data
      return g > 90 && r < 40 && b < 40
    },
    { timeout: 6000 },
    canvas,
  )
  // The controller and the remote browser have independent clipboards.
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
  // Drive a real composition sequence in the local browser. Only the committed text should arrive.
  await page.waitForSelector(dialog + ' textarea[aria-label="网页输入"]:focus')
  const ime = await page.createCDPSession()
  try {
    for (const text of ['shuru', imeSample]) {
      await ime.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      })
    }
    await ime.send('Input.insertText', { text: imeSample })
  } finally {
    await ime.detach()
  }
  await until('输入法提交中文', () => pasteEvents().length > 2, 6000)
  assert.deepEqual(pasteEvents(), ['/paste/key', '/paste/button', '/paste/ime'])
  await exerciseDebugging(page, run.id)
  await page.click(dialog + ' button[aria-label="保存并退出"]:enabled')
  const saved = await ended(run.id)
  assert.equal(saved.status, 'success', saved.message)
  assert.equal(saved.screenshot, false)
  assert.equal(saved.loginReady, false)
  assert.ok(!paths.includes('/template'), '手动操作不应自动执行已保存的模板脚本')
  await until('回收登录桌面', desktopStopped, 5000)
  await page.waitForSelector(dialog + ' button[aria-label="关闭"]', { visible: true })
  assert.ok(page.url() === loginUrl)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('main [role="alert"]')
  await page.waitForSelector('tr button[aria-label="手动操作"]:enabled')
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
  for (const value of [
    token,
    'clip-key-',
    'clip-button-',
    imeSample,
    'no-focused-input',
    variableValue,
    'debug-local-only',
    'fixture-page-visible',
  ]) {
    assert.ok(!history.includes(value))
    assert.ok(!output.join('').includes(value))
  }
  assert.ok(!output.join('').includes('undefined'))
  console.log(
    'PASS: native Ctrl+V and paste button preserve Unicode and spaces without duplication or submit',
  )
  console.log('PASS: CDP click, drag, wheel, keyboard, Chinese composition, graceful close and profile reuse')
  return token
}

function channelSocket(id, channel, browserOrigin = origin, authenticated = true) {
  const url = origin.replace(/^http/, 'ws') + '/api/runs/' + id + '/' + channel
  return new WebSocket(url, channel === 'desktop' ? 'binary' : [], {
    origin: browserOrigin,
    headers: authenticated ? { Authorization: authorization } : {},
    handshakeTimeout: 5000,
  })
}
// Inspect only the local test's authorization boundary. No application data may precede authentication.
async function rejected(id, channel, token, browserOrigin = origin) {
  const socket = channelSocket(id, channel, browserOrigin)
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
    assert.equal(bytes, 0, channel + ' 未授权时不应收到会话数据')
    assert.ok(opened || denied, '需要实际验证拒绝请求，网络错误不能当作通过')
  } finally {
    socket.terminate()
  }
}
async function connectedCanvas(run, token) {
  const socket = channelSocket(run.id, 'desktop')
  try {
    const firstFrame = once(socket, 'message', { signal: AbortSignal.timeout(8000) })
    socket.on('open', () => socket.send(token))
    const [data, binary] = await firstFrame
    assert.equal(binary, true)
    const magic = data.subarray(0, 8).toString('hex')
    assert.ok(magic.startsWith('ffd8ff') || magic === '89504e470d0a1a0a', '首帧应为 JPEG 或 PNG 画面')
    return socket
  } catch (error) {
    socket.terminate()
    throw error
  }
}
async function connectAndCancel(run, token) {
  const socket = await connectedCanvas(run, token)
  try {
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
  await until('第二次手动操作就绪', async () => (await latest(run.id))?.loginReady)
  const channels = ['desktop', 'repl', 'devtools']
  await Promise.all(
    channels.map(async (channel) => {
      const unauthenticated = channelSocket(run.id, channel, origin, false)
      await assert.rejects(once(unauthenticated, 'open'), /Unexpected server response: 401/)
      await rejected(run.id, channel, token, 'https://different.invalid')
      await rejected(run.id, channel, previousToken)
      await rejected(run.id, channel, undefined)
    }),
  )
  const first = await connectedCanvas(run, token)
  const disconnected = once(first, 'close', { signal: AbortSignal.timeout(5000) })
  first.close()
  await disconnected
  assert.ok((await latest(run.id)).loginReady, '画面断线不应终止正在操作的页面')
  await connectAndCancel(run, token)
  await Promise.all(channels.map((channel) => rejected(run.id, channel, token)))
  await until('取消后回收登录桌面', desktopStopped, 5000)
  assert.ok(!JSON.stringify(await call('state')).includes(token))
  assert.ok(!output.join('').includes(token))
  console.log(
    'PASS: auth, origin, missing and stale token rejection on all channels, CDP frames, reconnect and cleanup',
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
