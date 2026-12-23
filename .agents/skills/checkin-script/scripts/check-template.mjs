import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (process.argv.length !== 3) fail('用法：node check-template.mjs <template.js>')

let source
try {
  source = readFileSync(process.argv[2], 'utf8')
} catch {
  fail('无法读取模板文件')
}

if (!source.trim()) fail('模板不能为空')
if (source.length > 100_000) fail('模板超过 100000 个 UTF-16 代码单元')

try {
  // Match lib/validation.ts. Never run the template or print source lines.
  new Script('(async (page,vars,log)=>{\n' + source + '\n})', {
    filename: 'checkin.js',
    lineOffset: -1,
  })
} catch (error) {
  const line = /^checkin\.js:(\d+)/.exec(error.stack)?.[1]
  fail(line ? '模板语法错误，检查第 ' + line + ' 行附近' : '模板语法错误')
}

console.log('模板语法和长度检查通过，未执行脚本')
