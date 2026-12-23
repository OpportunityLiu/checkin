# Checkin

面向可信内网管理员的浏览器签到工具。Next.js 提供中文控制台，Monaco 在本机加载，独立的 Node.js Worker 用 CloakBrowser 和 Puppeteer 运行 JavaScript。只有模板和任务两层，控制台认证交给反向代理。

- **模板**保存名称、起始网址和 JS 函数体。支持复制、导入和导出 `.js`、插入登录和签到片段、保存时检查语法。
- **任务**引用一个模板，保存变量和调度配置。每个任务有独立的浏览器资料目录，可复用其登录状态。一个模板可以给多个任务使用。
- **运行记录**从任务打开，显示触发方式、运行时间、日志、结果和可选的失败截图。页面通过 SSE 刷新。

仅用于自有或明确允许自动化的站点。模板是有执行权限的代码。应用不区分访客与管理员，只有受信任的脚本作者才应获得访问权。

## 使用镜像

支持 Linux **amd64** 和 **arm64**。两种架构使用同一个镜像标签，Docker 自动选择对应版本。在安装了 Docker 和 Compose 的主机上，从仓库根目录执行以下命令。保留 [Compose 样例](deploy/compose.example.yml) 和 [seccomp 配置](deploy/chromium-seccomp.json) 在同一目录。

```sh
cd deploy
docker compose -f compose.example.yml config --quiet
docker compose -f compose.example.yml up -d
docker compose -f compose.example.yml ps
```

打开 [本机控制台](http://127.0.0.1:8924)，确认执行器在线。默认只监听宿主机回环地址，使用命名卷 `checkin-data` 持久化 `/data`。需要改端口、[时区](#服务时区)或接入反向代理时，在 `deploy/` 参考 [.env.example](deploy/.env.example) 创建 `.env` 并重新运行上面的 `up -d`。远程访问前请先配置[入口认证](#入口认证与存储)。

[GitHub Actions](.github/workflows/image.yml) 在拉取请求和推送时，分别在 amd64 和 arm64 主机上构建镜像并执行离线浏览器测试。两个架构都通过后，才会为 `main` 的最新提交更新 `latest`。推送 Git 标签会发布同名镜像标签，保留前导 `v`，不会移动 `latest`。请使用符合 Docker 标签格式的名称，`latest` 保留给主分支。可用 `docker buildx imagetools inspect ghcr.io/opportunityliu/checkin:latest` 查看镜像支持的平台。

已启动的容器不会因为远端标签变化自动重启。升级前等队列空闲并[停服备份](#运行与数据)。示例的 `pull_policy: always` 会在 `up -d` 时拉取镜像。固定版本可将 `ghcr.io/opportunityliu/checkin:latest` 的 `latest` 换成已发布的 Git 标签。已有部署请沿用原项目名和数据挂载。

## 给 Agent 的技能

仓库的 `.agents/skills/` 下有两个独立技能。在支持项目技能的客户端中打开仓库即可使用。移到别处时请复制对应技能的整个目录，保留相对路径。

| 技能 | 示例请求 |
| --- | --- |
| [checkin-setup](.agents/skills/checkin-setup/SKILL.md) | `$checkin-setup 安装 Checkin，验证执行器，给现有模板配置每天两个时间点，先不启用。` |
| [checkin-script](.agents/skills/checkin-script/SKILL.md) | `$checkin-script 根据我提供的页面样本编写 JS 模板，离线测试首次签到和重复运行。` |

## 从源码构建

镜像使用 Node.js 24 和 pnpm 12.29.0。进入仓库根目录，在有 Docker 的 Linux 主机上构建当前架构的镜像并离线测试。

```sh
docker build -t checkin:local .
./scripts/test-container.sh
```

镜像固定使用 CloakBrowser SDK `0.6.5`，amd64 内核版本为 `146.0.7680.177.5`，arm64 为 `146.0.7680.177.3`。两者均无需注册或配置浏览器密钥。构建时 SDK 下载并校验内核签名和哈希，内核随镜像安装在 `/opt/cloakbrowser`。运行时关闭自动更新，也不需要在首次执行时下载浏览器。

`./scripts/test-container.sh` 在断网临时容器中使用镜像自带的 CloakBrowser、本地模拟站点和临时 SQLite 库，不发布端口。测试检查实际浏览器进程路径，验证手动和定时任务依次运行，并覆盖手动登录的键盘输入、断线重连、资料复用、取消、日志脱敏和 Monaco 保存。脚本可接收镜像名作为第一个参数。

容器内的临时代理会校验测试身份，覆盖未认证请求、SSE 事件、任务开关、版本冲突和手动登录的 WebSocket 连接。宿主机无需另装代理。

内核版本固定后不会自动获得后续安全修复。请限于可信且允许自动化的页面，升级版本时重新构建镜像并执行回归测试。

### 在本地开发

使用普通用户运行，确保主机支持 Chromium 沙箱。`pnpm dev` 会同时启动 Web 和 Worker。源码模式下首次运行任务时，SDK 会联网下载浏览器，默认缓存到数据目录下的 `browser-cache/`。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

打开 [本机控制台](http://127.0.0.1:8924)。默认数据目录为当前目录的 `data/`。`CHECKIN_DATA_DIR` 可以指定其他本地目录，Web 与 Worker 必须使用同一份数据。

```sh
pnpm typecheck
pnpm test
pnpm build
```

默认 `pnpm test` 跳过需要真实浏览器的用例。使用 `CHECKIN_BROWSER_TEST=1 pnpm test` 验证 CloakBrowser。仅在调试时，可用 `CHECKIN_BROWSER_PATH` 指定本机 Chromium。本地生产模式分别运行 `pnpm start` 与 `pnpm worker`。镜像入口已代为启动两个进程。

## 页面导航

任务、模板、编辑页和运行记录都可以通过浏览器后退、前进或刷新。点击任务名打开运行记录，选择具体记录后可以复制地址，例如 `/#/tasks/1/history/3`。点击模板名打开编辑器，例如 `/#/templates/1/edit`。也可以用 Ctrl 或 ⌘ 点击名称在新标签页打开。

列表的搜索词和筛选条件会保留在地址的 `#` 后面，分享链接前请检查搜索内容。修改搜索词、筛选或选中的记录会更新当前地址，不会增加后退次数。离开未保存的编辑页时会提示确认，草稿和任务变量值不会写入地址或历史状态。

## 手动登录

1. 在「任务」里点击目标行的「手动登录」。暂停的任务也能打开。等待站点页面出现，核对域名，在站点内自行输入凭据并完成验证。后退到列表时登录仍在运行，可以通过浏览器前进或「返回登录」重新连接。原标签页一次保留一个登录窗口，打开过期链接不会重新启动登录。
2. 要从本机粘贴，先点远端输入框，再按 `Ctrl+V` 或 `⌘V`，也可点窗口右上角的「粘贴」。按钮需要浏览器允许读取剪贴板。若权限被拒绝，请直接用快捷键。每次仅向当前登录窗口发送你主动粘贴的纯文本，最多 16384 个字符。不会自动同步剪贴板，也不会把粘贴内容写进任务变量或运行日志。
3. 看到已登录的站点首页后点「保存并退出」。这个动作会关闭浏览器，登录是否成功由网站决定。刷新原标签页可以重新连接。
4. 回到任务列表。先核对模板执行的操作，再按需点击「运行」验证。手动登录只打开模板入口，不运行模板脚本，不注入任务变量，不保留截图，也不改变定时开关。网站仍可能在打开入口时执行操作。

浏览器资料保存在该任务的独立目录。站点保存的持久数据可供下次运行使用，过期后需要重新登录。模板里原有的登录代码和必填变量仍会生效。使用 `@checkin profile-by` 的模板在对应变量变化后会切换资料目录。

手动登录排队和占用浏览器各限 10 分钟。点击「提前结束」或超时都可能保留已经写入的资料。需要退出站点账号时，请先在站点内登出。当前窗口只支持同源主页面，跨站跳转和弹窗登录可能无法使用。

容器自带 Xvfb、xauth、x11vnc，源码运行需在 Linux Worker 安装这三个组件。noVNC 通过控制台同源 WebSocket 连接，反向代理须对升级请求使用原有认证。无需开放 VNC 端口。临时连接凭证只在发起窗口的标签页中保存，结束后失效。

## 编写模板

1. 进入「模板」，新建模板，填写名称和站点的完整 HTTP(S) 入口地址。浏览器默认会先访问入口。
2. 在 Monaco 里编写异步函数体，可直接使用 `await`，无需导出函数。`page` 是 Puppeteer Page，`vars` 为只读任务变量，`log(message)` 写入本次运行日志。编辑器从本机加载 JavaScript 语言服务和 Puppeteer 类型声明。输入 `page.` 查看成员补全，悬停在方法名上查看签名。
3. 从模板创建任务，按脚本引用添加变量。新任务默认关闭调度。可先手动运行并查看日志，确认页面标记后勾选「启用调度」。
4. 脚本先判断是否已登录，再按需走站点允许的正常登录流程。需要人工验证时返回 `manual_required`。入口和脚本结束处也会检查常见人工验证提示，特殊页面需由脚本明确处理。

[通用模板示例](examples/basic.js) 与[本地测试页](tests/browser.test.ts)配套，演示如何检查登录状态、处理表单跳转、识别已完成状态和读取积分。可将示例导入编辑器，按自己的站点调整选择器与等待条件。

| 返回的 status | 控制台含义 |
| --- | --- |
| `success` | 已核实签到成功 |
| `already` | 今日已签到 |
| `login_required` | 登录状态失效或需要补全变量 |
| `manual_required` | 需要人工处理，本次结束 |
| `unconfirmed` | 结果不明确，请核实后再决定是否执行 |
| `failed` | 执行失败 |

缺少有效的 `{ status, message }` 会记为未确认。支持当前标签页内的同源导航，跨源登录跳转与弹窗不在支持范围。脚本运行期间不会弹出交互登录窗口。


### 实时调试

使用示例部署时，在服务器的 `deploy/` 目录运行下面的命令，然后在控制台点击任务的「运行」。第二条命令只看任务 1，并合并标准输出和错误输出。

```sh
docker compose -f compose.example.yml logs --tail 100 -f checkin
docker compose -f compose.example.yml logs --tail 100 -f checkin 2>&1 | grep --line-buffered 'task=1 '
```

从 `START` 到 `END`，每条日志都带有服务时区下的时间、任务编号、运行编号、触发方式和任务名。结束行包含状态、耗时和结果。脚本的 `log(...args)`、`console.log/info/dir/debug` 进入标准输出，`console.warn/error` 进入标准错误。容器将换行显示为 `\n`，长行按 UTF-8 字符边界分段，每段都有任务编号和序号，最后一段带 `last`。网页和下载文件保留完整原行。旧的网页历史不会回放到新容器。

Checkin 保留脱敏后的完整日志和运行结果，不按字符数或条数裁切。打开任务的「运行记录」，选择一次运行，点击「下载日志」即可保存包含时区、时间、所有已写入日志及结果的 UTF-8 文本。运行中下载只包含当时已写入的部分。旧版已经截掉的内容无法补回。调试大量输出时请留意磁盘占用。

任务列表和历史列表使用 `?summary=1` 只加载摘要。调用 `GET /api/runs/{id}` 可读取该次运行的完整 JSON，`GET /api/runs/{id}/logs` 可下载文本。原有列表接口不带参数时仍返回完整记录。

```js
try {
  const res = await fetch('/api/status')
  console.debug('查询状态', { status: res.status, ok: res.ok })
} catch (error) {
  console.error(error)
  return { status: 'unconfirmed', message: '查询状态失败' }
}
```

`console.error(error)` 和未捕获的异常会尽量标出 `checkin.js:行:列`，对应 Monaco 中的模板位置。脚本自己捕获并丢弃的异常无法事后恢复。在 `page.evaluate` 内使用的是网页自己的控制台，可将所需的非敏感信息返回给模板再用 `log` 输出。Worker 不自动收集网站的全部控制台消息、请求头或页面内容。

两处输出使用同一套已知变量及 Cookie 遮盖规则，仍请避免打印登录信息、完整响应和带密钥的 URL。Docker 日志保留期限由容器的日志驱动管理，与网页历史独立。

### 脚本内的 fetch

在模板顶层使用 `await fetch(url, init)`。请求由 Node.js 发出，不改变当前标签页。字符串相对当前 `page.url()` 解析，同源时自动设置 Referer，去掉 URL 片段。显式传入的请求头优先，`referrer: ''` 或 `referrerPolicy: 'no-referrer'` 关闭自动来源。支持 Node Fetch 接受的 HTTP 请求头，连接、长度等传输细节仍受运行时校验。

```js
const response = await fetch('./api/status', {
  headers: { Accept: 'application/json', Referer: new URL('/home', page.url()).href },
  signal: AbortSignal.timeout(15000),
})
if (!response.ok) return { status: 'unconfirmed', message: 'HTTP ' + response.status }
const state = await response.json()
return state.done
  ? { status: 'already', message: '今日已完成' }
  : { status: 'unconfirmed', message: '未见完成记录' }
```

- 可传入 `Request`、`URL`、`Headers`、`URLSearchParams`、`FormData`、`Blob` 或流。流式上传使用 `duplex: 'half'`。任务结束会取消仍在等待的请求。
- 与模板入口和当前页同源的请求自动共享当前任务的浏览器 Cookie。例如，用 `page` 完成登录后直接 `await fetch('/api/status')`。接口返回的 `Set-Cookie` 在请求返回前写回浏览器，后续网页请求或 `page.reload()` 会带上更新后的状态。页面内容不会自动刷新。
- 每次同源跳转都会先处理响应里的 Cookie，再根据目标路径重新选择。手写 `headers.Cookie` 只覆盖本次发出的请求头，响应仍可更新浏览器。设置 `credentials: 'omit'` 可以关闭本次请求的自动收发。
- 跨源请求不自动读写任务 Cookie，即使指定 `credentials: 'include'`。跨源跳转会丢弃自定义头，停止该次请求链的 Cookie 共享，且禁止跨源自动重发写入正文。不要把账号值、URL 查询串或完整响应写入日志。
- 首行可写 `// @checkin fetch-first`。浏览器仍会启动，页面初始为 `about:blank`，首次导航前使用模板入口解析相对地址和生成同源 Referer。这类模板应主动检查响应是否要求登录或人工验证。
- 模板开头（或 `fetch-first` 下一行）可用 `// @checkin profile-by username` 指定区分账号的任务变量，多个名字用空格分隔。更换这些变量后使用独立的浏览器资料，避免误用上一个账号的登录状态。旧资料保留在任务目录，删除任务时一起清理。

## 服务时区

调度、跨日判断、控制台、手动登录截止时间和日志共用服务端的 `TZ`。默认值为 `Asia/Shanghai`。使用 Compose 示例时，在 `deploy/.env` 中设置 IANA 时区名称，例如 `TZ=America/New_York` 或 `TZ=UTC`。等队列空闲后，在 `deploy/` 运行 `docker compose -f compose.example.yml up -d` 重新创建容器。源码部署请给 Web 和 Worker 设置相同的 `TZ` 并重启。可在任务页「下次运行」或 `GET /api/state?summary=1` 的 `timeZone` 字段核对生效的时区名称。服务会将别名规范化，时区无效时启动失败。

更换时区后，已抽取的时间点按原日历日期和钟表时间换算。例如原定 15 日 08:12 触发，就改为新时区 15 日 08:12。已错过的时间点不补跑。历史记录保留原时间戳，网页与新下载的日志按当前时区显示。已经输出到容器的日志保持原样。

遇到夏令时跳时，落在缺失时段的触发点会按跳过的时长顺延，例如 02:30 顺延到 03:30。回拨时取第一次出现的时刻，同一组当天只触发一次。

## 每日调度

每个任务有自己的时间点列表。点击「添加时间点」会复制当前组的参数，选中各个时间点可以分别调整。即使使用相同模板，任务间也不会共享设置。基准时间按[服务时区](#服务时区)填写，使用 `HH:mm`，其他参数填写整数分钟。

| 示例组 | 基准时间 | 正态标准差 σ | 指数平均延迟 τ | 最多提前 | 最多延后 | 可能触发的范围 |
| --- | --- | --- | --- | --- | --- | --- |
| 早间（新任务默认） | 08:00 | 20 | 20 | 60 | 120 | 07:00 至 10:00 |
| 晚间 | 19:30 | 8 | 15 | 20 | 40 | 19:10 至 20:10 |

![多组时间点与晚间组的实时曲线](docs/schedule.png)

每组每天抽取一个触发时刻。先在基准时间上加一个均值为零的正态偏移，再加一个均值为 τ 的指数延迟。只保留前后上限以内且属于当天的秒数，按剩余概率重新归一化。曲线和调度共用逐秒概率。σ 越大，左右波动越宽。τ 越大，向后拖延的概率越高。τ 是截断前的平均延迟。设成 0 即关闭对应的随机分量，两个分量都为 0 时按基准时间执行。

每组独立保存下一次触发时间。重启、改名或调整另一组参数时，保持未改动组已抽取的时间。同一任务的基准时间不能重复，实际触发时刻可以重合。两组撞在一起时，后一组等前一组结束后再排队。遇到手动执行覆盖同一任务的定时触发点，沿用手动执行结果。队列繁忙时，实际开始时间可能晚于曲线所示的触发范围。

从旧版升级时，原每日固定任务保留原时间，原手动任务关闭调度。旧的均匀时间窗和 Cron 规则暂停，需重新配置并启用。原始配置保留在升级后数据库的 `tasks.previousSchedule` 列。

## 运行与数据

- **手动登录、手动运行和定时运行共用 SQLite FIFO 队列，全局并发固定为 1。** 一个 Worker 持有租约，数据库只允许一条运行中记录。执行期间仍处理新触发点。同一任务排队或运行时无法重复提交。手动登录不会替代同日到点的定时执行。暂停只影响后续定时执行。
- 模板单次执行限时 120 秒。若浏览器在建立 DevTools 连接时提前关闭，执行器会在访问站点前重启一次浏览器。取消、超时或中断后，网站可能已经处理了提交，请先核实。重启跳过跨日的定时积压，不自动重试中断任务。日志和截图保留 30 天。
- 变量使用 AES-256-GCM 加密，接口只回传名称和待填写的变量名。可先保存变量名，稍后分次填写。脚本读取待填写变量时得到空字符串。填入的变量值只在输入框聚焦时显示，失焦后显示圆点。保存后重新打开任务时不回显原值。已填变量留空保留原值，移除一行会删除对应变量。日志会遮盖已知变量值，仍需避免记录隐私、网址中的令牌或页面原文。失败截图默认关闭。
- **备份**时先停止服务，将 `checkin.db`、`master.key`、`profiles/`、`artifacts/` 及其他数据文件一起备份。已有任务时丢失密钥或密钥不匹配将阻止正常启动。浏览器资料、脚本、截图和日志可能包含敏感内容，应限制整份数据目录和备份的权限。删除任务会同步删除其运行记录、资料和截图。

## 入口认证与存储

1. 仅在可信主机上直接使用本机控制台。远程访问时，用带身份验证的 HTTPS 反向代理保护整个站点，包括静态文件、API、事件流和 WebSocket。限制访问者为可信管理员。与宿主机同机的代理可连接 `127.0.0.1:8924`。若代理运行在另一容器，可使用隔离网络中的服务地址 `checkin:3000`，无需发布宿主机端口。
2. 将 `CHECKIN_ORIGIN` 设为浏览器实际访问的来源，例如 `https://checkin.example.com`，包含非默认端口，不带路径。保留原始 `Host`、`Origin` 和发给 Checkin 的 `If-Match`。认证子请求无需携带版本号。认证完成后移除上游不需要的认证凭据。
3. 关闭 `/api/events` 的响应缓冲，允许 `/api/runs/{id}/desktop` 的 WebSocket 升级。验证访客无法读取控制台或 API，管理员能看到执行器在线、保存修改并收到实时更新。保存返回 403 时检查来源和转发头，428 时检查版本头，412 时先刷新并核对其他人的修改。
4. 保持单实例并将 SQLite 数据放在本机文件系统。若改用目录挂载，准备容器用户 `1000:1000` 可读写的私有目录，挂到 `/data`。已有实例切勿直接切换到空卷或删除原卷。

**执行权限**　Node.js 的 `vm` 和页面导航检查无法隔离恶意模板。能编辑脚本的人可以控制 Worker 里的 Puppeteer 对象并读取任务变量。不要允许不受信任的人访问控制台，不要挂载宿主机 Docker 套接字或无关服务的配置。

**Chromium 沙箱**　示例使用 `no-new-privileges`，移除默认 capabilities 后只保留 `SYS_CHROOT`。容器专用的 [seccomp 配置](deploy/chromium-seccomp.json) 基于 Moby profiles v0.3.0 的默认规则，参考 [Chromium 容器运行说明](https://playwright.dev/docs/docker#recommended-docker-configuration) 为命名空间操作放行 `clone`、`setns` 和 `unshare`。见 [上游许可证](deploy/LICENSE.moby-seccomp)。宿主机仍需允许创建用户命名空间，无需修改宿主机全局 Docker 配置。
