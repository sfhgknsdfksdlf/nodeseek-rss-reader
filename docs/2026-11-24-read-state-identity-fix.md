# 已读状态身份修复设计（方案草案）

- 状态：**owner 已批准（2026-11-24），已并入 `AGENTS.md` APPROVED DESIGN；Momus 复审通过 [OKAY]（2026-11-24）。代码尚未改动，等待开工。**
- 日期：2026-11-24
- 项目：`nodeseek-rss-reader`（Cloudflare Workers + D1）
- 适用：生产 `main`（`e262f3a`）及后续版本
- 结论：删除 `/go?v=2`，新增 `/g`；登录态以 D1 为最终权威；客户端已读身份改用 RSS GUID；用 Worker 环境变量 `READ_TIMELINE_EPOCH` 作为 Time Travel 恢复边界；用 `READ_WRITE_FREEZE` 关闭 restore 窗口写入；无 D1 schema 迁移。
- 批准状态：owner 已确认 **D（epoch）**、**旧 `/go` 按 A（410）**、**生产 epoch `"1"` / 本地 `"local"`**、**`READ_WRITE_FREEZE`**、**3+ 天工作量**、**无 D1 migration**。
- 本设计批准后取代 `AGENTS.md` 中旧的 `/go?v=2` 与 localStorage 已读契约，并作为实施依据。

> 本文件是 owner 已批准的设计；要点已并入 `AGENTS.md` 的 APPROVED DESIGN。Momus 最终复审 [OKAY]；开工后再改代码。

---

## 1. 背景与已确认事实

### 1.1 现象

生产 D1 执行 Time Travel 恢复并继续自动裁剪后，新同步出来的帖子在 owner 手机上随机显示为已读（标题红），但同一账号的两个桌面浏览器不红；手机退出重登后恢复未红。owner 从未点击过这三篇红帖：

- `p=670226` → `https://www.nodeseek.com/post-1072938-1`
- `p=670227` → `https://www.nodeseek.com/post-1072937-1`
- `p=670222` → `https://www.nodeseek.com/post-1072935-1`

### 1.2 已完成的本地精确复现

1. 旧帖占用 `670222/670226/670227`，手机形态浏览器点击这 3 篇旧帖 → D1 `read_states` + localStorage `read:user:1:<id>`。
2. 模拟 Time Travel 回退：清 `read_states`、删旧帖、把 `sqlite_sequence` 的 posts 序列退回 `670221`，再同步 6 篇全新 GUID 的新帖（不显式指定 id）。
3. 新帖自动拿到 `670222..670227`，D1 `read_states = 0`。
4. 同一手机浏览器刷新：**从未点击过的新帖 670227/670226/670222 变红**；桌面干净浏览器同账号不红；删掉 3 个本地键后恢复不红。

证据：`/tmp/nd-repro/D-phone-new-after-rollback.png`、`D-desktop-new-after-rollback.png`、`D-phone-new-after-key-clear.png`；脚本 `repro-exact-id-rollback.cjs`。

### 1.3 根因

客户端把已读身份记在**可复用的数字 `post_id`** 上；Time Travel 回退让 posts/read_states/`sqlite_sequence` 回到旧位置，新同步帖子复用这些 ID；客户端只按数字 ID 套用旧 localStorage 键，不核对 GUID。桌面没有旧键，所以不红；退出登录清除当前用户键，所以恢复未红。

**不是 D1 随机写已读，也不是帖子数据损坏。** 服务器当前没有这三篇新帖的已读回执。

---

## 2. 目标与非目标

### 2.1 目标

1. 登录态刷新后只以 D1/SSR 为权威；Time Travel 回退后已读状态跟随 D1 回退，跨设备一致。
2. 弱网/离线点击时标题立即变红；刷新后仍保留红色；网络恢复后最终上传；不把旧点击在 Time Travel 恢复后补写回 D1。
3. 匿名已读只存本地，从不上传 D1；旧匿名数字键一次性失效。
4. 新链接用稳定 GUID 校验帖子身份；数字 ID 复用不会把新帖标成旧帖已读。
5. 彻底移除 `/go?v=2` 兼容，避免旧数字链接继续误写。
6. 无 D1 schema 迁移、不清库、不重新分配 ID。

### 2.2 非目标

- 不修复或重编号已经复用的 `670222/670226/670227`；旧 `/go?v=2` 链接直接废弃，历史例外随兼容删除而消失。
- 不实现 P1 的 sentinel/high-water 自动抬水位；P1 只保留 README 恢复手册。
- 不引入 Snowflake/ULID、KV、DO、R2 或新依赖。
- 不改变搜索、分页、屏蔽/高亮规则、通知、裁剪业务语义。

---

## 3. 最终决策（owner 已确认）

1. **D：接受 `READ_TIMELINE_EPOCH`**。它是 P0b 持久 pending 的代码/环境变量，不是 P1 文档。
2. **旧 `/go?v=2` 按 A：410/404 完全废弃**，不再兼容旧 `{postId}` 回执。
3. **P1 只写 README**，删除 sentinel/high-water 方案。
4. 生产初始 epoch 建议 `"1"`；本地 QA 用 `"local"`（待最终确认）。
5. 站点目前只有 owner 使用；匿名已读历史一次性失效可接受。

---

## 4. 设计

### 4.1 新链接格式

```text
/g?v=1#p=<postId>&g=<encodedGuid>&e=<epoch>[&a=1|&i=<userId>][&c=1]&u=<target>
```

示例（登录左键）：

```text
/g?v=1#p=670222&g=abc123&e=7&i=1&c=1&u=/t/123456
```

参数：

| 参数 | 含义 |
|---|---|
| `p` | 当前帖子数字 ID（D1 `posts.id`） |
| `g` | RSS GUID（`posts.guid`），URL 编码 |
| `e` | 当前 `READ_TIMELINE_EPOCH` |
| `a=1` | 匿名页面生成；与 `i` 互斥；外壳只写 `read:anon:v2:<guid>`，不请求 API |
| `i=<userId>` | 登录页面生成；外壳在后台打开失败时用它把 pending 写入正确用户作用域 |
| `c=1` | 仅左键点击时临时追加；列表页已上传，外壳不再 POST |
| `u` | 目标 URL：标准 nodeseek 链接只存 path（如 `/t/123456`），非标准子域存紧凑完整 URL |

行为：

- `/g` 外壳始终校验目标 hostname 属于 `nodeseek.com` 或其子域；失败显示“链接无效”，不跳转。
- 外壳广播 `{ postId, guid, epoch }` 到 `BroadcastChannel('nd-read')`。
- 匿名（`a=1`）：写 `read:anon:v2:<encodeURIComponent(guid)>`，不 POST，不写 pending。
- 登录左键（`c=1`）：列表页已创建 pending 并上传；外壳只广播，不重复 POST。
- 登录中键/长按（`i` 且无 `c=1`）：外壳先按 `i + epoch + guid` **乐观写入 pending**，再广播并 `keepalive` POST 一次，然后跳转；若 POST 失败，pending 留在正确用户作用域，下一次列表页加载/`online` 时补传；成功后的重复 POST 由幂等 upsert 吸收，pending 由下一次加载清理。即使没有列表页，也能最终补传。
- 最后 `location.replace(target)`。
- 修改外壳逻辑时递增 `?v=`，利用 immutable cache 整体失效；每个版本、每个域名仍只有一个 shell 缓存条目。

### 4.2 登录态 P0a

- 首屏渲染只使用 SSR/D1 的 `is_read`；登录用户不再读取 `read:user:<uid>:<postId>` 长期键。
- 点击仍立即加 `read` 类，然后创建/发送 pending；刷新后以 D1 为准。
- `nd-read` 广播仍可即时标红；只接受带合法 `postId + guid + epoch` 的消息。
- 旧 `read:user:*` 数字键忽略，不参与显示；可惰性删除，不作为正确性依赖。

### 4.3 登录态 P0b：持久 pending

```text
key: read:pending:v3:<encodedUserId>:<encodedEpoch>:<encodedGuid>
value: {
  postId: number,
  guid: string,
  createdAt: ISO string,
  nextRetryAt: ISO string
}
```

规则：

- 每用户最多 100 条，TTL 7 天；超限删除最旧 `createdAt`。
- pending 只用于登录用户；匿名没有 pending、不上传 D1。
- 页面加载先接收 SSR/D1 已读状态，再加载 pending；pending 只在与当前 `userId + epoch` 匹配、`postId` 为安全整数、服务端仍能验证 `id -> guid` 时尝试上传。
- pending 本身不能直接作为最终已读状态渲染；它只用于“等待上传”的临时红点。
- 2xx/204：删除该条。
- 401：清当前用户 pending，按当前登录状态重新初始化。
- 409：epoch 过期，丢弃该用户全部旧 epoch pending 并重新加载。
- 404：帖子已删除或 GUID/ID 不匹配，删除该条。
- 网络错误：1s、2s、4s、8s、16s、30s 上限退避；超过 TTL 删除。
- 触发：页面加载、`online`、`visibilitychange`、短定时器、重新打开页面。
- `/g` 外壳在登录后台打开（`i` 且无 `c=1`）时先写入同一 key 的 pending，再 POST；列表页加载时接管并清理。若 D1 已读，直接删除 pending，不重复显示为待上传。
- `503`（冻结）不是永久失败：按 `Retry-After`/退避继续重试；页面 `readWriteFrozen` 只用于降频/提示，解冻后自动继续，旧 epoch 此时得 409 并清理。
- 同 tab 用 `inFlight` 集合防并发；跨 tab 用 `BroadcastChannel` 协调并重新读取队列，不依赖 localStorage 原子锁。
- 幂等 upsert 允许并发重复请求，数据库只保留一行。
- 登出/换号：删除旧用户 pending；新用户不得读取旧用户 key。

### 4.4 匿名 P2

```text
key: read:anon:v2:<encodeURIComponent(guid)>
```

- 匿名点击只写本地，不请求 API。
- 旧 `read:<digits>`、`read:anon:<digits>` 永久忽略；一次性失效。
- 登录时不上传、不导入匿名已读。

### 4.5 `READ_TIMELINE_EPOCH`

- 放在 Worker `vars`，**不写 D1**；生产用稳定数值或短字符串（建议初始 `"1"`），本地 QA 用 `"local"`。
- 页面 payload 直接包含 `readTimelineEpoch`，同时写入初始客户端状态；不使用 meta tag。
- API 校验请求 epoch 与当前环境变量一致。
- Time Travel 恢复后必须 bump epoch 并重新部署 Worker；旧 pending/旧 API 写入被拒绝。
- 无法绝对保证“离线设备在恢复后永不上传”；例外被限制在设备首次获知新 epoch 之前，并由 API 409 兜底。

#### 4.5.1 恢复写入冻结 `READ_WRITE_FREEZE`

- Worker `vars`：`READ_WRITE_FREEZE="0"|"1"`，默认 `"0"`；生产与 local QA 都显式配置。
- 为 `"1"` 时，`/api/read-state` 在任何写库前返回 `503` + `Retry-After: 60`，D1 零写入；页面 payload 暴露 `readWriteFrozen: true`，作为降频提示，**不是永久停止**。
- 客户端收到 503 后保留 pending，按 `Retry-After`/指数退避继续重试；`online`、回到前台、定时器、下次加载都会再次尝试，因此无需额外的“解冻通知”接口即可发现解冻。
- `/g` 外壳仍可跳转和广播；广播不写库；冻结时外壳的 POST 得到 503，pending 留在正确用户作用域等待重试。
- 解除冻结后，客户端用当前 epoch 重试；旧 epoch pending 由 409 清理，新 epoch 由 204 成功并删除。
- 该标志只在 Time Travel 恢复窗口使用，不改变正常请求路径。

### 4.6 API 契约

请求：

```json
{ "postId": 670222, "guid": "feed-guid", "epoch": "7" }
```

状态码优先级（从先到后）：`401` 未登录 → `410` 旧协议 → `400` 非法 → `503` 冻结 → `409` epoch 过期 → `404` 帖子/GUID 不匹配 → `204` 成功。冻结期间旧 epoch 也返回 503，不返回 409；解冻后才进入 epoch 校验。

| 状态 | 含义 |
|---|---|
| 401 | 没有登录 session；匿名不得调用 |
| 400 | JSON 非法、字段缺失、postId 非安全正整数、空 GUID、epoch 格式非法/超长 |
| 410 | 旧协议请求（只有 `{postId}`、缺 guid/epoch 的 legacy body） |
| 409 | epoch 合法但不等于当前 `READ_TIMELINE_EPOCH`；可返回当前 epoch |
| 404 | 帖子不存在，或 GUID 不匹配；不写入 |
| 503 | `READ_WRITE_FREEZE="1"`；返回 `Retry-After`，D1 零写入 |
| 204 | 成功幂等写入 |

单条 SQL：

```sql
INSERT INTO read_states (user_id, post_id, opened_at)
SELECT ?, p.id, ?
FROM posts AS p
WHERE p.id = ? AND p.guid = ?
ON CONFLICT(user_id, post_id)
DO UPDATE SET opened_at = excluded.opened_at;
```

- `opened_at` 使用服务端当前时间，不信任客户端时间。
- 检查 `meta.changes`；无匹配行返回 404。
- 不需要额外先查 posts；不需要 D1 schema 迁移。

### 4.7 旧 `/go?v=2` 处理

- `GET /go` 直接返回 `410 Gone`，不保留 fallback。
- `/api/read-state` 对旧 `{postId}` body 返回 `410`，绝不尝试 numeric-only 写入。
- 已缓存的 v2 shell 仍可能在浏览器磁盘缓存中运行，API 410 是必要第二道防线。
- 新页面 BroadcastChannel 只接受带合法 `postId + guid + epoch` 的消息；旧 v2 `{postId}` 消息静默忽略。

### 4.8 P1 README（仅文档）

`sentinel/high-water` 方案删除：旧数字链接已废弃、API 要求 GUID，sentinel 收益不足。README 的恢复顺序必须保证“旧 Worker 不能在新 epoch 生效前继续写”，因此采用冻结标志：

1. **恢复前**：一次部署同时设置 `READ_WRITE_FREEZE="1"` 和 `READ_TIMELINE_EPOCH=N+1`；验证 API 已返回 503、旧 epoch 返回 409。
2. **排空在途**：等待 1–2 分钟/直到日志无新的 read-state 写入；冻结期间 D1 零写入，不能只停 cron。
3. **执行 D1 restore**；保持冻结。
4. **恢复后验证**：数据库状态、session 是否失效；失效则要求重新登录，不增加 session 修复逻辑。
5. **解除冻结**：部署 `READ_WRITE_FREEZE="0"`，保持 epoch N+1；验证新页面 payload 使用新 epoch、新请求成功、旧 epoch 仍 409/410。
6. **保存** restore 返回的 `previous_bookmark`，便于必要时反向恢复。
7. **恢复失败**：继续保持冻结，不开放写入；按 previous bookmark 决定反向恢复或人工修复。
8. 禁止 restore 后先让旧 Worker 继续服务再补部署；也禁止回滚到 pre-fix build。

### 4.9 文件级改动

1. `src/types.ts`、`src/index.ts`：新增 `READ_TIMELINE_EPOCH`、`READ_WRITE_FREEZE` 环境字段；`/go` 改为 410；严格 read-state API、状态码（含 503 冻结）、单条 GUID 校验 upsert。
2. `src/posts.ts`、`src/render.ts`：SSR/API payload 暴露 epoch；登录态移除 `read:user` 长期键；匿名 GUID key；pending 队列、TTL、上限、退避、401/409/404 清理、跨 tab 消息。
3. `src/index.ts` 或独立模块：新增 `/g` shell，解析 `p/g/e/a/c/u`，hostname 校验、广播、匿名本地写入或登录 API、最终跳转。
4. `src/render.ts`：卡片改用 `/g?v=1`；左键顺序为“立即标红 → 创建/发送 pending → 仅该点击生成 `c=1`”；中键、长按不带 `c=1`。
5. `wrangler.jsonc`、`wrangler.local-qa.jsonc`、`scripts/cloudflare-build.mjs`、`src/types.ts`：加入 `READ_TIMELINE_EPOCH`、`READ_WRITE_FREEZE`，保证生成配置与本地 QA 的 env 类型一致；不新增 migration。
6. `README.md`：删除旧 sentinel `/go` 说明，补 epoch restore runbook（含冻结顺序）、旧 API 行为、不可回滚到 pre-fix build 的说明。
7. `scripts/qa/fixtures/read-state-seed.sql`、`scripts/qa/read-state-e2e.cjs`：仅 QA 使用，不新增生产依赖。

---

## 5. QA

### 5.1 可执行 QA 手册

实施时新增两个 QA-only 文件（不进入生产构建、不新增生产依赖）：

- `scripts/qa/fixtures/read-state-seed.sql`
- `scripts/qa/read-state-e2e.cjs`（Node + 环境已安装的 Playwright；不写入 `package.json`）

固定 fixture：

```sql
INSERT INTO users(id,username,password_hash,password_salt,created_at,updated_at)
VALUES (1,'qa','x','x','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z');
INSERT INTO sessions(id,user_id,expires_at,created_at)
VALUES ('qa-session',1,'2099-01-01T00:00:00.000Z','2026-11-01T00:00:00.000Z');
INSERT INTO posts(id,guid,title,link,content_html,content_text,published_at,fetched_at) VALUES
(670222,'qa-670222','QA 670222','https://www.nodeseek.com/t/670222','<p>qa</p>','qa','2026-11-24T03:01:00.000Z','2026-11-24T03:01:00.000Z'),
(670226,'qa-670226','QA 670226','https://www.nodeseek.com/t/670226','<p>qa</p>','qa','2026-11-24T03:02:00.000Z','2026-11-24T03:02:00.000Z'),
(670227,'qa-670227','QA 670227','https://www.nodeseek.com/t/670227','<p>qa</p>','qa','2026-11-24T03:03:00.000Z','2026-11-24T03:03:00.000Z');
```

本地隔离 D1：

```bash
rm -rf /tmp/nd-read-state-qa-state
CI=true npx wrangler d1 migrations apply DB --local \
  --persist-to /tmp/nd-read-state-qa-state --config wrangler.local-qa.jsonc
CI=true npx wrangler d1 execute DB --local \
  --persist-to /tmp/nd-read-state-qa-state --config wrangler.local-qa.jsonc \
  --file=scripts/qa/fixtures/read-state-seed.sql
npx wrangler dev --config wrangler.local-qa.jsonc --port 8787 \
  --persist-to /tmp/nd-read-state-qa-state \
  --var READ_TIMELINE_EPOCH:local --var READ_WRITE_FREEZE:0
```

执行 `scripts/qa/read-state-e2e.cjs`，必须覆盖：

1. **弱网/刷新/补传**：登录后对 `/api/read-state` 使用 Playwright `route.abort()`（只断 API，不断页面），点击首帖 → 立即 `.card.read`；`page.reload()` 后仍红；localStorage 出现 `read:pending:v3:*`；解除 abort 后等待 → D1 出现 `(user_id, post_id)`，pending key 删除。
2. **请求数**：`context.on('request')` 统计 `/api/read-state`；登录左键恰好 1 次；中键/长按 1 次；匿名为 0。
3. **后台打开**：新标签打开 `/g` 链接；列表页收到带 `guid + epoch` 的广播并即时标红；API 只写一次。
4. **旧协议**：`curl -i` 请求 `/go?v=2` 得 410；旧 body `{postId}` 得 410；D1 `read_states` 计数不变。
5. **身份校验**：错误 GUID 得 404；错误 epoch 得 409；两者 D1 均零写入。
6. **冻结/解冻（同一 epoch）**：以 `READ_WRITE_FREEZE:1` 启动，旧页面 POST 得 503；D1 零写入；改 `0` 后旧页面按 Retry-After/退避重试，pending 成功写入并删除。
7. **epoch 变化（保留旧页面）**：旧页面保持打开 → 服务端换成 `READ_TIMELINE_EPOCH:next` 重启（页面仍持旧 epoch）→ 触发重试 → 旧 pending 得 409、被删除，D1 不增加行。这一步必须用旧页面/显式请求，不能用新页面（新页面会跳过旧 epoch）。
8. **epoch 变化（新页面）**：新页面加载 `next` epoch，payload 的 `readTimelineEpoch = next`；旧 epoch pending 被忽略/清理，D1 不增加行；新点击正常 204。
9. **无列表页后台打开失败**：新浏览器上下文不打开列表页，直接打开登录 `/g` 链接并对 `/api/read-state` `route.abort()`；中键/长按路径应把 pending 写入 `read:pending:v3:<uid>:<epoch>:<guid>`；关闭后打开列表页、解除 abort，等待后 D1 出现一行、pending 删除。

公共断言：

```bash
DB=$(find /tmp/nd-read-state-qa-state -name '*.sqlite' ! -name 'metadata.sqlite' | head -1)
sqlite3 -readonly "$DB" "SELECT COUNT(*) FROM read_states;"
curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:8787/go?v=2#p=670222&u=/t/670222'
```

### 5.2 验收矩阵

| 场景 | 预期观察 |
|---|---|
| 首次匿名加载 | 不查 D1 read state，不产生 API 写入；按 GUID localStorage 标记 |
| 登录首次加载 | 只由 SSR/D1 决定红色；无 `read:user:*` 永久 key |
| 登录左键 | 列表页只产生一次 read API 请求；`c=1` shell 不重复 POST |
| 登录中键/长按 | shell 先写 pending，再发送一次 API；广播带 GUID/epoch，其他标签即时标红 |
| 无列表页后台打开 + POST 失败 | pending 留在正确 uid+epoch；下次列表页加载后补传，D1 最终有一行 |
| 匿名左键/后台打开 | 只写 `read:anon:v2:<guid>`，无 `/api/read-state` |
| 离线登录点击后刷新 | pending 保留；页面不把 pending 当 D1 最终状态；恢复网络后上传并删除 |
| 重复 tab 上传 | 可能并发请求，但数据库单行、无错误、幂等 |
| 错误 GUID | 404，数据库无写入 |
| ID/GUID 不匹配 | 404，不会把新复用 ID 标红 |
| 错误 epoch（未冻结） | 409，旧 pending 丢弃，重新加载新 epoch |
| 冻结期间任意 epoch | 503 优先于 409；D1 零写入；解冻后按当前 epoch 重试 |
| 旧 `{postId}` body | 410，数据库无写入 |
| `GET /go` | 410 |
| 旧 v2 shell 广播 | 新页面忽略只有 `postId` 的消息 |
| logout/401/用户切换 | 旧用户 pending 和登录 local key 清除，新用户不可见 |
| Time Travel 后旧页面 | 旧 epoch API 409；旧 pending 清理；新 D1 状态决定显示 |
| post 不存在 | 404，无异常重试 |
| 搜索、分页、首屏普通列表 | 结果、分页、规则行为不变 |
| host 注入/外部 URL | `/g` 不跳转，显示无效链接提示 |
| 旧缓存 shell | 即使 shell 仍执行，legacy API 只得到 410 |

---

## 6. 发布与回滚

1. 先发布固定代码并保持当前 epoch。
2. 确认新页面、API、`/g` 正常后，旧页面不再产生有效 v2 写入。
3. **发布后不要把 Worker 回滚到修复前版本**，否则 numeric-only API 会重新开放。
4. 若必须回滚，只能回到同样要求 `guid + epoch` 的 fixed build，并保持相同或更高 epoch。
5. Time Travel 运维顺序必须是：**冻结写入 + bump epoch（一次部署）→ 排空在途 → restore → 验证 → 解除冻结（同一新 epoch）**；不能先让旧 Worker 继续服务，也不能在冻结前执行 restore。
6. 若恢复失败：保持冻结，不开放写入；按 previous bookmark 决定反向恢复或人工修复。

---

## 7. 风险与取舍

- 旧 `/go?v=2` 链接直接 410；未缓存旧链接会打不开。owner 已接受。
- 已缓存的旧 shell 仍可能运行，但 API 410 保证不写库。
- 离线 pending 的严格保证需要设备在恢复后先获知新 epoch；API 409 兜底，窗口有界。
- `READ_TIMELINE_EPOCH` 是运维前提；忘记 bump 可能导致旧 pending 补传。
- 新 `/g` 链接比普通帖子链接长，但比完整 `/go?v=2&u=<full URL>` 短；每个版本仍只有一个缓存 shell。
- 工作量约 3+ 天（Oracle 估）；无 D1 schema 迁移。

---

## 8. 参考

- SQLite AUTOINCREMENT：<https://sqlite.org/autoinc.html>
- Cloudflare D1 Time Travel：<https://developers.cloudflare.com/d1/reference/time-travel/>
- D1 restore API：<https://developers.cloudflare.com/api/resources/d1/subresources/database/subresources/time_travel/methods/restore/>
- Workers 环境变量：<https://developers.cloudflare.com/workers/configuration/environment-variables/>
- Miniflux（稳定条目身份/tombstone 思路）：<https://github.com/miniflux/v2>
- Feedbin API（稳定 entry 语义）：<https://github.com/feedbin/feedbin-api/>

---

## 9. 批准清单

- [x] `/g?v=1#p=&g=&e=&u=` 格式与 `a=1` / `c=1` 语义
- [x] 登录态 P0a + P0b（GUID + epoch 持久 pending）
- [x] 匿名 `read:anon:v2:<guid>`，旧数字键一次性失效
- [x] 旧 `/go?v=2` 410，旧 `{postId}` API 410
- [x] `READ_TIMELINE_EPOCH` 生产初值 `"1"`、本地 `"local"`；restore 后 bump
- [x] `READ_WRITE_FREEZE` 冻结机制：restore 前冻结 + bump epoch，验证后再解冻
- [x] QA 执行手册：本地 D1 fixture、Playwright 弱网/刷新/请求计数、curl/零写入、epoch 切换演练
- [x] P1 只写 README，无 sentinel
- [x] 接受 3+ 天工作量和无 D1 迁移
- [x] **owner 正式批准（2026-11-24）**；已并入 `AGENTS.md` APPROVED DESIGN，取代旧 `/go?v=2` 契约；Momus 复审通过 [OKAY]（2026-11-24）；等待开工
