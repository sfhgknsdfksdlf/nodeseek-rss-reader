# 容量裁剪窗口化（2026-12-14）

## 目标

保留现有 inline cron 角色与 invocation，不新增 role；只把容量裁剪的成本限制在 UTC 23:30–00:00 窗口内，并把前置读取合并成一次 D1 batch。

预期收益（有界估算，不承诺线上数值）：窗口外每轮至少省约 **1.56ms CPU**（清理锁 1.24 + 拿锁后复查 0.32），另省一次 settings/size 查询；窗口外不再出现 `db_prune_lease` 的 acquire/refresh/release。

## Oracle 决策（约束）

1. 窗口外跳过 `acquirePruneLease`、`readIndexStateAfterLease`、`refreshPruneLease`、state-2 `pruneOldPostsBySize`、`cleanupFtsOrphans`。
2. 每分钟仍读一次数据库大小，用于 5 帖限流（`maxNewPosts`）；**不缓存尺寸**。
3. `readCronState` + `readPruneSettings` + `SELECT 1` 合并为一个 `env.DB.batch()`；`meta.size_after` 取 `SELECT 1` 对应结果。
4. 合并预检在 gate 之后、RSS 之前执行，提供 `searchComplete`、`firstSyncDone`，替代窗口外的 `readIndexStateAfterLease`。
5. 租约只属于窗口内、state `"2"` 的容量裁剪：真正进入 prune 才 acquire，按批 refresh，结束 release。state-0 claim/0014 build/verify 与 state-1 recovery **不拿租约**。
6. state `"1"` 仍是全局暂停：每个 scheduled role 读到 1 只做 recovery/verify 后立即结束；queue consumer 仍完全不碰 prune 状态。
7. 窗口内 state-0：先完成 sync/通知，再条件 claim `"0"→"1"`，执行 0014、独立验证，成功写 `"2"`；启动即 state-1 的调用只 recovery/verify。
8. `cleanupOldData` 留在原位置。`cleanupFtsOrphans`/`backfillSearchIndexes` 保留在后台链；是否抑制只看**本次** prune 是否实际 active，并用 release 时写入的最终 active 防止陈旧值整天抑制回填。
9. 诊断字段保持兼容，新增 `pruneAttempted`、`pruneWindowSkipped`、`pruneSkipReason`、`pruneLeaseMs`、`mergedPreflightMs`；`last_cron_timing.totalMs` 仍不含后台 prune；`prefix_over_platform_cap` 不因窗口跳过触发。
10. 预算保留 `CLAIM=16`、`PRUNE=12`、`BACKGROUND=14`、`FINAL=4`；重新校准 `estimatePrefixQueries`。

## 当前 vs 目标时间线

当前（每轮都付）：

```
gate → readCronState → state1? → readPruneSettings → SELECT 1 → decideMaxNewPosts
→ acquirePruneLease → readIndexStateAfterLease → sync → notifications
→ refreshLease → state0 claim/build → cleanup → timing
→ window? → refreshLease → prune → background → release（可延迟）
```

目标（窗口外）：

```
gate → merged preflight（state+settings+size，1 次 batch）→ state1? → decideMaxNewPosts
→ sync → notifications → cleanup → timing → background（run-local 抑制）→ 结束（无租约）
```

目标（窗口内，state 0）：`... → sync → notifications → conditional claim 0→1 → 0014 → verify → 2 → 结束（无租约；未 claim 则继续 cleanup/timing，不裁剪）`

目标（窗口内，state 2）：`... → sync → notifications → cleanup → timing → acquire lease → prune（按批 refresh）→ release（DELETE lease + 写最终 active）→ background`

## 合并预检 batch

```ts
const [stateResult, settingsResult, sizeResult] = await env.DB.batch([
  env.DB.prepare(`SELECT
      (SELECT value      FROM sync_state WHERE key = ?) AS index_value,
      (SELECT updated_at FROM sync_state WHERE key = ?) AS index_updated_at,
      (SELECT value      FROM sync_state WHERE key = ?) AS active_value,
      (SELECT value      FROM sync_state WHERE key = ?) AS blocked_value,
      (SELECT value      FROM sync_state WHERE key = ?) AS orphans_value,
      (SELECT complete   FROM search_index_state WHERE id = 1) AS search_complete,
      (SELECT value      FROM sync_state WHERE key = 'first_sync_done') AS first_sync_done`)
    .bind("db_prune_index_state", "db_prune_index_state", "db_prune_active", "db_prune_blocked_full", "db_prune_fts_orphans_pending"),
  env.DB.prepare("SELECT key, value FROM app_settings WHERE key IN (?, ?)")
    .bind("d1_paid_enabled", "db_prune_limit_mb"),
  env.DB.prepare("SELECT 1")
]);
```

语义：

- state 行缺失 → `value="0"`、`present=false`；非法值原样保留并 `invalid=true`。
- `firstSyncDone` 按**行是否存在**判断，不按值等于 `"1"`。
- `searchComplete = complete === 1 ? 1 : 0`。
- settings 缺行 → `parsePruneSettingsRows` 默认值（免费/默认阈值）。
- `sizeAfter` 非有限或负数 → `null`。
- 失败：quota → 结束；其它错误先回退单独读 `readCronState` + `readPruneSettings` + `readDatabaseSizeBytes`（预算允许时），保留现有失败语义；不能把失败当成免费套餐默认值。

## 窗口边界

`isPruneWindow`：UTC 23:30–00:00。

| 时刻 | 窗口 | 行为 |
|---|---|---|
| 23:29:59.999 | 否 | 无 claim/lease/prune；sync/通知/后台正常 |
| 23:30:00.000 | 是 | state 0 可 claim/build；state 2 可 acquire/prune |
| 23:59:59.999 | 是 | 可 acquire；每批删除前复查窗口 |
| 00:00:00.000 | 否 | 不发新批；在途批次可完成；release/active 写入完成 |

每次 invocation 使用一个 `clock = options.now ?? (() => new Date())`，在 admission 与每次 prune 循环复查。

## 状态机

- state `"0"`：不裁剪。窗口内 sync/通知完成后条件 claim `0→1`（使用预检的 `updated_at`；条件更新即并发保护）；确认 claimed 后执行 0014 DDL、独立验证、条件写 `2`；本轮结束。**不拿租约。**
- state `"1"`：启动即 1 → 只做 `recoverIndexState` 一次，验证/条件迁移后无条件结束；不跑 RSS、通知、cleanup、后台、timing、prune、lease。
- state `"2"`：窗口内才 acquire 租约并 prune；窗口外正常 sync/通知/cleanup/timing，然后结束，无 lease。
- 非法值：正常 sync；不 claim/lease/prune；记录一次配置错误。

## 租约生命周期

- acquire：仅 state 2 + 窗口 + 预算 ≥ `PRUNE(12)+1`；`null` → `pruneWindowSkipped=true`、`reason=lease_held`，本轮不 prune、不跑后台。
- refresh：`pruneOldPostsBySize` 每批前调用注入的 `refreshLease`；失败 → 记录 `prune lease lost`，停止后续批次。
- release：finally 中 raw batch = `DELETE db_prune_lease` +（prune 已确定尺寸时）写最终 `db_prune_active`；不计预算，失败只日志，不抛。
- candidate cursor 仍只由持租约、state 2 的 prune 写。

## 后台链与 stale active

- 不再用 `context.pruneActive` 作为回填抑制。
- run-local：`pruneAttempted`、`pruneActiveThisRun`、`pruneDeletedThisRun`。
- `runSearchBackfill`：本次 prune 实际 active 时抑制；未 prune 或 prune 非 active 时允许（避免昨天的 active 压一整天）。
- `runFtsOrphans`：保留现有语义（未 prune、非 active、或本轮删除 0 时允许，孤儿清理可释放空间）。
- release 写入最终 active；不盲目清除进行中的 active。

## 查询预算

`estimatePrefixQueries` 新口径：

```
queue  = PREFLIGHT(1) + QUEUE_SYNC(10) + (ok ? 0 : 2) + CLEANUP(8) + TIMING(1)
inline = PREFLIGHT(1) + GATE(1) + (
           ok ? SYNC_STATE(2) + ceil(feed/100) + 1 + (new>0?1:0)
                + (indexFailures>0?2:0) + (firstSync?2:0)
              : SYNC_FAILURE(30)
         ) + CLEANUP(8) + TIMING(1)
```

示例：inline ok/20 帖/1 新 = 16；inline 失败 = 41；queue ok = 20。

窗口后阶段：claim ≥16；prune admission ≥ `12+1`；每批 ≥ `12+1`；后台 ≥14；最终释放仍保留 4 条。

## 诊断

- `run`：新增 `windowOpen`、`pruneAttempted`、`pruneWindowSkipped`、`pruneSkipReason`、`pruneLeaseMs`、`mergedPreflightMs`；保留 `pruneCalled`。
- `last_cron_timing.timings`：新增可选 `mergedPreflightMs`、`pruneAttempted`、`pruneWindowSkipped`、`pruneLeaseMs`；`totalMs` 仍在 prune/后台之前计算。
- `/api/debug/status.storage` 字段不删；`sizeBytes` 仍实时读；`cronTiming` 自然带新可选字段。

## 文件范围

- `src/index.ts`：预检接线、state-1 早退、窗口分支、state-0 claim、state-2 lease/prune/release、后台抑制、clock seam。
- `src/prune.ts`：`readCronState` 增加 `firstSyncDone`；`refreshLease` 选项；`releasePruneLease(env, token, active?)`；`planBackgroundTasks` 语义；lease 生命周期。
- `src/cron-preflight.ts`（新）：合并预检类型/解码/执行。
- `src/cron-prefix.ts`（新）：预算常量与 `estimatePrefixQueries`。
- `src/observability.ts`、`src/types.ts`：诊断字段。
- `src/cron-notify.ts`、`src/cron-maintenance.ts`：只确认 state-1 gate 与 queue 行为不变。
- `scripts/qa/`：fixtures、clock/fault hooks、stage 映射、六个新场景。
- `docs/2026-12-14-prune-window.md`、`AGENTS.md`、`README.md`。

## 任务图

| 波次 | 任务 | 依赖 |
|---|---|---|
| 1 | 纯模块 + fixtures；`prune.ts` 契约 | — |
| 2 | 合并预检执行器；预算/类型常量 | 波次 1 |
| 3 | `index.ts` 核心 flow | 波次 2 |
| 4 | ABCD cut/stage 映射；诊断 | 波次 3 |
| 5 | QA 新场景 | 波次 4 |
| 6 | 全量验证、文档、汇报 | 波次 5 |

## QA 矩阵

- 现有 fixtures 保持不变；新增 `cron-preflight.json`、`cron-prefix.json`、`prune-window.json`；补 `decideMaxNewPosts` 边界。
- 现有 async：更新 `v3-gate-matrix`、`v3-release-failed`、`v3-delayed-release`、`v3-prune`、`v3-index-build`、`p0-smoke`、`v3-queue-*` 的 stage/lease 断言。
- 新场景：`window-skip-outside`、`window-state0`、`window-state1-start`、`window-state2-prune`、`lease-contended`、`merged-preflight-failure`；另加一个“跨分钟重叠”场景（慢轮 + 下一分钟轮，验证不重复入库/通知）。
- 本地可验：调用顺序、D1 mock metadata、故障恢复、Queue 不变量。
- 本地不可验：真实三 cron 是否合并、真实 10ms CPU、D1 日配额硬限、线上 role 调度、生产 `meta.size_after` 对齐。

## 风险与回滚

- 窗口外不再用租约做跨 invocation 互斥：inline gate 只保证每分钟一次；正常 24s 轮次在下一分钟前结束，罕见 >60s 轮次可能重叠，依赖 `posts.guid` 唯一、`push_logs` 唯一键、条件游标更新兜底。记录为已知风险。
- 合并 batch 全有或全无；失败回退单独读取，保留 settings/size 的现有失败语义。
- 租约争用只跳过 prune，不再阻断 sync/通知。
- release 在后台链之前，下一分钟 prune 可能与后台链重叠；后台有界（≤14 查询），接受。
- 回滚：回退 `index.ts`/`prune.ts` 行为改动与诊断改动即可；无迁移、无新状态键。

## 参考

- Cloudflare D1 `batch()` 结果与 `meta`：https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
- D1 限制：https://developers.cloudflare.com/d1/platform/limits/
- Workers 限制：https://developers.cloudflare.com/workers/platform/limits/
- 项目既有 `SELECT 1` + `meta.size_after` 参考：`cloudflare_temp_email` `worker/src/admin_api/db_api.ts`；有界独立清理参考：`codegraph` `telemetry-worker/src/rollup.ts`。
