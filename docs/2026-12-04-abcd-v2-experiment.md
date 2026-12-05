# C2 / D-no-FTS 实验设计（inline-v2）

- 日期：2026-12-04
- 状态：**owner 已确认 §10 五项；P0 最终通过（真实 `src/index.ts` 两轮 + 轮间/销毁前后回读；`worker.scheduled` 不可用，改用 `/__scheduled`）；待 owner 接受机制偏差；未实现完整 harness；未实施**
- 来源：Oracle 设计（基于 factory `inline-v1` 实测：A 0.81 / B 3.99 / C 7.35 / D 12.84 ms；阶段差 A→B +3.18、B→C +3.36、C→D +5.49 ms）
- 范围：只测 CPU 阶段成本；不改 Queue、生产、schema、cron、真实失败恢复、查询预算、lease 生命周期或通知契约

## 1. 目标与非目标

**目标**

1. `C2`：在 `queryExistingGuids` 与 `maxNewPosts` 封顶之后、完整候选解析之前返回，用 `C − C2` 隔离**完整解析/sanitize/校验**的 CPU。
2. `D_no_fts`：完整 D 路径，但跳过即时搜索索引（bigram/trigram 生成 + FTS 索引写 + 配套 pre-mark/restore），用 `D − D_no_fts` 估计**整条即时索引路径**的 CPU，而不是纯 tokenizer 成本。
3. 沿用现有实验风格：纯可测 helper、每个 gate winner 只抽一个 cut、root span 三属性、无新依赖、无迁移、实验关闭时零额外开销。

**非目标**

- 不把测量结果直接当作生产优化；不借本次实验迁移 Queue 或调整 cron。
- 不实现 per-post span / 逐帖日志 / 新 D1 状态键。
- 不追求 10 ms 内验收；10 ms 仅作报告参照。

## 2. 切点定义

`nd.abcd_cut` 固定六值：`A | B | C2 | C | D | D_no_fts`。正常 `nd.abcd_path` 与 cut 同名；保留 `state_recovery | failed`；未到达既有标记点时允许属性缺失，不新增 `unknown`。不使用 `E`/`D_nof`，避免分析时查表翻译或误读为“D 之后又加一段”。

| cut / 正常 path | 精确终点 | 执行 / 跳过 | D1 预期（客户端调用，batch 计 1 次） |
|---|---|---|---|
| `A` | gate claim 成功、注解 root 后返回 | 无状态读取、无 lease、无 RSS | 正常 1 次 gate |
| `B` | `readIndexStateAfterLease` 成功后返回，走原 `finally` | A + cron state/设置/大小/lease 领取/lease 后快照/释放；无 RSS | v1 正常 7 次 |
| `C2` | 过滤 `existingGuids` 并应用 `maxNewPosts` 后，不进入 `!useFallback` 的候选 `parseChunkFull` 循环 | B + 真实 fetch、切块、cheap GUID、feed 内去重、查库去重、封顶；无 RSS 业务写、失败诊断、通知、后台链 | 正常非空 feed 同 C，约 8 次 |
| `C` | 候选完整解析/校验/既有告警后、业务写入前返回 | 保留 v1 合成结果与失败处理 | 正常约 8 次；同负载下 `C − C2` 不应多一次 D1 调用 |
| `D` | 完整 scheduler，含 `waitUntil` 链与最终 lease 释放 | posts、即时索引、成功状态、通知、cleanup/prune/timing、后台按原条件运行 | v1 平均约 14.8 次；v2 不要求复现 |
| `D_no_fts` | 与 D 相同，不在 `syncRss` 后提前返回 | 真实插帖与 `insertedPosts`、D 的全部后续工作；只跳过即时索引及其 pre-mark/restore | 同负载、有真正新帖且索引正常时比 D 少 1 个 FTS batch；无新帖时预期无 batch 差 |

**C2 的 fallback 边界（必须保留）**：`cheapGuid` 依次回退 GUID/ID 文本、链接、标题；只有三者都缺失/为空时，现有代码才在去重查询**之前**调用 `parseChunksFull(chunks)`。C2 不移动该行为、不伪造 GUID 查库、不把切点放到去重前；只绕过 `!useFallback` 下的候选完整解析循环，然后在原 C 合成返回点返回。普通 feed 上 `C − C2` 测完整解析/sanitize/校验及结果数组；fallback feed 上两组都已支付整包解析成本，差值不测那一段。

**C2 合成结果**：与 C 同形状（`inserted:0, firstSync:false, insertedPosts:[], strategy, indexFailureCount:0, abcdCut:"C2"`）；三个 fetch timing 透传；`guidExtractMs/Count`、`insertExistingCount`、`totalMs` 填实测；`parseItemsMs=guidExtractMs+fullParseMs`、`parseItemCount=chunks.length`；快路径 `fullParseMs/Count/guidMismatchCount=0`，fallback 填已发生的实际值，不得伪造。`cpu` 仍是既有兼容字段，不是平台 CPU。C/C2 均 `persistFailure:false`，catch 不调用 `persistSyncFailure`；“零写”只指 RSS 业务与诊断，gate/lease 不在此列。

## 3. 选择算法与样本量

保留 `pickAbcdCut(byte)` 的 v1 `& 3` 行为。新增纯函数：

- `pickAbcdCutV2(byte: number): AbcdCut | null`：`0..251` 按 `byte % 6` 映射到 `[A,B,C2,C,D,D_no_fts]`；`252..255` 返回 `null`。每个有效余数恰有 42 个原像。
- 调用者规则：启用 v2 且赢 gate 后，单次 `crypto.getRandomValues(new Uint8Array(4))`；按序取首个非 `null` 字节；四个全拒绝则选 **D**（完整路径）。不重新抽整组、不落空、不增日志。
- 四次全拒绝概率 `q=(4/256)^4≈5.96e-8`；D 概率 `(1-q)/6+q`，其余各 `(1-q)/6`，均约 16.667%。这是有界极小偏差，不宣称完全均匀。
- 不采用 `byte & 7`（25%/12.5% 两档）或两阶段 `2×3`（仍需均匀三选一，分支多而无信息增益）。

| 窗口（每分钟 1 winner） | v1 每组 n | v2 每组 n |
|---|---:|---:|
| 24h | 360 | 240 |
| 48h | 720 | 480 |
| 72h | 1,080 | 720 |

部署起算并排除首 60 分钟后约 230/470/710。总体 p95 可做，细分 p95 未必；按实际有效 n 判定，不按经过时长。

**fixture 可测性说明**：为覆盖“四字节顺序判定 + 全拒绝回退 D”，建议把该有界逻辑也做成纯函数（如 `pickAbcdCutV2FromBytes(bytes: readonly number[]): AbcdCut`），调用者只负责一次 RNG；分布与回退规则不变。

## 4. 环境与构建契约

| Build 环境变量 `ABCD_EXPERIMENT` | Worker var | inline 行为 |
|---|---|---|
| `"1"` | `"1"` | 原四组、原映射、`inline-v1` |
| `"2"`（原始精确值） | `"2"` | 新六组、`inline-v2` |
| 缺失 / `""` / `"0"` / 其他 | `""` | off |
| 任意合法版本 + `INGEST_MODE=queue` | 可透传 | 运行时无实验 |

兼容细节：现有构建脚本先 `.trim()`，所以输入 `" 1 "` 今天会启用 v1；保留该旧特例。**仅原始精确 `"2"` 启用 v2**，`" 2 "` 保持 off（避免空格误开漏索引实验）。构建日志输出 `abcd experiment: 1|2|off`；生成配置与根配置写同一规范化值；`wrangler.local-qa.jsonc` 继续 `"0"`。

不采用“`=1` 静默切六组”：避免仅升级代码就自动批准漏索引行为。切换必须由 owner 修改测试项目 Build 环境变量并重新部署；仅改面板 runtime var 会被下一次生成配置覆盖。

## 5. 代码变更图（修订）

| 位置 | 变更边界 |
|---|---|
| `src/abcd-experiment.ts`、`src/index.ts`、`src/rss.ts`、`scripts/cloudflare-build.mjs` | 保留六组语义、版本选择、两处失败持久化判断和索引开关。factory 部署入口仍是 `src/index.ts`，**不导入 QA 模块，不读取故障注入变量**。默认导出的 `fetch`/`scheduled`/`queue` 形状不变；`scheduled` 仍以三个原参数返回具名 handler 的 Promise，不加 timer、额外异步跳转或新的 span 上下文。 |
| `src/index.ts` 的实验抽样点 | 增加一个窄测试接缝：将**现有 scheduled 函数体**提取为具名 handler，允许 QA 入口传入可选的 `drawCutBytes(length)`；factory 部署入口未注入时走原 `crypto.getRandomValues`。只在实验启用、inline 且赢 gate 后调用它。QA 替换的是**输入字节**，不是 picker 或分支结果，因而实际运行 v1/v2 picker。off/queue/gate loser 零调用。 |
| `scripts/qa/abcd-worker.ts`（新，仅本地入口） | 转发真实 `fetch` 和 `scheduled`；组装受控字节源、真实 D1 的记录/故障代理、可观测的 `ctx.tracing` 和 `waitUntil`。另提供**仅本地入口**的固定操作：重置/播种测试数据、读有界快照、执行修复 reset、直接探测 `safeSyncRss` 的返回值。没有任意 SQL 或任意 URL 接口。包装 `ctx.waitUntil(p)` 时以真实 ctx 为 receiver 转交同一 promise；不展开原生 ctx、不替换 event/bindings/UUID/lease 条件。 |
| `scripts/qa/abcd-async.mjs`（新）、`package.json` | `qa:abcd:async` = `node scripts/qa/abcd-async.mjs`。脚本负责前台生命周期、Node HTTP fixture、逐轮 cron 调度、断言和证据落盘；`--suite repair` 只跑修复演练。`scripts/qa/run.mjs` **不改**。 |
| `scripts/qa/tsconfig.abcd.json`（新） | 独立 typecheck QA 入口（仓库根 `tsconfig` 只覆盖 `src/**/*.ts`，`node --check` 不能检查 TS）。命令为 `npx tsc -p scripts/qa/tsconfig.abcd.json --noEmit`。 |
| `scripts/qa/fixtures/`、两份设计文档 | 保留原同步 fixture，补齐有界字节序列及版本边界。发布修订稿时同步 `docs/2026-12-04-abcd-v2-experiment.md` 与 `.omo/plans/2026-12-04-abcd-v2-experiment.md`；以 `cmp` 核对内容，不强制纳入被忽略的 `.omo/` 文件。 |

**本地 hook 清单。** `ABCD_FORCE_CUT`、`QA_FAIL_D1_MATCH`、`QA_D1_LOG`、逐轮 `cron` 是 **QA 入口的每轮参数名**，由 harness 发给本地入口，**不加入 factory 部署 `Env`**。`QA_FIXTURE_ORIGIN` 与一次性 `QA_RUN_TOKEN` 才是临时 QA 配置的 vars，用于读取本轮参数、交付证据及鉴别本地控制请求。`RSS_URL`、`INGEST_MODE`、`ABCD_EXPERIMENT` 沿用原 var；QA 入口按轮构造传给真实 handler 的 env，不修改持久配置。构建生成器继续显式列举 factory 部署 vars；生成测试向宿主注入上述名字，断言 factory 根配置、生成配置和部署产物均不含测试 hook、控制路由或 QA 入口。**不是靠约定“不在 factory 环境设置这个变量”来隔离。**

## 6. D_no_fts 正确性与修复

**选择：仅此 cut 跳过即时索引与配套 pre-mark/restore，不动后台策略。**

- posts `INSERT OR IGNORE`、`meta.changes`、`inserted`、`insertedPosts` 原样；跳过 `insertedForIndex` 准备，不调用 `indexPostsForSearch`，不生成 bigram 输入，不发 trigram/bigram SQL。
- `preMarkSearchIncomplete = !skipSearchIndex && 原判定`；不向 posts batch 追加 `complete=0`，也不向成功状态 batch 追加 `complete=1`；`persistSyncSuccess(env,strategy,undefined)` 仍执行。
- `indexFailureCount=0`，不制造错误/retry/错误日志；真实 fetch/posts/状态失败仍走 D 原路径。
- D_no_fts 的即时同步不写 `search_index_state`，也不强制置 1；后台链、预算、孤儿清理、prune 删除 FTS 行照常。省下的一次调用不兑换额外后台额度。
- 名字含义是“不为本轮新帖做即时索引”，不是“禁止本次调用接触所有 FTS 表”。

**拒绝的替代方案**

- 保留 pre-mark：会把本轮故意省掉的工作转嫁给后续 D/D_no_fts，差值失真。
- 全局关 backfill：改变 D，也会遮住真实索引故障。

**代价**：窗口内 `complete=1` 可能为假，搜索静默漏新帖；仅限独立 factory 测试库，不得用于生产。测得成本包含 pre-mark/restore 的 SQL 准备与处理，不能声称只分离出分词 CPU。

**修复是开测前置承诺**（部署前的本地 repair 验收见 §8.4；本节描述 factory 测试库停测后的同库修复，两者共用同一判定）

1. 启用前确认测试账号/D1 ID、首同步完成、`complete=1`、无在途回填/索引错误；部署 v2 **之前**记录 `H0=COALESCE(MAX(posts.id),0)`、当前 `last_post_id`、UTC 时间与库 ID（不在 Worker 增读写）。
2. 停测/中止：先切 off 并重新部署，确认无 v2 winner、旧 invocation 与 `waitUntil` 结束，记录结束高水位 `H1`。在无在途 pre-mark/restore、无其他维修者的受控时点，owner 仅对测试库 `id=1` 一次原子设置 `last_post_id=H0, complete=0, updated_at=now`，核对影响一行。若 `H0` 之前存在真实未决故障，不得把游标前移越过它。
3. 用原 inline cron 修复：`backfillSearchIndexes` 按 `id > last_post_id` 前进，每轮最多 20 帖，允许对窗口内已索引帖子幂等重建。factory 修复期间 inline cron 仍可能插入新帖，且只有游标之后没有帖子时才置 `complete=1`，因此不要求固定轮数或固定 `MAX(id)`；按实际待回填量 `(H1-H0)` 与每轮 20 帖计算并记录有界轮次，超限即停并记为 FAIL/BLOCKED。等待 `complete=1`；分有界 ID 页验证 `(H0,H1]` 中仍存在的帖子在两张 FTS 表均有 rowid、缺失数为零；再为每个选定搜索词选一个确实匹配的目标缺口帖，验证**目标 GUID 修复前不在结果中、修复后出现在结果中**（允许其他帖子同时匹配，不要求结果集为空或恰等于固定集合）。`GET /api/posts` 需要登录用户（`src/index.ts:173-174`）：搜索使用 owner 提供的测试账号会话，显式带 `Cookie: session=...`，会话值不写入证据。禁止全库 COUNT/重建；未通过不关单、不开始下一轮实验。

## 7. 观测与分析计划

只沿用 root 三属性；不加新属性/span/逐帖日志。`cut=D` 不保证实际发生索引；实际是否走 FTS 用已有子 span 与本地 SQL 轨迹核对。不用 `path=D` 表示成功（该标记早于 sync），平台 `outcome=ok` 也不能排除被捕获的业务失败。

**Axiom 口径**（数据集 `nodeseek-rss-reader-factory-traces`）：

- 第一步锁定 Worker 与新部署完整版本 ID，固定窗口 `[部署时刻+60min, 结束时刻)`；
- 先做覆盖表（`n`、`cpu_missing`、失败/`exceededCpu`），再做 CPU 表；
- 子 span 先按 root `trace_id` 汇总再按 cut，避免 root CPU 按子 span 重复计权；
- 检查每分钟 winner 数、六组占比、缺属性、fetch 重试、后台回填；未标 cut 的 gate loser 不入组；gate fail-open 重复 winner 的分钟隔离；缺 cut 的终止不能一概当 loser，按部署核对未知归组与 `exceededCpu`；
- 预注册：24h 覆盖与安全检查，48h 主报告，有效 n 不足时按事先规则延至 72h，不因“刚好显著”早停；部署首 60 分钟单列并给敏感性结果，不按 CPU 大小挑异常值；
- 按 UTC 小时复算组均值，检查昼夜、fetch 重试、实际新帖、通知、prune/cleanup 是否偏向一组；v2 完整插帖机会是 `2/6`、v1 是 `1/4`，不得用旧 C/D 均值代替同期对照。

**测量边界（Oracle 评估补充）**

- C/C2 不插帖，后续 winner 看到的积压取决于先前 cut；`D − D_no_fts` 是该随机策略下**每 winner 的即时索引路径增量**，不是每帖 tokenizer 成本。
- 保留无新帖轮、fallback、重试、实际插帖量与回填的分层说明；缺 cut 的终止与截断若偏向某组，按本节只作描述，不用成功样本解释 CPU 因果差值。

**结论门槛**

- 两侧均 `n≥30` 才报告均值推断；均 `n≥100` 才报告 p95。
- 对 `mean(C)−mean(C2)`、`mean(D)−mean(D_no_fts)` 报告毫秒差、按 UTC 小时成块重抽样的 95% 区间、`CPU>10ms` 比例；足够样本的 p95 差称为“两组尾部分位数之差”。
- 区间下界 `>0` 且结构证据符合 §2 才记“检出正增量”；跨零记“未检出”，不记“成本为零”；上界 `<0` 或结构证据矛盾则归因不通过并查负载/路径。
- 无新帖轮保留在每-winner 主估计内；无可靠分母或子组样本不足，不推算每帖成本。
- 若正常 D 出现真实索引失败/回填，保留其恢复行为并在首个可证实故障前停止干净窗口；平台 CPU 终止是结果而非普通缺失；不均衡截断或无法解释的业务失败时只发描述统计。

## 8. 可执行 QA 与验收

### 8.0 P0 派发 spike（实施门槛，必须先行）

Oracle 评估确认：Wrangler 4.85 的 `Worker.scheduled` 可能查找代理 Worker 而非用户 Worker；`typeof scheduled === "function"`、`ready`、甚至用户 Worker `/health` 成功，**都不能证明 scheduled 实际到达 QA 入口**。因此以下 spike 通过前，不实现整套 harness：

1. 用明确的非代理 Worker 名、临时 `$P`、真实迁移启动 `unstable_startWorker`；QA `scheduled` 回显实际 `cron` 与 `scheduledTime`。
2. 通过 `waitUntil` 登记一个**由父进程控制放行**的延迟任务：任务 GET loopback fixture、写可读回的 D1 标记；外层 drain 后 POST 同轮 receipt；父进程**先登记 waiter**，收件处理器校验 token/roundId/唯一性后独立 ACK。
3. **派发对象断言**：必须证明 `worker.scheduled(...)` 进入的是**用户 Worker 的真实 scheduled handler**，而不是仅返回 Promise、`ready` 或健康检查成功；`ready`、`typeof scheduled`、`/health`、HTTP 200、仅有 `scheduled()` 返回值均不构成通过证据。
4. **回读时点断言**：同一 `$P` 必须在 Worker 运行期间、每轮之间、`dispose()` 前后规定时点均可正确回读；不能只验证“某次 D1 marker 存在”。
5. **生命周期断言**：`dispose()` 验收拆为 Worker promise 结束、fixture server/socket 关闭、任何 spike 派生子进程退出；不能只检查主进程返回。
6. 记录 dispatch resolve 相对“任务放行 / receipt 收件 / ACK”的顺序、真实 `outcome`；核对 D1 标记与两张 FTS 表可用。
7. **失败条件**（任一即 BLOCKED，不进入实现）：找不到命名 Worker、未进 handler、缺 receipt、读不到同库标记、loopback GET/POST 无法从 Worker 内部验证、`dispose` 留下进程或资源。
8. **时限与放行**：1–4 小时 bounded investigation，超时即 BLOCKED，不扩大 scope；“通过” = spike 证据记录完毕且 owner 明确接受 PASS，否则 BLOCKED。
9. **产物**：spike 先作为 throwaway 运行，不提交一次性探针；保留脱敏命令、版本、配置摘要、receipt、D1 回读与 teardown 证据。只有证明可稳定派发且后续 harness 需要复用该适配器时，才把最小可复现适配器纳入 QA 工具。
10. 若失败，回退为 **owner 前台启动**的 `wrangler dev --test-scheduled`，使用同一临时 QA 配置与 `$P`，以正确编码的 `/__scheduled?cron=...` 做同一 spike；证据改为“触发请求结果 + 同轮 receipt + D1 回读”，HTTP 200 不冒充原生 outcome；§8.1 与 §10 的放行方式同步更新。

**P0 实测结果（2026-12-04，wrangler 4.85.0）**

- **主路径不可用**：`unstable_startWorker()` 返回的 `worker.scheduled()` 抛 `TypeError: "abcd-p0-spike" worker not found`；Miniflare 只注册了 ProxyWorker，`worker.fetch("/health")` 正常但 scheduled 不进入用户 Worker。证据 `/tmp/abcd-p0-primary-fail.json`（ready → caught → disposed）。
- **第一轮 synthetic 机制 PASS**：`/__scheduled` 进入 synthetic scheduled handler，时间序 `wait → release → rss → receipt → ack → dispatch`；D1 marker、两张 FTS 表、`dispose` 干净。证据 `/tmp/abcd-p0-2026-12-04T15-42-19-526Z-LBSdXu/evidence.json`。该轮只证明派发机制，不构成最终 P0。
- **第二轮真实入口 PASS**：wrapper 导入真实 `src/index.ts`，同一 `startWorker({dev:{testScheduled:true, server:{hostname:"127.0.0.1",port:0}}})` + `/__scheduled`；两轮串行，轮间清 gate。证据：开跑前 posts=0；R1 后 posts=1、marker/lastSyncAt 可读；清 gate 后 R2 posts=2；两轮 receipt/ACK 在 dispatch 前；`dispose` 后 CLI 读回 marker 与 schema（`posts_search_trigram`、`posts_search_bigrams`、`idx_read_states_post_id`）；无 workerd/端口残留。真实 handler 每轮约 22–23s（含 21–24s RSS 等待）。证据 `/tmp/abcd-p0real-2026-12-04T15-59-53-194Z-uC0FNX/evidence.json`。
- **迁移工具坑**：`wrangler d1 migrations apply` 在应用完成后挂起（60/120s 超时仍不退出）；`d1 execute --file` 同样挂起；`d1 execute --command` 正常退出。P0 改为逐文件读取 `migrations/*.sql` 内容经 `--command` 执行（13/13），并在 SQL 前加一个空格，避免以 `--` 开头的注释被 yargs 当作参数。迁移后需主动验证核心表、两张 FTS 表与 `idx_read_states_post_id`（state 2 种子需显式建该索引，0014 是 ledger-only）。
- **判定**：最终 P0 PASS（真实 handler、两轮、轮间/销毁前后回读、D1/FTS/schema、清理）。`worker.scheduled` 路径 BLOCKED，harness 禁止使用；唯一派发路径为 `startWorker + testScheduled + /__scheduled`。该机制是 owner 前台 `wrangler dev --test-scheduled` 的进程内等价路径（同一 dev middleware），待 owner 接受机制偏差后实现完整 harness。

### 8.1 入口、隔离与完成屏障

spike 通过后，从仓库根目录执行：

```bash
npm run qa:fixtures
npm run qa:abcd:async
npm run qa:abcd:async -- --suite repair
```

默认命令含全部场景和 repair；第三条是独立复现命令，不是要求全套跑两遍。运行器使用仓库锁定的 Wrangler 4.85.0，不安装包。依据为 [Cloudflare Workers SDK / Wrangler](https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler) 及已核实的本地 API，不使用没有 `scheduled` 的 `unstable_dev`。

| 阶段 | 可执行契约 |
|---|---|
| 初始化 | `mkdtemp` 创建私有 `$RUN`，`$P=$RUN/persist`。从 `wrangler.local-qa.jsonc` 产生 `$CFG=$RUN/wrangler.qa.jsonc`：`main` 指向 QA 入口绝对路径，`migrations_dir` 指向仓库 migrations，保留同一 `DB` 名和本地 placeholder ID，无 remote 绑定、cron trigger 或真实凭据。**不要用 `wrangler d1 migrations apply`（P0 实测应用完成后挂起）或 `d1 execute --file`（同样挂起）**；改为逐文件读取仓库 `migrations/*.sql`，用 `npx --no-install wrangler d1 execute ... --command " <sql>"` 执行（前导空格避免 `--` 注释被当作参数）。任一迁移失败即停，不降级为 `node:sqlite`。迁移后主动查询核心表（`posts`/`users`/`sync_state`/`search_index_state`）、两张 FTS 表与 `idx_read_states_post_id`；state 2 种子必须显式建该索引（0014 是 ledger-only）。 |
| 启动 | Node HTTP fixture 绑定 `127.0.0.1:0`；进程内 `unstable_startWorker({config:$CFG, dev:{remote:false,persist:$P,watch:false,liveReload:false,testScheduled:true,server:{hostname:"127.0.0.1",port:0}}})`。不得依赖固定 8787；从实际启动结果取端口。等待 `ready` 后通过 `worker.fetch` 验 `/health`、本地数据库种子和两个 FTS 表可按 rowid 读取。整套复用一个 Worker；普通用例间重置已知 fixture 行，repair 的各轮**不重置库**。 |
| 逐轮触发 | 父进程**先**登记唯一 `roundId`、feed、版本、**逐轮 cron** 及预期 cut，再 `await worker.fetch("http://<worker-name>/__scheduled?cron=" + encodeURIComponent(cron))`（依赖 `dev.testScheduled:true`），核对 HTTP 200 且 body 为 `Ran scheduled event`；receipt 必须记录**实际收到的 cron、role 与 scheduledTime（观测值，不做固定断言）**。**禁止使用 `worker.scheduled()`**（P0 实测 `worker not found`）。sync 用例用 `*/1 * * * *`；Queue maintenance 用例必须用 `0-59 * * * *`（`resolveCronRole` 只把该文本映射为 `maintenance`）。下一轮必须等本轮 receipt 落盘；不并发触发。 |
| `waitUntil` 屏障 | **不假设** `worker.scheduled()` 返回等于后台完成。本地入口代理 `ctx.waitUntil(p)`：把同一个 promise 以真实 ctx 为 receiver 转交并纳入本轮集合；真实 handler 返回后逐批等待集合全部 settled，包括等待期间追加的项；**发送 receipt 的 Promise 不加入它自己正在 drain 的集合**。最后把 `roundId`、cron/role、各项完成/拒绝、SQL 序列及 marker 一次 POST 给父进程；父进程必须在派发前已登记 waiter，HTTP 收件处理器校验 token/roundId/唯一性后独立 ACK，不能等 dispatch 才 ACK。父进程必须同时收到 dispatch 结果和同 ID receipt。任何拒绝、缺件、重复件、序号断裂均失败。没有后台工作的 A 不以“lease 不存在”冒充完成证明。 |
| 超时与清理 | 启动和迁移各限 60 秒，每轮含 receipt 限 90 秒，正常首抓/重试保留真实 `21–24 s` 等待（`src/rss.ts:293`）。repair 预计 2–4 分钟；全套预计 15–30 分钟，硬限 40 分钟。超时不只 `Promise.race` 后继续跑：停止派发、非零退出。正常、异常、`SIGINT/SIGTERM` 共用幂等 `finally`，`await worker.dispose()`、关 fixture server 和 socket、终止本轮 CLI 子进程。清理断言必须覆盖：worker promise 结束、fixture server 与实际 dev 端口不再可连接、fixture socket 关闭、派生 PID 全部退出、`$RUN`/临时配置/token/持久目录删除；清理超过 10 秒由前台 watchdog 以非零退出并保留脱敏 teardown 状态。**不能只用全局 `pgrep workerd` 作为清理证据**（可能匹配 owner 其他进程）。**不后台启动 `wrangler dev`，不复用 owner 的开发库。** |

### 8.2 确定性输入、故障与证据

**cut 与 cron。** v1 精确接受 `A/B/C/D`，分别提供字节 `0/1/2/3`；v2 精确接受 `A/B/C2/C/D/D_no_fts`，分别提供首字节 `0..5`，其余三字节填零。活动实验中非法名称、额外空格、v1 传 C2 等，均在派发前以配置错误终止，不默默随机、不映射为 D。off、queue、gate loser 用例故意带合法 force 值，但注入的 draw 是“计数后抛错”探针，必须调用 **0** 次；活动 winner 必须调用一次，长度分别为 1、4。只监测这个抽样点，不把 RSS 延迟或 lease token 生成误算为实验抽样。cron 逐轮传入，不由 harness 全局固定；receipt 校验实际 cron/role。

**时间与采样。** `/__scheduled` 不注入固定 `scheduledTime`；receipt 记录实际值，但测试不得对其做固定毫秒断言。`src/inline-gate.ts:20` 的 minute gate 实际取 `Date.now()`；不用全局假钟。每个独立 winner 轮在上一轮 receipt 后，仅通过 QA 控制操作删 `sync_state.last_inline_tick_minute`，并确认本轮 gate 写成功；loser 用例在临近 dispatch 时播种当前实际 UTC 分钟，并比较**播种分钟与 gate 实际绑定值**：仅当两者不同才作废并重试一次；同分钟异常绝不能重试成绿。控制 SQL 不进业务 op 序列。种子固定 `first_sync_done=1`、有效 `idx_read_states_post_id`（state 2 需显式创建）与 `db_prune_index_state=2`、`complete=1`、`last_cleanup_at` 为运行时当前时间、无 lease、无孤儿标记、小库低于阈值、零订阅；首同步反例单独删 `first_sync_done`。`isPruneWindow()` 也读实钟：若套件时限与 UTC 23:30–00:00 重叠，结果为 **BLOCKED**（非 PASS），提示窗口后重跑；不得用伪造 `scheduledTime` 绕过。对照轮在 **QA isolate 内串行**固定 `Math.random` 为同一值并在后台 drain 后 `finally` 恢复；单轮内不得并发执行其他业务控制请求；不替换 `Date.now`、timer 或全局 crypto。另跑一次命中 timing 写的对照。业务时间戳和实际毫秒耗时不做字节相等断言。

**RSS。** 选择 Node `http` fixture，不依赖 `dev.outboundService` 的未核实回调签名。每轮 `RSS_URL=http://127.0.0.1:<port>/rss/<roundId>`；只接受该轮 GET，按序返回 `[200]`、`[503,200]` 或 `[503,503]`。200 为 `application/rss+xml; charset=utf-8`、有效 channel/item；常规 item 提供确定的 GUID/title/link/正文。**fallback 用例**必须包含一个 GUID/ID 文本、link、title **三者都缺失或为空**的 item（`cheapGuid` 依次回退 GUID/ID、link、title，仅省略 `<guid>` 不会触发 fallback），同轮保留有效候选；断言无效 item 被过滤，且 C 与 C2 都记录有效候选的前置完整解析计数。503 为固定短文本。响应均 `Cache-Control: no-store`，但真实 fetch 带 `cf.cacheTtl:60`，因此父进程必须核对 origin 实际收到的尝试序列，不信最终成功或客户端缓存。启动时从**用户 Worker 内部**做一次 GET 与 POST 可达性自检；失败先验证锁定版 `dev.outboundService` 的实际参数/返回类型，再用同一适配器处理 fixture GET 与 receipt POST；`mockFetch` 仅在 spike 验证可解析 undici 接口后使用；否则由 owner 提供受控代理或记 BLOCKED，不回落公网 RSS。

**D1。** `QA_D1_LOG=1` 仅让 QA 入口包裹本轮 `env.DB`；`prepare(sql)` 保存模板，`bind(...)` 返回独立 wrapper 保存绑定与原 statement；`first/all/run/raw/batch` 以原对象为 receiver 转调，batch 一次解包整个数组、一次调用真实 DB、原样返回每项（尤其 `changes`、`last_row_id`、`size_after`）。记录 `roundId`、递增 `opId`、操作、SQL 模板、batch 内各模板/行数与 `meta.changes`、异常；保留 `sync_state` 键及 lease token 的**轮内别名**以区分领取、刷新、释放；不记录正文、凭据、原始 token。matcher 按 SQL 关键字、空白、括号及表名边界规范化，区分 `posts` 与 `posts_search_*`；分别统计“匹配”和“已注错”，matcher 失效时负例不得判绿。`QA_FAIL_D1_MATCH` 只接受下表枚举，未设不注错，未知值直接失败：

| 值 | 精确触发点 |
|---|---|
| `dedupe-once` | 本轮第一次执行规范化 SQL 前缀 `SELECT guid FROM posts WHERE guid IN (` 的 `all()` 前抛普通非 quota 错。 |
| `fts-once` | 本轮第一次执行含 `INSERT INTO posts_search_trigram` 的索引 batch 时，在**整个 batch 提交前**抛错；之前的 posts batch（含同批 pre-mark）已真实提交。这是“下一批未提交”的测试，不是批中途回滚测试。 |
| `posts-once` | 同理，对含 `INSERT OR IGNORE INTO posts` 的第一个 batch 在提交前抛错，用于验证 D_no_fts 的非 FTS 失败仍按 D 持久化。 |

预期触发时必须恰好一次；D_no_fts 装入 `fts-once` 的反例要求匹配 **0** 次。禁止泛用 SQL 正则、删表或破坏迁移来造故障。

**属性与释放顺序。** QA `ctx.tracing` getter 记录访问；活动场景返回结构化假 span，收集真实 `setAttribute` 的有序键值，无 span/未采样场景另测。off/queue/loser 的 getter 一读即失败。这样检验的是**业务注解调用**，不声称本地生成了 OTel 或平台选择了 root；真实 root 属性和版本隔离仍按 §7 在 factory Axiom 验证。对获得 prune lease 的轮，必须另验：后台写入成功、`releasePruneLease` 以相同 token 别名执行条件 DELETE 且 `changes=1`、这是最后一次 **lease 写**、receipt 后 `db_prune_lease` 行消失；若存在后台链，其最后一个业务 D1 操作应先于 release，完成 receipt 应晚于 release。release 本身吞错，不能只看“调用过”。

### 8.3 可执行场景矩阵

所有异步场景由 `npm run qa:abcd:async` 执行；每个场景输出 `PASS/FAIL + roundId + 证据路径`。捕获到的业务失败可能对应平台 `outcome=ok`，不能只看 dispatch 成功。不做 feed × 故障 × 版本的全笛卡尔积；每轮一份脱敏 receipt 足够，JSONL 由父进程事后展开，不为每个 D1 操作增加网络往返。

| 场景 | 通过条件 |
|---|---|
| P0 spike | **最终 PASS**：真实 `src/index.ts` wrapper + `startWorker({testScheduled:true, server:{hostname:"127.0.0.1",port:0}})` + `/__scheduled`；两轮串行，开跑前 posts=0、R1 后 posts=1、轮间清 gate、R2 后 posts=2；每轮 dispatch 200、receipt/ACK 先于 dispatch；轮间与 dispose 前后 D1 marker 可读；两张 FTS 表与 `idx_read_states_post_id` 存在；dispose 后无残留。`worker.scheduled` 路径 BLOCKED。 |
| 纯函数、构建 | 原 v1 mapping/严格 gate fixtures 不变；v2 穷举字节得到每组 42、拒绝 4，覆盖四字节顺序和全拒绝回退 D、版本非法值。`npm run typecheck`、`npm run qa:fixtures`、`npx tsc -p scripts/qa/tsconfig.abcd.json --noEmit`、`node --check scripts/qa/abcd-async.mjs`、`node --check scripts/cloudflare-build.mjs`、`npx --no-install wrangler deploy --dry-run --config wrangler.local-qa.jsonc` 全绿；dry-run **只证明打包**。用 stub 构建验证 `off/1/2` 和 QA hook/QA 入口/控制路由未泄漏到 factory 部署入口产物。 |
| Gate / 注解 | 测 off winner、v2 loser、queue 的 maintenance 路由（**cron 必须是 `0-59 * * * *`**，receipt 记录实际 cron/role，断言进入 maintenance、无 RSS、无实验 draw/span getter/marker）；各活动 cut 的 tag/cut/path 正确。A 仅 gate，无 lease；B 有 release；无 span/未采样不改变相同 cut 的 D1 和返回路径。 |
| v1 基线回放 | **同一构建**分别配置 `=1`、`=2`，从相同种子、feed、采样决策逐对强制 A、B、C、D。去除 tag 和测试控制记录，规范化时刻、耗时及随机 token（保留 token 轮内真实相等关系），比较有序操作、batch 内 SQL、关键绑定、changes、游标三元组、后台登记及释放顺序。独立结构锚点：A 只有 gate；B 有 lease 后重读与条件释放、无 RSS；C 已完整解析、无业务写；D 有真实 posts → FTS → 成功状态及后续链。它证明两代分支等价，**不是对旧提交逐字节回归的声明**；共用 handler 仍可能两边同错，必须有上述锚点。不需要旧 commit worktree。 |
| C2 / C | scheduler 层覆盖新帖、全已有、重复 GUID、fallback（三者全缺的 item + 有效候选），以及三种 fetch 序列和 `dedupe-once`。除 gate/lease 外不得有写，包括失败 attempt、sync_state、posts、FTS，不得启动后续通知或后台。另由本地 probe **await 真实 `safeSyncRss`**，以 `maxNewPosts=1` 和两个有效新候选验 cap：普通路径 C2 `fullParseCount=0`、C 为 1；fallback 两组保留前置解析实数并都记录有效候选的解析；失败 `ok=false`。 |
| D / D_no_fts | 同种子分别跑正常插帖、全已有、首同步、`posts-once`、全 503；比较 posts、通知相关 SQL、三游标值与 push_logs，D_no_fts 与 D 在同负载下相等，**不要求游标绝对不动**。正常有新帖的 D 有 pre-mark、FTS batch、restore；D_no_fts 三者均无，成功状态仍写。D 的 `fts-once` 必须留下帖子、索引错误和 `complete=0`；D_no_fts 同注入不应触发或留下伪错误。`complete=0` 的正向回填证据由 repair 轮提供。 |
| 修复演练 | `npm run qa:abcd:async -- --suite repair` 单独运行即可生成下述完整证据。只有 `complete=1` 而没有缺口对照和 API 命中，判失败。 |

### 8.4 同库修复演练

**命令：`npm run qa:abcd:async -- --suite repair`。** 使用 §8.1 初始化的一份新 `$P`，全程不切 D1 ID、不重启 Worker、不复制活动 SQLite 文件。**本节是部署前的本地验收，不是对 factory 测试库的操作**；owner 批准部署后的停测同库修复按 §6 执行，其验收条件见 §10 第 4 项（factory 用实际缺口帖与抽查词，不套用本节的固定轮数/`MAX(id)=H1`/精确结果集）。默认套件执行 repair 时也必须满足“新迁移、空 posts、`H0=0`”的初值（例如先跑 repair，再复用 Worker 做普通轮次）。运行中由 `worker.fetch` 调 QA 入口的固定快照/播种操作，使用**未包业务日志的原始 D1 binding** 和参数绑定；证据标记 `source=control`。若需要离线复核，在 `dispose()` 后、删除 `$P` 前执行 `npx --no-install wrangler d1 execute nodeseek-rss-reader --local --persist-to "$P" --config "$CFG" --json --command "<已展开的有界查询>"`。不在活跃 Worker 写库时开第二个 CLI 写者。

| 轮次 | 操作与必要证据 |
|---|---|
| 初值 | 新迁移、空 posts，设置 §8.2 种子及 singleton `last_post_id=0, complete=1`。读 `SELECT COALESCE(MAX(id),0) AS h FROM posts` 得 `H0=0`；验两张 FTS 表存在。 |
| 登录准备 | `/api/posts` 要求登录用户（`src/index.ts:173-174`）。在首次搜索前通过真实 `POST /api/auth/register` 创建无订阅的本地测试用户（固定 QA 用户名/密码仅用于临时 `$P`），从 `Set-Cookie` 提取 `session`；若仅因复用库导致用户名冲突，改用 `POST /api/auth/login`，不重置业务数据。修复前后共四次搜索（2 个词 × 修复前/修复后）都必须显式带 `Cookie: session=...`；会话值不得写入证据。 |
| R1：v2 `D_no_fts` | feed 仅含 U1、U2 两个不同 GUID，标题都含独特词 `蓝砂` 和 `石墨桥`。等 receipt。按 GUID 读回两个 posts ID；下方 SQL 应显示两帖均 `(0,0)`，`complete=1`。 |
| R2：v2 `D` | 清 gate 而不清业务状态；feed 含原 U1/U2 加新 GUID I1，I1 标题正文均不含两词。等 receipt，取 `H1=MAX(id)`。U1/U2 仍 `(0,0)`，I1 为 `(1,1)`；D 有 I1 的即时索引 batch，无 backfill 页查询。此时带登录 Cookie 的两个真实 API 查询均须 HTTP 200、无 `searchError`，且**均不得返回 U1 或 U2**（搜索缺口可见）。**准确结论**：lease 后快照 `complete=1` 时，普通 D 会即时索引 I1，但不会发现 U1/U2 的静默缺口；不是“D 从不回填”。这同时排除“D 根本没跑”和“D 顺手修好了洞”两种假阳性。 |
| 切 off / reset | 配置下一轮 `ABCD_EXPERIMENT="0"`、无 force，先不派发。确认 R2 receipt、lease 消失。为验游标越洞的反例，仅在这个本地库先把 `last_post_id` 推到已验证的 `H1`，点查确认缺口仍在（只证明“移动游标不是修复”）；随后执行契约中的原子 reset：`UPDATE search_index_state SET last_post_id=?, complete=0, updated_at=? WHERE id=1`，绑定 `H0`、当前 ISO 时间，要求 `changes=1`，并读回 `(H0,0)`。 |
| R3 起：off 的完整 inline 路径 | 始终提供 R2 相同 feed，无新帖，无 force。每轮清 gate、真实 `worker.scheduled`、等待 receipt 后读 `last_post_id,complete`。回填按 `id > H0` 取到全部 3 帖（含已索引的 I1），正常应为：**一轮非空页 → `(H1,0)`；下一轮空页条件更新 `changes=1` → `(H1,1)`**。非空页必须有后台 FTS/游标 batch 及随后的 release，空页按原逻辑完成；不直接调用 `backfillSearchIndexes`。三帖设置最多 **3 轮**硬上限；到限未达 `complete=1` 即失败，不吞掉无解释的失败或跳过。off 每轮均无实验 draw/属性。 |
| 终验 | 下方查询精确枚举 3 个存活 GUID，全部 `(1,1)`，两类缺失数分别为零；固定 R2 到终验的 `(id,guid)` 三元映射与 `MAX(id)=H1`，验无删除、无额外新帖。再经真实 `worker.fetch` 携带同一登录 Cookie 调用 `GET /api/posts?q=蓝砂`、`GET /api/posts?q=石墨桥`（URL 编码）。两个响应在**修复前和修复后**都必须 HTTP 200、无 `searchError`；**修复前**两个查询均不得返回 U1 或 U2（搜索缺口可见）；**修复后**两个查询各自的结果 ID 集合都**恰为 `{U1, U2}`**、无重复且不含 I1。零订阅且 `push_logs` 不变仅证明本演练无推送副作用，不能证明有订阅时的幂等性。 |

**有界 SQL**：点查 FTS `rowid`，不读取 contentless 表正文，不对全表 `COUNT`。首轮用当前最大 ID 作上界，R2 以后冻结 `H1`。父进程从 `after=H0` 起以最后一行 ID 翻页，页长 20；本演练最多读两页（含空终页），少一个预期 GUID 也失败，避免“空集零缺失”。

```sql
SELECT p.id, p.guid,
       EXISTS(SELECT 1 FROM posts_search_trigram t WHERE t.rowid=p.id) AS has_tri,
       EXISTS(SELECT 1 FROM posts_search_bigrams b WHERE b.rowid=p.id) AS has_bi
FROM (
  SELECT id, guid FROM posts
  WHERE id > ? AND id <= ?
  ORDER BY id LIMIT 20
) AS p
ORDER BY p.id;
```

该 SQL 以 posts 驱动，**不查 FTS 孤儿**；不要据此宣称“无孤儿”。如需该结论，另加独立有界查询，不并入本演练的通过条件。

## 9. 风险、回滚与排除

**原有边界（不变）**

- **关开关只停止制造缺口，不修既有缺口。** 正常结束/提前中止/退回 v1：先 off + owner 重新部署、排空在途、完成 §6 修复，再决定是否设回 `1`。
- 中途停止时 posts 与已发生的通知保留；不删帖、不重放通知。高水位记录丢失、测试库身份不明、修复预算不可用时不得开测。
- 样本按 **测试账号 / Worker / 完整部署 ID / tag / UTC 窗口** 隔离；版本切换点、部署过渡、维修窗口、其他部署及 v1 数据不得拼入 v2；原始数据保留审计。
- cut 位置、选择权重或索引策略再变，应换 tag 并重新开始同代比较。
- 不改 main、生产配置、真实失败恢复、查询预算、lease 生命周期、通知契约；不新增迁移、表、状态键、KV/DO/R2、依赖、cron、队列任务、逐帖观测。

**QA 边界（修订）**

- **派发未证实不得实现整套 harness。** `worker.scheduled` 可能寻找代理 Worker；先做 §8.0 spike。spike 失败即 BLOCKED，回退 owner 前台 `--test-scheduled` 或更换方案，不把方法存在/`ready`/`/health` 当证据。
- **测试接缝泄漏。** factory 部署入口不接受 force、不提供控制路由、不安装 D1 代理。除生成物检查外，对 factory 部署入口 dry-run 产物核对无 `scripts/qa/abcd-worker`、无 QA 控制路径。发现泄漏则不得部署；不以“测试账号”豁免。
- **工具能力不足不是业务通过。** 若锁定版不能派发 scheduled、本地 FTS5 迁移失败、fixture 不可达或 receipt 超时，结果是 `BLOCKED/FAIL`，不是跳过或用同步 fixture 顶替。若必须使用 `/__scheduled` 排查，只能由 owner 前台启动，仍要求同一 receipt，不把 HTTP 200 当验收。
- **loopback 不是跨环境保证。** 必须从用户 Worker 内部验证 GET 与 POST；`cf.cacheTtl:60` 使“最终成功”不能证明实际尝试序列。失败先验证 `dev.outboundService` 实际签名，再考虑受控代理或 BLOCKED。
- **本地证据仅证明行为。** 代理、假 span、控制 SQL、强制随机值均不用于 CPU 比较；它们不改变 §6 线上高水位修复契约，也不替代 §7 的 Axiom 实测。
- **off 的可检验承诺。** 可以证明“零额外实验 RNG、span 访问、D1、网络和 QA 包装”，不能靠本地对照证明“零 CPU 纳秒”。

## 10. Owner 决策清单

原四项业务决定已确认，不重新讨论切点、权重、版本或漏索引策略。以下五项待 owner 确认：

1. **先验证本地派发，再实现完整 harness。** P0 已完成：真实 `src/index.ts` wrapper + `startWorker({testScheduled:true, server:{hostname:"127.0.0.1",port:0}})` + `/__scheduled`，两轮串行（开跑前 posts=0、R1 后 1、R2 后 2），轮间与 `dispose()` 前后同一 `$P` 可读，receipt/ACK 先于 dispatch，D1/FTS/索引/清理通过；`worker.scheduled()` 不可用。是否接受该 **P0 PASS 与唯一派发机制**（`/__scheduled`；`worker.scheduled` 禁用）后实现完整 harness？
2. **区分 factory 部署入口和本地 QA 入口。** 是否同意：`factory` 测试分支的部署入口 `src/index.ts` 包含已批准的 `C2`、`D_no_fts`、`skipSearchIndex` 和 v2 六切点业务改动，**也允许测试 Worker 带有唯一的可选接缝 `drawCutBytes(length)`**；部署入口不注入它，仍使用原 `crypto.getRandomValues`，只有本地 QA 入口能提供输入字节，且不替换 picker 或直接指定分支结果？强制选组、D1 故障代理、QA SQL 日志、逐轮 cron、控制路由、假 span、数据播种、receipt 和异步编排仅属于本地 workerd 的 `scripts/qa/abcd-worker.ts` 与 `scripts/qa/abcd-async.mjs`；除上述接缝外，不增加其他测试 hook，并检查 factory 的 `Env`、入口导入、根配置、生成配置及部署产物均不引入这些 QA 能力，而不是靠“不设置变量”来隔离。
3. **本地逐轮验收同时看派发、回执和业务结果。** 是否批准在 P0 获接受后，使用前台、有时限、可完整清理的 `unstable_startWorker`，在同一临时 QA 配置、同一 `$P` 和真实本地 D1 上串行验收；默认派发使用 `startWorker({dev:{testScheduled:true}})` + `/__scheduled`（P0 已证明，进程内、无分离式服务），只有该路径在锁定版再次不可用时才由 owner 前台运行 `wrangler dev --test-scheduled` 复做同一 spike。不得把 HTTP 200 写成原生 `scheduled` outcome，不复用 owner 开发库。每轮须取得派发结果、同一 `roundId` 的 receipt 和独立 ACK，并通过该场景的 D1 断言；对取得 lease 的轮次，须验证预期后台写入先于释放、以同一 token 条件 `DELETE` 且 `changes=1`、释放是最后一次 lease 写、receipt 后 lease 行已消失；未取得 lease 的轮次不能用“无 lease 行”代替完成证据，缺证据或断言失败即 `BLOCKED/FAIL`。
4. **兼容性按同构建回放，修复按两个环境分别验收。** 是否接受：同一构建的 v1/v2 使用相同种子、feed 和采样决策回放 A/B/C/D，比较规范化后的有序 D1 操作，并分别核对 A 仅 gate、B 领取并释放 lease 且不抓 RSS、C 完整解析但不做业务写、D 执行 posts → FTS → 成功状态及后续链；这证明既定业务结构保持，不宣称与旧提交逐字节相同？修复接受以下两套判据，互不替代：

   | 验收对象 | 通过条件 |
   |---|---|
   | **部署前：本地临时 `$P`** | `--suite repair` 使用固定 U1/U2/I1，真实注册无订阅用户。切 off 并 reset 后最多 3 个回填轮次，终验 `complete=1`、`MAX(id)=H1`、三帖在两张 FTS 表均无缺失。两个词的修复前后查询均带同一登录 Cookie、返回 HTTP 200 且无 `searchError`；修复前均不返回 U1/U2，修复后各自恰为 `{U1,U2}`，无重复、不含 I1。 |
   | **部署后：factory 指定测试库** | 开测前确认测试账号、库 ID、责任人及无未决索引故障，记录 `H0`、`last_post_id`、`complete=1` 和 UTC 时间。停测由 owner 切 off 并重新部署，排空在途调用与 `waitUntil`，记录 `H1`，再在同库原子 reset 到 `last_post_id=H0, complete=0`，核对影响一行。按 `(H1-H0)` 和每轮最多 20 帖记录回填轮次上限，超限即 `FAIL/BLOCKED`；期间仍可进新帖，**不要求固定轮数或 `MAX(id)=H1`**。终验须达到 `complete=1`，并分页核对 `(H0,H1]` 内每个仍存活帖在两张 FTS 表均有 rowid；用 owner 的测试会话为每个抽查词核验一个确实匹配的目标缺口帖，其 GUID 修复前未命中、修复后命中，允许同时命中其他帖。两种环境均不将会话值写入证据。 |

   此处的结论只限于：lease 后快照为 `complete=1` 时，普通 D 会为本轮新帖即时建索引，但不会因此发现更早的静默缺口；不是“D 永不回填”。
5. **按顺序放行，factory 部署由 owner 单独决定并执行。** 是否同意按“两份设计同步并经 Momus 复审 → owner 确认本五项 → 本地 P0 → owner 明确接受 P0 证据 → 实现完整本地 harness → 本地 fixtures、异步矩阵及独立 `--suite repair` 验收 → owner 决定是否部署 factory 测试 Worker”的顺序推进？任一前置验收 `FAIL/BLOCKED`、临时进程/端口/持久目录/配置/token 未清理、QA 能力混入 factory 部署产物、测试库身份不明或证据缺失，均不得部署；若 owner 决定部署，窗口结束或中止后须执行第 4 项的 **factory 同库修复与终验**，这是部署后的义务，不是本地演练可以提前代签的结果。

**P0 结果确认（2026-12-04，待 owner 确认）**

- [ ] **是否接受** P0 最终证据与机制偏差：Wrangler 4.85.0 下 `worker.scheduled()` 不可用（`TypeError: "abcd-p0-spike" worker not found`，Miniflare 只注册 ProxyWorker）；本地 harness 唯一使用 `unstable_startWorker({dev:{testScheduled:true}})` + `worker.fetch("/__scheduled?cron=...")`；真实 `src/index.ts` 两轮 P0 已完成（posts 0→1→2、轮间与 dispose 前后同一 `$P` 回读、receipt/ACK 先于 dispatch、D1/FTS/索引/清理通过）；同时接受逐文件 `d1 execute --command` 代替会挂起的 `d1 migrations apply`/`d1 execute --file`。证据：`/tmp/abcd-p0-primary-fail.json`、`/tmp/abcd-p0-2026-12-04T15-42-19-526Z-LBSdXu/evidence.json`、`/tmp/abcd-p0real-2026-12-04T15-59-53-194Z-uC0FNX/evidence.json`。

**明确不批准**

- 不修改或合并到 `main`，不向生产账号部署，不改生产配置或生产 D1；agent 不触发 factory 部署。
- 不在 owner 接受 P0 PASS 前实现完整 harness；即使 P0 通过，完整 harness 也只在本地运行。
- 不把 QA force/fault/log/control 能力带入已部署的 factory 测试 Worker。允许存在未注入的 `drawCutBytes`，不等于允许通过请求或环境变量控制选组。
- 不把方法存在、`ready`、`/health`、HTTP 200、派发返回或单独一张 receipt 当成业务通过。
- 不静默降级为同步 fixture、公网 RSS、未验证代理或较弱断言；缺少真实派发、同轮回执或业务证据，就按 `BLOCKED/FAIL` 报告。
- 不借本批改动 Queue、迁移、真实失败恢复、查询预算、lease 生命周期或通知契约。

**隐含承诺（owner 需知情）**

- `drawCutBytes` 会作为极窄的 test-only seam 存在于 factory 部署入口路径；未注入时行为必须与现在一致。
- `D_no_fts` 可能在测试库造成短时搜索缺口；harness 或 repair 任一阻塞时，实验可能无法继续，且不得以“测试账号”为由跳过修复。

## 11. 参考实现

| 项目 | 借鉴点 |
|---|---|
| [Go `crypto/rand` `Int`](https://github.com/golang/go/blob/master/src/crypto/rand/util.go) | 对目标范围外的随机值拒绝重抽，而不是直接取模引入偏差；四字节上限与回退 D 为本实验自有策略 |
| [Kubernetes `component-base/featuregate`](https://github.com/kubernetes/kubernetes/tree/master/staging/src/k8s.io/component-base/featuregate) | 区分默认行为、显式启用与版本语义；仅借鉴控制原则，不引入框架，不因升级二进制改变已启用 v1 含义 |
| [Matrix Synapse `background_updates.py`](https://github.com/element-hq/synapse/blob/develop/synapse/storage/background_updates.py) | 长任务小批次、可恢复进度；本设计复用项目自身 `last_post_id` 与 cron，不引入任务表 |
| [Cloudflare Workers SDK / Wrangler](https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler) | 程序化本地 dev worker 与 scheduled 派发、本地 D1 迁移/查询命令行；仅作为本地 QA 工具链，不进入运行时/部署依赖 |

这些项目不是 Cloudflare D1 六切点实验的直接先例；切点正确性最终以本仓库 fallback 顺序、两张 FTS 表实测缺口、停测后游标修复演练为准。

## 12. 实施与批准状态

- owner 已确认原 §10 四项业务决定（六组/显式 v2、接受测试库短时漏索引并指定负责人、两项估计边界、窗口与证据规则）。
- Momus 第一轮拒审（文档须在 `.omo/plans/`）；第二轮 REJECT（异步 QA 与 repair 缺可执行入口）；第三轮 REJECT（逐轮 cron 未覆盖 maintenance；RSS fixture 无法触发缺 cheap GUID 的 fallback）；第四轮 REJECT（本地 repair 与 factory 修复环境/顺序冲突；修复前搜索断言矛盾）；第五轮 REJECT（把本地固定夹具条件套到持续摄入的 factory 库）；第六轮 REJECT（`/api/posts` 需要登录，repair 缺会话）。本稿已补：本地/ factory 两套验收；factory 有界轮次与全量/抽查判定；本地真实注册测试用户、修复前后四次搜索带 `Cookie: session=...` 且会话值不入证据；factory 搜索使用 owner 测试账号会话。
- 独立 Oracle 评估：**APPROVE WITH CHANGES**；P0 为 `worker.scheduled` 派发 spike，未通过前不实现整套 harness；本轮已加入 §8.0、receipt/ACK 顺序、loopback 实测、D1 matcher 规范化、repair 精确轮次与测量边界。
- 5 项 QA 放行项经独立 Oracle 复核：**APPROVE WITH WORDING CHANGES**；§10 已采用修订稿（派发/回读/生命周期断言、factory 业务改动 vs 唯一接缝 vs 本地 QA-only 边界、receipt+D1/lease、修复精确结论、门控顺序、明确不批准与隐含承诺）。
- **owner 纠正部署对象称谓（2026-12-04）**：此前“生产代码/生产入口/生产 Env/生产 bundle”实指 factory 测试分支与独立测试账号的测试 Worker；不存在生产代码改动或生产部署。§5、§9、§10、§11 已统一为「factory 部署入口 / 本地 QA 入口 / main 与生产账号（不在范围）」；Oracle 复核确认五项实质不变，仅改称谓。
- **实现与本地 QA 完成（2026-12-04）**：`npm run qa:abcd:async`（full）**9/9 PASS**，1,309,611ms；`npm run qa:abcd:async -- --suite repair` 独立 PASS；`npm run qa:fixtures` 231/231；`typecheck`/QA tsc/`node --check`/`git diff --check` 全 0。最终 summary `/tmp/abcd-qa-evidence-2026-12-04T21-16-42-022Z.json`；6 组全部 removed/portClosed，cleanup success，duplicates 空，无 token/active workerd。实现：`src/abcd-experiment.ts`、`src/index.ts`、`src/rss.ts`、`scripts/cloudflare-build.mjs`、`scripts/qa/*`、`package.json`。
- **复审**：Momus 最终 **[OKAY]**；Oracle 实现复审先 **CHANGES REQUIRED**（8 项）→ 第二轮 6 项 → 最终 **APPROVE WITH NOTES**（仅 signal 日志可复核性 note，无 blocker）。
- **P0 最终结果（2026-12-04）**：第一轮 synthetic 证明 `/__scheduled` middleware 可用；第二轮真实 `src/index.ts` 两轮 PASS（开跑前 posts=0、R1 后 1、R2 后 2；轮间清 gate；每轮 receipt/ACK 先于 dispatch；轮间与 dispose 前后同一 `$P` 回读；D1 marker、两张 FTS 表、`idx_read_states_post_id` 读回；无 workerd/端口残留）。`worker.scheduled()` 在 wrangler 4.85 BLOCKED（`worker not found`）。`d1 migrations apply`/`d1 execute --file` 挂起，改逐文件 `d1 execute --command`（13/13）。证据 `/tmp/abcd-p0-primary-fail.json`、`/tmp/abcd-p0-2026-12-04T15-42-19-526Z-LBSdXu/evidence.json`、`/tmp/abcd-p0real-2026-12-04T15-59-53-194Z-uC0FNX/evidence.json`；owner 已接受该机制偏差。
- **状态（2026-12-04）**：实现与本地 QA 完成；未提交、未部署、未改 `main`/生产账号。下一步仅由 owner 决定是否在 factory 测试账号部署；部署后按 §6 执行同库 repair。

**相对上一稿的差异**：新增 P0 派发 spike（含失败回退）；逐轮 cron 与 maintenance 用例；fallback item 契约；父进程先登记 waiter + 独立 ACK；QA 入口独立 typecheck；D1 matcher 边界与 batch 提交语义；repair 的准确结论与两轮回填预期；测量边界（每 winner 增量，不是每帖成本）。
