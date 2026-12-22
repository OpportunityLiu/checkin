// Demo for the two forms served by tests/browser.test.ts.
if (!(await page.$('#member'))) {
  if (!vars.name || !vars.pin) {
    return { status: 'login_required', message: '请配置 name 和 pin' }
  }
  await page.type('#name', vars.name)
  await page.type('#pin', vars.pin)
  await Promise.all([page.waitForNavigation(), page.click('#login')])
  if (!(await page.$('#member'))) return { status: 'login_required', message: '登录未成功' }
  log('已登录')
}
if (await page.$('#done')) return { status: 'already', message: '今日已签到' }
await Promise.all([page.waitForNavigation(), page.click('#checkin')])
if (!(await page.$('#done'))) return { status: 'unconfirmed', message: '未找到签到完成标记' }
const reward = await page.$eval('#reward', (el) => el.textContent)
return { status: 'success', message: '签到获得 ' + reward + ' 积分' }
