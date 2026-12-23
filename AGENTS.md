# Checkin 开发约定

## 每轮交付

- 使用中文沟通。先检查 Git 状态和当前分支，保留已有的用户修改。用 `gh` 管理 GitHub 仓库和 Actions，用 Git 管理本地版本和推送。
- 除非用户另有说明，每轮完成代码、配置或文档修改后，验证改动，检查暂存区，自动提交并推送到当前工作的远端分支。默认集成分支为 `main`。只提交本轮相关文件，不强推，不覆盖他人提交。纯问答、检查和仅变更运行数据时无需空提交。
- 提交信息概括用户可见的变化或修复原因，末尾留一空行并附上 `Co-authored-by: Codex <codex@openai.com>`。
- 推送后用 `gh run list` 和 `gh run view` 核对本次 SHA 的工作流。修复本轮引入的失败，汇报提交、测试与发布结果。不要为普通提交自动创建 Git 标签。
- Actions 在 PR 和分支上构建并测试。只有 `main` 当前提交通过后才更新 GHCR 的 `latest`。Git 标签按原名发布，不移除前导 v，不生成其他别名。保留 `latest` 给主分支。

## 项目结构与验证

- `app/` 和 `components/` 是 Next.js 控制台，`lib/` 管理 SQLite、校验、加密和调度，`worker/` 负责单队列执行、浏览器和手动登录。模板是异步 JS 函数体。保留手动运行、定时任务和登录共用的单浏览器限制。
- 使用 Node.js 24 和项目锁定的 pnpm。依赖安装用 `pnpm install --frozen-lockfile`。按改动运行 `pnpm typecheck` 和 `pnpm test`。前端、浏览器、容器或部署相关改动还要运行 `docker build -t checkin:local .` 和 `./scripts/test-container.sh checkin:local`。代理测试在临时容器内完成。
- 安装、升级、入口和任务配置参见 [checkin-setup](.agents/skills/checkin-setup/SKILL.md)。编写和验证模板参见 [checkin-script](.agents/skills/checkin-script/SKILL.md)。更改部署默认值、接口或脚本执行约定时同步检查对应说明和示例。
- 运行集成测试使用临时数据和本机模拟站点。不要用真实账号或线上签到作为常规测试。新功能补相应回归用例。保留 TypeScript 严格模式、单引号和无分号风格。
- 公开仓库只包含框架、通用示例和相关测试。站点模板、私有测试、真实部署域名、环境文件、账号值、浏览器资料、数据库、密钥、截屏和运行日志留在本机。不要强制添加被忽略的文件。检查构建上下文和暂存内容，避免将私有数据写入镜像或公开日志。

## 部署

- 新部署参考 `deploy/compose.example.yml`，默认仅绑定本机回环地址。远程访问需在入口统一认证。更新已有实例时沿用其管理方式，保留原有环境、挂载和安全设置，避免启动第二套实例。
- 镜像发布和运行中容器更新是两个操作。更新线上服务前先核对目标镜像的提交标记与队列空闲状态。更新后验证 Worker、网页、认证、任务及调度，保留可回滚版本。
