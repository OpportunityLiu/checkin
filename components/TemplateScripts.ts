// Snippets are inserted as text. They never run in the management interface.
export const starter = `// 已打开起始地址。请将示例选择器替换为目标页面的实际元素。
log('开始检查签到状态')

// 在这里按需插入登录流程

if (await page.$('[data-checkin="done"]')) {
  return { status: 'already', message: '今日已签到' }
}

// 在这里插入签到操作，并在页面上确认结果

return { status: 'unconfirmed', message: '未确认签到结果' }`

export const snippets = [
  {
    title: '请求接口',
    description: '同源共享登录状态，读取 JSON',
    code: `{
  const response = await fetch('/api/status', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) return { status: 'unconfirmed', message: 'HTTP ' + response.status }
  const data = await response.json()
  log('已读取状态')
}`,
  },
  {
    title: '检查登录状态',
    description: '未登录时停止执行',
    code: `if (!await page.$('[data-user-menu]')) {
  return { status: 'login_required', message: '请检查登录状态' }
}`,
  },
  {
    title: '按需登录',
    description: '使用任务的 username 和 password',
    code: `if (!await page.$('[data-user-menu]')) {
  if (!vars.username || !vars.password) {
    return { status: 'login_required', message: '请配置任务变量' }
  }
  await page.waitForSelector('form#login', { visible: true })
  await page.type('#login [name=username]', vars.username)
  await page.type('#login [name=password]', vars.password)
  await page.click('#login [type=submit]')
  const signedIn = await page.waitForSelector('[data-user-menu]', {
    visible: true, timeout: 10000
  }).catch(() => null)
  if (!signedIn) {
    return { status: 'login_required', message: '未确认登录成功' }
  }
  log('登录成功')
}`,
  },
  {
    title: '需要人工处理',
    description: '遇到人工验证时结束本次运行',
    code: `if (await page.$('[data-manual-verification]')) {
  return { status: 'manual_required', message: '请手动完成验证' }
}`,
  },
  {
    title: '签到并复核',
    description: '点击按钮后等待完成标记',
    code: `if (await page.$('button#checkin:enabled')) {
  await page.click('button#checkin')
  const done = await page.waitForSelector('[data-checkin="done"]', {
    visible: true, timeout: 10000
  }).catch(() => null)
  if (done) {
    return { status: 'success', message: '签到成功' }
  }
  return { status: 'unconfirmed', message: '提交后未确认结果' }
}`,
  },
  {
    title: '提取积分',
    description: '读取元素文本并写入运行日志',
    code: `{
  const points = await page.$eval('[data-points]', el => el.textContent.trim())
  log('可用积分 ' + points)
}`,
  },
]

export const outcomes = [
  ['success', '签到成功'],
  ['already', '今日已签到'],
  ['login_required', '需要登录'],
  ['manual_required', '需要人工处理'],
  ['unconfirmed', '结果未确认'],
  ['failed', '执行失败'],
]

// These globals match the JS function body invoked in worker/browser.ts.
export const editorTypes = `
/** 已打开起始地址的 Puppeteer 页面。 */
declare const page: import('puppeteer-core').Page;
/** 相对地址按 page 解析。同源自动填写 Referer，随 page 收发 Cookie（包括跳转响应）。可用 headers 覆盖，credentials: 'omit' 关闭自动收发。 */
declare function fetch(input: RequestInfo | URL, init?: RequestInit & { duplex?: 'half' }): Promise<Response>;
/** 当前任务配置的只读变量。仅已配置的变量有值。 */
declare const vars: Readonly<Record<string, string>> & {
  /** 按需登录片段使用的可选账号。 */
  readonly username?: string;
  /** 按需登录片段使用的可选密码。 */
  readonly password?: string;
};
/** 实时写入运行记录与容器日志。传入 Error 时可显示模板行号。请勿输出敏感信息。 */
declare function log(message: unknown, ...details: unknown[]): void;
`
