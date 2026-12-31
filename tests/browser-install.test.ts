import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { browserCacheDir, prepareBrowser } from '../worker/browser-install'
import { scriptRedactor } from '../worker/script-runtime'
import { formatValue } from '../worker/logging'

// Each test file runs in its own process. Never use a developer's license or profile.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLOAKBROWSER_') || key === 'CHECKIN_BROWSER_PATH') delete process.env[key]
}

test('空密钥不发起下载，外部 Chromium 可以离线准备', async (t) => {
  const requests = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected request')
  })
  assert.equal(browserCacheDir('/data'), '/data/browser-cache')
  await assert.rejects(prepareBrowser('/data'), /CLOAKBROWSER_LICENSE_KEY/)
  process.env.CHECKIN_BROWSER_PATH = process.execPath
  t.after(() => {
    delete process.env.CHECKIN_BROWSER_PATH
  })
  assert.equal(await prepareBrowser('/data'), '本地 Chromium')
  process.env.CHECKIN_BROWSER_PATH = '/nonexistent/checkin-test'
  await assert.rejects(prepareBrowser('/data'), /CHECKIN_BROWSER_PATH/)
  assert.equal(requests.mock.callCount(), 0)
})

test('授权失败时停止准备，保留指定缓存目录并遮盖日志中的密钥', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'checkin-sdk-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const key = 'test-only-license-value'
  process.env.CLOAKBROWSER_CACHE_DIR = dir
  process.env.CLOAKBROWSER_LICENSE_KEY = key
  t.after(() => {
    delete process.env.CLOAKBROWSER_CACHE_DIR
    delete process.env.CLOAKBROWSER_LICENSE_KEY
  })
  const requests = t.mock.method(globalThis, 'fetch', async () => Response.json({ valid: false }))
  await assert.rejects(prepareBrowser('/data'), /^Error: CloakBrowser 授权验证失败/)
  assert.ok(requests.mock.callCount() > 0)
  assert.equal(browserCacheDir('/data'), dir)
  assert.equal(scriptRedactor({}).redact('output ' + key), 'output ***')
  assert.equal(formatValue({ CLOAKBROWSER_LICENSE_KEY: key }), '{"CLOAKBROWSER_LICENSE_KEY":"***"}')
})
