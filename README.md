# Checkin

面向可信内网管理员的浏览器签到工具。Next.js 提供中文控制台，Monaco 在本机加载，独立的 Node.js Worker 用 CloakBrowser 和 Puppeteer 运行 JavaScript。只有模板和任务两层，控制台认证交给反向代理。

- **模板**保存名称、起始网址和 JS 函数体。支持复制、导入和导出 `.js`、插入登录和签到片段、保存时检查语法。
- **任务**引用一个模板，保存变量和调度配置。每个任务有独立的浏览器资料目录，可复用其登录状态。一个模板可以给多个任务使用。
- **运行记录**按日历显示最近 30 天的运行情况。选择日期可以查看当天每次执行的结果、日志和可选的失败截图。页面通过 SSE 刷新。
- **总日志**把全部任务按日期排在同一页。点击右侧日期刻度跳转，点击结果行展开或折叠单次运行的日志。
- **[手动操作](#手动操作)**可以登录站点，在同一网页上用 Chrome DevTools 检查元素和请求，或在脚本控制台逐步调试模板。

仅用于自有或明确允许自动化的站点。模板是有执行权限的代码。应用不区分访客与管理员，只有受信任的脚本作者才应获得访问权。

## 使用镜像

支持 Linux **amd64** 和 **arm64**。两种架构使用同一个镜像标签，Docker 自动选择对应版本。在安装了 Docker 和 Compose 的主机上，从仓库根目录执行以下命令。保留 [Compose 样例](deploy/compose.example.yml) 和 [seccomp 配置](deploy/chromium-seccomp.json) 在同一目录。

**首次安装或从旧镜像升级**，请先在 `deploy/.env` 里设置 `CLOAKBROWSER_LICENSE_KEY`，可参考 [.env.example](deploy/.env.example)。[CloakBrowser 免费密钥](https://cloakbrowser.dev/free)支持一个并发会话，适合 Checkin 的单浏览器队列。已有 Compose 文件需把这个变量传给执行器所在的服务。请勿将密钥放进模板、镜像或仓库。

```sh
cd deploy
docker compose -f compose.example.yml config --quiet
docker compose -f compose.example.yml up -d
docker compose -f compose.example.yml ps
```

打开 [本机控制台](http://127.0.0.1:8924)，确认执行器在线。Worker 启动时通过官方 SDK 检查最新稳定内核，首次使用需要联网下载并验证签名和校验和。准备期间 Web 可用，任务会等到浏览器就绪后执行。日志中的「浏览器已就绪」会显示当前内核版本。准备失败时每 60 秒重试一次，修正环境变量后请重新创建容器。

默认只监听宿主机回环地址，使用命名卷 `checkin-data` 持久化 `/data`。如需配置端口、[时区和浏览器语言](#服务时区)或反向代理，修改 `deploy/.env` 后重新运行上面的 `up -d`。远程访问前请先配置[入口认证](#入口认证与存储)。

[GitHub Actions](.github/workflows/image.yml) 在拉取请求和推送时，分别在 amd64 和 arm64 主机上构建镜像并执行离线浏览器测试。两个架构都通过后，才会为 `main` 的最新提交更新 `latest`。推送 Git 标签会发布同名镜像标签，保留前导 `v`，不会移动 `latest`。请使用符合 Docker 标签格式的名称，`latest` 保留给主分支。可用 `docker buildx imagetools inspect ghcr.io/opportunityliu/checkin:latest` 查看镜像支持的平台。

已启动的容器不会因为远端标签变化自动重启。升级前等队列空闲并[停服备份](#运行与数据)。示例的 `pull_policy: always` 会在 `up -d` 时拉取镜像。固定版本可将 `ghcr.io/opportunityliu/checkin:latest` 的 `latest` 换成已发布的 Git 标签。已有部署请沿用原项目名和数据挂载。

### 分开运行 Web 和 Worker

默认用一个容器即可。需要为浏览器单独指定网络、分开看日志或独立重启控制台时，可以使用同一镜像的两个入口。无需在 Compose 里填写 Node.js 命令或源码路径。

| Compose `command` | 进程 | 端口与日志 |
| --- | --- | --- |
| 省略或 `["all"]` | 同时启动 Web 和 Worker | 容器内 3000，合并输出 |
| `["web"]` | 控制台、API、事件流和手动操作 WebSocket | 容器内 3000，配置 `CHECKIN_ORIGIN` |
| `["worker"]` | 调度、队列、浏览器和手动操作画面 | 在这里设置 `CLOAKBROWSER_LICENSE_KEY`，无需发布端口 |

新装时用[分离部署示例](deploy/compose.split.example.yml)替换单容器示例。以下命令在 `deploy/` 目录内执行。

```sh
docker compose -f compose.split.example.yml config --quiet
docker compose -f compose.split.example.yml up -d
docker compose -f compose.split.example.yml ps
docker compose -f compose.split.example.yml logs --tail 100 -f worker
```

- 两个容器运行在**同一台主机**，使用同一版镜像、相同的 `TZ` 和同一个可读写的本地 `/data` 卷。队列和心跳通过 SQLite 传递，页面、调试和粘贴功能通过卷里的 Unix 套接字连接。不要只共享数据库文件，也不要用跨主机的网络文件系统。
- 示例让两个服务使用独立网络。代理只连接 Web，宿主机使用 `127.0.0.1:8924`，同一前端网络的代理可用 `web:3000`。浏览器和脚本从 Worker 出站。仅 Worker 需要示例中的共享内存和 Chromium 沙箱配置。
- 从单容器切换时，先等队列和手动操作空闲，停掉原服务并备份。保留原项目名及实际数据挂载，移除旧服务容器并保留数据卷，再启动新服务。每份数据只运行一个 Worker。反向切换时同样先停掉两个服务。
- 升级或恢复前同步停掉两端，成对更新镜像和配置。启动后核对控制台的执行器状态、任务数与下次运行时间。若页面能打开但执行器离线，检查 Worker 日志和两端的挂载。回退到不支持角色命令的旧镜像时需一并还原原来的启动命令。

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

CloakBrowser SDK 由 `package.json` 和 `pnpm-lock.yaml` 固定版本，随 Checkin 发版升级。Docker 构建直接使用仓库锁文件。公开镜像包含 SDK 和独立的开源 [DevTools 前端](https://www.npmjs.com/package/chrome-devtools-ui)，构建无需密钥，浏览器内核由部署方按 [CloakBrowser 内核许可](https://github.com/CloakHQ/CloakBrowser/blob/main/BINARY-LICENSE.md) 下载。

`./scripts/test-container.sh` 先检查生产镜像，再联网安装 Debian Chromium 到单独的测试镜像层。浏览器测试使用断网临时容器、本地模拟站点和临时 SQLite 库，不需要密钥，也不发布端口。测试检查实际浏览器进程路径，验证手动和定时任务依次运行，并覆盖手动操作的键盘输入、断线重连、资料复用、取消、日志脱敏和 Monaco 保存。脚本可接收镜像名作为第一个参数。

容器内的临时代理会校验测试身份，覆盖未认证请求、SSE 事件、任务开关、版本冲突和手动操作的 WebSocket 连接。宿主机无需另装代理。

Worker 启动时检查最新稳定内核，并将内核缓存在数据目录下的 `browser-cache/`，容器内默认为 `/data/browser-cache`。SDK 会缓存版本检查结果，短时间内重启可复用下载。任务和手动操作使用已准备好的内核。要检查内核更新，可在队列空闲后重启 Worker，无需重新构建镜像。

### 在本地开发

使用普通用户运行，确保主机支持 Chromium 沙箱。先在 Worker 的环境中设置 `CLOAKBROWSER_LICENSE_KEY` 或用 `CHECKIN_BROWSER_PATH` 指定本地 Chromium。`pnpm dev` 会准备 Monaco 和 DevTools，同时启动 Web 和 Worker。可用 `CLOAKBROWSER_CACHE_DIR` 覆盖内核缓存目录。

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

默认 `pnpm test` 跳过需要真实浏览器的用例。使用 `CHECKIN_BROWSER_TEST=1 pnpm test` 验证 CloakBrowser。仅在调试时，可用 `CHECKIN_BROWSER_PATH` 指定本机 Chromium。本地生产模式分别运行 `pnpm start` 与 `pnpm worker`。镜像默认启动两个进程，也可按角色分别启动。

## 页面导航

任务、模板、编辑页和运行记录都可以通过浏览器后退、前进或刷新。点击任务名打开运行记录，点击日志里的运行编号后可以复制地址，例如 `/#/tasks/1/history/3`。点击模板名打开编辑器，例如 `/#/templates/1/edit`。也可以用 Ctrl 或 ⌘ 点击名称在新标签页打开。

日历按服务端时区和入队日期分组，底色表示当天最后一次运行的状态。当天有未查看的失败（`failed`）时，日期和任务的运行记录按钮会显示红点，即使后续重试成功也保留。点击「失败待查看」可定位最近一条未读失败。

单个任务的运行记录按从新到旧排列，日志默认展开。点击结果行可单独折叠。当天日志全部加载后，滚到弹层底部即可消除当天已展开记录的红点。一屏能显示全部内容时自动消除。查看状态由整个实例共享，查看记录不会改变执行结果或重试计划。

打开「总日志」（`/#/logs`）默认定位到今天。向上滚动看之前的记录，或点击右侧日历跳转。记录按入队时间从旧到新排列。每条日志默认折叠，展开失败记录并看到这条日志的末尾才会清除它的红点。点击运行编号可进入单任务记录，返回后保留之前查看的日期。

右侧日历每周日固定显示长刻度，颜色按每个任务当天最后一次运行汇总。多个任务状态不同时，按失败、待处理、进行中、已取消、完成的顺序优先显示。没有记录的日期用浅色表示。红点单独统计未查看的失败，包含后续已重试成功的记录。

列表的搜索词和筛选条件会保留在地址的 `#` 后面，分享链接前请检查搜索内容。修改搜索词、筛选或选中的记录会更新当前地址，不会增加后退次数。离开未保存的编辑页时会提示确认，草稿和任务变量值不会写入地址或历史状态。

## 手动操作

1. 在任务行点「手动操作」。暂停的任务也能打开。窗口先显示网页，自动访问模板入口。初次打开不会执行模板，访问页面本身可能产生实际操作。页面加载后请核对域名再登录。可用工具栏「刷新」或「入口」重新访问。
2. 要从本机粘贴，先点远端输入框，再按 `Ctrl+V` 或 `⌘V`，也可点窗口右上角的「粘贴」。按钮需要浏览器允许读取剪贴板。若权限被拒绝，请直接用快捷键。每次仅向当前操作窗口发送你主动粘贴的纯文本，最多 16384 个字符。不会自动同步剪贴板，也不会把粘贴内容写进任务变量或运行日志。
3. 看到已登录的站点首页后点「保存并退出」。这个动作会关闭浏览器，登录是否成功由网站决定。刷新原标签页可以重新连接。
4. 后退到任务列表时会话仍在运行，可前进或点「返回操作」。浏览器重连不会重复执行命令。刷新本地标签页会清空编辑草稿、输入历史和输出，Worker 中的 REPL 变量保留到重置或会话结束。

### 两个控制台有什么区别

首次只显示网页。用右上角的开关展开右侧 DevTools 和底部控制台。拖动分隔条调整比例，双击复位。浏览器会记住上次布局，窄屏使用标签页切换。

| 面板 | 执行环境 | 适合检查的内容 |
| --- | --- | --- |
| DevTools | 当前网页 | Elements 查看和修改 DOM，Network 看网页请求，Console 执行网页 JS，Sources 调试页面代码 |
| 底部控制台 | 任务的 Worker | 用 `page`、`vars`、`fetch` 和 `log` 调试模板步骤。可开关「请求摘要」查看 Worker 请求的方法、脱敏地址、状态和耗时 |

在底部控制台依次输入以下两条命令，每条按 Enter 执行。Shift+Enter 换行，上下键调出历史。

```js
const title = await page.title()
title
```

「载入模板」将已保存的脚本复制到临时编辑区。Ctrl+Enter 执行选区或当前行，沿用 REPL 变量。Ctrl+Shift+Enter 运行整个异步函数体，可直接 `return` 结果。整段有独立的局部变量，使用当前网页，忽略控制首次导航的 `fetch-first` 注释。执行不会自动刷新或写回模板。清空输出只清除显示，重置环境会释放 REPL 变量、定时器和请求，保留网页。

**调试操作会实际生效。** 首次执行脚本时 Worker 提供当前任务的只读变量。调试区沿用脚本日志脱敏，输入、输出和网络事件不进入运行记录或容器日志。DevTools 可显示站点原始数据，请勿分享敏感内容。调试期间不保存失败截图，也不会更改定时开关或自动重试。

浏览器资料保存在该任务的独立目录。站点保存的持久数据可供下次运行使用，过期后需要重新登录。模板里原有的登录代码和必填变量仍会生效。使用 `@checkin profile-by` 的模板在对应变量变化后会切换资料目录。

需要重新开始时，在「编辑任务」底部点「清除浏览器存储」。确认后立即删除该任务所有账号的浏览器资料，包括 Cookie、本地存储和缓存，无需再点保存。排队、运行或手动操作期间无法清除。

清除后保留任务变量、调度、待执行的重试、记录和截图。下次运行会创建新的浏览器资料，脚本仍可从任务变量写入 Cookie。依赖登录状态的任务需要重新登录。

入口页等待 30 秒后会在运行记录和 Worker 日志中提醒一次，窗口仍可操作。网络错误时可在远端浏览器内刷新，也可直接保存或结束。诊断日志区分虚拟显示、浏览器、画面连接、剪贴板服务和入口页加载。入口页只记录耗时、HTTP 状态或错误类别，不输出完整网址。

手动操作最多排队 10 分钟，连续 15 分钟无操作或占用浏览器满 60 分钟自动结束，最后一分钟提醒。一次只执行一条命令。同步执行上限 5 秒，命令超过 120 秒仍未结束时 Worker 会关闭整个会话。点「提前结束」或超时都可能保留已写入的资料。要退出站点账号，请先在站点内登出。主页面跳转到其他来源会停止操作，弹出的窗口会被关闭。

容器自带 Xvfb 和 xauth，源码运行需在 Linux Worker 安装这两个组件。左侧通过 Chrome DevTools Protocol（CDP）显示网页内容，浏览器原生对话框和系统窗口不在画面内。DevTools 与网页画面使用独立的页面连接，初次展开时回放内存中有限的首批网络事件。仅支持当前页及其关联的框架和工作线程，部分浏览器级功能不可用。

DevTools 的[静态前端](scripts/devtools/prepare.mjs)在构建时独立打包并保留[上游许可](scripts/devtools/LICENSE)。反向代理需要保护 `/devtools/` 静态资源，并允许同源嵌入 `/devtools/inspector.html`。对 `/api/runs/{id}/` 下的 `desktop`、`devtools`、`repl` 三个 WebSocket 路径沿用入口认证。无需开放浏览器调试端口。临时连接凭证只在发起窗口的标签页中保存，结束后失效。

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
| `failed` | 确认失败，定时运行会[自动重试](#失败重试) |

缺少有效的 `{ status, message }` 会记为未确认。支持当前标签页内的同源导航，跨源登录跳转与弹窗不在支持范围。脚本运行期间不会弹出交互操作窗口。


### 实时调试

使用示例部署时，在服务器的 `deploy/` 目录运行下面的命令，然后在控制台点击任务的「运行」。第二条命令只看任务 1，并合并标准输出和错误输出。

```sh
docker compose -f compose.example.yml logs --tail 100 -f checkin
docker compose -f compose.example.yml logs --tail 100 -f checkin 2>&1 | grep --line-buffered 'task=1 '
```

从 `START` 到 `END`，每条日志都带有服务时区下的时间、任务编号、运行编号、触发方式和任务名。结束行包含状态、耗时和结果。脚本的 `log(...args)`、`console.log/info/dir/debug` 进入标准输出，`console.warn/error` 进入标准错误。容器将换行显示为 `\n`，长行按 UTF-8 字符边界分段，每段都有任务编号和序号，最后一段带 `last`。网页和下载文件保留完整原行。旧的网页历史不会回放到新容器。

Checkin 保留脱敏后的完整日志和运行结果，不按字符数或条数裁切。打开任务的「运行记录」，点击对应结果行右侧的下载图标即可保存包含时区、时间、所有已写入日志及结果的 UTF-8 文本。运行中下载只包含当时已写入的部分。旧版已经截掉的内容无法补回。调试大量输出时请留意磁盘占用。

任务列表和单任务历史使用 `?summary=1` 只加载摘要。总日志使用 `GET /api/runs` 一次获取保留期内所有运行的摘要，含最多 256 个字符的单行结果预览。展开后通过 `GET /api/runs/{id}` 读取完整 JSON，`GET /api/runs/{id}/logs` 可下载完整文本。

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
- 模板开头（或 `fetch-first` 下一行）可用 `// @checkin profile-by username` 指定区分账号的任务变量，多个名字用空格分隔。更换这些变量后使用独立的浏览器资料，避免误用上一个账号的登录状态。旧资料保留在任务目录，清除浏览器存储或删除任务时一起清理。

## 服务时区

使用 Compose 示例时，在 `deploy/.env` 中设置以下变量。手动操作、手动运行和定时任务启动 CloakBrowser 时都使用浏览器默认的语言和时区，Checkin 不传入 `locale` 或 `timezone` 启动参数。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `TZ` | `Asia/Shanghai` | 调度、跨日判断、控制台、手动操作截止时间和日志共用的时区。使用 IANA 名称，例如 `America/New_York` 或 `UTC`。浏览器进程也会继承该环境变量。 |
| `LOCALE` | `zh-CN` | 指定本地 Linux Chromium 时，Worker 用它设置进程的 `LANG`。使用 BCP 47 标签，例如 `en-US` 或 `ja-JP`。 |

等队列空闲后，在 `deploy/` 运行 `docker compose -f compose.example.yml up -d` 重新创建容器。分离部署使用 `compose.split.example.yml`。Web 和 Worker 的 `TZ` 必须一致，`LOCALE` 只需配置在 Worker。源码部署修改环境变量后重启相应服务。时区无效时服务启动失败，语言标签格式错误时 Worker 启动失败。

可在任务页「下次运行」或 `GET /api/state?summary=1` 的 `timeZone` 字段核对规范化后的时区。也可以在「手动操作」的脚本控制台运行 `await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions())` 查看当前网页的 `locale` 和 `timeZone`。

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

### 失败重试

只有定时运行或其重试以 `failed` 结束时，才会从本次结束算起，依次等待 **1、2、4、8、16、32、60 分钟**，此后每小时重试一次。按服务端 `TZ` 换日后停止，昨天排队的重试也会跳过。成功、已完成、需要登录或人工处理、未确认及取消都会终止重试。手动运行和手动操作失败不会触发重试。

任务列表显示重试次数和预计时间。「运行记录」里可以查看上次失败的日志，或点「取消重试」保留失败记录。暂停任务或手动运行同一任务也会取消等待。等待期间不占用浏览器，重启后保留当天的重试计划。升级时不会补跑旧失败记录。

重试保留其他时间点已抽取的时刻。下一组定时先到或同时到时，优先执行该组，重新计算退避。重试已入队且覆盖同日下一组时，沿用重试结果，只有重试仍为 `failed` 才接着执行到点的那一组。

**每次重试都会从头执行整份模板。** 未捕获的脚本异常也会记为 `failed`。涉及发言、兑换等操作时，每一步都要先检查是否已完成。提交后超时、断线或无法确认结果时，捕获该步骤的异常并返回 `unconfirmed`，留给人工核实。

## 运行与数据

- **手动操作、手动运行、定时运行和重试共用 SQLite FIFO 队列，全局并发固定为 1。** 一个 Worker 持有租约，数据库只允许一条运行中记录。执行期间仍处理新触发点。同一任务排队或运行时无法重复提交。手动操作不会替代同日到点的定时执行。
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
