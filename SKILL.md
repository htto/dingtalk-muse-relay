---
name: dingtalk-relay-setup
description: 把钉钉机器人消息转发给一个 AI agent（Muse 或其它 agent）并回复。钉钉 HTTP 回调 → Cloudflare Worker 验签 → D1 队列 → agent 轮询领取 → 回复。当用户想在钉钉里和自己的 agent 聊天、或要复刻/部署 dingtalk-muse-relay 时使用。
---

# 钉钉 → Agent 转发桥接：端到端搭建

照本文件逐步做，每步做完先验证再下一步。原理与接口细节见 [README.md](README.md)。

## 角色分工（先讲清）

| 步骤 | Agent 可自动做 | 必须人类做 |
|---|---|---|
| 写代码、建 D1/schema、部署 Worker、改配置 | ✅（有浏览器/CLI 权限时） | 批准授权卡 |
| 注册 Cloudflare / 钉钉账号、扫码登录 | ❌ | ✅ 本人扫码/登录 |
| 购买或绑定自有域名 | ❌ | ✅ 本人购买/确认 DNS 托管 |
| 填 Client Secret、BROKER_TOKEN 等密钥 | ❌ 绝不经聊天 | ✅ 本人粘贴到平台 Secrets / 安全连接器 |
| 钉钉后台发布应用版本 | ✅ 可代操作 | 组织审核（如有） |
| 发测试消息、点测试按钮 | ❌ | ✅ 本人在钉钉操作一次 |

铁律：密钥不进聊天、代码、日志、截图。需要填密钥时停下来，让人类在平台页面或安全输入卡里填。

## 前置条件

- 一个钉钉组织，操作者有开发者权限（能创建企业内部应用）。
- 一个 Cloudflare 账号（免费档够用，不用绑卡）。
- 一个自有域名（见阶段 2；没有域名先办域名，其余步骤可并行）。
- Agent 侧能定时轮询并被唤醒（Muse 的 hook，或其它 agent 的 cron/事件机制），
  且有安全存放 `BROKER_TOKEN` 的方式（连接器/密钥管理，不落盘明文）。

## 阶段 1：钉钉应用与机器人

1. 打开钉钉开放平台（open-dev.dingtalk.com），选择组织 → 应用开发 →
   企业内部应用 → 创建应用，开启「机器人」能力。
2. 权限管理开通：机器人接收/发送消息、**Card.Instance.Write**、
   **Card.Streaming.Write**（选择卡片需要）。
3. 记下 Client ID；Client Secret 只在阶段 3 由人类粘贴进 Worker Secrets，
   agent 不查看、不记录。
4. 机器人消息接收模式先留着，阶段 4 再切 HTTP 并发布。
   注意：钉钉改任何配置都要「发布新版本」才生效，可见范围保持最小（仅本人）。

验证：应用已创建、机器人能力开启、权限已开通。

## 阶段 2：自有域名与二级域名

为什么必须：钉钉的回调地址校验连不上 `*.workers.dev`（实测报错
「消息接收地址校验失败」），部分免费托管域名同样失败。自有域名绑 Worker 后校验可通过。

1. 域名来源（人类决定）：已有域名直接用；没有就在任意注册商买一个便宜域名
   （年费几十元量级）。免费二级域名服务不稳定、随时可能收回，不推荐用于长期通道。
2. 把域名接入 Cloudflare：Cloudflare 添加站点 → 按提示在注册商处把 NS 改为
   Cloudflare 给的两个 nameserver → 等待生效（分钟到数小时）。
3. 二级域名不用单独「申请」：域名托管在 Cloudflare 后，
   `dingtalk.<你的域名>` 这样的子域名在绑 Worker 自定义域时自动建 DNS 记录和证书
   （阶段 3 第 5 步），无需手动加记录。

验证：Cloudflare 里域名状态 Active。

## 阶段 3：Cloudflare Worker + D1

1. 建 D1 数据库 `dingtalk-relay`（dashboard 或 `npx wrangler d1 create dingtalk-relay`）。
2. 执行 `worker/schema.sql` 建表（messages/media/cards）。
3. 部署 `worker/src/index.js` 为 Worker（dashboard 编辑器上传或 wrangler deploy），
   绑定 D1，变量名 `DB`。
4. Secrets（人类粘贴，agent 不看值）：
   `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`BROKER_TOKEN`
   （自己生成一串长随机字符）。
5. Worker → Settings → Domains & Routes → 添加自定义域名
   `dingtalk.<你的域名>`，等证书生效。
6. 变量：`CARD_CALLBACK_URL=https://dingtalk.<你的域名>/dingtalk/callback`；
   `ALLOWED_STAFF_IDS` 先留空（阶段 5 获取后再填）；
   `CHOICE_CARD_TEMPLATE_ID` 阶段 6 填自己的模板。

验证：`https://dingtalk.<你的域名>/health` 返回 `{"ok":true,"queue":true,"pending":0}`；
`GET /dingtalk/callback` 返回 `success`。

## 阶段 4：钉钉切 HTTP 回调并发布

1. 机器人设置：消息接收模式选 **HTTP 回调**，地址填
   `https://dingtalk.<你的域名>/dingtalk/callback`。
2. 保存并发布新版本（可见范围不变）。
3. 若报「消息接收地址校验失败」：先确认上一步 GET 返回 success、证书已生效，
   再重试发布（偶尔第一次失败、重试成功）。不要改回 workers.dev 地址。

验证：发布成功，版本已上线。此时给机器人发消息应能看到 🤔（入队），
但还没有回复——agent 侧还没接（阶段 7）。

## 阶段 5：allowlist

1. 本人给机器人发一条消息。
2. 从 Worker 日志或 D1 里看该消息的 `senderStaffId`。
3. 填入 `ALLOWED_STAFF_IDS`（多个逗号分隔），重新部署 Worker。
   之后非名单消息一律忽略，群聊还需 @机器人。

验证：名单内消息入队（🤔 出现），名单外不入队。

## 阶段 6：极简选择卡模板（可选但推荐）

1. 钉钉卡片搭建平台新建模板：变量 `content`（Markdown 正文）、
   `btns`（按钮数组 JSON 字符串，回调按钮 event=`sendCardRequest`，
   params 带 `action`）。不要标题、不要 👍👎 页脚。
   `content` 是 Markdown，单个 `\n` 渲染成空格；Worker 已自动把每行
   提升为独立段落（行间加空行），正文一行一条写即可，选项逐行显示。
2. 发布模板，模板 ID 填入 `CHOICE_CARD_TEMPLATE_ID`，重新部署。
   模板不能跨组织复用，必须在自己组织建。
3. 按钮回调靠 Worker 自动注册 `callbackRouteKey`（默认 `muse-choice-card`）
   到 `CARD_CALLBACK_URL`，无需在钉钉后台另配事件订阅；
   只设 `callbackType=HTTP` 不带 routeKey 点击不会投递（代码已处理）。

验证：阶段 8 点一次测试卡。

## 阶段 7：Agent 侧轮询（websocket 的替代）

本方案没有 websocket 长连接：钉钉主动 POST 到 Worker，agent 侧轮询队列。
好处是 agent 重启/离线不丢消息（消息在 D1 里等）。

1. `BROKER_TOKEN` 存入 agent 的安全连接器/密钥管理，`queue_poller.py`
   请求时注入；token 不出现在代码、命令行、日志。
2. 轮询：每 5 秒查 `https://dingtalk.<你的域名>/health` 的 `pending`
   （公开接口，只报计数，轮询脚本无需凭据；示例 `examples/hook-poll.sh`）。
   pending > 0 时唤醒 agent。间隔可调：5 秒约 1.7 万次请求/天，
   仍在 Cloudflare 免费额度（10 万次/天）内；2 秒约 4.3 万次/天也够。
   其它 agent 没有 hook 时，用 cron/定时任务同理：查 pending，有才领取处理。
3. 领取与回复循环（示例 prompt：`examples/agent-prompt.md`）：
   - `queue_poller.py claim --broker-url https://<worker>.workers.dev --limit 10`
     （poller 走 workers.dev 即可；注意连接器凭据通常绑定该域名）
   - 处理消息；媒体用 `media` 子命令下载后再读（语音转写、图片/文件直读）。
   - `reply --id <id> --text "..."` 回复；选择题加 `--buttons`；
     文件 `reply-file`（默认标记已回复，后跟文本加 `--then-text`）；
     处理不了 `release`（attempts 满 5 死信），不用回复 `ack`。
     reply/reply-file/release/ack 带 claim 的 `--claim-token`，长任务
     超过 10 分钟用 `extend` 续租，否则回收后旧 token 回复被拒。
   - 领取后 10 分钟未回复消息自动回队列（lease，attempts+1、token 轮换），
     不会卡死也不会被旧 agent 重复回复；重复回复返回 409。
   - 媒体 1.5–20MB 分片存 D1；下载失败留 `media_failed:` 标记；
     claim 等媒体落定最多 30 秒。已有库升级先按序跑 migrations 001–004（004 补旧库缺的 `msg_id` 列，
     缺它入队 INSERT 直接失败、无 🤔；报 duplicate column 的跳过该句）。
   - 主动私聊用 `send`（任务完成、需人类决策时）。
   - 发送结果不明确（网络错误）时不要重发，可能已送达，重复比丢失更糟。
   - 调度模式（推荐）：整批领取后先分诊。简单问题当场答；长任务登记共享
     状态（`examples/task_state.py`）、后台执行、先回进展，不堵队列；
     后到的补充/否决/叫停优先写入状态，长任务在不可逆步骤（推送/部署/
     发送/删除）前必须复查状态并服从，后到否决优先于先前指令。并发
     上限建议 3，回复带上下文引用防乱序。边界：否决在单个工具调用中
     到达时调用结束后生效，已执行的不可逆步骤只能如实说明、无法撤销。
   - 上下文记忆（`examples/context_state.py`，与 task_state 同目录部署）：
     处理前读滚动摘要（`context_state.py summary`：话题/未决/指代对象/
     近 12 轮），处理后 `summary-update` 写回；发选择卡带
     `--card-task/--card-context` 自动登记注册表，按钮回调在 claim 输出
     的 `card_context` 里查回问题原文与选项含义（查不到如实说，不要猜）；
     长任务 `task_state.py start` 带 `--background/--goal/--constraints/
     --cards` 上下文包。摘要/注册表带锁、限长（12 轮 / 100 卡 14 天）。
4. 看门狗：定期查 `/health` 的 pending/stale_claimed/dead 与 version，异常主动通知人类
   （示例 `examples/watchdog-and-reminders.md`）。

验证：`queue_poller.py status` 正常返回计数。

## 阶段 8：端到端验收（只让人类操作两次）

1. 人类在钉钉发一条测试消息 → 应出现 🤔 → agent 回复 → 🤔 撤下、👌 出现。
2. Agent 发一张选择卡，人类点一次按钮 → 点击入队、agent 收到并回复。
   一次只让人类做一个动作，不要反复点测试卡。
3. 群聊 @机器人测一次（可选）。

完成标准：文字往返、按钮回调、主动 DM 三条都通；`/health` pending 回到 0。

## 阶段 9：Telegram 接入（可选，与钉钉共用队列）

同一套路，Worker 多一个 `/telegram/callback` 入口，消息进同一 D1
队列（`channel='telegram'`），阶段 7 的轮询调度不变，回复按
channel 自动路由。比钉钉省：不用企业权限、不用自有域名
（workers.dev 即可）、按钮是原生 inline keyboard、不用卡片模板。

1. 人类在 Telegram 找 @BotFather → `/newbot` 建 bot。token 只由
   人类粘贴进 Worker Secret，agent 不查看、不经聊天传递。
2. 已有 D1 先跑迁移再部署新代码（顺序不能反）：
   `worker/migrations/001-add-channel.sql`（新装跳过）。
3. Worker 加三个 Secret（dashboard：Worker → Settings → Variables
   and Secrets，或 `wrangler secret put`）：`TELEGRAM_BOT_TOKEN`、
   `TELEGRAM_WEBHOOK_SECRET`（自生成长随机串）、
   `TELEGRAM_ALLOWED_CHAT_IDS`（先可留空/不填，此时全部拒绝入队）。
4. 注册 webhook：不要让人类把 token 发聊天或自己 curl。部署后
   agent 调 Worker 自助端点（Bearer `BROKER_TOKEN`），Worker 用自己
   的 Secret 调 `setWebhook`，token/secret 不离开 Worker：

   ```bash
   python3 queue_poller.py telegram-setup \
     --broker-url https://<worker>.workers.dev
   python3 queue_poller.py telegram-webhook-info \
     --broker-url https://<worker>.workers.dev
   ```

5. 获取 chat_id：人类给 bot 发一条消息 → Worker 日志打印
   `telegram ignored chat_id=<id>`（只记 id 不记内容）→ 填入
   `TELEGRAM_ALLOWED_CHAT_IDS` 重新部署。
6. 群聊：默认隐私模式只收 @bot/回复/命令；收全部需 BotFather
   `/setprivacy` 关闭，并把群 chat_id（负数）加入 allowlist。

验证：人类发一条消息 → 🤔 → agent 回复 → 👌；发带按钮回复，
人类点一次 → 点击入队、按钮消失、agent 回复。主动发：
`queue_poller.py send --channel telegram --text "..."`。
没反应先查：三个 Secret 齐全？chat_id 在 allowlist？
setWebhook 的 secret_token 与 Worker Secret 一致？
`getWebhookInfo` 的 last_error_message 说了什么？

## 失败与回滚

| 现象 | 处理 |
|---|---|
| 回调地址校验失败 | 见阶段 4；确认自定义域 GET success 后重试发布 |
| 无 🤔 | 回调没到：查接收模式/发布版本/证书/`/health` |
| 有 🤔 无回复 | 已入队，agent 侧轮询/领取问题；消息不丢，修好自动领取 |
| 按钮无反应 | 查 `CARD_CALLBACK_URL` 与回调地址一致、模板 ID 为本组织、Worker 日志 routeKey 注册结果 |
| 部署/登录卡授权 | 停下等人类批准，不绕过；文字通道不受影响时先告知人类 |

回滚：钉钉后台接收模式改回 Stream 并发布，即恢复旧长连接方式（若有旧桥进程再拉起）；
Worker/D1 保留不删，修好后可再切 HTTP。

## 安全边界

- Client Secret 只在 Worker Secrets；agent 只持有 BROKER_TOKEN。
- 只有 allowlist 内的人能触发 agent；安全输入卡/批准卡回 agent 自己的 App 完成，
  不在钉钉里填密钥。
- 入站媒体 ≤1.5MB 存 D1，超限只留 downloadCode 标记（会过期）。
