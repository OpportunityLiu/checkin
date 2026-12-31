---
name: checkin-setup
description: 安装、升级和配置 OpportunityLiu/checkin 浏览器签到服务。用于 Docker Compose 部署、反向代理与入口认证、Worker 排错、备份恢复、创建或修改模板与任务、设置变量、手动操作和多时间点调度。编写或调试模板的 JavaScript 逻辑时使用 checkin-script。
---

# Checkin 安装与配置

先区分新安装、维护已有实例、只改任务三种情况。只做用户需要的部分。确认目标实例、访问来源和变更范围。已有实例先查它由谁管理、镜像版本、项目名和 /data 挂载，沿用原管理方式。不要在同一主机盲目再启动一个默认项目。

## 新装

1. 确认 Docker 主机为 Linux amd64 或 arm64，并已安装 Compose。两种架构共用镜像标签，按主机架构自动拉取。固定旧标签时先用 `docker buildx imagetools inspect` 检查它是否包含目标平台。使用现有源码，缺少时可用 `gh repo clone OpportunityLiu/checkin` 获取。以下命令从仓库根目录开始，需保留 `deploy/compose.example.yml` 与同目录的 `chromium-seccomp.json`。
2. 默认镜像为 `ghcr.io/opportunityliu/checkin:latest`，单实例，命名卷持久化到 `/data`。检查项目名 `checkin` 和本机端口 8924 是否冲突。要更改端口，在 `deploy/.env` 设 `CHECKIN_PORT`。按需参考 `deploy/.env.example`，保留已有配置。
3. 在 `deploy/.env` 中用 `TZ` 设置服务和任务浏览器共用的 IANA 时区，默认 `Asia/Shanghai`。Web 和 Worker 必须使用同一时区。更换时区后，已有时间点保留当地日期和时分秒，已错过的触发点不补跑。用 `LOCALE` 单独设置手动操作和自动任务的浏览器语言，默认 `zh-CN`，接受 `en-US` 等 BCP 47 标签。分离部署时只需给 Worker 设置 `LOCALE`。
4. 新装和升级前确认服务已配置 `CLOAKBROWSER_LICENSE_KEY`。可在本机私有的 `deploy/.env` 中填写[免费密钥](https://cloakbrowser.dev/free)。已有 Compose 需要向单容器或分离部署的 Worker 传入同名变量。只检查是否配置，避免将密钥或展开后的配置打印到日志。
5. 本机使用默认仅监听回环地址。要远程使用，先按下节配置入口。应用没有用户系统，能编辑脚本的人可以操作浏览器和读取任务变量。

```sh
cd deploy
docker compose -f compose.example.yml config --quiet
docker compose -f compose.example.yml up -d
docker compose -f compose.example.yml ps
```

检查控制台显示执行器在线。默认本机环境也可在启动后运行下列只读检查。切换端口时同步修改地址。已配置外部来源时走正常认证入口，避免把认证信息写进命令或日志。

```sh
curl -fsS 'http://127.0.0.1:8924/api/state?summary=1' |
  python3 -c 'import json,sys; s=json.load(sys.stdin); print("workerOnline",s["workerOnline"],"timeZone",s["timeZone"],"tasks",len(s["tasks"])); sys.exit(s["workerOnline"] is not True)'
```

## Web 与 Worker 分离部署

- 默认镜像无参数或 `command: ["all"]` 同时运行两端。需要两个容器时，改用 `deploy/compose.split.example.yml`，后续命令也使用该文件。Web 设 `command: ["web"]`，Worker 设 `command: ["worker"]`。只给 Web 设置 `CHECKIN_ORIGIN` 和端口映射，代理上游用宿主机回环地址或同网络的 `web:3000`。
- 两端可以使用独立网络，必须在同一主机使用同一镜像版本、同一时区和同一可读写的本地 `/data` 卷。SQLite 和页面、调试和粘贴所用的 Unix 套接字都在这个卷内。Worker 保留示例中的 Chromium 沙箱和共享内存配置，不开放端口。
- 切换前停掉旧服务，备份并沿用原项目名和数据挂载。确保旧服务不会自动启动，避免重复执行器。升级、备份和回滚都要同时处理两端，回退旧版时还原对应的启动命令。分别检查两个服务状态及实际版本，确认控制台显示执行器在线。

## 入口和故障定位

- CloakBrowser SDK 版本由仓库锁文件固定，随 Checkin 发版升级。Worker 启动时检查最新稳定内核并缓存到 `/data/browser-cache`，首次下载需要联网。看到「浏览器已就绪」后再核对执行器在线。准备失败时每 60 秒重试，检查授权变量、出站网络、磁盘和缓存目录权限。修改环境变量后需重新创建对应容器。

- 远程入口用 HTTPS 和统一认证保护整个站点。将 `CHECKIN_ORIGIN` 设为实际外部来源，例如 `https://checkin.example.com`，含非默认端口，不含路径。宿主机代理可连 `127.0.0.1:8924`，独立容器可在隔离网络访问 `checkin:3000`。避免暴露未认证的后端和浏览器调试端口。
- 仅改端口时保留现有镜像版本，注意示例的 `pull_policy: always` 会拉取镜像。已有配置若写死了端口，设置 `CHECKIN_PORT` 无效。应在原管理工具中修改映射，例如 `127.0.0.1:9200:3000`，同步调整宿主机代理上游。外部网址未变时保留原来的外部来源。
- 代理保留浏览器的 Host、Origin 和发给应用的 If-Match。检查访客无法读取页面和 API，管理员能保存变更。403 先核对浏览器来源与配置。实时更新卡住时检查 `/api/events` 是否被缓冲。手动操作无法连接时检查 `/api/runs/{id}/` 下的 `desktop`、`devtools` 和 `repl` 三个 WebSocket 路径的认证和升级。为 `/devtools/inspector.html` 允许同源嵌入，其他资源沿用原有保护。
- 执行器离线时看 `docker compose -f compose.example.yml logs --tail 100 checkin`，只摘录必要的脱敏错误。检查是否有第二个 Worker、数据目录权限和原密钥。使用目录挂载时需允许容器用户 1000:1000 读写。浏览器启动失败时检查 seccomp 文件、宿主机用户命名空间和共享内存，保留示例的沙箱设置。
- 分离部署时看 `docker compose -f compose.split.example.yml logs --tail 100 worker`。操作窗口会先出现，入口页等待 30 秒只记录提醒，网络错误后用户可以在窗口中刷新。按日志区分虚拟显示、浏览器、画面连接和网页加载问题。

## 配置任务

1. 在「模板」核对入口、脚本和引用它的任务。按名称和 ID 定位，避免重复创建。同一模板可能被多个任务共用。需要写新脚本时用 checkin-script。
2. 创建任务时按脚本添加变量名，值可留空让用户在控制台填写。新任务默认暂停，失败截图默认关闭。改动已有任务时保留其余变量、时间点和开关。通过 API 操作或排查保存冲突时先读[任务与接口说明](references/tasks.md)。
3. 核对「下次运行」显示的服务时区，每个任务独立配置时间点。默认一组 `08:00`，正态标准差 20、指数平均延迟 20、最多提前 60、最多延后 120，单位为分钟。一天多次就新增独立时间点。要固定时刻可把四项都设为 0。
4. 需要登录时由用户从任务行打开「手动操作」，核对站点、完成登录和验证并「保存并退出」。打开窗口会访问入口，只有主动执行代码才运行脚本。浏览器和调试面板使用独立 CDP 连接，Worker 需要 Xvfb 和 xauth。排队上限 10 分钟，15 分钟无操作或会话满 60 分钟会自动结束。保存成功仍需区分站点登录是否有效。
5. 在用户要求试跑且已核对外部操作时才点「运行」。暂停也可手动运行。查看该次记录，区分已完成、需要人工处理和未确认。按用户要求启用调度，回读时间点、开关和下一次触发时间。手动操作、手动运行和定时运行共用一个浏览器，排队期间不要重复提交。
6. 定时任务以 `failed` 结束会在当天自动重试。排错先看「运行记录」中的次数、预计时间和来源。重试会从头执行脚本，确认已完成的操作不会重复。暂停任务或手动运行会取消等待，也可单独点「取消重试」。未确认的结果留给人工核实。

## 更新与恢复

等待队列空闲。记录现有镜像摘要、项目名和数据挂载。停服后将整个本地数据目录或卷做受保护的备份，包括数据库、`master.key`、`profiles/` 和 `artifacts/`。密钥缺失或不匹配时先找回原备份，勿生成新密钥覆盖。

保留原卷和配置，选择目标镜像。示例 `up -d` 会重新拉取镜像。启动后核对版本、入口认证、Worker、任务数和调度。发现任务列表意外为空时先核对挂载。需要回退时，停服后使用原镜像和与其匹配的整套备份，避免两个实例并行执行。交付时说明访问地址、验证结果、实际变更和仍待用户完成的步骤，不输出凭据。
