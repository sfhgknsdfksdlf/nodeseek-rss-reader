# 纯阅读器改造设计（2026-12-23 owner 批准）

**状态**：已批准。分阶段 A/B/C/D 实施，A 阶段为当前实施范围，后三个阶段按准入门槛依次推进。

## 背景与目标

当前项目同时承担 RSS 阅读、订阅匹配、Brevo/Telegram 通知、FTS5 搜索、通知游标与租约、容量裁剪状态机以及 ABCD 实验分流，运行时路径和运维面都超出了“阅读器”本身。owner 已明确把产品收敛为纯阅读器：

- 保留：帖子阅读列表、分页、板块筛选、认证与会话、已读状态、高亮规则、屏蔽规则、规则导入导出、管理员页面、基础诊断与观测。
- 移除：订阅规则、Brevo/Telegram 通知、搜索与 FTS5 索引、推送日志清理、通知游标与租约、ABCD 实验及只为该实验存在的临时切点埋点。
- 保留阅读器所需的稳定性约束：GUID 去重、`INSERT OR IGNORE`、HTML 清洗、`read_states(post_id)` 索引验证与恢复、用户规则隔离、单 Worker + D1 架构。

本次改造按 A/B/C/D 四阶段推进。A 阶段只做代码与运行时行为收敛，不执行破坏性迁移，旧表和历史数据原样留在 D1 中但不再被读写；真正删除旧数据和清空用户联系方式放在 C 阶段。

## 已确认决策

1. **纯阅读器边界**：除阅读器保留能力外，订阅、通知、搜索/FTS、推送日志清理、通知游标/租约和 ABCD 实验全部退出运行时。
2. **旧数据在 C 阶段永久删除**：旧 subscriptions、push_logs、搜索索引与状态数据，以及用户邮箱/Telegram 绑定，在 C 阶段通过新的破坏性迁移删除或清空；A 阶段不删除任何旧表、旧列或旧数据。
3. **不设固定 30 天帖子保留期**：帖子不做按年龄的固定保留或 30 天删除，只允许 D 阶段的容量裁剪。
4. **最终容量策略**：D 阶段固定为 100MB 触发、90MB 停止，窗口为 UTC 23:30 至 00:00（北京时间 07:30 至 08:00）；移除管理员容量阈值和付费版开关；首版每批约 100 帖，每日上限先按约 3000 条验证并结合实测调整。
5. **Queue 去留**：由 Oracle 评估后确认，A 阶段保留 Queue，B 阶段在 A 部署并通过观察门槛后移除。
6. **A/B/C/D 依次放行**：A 先部署观察；B 只在 A 通过后实施；C 在 B 后执行破坏性清理；D 在 C 后用真实数据测量并实现固定容量策略。
7. **A 阶段保留现有已读链接协议**：`/go?v=2` 与现有 read-state 协议保持不动，不在 A 阶段迁移到 `/g`。后续是否迁移不在本次批准范围。

## 阶段总览

| 阶段 | 准入条件 | 核心内容 | 退出条件 |
| --- | --- | --- | --- |
| A 收敛运行时 | 本次批准 | 移除搜索、订阅、通知、ABCD 实验和容量删除；保留 Queue、单 sync cron、基础清理、容量探针和索引验证；旧表只留存不读写 | 部署后观察 72h：`INGEST_MODE=inline`、`exceededCpu=0`、CPU 达标、每分钟最多一次有效同步、GUID 对账一致、队列排空且 DLQ 为空、无旧表访问、接口与 UI 回归通过 |
| B 移除 Queue | A 通过 owner 观察门槛 | 删除 Queue producer/consumer/DLQ 绑定与相关模块、分支、首同步 Queue 辅助、Queue 与旧 cron 路由、配置和构建期 Queue 创建 | 单 sync cron 稳定运行，无 Queue 依赖与残留配置，核心回归通过 |
| C 破坏性数据迁移 | B 部署稳定并获 owner 确认 | 新迁移删除搜索/FTS、订阅、推送日志、通知状态；清空通知/搜索/裁剪设置与用户联系方式；清理废弃 `sync_state` 键；恢复管理员删除用户；删除旧模块、配置和文档 | 迁移成功，保留表与列可用，旧功能路由 404，管理员删除用户恢复，旧数据不可恢复且无残留读取 |
| D 固定容量裁剪 | C 完成并取得实测数据 | 固定 100MB 触发、90MB 停止；UTC 23:30 至 00:00 窗口；测量实际删帖后 DB 大小与每日新增量；验证约 100 帖/批与每日上限；保留 24h 双护栏和删除安全保护 | 实测确认容量与日上限，监控无异常，旧功能无残留，容量裁剪只在固定策略下工作 |

## 阶段 A：运行时收敛

### A.1 范围与不变量

A 阶段严格执行以下限制：

- **无破坏性迁移**：不新增删除表、列、设置或用户数据的迁移；所有已有迁移与旧表保留，旧表不写入、不查询、不删除。
- 旧表至少包括：subscriptions、push_logs、两个 FTS 搜索表与搜索索引状态表。用户邮箱与 Telegram 绑定列也原样保留，不读取、不清空。
- 搜索相关读写、回填、页面与 API 语义全部移除；`GET /api/posts` 和 SSR 列表忽略 `q`，按普通列表处理，不返回搜索错误或搜索结果。
- 订阅、通知、邮件、Telegram 相关 API、页面、后台设置与诊断字段移除；被移除的路由统一返回 404，`POST /telegram/webhook` 返回 404。
- ABCD 实验逻辑、切点选择、实验专用阶段埋点与实验 harness 移除；只为实验存在的 `MEASURE_CRON` 临时埋点一并移除。
- Queue 生产者、消费者、DLQ 绑定和 `INGEST_MODE=inline|queue` 保留；`IngestMessageV1` 契约不变；旧消息即使在没有 FTS 和通知能力的新代码下也必须能正常消费入库。
- cron 收敛为一个 sync 表达式；旧 notify/maintenance 表达式和未知表达式只记录日志并直接返回，绝不触发同步、入队、清理或裁剪。
- inline 每分钟门禁保留；merged preflight 保留。
- 容量裁剪的所有删除能力关闭：不删帖子、不做容量导致的 `read_states` 删除、不清理 FTS 孤儿、不获取或释放 `db_prune_lease`、不做删除配额预留或删除计数更新；历史帖子一条不删。
- 基础清理保留：过期 `read_states`、rss_fetch_attempts、admin_sessions、sessions 照常清理；`push_logs` 清理移除。基础清理与容量裁剪是两回事，按保留期删除过期 `read_states` 不属于容量删除。
- 保留 `read_states(post_id)` 索引状态机的验证与恢复能力，但不进入删除分支。
- 保留 GUID 去重、`INSERT OR IGNORE`、HTML 清洗、用户隔离、规则校验与导入事务性。
- `/go?v=2` 与 read-state 协议保持现状；`/api/read-state` 的请求、响应和写入行为不变。

### A.2 API 契约

#### 保留的路由

| 方法 | 路径 | A 阶段行为 |
| --- | --- | --- |
| GET | `/`、`/page/:page` | 普通列表 SSR，保留分页与板块筛选；移除搜索 UI 与搜索语义 |
| GET | `/health` | 保留绑定与基础表检查 |
| GET | `/icon.svg`、`/manifest.webmanifest` | 保留 |
| GET | `/go` | 保持当前 `/go?v=2` 与现有协议，不迁移 `/g` |
| GET | `/admin?token=ADMIN_SECRET` | 管理员页面保留，设置与用户列表按 A 阶段范围精简 |
| GET / PUT | `/api/admin/settings` | 管理员认证保留；设置只保留阅读器字段与容量探针诊断字段 |
| POST | `/api/auth/register`、`/api/auth/login`、`/api/auth/logout` | 保留；注册不再创建 Telegram 绑定码 |
| GET | `/api/me` | 仅返回基本会话用户信息，不返回邮箱/Telegram/通知设置 |
| GET | `/api/posts` | 仅普通列表数据；保留分页与板块筛选，忽略 `q` |
| POST | `/api/read-state` | 保持现有协议与行为不变 |
| GET / POST | `/api/highlight-groups` | 保留高亮组查询与创建 |
| PUT / DELETE | `/api/highlight-groups/:id` | 保留 |
| POST | `/api/highlight-groups/:id/clear` | 保留 |
| GET / POST | `/api/block-rules` | 保留屏蔽规则查询与创建 |
| POST | `/api/block-rules/clear` | 保留 |
| DELETE | `/api/block-rules/:id` | 保留 |
| GET | `/api/export/highlights`、`/api/export/blocks` | 保留 |
| POST | `/api/import/highlights`、`/api/import/blocks` | 保留，校验与原子替换语义不变 |
| GET | `/api/rss-test` | 保留现有诊断抓取路径 |
| GET | `/api/debug/status` | 保留精简字段，详见 A.7 |
| GET | `/api/admin/users` | 保留用户列表查询 |
| DELETE | `/api/admin/users/:id` | 管理员认证后，在任何 D1 访问前固定返回 HTTP 503 JSON 维护响应，不执行删除 |

#### 移除并返回 404 的路由

以下路由在 A 阶段移除，任何方法均返回 404：

- `POST /telegram/webhook`
- `/api/subscriptions` 全部方法，包括创建、查询、清空和单条删除
- `/api/notification-settings`
- `/api/account`
- `/api/me/email`
- `/api/me/telegram`
- `/api/export/subscriptions`
- `/api/import/subscriptions`

搜索没有独立 API；`GET /api/posts` 与页面请求中的 `q` 被忽略，不提供搜索语义。已移除路由返回 404，不做兼容转发，也不访问旧表。

#### 管理员设置与删除用户

- A 阶段管理员设置只保留 `readStateRetentionDays`、`pageSize`、`dbPruneLimitMb`、`d1PaidEnabled`。
- `dbPruneLimitMb` 与 `d1PaidEnabled` 只用于容量探针和诊断展示，不触发任何删除；现有 preserve-on-omit 写入语义只作用于保留字段。
- 通知、搜索、Brevo、Telegram、推送日志保留期等设置从 API、UI、读取和写入路径移除，旧设置行留在 D1 中不访问。
- 管理员用户列表保留；删除用户操作在 A 阶段不可用。`DELETE /api/admin/users/:id` 先按管理员 token 认证（不访问 D1），随后直接返回 503 JSON 维护响应。该接口在 A 阶段不得查询用户、不得删除任何行；C 阶段恢复原删除行为。

### A.3 模块与文件变化

#### 删除模块

A 阶段删除以下模块及其唯一引用：

- `src/search.ts`
- `src/notifications.ts`
- `src/subscriptions.ts`
- `src/cron-notify.ts`
- `src/cron-maintenance.ts`
- `src/abcd-experiment.ts`
- `src/abcd-stages.ts`
- `src/d1-metrics.ts`（仅在确认只服务于实验时删除；若仍有非实验消费者，只剥离实验路径，不保留实验计量逻辑）

#### 适配模块

| 模块 | A 阶段变化 |
| --- | --- |
| `src/index.ts` | 路由移除与 404；管理员删除用户 503；单 sync cron 与旧 cron 安全跳过；移除订阅/通知/搜索/实验调用；调整清理、探针、索引恢复调用；保留 Queue 入口与 inline 门禁 |
| `src/rss.ts` | 同步只做抓取、GUID 去重、插入与必要状态更新；移除新帖 FTS 索引与搜索错误记录 |
| `src/ingest-consumer.ts` | 保留 IngestMessageV1 解析、HTML 清洗、`INSERT OR IGNORE`；移除 FTS 索引、回读建索引、搜索错误写入与通知相关逻辑；旧消息无 FTS 仍可消费 |
| `src/ingest-producer.ts` | 保留 GUID 预筛、feed 去重、首同步快照、10 分钟释放审计与 `sendBatch`；移除通知游标写入和搜索相关行为 |
| `src/prune.ts` | 禁用容量删除、租约、删除计数、候选游标、满库降级与 FTS 孤儿清理；保留容量探针结果消费、`read_states(post_id)` 索引建立/验证/恢复路径所需的非破坏逻辑 |
| `src/cron-preflight.ts` | 保留合并预检的 state、容量设置、大小、首同步与清理时间读取；移除通知与搜索字段和预算 |
| `src/cron-prefix.ts` | 移除通知、搜索回填、裁剪删除相关预算与阶段；保留单 sync cron 和基础清理所需预算 |
| `src/cleanup.ts` | 保留过期 `read_states`、rss_fetch_attempts、admin_sessions、sessions 清理与每日节流；移除 `push_logs` 清理与任何帖子/FTS 删除 |
| `src/auth.ts` | 保留注册、登录、登出、会话与基本用户查询；移除邮箱绑定、Telegram 绑定码生成/绑定、通知设置与账户聚合 |
| `src/settings.ts` | 只保留阅读器设置与容量探针诊断字段读取；移除通知、搜索、加密 Brevo/Telegram 设置与旧裁剪写入配置消费者 |
| `src/render.ts` | 移除搜索框、搜索状态、本地搜索翻页、搜索词标记、订阅/通知/邮箱/Telegram 设置 UI；保留列表、分页、板块、已读、高亮、屏蔽、导入导出和管理员页面精简版 |
| `src/posts.ts` | 仅保留普通列表、板块筛选、分页与越界页处理；删除 FTS 搜索解析与查询路径，忽略 `q` |
| `src/types.ts` | 移除订阅、通知、搜索、ABCD 实验类型；保留阅读器、Queue V1、规则与基础诊断类型 |
| `src/rule-import.ts` | 保留高亮/屏蔽导入校验、共享链式规则校验门和结构化错误；移除订阅导入分支 |
| `src/observability.ts` | 移除 ABCD 切点/阶段与实验专用字段；保留 worker、database、sync、home、Queue、基础 cron 与失败日志；移除通知/搜索诊断字段 |
| `src/cron-role.ts` | A 阶段只识别 `*/1 * * * *` 为 sync；旧 notify/maintenance 与未知表达式归类为忽略并记录，不执行同步 |
| `src/first-sync.ts` | 保留首同步快照、10 分钟窗口、超时释放审计与释放 GUID 过滤；移除通知游标初始化与推进写入 |
| `src/inline-gate.ts` | 保留每 UTC 分钟一次的同步门禁与 D1 失败 fail-open 行为 |
| `src/ingest-message.ts` | 完整保留 `IngestMessageV1` 契约、大小限制、校验与打包逻辑 |
| `src/html.ts` | 保留现有 HTML 清洗路径与 `HTML_MODE` 行为 |
| `src/filters.ts` | 保留高亮/屏蔽所需的链式规则解析、编译、匹配、HTML 清洗与 `safeRegex` 防护 |
| `src/rules.ts` | 只保留高亮与屏蔽规则加载、用户隔离、`rulesVersion` 计算与缓存；移除订阅规则 |
| `src/styles.ts` | 清理搜索、订阅、通知相关样式；保留列表、规则、管理页视觉与移动端布局 |
| `src/db.ts`、`src/board.ts`、`src/time.ts` | 保留并随类型清理适配 |

### A.4 cron 行为

- 部署配置只保留一个 cron：`*/1 * * * *`，作为 sync 触发器。
- 旧触发器 `* * * * *`（原 notify）与 `0-59 * * * *`（原 maintenance），以及任何未知触发器，进入 `scheduled` 后只记录路由/跳过日志并立即返回，不读取 D1、不获取门禁、不抓 RSS、不入队、不清理、不裁剪、不写状态。
- 有效 sync 触发器仍先经过 inline 每分钟门禁，保证同一 UTC 分钟最多一次同步。
- 有效 sync 触发器保留 merged preflight，用于读取容量设置、大小、首同步状态、清理 gate 与索引状态；预检失败仍按既有保守回退读取处理。
- 移除通知、搜索回填、FTS 孤儿清理与容量裁剪的调度调用。
- 保留 `cron_route` 类日志用于确认实际触发与跳过原因；A 阶段不再依赖 notify/maintenance 路由完成任何工作。
- 观察 `INGEST_MODE=inline` 下的有效同步次数、CPU 与 GUID 对账后，才允许 B 阶段删除旧路由与 Queue。

### A.5 Queue 兼容与首同步

A 阶段继续保留 Queue 摄取边界，直到 B 阶段才移除：

- 保留 producer、consumer、DLQ 绑定，保留 `INGEST_MODE=inline|queue` 与 `INGEST_ITEMS_PER_MESSAGE` 配置，保留 `IngestMessageV1` 版本、消息条数与大小上限。
- 保留构建期 Queue/DLQ 创建或复用逻辑，B 阶段再删除。
- inline 模式仍可直接完成同步、入库；queue 模式仍由 producer 投递 V1 消息、consumer 解析、清洗、`INSERT OR IGNORE` 入库。
- consumer 不再写 FTS、不读 FTS 恢复、不写搜索错误、不触发通知；旧消息携带的字段在 V1 范围内兼容解析，即使没有 FTS 也能完成入库。
- 保留首同步 GUID 快照、10 分钟窗口、超时释放、`first_sync_incomplete` 审计与释放 GUID 过滤；完成或超时释放时不再写任何通知游标键。
- 保留超限单个 item 不截断、记录 `last_ingest_error` 并跳过的策略，及其诊断上限。
- 保留 `posts.guid` 唯一约束、`INSERT OR IGNORE` 与 GUID 去重作为最终幂等防线。

### A.6 容量裁剪关闭与基础维护

A 阶段只保留容量观测和索引恢复，不保留任何删帖路径：

- 每轮仍通过 `SELECT 1` 的 `meta.size_after` 获取库大小，供容量探针、诊断和现有近满库新帖写入保护使用；不使用 `PRAGMA page_count`、`dbstat`、Cloudflare REST API 或 `VACUUM`。
- 关闭 `pruneOldPostsBySize` 的所有删除动作，不进入候选查询、不写候选游标、不写删除计数、不做每日配额预留、不获取/刷新/释放 `db_prune_lease`、不做满库回退、不做 1 行降级。
- 关闭 FTS 孤儿清理和搜索回填；不读取、不写入、不删除任何 FTS 表或搜索状态表。
- 不删除任何帖子，不因为容量原因删除 `read_states`；历史帖子完整保留。
- 保留 `read_states(post_id)` 索引状态机的建索引、验证和恢复能力，用于后续 D 阶段及现有查询保护：状态 `"0"`、`"1"`、`"2"` 的既有验证与恢复逻辑保留，但不接删除分支，也不获取裁剪租约。
- 基础清理继续按每日节流执行：过期 `read_states`、rss_fetch_attempts、admin_sessions、sessions；`push_logs` 不再清理也不再读写。
- 管理员设置中的容量阈值与付费开关只用于探针和诊断展示，不改变容量删除行为。

### A.7 诊断与观测

`GET /api/debug/status?token=ADMIN_SECRET` 在 A 阶段精简为以下顶层内容：

- `worker`：运行与版本基础信息。
- `database`：D1 绑定与基础库状态。
- `sync`：同步状态、错误与同步相关摘要。
- `home`：首页计时与渲染摘要。
- `cronTiming`：sync 与基础清理相关计时，不含通知阶段。
- `storage`：容量探针与索引验证信息，固定包含 `deletionEnabled: false`；不再表示可删除状态。
- `rss`：保留 RSS 抓取失败诊断与既有字段口径。

移除 `notifications`、`searchIndex`、订阅统计、通知游标/租约、推送日志与 ABCD 实验字段。`/api/rss-test` 保留。`run` 日志与 `last_cron_timing` 移除通知/搜索/实验专用字段，保留失败必记、基础采样与 Queue 相关观测。所有诊断不得新增全表扫描或高成本计数。

### A.8 UI 变化

- 首页移除搜索框、搜索状态提示、搜索词高亮、本地搜索翻页与搜索相关空状态；保留普通列表、板块筛选、分页、已读标题标色、高亮与屏蔽的浏览器端处理。
- 设置页移除订阅规则标签、订阅导入导出、通知设置、邮箱绑定、Telegram 绑定码与 Chat ID 设置；保留高亮规则、屏蔽规则、导入导出与账户基本状态。
- 规则提示文案只描述高亮与屏蔽，不再提订阅。
- 管理员页移除 Brevo、Telegram、通知、搜索设置；保留已读保留天数、每页数量、容量探针字段与用户列表。删除用户按钮在 A 阶段禁用并提示维护中，接口返回 503。
- 被移除路由不再出现在页面链接、表单或客户端请求中；旧页面残留的 `?q=` 只按普通列表打开。
- `/go?v=2` 与已读状态 UI 行为保持不变。

### A.9 测试与验收

A 阶段不保留 ABCD 异步验证入口：

- 退役 `scripts/qa/abcd-async.mjs`、`scripts/qa/abcd-worker.ts`、`tsconfig.abcd.json`、`package.json` 中的 `qa:abcd:async` 脚本。
- 移除 ABCD 与已删除功能的 fixtures：搜索/FTS、订阅、通知游标、cron-notify、cron-maintenance、Queue 通知等专用 fixture。
- 适配保留 fixtures，去掉搜索、通知、裁剪删除与实验分支断言。
- 新增纯函数或轻量 fixture 覆盖：
  - 旧 notify/maintenance 表达式与未知 cron 安全跳过，不触发同步；
  - 容量窗口内即使达到阈值，删除、租约、计数与孤儿清理全部禁用；
  - Queue 消息在没有 FTS 和通知的情况下仍能解析、清洗并 `INSERT OR IGNORE`；
  - 管理员删除用户辅助逻辑返回维护 503，且不进入 D1 访问；
  - 首同步释放保留快照/审计/释放 GUID 过滤，但不再写通知游标；
  - 搜索 `q` 被忽略，普通列表与板块筛选不受影响。
- 保留核心 fixtures：RSS 解析与失败诊断、高亮/屏蔽链式规则、规则导入原子性、清理任务（不含 push_logs）、inline 门禁、Queue V1 打包/大小限制、首同步与 HTML 清洗。
- 检查命令：`npm run typecheck`、`npm run qa:fixtures`、`lsp_diagnostics`、`git diff --check`；再按真实路由与本地 Worker 验证移除路由 404、管理员删除 503、无搜索 UI、诊断字段形状和 Queue 旧消息消费。

### A.10 明确不做

- 不新增或改写 D1 迁移；不删除旧表、旧列、旧设置行或旧数据。
- 不发送任何订阅通知，不清理 push_logs，不访问 subscriptions 与 FTS 表。
- 不进行容量删帖或 FTS 孤儿清理，不获取裁剪租约。
- 不移除 Queue 与 `INGEST_MODE`；不更改 `IngestMessageV1`。
- 不恢复管理员删除用户；不迁移 `/go?v=2` 到 `/g`。

## 阶段 B：移除 Queue

### B.1 准入条件

A 阶段部署并观察至少 72 小时，且 owner 确认以下条件全部满足：

- `INGEST_MODE=inline` 持续运行；
- `exceededCpu=0`，同步 CPU 达到约定目标；
- 每个 UTC 分钟最多一次有效同步，cron 路由日志符合预期；
- GUID 对账一致，无漏帖或重复入库；
- 现有 Queue 已排空，DLQ 为空；
- 无旧表访问，主要 API、UI、管理员与清理回归通过。

### B.2 范围

- 删除 Queue producer/consumer/DLQ bindings 与 `queue` handler；删除 `src/ingest-producer.ts`、`src/ingest-consumer.ts`、`src/ingest-message.ts` 及只为 Queue 存在的辅助代码。
- 删除首同步中只为 Queue 投递服务的辅助与状态键读写；若仍有 inline 首同步需要，仅保留 inline 必要部分，不再维护 Queue 首同步快照。
- 删除 `INGEST_MODE`、`INGEST_ITEMS_PER_MESSAGE` 与 Queue 相关构建配置、脚本、变量和文档入口。
- 构建脚本不再创建或复用 ingest Queue/DLQ，部署配置不再包含 Queue 绑定。
- 删除 Queue 分支、旧 notify/maintenance cron 路由与相关模块引用；只保留 `*/1 * * * *` 单 sync cron。
- 移除只为 Queue 实验/切点存在的观测字段与测试 harness。

### B.3 不变量与验收

- 不执行任何破坏性 D1 迁移；表与数据仍留到 C 阶段。
- inline 同步、GUID 去重、`INSERT OR IGNORE`、HTML 清洗、规则与已读行为不变。
- 容量删除仍处于禁用状态，`/api/debug/status` 的 `storage.deletionEnabled` 仍为 `false`。
- 部署后验证没有 Queue 依赖、无残留绑定报错、无消息积压，单 cron 同步稳定，核心 fixtures 与路由回归通过。

## 阶段 C：破坏性 D1 迁移与旧资产清理

### C.1 准入条件

B 阶段稳定部署，Queue 与旧 cron 路由已完全移除，owner 明确确认接受旧数据永久删除。执行前建议保留 D1 导出或 Time Travel 记录作为应急凭据；正式设计不保留应用级旧数据恢复路径。

### C.2 迁移范围

新增一个顺序编号的迁移文件，绝不改写已部署迁移。迁移负责：

1. 删除搜索/FTS：`posts_search_trigram`、`posts_search_bigrams`、`search_index_state`，包括 FTS 相关对象。
2. 删除订阅与通知数据：`subscriptions`、`push_logs`。
3. 清空用户联系方式：将 users 的 email、telegram_chat_id、telegram_bind_code、telegram_bind_code_expires_at 置为 NULL。A 阶段这些列未动；C 阶段才清空值。
4. 删除不再使用的设置：通知、搜索、推送日志保留期、Brevo、Telegram、加密通知配置与容量裁剪配置（包括 `db_prune_limit_mb`、`d1_paid_enabled` 等）。
5. 删除废弃的 `sync_state` 键：通知租约/游标、搜索错误与回填、Queue 首同步、旧裁剪删除计数/候选游标/租约/FTS 孤儿标记等已无消费者的键。保留或重建 D 阶段仍需要的 `read_states(post_id)` 索引验证状态。
6. 恢复管理员删除用户能力：`DELETE /api/admin/users/:id` 与管理员 UI 删除操作恢复，按既有语义删除用户及其用户级数据（会话、已读、规则等）。

### C.3 代码与文档清理

- 删除已无调用的搜索、订阅、通知、推送日志、旧裁剪删除、实验相关类型、路由、设置与测试。
- 清理构建配置、环境变量与文档中关于搜索、订阅、通知、Brevo、Telegram、FTS、旧裁剪与 ABCD 实验的入口说明。
- 更新 README 与本地 QA 说明为纯阅读器能力。
- 保留已应用历史迁移文件，不删除历史迁移记录。

### C.4 验收

- 新迁移在本地与测试库可重复验证（空库与已有数据两种场景），迁移后保留表、索引、用户、帖子、已读与规则正常。
- 旧表与旧设置不可再被访问；移除路由均 404；旧绑定列已清空；管理员删除用户恢复。
- 不存在搜索、订阅、通知、FTS、ABCD 模块引用与残留定时任务。
- 迁移前数据备份策略已获 owner 确认，迁移失败时可回滚部署但不自动重写历史迁移。

## 阶段 D：固定容量裁剪

### D.1 目标与前置测量

C 阶段完成后，先用真实或等价数据集测量：

- 删除一批帖子后 D1 实际大小释放量，用于验证 100MB 触发与 90MB 停止之间的直接大小变化；
- 每日新增帖子数量、约 100 帖/批的实际效果；
- 每日删除上限的合理值，首版先按约 3000 条每日上限验证，再按实测调整。

测量完成前不设定新的固定日上限，不因预估削减安全保护。

### D.2 固定策略

- 固定触发 100MB、停止 90MB；移除管理员容量阈值、付费版开关与相关设置入口。
- 只在 UTC 23:30 至 00:00（北京时间 07:30 至 08:00）窗口执行删除。
- 不设固定 30 天保留期，不做按年龄删帖；只按容量和窗口删除最旧帖子。
- 每批约 100 帖，保留 batch、并发、D1 日写配额与查询预算保护。
- 保留 24 小时双护栏：仅删除 `published_at` 与 `fetched_at` 都早于 24 小时的帖子，避免刚导入的历史帖被首轮删除。
- 删除顺序固定：先删对应 `read_states`，再删 `posts`，按最旧优先（`published_at ASC, id ASC`）。
- 保留 `read_states(post_id)` 索引验证与恢复能力；索引异常时不得贸然删帖。
- 单轮、单日与配额保护必须确保绝不删光全部帖子；达到 90MB 停止，达到窗口上限或每日上限停止，平台拒绝写入时记录日志并结束本轮，不循环重试。
- 使用 `SELECT 1` 的 `meta.size_after` 获取库大小；不使用 `PRAGMA page_count`、`dbstat`、REST API 或 `VACUUM`。
- 若后续实测发现固定 100MB/90MB 导致删除过于频繁或保留不足，由 owner 另行批准调整，不在实现中暗改。

### D.3 验收

- 稳定在 90MB 至 100MB 区间内按最旧优先裁剪，窗口外不删帖，未达触发阈值不删帖。
- 24h 双护栏、先删 read_states 再删 posts、每日上限、批次大小、并发和配额保护均有 fixture 覆盖。
- 不出现全表 `COUNT(*)`、全量扫描、无界循环或删除全部帖子的路径。
- 日志与 `/api/debug/status` 能反映固定策略、窗口、大小与删除结果，但不恢复已移除的旧通知/搜索字段。

## 数据模型与迁移

### A 阶段

- 不新增迁移，不改表结构。
- 旧表与旧列原样保留：subscriptions、push_logs、两个 FTS 搜索表、搜索索引状态表，以及 users 的 email 与 Telegram 绑定列。
- 旧表不读、不写、不删；旧通知/搜索设置行不读不写；只保留保留功能的表与状态键。
- 保留 `read_states(post_id)` 索引验证与恢复所需的 `db_prune_index_state` 等状态；容量删除相关计数、租约、候选游标与 FTS 孤儿状态不进入 A 的运行路径。

### C 阶段

- 新顺序迁移删除旧表、旧设置与废弃状态键，清空用户联系方式列，恢复管理员删除用户。
- 迁移不可逆；旧数据彻底删除，不提供应用内恢复。
- 不修改任何已部署历史迁移文件。

### D 阶段

- 继续无搜索、无订阅、无推送日志的数据模型。
- 只保留帖子、用户、会话、已读、高亮、屏蔽、规则、sync_state、app_settings 与基础诊断所需表。
- 容量策略固定，不再由管理员设置阈值或套餐。

## QA 计划

### 自动检查

实施每个阶段时执行：

- `npm run typecheck`
- `npm run qa:fixtures`
- `lsp_diagnostics`
- `git diff --check`

A 阶段退役 `qa:abcd:async` 及 ABCD tsconfig、worker、fixtures；B 阶段继续移除 Queue 相关 harness；C 阶段删除旧功能 fixtures 与文档入口；D 阶段增加固定容量窗口与安全保护 fixture。

### A 阶段纯函数 fixture 覆盖

- 旧 cron 表达式与未知表达式返回跳过，不进入 sync；
- `storage.deletionEnabled=false`，窗口内也不删帖、不拿租约、不写删除计数；
- Queue V1 消息无 FTS 场景消费成功，超限 item 跳过且不截断；
- 管理员删除用户返回维护 503 且不触发 D1；
- 首同步释放保留审计过滤但不写通知游标；
- `q` 被忽略，普通列表与板块筛选不受影响；
- 清理仍删除过期 read_states 等基础数据，但从不调用 push_logs。

### 真实面验证

- 启动本地 Worker 后检查：移除路由返回 404；`/api/posts?q=...` 返回普通列表；`/api/me` 只含基本会话信息；高亮、屏蔽、导入导出、已读、分页、板块正常。
- 管理员页面检查：设置页无通知/搜索字段；用户删除返回 503 且无数据库写入；诊断只剩指定顶层字段。
- Queue 场景检查：旧 V1 消息可由 consumer 处理入库，无 FTS 写入或报错。
- 代码与运行日志检查：旧表名不出现在运行时 SQL；cron 旧表达式不触发 sync；`/go?v=2` 与 read-state 协议未变化。
- 数据对账：同步前后 GUID 去重一致，无漏帖与重复；清理不影响帖子总数。

### 后续阶段验证

- B：无 Queue 配置依赖，旧 cron 无触发，单 sync cron 稳定，DLQ/队列已清理。
- C：迁移在空库与已有数据上验证；旧表不存在，联系方式为空，管理员删除用户恢复，旧表无运行时访问。
- D：按窗口与阈值测试，验证 24h 双护栏、最旧优先、先删 read_states 再删 posts、每日上限、绝不删光与配额错误退出。

## 风险与回滚

| 风险 | 控制与回滚 |
| --- | --- |
| A 阶段旧消息含旧字段或依赖 FTS | 保持 IngestMessageV1 与无 FTS 消费路径；上线前用旧消息样本验证；必要时回滚部署但保留旧表 |
| A 阶段关闭容量删除后库增长接近上限 | 保留大小探针与近满库新帖保护；监控库大小；先在测试账号观察，必要时提前评估 C/D 或回滚 A（无破坏性迁移，回滚成本低） |
| 旧 cron 被平台合并或继续触发 | 旧表达式只记录并返回，绝不 sync；部署后观察路由日志，B 阶段移除旧路由 |
| 搜索/订阅/通知移除造成用户可见变化 | owner 已批准；发布说明明确纯阅读器边界；保留数据直到 C，但 A 不提供旧功能入口 |
| 管理员删除用户临时不可用 | A 阶段返回明确 503 维护 JSON，C 阶段恢复；不执行半删除 |
| C 阶段破坏性迁移不可逆 | 执行前 owner 确认并保留 D1 导出/Time Travel 应急记录；新迁移先在空库和带数据副本验证；失败回滚部署但不重写旧迁移 |
| D 阶段实际删除量与预估不符 | 先测量真实删帖后大小和每日新增量，首版约 100 帖/批、约 3000 条/日验证后再调整；不按年龄删除，不删光帖子 |
| 任一阶段提前跨级 | 严格按 A 观察、B 移除、C 破坏性迁移、D 容量策略顺序推进，前阶段验收未通过不得进入下一阶段 |

回滚原则：

- A 阶段无破坏性迁移，旧表旧列完整保留，回滚代码即可恢复旧运行路径，但会重新启用已移除功能，需 owner 决策。
- B 阶段已去 Queue，回滚需恢复 Queue 构建、绑定与代码；因 A 已通过且队列排空，执行前保存版本标签与配置。
- C 阶段数据删除不可逆，只保留迁移前备份/Time Travel 作为灾难恢复；不在应用内恢复旧功能。
- D 阶段可回滚代码或暂时关闭固定裁剪任务，但已删除帖子不可恢复；任何策略调整需 owner 批准。

## 参考开源项目

实现时参考以下开源项目的结构边界与事务思路，按本项目 Cloudflare Workers、D1 与现有 API 约束独立实现，不复制其业务代码：

- **johnwmail/tsrss**：单 Worker + D1 + 单 cron 的轻量 RSS 阅读器结构，用于收敛纯阅读器最小路径与部署模型。https://github.com/johnwmail/tsrss
- **ituff/cfrss**：`src/scheduled.ts` 中有界的 cron RSS 刷新流程，用于参考单次定时同步的职责边界。https://github.com/ituff/cfrss/blob/main/src/scheduled.ts
- **davidwkeith/workers**：`packages/microsub/src/consumer.ts` 与 `poll.ts` 的 Queue producer/consumer 幂等边界，用于参考队列消费、重试与去重分离方式。https://github.com/davidwkeith/workers/blob/main/packages/microsub/src/consumer.ts 、https://github.com/davidwkeith/workers/blob/main/packages/microsub/src/poll.ts
- **Cloudflare 官方文档**：Workers 限制与 D1 限制作为 CPU、查询与容量约束依据。https://developers.cloudflare.com/workers/platform/limits/ 、https://developers.cloudflare.com/d1/platform/limits/
