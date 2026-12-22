import assert from 'node:assert/strict'
import test from 'node:test'
import { Script } from 'node:vm'
import { runLogger, scriptConsole, type Level } from '../worker/logging'
import type { Run } from '../lib/types'

test('模板输出支持跨 VM 错误行号、敏感字段、BigInt 和循环对象', async () => {
  const logs: { level?: Level; message: string }[] = []
  const logger = scriptConsole(
    (message, level) => logs.push({ level, message }),
    (s) => s.replaceAll('fixture-secret', '***'),
  )
  const script = new Script(
    `(async function(){
const record = { n: 42n, Authorization: 'private-header', nested: { password: 'private-pass' } }
record.self = record
console.debug('record', record)
try {
  throw new Error('fixture-secret')
} catch (err) {
  console.error(err)
}
console.info('ok')
})()`,
    { filename: 'checkin.js', lineOffset: -1 },
  )
  await script.runInNewContext({ console: logger })
  assert.deepEqual(
    logs.map((l) => l.level),
    ['DEBUG', 'ERROR', 'INFO'],
  )
  assert.match(logs[0].message, /42/)
  assert.match(logs[0].message, /Circular/)
  assert.match(logs[1].message, /checkin\.js:5:\d+/)
  assert.match(logs[1].message, /\*\*\*/)
  assert.doesNotMatch(
    JSON.stringify(logs),
    /private-header|private-pass|fixture-secret|node:vm|throw new Error/,
  )
})

test('序列化出错仍能继续执行，长日志完整保留，原长度边界和末尾的敏感值都会遮盖', () => {
  const logs: string[] = []
  const logger = scriptConsole(
    (message) => logs.push(message),
    (s) => s.replaceAll('sample-value', '***'),
  )
  logger.log({
    get fail() {
      throw new Error('no')
    },
  })
  logger.log('a'.repeat(1495) + 'sample-value')
  const long = '中🧭'.repeat(30_000)
  logger.warn('b'.repeat(1490) + 'sample-value' + long + '\n最后一行 sample-value')
  logger.info('done')
  assert.match(logs[0], /无法序列化/)
  assert.ok(logs[1].endsWith('***'))
  assert.equal(logs[2], 'b'.repeat(1490) + '***' + long + '\n最后一行 ***')
  assert.equal(logs[3], 'done')
})

test('任务标识稳定，容器输出转义换行和终端控制符', (t) => {
  const lines: string[] = []
  t.mock.method(console, 'log', (line: string) => lines.push(line))
  t.mock.method(console, 'error', (line: string) => lines.push(line))
  const output = runLogger({ taskId: 3, id: 42, trigger: 'manual' } as Run, '示例\n任务')
  output('INFO', 'hello\nworld\r\x1b[2J')
  output('WARN', '警告')
  assert.equal(lines.length, 2)
  for (const line of lines) {
    assert.match(line, /task=3 run=42 trigger=manual/)
    assert.doesNotMatch(line, /[\r\n\x1b]/)
  }
  assert.match(lines[0], /INFO hello\\nworld/)
  assert.match(lines[1], /WARN 警告/)
})

test('容器按 UTF-8 边界分段，保留每个字符及每段的任务、级别和序号', (t) => {
  const lines: string[] = []
  t.mock.method(console, 'error', (line: string) => lines.push(line))
  const output = runLogger({ taskId: 4, id: 42, trigger: 'manual' } as Run, '长名称'.repeat(25))
  const original = 'head' + '🙂中é'.repeat(50_000) + 'tail'
  output('ERROR', original)
  assert.ok(lines.length > 1)
  const parts = lines.map((line, i) => {
    assert.ok(Buffer.byteLength(line) + 1 <= 16384)
    assert.match(line, /task=4 run=42 trigger=manual/)
    const marker = ' ERROR [part ' + (i + 1) + (i === lines.length - 1 ? ' last] ' : '] ')
    assert.ok(line.includes(marker))
    return line.slice(line.indexOf(marker) + marker.length)
  })
  assert.ok(parts.join('') === original)
})
