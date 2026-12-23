# NodeSeek RSS Reader

运行在 Cloudflare Workers 上的 NodeSeek RSS 纯阅读器，只适配 `https://rss.nodeseek.com/`。

[![Powered by Cloudflare](https://img.shields.io/badge/Powered%20by-Cloudflare-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

## 当前阶段 / 后续阶段（纯阅读器改造）

当前已在本地实现 **Phase A（运行时收敛）**，尚未实施 Phase B/C/D。Phase A 保留 RSS 抓取、帖子列表、板块筛选、分页、注册登录、已读状态、高亮/屏蔽规则与导入导出、管理员页面、基础清理和诊断；移除搜索、订阅规则、邮件/Telegram 通知、推送日志、通知调度状态、FTS5 搜索索引与 ABCD 实验。页面无搜索框；订阅、通知设置、账号邮箱/Telegram 绑定、订阅导入导出等接口返回 404，`/telegram/webhook` 返回 404；`q` 参数被忽略，按普通列表处理。

Phase A 不新增迁移、不执行破坏性数据删除：旧订阅、推送日志、FTS 搜索表、搜索/通知配置、废弃 `sync_state` 键以及用户邮箱/Telegram 列仍原样保留在 D1 中，但运行时不再读写；容量删除、容量相关的 `read_states` 删除、FTS 孤儿清理与裁剪租约全部关闭，历史帖子一条不删，仅保留容量探针与 `read_states(post_id)` 索引验证/恢复状态机。管理员删除用户暂时返回 HTTP 503 维护响应（`ADMIN_USER_DELETE_DISABLED`），待 Phase C 恢复。

后续阶段当前未实施：

- **Phase B**：Phase A 部署并观察至少 72 小时通过后，移除 Queue producer/consumer/DLQ、相关模块与旧 cron 路由，仅保留单 sync cron。
- **Phase C**：通过新的顺序编号迁移清理旧表、旧设置与废弃 `sync_state` 键，清空用户邮箱/Telegram 列，并恢复管理员删除用户。
- **Phase D**：基于真实数据测量后实现固定容量裁剪：100MB 触发、90MB 停止；UTC 23:30-00:00（北京时间 07:30-08:00）窗口；约 100 帖/批，保留 24 小时双护栏、最旧优先、先删 `read_states` 再删 `posts` 等保护。

完整阶段边界、迁移与验收条件见 [docs/2026-12-23-pure-reader.md](docs/2026-12-23-pure-reader.md)。

## 功能

- 每分钟抓取一次 NodeSeek RSS（单 sync cron `*/1 * * * *`），通过 GUID 去重与 `INSERT OR IGNORE` 入库，并做 HTML 清洗。
- 首次运行导入当前 RSS 全部帖子。
- 浏览器刷新当前页面即可看到最新帖子；支持板块筛选、`?page=N` 分页（兼容 `/page/:page`）、上一页/下一页、页码窗口和快速跳页。
- D1 活跃数据用于帖子、用户、会话、已读状态、高亮/屏蔽规则、同步状态与设置/诊断；旧表在 Phase A 保留但不访问。
- 开放注册，用户名密码登录与退出；会话 Cookie 保留 30 天。`/api/me` 仅返回基本用户信息（`id`、`username`）。
- 登录用户的已读状态存 D1，匿名用户的已读状态存浏览器 localStorage；保留 `POST /api/read-state` 协议。点击卡片经根相对 `/go?v=2#p=<post id>&u=<编码链接>` 中转外壳打开原帖，在已验证 `nodeseek.com` 域名后广播已读、发送回执并跳转。
- 每用户独立的高亮、屏蔽正则，支持 `####` 链式多段匹配；规则仅在浏览器端执行。高亮分组与屏蔽规则支持 JSON 导出/导入，导入先整体校验，再原子覆盖；普通列表先应用屏蔽规则，再应用高亮规则。
- 独立管理员页面 `/admin?token=ADMIN_SECRET`：配置已读保留天数、每页数量、付费版 D1 开关与容量探针阈值（仅探针/诊断，不触发删帖）；查看用户列表；删除用户暂时维护中。
- OLED 纯黑暗色模式，响应式适配手机、平板、PC、Mac；每页默认 80 条（管理员可配置 10-500），不显示精确总页数。
- 首页显示部署构建对应的 Git 短 commit 版本号；`npm run deploy` 构建时注入 `COMMIT_VERSION`，不是 package 版本号。
- 诊断：`GET /health`、`GET /api/rss-test`（需登录）、`GET /api/debug/status?token=ADMIN_SECRET`。`/api/debug/status` 顶层保留 `worker`、`database`、`sync`、`home`、`cronTiming`、`storage`、`rss`（及基础 `ok`、`timestamp`、`timings`）；`storage.deletionEnabled` 固定为 `false`，不含通知、订阅或搜索诊断字段。

## 规则书写：`####` 链式正则

高亮、屏蔽规则统一支持用字面 `####`（四个井号）把一条规则分隔为最多 4 段正则；各段在同一段文本里全部命中时规则才生效；高亮规则会把每个命中的分段都标记出来。

- 分隔符按字面识别，额外井号并入相邻段：`a#####b` 解析为段 `a` 和 `#b`，`a######b` 解析为段 `a` 和 `##b`。
- 最多 4 段；不含 `####` 的规则按单段正则处理。
- 整条规则先去掉首尾空白，再按完整长度（含分隔符与段内空格）限制在 200 字符以内。
- 分隔符两侧的空格保留在相邻段内部并参与匹配：`Alpha #### Beta` 的两段是 `Alpha ` 和 ` Beta`，而 `Alpha####Beta` 的两段是 `Alpha` 和 `Beta`。
- 完全空白（去掉空格后为空）的段会被拒绝，整条规则不会保存。
- 想匹配连续井号本身时，用量词写法 `#{4}` 表示四个井号字符，避免被当作链式分隔符。
- 链式正则语义只适用于高亮与屏蔽规则；保存、导入与匹配共用同一套校验规则。

## Cloudflare 免费资源

本项目使用：

- Cloudflare Workers 免费额度（每次 HTTP 请求与 Cron Trigger 10ms CPU、每次调用 50 次 D1 查询等平台限制仍然适用）。
- Cloudflare D1 免费额度（单库上限 500MB；当前 Phase A 不执行容量删帖，仅保留容量探针与近满库写入保护）。
- Cloudflare Queues 免费额度（每天 10,000 次操作，消息最长保留 24 小时；Phase A 保留 Queue/DLQ 绑定与兼容路径，默认 `INGEST_MODE=inline` 不依赖 Queue，Phase B 计划移除）。
- Cloudflare Cron Triggers（仅配置一个 sync cron `*/1 * * * *`）。
- GitHub 免费仓库。

当前阶段不需要额外邮件或聊天机器人服务。

## 网页部署

1. Fork 本仓库到自己的 GitHub 账号。
2. 进入 [Cloudflare Workers 创建页面](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create)。
3. 选择 `Continue with GitHub`。
4. 选择你刚刚 Fork 的仓库。
5. 构建命令填写 `npm run deploy`。
6. 其余配置保持默认并开始部署。
7. 构建脚本会自动创建或复用 D1 数据库 `nodeseek-rss-reader`，创建或复用 Queue `nodeseek-rss-reader-ingest` 与死信队列 `nodeseek-rss-reader-ingest-dlq`，生成绑定配置并应用数据库迁移。
8. 部署完成后打开 Workers 域名注册第一个用户。
9. 如需管理员页面，在 Cloudflare Worker 的 Secrets 中添加 `ADMIN_SECRET`，然后访问 `/admin?token=你的ADMIN_SECRET`；管理员配置详见下文。

## 自动构建命令

Cloudflare GitHub 集成里只需要填写这一个构建命令：

```bash
npm run deploy
```

这个命令会执行：

- 查询当前 Cloudflare 账号下是否已有 `nodeseek-rss-reader` D1 数据库；不存在时创建。
- 查询并幂等创建 Queue `nodeseek-rss-reader-ingest-dlq` 与 `nodeseek-rss-reader-ingest`（存在时复用）；创建后轮询 `queues info` 最多 10 次、每次间隔 5 秒，等待 Queue 对部署校验可见。
- 生成 `wrangler.generated.jsonc`：包含单个 Cron `*/1 * * * *`、Queue producer/consumer/DLQ、D1 绑定 `DB` 与运行时变量 `RSS_URL`、`COMMIT_VERSION`、`INGEST_MODE`、`INGEST_ITEMS_PER_MESSAGE`、`HTML_MODE`。
- 同步更新根目录 `wrangler.jsonc`，使 Cloudflare 部署时带有 `DB` 与 `INGEST_QUEUE` 绑定；仓库中提交的根配置保留单 cron 与 Queue 配置，不含手动 `database_id` 绑定。
- 自动执行全部待应用的数据库迁移（`migrations/` 目录）。
- 验证 `posts`、`users`、`sync_state`、`app_settings`、`admin_sessions` 表已存在。
- 执行 Worker 打包 dry-run 校验。
- 使用自动生成的配置部署 Worker。

迁移链为 `0001..0012` 与 `0014`（中间编号有意空缺）；Phase A 不新增迁移、不改写已部署迁移。`migrations/0012_search_indexes.sql` 创建的历史搜索索引表仍保留在 D1 中，但 Phase A 运行时不读取、不写入、不删除，待 Phase C 清理；`migrations/0014_read_states_post_id_index.sql` 是 ledger-only/no-op 迁移，不会在部署时预建 `read_states(post_id)` 索引，运行时由 `sync_state.db_prune_index_state` 的 `"0"`/`"1"`/`"2"` 状态机按需建立、独立验证与恢复（只做索引验证/恢复，不进入容量删除分支）。无需手动执行任何 SQL。

## Queue 摄取与阶段说明

Phase A 默认 `INGEST_MODE=inline`，部署配置仅有一个 sync cron `*/1 * * * *`。Queue 兼容在 Phase A 保留：producer、consumer、DLQ 绑定与 `INGEST_MODE=inline|queue` 仍存在，消费端只负责完整解析、HTML 清洗与 `INSERT OR IGNORE` 入库，不再写 FTS、不触发通知。旧消息即使带有旧字段，只要符合 `IngestMessageV1` 仍可正常消费入库。

- `INGEST_MODE=inline`（默认）：sync cron 在同一次调用内完成 RSS 抓取、GUID 去重、解析、清洗与入库，不依赖 Queue 消费者。
- `INGEST_MODE=queue`：sync cron 仅做轻量 GUID 预筛、feed 内去重与入队；由 `nodeseek-rss-reader-ingest` 消费者完成入库。Phase A 观察期内保持 inline，Phase B 计划移除 Queue 及该模式。
- `INGEST_ITEMS_PER_MESSAGE=5|3|1`：Queue 模式下每条摄取消息携带的帖子数（默认 5）；消息遵循 `IngestMessageV1` 的条数与大小上限（最多 10 个 item，目标 64KB、硬上限 120KB），单个超限 item 不截断，记录到 `sync_state.last_ingest_error` 后跳过。
- `HTML_MODE=regex`（默认）/ `HTML_MODE=rewriter`：正文清洗路径；`rewriter` 仍为实验路径。
- Queue 模式保留首同步 GUID 快照、10 分钟有界重试窗口、超时释放、`first_sync_incomplete` 审计与释放 GUID 过滤；完成或释放时不再写任何通知状态。
- 旧 cron 表达式 `* * * * *`、`0-59 * * * *` 以及未知表达式如果仍被平台触发，只写 `cron_route` 路由/跳过日志后直接返回，不访问 D1、不执行同步、不入队、不清理、不裁剪。
- inline 模式保留每个 UTC 分钟最多一次同步的门禁（D1 异常时 fail-open）与合并预检（merged preflight）。
- `wrangler.local-qa.jsonc` 使用占位本地 D1 与 Queue 绑定，不含 Cron Triggers 与 observability，`COMMIT_VERSION` 固定为 `local`。

## 环境变量

仓库提交的 `wrangler.jsonc` 内置变量：

```json
{
  "RSS_URL": "https://rss.nodeseek.com/",
  "INGEST_MODE": "inline",
  "INGEST_ITEMS_PER_MESSAGE": "5",
  "HTML_MODE": "regex"
}
```

- `COMMIT_VERSION`：由 `npm run deploy` 构建脚本按当前 Git commit 短 SHA（7 位）注入，不要手动填写。
- `INGEST_MODE`：`inline`（默认）或 `queue`；Phase A 观察期保持 `inline`。
- `INGEST_ITEMS_PER_MESSAGE`：`1`、`3` 或 `5`（默认 `5`），仅影响 Queue 模式的消息打包。
- `HTML_MODE`：`regex`（默认）或 `rewriter`，正文清洗路径。
- `READ_STATE_RETENTION_DAYS`：可选环境变量回退，用于已读状态保留天数；优先使用管理员设置（默认 7 天）。
- `WORKER_NAME`、`D1_DATABASE_NAME`：可选构建变量，分别覆盖默认的 Worker 名称与 D1 数据库名称；Queue 名称固定为 `nodeseek-rss-reader-ingest` 与 `nodeseek-rss-reader-ingest-dlq`。

## 管理员页面与 Secret

管理员页面不需要管理员账号，使用单个 Secret 认证。部署后添加 Secret：

```bash
npx wrangler secret put ADMIN_SECRET
```

也可以在 Cloudflare 控制台的 Worker「设置 / Settings」→「变量和机密 / Variables and Secrets」中添加 Secret 类型变量 `ADMIN_SECRET`。

`ADMIN_SECRET` 建议使用 32-64 位小写字母和数字。URL 的域名不区分大小写，但 `token` 参数值区分大小写；为减少复制输入错误，推荐只用小写字母和数字。可以包含特殊字符，但不推荐；如使用特殊字符，放进 `/admin?token=...` 时必须 URL 编码。避免使用空格和容易影响 URL/Shell 的字符：`?`、`#`、`&`、`%`、`=`、`+`、`/`、`\`、引号、反引号、`<`、`>`。

推荐示例：

```text
r7m4qp9vz2kx8nw6ta3yh5bc1ls0defg
```

Cloudflare 保存 Secret 后不会再显示明文，保存前请复制到密码管理器或安全位置。添加后访问并保存完整管理链接为书签（链接包含 Secret，不要分享）：

```text
https://你的域名/admin?token=你的ADMIN_SECRET
```

管理员页面与 `/api/admin/*` 都在服务端做常量时间 token 比较；管理 API 也支持 `x-admin-token` 请求头传递 token。缺少 `ADMIN_SECRET` 时管理页返回配置提示，错误 token 返回 403/401。更换 `ADMIN_SECRET` 后旧管理链接失效，请使用新 token 访问。

## 管理员后台

管理员页面可配置（设置接口只更新请求中提交的字段，省略字段保持原值）：

- 已读保留天数：默认 7 天，范围 1-3650；过期 `read_states` 由每日基础清理删除，未配置时可用 `READ_STATE_RETENTION_DAYS` 环境变量回退。
- 每页数量：默认 80，范围 10-500；缺失或非整数输入回退 80，越界整数钳制到 10 或 500。
- 付费版 D1 开关：默认关闭（免费最大容量 500MB，付费最大容量 10GB）。
- 数据库容量探针阈值（MB）：范围 100-9850；免费默认 480、付费默认 9850。当前阶段仅用于容量探针与诊断展示；付费版开关还参与最大容量与近满库写入保护计算（超过套餐最大容量减 2MB 时每轮最多写入 5 条新帖），不执行容量删帖或清理。页面提示「当前阶段仅保留容量探针与索引诊断，不执行容量删帖或清理」。索引状态 `sync_state.db_prune_index_state` 取值 `0`（未验证）、`1`（建索引/恢复）、`2`（已验证），仅用于索引验证/恢复与诊断。
- 用户列表：显示用户名、高亮分组数、屏蔽规则数与已读数。管理员页不提供删除操作并提示「删除用户功能暂时维护中」；`DELETE /api/admin/users/:id` 在管理员 token 认证通过后、任何 D1 访问前固定返回 HTTP 503 JSON 维护响应（`code: "ADMIN_USER_DELETE_DISABLED"`），Phase C 恢复。

管理员页面不再包含邮件、聊天机器人、通知、搜索或推送日志保留期设置。

## 阅读与已读状态

- 首页没有搜索框；`q` 参数被忽略，仍按普通列表返回，不产生搜索错误或搜索结果。
- 设置对话框仅保留「高亮」与「屏蔽」两个标签，支持分组/规则增删改、颜色、JSON 导出与覆盖导入。
- 普通列表在浏览器端先应用屏蔽规则，再应用高亮规则；规则版本与缓存仍按用户作用域隔离。
- 已读状态：登录用户写 D1 `read_states`，匿名用户写 localStorage；`POST /api/read-state` 保持现有 `{ postId }` 协议。点击卡片经 `/go?v=2#p=<post id>&u=<编码链接>` 打开原帖，外壳校验目标属于 `nodeseek.com` 或其子域后广播已读、发送回执并 `location.replace` 到原帖；服务端只返回静态外壳，不查询 D1、不重定向。
- 卡片只显示标题、正文、用户名/板块/时间行；用户名与时间按钮点击复制并弹出 toast；右下角悬浮按钮为单个方向切换按钮。

## 本地开发

```bash
npm install
npx wrangler login
npm run db:migrate:local
npm run dev
```

`npm run dev` 使用 `wrangler.local-qa.jsonc`（占位本地 D1 与 Queue 绑定、无 Cron Triggers 与 observability，`COMMIT_VERSION` 为 `local`）。本地迁移使用该配置应用到本地 D1。提交前可运行：

```bash
npm run typecheck
npm run qa:fixtures
```

## CLI 部署

```bash
npm install
npx wrangler login
npm run deploy
```

默认按 `INGEST_MODE=inline` 部署；Phase A 观察期请保持 `inline`，不要切换为 `queue`。Phase B 移除 Queue 后再按新配置部署。

## 自动 D1 失败时

正常情况下不需要手动创建数据库。如果 Cloudflare GitHub 构建环境没有足够权限执行 `wrangler d1 create` 或 `wrangler d1 migrations apply`，构建日志会提示失败原因。

备用 CLI 方式：

```bash
npm install
npx wrangler login
npm run cf:build
npm run deploy:generated
```

`npm run cf:build` 只做准备（创建/复用 D1 与 Queue、生成配置、应用迁移、验证表、dry-run），`npm run deploy:generated` 执行最终部署。仍然不需要手动复制 SQL 或手动编辑 `database_id`。

### 自动 Queue 创建失败时

构建脚本用 `npx wrangler queues info <name>` 检查 Queue 是否存在，不存在时执行 `npx wrangler queues create <name>`；DLQ 先创建，已存在则复用。创建成功后脚本会轮询 `queues info`（最多 10 次、每次间隔 5 秒），等待 Queue 传播到 deploy 校验可见，避免出现 `Queue ... does not exist`。如果 Workers Builds 的 token 没有 Queues 权限，构建日志会明确失败并提示对应命令，不会被静默忽略。此时可以先手动创建两个 Queue，再重新部署：

```bash
npx wrangler queues create nodeseek-rss-reader-ingest-dlq
npx wrangler queues create nodeseek-rss-reader-ingest
```

也可以在 Cloudflare 控制台的 Queues 页面创建同名队列。创建后重新部署即可复用，不需要删除 Worker 或手动改配置文件。

## 部署检查

部署完成后打开：

```text
https://你的域名/health
```

正常返回示例：

```json
{
  "ok": true,
  "dbBinding": true,
  "tables": {
    "posts": true,
    "users": true,
    "sync_state": true
  }
}
```

如果看到 `dbBinding: false`，说明当前 Worker 没有 D1 绑定 `DB`。请确认 Cloudflare 构建命令是 `npm run deploy`，并重新部署。

如果 Cloudflare 面板里有旧 Worker 或旧 Cron 仍在报 `D1 database ... has been deleted`，请删除旧 Worker，或在旧 Worker 的 Triggers 中禁用 Cron。

可在 Workers Logs 中查看 `cron_route` 日志：仅 `*/1 * * * *` 执行同步；如平台仍触发旧表达式或未知表达式，只记录跳过，不访问 D1。管理员页面需要额外添加 `ADMIN_SECRET` Secret，见上文「管理员页面与 Secret」。

## 更新

- 手动：打开你 Fork 的 GitHub 仓库，点击 `Sync fork`，然后在 Cloudflare 重新部署。
- GitHub 集成：Cloudflare Workers 会在仓库更新后按你的项目设置重新构建部署。

## 注意

- 当前为 Phase A 纯阅读器：无搜索、无订阅规则、无邮件/Telegram 通知、无推送日志、无 FTS 搜索索引，关联的页面与 API 已移除；被移除接口与 `/telegram/webhook` 返回 404，`q` 参数被忽略。旧表、旧列、旧设置行与废弃 `sync_state` 键仍保留在 D1 中但运行时不读写，待 Phase C 迁移清理；Phase A 不新增或改写迁移。
- 当前不执行容量删帖、容量相关的 `read_states` 删除、FTS 孤儿清理或裁剪租约；容量阈值与付费版开关只用于探针、诊断和近满库写入保护。历史帖子不删除，也不做按年龄或固定 30 天的清理；后续 Phase D 才实现固定 100MB/90MB 容量策略。
- 管理员删除用户暂时不可用，接口返回 503 维护响应（`ADMIN_USER_DELETE_DISABLED`），待 Phase C 恢复。
- Queue 与 `INGEST_MODE=inline|queue` 仅在 Phase A 保留兼容；默认 `inline`，观察期内保持 `inline`，后续 Phase B 移除 Queue、DLQ、旧 cron 路由与相关模块。旧 `* * * * *`、`0-59 * * * *` 与未知 cron 触发只记录并安全跳过，不访问 D1、不执行同步或入队。
- Queue 模式的首同步使用 GUID 快照与 10 分钟有界重试窗口；释放时保留 `first_sync_incomplete` 缺失 GUID 审计，已释放 GUID 在后续 producer 入队时继续被过滤，已入队的旧消息仍可正常消费入库。
- RSS 抓取诊断只记录失败尝试（成功不写库）；过期失败记录由每日基础清理按滚动 24 小时删除。基础清理还按保留期删除过期 `read_states`、`admin_sessions` 与 `sessions`；过期 `read_states` 的保留天数由管理员设置控制。Phase A 不访问旧通知或推送表。
- 主部署流程不需要手动创建 D1，也不需要手动替换 `database_id`；`COMMIT_VERSION` 不是 package 版本号。
- 右下角悬浮按钮为单个方向切换按钮：向下滚动时快速到底部，向上滚动时快速到顶部；电脑端按钮贴帖子右缘，手机端按钮贴窗口右缘。
- `/go?v=2` 与 `POST /api/read-state` 协议在 Phase A 保持不变；已读状态、高亮/屏蔽规则及其缓存继续按用户作用域隔离，HTML 仍经过清洗。
