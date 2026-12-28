# 钉钉 → Muse 转发桥接

在钉钉里给机器人发消息，由 Muse（带记忆和工具的同一个 Muse）处理并回复到钉钉。

> 复刻/部署请先看 [SKILL.md](SKILL.md)：给 agent 照着一步步跑通的端到端搭建手册
> （域名、Cloudflare、钉钉、轮询、验收、回滚，含哪些步骤必须人类配合）。

## 当前方案

钉钉机器人使用 **HTTP 回调**，消息先落到 Cloudflare D1 队列，Muse 侧再轮询领取。
没有常开长连接，也不需要在任何一台电脑上常驻桥接进程：Muse 侧重启或暂时离线时，
消息留在 D1 队列里，恢复后继续领取，不会因为接收端不在线而丢失。

```
钉钉单聊 / 群里 @机器人
        │  HTTP 回调（POST，Client Secret 签名）
        ▼
Cloudflare Worker  /dingtalk/callback
        │  验签 → 发送者 allowlist → 去重 → 立即贴 🤔
        ▼
Cloudflare D1 队列（messages / media / cards 三张表）
        ▲
        │  queue_poller.py：claim 领取 / reply 回复 / send 主动发
        │  （Bearer BROKER_TOKEN，经 Muse 安全连接器注入，不落盘）
Muse 侧 hook 每 5 秒查一次 Worker /health 的 pending 计数，
有新消息就唤醒 Muse 处理
        │
        ▼
Worker 用机器人 OpenAPI（或未过期的 sessionWebhook）把回复发回钉钉，
撤下 🤔、贴上 👌
```

各组件的职责：

| 组件 | 职责 |
|---|---|
| 钉钉企业内部应用机器人 | 接收单聊和群 @ 消息、发送回复、贴表情、投放卡片 |
| Cloudflare Worker（`worker/src/index.js`） | 唯一持有钉钉 Client Secret 的地方；验签、入队、发消息、卡片回调路由注册 |
| Cloudflare D1（`worker/schema.sql`） | 消息队列、入站媒体、选择卡片正文；去重与防重复点击靠唯一索引 |
| `queue_poller.py`（Muse 侧） | 领取消息、回传回复/文件、主动发送、下载入站媒体；无状态，不常驻 |
| Muse 侧 hook | 轮询 pending 计数，有消息时唤醒 Muse；看门狗查队列健康 |

## Chat 消息流程

### 入站（钉钉 → Muse）

1. 用户在钉钉单聊给机器人发消息（群聊需 @机器人）。
2. 钉钉把消息 POST 到 Worker 的 `/dingtalk/callback`。
3. Worker 用 Client Secret 校验签名，检查发送者是否在 `ALLOWED_STAFF_IDS`
   allowlist 内（不在名单内的消息直接忽略），按消息 ID 去重后写入 D1，
   状态 `pending`，并立即在用户气泡上贴 🤔 表示已收到。
4. 图片/语音/视频/文件消息：Worker 趁 downloadCode 未过期先把媒体下载下来，
   ≤1.5MB 存入 D1 单行；1.5–20MB 分片存 `media_chunks`（下载时重组）；
   超 20MB 只留 oversize 标记。下载失败在 `media_ref` 留 `media_failed:` 标记，
   claim 会等媒体下载落定（最多 30 秒）再领取。下载地址是钉钉/Telegram
   接口凭 downloadCode 现场换的、发送者已过 allowlist，所以不对媒体
   域名再加白名单（平台 CDN/OSS 域名会轮换）；只强制 https（钉钉富文本
   图片返回的是 http://wukong-file-… 地址，自动升级 https 再下载，不
   直接拒绝）、拒绝 localhost/内网/保留地址，下载重定向逐跳复检并同样
   升级 http 后跟随（最多 5 跳）。
   富文本里的多个附件会拆成兄弟消息逐个下载，不只取第一个；
   未支持的消息类型会标注类型入队，不留空白消息。
5. Muse 侧 hook 发现 pending > 0，唤醒 Muse，用 `queue_poller.py claim`
   领取消息（状态变 `claimed` 并发 `claim_token`；10 分钟未回复自动回队列，
   token 轮换使旧 agent 的迟到回复被拒 409，防重复；长任务用 `extend` 续租）。
   `release`/过期回收计 `attempts`，满 5 次进死信 `dead` 不再循环。
6. Muse 处理消息（需要媒体时用 `queue_poller.py media` 下载到本地再读），
   然后回复。

### 出站（Muse → 钉钉）

1. Muse 调 `queue_poller.py reply --id <msg-id> --text "..."`，
   Worker 收到后发回原会话：优先机器人 OpenAPI，未过期的 sessionWebhook
   也可作为通道；同一条消息重复回复会被拒绝（409）。
2. 回复成功后 Worker 撤下 🤔、贴上 👌，消息状态变 `replied`。
3. 普通回复是纯文字气泡。需要用户选择/确认时，`reply` 可带
   `--buttons '[{"text":"确认","action":"confirm"},{"text":"取消","action":"cancel"}]'`，
   Worker 发一张极简选择卡（无标题、无底部 👍👎，正文 + 横排按钮）。
4. 发文件用 `queue_poller.py reply-file --id <msg-id> --file <path>`
   （限 `~/workspace` 内、≤20MB、常见文档/图片类型）；默认标记已回复，
   后面还要跟文本说明时加 `--then-text`。reply/reply-file/release/ack
   都带 claim 输出的 `--claim-token`。
5. 主动私聊（任务完成、需要用户确认时）用 `queue_poller.py send --text "..."`，
   默认发给 allowlist 第一位用户，也可带按钮。
6. 处理不了的消息用 `release` 放回队列（计 attempts，满 5 次死信）；
   不需要回复的用 `ack` 标记已处理。选择卡模板宽约 362px、按钮横排，
   按钮始终直接显示选项文本（不缩为 1/2 序号）；选项文案尽量写短，长文案在约 362px 卡片上可能视觉截断。

### 卡片按钮点击

点击不走机器人消息回调，而是卡片回调：建卡时 Worker 先确保
`callbackRouteKey`（默认 `muse-choice-card`）已通过
`POST /v1.0/card/callbacks/register` 注册到回调 URL，再在建卡请求里带上该
routeKey——只设 `callbackType=HTTP` 不带 routeKey，点击不会被投递。
点击到达同一个 `/dingtalk/callback` 后入队为一条新消息，Muse 按普通消息
处理。一张卡只认第一次点击（D1 唯一索引保证），点后按钮消失、原问题保留；
追问确认必须新发一张卡，不能在已点过的卡上重新挂按钮。

> 当前状态：已端到端实测通过（2026-12-15，真实点击入队并回复）。
> 文字编号（回复 1/2）仍可作为点击疑似丢失时的兜底。

## 部署

### 1. 钉钉开放平台

1. 创建企业内部应用，开启机器人能力。
2. 消息接收模式选 **HTTP 回调**，地址填
   `https://<你的域名>/dingtalk/callback`（见下方域名说明）。
3. 权限管理开通机器人接收/发送消息，以及 **Card.Instance.Write**、
   **Card.Streaming.Write**（选择卡片需要）。
4. 记下 Client ID 和 Client Secret；每次改配置都要发布新版本才生效。

域名说明：钉钉的回调地址校验连不上 `*.workers.dev`，需要给 Worker 绑一个
自有域名（Cloudflare 里 Worker → Settings → Domains & Routes 添加自定义域名，
域名需在同一 Cloudflare 账号下）。Muse 侧 `queue_poller.py` 访问 Worker
则可以用 workers.dev 地址，两条通道互不影响。

### 2. Cloudflare Worker + D1

1. 建 D1 数据库（免费档足够，不用绑卡）：
   `npx wrangler d1 create dingtalk-relay`，或在 dashboard 建。
2. 建表：`npx wrangler d1 execute dingtalk-relay --remote --file=worker/schema.sql`，
   或把 `worker/schema.sql` 粘到 dashboard 的 D1 Console 执行。
3. 给 Worker 绑定 D1：变量名 `DB`（dashboard 绑定，或按 `worker/wrangler.toml`
   注释填 `database_id`）。
4. 设置 Secrets（dashboard 或 `npx wrangler secret put`，不要写进代码/聊天）：

   | 名称 | 说明 |
   |---|---|
   | `DINGTALK_CLIENT_ID` | 钉钉应用 Client ID |
   | `DINGTALK_CLIENT_SECRET` | 钉钉应用 Client Secret，只存在 Worker 里 |
   | `BROKER_TOKEN` | 自己生成的一串长随机字符，Muse 侧调用 Worker 的凭据 |

5. 设置变量：

   | 名称 | 说明 |
   |---|---|
   | `ALLOWED_STAFF_IDS` | 允许使用者的 staff_id，逗号分隔可多个（也可设为 Secret） |
   | `CARD_CALLBACK_URL` | `https://<你的域名>/dingtalk/callback`，卡片点击回调地址 |
   | `CHOICE_CARD_TEMPLATE_ID` | 极简选择卡模板 ID（见下），不填用代码内默认模板 |
   | `CARD_CALLBACK_ROUTE_KEY` | 可选，默认 `muse-choice-card` |

   机器人 HTTP 回调是明文 JSON + Client Secret 签名，不需要额外的
   Token/AESKey；只有加密事件订阅回调才需要 `CALLBACK_TOKEN` /
   `CALLBACK_AES_KEY`（代码已兼容，一般不用）。
6. 部署 `worker/src/index.js`，访问 `/health` 应返回含 `version`/`pending`/`counts`/`stale_claimed`/`dead`
   的 JSON（`pending:0`，部署后核对 `version` 确认新版生效）。
   已有库部署新版前先按序跑 `worker/migrations/*.sql`。
7. 保留清理（Cron Trigger）：`wrangler.toml` 已带 `[triggers] crons = ["17 3 * * *"]`；Dashboard 部署则在
   Settings → Triggers → Cron Triggers 加同一条。每日 03:17 UTC 删 7 天前的已回复/死信消息、媒体、
   分片、卡片，清过期 sessionWebhook；pending/claimed/replying 永不删。D1 没有过期机制、Free 套餐
   总存储 5GB，不清理入站媒体迟早填满。要立刻清或核对效果：`POST /queue/cleanup`（Bearer）。
8. 队列积压看门狗（可选，默认关）：普通变量 `BACKLOG_ALERT_MINUTES=5`（不是 Secret）+ Cron Trigger
   `*/5 * * * *`（与每日清理那条并存，不要删）。最老一条未领取消息等满 5 分钟时，Worker 直接在钉钉
   私聊提醒（几条、等了约几分钟、消息不会丢）；之后每 30 分钟至多再提醒一次
   （`BACKLOG_ALERT_REPEAT_MINUTES` 可改），某一轮 cron 漏跑下一轮窗口仍会提醒。已领取且租约未过期的
   长任务不误报。它叫不醒 Muse，只是 Muse 下线时第一时间让你知道消息在排队。关掉：删变量和
   `*/5 * * * *` 触发器。回复/主动发送默认纯文本；请求体带 `"format":"markdown"` 才走钉钉 Markdown
   （群聊 Markdown 不带 @，长文按 1800 字硬切分，启用前先验证）。

极简选择卡模板在钉钉卡片搭建平台创建：两个变量 `content`（Markdown 正文）
和 `btns`（按钮数组的 JSON 字符串，每个按钮含 `text`/`color`/`status`/`event`，
回调按钮的 event 为 `sendCardRequest` 并在 params 里带 `action`），
发布后把模板 ID 填进 `CHOICE_CARD_TEMPLATE_ID`。代码里的默认模板 ID 属于
原作者组织，在你自己的组织里可能用不了，建议换成自己的。
注意 `content` 是 Markdown：单个 `\n` 只渲染成空格，选项会挤成一行；
Worker 发送前会自动把每行提升为独立段落（行间加空行，代码块/表格除外），
调用方按一行一条正常写即可。

### 3. Muse 侧

1. `BROKER_TOKEN` 存入 Muse 安全连接器（`custom.dingtalk-broker`），
   不经过聊天；`queue_poller.py` 请求时由连接器注入，token 不出现在
   代码、命令行和日志里。
2. hook 每 5 秒轮询 Worker `/health`（`pending` + `stale_claimed`：租约过期的 claim 只有再唤醒才能被领回），
   按 `examples/hook-poll.sh` 做唤醒合并（总量增长才 wake；>0 且 60s 未被领走也 wake），
   有新消息唤醒 Muse
   用 `queue_poller.py claim` 领取、处理、`reply` 回复。间隔可调：
   5 秒约 1.7 万次请求/天，仍在 Cloudflare 免费额度（10 万次/天）内；
   调到 2 秒约 4.3 万次/天也够，但收益递减。
3. 看门狗定期查队列健康；额度提醒等主动消息走 `queue_poller.py send`。
4. 调度模式（2026-12-17 起）：被唤醒的 agent 用 `claim --by-conversation` 整批领取最老会话并分诊——
   10 秒内能答的当场答；否则先 `reply --progress`（ack + 计划 + 预计时长，消息仍是 claimed、🤔 保留、
   租约续期）；长任务登记到共享状态文件（`examples/task_state.py`，崩溃安全：独立锁文件 + 原子替换 +
   boot_id/心跳判孤儿 + `--resume-from`）、拆后台
   当场答；长任务登记到共享状态文件（`examples/task_state.py`）、拆后台
   执行并自己当 supervisor：每 10–15 秒 `wait` + `task_state.py check`（心跳）+ `queue_poller.py extend`
   （续 D1 租约），`stop` 就 close、`veto/supplement` 就 steer，不阻塞后续消息；后到的补充/否决/叫停由
   新唤醒的 agent 查注册表后写成 directive（不自己重做），`orphaned` 的任务从 checkpoint 续或取消，写入
   状态文件，长任务在推送/部署/发送/删除等不可逆步骤前必须复查并服从。
   否决在单个工具调用执行中到达时，该调用结束后、下一步前生效，不是
   瞬间中断；已执行的不可逆步骤如实说明。并发上限 3，回复带上下文引用
   防乱序答非所问。会话上下文靠 `examples/convo_log.py` 的追加式日志接力。示例 prompt 见 `examples/agent-prompt.md`。
5. 上下文记忆（每批唤醒的是新 agent，靠文件接力，`examples/context_state.py`）：
   - 滚动会话摘要 `conversation-summary.json`：调度员处理前读、处理后更新
     （最近话题、未决问题、指代对象、近 12 轮要点，带锁自动限长），
     用来解析「它/那个/登录状态」这类指代。
   - 选择卡注册表 `card-registry.json`：`queue_poller.py send/reply` 带
     `--buttons` 时自动登记（问题原文、选项 action 含义、`--card-task`
     关联任务）；`claim` 时给按钮回调消息附 `card_context` 查回原文，
     不再出现只看到 action 猜不到问题。Worker `/send`（钉钉）与新版
     `/reply`、Telegram 路径返回 `card_instance_id` 精确登记；旧版
     `/reply`/Telegram 不返回 id 时以 pending 键登记、按 action 兜底查
     最近未点卡片。注册表保留 100 张/14 天。
   - 任务上下文包：`task_state.py start --background/--goal/--constraints/
     --cards`，`check/list` 输出完整上下文，新调度员无需原对话即可接手。`task_state.py` 现为崩溃安全
     （锁文件与数据文件分开、tmp+fsync+rename、boot_id/心跳判孤儿、`start --resume-from` 断点续做），
     CLI 与上下文包字段不变。
6. 资源上限（Free 套餐 10ms CPU/请求）：`reply-file` 由 poller 以原始二进制上传、Worker 手工拼
   multipart；入站媒体流式写分片（不整块缓冲）；`MEDIA_MAX_BYTES` / `REPLY_FILE_MAX_BYTES` 可调低
   （默认 20MB）。媒体分片只有总长戳上之后才发放，中途被杀的下载返回 502 而不是半截文件。
   库结构落后于代码时 Worker 返回 `schema mismatch` 并列出该跑的 migration，不要误判成钉钉故障。
   poller 的所有错误都是 `{ok:false,http_status,error,hint}`，按 `hint` 办。

测试：`cd worker && npm test`（42 项）；根目录 `python3 -m unittest test_queue_poller test_task_state
test_convo_log test_hook_poll`（`test_context_state` 需要 Linux 的 fcntl）。
     --cards`，`check/list` 输出完整上下文，新调度员无需原对话即可接手。

## Telegram 接入（可选，与钉钉共用队列）

同一套路：Telegram Bot webhook → Worker `/telegram/callback` → 同一个
D1 队列（`messages.channel='telegram'`）→ Muse 侧 5 秒轮询调度，
回复按 channel 自动路由（Bot API `sendMessage`，按钮为原生
inline keyboard，点后按钮清除、第一次点击生效，追问发新按钮）。
文本/图片/文件/语音入队，媒体 ≤1.5MB 存 D1；收到贴 🤔、回复后 👌。
与钉钉不同：**不需要企业权限、不需要自有域名**，`*.workers.dev`
地址 Telegram 就接受；不用自建卡片模板。

### 步骤

1. 在 Telegram 找 **@BotFather** → `/newbot` 按提示建 bot，拿到
   bot token。token 只填进 Worker Secret，**不进聊天/代码/日志**。
2. 已有 D1 数据库先跑迁移（新装跳过，`schema.sql` 已含该列）：
   `npx wrangler d1 execute dingtalk-relay --remote --file=worker/migrations/001-add-channel.sql`
   （或粘到 dashboard D1 Console；报 duplicate column 说明已跑过。）
   **迁移必须在部署新代码之前。**
3. 给 Worker 加三个 Secret（dashboard：Worker → Settings →
   Variables and Secrets → Add → 类型选 Secret；或
   `npx wrangler secret put <名称>`）：
   - `TELEGRAM_BOT_TOKEN`：BotFather 给的 token，本人粘贴；
   - `TELEGRAM_WEBHOOK_SECRET`：自己生成一串长随机字符；
   - `TELEGRAM_ALLOWED_CHAT_IDS`：允许入队的 chat_id，逗号分隔。
     未配置时所有 Telegram 消息一律拒绝入队（安全默认）。
4. 部署 Worker 后注册 webhook：token 和 secret 都在 Worker Secret 里，
   不用任何人把它们拿出来——调 Worker 的自助端点（Bearer
   `BROKER_TOKEN` 鉴权），由 Worker 自己调 Telegram `setWebhook`：

   ```bash
   python3 queue_poller.py telegram-setup \
     --broker-url https://<worker>.workers.dev
   python3 queue_poller.py telegram-webhook-info \
     --broker-url https://<worker>.workers.dev
   ```

   `telegram-setup` 默认把 webhook 注册为
   `<broker-url>/telegram/callback`，`--webhook-url` 可指定其它
   https 地址；响应不回显 token/secret。手动 curl 调
   `api.telegram.org/bot<token>/setWebhook` 也行，但 token 要经手，
   不推荐。

   Worker 逐请求校验 `X-Telegram-Bot-Api-Secret-Token` 头，不符返回 401。
5. 获取自己的 chat_id：先把 bot 加好友发一条消息，此时 allowlist
   未含你、消息被忽略，但 Worker 日志会打印一行
   `telegram ignored chat_id=<你的id>`（只记 id，不记内容）；
   把该 id 填入 `TELEGRAM_ALLOWED_CHAT_IDS` 并重新部署，再发一条
   应看到 🤔 并收到回复。也可以在 setWebhook 之前用 `getUpdates`
   看 `message.chat.id`。
6. 主动发 Telegram：`queue_poller.py send --channel telegram --text "..."`
   （默认发 allowlist 第一个 chat_id，`--chat-id` 可指定）。

群聊说明：bot 进群后默认开启隐私模式（privacy mode），只能收到
@它、回复它、或 `/` 命令消息；想收群里全部消息需在 BotFather
`/setprivacy` 关闭，且群 chat_id（负数）也要加入 allowlist。
私聊不受影响。注意 Telegram 在部分网络下需代理才能直连。

## API 参考

Worker 接口（除回调和 `/health` 外都需 `Authorization: Bearer <BROKER_TOKEN>`）：

| 接口 | 说明 |
|---|---|
| `GET/POST /dingtalk/callback` | 钉钉回调入口（签名校验；GET/check_url 为地址校验探针） |
| `POST /telegram/callback` | Telegram webhook 入口（secret_token 头校验 + chat_id allowlist） |
| `POST /telegram/setup` `{"url"?}` | Worker 用自己的 Secret 调 setWebhook（Bearer 鉴权，不回显 token/secret） |
| `GET /telegram/webhook-info` | getWebhookInfo（Bearer 鉴权） |
| `GET /health` | `{"ok":true,"version":...,"pending":n,"counts":{...},"stale_claimed":n,"dead":n}`，无鉴权，只报计数；库结构落后于代码时 500 `schema mismatch` 带该跑的 migration |
| `GET /queue/status` | pending 及各状态计数 |
| `POST /queue/claim` `{"limit":10,"by_conversation"?:true}` | 领取 pending，返回 `claim_token`/`attempts`（10 分钟未回复自动回队列并轮换 token）；`by_conversation` 一条 SQL 原子领走最老会话的**全部** pending（不受 `limit` 拆分，硬上限 50，超出部分在 `remaining` 里报告，同一 agent 立刻再 claim），本批共用一个新的 claim_token |
| `POST /queue/release` / `POST /queue/ack` / `POST /queue/extend` `{"id","claim_token"}` | 放回队列（attempts+1，满 5 死信）/ 标记已处理 / 续租 |
| `POST /queue/cleanup` | 手动跑一次每日保留清理（同 Cron Trigger 的代码路径），返回各表删除行数；只删 7 天前的已回复/死信消息及其媒体、分片、卡片，并清掉过期的 sessionWebhook；pending/claimed/replying 永不删 |
| `POST /reply` `{"id","text","buttons"?,"claim_token","progress"?}` | 按 channel 回复；重复/过期 token 409；长文本分块失败只补发未送达部分；`progress:true` 发文字但回到 claimed、保留 🤔、续租，最终回复不带它 |
| `POST /reply-file` | 回复文件（≤`REPLY_FILE_MAX_BYTES`，默认 20MB），默认标记已回复。poller 用二进制形式：`?id=&filename=&mark_replied=0` + 原始字节 body，claim token 走 **`X-Claim-Token` 头**（不进 URL/访问日志；query 里的 `claim_token=` 仍兼容旧 poller）；旧 JSON `{"id","filename","content_base64",...}` 仍可用 |
| `POST /send` `{"text","buttons"?,"channel"?,"staff_id"?,"conversation_id"?,"chat_id"?}` | 主动私聊/群聊（channel=telegram 发 Telegram） |
| `GET /media/<message-id>` | 下载入站媒体（≤20MB，超 1.5MB 分片存 `media_chunks`，流式落库；下载中途被杀返回 502 `media chunks incomplete`，更大只留 `oversize` 标记） |

`queue_poller.py` 子命令与上表一一对应：
`status` / `claim [--by-conversation]` / `reply [--progress]` / `reply-file [--then-text]` / `release` / `ack` / `extend` / `send` / `media` /
`telegram-setup` / `telegram-webhook-info`，
均需 `--broker-url https://<worker>.workers.dev`。

## 安全边界

- 钉钉 Client Secret 只存在 Cloudflare Worker Secrets 里，不进代码仓库、
  聊天或日志；Muse 侧只持有 `BROKER_TOKEN`（经安全连接器注入）。
- 只有 `ALLOWED_STAFF_IDS` 里的人发的消息会被处理，群里其他人 @机器人会被忽略。
- Telegram 同理：bot token 只存 Worker Secret；只有
  `TELEGRAM_ALLOWED_CHAT_IDS` 内的 chat 能入队，未配置全部拒绝；
  webhook 用 secret_token 校验来源。
- 入站媒体和消息内容存在你自己的 D1 里；回复文件限 workspace 内、
  扩展名白名单，配置文件发不出去。
- 安全输入卡（填密钥）和系统批准卡不能在钉钉里完成，那一步要回 Muse App，
  之后继续在钉钉聊。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| 钉钉后台报「消息接收地址校验失败」 | 校验服务器连不上 `*.workers.dev`（及部分免费托管域名）。给 Worker 绑自有域名再填回调地址；地址 GET 应返回 `success`。校验偶尔第一次失败、重试成功，先确认 GET 可达再重试发布 |
| 发消息没有 🤔 | 回调没到 Worker：查 `/health`、钉钉后台接收模式是否为 HTTP 且已发布新版本、域名证书是否生效 |
| 有 🤔 但没回复 | 消息已入队，Muse 侧没领取：查 hook 轮询和 `queue_poller.py status` 的 pending；`stale_claimed>0` 表示领取后 worker 死了，hook 会按 `pending+stale_claimed` 再唤醒，下一次 claim 领回；消息不会丢 |
| 卡片按钮点了没反应 | 多半是建卡没带 `callbackRouteKey` 或路由未注册（只设 `callbackType=HTTP` 不够）；确认 `CARD_CALLBACK_URL` 已设且与回调地址一致，Worker 日志看注册结果 |
| 回复 409 | 同一条消息已回复过，防重复机制，属正常 |
| 媒体取不到 | `media_ref` 为 `oversize:*`：超 20MB（或 `MEDIA_MAX_BYTES`）让用户压缩重发；`media_failed:*`：Worker 日志有原因；502 `media chunks incomplete`：下载中途被杀，等 claim 领回后让用户重发 |
| 每次 claim 都 502 且 detail 带 `no such column/table` | 已有库没跑 `worker/migrations/` 里的 002/003/004 就部署了新代码；按 detail 提示跑对应 migration |
| D1 越来越大 / 想立刻清理 | `POST /queue/cleanup`（Bearer）手动跑一次 7 天保留清理，响应里有各表删除行数；Cron Trigger 每天 03:17 UTC 自动跑，Dashboard 部署要手动在 Triggers 里加 || 改了配置不生效 | 钉钉应用改配置必须发布新版本；Worker 改变量/Secret 后要重新部署 |
| Telegram 发消息没反应 | 查三个 TELEGRAM_* Secret 是否齐全、chat_id 是否在 allowlist（Worker 日志有 ignored chat_id 行）、setWebhook 的 secret_token 是否与 Worker Secret 一致；`getWebhookInfo` 看 last_error_message |

`ALLOWED_STAFF_IDS` 怎么拿：先留空部署，自己给机器人发一条消息，
从 Worker 日志/D1 里看该消息的 `senderStaffId`，填入后重新部署；
之后非名单消息会被忽略。

## 复刻清单与不可复刻部分

照本仓库可复刻：Worker + D1 队列、验签/allowlist/去重、🤔/👌、
极简选择卡与按钮回调、媒体入站、主动 DM、hook 轮询脚本与 agent prompt
示例（`examples/`）、看门狗与提醒示例。

需要你自己准备、仓库给不了的：
- 钉钉企业与开发者权限、应用发布审核；
- Cloudflare 账号和一个自有域名（绑 Worker 自定义域名）；
- 极简卡模板要在自己组织里自建（步骤见上，模板 ID 不能跨组织复用）；
- Muse 本体及其 hook/连接器机制：本仓库的 Muse 侧是
  「hook 唤醒 + queue_poller 领取」的约定，换其他 agent 需按
  `examples/agent-prompt.md` 实现同样的领取/回复循环；
- `BROKER_TOKEN` 的安全注入方式取决于你的 agent 平台，
  原则是 token 不进代码、命令行和日志。

## 限制

- 不是实时聊天：hook 轮询间隔约 5 秒加处理时间，通常几十秒内回复，
  复杂任务更久。🤔 出现表示消息已入队；没出现说明回调没到，先查 Worker 健康。
- 入站媒体超过 1.5MB 不存 D1，只留 downloadCode 标记，过期后可能取不到。
- 群聊只处理 @机器人 的消息，且发送者仍须在 allowlist 内。

## 仓库文件

当前链路只用到 `worker/`（Worker 代码、D1 schema、测试）和
`queue_poller.py`。其余文件（`bridge.py`、`broker_helper.py`、`relay*/` 等）
不在当前链路中，仅作回滚/备选保留，部署时不用。
