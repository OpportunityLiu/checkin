// For an isolated, disposable runtime image. Never targets an existing installation.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { binaryInfo } from 'cloakbrowser'
import puppeteer from 'puppeteer-core'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fixtureUser, startTestProxy } from './proxy.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'checkin-smoke-'))
const proxy = await startTestProxy()
const { origin, call } = proxy
// Only the temporary service gets this zone. The dashboard browser keeps the image default.
// Avoid starting a real-time retry test in the last few minutes of a day.
const timeZone = [6, 7].includes(new Date().getUTCHours()) ? 'America/New_York' : 'America/Los_Angeles'
const logStamp = new Intl.DateTimeFormat('sv-SE', {
  timeZone,
  dateStyle: 'short',
  timeStyle: 'medium',
}).format
const uiDate = (at) => logStamp(at).slice(5).replace('-', '/')
const uiClock = (at) => logStamp(at).slice(-8)
const morning = { time: '08:00', sigma: 20, tau: 20, before: 60, after: 120 }
const evening = { time: '19:30', sigma: 8, tau: 15, before: 20, after: 40 }
const bundled = binaryInfo()
const linuxVersions = { x64: '146.0.7680.177.5', arm64: '146.0.7680.177.3' }
assert.equal(bundled.platform, 'linux-' + process.arch)
assert.equal(bundled.version, linuxVersions[process.arch], '浏览器版本与目标架构不匹配')
assert.equal(bundled.installed, true, '镜像未包含浏览器')
assert.equal(bundled.tier, 'free')
// Count actual Chromium browser parents for our temporary profiles, ignoring
// renderers, zygotes and utilities (all have a --type argument).
function activeBrowsers() {
  return readdirSync('/proc').filter((pid) => {
    if (!/^\d+$/.test(pid)) return false
    try {
      const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')
      return (
        args.some((arg) => arg.startsWith('--user-data-dir=' + tmp + '/profiles/')) &&
        !args.some((arg) => arg.startsWith('--type='))
      )
    } catch {
      return false // process exited
    }
  })
}
const fixture = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end('<h1>签到测试</h1><button id="checkin" onclick="this.textContent=\'Done\'">Sign</button>')
})
fixture.listen(0, '127.0.0.1')
await once(fixture, 'listening')
const env = {
  ...process.env,
  TZ: timeZone,
  CHECKIN_DATA_DIR: tmp,
  CHECKIN_ORIGIN: origin,
}
const child = spawn(process.execPath, ['scripts/start.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env })
const exited = once(child, 'exit')
// Inspect the same two streams Docker collects, independently of the Web API.
const output = { stdout: [], stderr: [] }
for (const stream of ['stdout', 'stderr']) {
  createInterface({ input: child[stream] }).on('line', (line) => {
    output[stream].push(line)
    // Keep the full stress fixture in memory without flooding the test runner.
    if (!line.includes('name="长日志"')) process[stream].write(line + '\n')
  })
}
function runLines(run, stream) {
  const context = `task=${run.taskId} run=${run.id} trigger=${run.trigger}`
  return output[stream].filter((line) => line.includes(context))
}
async function checkLifecycle(run, status) {
  const lines = () => [...runLines(run, 'stdout'), ...runLines(run, 'stderr')]
  const ends = () => lines().filter((line) => line.includes('END status='))
  await waitFor(() => ends().length > 0)
  assert.equal(lines().filter((line) => line.includes('START')).length, 1)
  assert.equal(ends().length, 1)
  assert.ok(ends()[0].includes('END status=' + status), '结束日志应与运行记录状态一致')
}
async function expectRefresh(reader) {
  let event = ''
  while (!event.includes('\n\n')) {
    const { value, done } = await reader.read()
    assert.ok(!done, '未收到刷新事件，连接已关闭')
    event += value
  }
  assert.match(event, /^data: refresh\n\n/)
}

async function waitFor(test) {
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw new Error('应用提前退出')
    if (await test()) return
    await sleep(250)
  }
  throw new Error('等待运行结果超时')
}

async function verifyLongLogs(page, add, click) {
  const template = await call('templates', {
    name: '长日志',
    url: 'http://127.0.0.1:' + fixture.address().port + '/',
    script: `
      const line = 'log-head|'.padEnd(1496, '.') + vars.sample + '|译📋'.repeat(5000) + '|log-tail'
      log(line)
      for (let i = 0; i < 170; i++) log('sequence-' + i)
      console.error(line)
      return { status: 'success', message: 'result-head|' + '长'.repeat(4096) + vars.sample + '|result-tail' }
    `,
  })
  const task = await add('长日志', false, template.id)
  const run = await call('tasks/' + task.id + '/run', {})
  const path = 'runs/' + run.id
  await checkLifecycle(run, 'success')
  await waitFor(
    () =>
      runLines(run, 'stdout').some((entry) => entry.includes('|result-tail')) &&
      runLines(run, 'stderr').some((entry) => entry.includes('|log-tail')),
  )
  const detail = await call(path)
  const line = 'log-head|'.padEnd(1496, '.') + '***' + '|译📋'.repeat(5000) + '|log-tail'
  const result = 'result-head|' + '长'.repeat(4096) + '***|result-tail'
  assert.equal(detail.status, 'success')
  assert.ok(detail.message === result, '完整保留长结果并遮盖末尾变量')
  const messages = detail.logs.map((entry) => entry.message)
  assert.ok(messages.includes(line) && messages.includes('[ERROR] ' + line), '长日志两端和中间必须完整')
  assert.deepEqual(
    messages.filter((m) => m.startsWith('sequence-')),
    Array.from({ length: 170 }, (_, i) => 'sequence-' + i),
  )
  for (const stream of ['stdout', 'stderr']) {
    const text = runLines(run, stream).join('\n')
    assert.ok(text.includes('log-head|') && text.includes('|log-tail') && text.includes('***'), stream)
    for (const token of [/译/g, /📋/gu])
      assert.equal(text.match(token)?.length, 5000, stream + ' Unicode 内容不应截断或损坏')
    assert.ok(!/private-test-value|已截断|�/.test(text), stream)
  }
  const stdout = runLines(run, 'stdout').join('\n')
  assert.ok(stdout.includes('sequence-169') && stdout.includes('|result-tail'))

  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await click('a[title="长日志"]')
  const href = '/api/' + path + '/logs'
  const download = await page.waitForSelector('dialog[open] a[href="' + href + '"]', { visible: true })
  await page.waitForFunction(() =>
    document.querySelector('dialog[open]')?.textContent.includes('sequence-169'),
  )
  const displayed = await page.$eval('dialog[open]', (el) => el.textContent)
  assert.ok(displayed.includes(line) && displayed.includes(result), '网页须显示完整日志和结果')
  assert.ok(displayed.includes(timeZone) && displayed.includes(uiDate(detail.createdAt)))
  assert.ok(displayed.includes(uiClock(detail.startedAt) + ' 开始'))
  assert.deepEqual(
    await page.$$eval('dialog[open] time', (nodes) => nodes.map((node) => node.textContent)),
    detail.logs.map((entry) => uiClock(entry.at)),
  )
  const attachment = await proxy.request(await download.evaluate((a) => a.getAttribute('href')))
  assert.equal(attachment.status, 200)
  assert.match(attachment.headers.get('content-type'), /^text\/plain;\s*charset=utf-8/i)
  assert.match(attachment.headers.get('content-disposition'), /^attachment/i)
  const text = await attachment.text()
  assert.ok(text.includes(line) && text.includes('sequence-169') && text.includes(result), '附件须保留全文')
  assert.ok(text.startsWith(`Checkin task=${task.id} run=${run.id} trigger=manual (${timeZone})\n`))
  const last = detail.logs.find((entry) => entry.message === 'sequence-169')
  assert.ok(text.includes(`\n${logStamp(last.at)} sequence-169\n`))
  assert.ok(text.endsWith(`${logStamp(detail.endedAt)} status=success ${result}\n`))
  for (const value of [displayed, text, JSON.stringify(detail)])
    assert.ok(!/private-test-value|已截断|�/.test(value), '任何输出均须脱敏且保持原文')
  console.log('PASS: full Unicode logs, 170 ordered entries, redaction and server time in UI and download')
}

const route = (page) => new URL(page.url()).hash.split('?')[0]

async function backFromDraft(page, discard) {
  const before = page.url()
  const prompts = []
  const answer = async (dialog) => {
    prompts.push(dialog.type())
    if (discard) await dialog.accept()
    else await dialog.dismiss()
  }
  page.on('dialog', answer)
  await page.goBack()
  await page.waitForFunction((url, leave) => (location.href !== url) === leave, {}, before, discard)
  page.off('dialog', answer)
  assert.deepEqual(prompts, ['confirm'])
}

async function verifyNavigation(page, click, first) {
  const task = '#/tasks/' + first.taskId
  const search = 'input[aria-label="搜索任务或模板"]'
  await click('::-p-text(已暂停)')
  await page.type(search, '手动')
  const list = await page.evaluate(() => location.href)
  const params = new URLSearchParams(new URL(list).hash.split('?')[1])
  assert.equal(params.get('q'), '手动')
  assert.equal(params.get('filter'), 'paused')

  await click('a[title="手动"]')
  const picker = 'dialog[open] select[aria-label="查看运行记录"]'
  await page.waitForSelector(picker + ' option[value="' + first.id + '"]')
  assert.equal(route(page), task + '/history')
  assert.notEqual(await page.$eval(picker, (el) => el.value), String(first.id))
  await page.select(picker, String(first.id))
  const selected = async () => {
    await page.waitForSelector('dialog[open] a[href="/api/runs/' + first.id + '/logs"]')
    assert.equal(route(page), task + '/history/' + first.id)
    assert.equal(await page.$eval(picker, (el) => el.value), String(first.id))
  }
  await selected()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await selected()

  await click('dialog[open] ::-p-text(编辑任务)')
  const name = 'dialog[open] input[placeholder="输入任务名称"]'
  await page.waitForSelector(name)
  assert.equal(route(page), task + '/edit')
  await page.type(name, '草稿')
  await backFromDraft(page, false)
  assert.equal(await page.$eval(name, (el) => el.value), '手动草稿')
  await backFromDraft(page, true)
  await selected()
  await page.goBack()
  await page.waitForSelector('dialog[open]', { hidden: true })
  await page.waitForSelector(search)
  assert.equal(page.url(), list)
  assert.equal(await page.$eval(search, (el) => el.value), '手动')
  assert.equal(await page.$eval('button[aria-pressed="true"]', (el) => el.textContent), '已暂停')
  await page.goForward()
  await selected()
  console.log('PASS: selected run reload, draft protection, history back/forward and list filters')
}

async function verifyRetry(page, add, click) {
  const template = await call('templates', {
    name: '重试测试',
    url: 'http://127.0.0.1:' + fixture.address().port + '/',
    script: `await page.waitForSelector('#checkin')
             return { status: 'failed', message: '模拟失败' }`,
  })
  const task = await add('重试测试', true, template.id)
  const db = new DatabaseSync(join(tmp, 'checkin.db'))
  try {
    const now = Date.now()
    db.prepare('UPDATE tasks SET plan=?,nextAt=? WHERE id=?').run(
      JSON.stringify({ [morning.time]: now }),
      now,
      task.id,
    )
    const state = async () => (await call('state?summary=1')).tasks.find((t) => t.id === task.id)
    await waitFor(async () => (await state()).retry?.attempt === 1)
    const waiting = await state()
    const first = await call('runs/' + waiting.retry.runId)
    assert.equal(first.trigger, 'schedule')
    assert.equal(first.retryAt, first.endedAt + 60_000)
    await checkLifecycle(first, 'failed')
    const notice = '已安排第 1 次自动重试 · ' + logStamp(first.retryAt)
    assert.ok(first.logs.some((l) => l.message === notice))
    assert.ok(runLines(first, 'stdout').some((l) => l.includes(notice)))
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('a[title="重试测试"]')
    const row = await page.$eval('a[title="重试测试"]', (el) => el.closest('tr').textContent)
    assert.ok(row.includes('第 1 次重试 ' + uiDate(first.retryAt)))

    // Fast-forward just the waiting retry in the disposable database.
    db.prepare('UPDATE runs SET retryAt=? WHERE id=?').run(Date.now(), first.id)
    await waitFor(async () => (await state()).retry?.attempt === 2)
    const second = await call('runs/' + (await state()).retry.runId)
    await checkLifecycle(second, 'failed')
    assert.equal(second.trigger, 'retry')
    assert.equal(second.retryOf, first.id)
    assert.equal(second.retryAt, second.endedAt + 120_000)
    assert.ok(runLines(second, 'stdout').some((l) => l.includes('来源 #' + first.id)))
    await click('a[title="重试测试"]')
    await page.waitForFunction(
      (at) => document.querySelector('dialog[open]')?.textContent.includes('第 2 次自动重试 ' + at),
      {},
      uiDate(second.retryAt),
    )
    await click('button[title="查看上一次失败的运行记录"]')
    await page.waitForSelector('dialog[open] a[href="/api/runs/' + first.id + '/logs"]')
    await click('dialog[open] ::-p-text(取消重试)')
    await waitFor(async () => (await state()).retry === null)
    const cancelled = await call('runs/' + second.id)
    assert.equal(cancelled.status, 'failed')
    assert.ok(cancelled.logs.some((l) => l.message.includes('用户已取消')))
    assert.equal((await state()).nextAt, waiting.nextAt)
    console.log('PASS: scheduled failure, browser retry, dashboard, source logs and retry cancellation')
  } finally {
    db.close()
  }
}

async function verifyConsole(add, first, templateId) {
  const browser = await puppeteer.launch({
    executablePath: bundled.binaryPath,
    pipe: true,
    defaultViewport: { width: 1280, height: 875 },
  })
  try {
    const page = await browser.newPage()
    await page.authenticate(fixtureUser)
    page.setDefaultTimeout(12000)
    const click = async (selector) => {
      const element = await page.waitForSelector(selector, { visible: true })
      await element.click()
    }
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[title="执行器在线"]')
    const summary = await call('state?summary=1')
    assert.equal(summary.timeZone, timeZone)
    const timed = summary.tasks.find((task) => task.name === '定时')
    const previous = summary.runs.find((run) => run.taskId === timed.id)
    const next = uiClock(timed.nextAt)
    assert.ok(next >= '07:00:00' && next <= '10:00:00', '下次执行应在服务时区的早间窗口内')
    const metric = await page.$eval('div[title="定时"]', (el) => el.textContent)
    assert.ok(metric.includes(timeZone) && metric.includes(uiDate(timed.nextAt)))
    const row = await page.$eval('a[title="定时"]', (el) => el.closest('tr').textContent)
    assert.ok(row.includes('下次 ' + uiDate(timed.nextAt)) && row.includes(uiDate(previous.startedAt)))
    await click('main h1 + button')
    await page.waitForSelector('dialog[open]')
    assert.equal(await page.$eval('section[aria-label="每日时间点"] small', (el) => el.textContent), timeZone)
    const field = (label) => 'input[aria-label="' + label + '"]'
    const params = ['基准时间', '正态标准差', '指数平均延迟', '最多提前', '最多延后']
    const defaults = await Promise.all(params.map((name) => page.$eval(field(name), (el) => el.value)))
    assert.equal(route(page), '#/tasks/new')
    assert.deepEqual(defaults, ['08:00', '20', '20', '60', '120'])
    await page.keyboard.press('Escape')
    await page.waitForSelector('dialog[open]', { hidden: true })
    await click('main h1 + button')
    await page.waitForSelector('dialog[open]')
    await page.mouse.click(20, 400)
    await page.waitForSelector('dialog[open]', { hidden: true })
    const toggle = '[aria-label="定时 定时调度"]'
    for (const enabled of [false, true, false]) {
      const response = page.waitForResponse((r) => r.request().method() === 'PUT')
      await click(toggle)
      assert.equal((await response).status(), 200)
      await page.waitForSelector(toggle + '[aria-checked="' + enabled + '"]:enabled')
      const current = (await call('state')).tasks.find((t) => t.name === '定时')
      assert.equal(current.enabled, enabled)
      assert.equal(current.nextAt !== null, enabled)
    }
    await click('[aria-label="编辑任务"]')
    await click('::-p-text(添加变量)')
    await page.type(field('变量名 2'), 'cookie')
    const pending = field('变量值 2')
    for (const value of ['', 'private-cookie-fixture']) {
      if (value) await page.type(pending, value)
      await click('dialog button[type="submit"]:not([value])')
      await page.waitForSelector('dialog[open]', { hidden: true })
      const snapshot = await call('state')
      const task = snapshot.tasks.find((t) => t.name === '定时')
      assert.deepEqual(task.variableNames, ['sample', 'cookie'])
      assert.deepEqual(task.emptyVariableNames, value ? [] : ['cookie'])
      assert.doesNotMatch(JSON.stringify(snapshot), /private-cookie-fixture|private-test-value/)
      await click('[aria-label="编辑任务"]')
      await page.waitForSelector(pending)
      assert.equal(await page.$eval(field('变量名 2'), (el) => el.value), 'cookie')
      await page.focus(pending)
      assert.equal(await page.$eval(pending, (el) => el.value), '')
      assert.equal(await page.$eval(pending, (el) => el.placeholder), value ? '已保存，留空保留' : '待填写')
    }
    await page.waitForSelector('input[placeholder="已保存，留空保留"]')
    const variable = field('变量值 1')
    assert.equal(await page.$('dialog input[type=password]'), null)
    const draft = 'sample=' + 'long-cookie-fixture-'.repeat(12)
    const checkDraft = async (focused) => {
      const view = await page.$eval(variable, (el) => {
        const mask = el.nextElementSibling
        return {
          value: el.value,
          type: el.type,
          autocomplete: el.autocomplete,
          focused: el.matches(':focus'),
          opacity: getComputedStyle(el).opacity,
          mask: mask?.getClientRects().length ? mask.textContent : '',
        }
      })
      assert.deepEqual(view, {
        value: draft,
        type: 'text',
        autocomplete: 'off',
        focused,
        opacity: focused ? '1' : '0',
        mask: focused ? '' : '•'.repeat(draft.length),
      })
    }
    await page.focus(variable)
    await page.keyboard.sendCharacter(draft)
    await checkDraft(true)
    await page.keyboard.press('Tab')
    await checkDraft(false)
    await page.focus(variable)
    await checkDraft(true)
    await page.keyboard.press('Home')
    await page.waitForFunction((selector) => document.querySelector(selector).scrollLeft === 0, {}, variable)

    // Drag a real native text selection across the dialog edge. Accidentally invoking
    // close() would first ask to discard changes, even if that prompt is dismissed.
    const { x, y, outside } = await page.$eval(variable, (el) => {
      const input = el.getBoundingClientRect()
      return {
        x: input.left + 3,
        y: input.top + input.height / 2,
        outside: el.closest('dialog').getBoundingClientRect().right + 30,
      }
    })
    const prompts = []
    const dismiss = async (prompt) => {
      prompts.push(prompt.message())
      await prompt.dismiss()
    }
    page.on('dialog', dismiss)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(outside, y, { steps: 12 })
    await page.waitForFunction(
      (selector) => {
        const input = document.querySelector(selector)
        return input.scrollLeft > 0 && input.selectionEnd === input.value.length
      },
      {},
      variable,
    )
    await page.mouse.up()
    page.off('dialog', dismiss)
    assert.deepEqual(prompts, [])
    assert.ok(await page.$('dialog[open]'))
    assert.deepEqual(await page.$eval(variable, (el) => [el.selectionStart, el.selectionEnd]), [
      0,
      draft.length,
    ])
    await checkDraft(true)
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    assert.equal(await page.$eval(variable, (el) => el.value), '')
    const set = (label, value) =>
      page.$eval(
        field(label),
        (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v))
          el.dispatchEvent(new Event('input', { bubbles: true }))
        },
        value,
      )
    const curve = () =>
      page.$eval('svg[aria-label="触发概率分布"] path:last-child', (el) => el.getAttribute('d'))
    const initial = await curve()
    await page.type('input[placeholder="输入任务名称"]', '测试')
    await click('[aria-label="添加时间点"]')
    await set('基准时间', morning.time)
    await page.waitForSelector('[role="alert"]')
    await set('基准时间', evening.time)
    await set('正态标准差', evening.sigma)
    await set('指数平均延迟', evening.tau)
    await set('最多提前', evening.before)
    await set('最多延后', evening.after)
    const changed = await curve()
    assert.notEqual(changed, initial)
    await click('[aria-label="添加时间点"]')
    await click('[aria-label="移除时间点"]')
    await click('[aria-label="选择 08:00"]')
    assert.equal(await curve(), initial)
    await click('[aria-label="选择 19:30"]')
    assert.equal(await curve(), changed)
    await click(field('启用调度'))
    if (process.env.CHECKIN_PREVIEW_DIR) {
      const form = await page.waitForSelector('dialog[open]')
      await form.screenshot({ path: join(process.env.CHECKIN_PREVIEW_DIR, 'schedule.png') })
    }
    for (const width of [375, 320, 1280]) {
      await page.setViewport({ width, height: 875 })
      assert.ok(
        await page.$eval('section[aria-label="每日时间点"]', (el) => el.scrollWidth <= el.clientWidth + 1),
      )
    }
    await click('button[type="submit"]:not([value])')
    await page.waitForSelector('dialog[open]', { hidden: true })
    await page.waitForSelector('a[title="定时测试"]')
    const saved = (await call('state')).tasks.find((t) => t.name === '定时测试')
    assert.deepEqual(saved.schedule.points, [morning, evening])
    assert.ok(saved.enabled && saved.nextAt)
    await click('[aria-label="编辑任务"]')
    await click('[aria-label="选择 19:30"]')
    assert.equal(await curve(), changed)
    await click('dialog[open] button[aria-label="关闭"]')
    await page.waitForSelector('dialog[open]', { hidden: true })
    await click('nav a:last-child')
    await page.waitForSelector('a[title="测试"]')
    assert.equal(route(page), '#/templates')
    const templates = await page.$eval('section[aria-label="模板列表"]', (el) => el.textContent)
    assert.ok(templates.includes(timeZone) && templates.includes(uiDate(summary.templates[0].updatedAt)))
    await page.goBack()
    await page.waitForSelector('a[title="定时测试"]')
    assert.ok(['', '#/tasks'].includes(route(page)))
    assert.equal(await page.$('dialog[open]'), null)
    await page.goForward()
    await click('a[title="测试"]')
    await page.waitForSelector('.monaco-editor .view-line')
    assert.equal(route(page), '#/templates/' + templateId + '/edit')
    await page.waitForFunction(() => window.monaco?.editor?.getEditors()?.length > 0)
    const hints = await page.evaluate(async () => {
      const ed = window.monaco.editor.getEditors()[0]
      const model = ed.getModel()
      const original = model.getValue()
      try {
        const sample = 'await page.waitForSelector("form")\nreturn await page.title()'
        model.setValue(sample)
        const service = await window.monaco.languages.typescript.getJavaScriptWorker()
        const worker = await service(model.uri)
        const id = model.uri.toString()
        const hover = await worker.getQuickInfoAtPosition(id, sample.indexOf('Selector'))
        const completion = await worker.getCompletionsAtPosition(id, sample.indexOf('.') + 1, {})
        const help = await worker.getSignatureHelpItems(id, sample.indexOf('(') + 1, {})
        return {
          hover: hover?.displayParts?.map((p) => p.text).join(''),
          methods: completion?.entries?.map((e) => e.name) ?? [],
          parameters: help?.items[0].parameters.map((p) => p.name),
        }
      } finally {
        model.setValue(original)
        ed.focus()
      }
    })
    assert.match(hints.hover, /Page\.waitForSelector/)
    assert.ok(hints.methods.includes('waitForFunction') && hints.methods.includes('screenshot'))
    assert.deepEqual(hints.parameters, ['selector', 'options'])
    console.log(
      'PASS: default schedule, variable focus and masking, drag selection, dialog dismissal, Puppeteer hover, member completion and signature help',
    )
    await page.waitForFunction(() => window.monaco.editor.getEditors()[0].hasTextFocus())
    await page.keyboard.down('Control')
    await page.keyboard.press('Home')
    await page.keyboard.up('Control')
    await page.keyboard.type('// edited')
    await page.keyboard.press('Enter')
    await backFromDraft(page, false)
    await click('button[type="submit"]')
    await page.waitForSelector('[aria-label="编辑模板"]')
    assert.ok((await call('state')).templates[0].script.includes('// edited'))
    for (const [selector, path, title] of [
      ['button[aria-label="复制模板"]', '#/templates/' + templateId + '/copy', '复制模板'],
      ['main h1 + button', '#/templates/new', '新建模板'],
    ]) {
      await click(selector)
      await page.waitForSelector('form h1')
      assert.equal(route(page), path)
      assert.equal(await page.$eval('form h1', (el) => el.textContent), title)
      await page.goBack()
      await page.waitForSelector('a[title="测试"]')
    }
    console.log(
      'PASS: dashboard, multi-point schedule edit, probability curve, mobile layout, persistence and Monaco',
    )
    await verifyLongLogs(page, add, click)
    await click('dialog[open] button[aria-label="关闭"]')
    await page.waitForSelector('dialog[open]', { hidden: true })
    await verifyNavigation(page, click, first)
    await verifyRetry(page, add, click)
  } finally {
    await browser.close()
  }
}
try {
  await waitFor(async () => {
    try {
      return (await call('state')).workerOnline
    } catch {
      return false
    }
  })
  const empty = await call('state')
  assert.equal(empty.tasks.length, 0)
  assert.equal(empty.timeZone, timeZone)
  for (const path of ['/', '/api/state', '/api/events']) {
    assert.equal((await fetch(origin + path)).status, 401)
  }
  const foreign = await proxy.request('/api/state', { headers: { Origin: 'https://different.invalid' } })
  assert.equal(foreign.status, 403)
  assert.equal((await proxy.request('/monaco/vs/loader.js')).status, 200)
  // Both the initial event and a subsequent update must arrive before the response ends.
  const events = await proxy.request('/api/events')
  assert.equal(events.status, 200)
  assert.match(events.headers.get('content-type'), /^text\/event-stream/)
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
  await expectRefresh(reader)
  const url = 'http://127.0.0.1:' + fixture.address().port + '/'
  const template = await call('templates', {
    name: '测试',
    url,
    script: `
    log(vars.sample)
    log('fixture-direct', vars.sample)
    console.log('fixture-log', vars.sample)
    console.info('fixture-info', vars.sample)
    console.debug('fixture-debug', vars.sample)
    console.warn('fixture-warn', vars.sample)
    console.error('fixture-error', vars.sample)
    await page.click('#checkin')
    await page.waitForFunction(()=>document.querySelector('button').textContent==='Done')
    await new Promise(res=>setTimeout(res,1800))
    return { status:'success',message:'复核通过' }
  `,
  })
  await expectRefresh(reader)
  await reader.cancel()
  console.log('PASS: proxy authentication, origin checks and live event stream')
  const add = (name, enabled, templateId = template.id) =>
    call('tasks', {
      templateId,
      name,
      variables: { sample: 'private-test-value' },
      enabled,
      screenshot: false,
      schedule: { points: [morning] },
    })
  const manual = await add('手动', false)
  const timed = await add('定时', true)
  const db = new DatabaseSync(join(tmp, 'checkin.db'))
  const a = await call('tasks/' + manual.id + '/run', {})
  await waitFor(async () => (await call('state')).runs.some((r) => r.id === a.id && r.startedAt))
  // Only adjust the simulated trigger in this test's private temporary database.
  const triggerAt = Date.now()
  db.prepare('UPDATE tasks SET plan=?,nextAt=? WHERE id=?').run(
    JSON.stringify({ [morning.time]: triggerAt }),
    triggerAt,
    timed.id,
  )
  db.close()
  let snapshot
  const observed = new Set()
  await waitFor(async () => {
    snapshot = await call('state')
    const browsers = activeBrowsers()
    assert.ok(browsers.length <= 1, '手动与定时任务同时占用了浏览器')
    for (const pid of browsers) {
      if (observed.has(pid)) continue
      const executable = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')[0]
      assert.equal(executable, bundled.binaryPath)
      observed.add(pid)
    }
    assert.ok(snapshot.runs.filter((r) => r.status === 'running').length <= 1)
    return snapshot.runs.length === 2 && snapshot.runs.every((r) => r.endedAt)
  })
  const [first, second] = snapshot.runs.sort((a, b) => a.id - b.id)
  assert.equal(observed.size, 2, '应先后观察到两个独立的浏览器进程')
  assert.equal(activeBrowsers().length, 0)
  assert.deepEqual([first.trigger, second.trigger], ['manual', 'schedule'])
  assert.ok(first.endedAt <= second.startedAt)
  for (const r of [first, second]) {
    assert.equal(r.status, 'success', r.message)
    assert.ok(r.startedAt && r.endedAt >= r.startedAt)
    assert.ok(r.logs.some((l) => l.message === '***'))
    await checkLifecycle(r, 'success')
    // Worker output and SQLite sample Date.now() separately and may straddle a second.
    const stamps = new Set()
    for (let second = Math.floor(r.startedAt / 1000); second <= r.endedAt / 1000; second++) {
      stamps.add(logStamp(second * 1000))
    }
    for (const method of ['direct', 'log', 'info', 'debug', 'warn', 'error']) {
      const level = ['direct', 'log'].includes(method) ? 'INFO' : method.toUpperCase()
      const stream = ['WARN', 'ERROR'].includes(level) ? 'stderr' : 'stdout'
      const marker = 'fixture-' + method
      assert.ok(
        r.logs.some((l) => l.message.includes(marker) && l.message.includes('***')),
        marker,
      )
      const lines = runLines(r, stream).filter((line) => line.includes(marker))
      assert.equal(lines.length, 1, marker + ' must appear once on ' + stream)
      assert.ok(stamps.has(lines[0].split(' [Checkin] ')[0]), stream + ' 应按服务时区记录运行时间')
      assert.ok(lines[0].includes(level) && lines[0].includes('***'), marker)
    }
  }
  assert.ok(!JSON.stringify(snapshot).includes('private-test-value'))
  assert.ok(second.createdAt < first.endedAt, '定时任务应在手动任务执行期间排队')
  const pending = await call('tasks/' + manual.id + '/run', {})
  await waitFor(async () => {
    const run = (await call('state')).runs.find((r) => r.id === pending.id)
    assert.ok(!run.endedAt, '应在任务结束之前看到调试输出')
    return run.status === 'running' && runLines(run, 'stdout').some((line) => line.includes('fixture-debug'))
  })
  await call('runs/' + pending.id + '/cancel', {})
  await waitFor(async () =>
    (await call('state')).runs.some((r) => r.id === pending.id && r.status === 'cancelled'),
  )
  await checkLifecycle(pending, 'cancelled')
  const rerun = await call('tasks/' + manual.id + '/run', {})
  await waitFor(async () => (await call('state')).runs.some((r) => r.id === rerun.id && r.endedAt))
  assert.equal((await call('tasks/' + manual.id + '/runs'))[0].status, 'success')
  console.log(
    'PASS: production UI, API, worker, CloakBrowser ' +
      bundled.version +
      ', redaction and single-browser manual + timer queue',
  )
  await verifyConsole(add, first, template.id)
  const stale = await proxy.request('/api/tasks/' + timed.id, {
    method: 'DELETE',
    headers: { Origin: origin, 'If-Match': '"' + timed.updatedAt + '"' },
  })
  assert.equal(stale.status, 412)
  assert.match((await stale.json()).error, /其他页面更新/)
  console.log('PASS: proxied If-Match, toggle off/on/off and stale update protection')
  const failureTemplate = await call('templates', {
    name: '异常日志',
    url,
    script: "throw new Error('fixture-failure ' + vars.sample)",
  })
  const failureTask = await add('异常日志', false, failureTemplate.id)
  const failure = await call('tasks/' + failureTask.id + '/run', {})
  await checkLifecycle(failure, 'failed')
  const [failed] = await call('tasks/' + failureTask.id + '/runs')
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /fixture-failure.*\*\*\*/)
  assert.match(runLines(failure, 'stderr').join('\n'), /fixture-failure.*\*\*\*/)
  assert.doesNotMatch(JSON.stringify(output), /private-test-value|private-cookie-fixture/)
  assert.doesNotMatch(JSON.stringify(failed), /private-test-value/)
  console.log('PASS: live Worker stdout/stderr, log levels, redaction, completion, cancellation and errors')
} finally {
  proxy.close()
  child.kill('SIGTERM')
  fixture.close()
  await exited
}
