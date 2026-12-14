# 钉钉 → Muse 转发桥接

让你在钉钉里给机器人发消息，由 Muse 本人（带记忆和工具的这个 Muse）处理并回复到钉钉。

## 工作原理

```
钉钉单聊 / 群里 @机器人
        │  Stream 长连接（出站连接，不需要公网 IP）
        ▼
bridge.py（运行在你自己的常开电脑/服务器上，持有钉钉密钥）
        │  消息进入本地 SQLite 队列，先回一句“收到”
        │  HTTP API：/pending（计数） /inbox（取消息） /reply（回消息）
        ▼
Muse 定时轮询 /pending，有新消息就取走、处理、把回复 POST 回来
        │
        ▼
bridge.py 通过 sessionWebhook（约 90 分钟有效）或机器人 OpenAPI 发回钉钉
```

为什么桥接程序要跑在你自己的设备上：钉钉需要 Client ID + Client Secret 两个凭据，
Muse 的安全连接器只能保存一个密钥，所以 AppSecret 不能、也不应该放进 Muse。
它只存在你设备上的 `.env` 文件里，不要发到任何聊天里。

预期体验：不是实时聊天。Muse 轮询间隔约 30–60 秒，加上处理时间，
通常 1 分钟左右收到回复；复杂任务会更久。付款、授权、验证码等确认仍在 Muse App 里完成。

## 前提

1. 你有钉钉企业/组织的管理员权限（能创建企业内部应用）。个人账号没有组织的话，
   先在钉钉里创建一个组织/团队并成为管理员。
2. 一台常开的 Windows / macOS / Linux 设备（桥接程序要一直运行；它关机期间的消息收不到）。
3. Python 3.10 或更高版本。
4. 推荐安装 Tailscale，让 Muse 通过你的私有网络访问桥接程序（见第 4 步）。

## 第 1 步：在钉钉开放平台创建机器人

1. 打开钉钉开放平台开发者后台（open-dev.dingtalk.com），用管理员账号登录。
2. **应用开发 → 企业内部开发 → 创建应用**，起个名字（例如“Muse 助手”）。
3. 进入应用，**应用能力 → 机器人**，开启机器人能力，填写机器人名称和简介。
4. **消息接收模式选 Stream 模式**（不要选 HTTP 回调，那需要公网地址），保存。
5. **权限管理**里开通机器人接收消息、发送消息相关权限。
6. **版本管理与发布**里发布一个版本（改了配置都要重新发布才生效）。
7. **凭证与基础信息**里记下 Client ID（原 AppKey）和 Client Secret（原 AppSecret）。
8. 在钉钉里找到这个机器人：单聊直接发消息；群聊需要先把机器人加进群，然后 @它。

菜单名称可能随钉钉改版略有不同，找不到时告诉 Muse 你看到的界面。

## 第 2 步：安装并配置桥接程序

解压本包后，在目录里执行：

```bash
# macOS / Linux
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env
chmod 600 .env
```

```powershell
# Windows PowerShell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
Copy-Item .env.example .env
```

编辑 `.env`，至少填：

- `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`：第 1 步记下的凭据。
- `RELAY_TOKEN`：一串长随机字符，生成方法：
  `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`

其他选项见 `.env.example` 里的注释。`.env` 和 `relay.db` 都是敏感文件
（数据库里存有可回复消息的 sessionWebhook），不要分享、不要提交到 Git。

## 第 3 步：本地自测，并锁定你的身份

启动：

```bash
./run.sh        # macOS / Linux
.\run.ps1       # Windows PowerShell
```

在钉钉里给机器人发一句“你好”。正常情况机器人会立刻回
“收到，我转交给 Muse 处理，稍等。”（这是桥接程序的自动确认，此时 Muse 还没接上，不会有正式回复。）

然后在桥接设备上查看队列（把 token 换成你 .env 里的 RELAY_TOKEN）：

```bash
curl http://127.0.0.1:8765/pending
curl -H "Authorization: Bearer <RELAY_TOKEN>" http://127.0.0.1:8765/inbox
```

`/inbox` 返回里有你的 `sender_staff_id`。把它填进 `.env` 的 `ALLOWED_STAFF_IDS` 后重启桥接程序。
**这一步很重要**：之后只有你本人发的消息会被转发，群里其他人 @机器人会被忽略，
避免别人借你的 Muse 做事。

注意：上面这条测试消息已经被 `/inbox` 取走（状态 claimed），10 分钟后会自动回到待处理队列；
Muse 接上后会处理它，或者你再发一条新的即可。

## 第 4 步：让 Muse 能访问桥接程序

二选一，推荐 A。

### A. Tailscale 私有网络（推荐）

1. 在桥接设备上安装 Tailscale 并登录你的账号，记下它的 tailnet IP（100.x.y.z）。
2. `.env` 里设置 `RELAY_BIND=<桥接设备的 tailnet IP>`，重启桥接程序。
3. 告诉 Muse 桥接设备的 tailnet IP 或 MagicDNS 名称。Muse 会申请加入你的
   Tailscale 网络（给你一个批准链接，你点批准），然后把 Muse 的 tailnet IP 告诉你。
4. 把 Muse 的 IP 填进 `.env` 的 `RELAY_ALLOWED_IPS` 并重启。这样只有 Muse 能访问队列 API。
   这种私有网络 + IP 白名单模式下 `RELAY_TOKEN` 可以留空（Muse 的安全连接器
   只能在 HTTPS 请求里带保存的密钥，tailnet 内的明文 HTTP 带不了）；
   如果你用 `tailscale serve` 给桥接程序套了 HTTPS 和 MagicDNS 域名，
   则保留 token，Muse 会通过安全连接器保存它。

### B. 公网 HTTPS（自己的服务器/域名或隧道）

把桥接程序放在有 HTTPS 域名的服务器上，或用隧道把本地 8765 端口暴露为 HTTPS。
必须设置 `RELAY_TOKEN`。把 HTTPS 地址告诉 Muse，token 不要发在聊天里——
Muse 会给你一个安全填写页面，你在那里填 token。

## 第 5 步：Muse 侧接线（由 Muse 完成）

拿到地址后，Muse 会：

1. 建一个轮询检查（约每 30–60 秒看一次 `/pending`，只看计数、不看内容）；
2. 有新消息时取走 `/inbox`，在对话里处理；
3. 把回复 POST 到 `/reply`，由桥接程序发回钉钉；
4. 在 Muse 对话里同步一份简要记录，方便你回看。

之后你就可以在钉钉里发消息了。想停用时告诉 Muse，它会关掉轮询；
你也可以随时停掉桥接程序或在钉钉开放平台禁用应用。

## 限制（v1）

- 入站只转发文本。图片会变成一句“[图片消息…]”提示；语音、文件暂不支持入站。
- 出站可发文件：`POST /reply-file` 把 workspace 内的文件（≤20MB，常见文档/图片类型）
  上传钉钉媒体并以文件消息发出；需要应用开通媒体上传与机器人发送权限。
- 桥接设备关机/断网期间，钉钉消息可能丢失（Stream 长连接断开时无队列保障）。
- 回复优先用 sessionWebhook（约 90 分钟有效），过期后自动改用机器人 OpenAPI；
  OpenAPI 需要应用已开通机器人发送权限，否则超时回复会失败并记在数据库 `error` 字段。
- 群聊里只有 `ALLOWED_STAFF_IDS` 里的人 @机器人才会转发；机器人回复时会 @你。
- 同一条消息重复投递会被去重；已回复的消息不会重复回复。

## 排错

| 现象 | 检查 |
|---|---|
| 机器人完全没反应 | 应用是否发布了新版本；接收模式是否为 Stream；桥接程序日志是否报连接错误；Client ID/Secret 是否填对 |
| 有“收到”但一直没有正式回复 | Muse 侧轮询是否已建好；桥接设备是否在线；`RELAY_ALLOWED_IPS` 是否包含 Muse 的 IP；看 `/pending` 计数是否在涨 |
| 只有你发的不转发、别人发的却转发 | `ALLOWED_STAFF_IDS` 填错或没重启 |
| 回复失败（日志 reply failed） | sessionWebhook 已过期且 OpenAPI 发送权限未开通；或 robotCode 不对（一般等于 Client ID） |
| 启动时报 Refusing to bind | 绑了非本机地址但没设 `RELAY_TOKEN`/`RELAY_ALLOWED_IPS`，这是安全保护，按提示补上 |

## API 参考（给 Muse 侧用）

| 接口 | 说明 |
|---|---|
| `GET /health` | `{"ok": true, "pending": n}` |
| `GET /pending` | 只返回待处理计数，不含内容；`PUBLIC_PENDING=0` 时需要 token |
| `GET /inbox?limit=10` | 取走待处理消息（标记 claimed，10 分钟未回复自动回到队列）；不返回 sessionWebhook |
| `POST /reply` `{"id": "...", "text": "..."}` | 回复到钉钉；重复回复返回 409 |
| `POST /reply-file` `{"id": "...", "path": "...", "filename": "..."}` | 发文件给发送者（path 须在 `RELAY_FILE_ROOT` 内，默认 `~/workspace`）；不标记已回复，可再跟一条文本 `/reply` |
| `POST /release` `{"id": "..."}` | 把 claimed 的消息放回队列 |

除 `/pending` 外，接口都校验 `RELAY_ALLOWED_IPS`（若设置）和
`Authorization: Bearer <RELAY_TOKEN>`（若设置）。

## 票据代理模式（桥接跑在 Muse 机器上，推荐）

不想让桥接程序跑在自己设备上时，用这个模式：

```
钉钉 ──Stream──► bridge.py（Muse 机器，只监听本机）
                      ▲ 短期 ticket / accessToken（只在内存里）
                 broker_helper.py（Muse 调用，凭据走安全连接器）
                      │ Bearer BROKER_TOKEN（connector 保管）
                      ▼
                 Cloudflare Worker（worker/ 目录，免费）
                      │ 用 Worker Secrets 里的 Client ID/Secret
                      ▼
                   钉钉开放平台
```

部署顺序：

1. 按第 1 步创建钉钉企业内部应用机器人（Stream 模式），记下 Client ID/Secret。
2. 注册免费 Cloudflare 账号，部署 `worker/` 里的 Worker
   （dashboard 粘贴 `worker/src/index.js`，或 `npx wrangler deploy`）。
3. 在 Worker 的 Settings → Variables and Secrets 里添加三个 Secret：
   `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`BROKER_TOKEN`
   （BROKER_TOKEN 是你自己生成的一串长随机字符，例如在自己电脑上运行
   `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`）。
   这三个值都不要发到聊天里。
4. 把 Worker 的 `https://....workers.dev` 地址和 Client ID 告诉 Muse。
   Muse 会给你一个安全填写页面，你在那里填 BROKER_TOKEN，
   它存进 Muse 的安全连接器（`custom.dingtalk-broker`），不经过聊天。
5. Muse 在自己机器上以票据模式启动桥接（`BROKER_URL` 指向 Worker，
   不设置 `DINGTALK_CLIENT_SECRET`），并建轮询检查：
   桥接需要 ticket 时自动取票据连接；有新消息时取走处理并回复。

桥接的 `/status` 接口会报告 `needs_ticket` / `has_access_token`；
`/ticket`、`/access-token` 只接受本机投递，票据和 token 只存内存、不落盘、不进日志。

## 功能（2026-12-14）

- **表情确认**：收到消息在用户气泡贴 🤔思考中，回复成功后撤回并贴 👌搞定啦（`ACK_MODE=emotion`，失败不影响主流程）。
- **AI 流式卡片**：`CARD_MODE=on_demand`（默认）时普通回复走纯文字气泡，只有显式 `POST /reply-stream {"id","text"}` 流式进度或带按钮时才出卡片，避免公共模板的边框和底部 👍👎 出现在每条回复上；`CARD_MODE=always` 则每条入站消息先投放 AI 卡片占位。流式卡用钉钉公共模板（`CARD_TEMPLATE_ID` 可换自有模板），最终 `POST /reply` 定稿；卡片失败自动回退普通文本。需要应用开通 **Card.Instance.Write** 与 **Card.Streaming.Write** 权限（钉钉开发者后台 → 应用 → 权限管理 → 搜索 Card 开通 → 发布新版本），未开通时自动走文本。
- **极简选择卡片**：带按钮的选择回复不用公共 AI 模板，而是自建的极简模板（无标题、无底部 👍👎，只留正文 + 横排按钮，确认类蓝色、取消类灰色）。在钉钉卡片搭建平台建模板时需要两个变量：`content`（Markdown 正文）和 `btns`（按钮数组的 JSON 字符串，每个按钮含 `text`/`color`/`status`/`event`，回调按钮的 event 为 `sendCardRequest` 并在 params 里带 `action`）；发布后把模板 ID 填进 `.env` 的 `CHOICE_CARD_TEMPLATE_ID`（见 `.env.example`）。不填则用代码里的默认模板 ID，那是原作者组织的模板，在你自己的组织里可能用不了，建议换成自己的。
- **互动按钮**：`POST /reply` 可带 `buttons:[{"text":"确认","action":"confirm"}]`，点击经 Stream 回调入队为 `[卡片按钮] action=...` 消息；带 `url` 的按钮为跳转按钮。一张卡的按钮只认第一次点击：点后按钮立即消失，连点或再点另一个按钮都会被忽略。若回复一条按钮回调时又带了新按钮（追问确认），桥会新发一张选择卡而不是复用已点击的旧卡，否则新按钮的点击会被当成重复点击忽略。
- **入站媒体**：图片/语音/视频/文件自动下载到 `inbox-media/`，队列文本给出路径与处理提示（语音由 agent 转文字）。
- **主动私聊/群聊**：`POST /send {"text":...}` 默认发给 allowlist 第一位用户，可指定 `staff_id`/`conversation_id` 与 `buttons`；群聊只处理 @机器人 的消息，发送者 allowlist 仍生效。
- **自愈**：Stream 断开进程不死，标记 `needs_ticket`/`needs_access_token` 等待 broker_helper 投递新票据/token。

密钥说明：DingTalk Client Secret 只放在 Cloudflare Worker Secrets（`worker/` 票据代理）或你自己设备的 `.env`，绝不进代码仓库、聊天或日志；桥接只持有短时 ticket/access-token（内存）。
