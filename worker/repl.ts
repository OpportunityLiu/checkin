import { randomUUID } from 'node:crypto'
import type { Runtime } from 'node:inspector'
import { Session } from 'node:inspector/promises'
import { createContext } from 'node:vm'
import type { Page } from 'puppeteer-core'
import { describeError, formatValue, type Level } from './logging'
import {
  codeGeneration,
  compileTemplate,
  createScriptRuntime,
  scriptRedactor,
  scriptTimeout,
} from './script-runtime'

// @types/node puts a catch-all Promise<void> overload before the typed methods.
interface Evaluator {
  post(method: 'Runtime.evaluate', params: Runtime.EvaluateParameterType): Promise<Runtime.EvaluateReturnType>
  post(
    method: 'Runtime.callFunctionOn',
    params: Runtime.CallFunctionOnParameterType,
  ): Promise<Runtime.CallFunctionOnReturnType>
}

// V8's REPL mode keeps top-level declarations across evaluations, including
// await. This local session has no listener. Never relay inspector requests or
// results to the browser: it may only send script text to our named VM.
export async function createRepl(
  page: Page,
  url: URL,
  variables: Record<string, string>,
  emit: (level: Level | 'FETCH', message: string) => void,
) {
  const session = new Session()
  const evaluator: Evaluator = session
  const name = 'checkin-' + randomUUID()
  let contextId: number | undefined
  let executing = false
  let tracing = false
  let disposed = false
  const redaction = scriptRedactor(variables)
  const runtime = await createScriptRuntime(
    page,
    url,
    variables,
    (line, level) => emit(level ?? 'INFO', line),
    redaction,
    (line) => {
      if (tracing) emit('FETCH', redaction.redact(line))
    },
  ).catch((error) => {
    throw new Error(redaction.redact(describeError(error)))
  })

  function dispose() {
    if (disposed) return
    disposed = true
    runtime.dispose()
    session.disconnect()
  }

  try {
    session.connect()
    session.on('Runtime.executionContextCreated', ({ params: { context } }) => {
      if (context.name === name) contextId = context.id
    })
    await session.post('Runtime.enable')
    const context = createContext({ ...runtime.globals }, { name, codeGeneration })
    if (!contextId) throw new Error('无法创建调试上下文')
    const id = contextId

    async function command(code: string) {
      // Never omit contextId, which would run code in the Node.js main realm.
      const params = {
        contextId: id,
        expression: code + '\n//# sourceURL=checkin.js',
        replMode: true,
        awaitPromise: true,
        allowUnsafeEvalBlockedByCSP: false,
        timeout: scriptTimeout,
        objectGroup: name,
        silent: true,
      }
      const { result, exceptionDetails } = await evaluator.post('Runtime.evaluate', params).catch(() => {
        throw new Error('命令执行超时或调试环境不可用')
      })

      // Retrieve the original value to use the same formatter as console.log.
      // An inspector preview/description may expose fields that must be masked.
      let value: unknown = result.value
      if (result.objectId || result.unserializableValue) {
        const copied = await evaluator.post('Runtime.callFunctionOn', {
          executionContextId: id,
          functionDeclaration: `function(value){this["${name}"]=value}`,
          arguments: [{ objectId: result.objectId, unserializableValue: result.unserializableValue }],
          silent: true,
        })
        if (copied.exceptionDetails || !Object.hasOwn(context, name)) throw new Error('无法读取命令结果')
        value = context[name]
        delete context[name]
      }
      if (exceptionDetails) throw value
      return value
    }

    return {
      async evaluate(code: string, mode: 'repl' | 'script', trace: boolean): Promise<string> {
        if (disposed) throw new Error('调试环境已关闭')
        if (executing) throw new Error('已有命令正在执行')
        executing = true
        tracing = trace
        try {
          const value = mode === 'script' ? await runtime.run(compileTemplate(code)) : await command(code)
          if (typeof value === 'string') return JSON.stringify(redaction.redact(value))
          if (typeof value === 'bigint') return redaction.redact(value + 'n')
          return redaction.redact(Object.is(value, -0) ? '-0' : formatValue(value))
        } catch (error) {
          throw new Error(redaction.redact(describeError(error)))
        } finally {
          tracing = false
          if (!disposed)
            await session.post('Runtime.releaseObjectGroup', { objectGroup: name }).catch(() => {})
          executing = false
        }
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw new Error(redaction.redact(describeError(error)))
  }
}
