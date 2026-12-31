// Use compiled Chromium frontend assets only. The package's CLI and proxy
// are not part of Checkin. The Worker downloads its own browser at startup.
import { copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = dirname(fileURLToPath(import.meta.resolve('chrome-devtools-ui/package.json')))
const root = new URL('./', import.meta.url)
const dest = 'public/devtools'
rmSync(dest, { recursive: true, force: true })
cpSync(join(source, 'front_end'), dest, {
  recursive: true,
  filter: (path) =>
    !path.endsWith('.map') && (!path.endsWith('.html') || basename(path) === 'inspector.html'),
})
for (const file of ['bridge.js', 'LICENSE']) copyFileSync(new URL(file, root), join(dest, file))

function replace(file, expected, replacement) {
  const path = join(dest, file)
  const text = readFileSync(path, 'utf8')
  if (!text.includes(expected)) throw Error('Unexpected DevTools frontend in ' + file)
  writeFileSync(path, text.replace(expected, replacement))
}

replace(
  'inspector.html',
  '<script type="module"',
  '<script src="./bridge.js"></script>\n<script type="module"',
)
// Checkin already displays the page alongside DevTools.
replace(
  'panels/screencast/screencast.js',
  '.createSetting("screencast-enabled",!0)',
  '.createSetting("screencast-enabled",!1)',
)
