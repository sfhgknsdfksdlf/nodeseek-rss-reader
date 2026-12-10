# v3：B/C2 细分切点与 Queue 摄取测量设计

- 日期：2026-12-09
- 状态：**仅设计文档**。owner 已批准实施；本文不包含代码改动、构建、部署或提交。部署与 Queue 放行仍为 owner 单独决定。
- 适用分支：factory 测试分支 + 独立 Cloudflare 测试账号。`main` 与生产账号不在范围内。
- 上游设计：`docs/2026-12-04-abcd-v2-experiment.md`（inline-v2、P0 派发、修复演练）、`AGENTS.md`（D1 裁剪、Cron 角色、Queue 契约、CPU/D1 预算）。

## 1. 背景、目标、非目标与 owner 决策

### 1.1 背景

inline-v1 的实测给出四个粗粒度阶段：A 0.81 ms、B 3.99 ms、C 7.35 ms、D 12.84 ms（每 winner 均值，factory `9008341a`，样本 11,392 个 gate winner）。由此得到 A→B 3.18 ms、B→C 3.36 ms、C→D 5.49 ms。问题在于 B 和 C 内部仍混着多段工作：

- B 同时包含 cron 状态读取、运行时设置、库大小探测、新帖上限决策、租约领取、租约后快照、租约释放。无法判断 3.18 ms 花在读取、租约往返还是快照。
- C 之前的 C2 只把“完整解析”从 C 中拆出，但 C2 仍混着等待、抓取、解码、切块、cheap GUID、feed 内去重、查库去重、过滤与封顶。v2 的 `C − C2` 只能说明“完整解析、清洗、校验”这一段，无法定位 3.36 ms 的前缀分布。
- D 的 5.49 ms 同时包含 posts 写入、即时 FTS、成功/失败状态、通知、cleanup、prune、后台链与租约释放。v2 的 `D_no_fts` 只能估即时索引整条路径，且会人为制造索引缺口。

v1/v2 的数据已经指出两个方向：RSS 前缀仍占约 3.36 ms，写入与后续工作占约 5.49 ms。Queue 摄取把完整解析、清洗、入库和 FTS 移出 sync cron，是结构性方向；但在没有 Queue 生产者/消费者/通知/维护各角色的实测前，不能用 inline 的 D 直接替代 Queue 预算，也不能把“移动工作”误当成“成本消失”。

### 1.2 目标

1. 在 inline 模式定义 12 个顶层切点，用 16 个等概率 slot 选择，把 B、C2 前缀与 C 前缀拆到可归因的粒度。切点之间只在“终点”上不同，后续工作一律不执行。
2. 用嵌套 stage 属性记录每个角色内部的执行路径与最后阶段，作为“这一段有没有跑”的证据；stage 不是新切点，不参与 CPU 差值计算。
3. 在 queue 模式只做观测标记（`queue-v3`），不加切点、不做提前返回、不改变任何既有 Queue 行为；单独采集 producer、consumer、notify、maintenance 的阶段与角色数据。
4. 给出可执行的 inline 12 切点统计规则，以及 Queue `1 → 3 → 5` 帖/消息的分级验收规则，包含 48h/72h 与 24h/48h 窗口。
5. 给出实现文件地图、实施顺序、本地 QA 覆盖与证据要求。
6. 明确性能结论的边界：本文不承诺 10 ms 内完成，也不承诺 `p95 ≤ 8 ms`。

### 1.3 非目标

- 不修改 `main`，不向生产账号部署，不改生产配置或生产 D1。
- 不在本阶段切换 `INGEST_MODE=queue`；Queue 放行必须另行验收并由 owner 批准。
- 不新增 D1 迁移、表、状态键、KV/DO/R2、依赖或 cron 表达式。
- 不新增 per-post span、逐帖日志、逐帖 D1 查询或逐帖网络请求。
- 不引入全局 D1 Proxy 计量；不打开 `MEASURE_CRON`。
- 不改变通知契约、查询预算、租约生命周期、失败恢复语义或搜索索引契约。
- v3 不包含 `D_no_fts`；D 与 Queue 一律执行正常即时索引，不制造索引缺口。
- 不设计第二套切点、替代权重或“更均匀”的随机方案；编码与选择规则以本文为准。

### 1.4 owner 已批准事项

| 编号 | 决策 | 状态 |
|---|---|---|
| D1 | inline 12 个顶层切点、16 个 picker slot、`ABCD_EXPERIMENT` 原始精确 `"3"` | 已批准 |
| D2 | 4 字节抽取，使用 `bytes[3] & 15` 选 slot；不使用拒绝重抽，不引入取模偏差 | 已批准 |
| D3 | 保留 off、trim 后 `"1"`、原始精确 `"2"` 与旧映射；`" 3 "` 视为 off | 已批准 |
| D4 | `3 + inline` 使用 `inline-v3`；`3 + queue` 只做 `queue-v3` 观测，不切点、不短路 | 已批准 |
| D5 | 12 切点中 slots 0..10 各 1/16；slots 11..15 全部为 D，合计 5/16 | 已批准 |
| D6 | 所有 C 切点返回 C 兼容的合成成功；RSS 探测切点关闭 attempt 诊断写入与外侧 `persistSyncFailure` | 已批准 |
| D7 | 嵌套 stage 属性只复用现有 span 与计时，不新增 D1/网络/遍历 | 已批准 |
| D8 | Queue 保持既有契约，只加角色与阶段观测；不放行 Queue | 已批准 |
| D9 | Queue 分级顺序 `1 → 3 → 5`，1 帖/消息只作诊断，不作稳定默认 | 已批准 |
| D10 | 部署与 Queue 放行均 owner-only；构建与最终部署分开，不重复部署 | 已批准 |
| D11 | Queue 历史索引缺口接受，不执行 H0/H1 快照与 reset 修复 | 已批准 |
| D12 | 上游 503 单独统计，不混入 producer/consumer 失败归因 | 已批准 |

## 2. 12 个 inline 顶层切点

### 2.1 统一规则

- 切点在“终点”返回：到达终点后，后续工作一律不执行。
- 若本轮已取得 prune lease，提前返回仍必须走原有的 `finally` 释放路径；任何 cut 都不能跳过释放。
- A、B 家族是 scheduler 层切点，返回类型保持 `void`。
- C 家族（C2 的五个前缀切点、C2、C）返回与 C 同形状的合成成功对象，见 2.3。
- D 是完整路径，返回真实结果；失败也保留真实失败。
- 每个 gate winner 只抽一个 cut；cut 之外不改变业务分支、SQL 或通知语义。

### 2.2 切点表

| slot | cut | 精确终点 | 包含 | 排除 | 返回 | CPU 证据 | 概率 |
|---:|---|---|---|---|---|---|---:|
| 0 | `A` | 路由、分钟 gate 成功、采样与 tag 注解之后 | `cron_route` 路由、inline gate 领取、版本解析、cut 注解 | 任何 cron state 读取、lease、RSS | scheduler `void` | 基线；v1 A=0.81 ms 仅作参考 | 1/16 |
| 1 | `B_state_prelease` | `readCronState`、运行时设置、库大小探测、`decideMaxNewPosts` 完成后 | cron 状态与搜索完成标记、设置读取、`SELECT 1` 大小探测、新帖上限决策 | lease 领取、lease 后快照、RSS | scheduler `void` | `mean(B_state_prelease) − mean(A)` | 1/16 |
| 2 | `B_lease_acquire` | `acquirePruneLease` 成功并进入受保护 try 后立即返回 | lease 领取、原 `finally` 释放 | lease 后快照、RSS | scheduler `void` | `mean(B_lease_acquire) − mean(B_state_prelease)`，含争用与释放往返 | 1/16 |
| 3 | `B` | `readIndexStateAfterLease`、状态变化检查、快照采纳之后 | 完整 B，含 lease 后重读与条件释放 | RSS、通知、cleanup、prune | scheduler `void` | `mean(B) − mean(B_lease_acquire)`；v1 B=3.99 ms 仅参考 | 1/16 |
| 4 | `C2_fetch_decode` | `fetchRssXml` 返回可用 XML、策略与 attempt timings 之后 | 原始等待、首次抓取、响应体解码、失败重试等待与重试抓取 | 切块、GUID、去重、查库、解析、业务写 | C 兼容合成成功 | `wait_first/fetch_first/body_decode/wait_retry/fetch_retry`；`mean(C2_fetch_decode) − mean(B)` | 1/16 |
| 5 | `C2_split` | `splitItemChunks` 完成之后 | XML 切块 | cheap GUID、去重、查库、解析 | C 兼容合成成功 | `mean(C2_split) − mean(C2_fetch_decode)` | 1/16 |
| 6 | `C2_guid_extract` | cheap GUID 提取与 fallback 决策之后 | 逐 chunk 的 cheap GUID 与 fallback 判定 | fallback 整包解析、去重、查库、解析 | C 兼容合成成功 | `mean(C2_guid_extract) − mean(C2_split)`；fallback 用例用 bitmap 标记 `fallback_full` 未运行 | 1/16 |
| 7 | `C2_feed_dedupe` | 候选构造与 feed 内 GUID 去重之后 | 候选构造、feed 内去重；fallback 时保留查库前的整包解析 | 数据库存在性查询、过滤、封顶、完整候选解析 | C 兼容合成成功 | `mean(C2_feed_dedupe) − mean(C2_guid_extract)`；fallback 用例含 `fallback_full` | 1/16 |
| 8 | `C2_existing_query` | `queryExistingGuids` 返回全部 chunk 之后 | 分块 `IN` 查询现有 GUID | 过滤现有、`maxNewPosts` 封顶、完整解析 | C 兼容合成成功 | `mean(C2_existing_query) − mean(C2_feed_dedupe)` | 1/16 |
| 9 | `C2` | 过滤现有 GUID 并应用 `maxNewPosts` 之后 | 现有过滤、封顶 | 完整候选解析、业务写、通知 | C 兼容合成成功 | `mean(C2) − mean(C2_existing_query)`；C2 经验参考 6.31 ms 仅作参照 | 1/16 |
| 10 | `C` | 完整候选解析、清洗、文本提取、校验与既有告警之后，业务写入之前 | 候选解析及其子步骤 | posts、FTS、状态、通知、cleanup、prune | C 兼容合成成功 | `mean(C) − mean(C2)`；v1 C=7.35 ms 仅参考 | 1/16 |
| 11..15 | `D` | 完整 scheduler，含 `waitUntil` 链与最终 lease 释放 | posts 写入、即时 FTS、成功/失败状态、通知、cleanup、prune、后台链、释放 | 无，D 为完整路径 | 真实结果与真实失败 | `mean(D) − mean(C)`；v1 D=12.84 ms 仅参考 | 5/16 |

### 2.3 返回契约

**A、B 家族**：保持 `runScheduled` 的 `Promise<void>`。它们不产生 `SafeRssSyncResult`，因此不能把“返回 void”解释为“同步成功”。

**C 家族**：返回与既有 C 合成结果同形状的对象：

```ts
{
  ok: true,
  inserted: 0,
  insertedPosts: [],
  firstSync: false,
  indexFailureCount: 0,
  abcdCut: "<cut>",
  strategy: "<fetch strategy if any>",
  // 既有 timings 字段按实际发生值填写；未执行的数值为 0
}
```

规则：

- `strategy` 仅在已经发生抓取时填写；未抓取的切点不伪造策略。
- timings 只填实际发生的部分；未执行阶段填 0。数值为 0 不等于“该阶段已运行且耗时 0”，执行与否以 trace 的 execution bitmap 为准。
- 所有 RSS 探测切点（`C2_fetch_decode`、`C2_split`、`C2_guid_extract`、`C2_feed_dedupe`、`C2_existing_query`、`C2`、`C`）调用 `fetchRssXml` / `syncRss` 相关路径时关闭 attempt 诊断写入，并且不调用外侧 `persistSyncFailure`。
- 抓取失败时返回 `ok: false`，不得伪造合成成功，不得进入后续 scheduler 工作。
- 切点内部若发生真实业务异常，按失败返回并标注最后 stage；不得吞错。
- “零写”只指 RSS 业务写与诊断写。gate winner 的分钟 gate、A/B 的 lease 往返、失败前的必要状态读取不属于被禁止的写。

**D**：保持真实 `SafeRssSyncResult`、真实 `ok`、真实 `insertedPosts`、真实 `indexFailureCount`、真实失败持久化。v3 不为 D 增加提前返回，也不包含 `D_no_fts`。

### 2.4 切点解释边界

- 表中 CPU 证据是“相邻 cut 的每 winner 均值差”，不是每帖成本。C 家族不插帖，后续 winner 看到的积压由先前随机 cut 决定。
- `C2_fetch_decode` 包含原始 21–24 秒等待与重试；等待是 wall clock，不计入平台 CPU，但抓取与解码属于 CPU 前缀。
- `C2_guid_extract` 在 fallback 需要发生时结束，因此不支付 fallback 整包解析；该成本出现在 `C2_feed_dedupe`，并由 bitmap 区分。
- `C2_existing_query` 与 `C2` 之间只差“过滤现有 GUID + 应用 `maxNewPosts`”，不差数据库查询。
- `C` 与 `C2` 的差值才对应完整候选解析、sanitize、文本提取与校验；fallback feed 上两组都已支付整包解析，差值不测那一段。

## 3. 编码、版本与构建门

### 3.1 slot 映射

抽取一次 4 字节，使用 `bytes[3] & 15` 得到 slot。`0..15` 与 16 个 slot 一一对应，256 个可能值被 16 个 slot 各覆盖 16 次，因此没有拒绝、没有取模偏差。

| slot | cut |
|---:|---|
| 0 | `A` |
| 1 | `B_state_prelease` |
| 2 | `B_lease_acquire` |
| 3 | `B` |
| 4 | `C2_fetch_decode` |
| 5 | `C2_split` |
| 6 | `C2_guid_extract` |
| 7 | `C2_feed_dedupe` |
| 8 | `C2_existing_query` |
| 9 | `C2` |
| 10 | `C` |
| 11 | `D` |
| 12 | `D` |
| 13 | `D` |
| 14 | `D` |
| 15 | `D` |

概率：`A`、`B_state_prelease`、`B_lease_acquire`、`B`、五个 C2 前缀切点、`C2`、`C` 各 1/16（6.25%）；`D` 为 5/16（31.25%）。

实现要求：

- picker 必须是纯函数：输入 slot 或字节序列，输出 cut；穷举 256 个字节值可完全验证。
- 调用者只在 v3 inline 且赢下分钟 gate 后抽取一次 4 字节。
- 其余三个字节当前不参与选择；不得增加“重抽”或“二次判定”，否则改变概率。
- fixture 可以直接提供 `bytes[3]` 的目标值，但必须经过真实 picker。

### 3.2 版本解析

按以下顺序解析 `ABCD_EXPERIMENT`：

```text
raw === "3"                 -> "3"
raw === "2"                 -> "2"
(raw ?? "").trim() === "1"  -> "1"
否则                        -> off
```

顺序不可交换。由此得到：

- 原始精确 `"2"` 仍启用 v2，保持六切点与旧映射。
- trim 后 `"1"` 仍启用 v1；`" 1 "` 继续按 v1，保留旧特例。
- 原始精确 `"3"` 才启用 v3；`" 3 "` 不满足 `raw === "3"`，trim 后也不是 `"1"`，因此为 off。
- `" 2 "` 不满足 `raw === "2"`，trim 后不是 `"1"`，因此为 off，保持 v2 的既有行为。

模式组合：

| `INGEST_MODE` | `ABCD_EXPERIMENT` | 行为 | tag |
|---|---|---|---|
| inline | 原始 `"3"` | 12 切点、16 slot、合成/真实返回 | `inline-v3` |
| inline | 原始 `"2"` | v2 六切点、旧映射不变 | `inline-v2` |
| inline | trim 后 `"1"` | v1 四切点、旧映射不变 | `inline-v1` |
| inline | 缺失、空、`"0"`、其他、`" 3 "`、`" 2 "` | off，零实验开销 | 无 |
| queue | 原始 `"3"` | 只做 `queue-v3` 阶段观测；不抽 cut、不短路、不改变生产/消费 | `queue-v3` |
| queue | `"1"`、`"2"`、其他 | 与现状一致，运行时无实验 | 无 |

### 3.3 兼容性表

| 输入 | 是否实验 | 选择规则 | 返回语义 | 备注 |
|---|---|---|---|---|
| 缺失 / `""` / `"0"` / 未知值 | 否 | 不抽取 | 原路径 | 零额外 RNG、span、D1、网络 |
| `" 1 "` | v1 | `byte & 3` | 原 v1 | 旧空格特例保留 |
| `"1"` | v1 | `byte & 3` | 原 v1 | 不变 |
| 原始 `"2"` | v2 | `0..251 % 6`，`252..255` 重抽/回退 D | 原 v2 | 不变 |
| `" 2 "` | 否 | 不抽取 | 原路径 | 旧行为保留 |
| 原始 `"3"` + inline | v3 | `bytes[3] & 15` | 见第 2 节 | 新 |
| `" 3 "` + inline | 否 | 不抽取 | 原路径 | 空格不启用 |
| 原始 `"3"` + queue | 观测 | 不抽取 | 原 Queue 路径 | 只加 `queue-v3` 与 stage |
| `"1"`/`"2"` + queue | 否 | 不抽取 | 原 Queue 路径 | 与现状一致 |

### 3.4 构建门

- `scripts/cloudflare-build.mjs` 只对原始精确 `"3"` 写入 `"3"`；`"1"`/`"2"` 的既有判定保持。
- 构建日志输出 `abcd experiment: 3|2|1|off`，其中 `2` 与 `1` 的顺序不改变既有含义。
- 生成配置与根配置写同一规范化值；`wrangler.local-qa.jsonc` 继续 `"0"`。
- 不新增环境变量；不引入“改面板 runtime var 即可启用”的路径，启用必须由 owner 修改测试项目 Build 环境变量并重新部署。
- 构建与最终部署分开执行，不重复部署。

## 4. 嵌套 stage 字典、采集预算与失败语义

### 4.1 定位

stage 不是切点。它回答“某个角色内部走到了哪一步、最后停在哪一步”，不改变控制流，不提前返回，不新增业务查询。

固定属性（本设计命名，便于 QA 断言）：

| 属性 | 含义 | 规模 |
|---|---|---|
| `nd.abcd_stage_dict` | 字典版本，固定 `"v3"` | 常量 |
| `nd.abcd_stage_last` | 最后执行的 stage id | 一个短字符串 |
| `nd.abcd_stage_bitmap` | 按字典顺序编码的执行位图 | 固定长度十六进制串 |

- 位图只表示“是否执行”，不表示耗时；未执行与“执行了但数值为 0”由位图区分。
- 每个 invocation 只写这三个属性，不按帖子、订阅、渠道或渠道尝试追加属性。
- stage id 是本文列出的有界集合；新增 stage 必须升级字典版本，不得自由拼接字符串。

### 4.2 字典

#### B 家族

| stage | 语义 |
|---|---|
| `route` | 进入 scheduled 路由并解析 cron 角色 |
| `gate_win` | 赢下分钟 gate |
| `gate_duplicate` | 同分钟 gate 已被占用 |
| `gate_fail_open` | gate 的 D1 错误导致 fail-open |
| `state_read` | 读取 cron 状态 |
| `state_recovery` | 进入状态机恢复/验证分支 |
| `settings_read` | 读取运行时设置 |
| `size_probe` | `SELECT 1` + `meta.size_after` 大小探测 |
| `cap_decision` | 计算本轮新帖上限 |
| `lease_acquire` | 尝试领取 prune lease |
| `lease_contended` | lease 被占用或领取失败 |
| `postlease_snapshot` | lease 后重读状态与搜索完成标记 |
| `snapshot_changed` | lease 前后状态变化 |
| `finally_release` | 进入释放路径 |
| `release_direct` | 直接释放成功 |
| `release_delayed` | 后台链结束后释放 |
| `release_failed` | 释放失败或吞错 |
| `quota_blocked` | 日写配额或预算头寸阻止后续工作 |

#### C2 与 C 前缀

| stage | 语义 |
|---|---|
| `wait_first` | 首次抓取前的随机等待 |
| `fetch_first` | 首次 `rss` 策略抓取 |
| `body_decode` | 响应体解码与可用 XML 判定 |
| `wait_retry` | 失败后的重试等待 |
| `fetch_retry` | `browser` 策略重试 |
| `fetch_503` | 抓取失败为 503 的分类标记 |
| `split` | `splitItemChunks` |
| `guid_extract` | cheap GUID 提取与 fallback 判定 |
| `fallback_full` | fallback 下的查库前整包解析 |
| `feed_dedupe` | feed 内 GUID 去重与候选构造 |
| `existing_query` | 分块查询 `posts.guid` |
| `existing_filter` | 过滤已存在 GUID |
| `cap_select` | 应用 `maxNewPosts` |
| `candidate_parse` | 进入候选完整解析 |
| `field_parse` | 字段解析 |
| `html_sanitize` | HTML 清洗 |
| `text_extract` | 正文文本提取 |
| `guid_mismatch` | 解析后 GUID 不一致 |
| `invalid_candidate` | 候选无效被丢弃 |
| `retained_candidate` | 候选保留 |

说明：`field_parse`、`html_sanitize`、`text_extract`、`guid_mismatch`、`invalid_candidate`、`retained_candidate` 是 `candidate_parse` 的子步。纯同步子步只记录聚合计数或依赖本地 CPU profile，不产生逐帖 span。

#### D

| stage | 语义 |
|---|---|
| `posts_prepare_bind` | 组装 posts 语句与绑定 |
| `posts_batch` | 提交 `INSERT OR IGNORE INTO posts` batch |
| `posts_changes` | 读取 `meta.changes`，区分冲突与真实插入 |
| `fts_premark` | 在 posts batch 内写入 `complete=0` 预标记 |
| `fts_input_bigram` | 生成 bigram 输入 |
| `fts_sql_prepare` | 组装 FTS 语句 |
| `fts_batch` | 提交 trigram/bigram 索引 batch |
| `fts_error_record` | 记录索引错误 |
| `fts_retry_mark` | 标记 `complete=0` 等待重试 |
| `fts_restore` | 成功状态 batch 内恢复 `complete=1` |
| `sync_success` | 同步成功状态写 |
| `sync_failure` | 同步失败状态写 |
| `attempt_diagnostic` | 失败 attempt 诊断写 |

约束：

- `fts_premark` 属于 posts batch；`fts_restore` 属于成功状态 batch。不得把它们拆成“独立 SQL”再计一次假时间。
- `posts_changes` 必须区分冲突（`changes=0`）与真实插入，避免把幂等冲突误记为写入成本。
- D 与 Queue 正常执行即时索引；v3 没有跳过 FTS 的 D 变体。

#### 通知（D/Queue notify）

| stage | 语义 |
|---|---|
| `first_cursor_init` | 首同步初始化通知游标 |
| `notify_snapshot` | 读取通知快照 |
| `lease_acquire` | 领取 16 分钟通知租约 |
| `locked_snapshot` | 拿锁后重读快照 |
| `no_sub_or_caught_up` | 无订阅或已追平 |
| `posts_subs_read` | 读取帖子与订阅页 |
| `settings` | 读取通知设置 |
| `compile` | 编译订阅规则 |
| `match` | 匹配帖子与订阅 |
| `pushlog_dedupe` | `push_logs` 幂等检查 |
| `channel_send` | 发送邮件或 Telegram |
| `pushlog_write` | 写推送日志 |
| `cursor_commit` | 推进三元游标 |
| `lease_release` | 释放通知租约 |
| `budget_skip` | 预算不足跳过 |
| `external_failure` | 外部发送失败 |

计数维度：每渠道、每次尝试、每个匹配、每次跳过、预算结果、外部失败。禁止记录规则正文、收件人、chat id、游标身份或任何可还原用户内容的字段。

#### Queue 同步前台

| stage | 语义 |
|---|---|
| `prefix_budget` | 计算前缀查询预算 |
| `refresh_before_claim` | 领取前刷新 lease |
| `state_reread` | 状态重读 |
| `claim` | 0→1 原子领取 |
| `ddl` | 幂等 0014 DDL |
| `verify` | `sqlite_schema` + `PRAGMA index_info` 验证 |
| `state_commit` | 写回状态 |
| `cleanup_gate` | 判断清理闸门 |
| `cleanup_settings` | 读取清理设置 |
| `cleanup_read_states` | 删除过期已读 |
| `cleanup_push_logs` | 删除过期推送日志 |
| `cleanup_rss_attempts` | 删除过期抓取 attempt |
| `cleanup_user_sessions` | 删除过期用户会话 |
| `cleanup_admin_sessions` | 删除过期管理员会话 |
| `cleanup_stamp` | 写 `last_cleanup_at` |
| `timing_decision` | 决定是否写 timing |
| `timing_sampled` | 采样写入 |
| `timing_forced` | 失败/异常强制写入 |
| `timing_not_written` | 本轮不写 |

#### 容量与后台

| stage | 语义 |
|---|---|
| `prune_admit` | 判断窗口、索引、容量、日额度 |
| `refresh_before_prune` | 裁剪前刷新 lease |
| `index_size_check` | 索引与大小检查 |
| `candidate_page` | 读取候选页 |
| `reserve` | 日配额原子预留 |
| `delete_batch` | 正常四语句 batch |
| `full_db_fallback` | 满库单语句回退 |
| `refund` | 退还配额 |
| `cursor_state` | 写候选游标 |
| `bg_plan` | 规划后台链 |
| `orphan_tri` | trigram 孤儿清理 |
| `orphan_bi` | bigram 孤儿清理 |
| `orphan_cursor` | 孤儿游标推进 |
| `backfill_page` | 搜索回填页读取 |
| `backfill_index_cursor` | 回填索引与游标写入 |
| `error_record` | 记录 prune/backfill 错误 |
| `finally_release` | 后台链结束后释放 lease |

每次裁剪还记录有界聚合：页数、批数、删除数、停止原因。Queue sync 可以做 FTS 孤儿清理，但不做搜索回填；Queue maintenance 记录回填资格、空页条件完成、非空页索引与游标。

#### Queue producer

| stage | 语义 |
|---|---|
| `shared_state` | 读取共享状态 |
| `shared_lease` | 读取/处理 prune lease |
| `fetch` | 抓取 RSS |
| `split` | 切块 |
| `cheap_guid` | cheap GUID 提取 |
| `unique_feed` | feed 内 GUID 去重 |
| `first_state` | 读取首同步状态 |
| `probe_existing` | 查询现有 GUID |
| `snapshot_write_or_repair` | 写首同步快照或修复坏起点 |
| `bootstrap_or_normal_select` | 选择首同步或普通入队 |
| `released_filter` | 过滤超时放行的历史 GUID |
| `cap` | 应用 `maxNewPosts` |
| `pack_utf8` | 按 UTF-8 打包消息 |
| `oversize` | 单条超限跳过并记录诊断 |
| `send_groups` | 按消息数与字节数分组 |
| `send_batch` | `sendBatch` |
| `bootstrap_diagnostic` | 首同步审计/诊断 |
| `sync_status` | 写同步状态与 timing |

producer 不做完整解析、posts 写入、FTS、通知；发送后进入真实 scheduler 尾部（清理、预算、条件裁剪、孤儿、释放）。

#### Queue consumer

| stage | 语义 |
|---|---|
| `validate` | 校验消息版本与字段 |
| `parse_sanitize_text` | 完整解析、清洗、文本提取 |
| `required_fields` | 必需字段检查 |
| `posts_bind` | 组装 posts 绑定 |
| `posts_batch` | posts batch |
| `changes` | 读取 `meta.changes` |
| `guid_reread` | 按 GUID 回读 D1 |
| `map_unique_ids` | 映射唯一 ID |
| `fts_build` | 构建 FTS 输入 |
| `fts_batch` | FTS batch |
| `error_record` | 记录 FTS 错误 |
| `retry_mark` | 标记重试 |
| `ack_or_retry` | ACK 或抛错重试 |

结果分类：坏消息、全部跳过、冲突、回读缺失、成功、修复标记后 ACK、重试。DLQ 由 Queue 侧证据判定，不把“最后一次重试”当作 DLQ。

### 4.3 采集预算

- 只使用现有 root span 与既有 fetch/D1 子 span；stage 只增加三个常量属性。
- 不新增 D1 查询、网络请求、全表扫描或遍历；不在 stage 写入路径读帖子正文。
- 不使用全局 D1 Proxy；不打开 `MEASURE_CRON`。
- 不产生 per-post span、逐帖日志或逐订阅日志。
- 失败路径只记录有界的最后 stage 与 bitmap，不追加错误正文。

### 4.4 不重复计数

1. CPU 归因只看相邻 cut 的均值差；stage 只证明路径，不提供耗时，也不与 cut 差值相加。
2. 不得把 stage 的“存在”当作 CPU 成本，也不得把未执行阶段的 0 值当作“执行了但为 0”。
3. root CPU 来自平台 `cpuTimeMs`；D1 `sql_duration_ms` 是数据库 wall time，不是 Worker CPU。
4. inline 与 queue 的统计分开；不同角色、不同 tag、不同部署 ID 不合并。
5. 每分钟只允许一个 winner；0 个或多于 1 个 winner 的分钟从分配统计中剔除，并单独报告。
6. 重试、fallback、无新帖、通知、prune 作为分层变量，不从切点差值中推断其成本。
7. 不能对 stage p95 做加总或相减；分位数不可加。

### 4.5 失败语义

- C 家族抓取失败：`ok: false`，不返回合成成功，不进入后续 scheduler；不写 attempt 诊断，不调用外侧 `persistSyncFailure`。
- C 家族内部异常：保留失败结果与最后 stage；错误必须向上返回，不能吞掉。
- D：保留真实失败持久化、真实 attempt 诊断与真实状态写。
- Queue consumer：首个 FTS 错误即停止后续索引尝试；先把错误与 `complete=0` 持久化，再 ACK 修复标记；持久化失败则抛错重试，不 ACK。
- 通知：外部发送失败不推进游标；`push_logs` 幂等仍是最终防线。
- 上游 503：单独归类，不计入 producer/consumer 逻辑失败。

## 5. Queue 摄取设计

Queue 模式已实现，原六个阻塞项已修复并通过本地验证。v3 不改变其行为，只增加 stage 观测与 `queue-v3` tag。以下为必须保持的契约。

### 5.1 producer

- 只做 fetch、切块、cheap GUID、feed 内去重、现有 GUID 分块查询、首同步快照、封顶、UTF-8 打包与入队。
- 首同步保留不超过 20 个 GUID 的 feed 快照；先写快照再发送，失败可重试。
- 首同步窗口 10 分钟；窗口内只重投快照中仍在 feed 且未入库的 GUID，且受 `maxNewPosts` 约束。
- 起点非法或缺失时修复为新窗口，不立即放行。
- 窗口到期原子写入 `MAX(posts.id)+1` 作为通知游标，保留缺失 GUID 审计；被放行的历史 GUID 在后续普通入队中过滤，晚到入库也永不通知。
- 消息契约 `IngestMessageV1`：每消息目标 ≤64 KiB，硬上限 120 KiB；单条超限不得截断正文，记录 `last_ingest_error` 并跳过。
- 发送分组 ≤100 条消息、≤240 KiB。
- Queue 配置：`max_batch_size=1`（消息数）、`max_concurrency=1`、`max_retries=5`、DLQ。
- producer CPU 包含刷新、清理、timing、条件裁剪、孤儿清理与释放，不只包含入队。

### 5.2 consumer

- 每消息完整解析、清洗、文本提取、`INSERT OR IGNORE`、FTS 索引。
- 不获取 prune lease，不读写 `db_prune_index_state`。
- 冲突或 `changes=0` 时按 GUID 回读 D1，并重建两张 FTS 表。
- 首个 FTS 错误后停止继续索引；错误与 `complete=0` 必须先持久化，再 ACK 修复标记；否则抛错由 Queue 重试。
- DLQ 由 Queue 侧证据确认，不以“最后一次重试失败”代替。

### 5.3 notify

- 独立 cron，文本与 sync 不同；是否合并由部署日志确认。
- 16 分钟 lease；拿锁后重读快照。
- 每轮最多 20 个 channel attempts、500 个 match units。
- 只扫描已提交帖子，以 `MAX(posts.id)` 为上界；游标三元组按 post id、subscription id、channel 推进。
- 首同步初始化游标到 `MAX+1`，历史不通知。
- 外部失败不推进游标；`push_logs` 唯一键保证幂等。

### 5.4 maintenance

- 只做搜索回填，每批 5 帖。
- `complete=1` 时只做状态读取；不执行回填。
- 不获取 prune lease；`db_prune_index_state="1"` 时跳过。

### 5.5 Queue 操作预算

| items/消息 | 约 ops/day | 定位 |
|---:|---:|---|
| 1 | ≈6,384 | 超过 6,000 目标，只作诊断，不作稳定默认 |
| 3 | ≈2,130 | 首选稳定档 |
| 5 | ≈1,278 | 仅在 3 通过且 5 的 p95/max 不恶化时考虑 |

以上是按每条消息约 3 次操作折算的理想下界；实际重试、DLQ、64 KiB 拆消息与其他队列流量会抬高。免费套餐上限 10,000 ops/day，业务目标 ≤6,000/day。

### 5.6 首同步、FTS 与 lease

- 首同步：20 GUID 快照、写前发送、10 分钟有界重试、坏起点重建、超时原子放行与晚到排除。
- FTS：新帖正常即时索引；consumer 冲突重建两张表；错误先持久化再 ACK；维护 cron 每批 5 帖；历史缺口接受，不做 H0/H1/reset。
- lease：prune lease 只在 sync 前台与容量裁剪使用；consumer 不使用；notify 使用独立 16 分钟 lease；拿到锁后必须重读快照。

## 6. 实验、验收与统计

### 6.1 inline 窗口与样本

| 项 | 规则 |
|---|---|
| 起算 | 部署完成时刻 + 60 分钟；首 60 分钟只作敏感性描述，不进主报告 |
| 主报告 | 48h |
| 延长 | 仅当有效样本不足时延至 72h；不得因为“刚好显著”提前停止 |
| 分配单位 | 每分钟一个 gate winner |
| 均值推断 | 每个 cut `n ≥ 30` |
| p95 | 每个 cut `n ≥ 100` |
| 隔离 | 部署 ID、Worker、tag、UTC 窗口、版本切换点 |
| 覆盖检查 | 每 cut 的 n、`cpu_missing`、失败/`exceededCpu`、分配偏斜、重复 winner |
| 分层 | UTC 小时、fetch 重试、实际新帖、fallback、通知、prune/cleanup |

名义样本量（未扣除重复 winner 与缺失）：

| 窗口 | winner 分钟 | 排除首 60 分钟后 | 每个 1/16 cut | D（5/16） |
|---|---:|---:|---:|---:|
| 24h | 1,440 | 1,380 | ≈86 | ≈431 |
| 48h | 2,880 | 2,820 | ≈176 | ≈881 |
| 72h | 4,320 | 4,260 | ≈266 | ≈1,331 |

24h 只能做覆盖与安全检查；p95 需要 48h 左右才达到 `n ≥ 100`。

### 6.2 inline 分析规则

- cut 归属只看 trace 的 `inline-v3` tag 与 slot；gate loser、off、v1/v2、queue 的数据不得混入。
- 先做覆盖表，再做 CPU 表；缺 cut 的终止不能一概视为 loser，按部署与 `exceededCpu` 核对。
- 相邻 cut 的均值差是主估计；报告毫秒差、按 UTC 小时成块重抽样的 95% 区间、`CPU > 10 ms` 比例。
- `mean(X) − mean(prev)` 的区间下界大于 0 且结构证据符合第 2 节，才记“检出正增量”；跨零记“未检出”，不记“成本为零”；上界小于 0 或结构矛盾则归因失败。
- p95 只按 cut 分别描述，称“两组尾部分位数之差”，不得把 stage p95 相加或相减。
- 无新帖轮保留在每 winner 主估计中；样本不足时不推算每帖成本。
- 若出现真实索引失败、回填异常或平台 CPU 终止，保留故障行为，并在首个可证实故障前截断干净窗口。

### 6.3 Queue 窗口与验收

**前置门（blocked 条件）**：部署日志必须分别看到三个 cron 文本产生 sync、notify、maintenance。若平台合并或缺失任一角色，Queue 验收直接 blocked，不进入分级。

| 阶段 | 规则 |
|---|---|
| 分级顺序 | 1 帖/消息 → 3 帖/消息 → 5 帖/消息 |
| 每档窗口 | 独立部署窗口；首 60 分钟排除；24h 检查；48h 稳定候选 |
| 旧消息识别 | 用实际消息大小识别上一档仍在途的消息，不计入新档统计 |
| producer | 均值 ≤7 ms，p95 ≤10 ms；p95 ≤8 ms 为理想目标 |
| consumer | p95 ≤7 ms 才允许升档（保守） |
| 所有角色 | `exceededCpu = 0` |
| Queue ops | 稳定后实际 ≤6,000/day |
| DLQ | 0 |
| 积压 | 无持续积压：连续两次间隔 15 分钟的检查中，最老消息年龄持续增长且 >15 分钟，立即停止升档 |
| 稳定性 | 无重试风暴、无通知重复、无 lease 异常 |
| FTS | 新帖在两张 FTS 表都有 rowid |
| 缺口 | 新缺口或真实失败导致新的 `complete=0`，停止升档；历史缺口接受，不做 H0/H1/reset |
| 上游 | 503 单独列出，不混入 producer/consumer 失败 |
| 72h 小切点不足 | inline 12 切点若 72h 仍不足，报告“不可估”，不再增加切点；改由完整 Queue canary 决策 |

### 6.4 通过、失败与停止

**inline 通过**：12 个 cut 的覆盖、返回契约、stage bitmap、失败路径与本地 QA 全部通过；48h（或 72h）数据达到样本门槛，并给出相邻 cut 的均值差与区间。通过不等于 Queue 放行。

**inline 失败/停止**：

- cut 概率偏离、返回契约错误、stage 泄漏、额外 D1/网络：停止实验，切 off 并由 owner 重新部署。
- 平台 CPU 终止持续偏向某一 cut：只报告描述统计，不用成功样本解释因果。
- 72h 仍不足：报告“不可估”，不新增切点。

**Queue 档位通过**：该档在 48h 稳定候选内满足 producer/consumer/ops/DLQ/积压/通知/FTS 全部条件。只有通过当前档，才允许进入下一档。

**Queue 失败/停止**：

- 升档失败：退回上一通过档；没有通过档则保持 inline。
- 功能、CPU、D1 预算或 Queue ops 不达标：不放行 Queue；退回上一通过档；没有通过档时保持 inline（不启用 Queue），consumer 保留到积压排空。
- 平台合并 cron、缺角色、consumer CPU 不可测：blocked，不释放。
- 不允许用 inline 的 D 数据替代 Queue 生产者/消费者数据。

## 7. 实现文件地图、顺序与 QA

### 7.1 文件地图

| 文件 | 变更边界 |
|---|---|
| `docs/2026-12-09-abcd-v3-queue.md` | 本文；设计、验收、边界 |
| `src/abcd-experiment.ts` | v3 cut 类型、16 slot 映射、纯 picker、版本解析（1/2/3）、tag、cut/path 注解；保留 v1/v2 |
| `src/abcd-stages.ts`（新，设计命名） | 有界 stage 字典、bitmap 编码、三个属性写入 helper；无业务逻辑 |
| `src/types.ts` | 复用 `ABCD_EXPERIMENT`；不新增环境变量 |
| `src/cron-role.ts`、`src/inline-gate.ts` | 复用三 cron 路由与分钟 gate 契约；stage 只在调用点标记，不改行为 |
| `src/index.ts` | `runScheduled` 的 12 个终点、queue 观测 tag、lease 原 finally、B/D/notify/maintenance 的 stage 调用点 |
| `src/rss.ts` | C2 前缀终点与合成返回；探测 cut 关闭 attempt 诊断与外侧失败持久化；保留真实 D 路径 |
| `src/ingest-producer.ts` | producer stage 标记；不改变入队、首同步、分组或封顶 |
| `src/ingest-message.ts`、`src/first-sync.ts` | 复用 V1 消息上限与首同步快照/窗口契约；无行为变化 |
| `src/ingest-consumer.ts` | consumer stage 标记；不改变冲突回读、FTS 重建、错误持久化与 ACK |
| `src/cron-notify.ts` | notify stage 标记；不改变 16 分钟 lease、20 attempts、500 match units |
| `src/cron-maintenance.ts` | maintenance stage 标记；保持 5 帖/批 |
| `src/subscriptions.ts` | 通知匹配、push_log、通道发送、游标与外部失败的 stage 标记 |
| `src/search.ts` | 索引/回填/错误记录的 stage 标记；无行为变化 |
| `src/cleanup.ts` | 清理闸门与六类删除的 stage 标记 |
| `src/prune.ts` | 容量裁剪、回退、退款、孤儿、后台链的 stage 标记 |
| `src/query-budget.ts`、`src/d1-metrics.ts`、`src/observability.ts` | 不修改查询预算、D1 计量与 run 日志；继续关闭全局 D1 Proxy 与 `MEASURE_CRON` |
| `scripts/cloudflare-build.mjs` | 原始精确 `"3"` 的构建门与日志；保留 1/2/off |
| `scripts/qa/abcd-worker.ts` | 本地 QA 入口：强制 slot、D1 记录/故障、真实 handler 转发；不进入部署入口 |
| `scripts/qa/abcd-async.mjs` | 逐轮派发、receipt、断言、清理；复用现有 `qa:abcd:async` |
| `scripts/qa/fixtures/` | 256 值穷举、slot 分布、版本表、stage 字典、合成返回与失败路径 |
| `scripts/qa/tsconfig.abcd.json` | QA 入口独立 typecheck |
| `package.json` | 仅在有需要时补充 QA 脚本；不新增运行时依赖 |
| `AGENTS.md` | 追加 v3 小节，不改既有章节 |
| `PROGRESS.md` | 记录 v3 设计启动与下一步 |

### 7.2 实施顺序

1. 本文设计文档定稿。
2. `src/abcd-experiment.ts` + `src/types.ts` + `scripts/cloudflare-build.mjs`：v3 类型、picker、版本与构建门。
3. `src/index.ts` + `src/rss.ts`：12 个前缀终点、合成返回、失败路径。
4. `src/ingest-producer.ts`、`src/ingest-consumer.ts`、`src/cron-notify.ts`、`src/cron-maintenance.ts`、`src/search.ts`、`src/subscriptions.ts`、`src/cleanup.ts`、`src/prune.ts`：stage 字典接入。
5. `scripts/qa/*` + `package.json`：QA 入口、异步 harness、fixtures。
6. 本地测试：typecheck、fixtures、QA tsc、node check、dry-run、完整异步套件。
7. `AGENTS.md` 与 `PROGRESS.md` 收尾。
8. owner 决定测试账号部署；构建与最终部署分开，不重复部署。
9. owner 决定 Queue 是否启用；agent 不部署、不放行。

约束：不修改 `main`、生产配置或生产 D1；不提交、不部署，除非 owner 明确指令。

### 7.3 QA 覆盖

**纯函数与构建**

- 256 个 `bytes[3]` 值穷举：每个 slot 16 次；11 个单 slot cut 各 16 次；D 80 次。
- 4 字节顺序：只有 `bytes[3]` 决定 slot；前三个字节变化不改变结果。
- 版本表：`"1"`、`" 1 "`、`"2"`、`" 2 "`、`"3"`、`" 3 "`、空、缺失、`"0"`、未知值、inline/queue 组合。
- 合成返回 schema：字段齐全、未执行数值为 0、失败为 `ok:false`。
- stage 字典：id 唯一、bitmap 长度固定、版本 `"v3"`。
- 构建 stub：`3` 写入生成配置与根配置；`1`/`2`/off 不变；QA hook、QA 入口、控制路由不进入部署产物。

**异步行为**

- gate / 注解：off、v1、v2、v3 loser 零抽取；v3 winner 抽取一次 4 字节；queue 只加 tag 不抽取。
- 12 个 cut：每个 cut 的 D1 操作序列与终点一致；A/B 无 RSS；C 家族无 posts/FTS/状态/通知；D 完整。
- lease：`B_lease_acquire` 提前返回仍释放；`B` 有 lease 后重读；D 后台链先于释放；释放后行消失。
- 失败：抓取 503 在 C2 前缀返回 `ok:false`，无 attempt 诊断，无外侧失败写；D 保留真实失败写。
- Queue producer：首同步快照、10 分钟窗口、坏起点重建、超时放行、晚到排除、封顶、UTF-8 拆消息、超限跳过。
- Queue consumer：坏消息、全跳过、冲突回读、两张 FTS 重建、首错停止、错误+`complete=0` 先持久化再 ACK、持久化失败重试。
- notify：16 分钟 lease、拿锁重读、20 attempts、500 match units、外部失败不推进游标。
- maintenance：5 帖/批、`complete=1` 不调用回填。
- stage：每个角色的 `last` 与 bitmap 与预期路径一致；失败时 bitmap 保留到最后成功 stage。

### 7.4 本地证据要求

必须提供：

- `npm run typecheck` 退出码 0。
- `npm run qa:fixtures` 全绿。
- `npx tsc -p scripts/qa/tsconfig.abcd.json --noEmit` 退出码 0。
- `node --check scripts/qa/abcd-async.mjs`、`node --check scripts/cloudflare-build.mjs` 退出码 0。
- `npx --no-install wrangler deploy --dry-run --config wrangler.local-qa.jsonc` 成功；dry-run 只证明打包。
- 异步套件每场景 `PASS/FAIL + roundId + 证据路径`；D1 操作序列与 receipt。
- 清理证据：worker promise 结束、fixture 端口关闭、无 workerd 残留、临时配置/token/持久目录删除。
- `git diff --check` 退出码 0。

本地证据只证明行为与路径，不用于 CPU 比较。CPU 差值必须在 factory 测试账号的平台数据上验证。

## 8. 风险、阻塞与批准边界

### 8.1 可行性边界

- C2 ≈6.31 ms（对 10 ms 上限）是经验参考，不是下界，也不是 Queue 的目标值。
- Queue 没有 inline 分钟 gate，但仍必须打包、发送、写状态并执行 scheduler 尾部。如果 producer 前缀与 C2 同量级，按均值 7 ms 目标计算只剩约 0.69 ms 余量；按 p95 10 ms 目标计算没有余量。
- 均值 6–7 ms、p95 8–10 ms 是验收目标，不是保证。**`p95 ≤ 8 ms` 没有被现有数据支持，本文明确不承诺。**
- 若要求 producer p95 ≤8 ms，必须基于完整 producer 分布验证，包含发送、实际消息数、重试与维护；不能从 inline cut 的 p95 推导。
- 分位数不可加不可减；不能用 stage p95 拼出 producer p95。
- 工作量：Large，3+ 天实现加观察窗口。置信度：设计与安全高，性能中；`p95 ≤ 8 ms` 没有数据支持。

### 8.2 风险

| 风险 | 影响 | 处置 |
|---|---|---|
| 12 个 cut 每个仅 1/16，单 cut 样本小 | 部分子组 p95 不足 | 48h 主报告；不足延至 72h；仍不足报告“不可估” |
| D 占 5/16，其他各 1/16 | 分配偏斜 | 按 cut 分别统计，不按总样本推断单 cut |
| 4 字节只使用末字节 | 前三字节无语义 | picker 纯函数穷举；fixture 固定末字节 |
| `" 3 "` 视为 off | 误以为空格可启用 | 构建门与 fixture 明确断言 |
| stage 属性本身占用 CPU | 可能推高 10 ms 边界 | 只写三个常量属性；无 per-post；先本地测开销 |
| Queue consumer CPU 未实测 | 免费套餐文档口径冲突 | 以部署 canary 为准；未达标不放行 |
| 平台合并三个 cron | notify/maintenance 不可分 | 部署日志确认；合并或缺角色即 blocked |
| 1 帖/消息超出 ops 目标 | 6,384 > 6,000 | 只作诊断，不作稳定默认 |
| 5 帖/消息 p95/max 变差 | 升档后 CPU 风险 | 仅在 3 通过且 5 不恶化时考虑 |
| 首同步晚到历史 GUID | 可能误通知 | 10 分钟窗口、超时原子放行、晚到排除 |
| 历史 FTS 缺口 | 搜索漏帖 | 接受；不执行 H0/H1/reset；新缺口停止升档 |
| 上游 503 | 误判为 producer/consumer 失败 | 单独统计 |
| 构建与部署重复 | 浪费与状态漂移 | 构建、最终部署分开，不重复部署 |

### 8.3 阻塞条件

以下任一成立即 blocked，不继续实验或升档：

- 三个 cron 文本不能分别产生 sync/notify/maintenance。
- 部署日志无法确认角色或目标 item 档位。
- consumer CPU 不可测或持续超限。
- Queue ops 稳定后仍 >6,000/day。
- DLQ 非 0。
- 出现持续积压（连续两次 15 分钟检查最老消息年龄增长且 >15 分钟）。
- 通知重复、lease 异常或重试风暴。
- 新帖缺少任一 FTS rowid。
- 新缺口或真实失败导致新的 `complete=0`。
- 测试账号、库 ID、责任人、部署 ID 无法确认。

### 8.4 批准边界

- 实施已获 owner 批准；本文不构成部署批准。
- 部署、Queue 启用、切档与回滚均 owner-only。
- 不修改 `main`，不向生产账号部署，不改生产配置或生产 D1。
- 不把本地 QA 的强制 slot、故障注入、控制 SQL、假 span 带入部署入口。
- 不在 Queue 未验收前切换 `INGEST_MODE=queue`。
- 不把“design 完成”或“本地 QA 通过”表述为 Queue 已放行。

## 9. 参考

| 来源 | 借鉴点 |
|---|---|
| `docs/2026-12-04-abcd-v2-experiment.md` | v1/v2 切点、P0 派发、修复演练、QA 边界、返回与失败契约 |
| `AGENTS.md` | Queue 契约、D1 裁剪状态机、cron 角色路由、D1/CPU 预算、通知游标 |
| [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) | 免费 10 ms CPU、50 D1 queries、50 subrequests |
| [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/) | 消息大小、保留期、批处理与并发限制 |
| [Cloudflare Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) | 免费 10,000 ops/day 与操作计费口径 |
| [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/) | 500 MB/库、5M rows read/day、100k rows written/day |
| [Matrix Synapse background_updates.py](https://github.com/element-hq/synapse/blob/develop/synapse/storage/background_updates.py) | 长任务小批次、可恢复游标；本项目复用自身 `last_post_id` 与 cron |
| [Cloudflare Workers SDK / Wrangler](https://github.com/cloudflare/workers-sdk) | 本地 workerd、`testScheduled`、D1 本地迁移/查询 |
| [Microsub（IndieWeb）](https://indieweb.org/Microsub) | 把订阅管理与抓取/解析/投递从展示层解耦；仅借鉴角色分离，不引入协议 |
| [Go `crypto/rand` Int](https://github.com/golang/go/blob/master/src/crypto/rand/util.go) | 范围随机与拒绝重抽的对照；本设计因 16 等分 256 不需要拒绝 |
| [Kubernetes featuregate](https://github.com/kubernetes/kubernetes/tree/master/staging/src/k8s.io/component-base/featuregate) | 默认行为、显式启用与版本语义；仅借鉴控制原则 |

这些项目不是本实验的直接先例。切点正确性最终以本仓库的 handler 顺序、D1 操作轨迹与 factory 平台数据为准。

## 10. 状态与检查清单

### 10.1 状态

- **实现完成，本地 QA 全量 PASS**；已改 `src/` 与 `scripts/qa/`，未部署、未提交。`npm run qa:abcd:async` 24/24 PASS（2,033,080ms），新增 v3-delayed-release、repair-mark 失败重试、100+1 分组 partial send、FTS prepare 失败、provider 503 + pushlog 写失败；fixtures 521/521，summary `/tmp/abcd-qa-evidence-2026-12-09T20-27-43-175Z.json`；Oracle 最终复审 **APPROVE**。
- owner 已批准并完成本地实施；部署与 Queue 放行仍为 owner-only。
- 本文不承诺 10 ms 内完成，不承诺 `p95 ≤ 8 ms`。
- Queue 当前仍应保持 `INGEST_MODE=inline`，直到第 6 节验收通过且 owner 放行。

### 10.2 文档检查清单

- [x] 背景、目标、非目标、owner 决策。
- [x] 12 个 cut 的 slot、终点、包含/排除、返回、CPU 证据、概率。
- [x] 4 字节编码、16 slot、版本解析、构建门、兼容性表。
- [x] 嵌套 stage 字典、采集预算、不重复计数、失败语义。
- [x] Queue producer/consumer/notify/maintenance、ops 预算、首同步/FTS/lease。
- [x] inline 48h/72h 统计、Queue 1/3/5 窗口、通过/失败/停止/回滚。
- [x] 实现文件地图、顺序、QA 覆盖、本地证据。
- [x] 风险、阻塞、批准边界、`p95 ≤ 8` 不保证。
- [x] 参考：现有设计、Cloudflare limits、Matrix Synapse、Workers SDK、Microsub。
- [x] 状态：仅设计；实施已批准；部署 owner-only。
