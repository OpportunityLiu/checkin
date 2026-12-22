import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test, { type TestContext } from 'node:test'
import { createScriptFetch } from '../worker/script-fetch'

async function fixture(t: TestContext) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (url.pathname === '/slow') return
    let body = ''
    for await (const data of req) body += data
    if (url.pathname === '/redirect') {
      res
        .writeHead(Number(url.searchParams.get('code') || 302), {
          Location: url.searchParams.get('to') || '/echo',
        })
        .end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Set-Cookie', ['x=1; HttpOnly', 'y=2; Path=/'])
    res.end(JSON.stringify({ headers: req.headers, url: req.url, method: req.method, body }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

test('fetch 以调用时的页面为基准，保留显式请求头和标准响应', async (t) => {
  const origin = await fixture(t)
  let current = origin + '/a/b?page=1#section'
  const fetch = createScriptFetch({ url: () => current })
  const first = await fetch('echo')
  assert.ok(first instanceof Response)
  assert.equal(first.url, origin + '/a/echo')
  assert.deepEqual(first.headers.getSetCookie(), ['x=1; HttpOnly', 'y=2; Path=/'])
  assert.equal((await first.json()).headers.referer, origin + '/a/b?page=1')
  current = origin + '/new/path'
  const second = await fetch('./echo', {
    method: 'POST',
    headers: [
      ['rEfErEr', origin + '/form'],
      ['X-Example', 'demo'],
    ],
    body: new URLSearchParams({ title: '例子' }),
  })
  const data = await second.json()
  assert.equal(data.url, '/new/echo')
  assert.equal(data.method, 'POST')
  assert.equal(data.headers.referer, origin + '/form')
  assert.equal(data.headers['x-example'], 'demo')
  assert.equal(data.headers.cookie, undefined)
  assert.equal(new URLSearchParams(data.body).get('title'), '例子')
  const request = new Request(origin, { headers: new Headers({ Referer: 'https://example.invalid' }) })
  assert.equal((await (await fetch(request)).json()).headers.referer, 'https://example.invalid')
  const hidden = new Request(origin, { referrerPolicy: 'no-referrer' })
  const hiddenResult = await fetch(hidden, { headers: { Accept: 'application/json' } })
  assert.equal((await hiddenResult.json()).headers.referer, undefined)
  const relative = await fetch('/', { referrer: 'form#section' })
  assert.equal((await relative.json()).headers.referer, origin + '/new/form')
  assert.equal((await (await fetch(new URL(origin), { referrer: '' })).json()).headers.referer, undefined)
  assert.equal(
    (await (await fetch('/', { referrerPolicy: 'no-referrer' })).json()).headers.referer,
    undefined,
  )
  assert.equal((await (await fetch('/', { referrerPolicy: 'origin' })).json()).headers.referer, origin + '/')
  await assert.rejects(fetch('file:///etc/hosts'), /HTTP/)
})

test('fetch 支持表单、同源重定向、手动重定向与流式上传', async (t) => {
  const origin = await fixture(t)
  const fetch = createScriptFetch({ url: () => origin + '/index' })
  const form = new FormData()
  form.set('value', 'fixture')
  const response = await fetch('/redirect?code=307', { method: 'POST', body: form, headers: { 'X-A': '1' } })
  assert.equal(response.redirected, true)
  assert.equal(response.url, origin + '/echo')
  const copy = response.clone()
  assert.equal(copy.redirected, true)
  const data = await response.json()
  assert.equal(data.method, 'POST')
  assert.match(data.headers['content-type'], /^multipart\/form-data; boundary=/)
  assert.equal(data.headers['x-a'], '1')
  assert.equal(data.headers.referer, origin + '/index')
  assert.match(data.body, /fixture/)
  assert.deepEqual(JSON.parse(await copy.text()), data)
  const converted = await fetch('/redirect', { method: 'POST', body: 'old' })
  const get = await converted.json()
  assert.equal(get.method, 'GET')
  assert.equal(get.body, '')
  assert.equal(get.headers['content-type'], undefined)
  const manual = await fetch('/redirect', { redirect: 'manual' })
  assert.equal(manual.status, 302)
  assert.equal(manual.headers.get('location'), '/echo')
  assert.equal(manual.redirected, false)
  await assert.rejects(fetch('/redirect', { redirect: 'error' }), TypeError)
  const upload = () => ({ method: 'POST', body: new Blob(['chunk']).stream(), duplex: 'half' })
  assert.equal((await (await fetch('/', upload())).json()).body, 'chunk')
  await assert.rejects(fetch('/redirect?code=307', upload()), /流式/)
})

test('fetch 跨源跳转丢弃请求头，不自动转发凭据或请求正文', async (t) => {
  const origin = await fixture(t)
  const other = await fixture(t)
  const fetch = createScriptFetch({ url: () => origin + '/private?demo' })
  const headers = { 'X-Custom': 'secret', Authorization: 'Bearer demo', Cookie: 'x=1', Referer: origin }
  const path = '/redirect?to=' + encodeURIComponent(other)
  const response = await fetch(path, { headers })
  const result = await response.json()
  for (const name of Object.keys(headers)) assert.equal(result.headers[name.toLowerCase()], undefined)
  assert.equal((await (await fetch(other)).json()).headers.referer, undefined)
  await assert.rejects(fetch(path + '&code=307', { method: 'POST', body: 'private' }), /其他来源/)
  await assert.rejects(fetch(path, { mode: 'same-origin' }), /same-origin/)
})

test('fetch 同时响应调用方和任务的取消信号', async (t) => {
  const origin = await fixture(t)
  const task = new AbortController()
  const caller = new AbortController()
  const fetch = createScriptFetch({ url: () => origin }, task.signal)
  const first = fetch('/slow', { signal: caller.signal })
  caller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  const second = fetch('/slow')
  task.abort()
  await assert.rejects(second, { name: 'AbortError' })
})

test('共享仅限模板同源，跳转离开后即使回到原站也不再收发 Cookie', async (t) => {
  const origin = await fixture(t)
  const other = await fixture(t)
  const reads: string[] = []
  const changes: string[] = []
  const fetch = createScriptFetch({ url: () => origin }, undefined, {
    origin,
    async header(url) {
      reads.push(url.pathname)
      return 'state=demo'
    },
    async store(url, lines) {
      if (lines.length) changes.push(url.pathname)
    },
  })
  const back = other + '/redirect?to=' + encodeURIComponent(origin + '/echo')
  const bounce = await fetch('/redirect?to=' + encodeURIComponent(back))
  assert.equal((await bounce.json()).headers.cookie, undefined)
  const external = await fetch(other + '/echo', { credentials: 'include' })
  assert.equal((await external.json()).headers.cookie, undefined)
  const omit = await fetch(new Request(origin + '/skip', { credentials: 'omit' }))
  assert.equal((await omit.json()).headers.cookie, undefined)
  const onceOnly = await fetch('/redirect', { credentials: 'omit', headers: { cookie: 'explicit=1' } })
  assert.equal((await onceOnly.json()).headers.cookie, undefined)
  const local = await fetch('/local', { credentials: 'include' })
  assert.equal((await local.json()).headers.cookie, 'state=demo')
  assert.deepEqual(reads, ['/redirect', '/local'])
  assert.deepEqual(changes, ['/local'])
})
