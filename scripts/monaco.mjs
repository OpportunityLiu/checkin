import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

mkdirSync('public/monaco', { recursive: true })
cpSync('node_modules/monaco-editor/min/vs', 'public/monaco/vs', { recursive: true })

// Resolve the selector parser from Puppeteer's own dependencies, including on pnpm.
const requirePuppeteer = createRequire(import.meta.resolve('puppeteer-core'))
const read = (name) => readFileSync(requirePuppeteer.resolve(name), 'utf8')
const declarations = [
  {
    filePath: 'file:///node_modules/puppeteer-core/index.d.ts',
    content: read('puppeteer-core/lib/types.d.ts'),
  },
  {
    filePath: 'file:///node_modules/typed-query-selector/parser.d.ts',
    content:
      '/*\n' + read('typed-query-selector/LICENSE') + '\n*/\n' + read('typed-query-selector/parser.d.ts'),
  },
]
writeFileSync('public/monaco/puppeteer.json', JSON.stringify(declarations))
