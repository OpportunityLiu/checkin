# 任务与接口说明

优先从控制台配置。需要批量配置或诊断接口时，通过已获授权的同源客户端操作。先核对目标版本的 `lib/api.ts`、`lib/validation.ts` 和 `lib/store.ts`。使用实际入口来源和正常认证。写请求带 `Origin`，JSON 请求带 `Content-Type: application/json`，请求体上限 512 KiB。

## 查询和新建

- `GET /api/state?summary=1` 返回 `timeZone`、`workerOnline`、`templates`、`tasks` 和每个任务最近一条运行摘要 `runs`。模板仍含完整脚本，只提取必要字段。任务的 `variableNames` 是全部变量名，`emptyVariableNames` 是待填写项，接口不回显值。
- 缺少模板时用 `POST /api/templates` 创建，只传 `name`、`url`、`script`。名称 1 至 80 字符，入口为不含账号密码的完整 HTTP(S) 网址，最长 2048 字符。脚本为非空异步 JS 函数体，最多 10 万字符。成功返回 201 和含 `id` 的模板。
- 用 `POST /api/tasks` 创建任务，成功返回 201。下例的 `7` 要替换为实际模板 ID。按脚本需要填变量名，无变量传 `{}`。两组时间分别为默认早间分布与固定晚间时刻。

```json
{
  "name": "示例任务",
  "templateId": 7,
  "enabled": false,
  "screenshot": false,
  "variables": { "username": "" },
  "schedule": {
    "points": [
      { "time": "08:00", "sigma": 20, "tau": 20, "before": 60, "after": 120 },
      { "time": "19:30", "sigma": 0, "tau": 0, "before": 0, "after": 0 }
    ]
  }
}
```

时间点按服务端 `timeZone` 填写，共 1 至 1440 组，`HH:mm` 不可重复。四个参数都是 0 至 1439 的整数分钟。每组每天抽一次，按提前、延后上限和当天边界截断。默认触发范围为 07:00 至 10:00，实际开始可能因排队延后。启用后 `nextAt` 是最早的常规定时触发时刻，单位为毫秒。暂停时为 `null`。

等待重试时任务还会返回 `retry: { at, attempt, runId }`，分别表示重试时刻（毫秒）、第几次重试和来源运行 ID。其余时间 `retry` 为 `null`。查下次运行时比较 `retry.at` 和 `nextAt`，同一时刻常规定时优先。

变量最多 50 个，名称匹配 `^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$`，排除 `__proto__`、`prototype`、`constructor`。值只能是字符串，每项最多 16384 字符。

## 修改时保留变量

`PUT /api/tasks/{id}` 和 `PUT /api/templates/{id}` 都需要完整的可写字段和带双引号的 `If-Match` 版本头。用刚读取的对应记录的 `updatedAt` 生成。不要把响应中的只读字段传回去。已有任务的 `templateId` 不能变。

**保留已有变量必须发送该键和空字符串。省略键会删除对应变量。** 下面的函数只生成暂停任务的请求参数，保留变量、截图设置和全部调度点。调用方通过已认证的同源客户端发送请求。其他修改只改目标字段。

```js
function pauseRequest(task) {
  const { name, templateId, screenshot, schedule } = task
  const variables = Object.fromEntries(task.variableNames.map(key => [key, '']))
  return {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'If-Match': JSON.stringify(String(task.updatedAt)) },
    body: JSON.stringify({ name, templateId, enabled: false, screenshot, schedule, variables }),
  }
}
```

- 428 检查版本头是否缺失或格式错误。412 重新读取记录并对比差异，保留并发修改。写入超时先查询实际结果，避免重复新建或执行。
- 409 表示冲突。排队或运行中的任务暂时不能保存修改，包括暂停。修改模板时，引用它的所有任务都必须空闲。等空闲后重新读取版本再提交。
- 修改成功后检查 `enabled`、`schedule.points`、`nextAt`、`retry` 和两组变量名。暂停会取消等待中的重试。删除任务会清理历史、资料和截图，勿用删除重建来排查开关问题。

## 清除浏览器存储

「编辑任务」底部的「清除浏览器存储」确认后立即生效。仅在用户明确要求清除指定任务时调用 `DELETE /api/tasks/{id}/profile`，带该任务的 `If-Match`，无需请求体。排队、运行或手动登录期间返回 409。成功返回 204，资料目录不存在时也视为成功。

该操作会删除此任务所有账号的浏览器资料，包括 `profile-by` 对应的旧目录。任务变量、调度、待执行的重试、记录和截图全部保留。脚本仍可从任务变量写入 Cookie。依赖手动登录的任务需要用户重新登录。

## 运行记录

任务的 `unreadFailures` 是未查看的失败次数。运行状态为 `failed` 且 `reviewedAt` 为 `null` 时显示红点。日历按 `timeZone` 下的 `createdAt` 分日，底色取当天最后一次运行的状态。选中某日、加载全部日志并滚到底时，网页向 `POST /api/tasks/{id}/review` 发送 `{ "runIds": [31, 32] }`，只标记所列且属于该任务的失败记录。查看状态由实例共享，排查问题时只读 API 不会清除红点。

仅在用户需要实际运行时向 `POST /api/tasks/{id}/run` 发送 `{}`。202 表示入队，记录响应中的运行 ID。用 `GET /api/runs/{id}` 查看状态，`queued`、`running` 均未结束。需要回看时用 `GET /api/tasks/{id}/runs?summary=1` 定位，`GET /api/runs/{id}/logs` 下载日志。日志与截图默认保留 30 天。未确认、取消或超时后先核实站点结果，再决定是否重试。

只有 `trigger` 为 `schedule` 或 `retry` 且结果为 `failed` 才会自动重试。间隔从结束时刻起为 1、2、4、8、16、32 分钟，此后每小时一次，按服务端时区换日停止。来源记录的 `retryAt` 表示仍在等待的重试时间。入队后该字段清空，新记录带有 `retryOf` 和从 1 开始的 `retryAttempt`。手动运行会取代等待中的重试。只取消等待时向 `POST /api/runs/{runId}/cancel` 发送 `{}`，原失败记录保留。若已入队，重新读取状态，按新运行 ID 取消。
