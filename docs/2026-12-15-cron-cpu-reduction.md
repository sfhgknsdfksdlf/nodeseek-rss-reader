# Cron 固定开销削减（2026-12-15，factory）

## 目标

在不改变同步、通知、首同步、容量裁剪与后台维护语义的前提下，减少每分钟 sync cron 的固定 D1 调用、空裁剪路径与低价值 timing 写入：

- 复用 merged preflight 已读到的状态，避免正常路径重复读取 `first_sync_done`、`last_cleanup_at`。
- 健康 cron 的 `last_cron_timing` 采样从随机 10% 改为确定性 1/50（2%）；到达 timing 阶段的失败、通知外部失败与成功重试仍然必记，状态机恢复/配额提前结束仅保留日志、不额外写快照。
- `db_prune_index_state="2"`、窗口内、索引有效但 `sizeBytes < limitBytes` 时不获取 `db_prune_lease`、不复查索引、不空跑 `pruneOldPostsBySize`。
- 不修改 schema、Queue、notify、maintenance、首同步和通知幂等；不新增依赖、存储或 Placement。

## 背景与预期

factory 线上常规 sync 约 6.97 ms CPU，已确认的固定成本包括：

- 普通路径 5 次固定 D1 调用：merged preflight、`loadFirstSyncState`、`queryExistingGuids`、`persistSyncSuccess`、`cleanupOldData` 的 `last_cleanup_at` gate。
- timing 快照写入实测约 +1.05 ms/次；旧随机 10% 采样且受 `Math.random` 影响。
- 容量裁剪窗口（UTC 23:30–00:00）每天 30 轮在库约 281 MB（低于 480 MB 触发线）时仍执行 lease acquire/refresh/release、索引状态复查与空 prune，平均 10.4 ms、p95 20 ms、max 26 ms。

本设计预期减少正常轮次的固定调用、停止低容量窗口的空裁剪，并降低 timing 写入频率。收益是确定性的路径削减，不承诺具体线上 CPU 毫秒数；目标为 sync p95 低于 10 ms、p99 明显下降，部署后以真实 24h 指标复核。

## 设计

### 1. 复用 merged preflight

`readMergedPreflight` 的同一个 `env.DB.batch()` 在原有 state/settings/size 字段外，再读取：

- `sync_state.first_sync_done` 的原始值；
- `sync_state.first_sync_incomplete` 的原始值；
- `sync_state.last_cleanup_at` 的原始值（字符串或 null）。

预检失败回退到独立读取时，这些额外值不可信也不复用；回退路径保持原有的保守行为（额外读取仍由各自函数执行）。

#### cleanup gate

- 增加纯函数 `isCleanupDue(lastCleanupAt, now)`，与旧逻辑一致：无值或非法时间视为到期，未满 24 小时视为未到期。
- `cleanupOldData(env, stage?, options?)` 支持传入预检已读到的 `lastCleanupAt`；传入时不再执行 `SELECT value FROM sync_state WHERE key = 'last_cleanup_at'`，直接使用该值判断是否到期。未传入（预检回退或直接调用）时保持原 SELECT。
- 到期后的 5 条保留删除与最终 `last_cleanup_at` 写入完全不变；`cleanup_gate` stage 标记保留。

#### Queue 首同步状态复用

- 仅当 merged preflight 成功且 `first_sync_done === "1"`（精确字符串，不是行存在）时，Queue producer 跳过 `loadFirstSyncState()` 的重复 SELECT。
- 跳过时仍必须保留释放审计 GUID 过滤：预检 batch 同批读取 `first_sync_incomplete`，用 `parseTimeoutReleaseGuids` 解析后传入 producer，等价于原 `loadFirstSyncState` 返回的 `releasedGuids`。
- `first_sync_done` 缺失、为 `"0"` 或其他值、预检失败回退时，仍调用原 `loadFirstSyncState()` 完整读取；首同步、超时释放、恢复和异常路径不变。
- `probeGuids`、`queryExistingGuids`、`filterReleasedChunks`、`maxNewPosts`、`writeFirstSyncSnapshot`、`completeFirstSync`、`releaseFirstSync`、`persistSyncSuccess` 与失败诊断均不改变。

### 2. 确定性 timing 采样

- `shouldRecordCronTiming(force, scheduledTime)`：`force` 为真时必记；否则以 `floor(scheduledTime / 60000) % 50 === 0` 作为健康采样条件（按 cron 触发分钟确定性地每 50 分钟采样一次，约 2%）。
- `forceTiming = shouldForceCronTiming({ ok, notificationsOk, notificationExternalFailure, strategy, fetchRetryStrategyMs })`：失败、通知失败（包括外部 provider 发送失败，不改变 `notificationsOk` 的调度含义）与成功重试（`strategy === "browser"`，不依赖可能为 0 的 `fetchRetryStrategyMs`）仍然必记。
- 状态机 state `"1"` recovery 与配额提前结束路径本来就不写 `last_cron_timing`，语义不变；已有结构化失败日志保留。
- `last_cron_timing` 快照的 `sampled`、`forced` 字段保留，`sampleRate` 从 `10` 更新为 `2`（百分比口径）。

### 3. 低于阈值时跳过空 prune

仅当以下条件同时满足时跳过 state-2 的 lease/prune：

- merged preflight 成功（`preflightQueryCount===1`，预检回退不短路）、`settingsOk`、state 为合法 `"2"`、`windowOpen`；
- 预算/前缀条件原本允许 admission；
- `sizeBytes < pruneThresholds(limitMb, paidPlan).limitBytes`；
- 预检 `pruneActive` 与 `blockedFull` 均为 false（没有旧状态需要由原 prune 清理）。

此时不调用 `acquirePruneLease`、不调用 `readIndexStateAfterLease`/`pruneOldPostsBySize`，不写任何 prune 状态；`pruneAttempted=false`，`pruneSkipReason="below_threshold"`，`pruneWindowSkipped` 保持原有窗口外语义（窗口内跳过时为 false）。

保留原流程的情况：

- `sizeBytes` 为 `null`/非法（预检失败回退）：不短路，走原 prune admission。
- `sizeBytes >= limitBytes`：完整走原 lease、索引验证、裁剪与 release。
- `pruneActive=true` 或 `blockedFull=true` 且低于阈值：走原 prune 流程，以便按既有语义清除陈旧 active/blocked 标记（不得跳过状态清理）。
- state `"0"`/`"1"`、窗口外、设置读取失败、前缀超限、预算不足：原有分支不变；state `"0"` 的 0014 索引建立与 state `"1"` 的恢复流程完全不变。

真正进入 prune 后，后台抑制、租约刷新/释放、查询预算、FTS 孤儿清理、搜索回填和所有保护不变。

## 不变量

- 不新增 D1 schema/迁移/`sync_state` 键；不改 `db_prune_index_state` 状态机。
- 不改变首同步快照、10 分钟窗口、超时释放审计 GUID 永不通知/不再入队。
- 不改变通知游标、`push_logs` 幂等、Queue 消息契约与 consumer 行为。
- 不改变 24h 双护栏、最旧优先、每日 10,000 条上限、24h 保留清理和 5 帖近容量限流。
- 预检失败回退时不得错误复用缺失字段；所有额外跳过都必须有明确的安全条件。

## QA 与验收

自动检查：

- `npm run typecheck`
- `npm run qa:fixtures`（新增/更新 fixtures）
- 相关 `npm run qa:abcd:async` stage
- `lsp_diagnostics`、`git diff --check`

必须覆盖的场景：

1. preflight：`first_sync_done="1"` 导出 raw 值；`"0"`/缺失仍不跳过；`first_sync_incomplete` 的释放审计 GUID 解析；`last_cleanup_at` 解码与缺失。
2. cleanup：未满 24 小时不清理、超过 24 小时执行清理、无值/非法值视为到期；预传给定时不额外 SELECT，回退路径仍 SELECT。
3. Queue 首同步：done=1 跳过重复 SELECT 但释放审计 GUID 仍被过滤；done=0/缺失走完整读取；post-release GUID 重现仍不入队/不占 `maxNewPosts`。
4. timing：确定性每 50 分钟命中；非命中分钟健康不写；force（失败、通知外部失败、browser 重试成功，含 `fetchRetryStrategyMs=0` 与正数）必写；`sampleRate=2`。
5. prune：size 低于阈值零 lease/零索引复查/零 prune；size 达到阈值走原 lease/prune；size 缺失/非法不短路；state 0/1 原状态机不变；带陈旧 active/blocked 标记时仍走原清理。
6. 预检失败回退：仍正常同步，cleanup 仍自读 gate，Queue 首同步仍自读状态，size 缺失不跳过 prune。
7. 回归：通知、maintenance、队列生产/消费、FTS 回填、容量裁剪窗口 QA 相关 stage 通过。

部署后由 owner 核验：真实 24h `exceededCpu`、sync p95/p99、通知/Queue/maintenance/consumer 成功与 prune 行为；如仍不达标，再做一次性临时切点测量实验，不把 instrumentation 留在生产。

## 参考

- Cloudflare Workers limits（CPU 10 ms）：https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare D1 limits：https://developers.cloudflare.com/d1/platform/limits/
- 既有容量裁剪窗口设计：`docs/2026-12-14-prune-window.md`、`docs/2026-12-09-abcd-v3-queue.md`。
