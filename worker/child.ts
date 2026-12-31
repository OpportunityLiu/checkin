import { executeBrowser, type BrowserInput, type Result } from './browser'
import { interactiveLogin } from './login'

function done(result: Result) {
  process.send?.({ kind: 'result', ...result }, () => process.exit(0))
}

process.once('disconnect', () => process.exit(1))
process.once('message', async (input: BrowserInput & { loginSocket?: string; deadline: number }) => {
  if (input.loginSocket) {
    const end = Promise.withResolvers<'stop' | 'finish'>()
    let pending: ((vars: Record<string, string>) => void) | undefined
    process.on('message', (msg) => {
      if (msg === 'stop' || msg === 'finish') end.resolve(msg)
      else if (msg && typeof msg === 'object' && 'variables' in msg) {
        pending?.(msg.variables as Record<string, string>)
        pending = undefined
      }
    })
    const result = await interactiveLogin(input, input.loginSocket, end.promise, {
      deadline: input.deadline,
      variables: () =>
        new Promise((resolve) => {
          pending = resolve
          process.send?.({ kind: 'variables' })
        }),
      activity: (idleAt) => process.send?.({ kind: 'activity', idleAt }),
      executing: (running) => process.send?.({ kind: 'executing', running }),
    }).catch((): Result => ({
      status: 'failed',
      message: '手动操作进程异常，请查看本次运行日志',
    }))
    return done(result)
  }
  const result = await executeBrowser(
    input,
    (message, level = 'INFO') => process.send?.({ kind: 'log', level, message }),
    (pid) => process.send?.({ kind: 'browser', pid }),
  ).catch((): Result => ({ status: 'failed', message: '浏览器执行异常' }))
  done(result)
})
