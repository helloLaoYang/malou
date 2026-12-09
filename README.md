# 吗喽

「冯杨的吗喽」是跑在这台 Mac 上的飞书监听进程。默认模式是 `forward`：它只听「开发测试」这一个群里 **@ 本机器人** 的消息，也接收这个应用发出的卡片按钮点击。两种事件都 POST 到 Grok Bot 的 webhook。这个模式不启动 Codex。除了卡片回调必须当场返回的 toast 和更新后的卡片，它不往飞书另发消息。

本机的 Codex 路径还在，只有显式设置 `MALOU_MODE=codex` 时才会走。默认启动不需要 `INFRA_MON_ROOT`、Codex 或分类模型。

launchd 标签：`cn.mimiron.lark-mention`。

## 架构

```mermaid
flowchart TD
  subgraph feishu [飞书]
    Group["开发测试群"]
  end
  subgraph daemon ["本机守护进程 cn.mimiron.lark-mention"]
    WS["WSClient 长连接"]
    Filter["过滤：群 + @ 本机器人"]
    Dedupe["SQLite 按 message_id 去重"]
    Extract["issue 号 / GitHub URL / 新建会话"]
    Card["卡片回调 card.action.trigger"]
    Store["~/.local/state/lark-mention"]
  end
  Grok["GROK_WEBHOOK_URL"]
  Group --> WS --> Filter
  Filter -->|忽略并记日志| Store
  Filter --> Dedupe --> Extract --> Grok
  Extract --> Store
  WS --> Card -->|立刻回 toast 和只读卡片| Group
  Card -->|异步 POST| Grok
```

模块：

| 路径                         | 职责                                                       |
| ---------------------------- | ---------------------------------------------------------- |
| `src/config.ts`              | 环境变量 + JSON 配置。缺必填项退出码 78                    |
| `src/forward/forwarder.ts`   | 默认路径：过滤、去重、POST webhook，不发飞书消息           |
| `src/forward/payload.ts`     | 消息转发 JSON，`type` 为 `feishu.message`                  |
| `src/forward/card-action.ts` | 卡片点击：立刻回卡片，再异步 POST `feishu.card_action`     |
| `src/forward/webhook.ts`     | 5xx 和网络错误退避重试，4xx 不重试                         |
| `src/secrets.ts`             | 从 env 文件或 macOS Keychain 读 webhook token，不写日志    |
| `src/feishu/lark.ts`         | `@larksuiteoapi/node-sdk` 长连接。转发模式不用它发消息     |
| `src/feishu/filter.ts`       | 只放行配置群里 @ 到本机器人的消息                          |
| `src/session/issues.ts`      | 抽取 `#830` 和 GitHub issue/PR 链接。同一编号保留 URL 形式 |
| `src/session/store.ts`       | 本进程自己的 SQLite + JSONL                                |
| `src/router/orchestrator.ts` | 仅 `MALOU_MODE=codex`：把消息交给本机 Codex                |
| `deploy/`                    | launchd plist 与安装脚本                                   |

## 行为规则

1. **只听一个群里的 @。** `chat_id` 必须是「开发测试」。没 @、@ 的不是这个机器人、群不对，都会记一条过滤日志后丢掉。原因包括 `chat not allowed`、`mentions missing`、`bot is not mentioned`、`sender is bot`。
2. **转发模式不另发飞书消息。** 不回帖、不发表情、不发「已读」。卡片点击只在回调响应里返回 toast 和一张去掉按钮的卡片。
3. **每条受理的 @ 都 POST 一次 JSON。** 地址是 `GROK_WEBHOOK_URL`，头是 `Authorization: Bearer $GROK_WEBHOOK_TOKEN` 和 `Content-Type: application/json`。字段见下面的 payload。
4. **5xx 和网络错误会重试。** 默认最多 4 次，间隔 250ms、1s、2s，之后记为 `failed`。4xx 记为 `rejected`，不重试。
5. **重启不会把已经送出的消息再送一次。** SQLite 里 `sent`、`rejected` 和还在 `sending` 的记录都不会再 POST。`queued` 和 `failed` 会在启动时再试，因为上次没有送达。
6. **同一条飞书消息只处理一次。** 用 `message_id` 去重。
7. **issue 抽取。** `#1166` 和 `https://github.com/.../issues/1166` 合成同一个编号，并保留 URL。正文里的「新建一个会话」会把 `is_new_session_request` 设为 true。`topic_title` 固定为 null，因为这个模式不回飞书去读话题标题。

### Webhook payload

消息和卡片用 `type` 区分。消息仍带原来的 `event_type`，已经在收的一方可以继续认这个字段。

`feishu.message`：

```json
{
  "type": "feishu.message",
  "event_type": "feishu.mention",
  "chat_id": "oc_xxx",
  "thread_id": "omt_xxx",
  "root_message_id": "om_root",
  "message_id": "om_xxx",
  "sender_open_id": "ou_xxx",
  "sender_name": null,
  "text": "@冯杨的吗喽 …",
  "topic_title": null,
  "issues": [1166],
  "github_urls": ["https://github.com/mimironhz/issues/issues/1166"],
  "is_new_session_request": false,
  "received_at": "2026-12-03T00:00:00.000Z"
}
```

`thread_id`、`sender_open_id`、`sender_name` 没有时是 null。`root_message_id` 没有根消息时等于 `message_id`。`received_at` 是 UTC ISO。

`feishu.card_action`：

```json
{
  "type": "feishu.card_action",
  "event_id": "evt_xxx",
  "token": "card-update-token",
  "operator": {
    "open_id": "ou_xxx",
    "union_id": "on_xxx",
    "user_id": "user_xxx",
    "name": "张三"
  },
  "chat_id": "oc_xxx",
  "open_message_id": "om_xxx",
  "action": {
    "value": { "action": "server_release_confirm" },
    "form_value": { "pr_1276": true, "env_weixian": true, "remark": "SQL 已执行" },
    "name": "btn_confirm_release"
  },
  "timestamp": "2026-12-09T03:03:00.000Z"
}
```

`token` 是这一次点击的卡片更新 token，不是应用的 Verification Token。`union_id`、`user_id`、`name` 没有就不出现。回调里通常没有 `operator.name`，也没有原卡片。飞书 `im.v1.message.get?card_msg_content_type=raw_card_content` 返回的是 `{"json_card":"..."}` 内部渲染树，不能当作卡片再发回去。

发卡片的一方要在两个按钮的 `behaviors[].value` 里加上同一个文件名（只要文件名，不能带目录）：

```json
"value": {
  "action": "server_release_confirm",
  "card_file": "release-20261209.json"
}
```

暂缓按钮同样加 `"card_file": "release-20261209.json"`，`action` 仍是 `server_release_postpone`。文件内容是发出去的那份 schema 2.0 卡片 JSON，放在 `~/.local/state/lark-mention/card-test/`（或 `LARK_MENTION_CARD_DIR`）。吗喽只读这个目录里的文件名，拒绝 `..` 和子目录。

找到文件就按 `form_value` 把原卡片锁住再交回：勾选框禁用并保持本次勾选，备注禁用，两个按钮禁用，`update_multi` 为 true，标题改成绿色「已确认发布」或橙色「已暂缓」，旁边用 `person` 组件（`show_name: true`，不用 `<at>`）和提交时间。表单外的只读段落，例如「④ 纯前端 PR（无需服务端确认）」，原样保留；没有这段也可以。找不到文件、或消息接口只给了 `json_card` 时，仍会转发这次点击，并回一张没有按钮的摘要卡（状态标题、人员、勾选的 PR / 环境和备注）。

同一张卡片（同一个 `open_message_id`）再点一次，只回 toast「已处理，请勿重复提交」，不再转发。这条记录写在本进程的 SQLite 里，重启之后仍然有效。第一次点击即使锁不上原卡片也会转发。

读消息需要权限「获取单聊、群组消息」（`im:message:readonly`），机器人要在这个群里。人员组件若显示未知用户，再开通「获取用户基本信息」（`contact:user.base:readonly`）。两项都要发布新版本后才生效。

回调已经带了姓名时，webhook 的 `operator.name` 仍会带上；没有姓名时不编造。webhook 在回卡片之后才发。5xx 和网络错误最多再试 2 次。

`MALOU_CARD_OPERATOR_ALLOWLIST` 是逗号分隔的 open_id。留空则谁都可以点。不在名单里的人只收到 toast「无权限操作」，卡片保持原样，也不会转发。

### Codex 可选模式

`MALOU_MODE=codex` 才需要 `INFRA_MON_ROOT`、`CODEX_ALLOWED_ROOT` 和能找到的 `codex`。那条路径仍然只在话题里回复、把工作目录锁在检出目录里，并用本进程自己的 SQLite，不去打开 Codex 的 `state_5.sqlite`。默认安装不要设这个变量。

## 飞书应用要开的权限和事件

应用类型：企业自建应用，并打开机器人能力。事件订阅方式选 **使用长连接接收事件**（先在本机把进程跑起来，开发者后台才能保存这种订阅方式）。Node SDK 需要 `>= 1.24.0`（本仓库使用当前的 `@larksuiteoapi/node-sdk`）。

订阅事件：

- `im.message.receive_v1`（接收消息）

卡片按钮要额外做这几步。发卡片的飞书应用必须就是这台进程登录的应用，否则点击不会进这条长连接。先把进程跑起来，开发者后台才能保存长连接。

1. 权限管理里开通 `im:message:send_as_bot`（以应用身份发消息），以及 `im:message:readonly`（获取单聊、群组消息，用来在点击后读回原卡片）。
2. 事件与回调 → 回调配置，订阅方式选 **使用长连接接收回调**。
3. 添加回调 **卡片回传交互**，事件名 `card.action.trigger`。
4. 版本管理与发布里创建并发布一个新版本。权限和回调改完不发布不会生效。

转发模式不通过发消息接口回帖。卡片点击的 toast 和更新后的卡片是长连接回调的返回值。`MALOU_MODE=codex` 不注册这个回调。

把机器人拉进「开发测试」，并确认这个群允许「以话题形式回复」。`chat_id` 以 `oc_` 开头，可从收到的消息事件或飞书开放平台的调试工具里抄。

App ID 必须是 `cli_` 加 16 位十六进制。官方 SDK 的长连接客户端不接受别的格式，填错时进程会以配置错误退出。

## 配置

环境变量覆盖同名的配置文件字段。密钥只放在 env 文件或 macOS Keychain，不写进 plist，也不写进日志。

- 本地：复制 `.env.example` 为 `.env`（已被 gitignore）
- launchd：`~/.config/lark-mention/env`（安装脚本生成，权限 600）。plist 里只有 `LARK_MENTION_ENV_FILE` 的路径
- 可选的非密钥配置：`~/.config/lark-mention/config.json`

转发模式必填：

| 变量                 | 含义                                       |
| -------------------- | ------------------------------------------ |
| `FEISHU_APP_ID`      | 飞书应用 App ID                            |
| `FEISHU_APP_SECRET`  | 飞书应用 App Secret                        |
| `FEISHU_CHAT_ID`     | 「开发测试」的 `chat_id`                   |
| `GROK_WEBHOOK_URL`   | Grok Bot webhook，必须是 http 或 https     |
| `GROK_WEBHOOK_TOKEN` | Bearer token。空着时才读下面的 Keychain 项 |

常用可选项：

| 变量                            | 默认                                                 |
| ------------------------------- | ---------------------------------------------------- |
| `MALOU_MODE`                    | `forward`。设为 `codex` 才走本机 Codex               |
| `FEISHU_BOT_OPEN_ID`            | 空则启动时请求 `/open-apis/bot/v3/info`              |
| `FEISHU_BOT_NAME`               | `冯杨的吗喽`                                         |
| `FEISHU_DOMAIN`                 | `https://open.feishu.cn`                             |
| `GROK_WEBHOOK_MAX_ATTEMPTS`     | `4`（1 到 8）                                        |
| `GROK_WEBHOOK_KEYCHAIN_SERVICE` | 空。macOS 上 token 未设置时读这个 Keychain 项        |
| `LARK_MENTION_ENV_FILE`         | 空。launchd 指向 `~/.config/lark-mention/env`        |
| `LARK_MENTION_STATE_DIR`        | `~/.local/state/lark-mention`                        |
| `LARK_MENTION_CARD_DIR`         | `<state dir>/card-test`，只读 `card_file` 指向的卡片 |
| `LARK_MENTION_CONFIG`           | 配置文件路径                                         |
| `MALOU_CARD_OPERATOR_ALLOWLIST` | 空。逗号分隔的 open_id，空表示谁都可以点卡片         |
| `LOG_LEVEL`                     | `info`                                               |

`MALOU_MODE=codex` 时还要 `INFRA_MON_ROOT`、`CODEX_ALLOWED_ROOT` 和能找到的 `CODEX_BIN`。那一组变量写在 `.env.example` 里。

不要把 App Secret、webhook token、GitHub token 或 classifier key 提交进仓库。日志里也不会打出前两个。

把 token 放进 Keychain（plist 和 env 文件都可以不写 token）：

```bash
security add-generic-password -s malou-grok-webhook -a "$USER" -w 'the-token'
```

然后在 env 文件里写 `GROK_WEBHOOK_KEYCHAIN_SERVICE=malou-grok-webhook`，并把 `GROK_WEBHOOK_TOKEN` 留空。安装脚本不会调用 `security`，避免弹出授权框。

## 本地运行

需要 Node 24（这台机器用 nvm）。转发模式不需要 Codex。

```bash
nvm use 24
npm ci
cp .env.example .env
# 编辑 .env
npm run dev
```

常用脚本：`npm run build`、`npm test`、`npm run lint`、`npm run typecheck`、`npm run package`。

开发者后台保存「长连接」之前，这个进程要先连上。

## 打成单个可执行文件

`npm run package` 用 Node 24 的 Single Executable Application 打出一个不依赖本机 Node/npm 的二进制。应用代码和飞书 SDK 打进 blob；SQLite 用 Node 自带的 `node:sqlite`，不编译原生扩展。需要在 **Node 24** 下执行打包，生成的文件名带上系统和架构，例如 Apple Silicon 上是 `dist/lark-mention-darwin-arm64`。

```bash
nvm use 24
npm ci
npm run package
./dist/lark-mention-darwin-arm64 --version
./dist/lark-mention-darwin-arm64 ; echo $?   # 没配环境变量时应为 78
```

GitHub Actions 在 Apple Silicon 的 macOS runner（`macos-latest`）上构建这个 arm64 二进制，并把它作为 workflow artifact 上传。这个仓库不提供 `macos-14` 这个 runner 标签。推送 `v*` tag 时，同一个文件会挂到对应的 GitHub Release 上。也可以把 Release 里的 `lark-mention-darwin-arm64` 放到仓库的 `dist/` 再跑安装脚本，这样安装阶段不需要 Node。

## 用 launchd 部署

在 Mac 上：

```bash
# 先填好 ~/.config/lark-mention/config.json，或让脚本生成模板后再填
bash deploy/install.sh
```

脚本在本机有 Node 24 时，只要 `src/`、打包脚本或依赖描述比 `dist/lark-mention-darwin-arm64` 新，就会重新 `npm run package`，再复制到 `~/.local/bin/lark-mention`。没有 Node 24 时才直接用已经存在的二进制。plist 装到 `~/Library/LaunchAgents/cn.mimiron.lark-mention.plist`。LaunchAgent 只启动这个二进制，工作目录是 `~/.local/state/lark-mention`。`KeepAlive` 和 `RunAtLoad` 都打开。标准输出和错误写到该目录的 `logs/`。

第一次运行如果还没有 `~/.config/lark-mention/env`，脚本会生成一份 600 权限的空模板并以 78 退出，不会把 token 写进 plist。填好这五个值后再跑一次：

```bash
FEISHU_APP_ID=cli_...
FEISHU_APP_SECRET=...
FEISHU_CHAT_ID=oc_...
GROK_WEBHOOK_URL=https://...
GROK_WEBHOOK_TOKEN=...
```

token 也可以留空，改填 `GROK_WEBHOOK_KEYCHAIN_SERVICE`，前提是这个 Keychain 项已经存在。`PATH` 里会带上当前 `codex` 的目录，只给 `MALOU_MODE=codex` 用。

卸掉服务（状态目录和 `~/.local/bin/lark-mention` 会留下）：

```bash
bash deploy/uninstall.sh
```

## 排障

**写入锁。** 桌面版 Codex 正打开同一条会话时，Codex CLI 会报 `already has an active writer`，锁文件在 `~/.codex/thread-writer-locks/<线程 id>.lock`。吗喽会在话题里说明一次并排队，等对方进程放开锁再继续。不要手动删这个文件：删了文件，原来的进程仍然占着已经打开的 inode，可能变成两个写入者。也不要为了腾锁去杀桌面端进程。

**超时。** Configure the idle and hard limits with `CODEX_IDLE_TIMEOUT_MS` and `CODEX_HARD_TIMEOUT_MS`.

**退出码 78。** launchd 把 78（`EX_CONFIG`）当成配置错误，**不会**再把进程拉起来。转发模式常见原因：App ID / Secret / chat_id 没填，或 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_TOKEN` 没填。看 `~/.local/state/lark-mention/logs/launchd.err.log` 里的 `config.invalid`。日志只有缺了哪一个变量，没有值本身。改完 `~/.config/lark-mention/env` 后执行 `launchctl kickstart -k gui/$(id -u)/cn.mimiron.lark-mention`，或重新跑 `deploy/install.sh`。

**同一条消息送了两遍。** `sent` 的 `message_id` 写在 `state.sqlite` 的 `forwards` 表里。要重送某一条，停掉进程后删掉那一行。`failed` 会在下次启动时再试；`rejected`（4xx）不会。

**飞书保存不了长连接。** 本机进程没在线，或 App ID 格式不对。长连接只支持企业自建应用，事件处理必须尽快返回。转发请求在进程内排队，不堵在事件回调里。

## Codex CLI

`src/codex/client.ts` invokes [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode). Each turn runs in a separate process. The prompt goes to stdin, and the bot consumes JSONL events from stdout.

- New session with `codex exec -C <cwd> --sandbox workspace-write --json -`
- Resume with `codex exec -C <cwd> --sandbox workspace-write --json resume <session-id> -`
- Record the session ID from `thread.started` when `turn.started` confirms submission.
