import assert from 'node:assert/strict'
import test from 'node:test'
import { responseCookie } from '../worker/page-cookies'

const target = new URL('https://site.example.org/account/start')

test('Cookie 保留属性和等号，区分默认路径、仅本机、父域和分区', () => {
  const local = responseCookie('sample=hello==; Secure; SameSite=Strict; HttpOnly', target)!
  assert.equal(local.value, 'hello==')
  assert.equal(local.path, '/account')
  assert.equal(local.url, target.href)
  assert.equal(local.domain, undefined)
  assert.equal(local.httpOnly, true)
  assert.equal(local.secure, true)
  assert.equal(local.sameSite, 'Strict')
  assert.equal(local.expires, undefined)
  const explicit = responseCookie('sample=; Domain=.example.org; Path=/; SameSite=Lax', target)!
  assert.equal(explicit.domain, '.example.org')
  assert.equal(explicit.path, '/')
  assert.equal(explicit.value, '')
  assert.equal(explicit.expires, undefined)
  const locked = responseCookie('__Host-view=x; Secure; Path=/; Partitioned', target)!
  assert.equal(locked.partitionKey?.topLevelSite, 'https://example.org')
  assert.equal(locked.partitionKey?.hasCrossSiteAncestor, false)
})

test('无效域和不合规字段不写入，Max-Age 优先于 Expires', () => {
  for (const line of [
    'broken',
    'x=2; Domain=other.org',
    'x=2; Domain=org',
    'x=2; SameSite=None',
    'x=2; Partitioned',
    '__Host-x=2; Path=/a; Secure',
    '__Host-x=2; Secure; Path=/; Domain=example.org',
    '__Secure-x=2',
  ])
    assert.equal(responseCookie(line, target), undefined, line)
  const http = new URL('http://site.example.org/')
  assert.equal(responseCookie('x=2; Secure', http), undefined)
  const old = 'Thu, 01 Jan 1970 00:00:00 GMT'
  assert.equal(responseCookie('x=gone; Expires=' + old, target)?.expires, 1)
  assert.equal(responseCookie('x=gone; Max-Age=-60', target)?.expires, 1)
  const fresh = responseCookie('x=ok; Max-Age=600; Expires=' + old, target)!
  assert.ok(fresh.expires! > Date.now() / 1000 + 590)
})
