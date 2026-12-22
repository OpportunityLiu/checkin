import { executeBrowser, type BrowserInput, type Result } from './browser'
import { interactiveLogin } from './login'

function done(result: Result) {
  process.send?.({ kind: 'result', ...result }, () => process.exit(0))
}

process.once('disconnect', () => process.exit(1))
process.once('message', async (input: BrowserInput & { loginSocket?: string }) => {
  if (input.loginSocket) {
    const end = new Promise<'stop' | 'finish'>((resolve) => process.once('message', resolve))
    const result = await interactiveLogin(input, input.loginSocket, end).catch((): Result => ({
      status: 'failed',
      message: '无法启动手动登录，请检查浏览器与虚拟显示服务',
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
