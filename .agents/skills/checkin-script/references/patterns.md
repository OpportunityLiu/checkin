# 脚本范例

下面是两个独立的模板函数体。选择器和接口是本地模拟约定，替换前先核实目标页面的含义和日期范围。

## 已登录的页面

模拟页只显示一种当前状态。`#verify` 表示需人工处理，`#login` 表示登录页，`#member` 内的 `#done` 表示今日已完成。只有明确可用的签到按钮才允许点击。页面可原地更新或同源跳转。

```js
const readState = async (afterClick) => {
  const handle = await page.waitForFunction((submitted) => {
    const visible = selector => document.querySelector(selector)?.checkVisibility({
      visibilityProperty: true,
      opacityProperty: true,
    })
    if (visible('#verify')) return 'manual_required'
    if (visible('#login')) return 'login_required'
    if (visible('#member #done')) return 'done'
    if (visible('#member #rejected')) return 'failed'
    if (!submitted && visible('#member button#checkin:enabled')) return 'ready'
    return false
  }, { timeout: 8000 }, afterClick)
  return handle.jsonValue()
}

let submitted = false
let state
try {
  state = await readState(false)
  if (state === 'ready') {
    log('确认今日未完成，提交一次')
    submitted = true
    await page.click('#member button#checkin:enabled')
    state = await readState(true)
  }
} catch (error) {
  if (error.name !== 'TimeoutError') throw error
  return { status: 'unconfirmed', message: submitted ? '提交后未见结果，请先核实' : '未识别当前状态' }
}
if (state === 'manual_required') return { status: state, message: '请人工完成验证' }
if (state === 'login_required') return { status: state, message: '请在任务的「手动操作」中登录' }
if (state === 'failed') return { status: state, message: '页面明确拒绝签到' }
if (state !== 'done') return { status: 'unconfirmed', message: '无法核实结果' }
if (!submitted) return { status: 'already', message: '今日已签到' }
const points = await page.evaluate(() => document.querySelector('#member #reward')?.textContent.trim())
return {
  status: 'success',
  message: /^\d+$/.test(points ?? '') ? '签到获得 ' + points + ' 积分' : '签到成功，奖励未显示',
}
```

如果明确知道按钮会触发整页导航，在点击前注册等待，使用 `await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click(selector)])`，再核实结果。单页应用只等待新状态。若新页面可同时包含过期提示和成功记录，先确定哪条记录属于本次操作。

## 只读的状态接口

模拟接口用 401 表示未登录，返回 JSON 字段 `requiresHuman` 和 `doneToday`。本例只查状态，不提交。保留首行指令可跳过默认导航，浏览器仍启动。此时 `page.url()` 初始为 `about:blank`，内置 fetch 以入口作为基准。

```js
// @checkin fetch-first
const response = await fetch('/api/status', {
  headers: { Accept: 'application/json' },
  signal: AbortSignal.timeout(10000),
})
log('状态查询 HTTP', response.status)
if (response.status === 401) return { status: 'login_required', message: '请登录' }
if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
  return { status: 'unconfirmed', message: '状态接口未返回预期数据' }
}
let state
try {
  state = await response.json()
} catch (error) {
  if (error.name !== 'SyntaxError') throw error
  return { status: 'unconfirmed', message: '状态数据格式异常' }
}
if (state?.requiresHuman === true) return { status: 'manual_required', message: '请人工验证' }
if (state?.doneToday === true) return { status: 'already', message: '今日已完成' }
return { status: 'unconfirmed', message: '未见今日完成记录，本次仅查询' }
```

- 模板顶层的 `fetch` 由 Worker 发出，导航后相对地址跟随当前页。与入口和当前页同源时自动设置来源并共享本任务的浏览器 Cookie，响应更新也会写回。页面内容需要另行刷新。用 `credentials: 'omit'` 关闭本次自动收发 Cookie。
- 若同一任务允许切换账号，在模板开头或 `fetch-first` 下一行写 `// @checkin profile-by username`。该变量变化时切换浏览器资料。不要用会频繁变化的密码作为区分账号的字段。
