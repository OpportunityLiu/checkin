import { spawn } from 'node:child_process'

process.umask(0o077)
const web = spawn(process.execPath, ['--import', 'tsx', 'scripts/server.ts', '--container'], {
  stdio: 'inherit',
})
const worker = spawn(process.execPath, ['--import', 'tsx', 'worker/main.ts'], {
  stdio: 'inherit',
})
let stopping = false
function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of [worker, web]) if (child.exitCode === null) child.kill('SIGTERM')
}
for (const child of [web, worker]) child.once('exit', () => stop(1))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0))
