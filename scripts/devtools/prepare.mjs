// Use Chromium's matching compiled DevTools build, not the TypeScript-only npm package.
// resources.txt is the ordered grd_files_bundled_sources list without front_end/ from
// https://chromium.googlesource.com/devtools/devtools-frontend/+/890a74027b0fdeaee6bbf0a0b9b108bbda7af5b9/config/gni/devtools_grd_files.gni
// DataPack v5 stores (id, offset) records followed by (alias id, index) records.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { ensureBinary } from 'cloakbrowser'

const root = dirname(fileURLToPath(import.meta.url))
const dest = 'public/devtools'
const files = readFileSync(join(root, 'resources.txt'), 'utf8').trim().split(/\r?\n/)
const binary = await ensureBinary(
  undefined,
  process.arch === 'arm64' ? '146.0.7680.177.3' : '146.0.7680.177.5',
)
const pack = readFileSync(join(dirname(binary), 'resources.pak'))
if (pack.readUInt32LE(0) !== 5) throw Error('Unsupported Chromium DataPack format')
const count = pack.readUInt16LE(8)
const offsets = new Map()
for (let i = 0; i < count; i++) offsets.set(pack.readUInt16LE(12 + i * 6), i)
for (let i = 0; i < pack.readUInt16LE(10); i++) {
  const alias = 12 + (count + 1) * 6 + i * 4
  offsets.set(pack.readUInt16LE(alias), pack.readUInt16LE(alias + 2))
}

function read(id) {
  const index = offsets.get(id)
  if (index === undefined) throw Error('Missing Chromium resource ' + id)
  const pos = 12 + index * 6
  const data = pack.subarray(pack.readUInt32LE(pos + 2), pack.readUInt32LE(pos + 8))
  if (data[0] === 0x1e && data[1] === 0x9b) return brotliDecompressSync(data.subarray(8))
  if (data[0] === 0x1f && data[1] === 0x8b) return gunzipSync(data)
  return data
}

// Resource IDs can shift between Chromium builds. Locate a distinctive HTML
// entry, then check the manifest against both ends of the contiguous group.
const entry = [...offsets.keys()].find((id) =>
  read(id).includes('src="./entrypoints/inspector/inspector.js"'),
)
if (!entry) throw Error('Chromium does not include the DevTools inspector')
const first = entry - files.indexOf('inspector.html')
if (!read(first).includes('<svg') || !read(first + files.length - 1).includes('worker_app.js'))
  throw Error('Update the pinned Chromium 146 DevTools manifest')
for (const [index, file] of files.entries()) {
  if (file.endsWith('.html') && file !== 'inspector.html') continue
  let data = read(first + index)
  if (file.endsWith('.json')) JSON.parse(data.toString())
  if (file === 'panels/screencast/screencast.js') {
    // The left pane already displays the page. Keep the inspector's duplicate
    // screencast opt-in, including when DevTools starts at a narrow width.
    const setting = '.createSetting("screencast-enabled",!0)'
    if (!data.includes(setting)) throw Error('DevTools screencast preference changed')
    data = data.toString().replace(setting, '.createSetting("screencast-enabled",!1)')
  }
  if (file === 'inspector.html') {
    data = data
      .toString()
      .replace('<script type="module"', '<script src="./bridge.js"></script>\n<script type="module"')
  }
  const path = join(dest, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
for (const file of ['bridge.js', 'LICENSE']) copyFileSync(join(root, file), join(dest, file))
console.log('Bundled Chromium 146 DevTools frontend')
