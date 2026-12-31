import { fork } from 'node:child_process'
import { rmSync } from 'node:fs'
import { desktopSocket, pasteSocket } from '../lib/desktop'
import { commandTimeout, idleTimeout, operationTimeout } from '../lib/operation'
import { fileURLToPath } from 'node:url'
import type { Store } from '../lib/store'
import { retryNotice } from '../lib/schedule'
import type { Run } from '../lib/types'
import type { Result } from './browser'
import { browserCacheDir } from './browser-install'
import { browserLocale } from './locale'
import { runLogger, type Level } from './logging'

type ChildMessage =
  | { kind: 'browser'; pid: number }
  | { kind: 'ready' }
  | { kind: 'variables' }
  | { kind: 'activity'; idleAt: number }
  | { kind: 'executing'; running: boolean }
  | { kind: 'log'; message: string; level: Level }
  | ({ kind: 'result' } & Result)
function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    /* already stopped */
  }
}

// Keep all deadlines in the parent. An unresponsive child cannot extend them.
export function operationClock(startedAt: number) {
  const deadline = startedAt + operationTimeout
  let idleAt = Date.now() + idleTimeout
  let commandAt = Infinity
  return {
    deadline,
    activity(until: number) {
      idleAt = Math.min(until, Date.now() + idleTimeout)
    },
    executing(running: boolean) {
      commandAt = running ? Date.now() + commandTimeout : Infinity
    },
    expired(now: number) {
      if (now >= deadline) return '手动操作已满 60 分钟，窗口已关闭'
      if (now >= idleAt) return '连续 15 分钟无操作，窗口已关闭'
      if (now >= commandAt) return '调试命令超过 120 秒，窗口已关闭，请核对站点状态'
    },
  }
}

export async function executeRun(store: Store, run: Run, signal: AbortSignal, timeoutMs = 120000) {
  const output = runLogger(run, store.task(run.taskId).name)
  output('INFO', 'START')
  if (run.trigger === 'retry') {
    const source = `第 ${run.retryAttempt} 次自动重试 · 来源 #${run.retryOf}`
    output('INFO', source)
    store.log(run.id, source)
  }
  const socket = run.trigger === 'login' ? desktopSocket(store.dir, run.id) : undefined
  let result: Result
  try {
    const input = store.input(run)
    // Pass variables via IPC only. Keep web configuration and unrelated environment out of the executor.
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: process.env.NODE_ENV || 'production',
      LOCALE: browserLocale,
      CLOAKBROWSER_AUTO_UPDATE: 'false',
      CLOAKBROWSER_CACHE_DIR: browserCacheDir(store.dir),
    }
    for (const key of [
      'PATH',
      'HOME',
      'LANG',
      'TZ',
      'TMPDIR',
      'CHECKIN_BROWSER_PATH',
      'CLOAKBROWSER_BINARY_PATH',
    ]) {
      if (process.env[key]) env[key] = process.env[key]
    }
    if (env.CHECKIN_BROWSER_PATH || env.CLOAKBROWSER_BINARY_PATH) {
      // Stock Linux Chromium reads the platform locale instead of the SDK option.
      if (process.platform === 'linux') env.LANG = browserLocale.replaceAll('-', '_') + '.UTF-8'
    } else {
      env.CLOAKBROWSER_LICENSE_KEY = process.env.CLOAKBROWSER_LICENSE_KEY?.trim()
    }
    const child = fork(fileURLToPath(new URL('./child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      env,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    result = await new Promise<Result>((resolve) => {
      let browserPid: number | undefined
      let stopped: Result | undefined
      let answer: Result | undefined
      let closing = false
      let force: NodeJS.Timeout | undefined
      const terminate = (message: string) => {
        if (stopped) return
        stopped = { status: 'unconfirmed', message }
        if (socket && child.connected) {
          child.send('stop')
        } else {
          killGroup(browserPid, 'SIGTERM')
          killGroup(child.pid, 'SIGTERM')
        }
        force = setTimeout(
          () => {
            killGroup(browserPid, 'SIGKILL')
            killGroup(child.pid, 'SIGKILL')
          },
          socket ? 5000 : 2200,
        )
      }
      const clock = socket ? operationClock(run.startedAt ?? Date.now()) : undefined
      const timeout = socket ? undefined : setTimeout(() => terminate('执行超时，请核实站点结果'), timeoutMs)
      const check = setInterval(() => {
        const expired = clock?.expired(Date.now())
        if (signal.aborted) terminate('Worker 已停止，请核实站点结果')
        else if (expired) terminate(expired)
        else {
          const current = store.runHeader(run.id, true)
          if (current.cancelRequested || current.status !== 'running') terminate('已取消')
          else if (socket && !closing && child.connected && store.loginFinishing(run.id)) {
            closing = true
            child.send('finish')
          }
        }
      }, 300)
      child.on('message', (msg: ChildMessage) => {
        if (msg.kind === 'browser') browserPid = msg.pid
        if (stopped) return
        if (msg.kind === 'ready' && socket) store.setLoginReady(run.id)
        if (msg.kind === 'activity') clock?.activity(msg.idleAt)
        if (msg.kind === 'executing') clock?.executing(msg.running)
        if (socket && msg.kind === 'variables' && child.connected && !closing) {
          try {
            child.send({ variables: store.operationVariables(run.id) })
          } catch {
            terminate('无法初始化调试变量，请检查任务状态和变量密钥')
          }
        }
        if (msg.kind === 'log') {
          // Only the executor's sanitized messages reach either destination.
          output(msg.level, msg.message)
          const label = msg.level === 'INFO' ? '' : '[' + msg.level + '] '
          store.log(run.id, label + msg.message)
        }
        if (msg.kind === 'result') answer = msg
      })
      child.once('error', () => terminate('无法启动执行进程'))
      child.once('close', (code, signal) => {
        clearInterval(check)
        clearTimeout(timeout)
        clearTimeout(force)
        if (stopped || !answer) killGroup(browserPid, 'SIGKILL')
        resolve(
          stopped ??
            answer ?? {
              status: 'unconfirmed',
              message: '执行进程异常退出（' + (signal || 'exit=' + code) + '），请核实站点结果',
            },
        )
      })
      child.send({ ...input, loginSocket: socket, deadline: clock?.deadline })
    })
  } catch {
    result = { status: 'failed', message: '无法初始化任务，请检查执行环境及变量密钥' }
  }
  if (socket) {
    rmSync(socket, { force: true })
    rmSync(pasteSocket(socket), { force: true })
  }
  store.finish(run.id, result.status, result.message)
  // Cancellation can win the race with the child reporting success.
  const final = store.runHeader(run.id)
  if (final.retryAt != null) output('INFO', retryNotice(final.retryAttempt + 1, final.retryAt))
  const duration = (final.endedAt ?? Date.now()) - (final.startedAt ?? final.createdAt)
  const level =
    final.status === 'failed'
      ? 'ERROR'
      : final.status === 'success' || final.status === 'already'
        ? 'INFO'
        : 'WARN'
  output(level, 'END status=' + final.status + ' durationMs=' + duration + ' ' + final.message)
}
