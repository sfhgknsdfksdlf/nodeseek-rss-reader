# PROGRESS

## 2026-12-15 当前状态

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
