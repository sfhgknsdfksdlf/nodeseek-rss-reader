# PROGRESS

## 2026-12-23 当前状态（纯阅读器 Phase A 已实现并提交，待 owner 部署）

### 已完成
- **批准设计落盘**：`AGENTS.md` APPROVED DESIGN 末尾新增「纯阅读器改造（2026-12-23 owner 批准，分阶段 A/B/C/D）」，新增 `docs/2026-12-23-pure-reader.md`（含 A/B/C/D 边界、API/模块/QA、风险与参考开源项目）；新章节声明优先级高于旧功能描述。
- **Phase A 运行时实现（未部署、未访问远端 D1）**：
  - 删除模块：`src/search.ts`、`src/notifications.ts`、`src/subscriptions.ts`、`src/cron-notify.ts`、`src/cron-maintenance.ts`、`src/abcd-experiment.ts`、`src/abcd-stages.ts`、`src/d1-metrics.ts`。
  - 单 sync cron `*/1 * * * *`；legacy `* * * * *`、`0-59 * * * *`、未知 cron 在任何 D1/同步/入队前记录并跳过；保留 inline 分钟门禁与 merged preflight。
  - Queue 兼容保留：producer/consumer/DLQ/`INGEST_MODE=inline|queue`/`IngestMessageV1`；consumer 只解析、清洗、`INSERT OR IGNORE` posts，无 FTS/通知；首同步快照、10 分钟窗口、超时释放审计保留，完成/释放不再写通知游标；Queue 移除留待 Phase B。
  - 容量裁剪全禁用：删除 `pruneOldPostsBySize`、lease、候选游标、删除配额/计数、FTS 孤儿清理、满库回退/降级、容量删 `read_states`；保留容量大小探针、阈值/pacing 诊断、state 0/1/2 `read_states(post_id)` 索引建立/验证/恢复；历史帖子一条不删。
  - 基础清理移除 `push_logs`，仅清理过期 `rss_fetch_attempts`、`read_states`、`admin_sessions`、`sessions`。
  - API/设置/认证：移除搜索（`q` 忽略）、订阅全部路由、通知设置、账号/邮箱/Telegram 路由与 `/telegram/webhook`（404）；`/api/me` 仅返回 `{id, username}`；注册不再写 Telegram 绑定码；管理员设置仅保留 `readStateRetentionDays`、`pageSize`、`dbPruneLimitMb`、`d1PaidEnabled`（仅探针/诊断），保留 preserve-on-omit；`DELETE /api/admin/users/:id` 在管理员认证后、任何 D1 访问前返回 503 `ADMIN_USER_DELETE_DISABLED`；管理员页移除通知/搜索字段、删除按钮及邮箱/TG/订阅统计。
  - `/api/debug/status` 仅保留 `worker`、`database`、`sync`、`home`、`cronTiming`、`storage`（含 `deletionEnabled:false`）、`rss`；`observability` 移除 ABCD/MEASURE 与通知字段，保留 1/50 确定性 timing 采样与失败/browser retry 强制记录；`/go?v=2` 与现有 read-state 协议保持不变。
  - UI：`src/render.ts`/`src/styles.ts` 移除搜索框/本地搜索分页/搜索标记、订阅与账号 tab、通知/邮箱/Telegram 客户端与 CSS；保留高亮/屏蔽、导入导出、已读、`/go?v=2`、admin notice、两列 tabs、响应式与 OLED 样式。
- **配置/QA/文档**：
  - 删除 ABCD 异步 harness、`tsconfig.abcd.json` 与 retired fixtures；`package.json` 移除 `qa:abcd:async`；`wrangler*.jsonc`/`scripts/cloudflare-build.mjs` 收敛为单 cron、移除 `ABCD_EXPERIMENT`/`MEASURE_CRON`，Phase A 保留 Queue/D1 绑定与创建轮询。
  - QA fixtures 适配并补充 Phase A 保留行为，`npm run qa:fixtures` **282/282 PASS**；新增/适配 prune 决策、索引状态、规则导入/链式解析、cron 前缀/预检/timing、observability 等 fixtures。
  - `README.md` 按 Phase A 重写（移除通知/搜索/订阅/三 cron/自动删帖旧说明，保留部署、Queue 兼容、管理员、已读 `/go?v=2` 与后续阶段说明）。
- **验证**（未提交前）：
  - `npm run typecheck` 通过；`lsp_diagnostics src` 0 错误/0 诊断；`node --check scripts/cloudflare-build.mjs` 通过；`git diff --check` 通过。
  - 本地 Node 冒烟脚本 83 项通过（`/tmp/phase-a-smoke-result.json`）：legacy cron 无 D1 跳过、removed routes 404、admin delete 无 D1 401/503、`/api/me` 基本用户、admin page 字段、render 无搜索/订阅/通知 UI 且保留规则/read-state、queryPosts 忽略 `q`、Queue V1 无 FTS 消费入库、prune 删除导出消失、静态无旧表/变量/路由残留、admin client/render client JS 语法通过。
  - Oracle 聚焦复审判定 **Phase A 通过**；原唯一阻塞 README 已重写并修正三处非阻塞表述偏差（域名拼写 `nodeseek.com`、释放 GUID 过滤范围、用户作用域描述）。Oracle 备注：`POST /api/read-state` 旧协议不校验 postId/GUID 为既有行为，按 Phase A 设计保持不动。

### 关键决策
- Phase A 不删除/迁移旧表旧列，不清理用户邮箱/Telegram 历史值；旧表运行时不读写，清理留 Phase C。
- Queue 保留到 Phase A 观察通过后 Phase B 再删；默认 `INGEST_MODE=inline`；旧 cron 触发布局兜底安全跳过；admin capacity 字段仅探针/诊断，不删帖。
- `/go?v=2` 与 `POST /api/read-state` 协议不变；`POST /api/read-state` 未校验 postId/GUID 的既有行为本阶段不改。
- 分阶段提交/部署；agent 不部署、不访问远端 D1/Cloudflare；不把 A/B/C/D 一次合并自动部署。

### 涉及文件
- 设计/记录：`AGENTS.md`、`docs/2026-12-23-pure-reader.md`、`README.md`、`PROGRESS.md`
- 核心 `src/`：`index.ts`、`settings.ts`、`auth.ts`、`types.ts`、`posts.ts`、`rss.ts`、`ingest-consumer.ts`、`ingest-producer.ts`、`first-sync.ts`、`prune.ts`、`cron-preflight.ts`、`cron-prefix.ts`、`cron-role.ts`、`query-budget.ts`、`cleanup.ts`、`observability.ts`、`rule-import.ts`、`render.ts`、`styles.ts`（并删除 8 个旧功能模块）
- 配置/QA：`package.json`、`wrangler.jsonc`、`wrangler.local-qa.jsonc`、`scripts/cloudflare-build.mjs`、`scripts/qa/run.mjs`、`scripts/qa/fixtures/**`（删除 ABCD/旧功能 fixtures，保留适配与新 fixtures）

### 待办 / 下一步
- Phase A 已提交单行中文 commit 到 `factory`，待 owner 部署；部署保持 `INGEST_MODE=inline`，确认 Cloudflare 环境变量中不再有 `ABCD_EXPERIMENT=3`（构建脚本已不再读取/生成）。
- owner 部署后按设计做 72h / 3 个清理窗口观察：`exceededCpu=0`、单分钟至多一次 sync、CPU p95/p99 目标、GUID 对账、Queue 积压/DLQ、D1 用量、页面/API 回归；通过后再进入 Phase B（删 Queue/旧 cron/首同步队列逻辑）。
- 继续观察既有线上项：RSS 503/双失败、12/22 D1 突发对应 GUID/Queue 对账。

## 2026-12-23 早先记录（纯阅读器方向评估，待 owner 确认）

### 已完成
- **factory 部署后日志分析（版本 `7e556b7c-e057-470e-9b79-a086c0b9cadd`，运行约 7.4 天）**：
  - 新版本 root scheduled/queue span 均为 ok；sync CPU 平均 `5.38ms`（旧版本 `7.73ms`，-30.4%），p95 `11ms`（旧 `16ms`），p99 `17ms`（旧 `21ms`），max `28ms`（旧 `34ms`）；仍有 `808/10661 = 7.58%` >=10ms。
  - 每轮 sync D1 子调用约 `3.058` 次（旧 `5.223`），`d1_first` 约 2→0；timing 写入 `385/10659 = 3.61%`（健康确定性 1/50 约 2% + 重试/失败强制）；15 条 pruning window 采样日志均 `below_threshold`、`pruneAttempted=false`。
  - 新发现问题：12/20–23 RSS 503 上升（每日 503 fetch：13/61/69/29；共 196 次，21 次 rss+browser 双失败，154 次重试成功）；12/22 04:55:24–27 短暂 D1 internal error 突发（6 条 queue consumer ingest_retry、索引诊断写入失败，之后恢复，需后续 Queue/DLQ 与 GUID 对账）。
  - Oracle 分析结论（`ses_d5d29f0eaffeYqWrZsUR8LDkXX`）：整体健康、无持续故障；不建议因 503/D1 抖动回滚；继续观察 CPU 尾部、RSS 503 监控与 503/D1 对应数据对账。
- **新方向评估（用户 2026-12-23 提出，尚未改代码）**：砍掉订阅和搜索全部代码，做纯阅读器；评估保护逻辑简化、CPU 收益及 D1 限制（100MB vs 30 天）。Oracle 设计（`ses_d5cf3d503ffe1B4FJXUtkswAna`）建议：
  - 删除订阅/邮件/Telegram/通知 cron/通知租约与游标/push_logs/通知设置；删除搜索 FTS/搜索 API/搜索 UI/回填/索引状态/搜索诊断；删除 Queue/DLQ 与三 cron（先验证无 FTS 的单 cron inline CPU 后再删）、ABCD 实验、免费/付费容量切换；保留阅读、登录、已读、高亮/屏蔽、板块分页、管理、基础诊断。
  - 清理策略推荐 **100 MB 触发、90 MB 停止、不设固定保留天数**（UTC 23:30–00:00 / 北京时间 07:30–08:00；100 帖/批；单次调用默认一批；每日上限约 3000 帖待实测校准；固定策略，不保留复杂管理配置）。30 天与 100MB 长期平均删帖量接近，但 30 天不能保证 D1 不超容量。
  - 必须保留：`posts.guid UNIQUE`、GUID 去重/`INSERT OR IGNORE`、HTML 安全清洗、`read_states(post_id)` 索引、先删已读再删帖子、24h 双护栏、有界批/并发保护、D1 配额错误立即停止、用户隔离。可删除：通知/搜索/FTS/Queue 相关的状态机与补偿保护。
  - 分阶段实施：先停用功能保留旧表、验证单 Cron inline 稳定；再做破坏性退役迁移（删除 FTS/订阅/push_logs 等表，保留已部署迁移不重写）；当前库约 297 MB，删除后实际大小需实测，不能假设按删除量线性缩小；历史收缩需 owner 二次确认。
  - 待 owner 确认：永久删除旧订阅/推送/FTS 数据、清空用户邮箱/Telegram 字段、自动历史删帖到 90 MB、固定 100/90 MB 方案、是否接受 100 MB 为软触发线、Queue 排空后删除及单 Cron inline 切换。

### 关键决策
- 当前工作以纯阅读器设计确认前的评估为准，**尚未进行代码修改**。
- 部署后分析遵循 Oracle 结论：不因上游 503 增加与短暂 D1 抖动回滚当前版本；需要补 RSS 503 监控、GUID/Queue 对账，并观察 CPU 尾部。

### 涉及文件
- 仅更新 `PROGRESS.md`（本轮评估未改代码；当前 HEAD 仍为 `8cd272e`）。

### 待办 / 下一步
- 等 owner 确认纯阅读器范围、删除历史数据授权、保留策略（100/90 MB 或 30 天）和 Queue/单 Cron 方案后，先写 `AGENTS.md` APPROVED DESIGN，再实施。
- 部署后观察：sync/consumer CPU p95/p99、`exceededCpu`、RSS 503/双失败、12/22 D1 突发对应 GUID/Queue 对账。

## 2026-12-15 历史状态

### 已完成
- **Cron 固定开销削减已实现，基于 Oracle 完全自主方案 `bg_272e618b`（session `ses_d85ae3f28ffeVFFV9Nv1x1AjaG`）**，只改 factory 测试分支；未部署、未访问远端 D1。
- 设计已先落文档：`AGENTS.md` APPROVED DESIGN 新增「Cron 固定开销削减（2026-12-15 owner 批准，factory）」；新增 `docs/2026-12-15-cron-cpu-reduction.md`。
- 实现：
  - `readMergedPreflight` 同批新增读取 `first_sync_done` 原始值、`first_sync_incomplete`、`last_cleanup_at`；`parseMergedPreflightRows` 导出 raw/incomplete/cleanup 字段。
  - `cleanupOldData` 支持预检传入 `lastCleanupAt`，merged 路径不再执行 `last_cleanup_at` gate SELECT；预检回退或直接调用仍自读 gate；24h 判定等价抽成 `isCleanupDue`。
  - Queue sync：merged 预检成功且 `first_sync_done === "1"` 时，`enqueueRss` 跳过 `loadFirstSyncState()` 重复 SELECT；同批 `first_sync_incomplete` 经 `parseTimeoutReleaseGuids` 恢复 `releasedGuids`，释放审计 GUID 仍过滤；done=0/缺失、预检回退、首同步/恢复/异常仍完整读取。
  - timing 采样：`shouldRecordCronTiming(force, scheduledTime)` 按 `floor(scheduledTime/60000)%50===0` 确定性 1/50；`shouldForceCronTiming`（在 `observability.ts`）按 `!ok || !notificationsOk || notificationExternalFailure || strategy === "browser"` 强制记录（不依赖可能为 0 的 `fetchRetryStrategyMs`）；`processNotifications` 新增 `externalFailure` 观测字段（不改变 `notificationsOk`/索引领取语义），外部 provider 失败也触发强制 timing；快照 `sampleRate=2`，`sampled`/`forced` 保留。
  - prune：merged 预检、`settingsOk`、state 2、窗口内、有效 `sizeBytes < limitBytes` 且 `pruneActive=false`、`blockedFull=false` 时跳过 lease acquire/index 复查/prune，`pruneSkipReason="below_threshold"`；`sizeBytes` 缺失/非法、达到阈值、陈旧 active/blocked 标记、state 0/1 保持原流程。
  - 无 schema/迁移/新依赖/新存储/新 `sync_state` 键；不改 notify/maintenance/首同步/通知幂等。
- QA 已完成：
  - `npm run typecheck` 通过；`lsp_diagnostics` 相关文件无诊断；`git diff --check` 通过。
  - `npm run qa:fixtures` **570/570 PASS**（新增 `cleanup.json`、`prune-below-threshold.json`，更新 `cron-preflight.json`、`cron-timing.json`；含 retry/notification-failure 强制 timing 用例）。
  - `npm run qa:abcd:async -- --stage timing` **2/2 PASS**（非采样分钟：503→200 browser retry 强制写 timing；inline provider 503 外部通知失败强制写 timing、push log/cursor 保留、下轮重试仍停在该 frontier；summary `/tmp/abcd-qa-evidence-2026-12-15T17-05-01-325Z.json`，cleanup PASS）。
  - `npm run qa:abcd:async -- --stage window` **9/9 PASS**（含新 `window-below-threshold`、`window-below-threshold-stale-active`，`merged-preflight-failure` 验证回退 cleanup gate）；修复后复审 summary `/tmp/abcd-qa-evidence-2026-12-15T17-07-19-710Z.json`，cleanup PASS。
  - `npm run qa:abcd:async -- --stage matrix` **3/3 PASS**（v1 baseline 含 timing hit/miss 与提前返回、c2c、d）；复审 summary `/tmp/abcd-qa-evidence-2026-12-15T17-12-06-852Z.json`，cleanup PASS。
  - 定向 v3：`v3-queue-notify` **1/1 PASS**（summary `/tmp/abcd-qa-evidence-2026-12-15T17-11-38-456Z.json`）；`v3-queue-sync` **1/1 PASS**（summary `/tmp/abcd-qa-evidence-2026-12-15T17-29-26-121Z.json`）；cleanup 均 PASS；临时 stage harness 已删除。
  - `npm run qa:abcd:async -- --stage v3` 运行：**23/24 PASS**，唯一失败为 `v3-release-failed` 的 stage bitmap 期望未包含强制到阈值后新增的 `candidate_page`、`cursor_state`；已修正该测试期望，并用临时同目录 harness 单独重跑 `v3-release-failed` **PASS**（summary `/tmp/abcd-qa-evidence-2026-12-15T16-51-02-918Z.json`，cleanup PASS）。其余 v3 场景（含新增 queue done=1 跳过 `loadFirstSyncState`、released GUID 不投递、preflight 回退自读、done=0 走完整读取、`v3-cleanup`、`v3-queue-*`、window 全组）均已在全量运行通过（summary `/tmp/abcd-qa-evidence-2026-12-15T16-15-11-336Z.json` 含该条旧期望失败记录）；临时 harness 文件已删除。
  - QA harness 新增 `scheduledTime` begin 参数/worker 注入（默认 sampled 分钟 3000000，用于确定性 timing）；`seedDefault` 支持 `releasedGuid`；seedWindow/cleanup 场景fakeSize/阶段断言已同步。
- 之前生产分析基线（供部署后对比）：factory 2d sync CPU mean 7.73/p50 7/p95 16/p99 21/max 29ms；最新 6h mean 6.91/p95 14/p99 19/max 20ms（历史 503 重试潮已回落）；prune 窗口 30 轮/天 mean 10.4/p95 20/max 26ms；timing 随机写入约 +1.05ms/次。

### 关键决策
- 严格按 owner 批准的 Oracle 完全自主方案实施；不新增阶段观测或仓库外实验，不自行缩小 Oracle 范围。
- Oracle 首轮复审（`ses_d855f1969ffeffggYPH69mvxKh`）要求修改：B1 成功重试 timing 强制改用 `strategy === "browser"`（避免 `fetchRetryStrategyMs=0` 漏记）；B2 外部通知失败通过 `processNotifications.externalFailure` 接入 `forceTiming`（不改抛错/调度语义）；同步采纳 N1 文档口径统一与 N3 `pruneSkipReason` 预算判定快照化。
- 不改变首同步 10 分钟窗口/释放审计/通知幂等/容量裁剪保护；低于阈值跳过必须同时满足 merged 预检、有效 size、无陈旧 active/blocked 标记。
- 预检回退路径保守禁用 cleanup/first-sync/prune 优化。
- 所有改动只留在 factory，单 commit 提交，由 owner 手动部署；本轮复审修复 amend 到同一提交。

### 涉及文件
- 设计/记录：`AGENTS.md`、`PROGRESS.md`、`docs/2026-12-15-cron-cpu-reduction.md`
- 核心：`src/cron-preflight.ts`、`src/cleanup.ts`、`src/ingest-producer.ts`、`src/index.ts`、`src/observability.ts`、`src/prune.ts`、`src/cron-prefix.ts`、`src/subscriptions.ts`
- QA：`scripts/qa/abcd-worker.ts`、`scripts/qa/abcd-async.mjs`、`scripts/qa/fixtures/cron-preflight.json`、`scripts/qa/fixtures/cron-timing.json`、`scripts/qa/fixtures/cleanup.json`、`scripts/qa/fixtures/prune-below-threshold.json`

### 待办 / 下一步
- owner 在 factory 测试账号手动部署本轮 commit（复审修复已 amend）；agent 不部署、不读远端 D1。
- 部署后 24h 核验：`exceededCpu`、sync p95/p99、通知/Queue/maintenance/consumer 成功与 prune 行为（重点看低容量窗口 `pruneSkipReason=below_threshold`、normal sync D1 子调用减少与 timing 采样约 2%）。
- 若 p95 仍不达标，按 Oracle 方案再做一次临时切点测量实验，且不把 instrumentation 留在生产。
