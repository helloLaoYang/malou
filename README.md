# 吗喽

「冯杨的吗喽」是跑在这台 Mac 上的飞书机器人。它只听「开发测试」这一个群里 **@ 本机器人** 的消息，把话题交给本机的 Codex（`codex exec --json`），工作目录锁在 `infra-mon` 里，再把进度和结果回帖到飞书话题。不需要公网回调地址。

launchd 标签：`cn.mimiron.lark-mention`。

## 架构

```mermaid
flowchart TD
  subgraph feishu [飞书]
    Group["开发测试群"]
    Topic["话题 thread"]
  end
  subgraph daemon ["本机守护进程 cn.mimiron.lark-mention"]
    WS["WSClient 长连接"]
    Filter["过滤：群 + @ 本机器人"]
    Dedupe["SQLite 按 message_id 去重"]
    Match["话题绑定 / issue 抽取 / LLM 匹配"]
    Queue["写入锁队列"]
    Store["~/.local/state/lark-mention"]
  end
  subgraph codex [Codex]
    App["codex exec --json"]
    Repo["infra-mon"]
  end
  Group --> WS --> Filter
  Filter -->|忽略并记日志| Store
  Filter --> Dedupe --> Match
  Match --> Queue --> App
  App --> Repo
  App -->|进度与结果| Topic
  Queue -->|锁占用时只通知一次| Topic
  Match --> Store
```

模块：

| 路径                         | 职责                                                 |
| ---------------------------- | ---------------------------------------------------- |
| `src/config.ts`              | 环境变量 + JSON 配置，启动时校验目录，失败退出码 78  |
| `src/feishu/lark.ts`         | `@larksuiteoapi/node-sdk` 长连接、话题回复、Get 表情 |
| `src/feishu/filter.ts`       | 只放行配置群里 @ 到本机器人的消息                    |
| `src/feishu/routing.ts`      | 主群消息开新话题；已在话题里则留在话题               |
| `src/router/orchestrator.ts` | 把一条消息路由到会话、锁队列或新会话                 |
| `src/matcher/classifier.ts`  | 用可配置模型（默认 `gpt-6-luna`）做会话标题模糊匹配  |
| `src/session/title.ts`       | Titles for Feishu confirmations and matching         |
| `src/session/issues.ts`      | 抽取 `#830` 和 GitHub issue/PR 链接                  |
| `src/session/github.ts`      | 用 token 读 `mimironhz/issues` 的标题                |
| `src/session/store.ts`       | 本进程自己的 SQLite + JSONL，不碰 Codex 的库         |
| `src/codex/client.ts`        | Codex CLI subprocess and JSONL event handling        |
| `src/lock/probe.ts`          | 查看 `thread-writer-locks`，不抢锁、不删锁           |
| `src/turn/timeout.ts`        | 空闲超时与硬上限                                     |
| `deploy/`                    | launchd plist 与安装脚本                             |

## 行为规则

1. **只听一个群里的 @。** `chat_id` 必须是「开发测试」。没 @、@ 的不是这个机器人、群不对，都会记一条过滤日志后丢掉，例如 `[lark-mention] listener.event_filtered reason="bot is not mentioned" message_id=om_xxx`。原因包括 `chat not allowed`、`mentions missing`、`bot is not mentioned`。
2. **只在话题里说话。** 回复一律 `reply_in_thread: true`。触发消息如果在主群时间线，就从这条消息开一个新话题；已经在话题里就继续这个话题。不会往主群时间线发消息。
3. **Codex runs in the configured InfraMon checkout.** The checkout and allowed root must exist, and the checkout must resolve inside that root. Both new and resumed runs use that working directory and explicit writable root with the `workspace-write` sandbox. Network access stays enabled for services such as Jenkins, and the CLI approval policy is `never`.
4. **The bot stores a title for each new session.** Feishu uses the title format `[飞书] [时间] [#issue号] 内容摘要`, omitting the issue slot when there is no reference. The summary uses the GitHub issue title when available and the message text otherwise. Codex generates its own session title.
5. **Match before starting a new session.** The bot uses issue references or a configurable LLM to match topic context against session titles already recorded in its SQLite state, including existing Feishu bindings. An unmatched topic starts a new session, whose ID arrives from the CLI when execution starts. Later messages in a bound topic resume that exact session.
6. **续聊不再发「已读」。** 同一个话题第一次绑定会话时，话题里发一条 `已读，已关联 Codex 会话`。之后只给那条消息加 **Get** 表情，不再发第二条已读。
7. **A held writer lock queues the turn.** The bot checks `$CODEX_HOME/thread-writer-locks/<id>.lock` and handles the CLI's writer-lock error if another process claims it first. The bot posts one notice and resumes the same session when the lock clears. Each CLI process releases its writer lock when it exits.
8. **Timeouts.** After 30 minutes of inactivity or 4 hours in a single turn, the bot sends `SIGINT` to the CLI process and posts a notice in Feishu. Both limits are configurable.
9. **不改 Codex 自己的库。** 不会打开 `state_5.sqlite`。本进程的状态在 `~/.local/state/lark-mention/`（SQLite + `events.jsonl` + `logs/`），路径可配。
10. **飞书重推不会做两遍。** 用 `message_id` 去重。进程重启后，已经做完的不会再做；已经成功提交给 Codex 的那一轮也不会再提交一次（避免把同一句话写进会话两遍）。还没提交的会接着做。

## 飞书应用要开的权限和事件

应用类型：企业自建应用，并打开机器人能力。事件订阅方式选 **使用长连接接收事件**（先在本机把进程跑起来，开发者后台才能保存这种订阅方式）。Node SDK 需要 `>= 1.24.0`（本仓库使用当前的 `@larksuiteoapi/node-sdk`）。

订阅事件：

- `im.message.receive_v1`（接收消息）

建议开通的权限（应用身份）：

- 获取与发送单聊、群组消息（`im:message`）或等价的「以应用身份发消息」
- 获取群组中的历史消息，用来读取整个话题（`im:message.group_msg` 或「获取会话历史消息」对应权限）
- 发送、查看消息表情回复（Get 表情）

把机器人拉进「开发测试」，并确认这个群允许「以话题形式回复」。`chat_id` 以 `oc_` 开头，可从收到的消息事件或飞书开放平台的调试工具里抄。

App ID 必须是 `cli_` 加 16 位十六进制。官方 SDK 的长连接客户端不接受别的格式，填错时进程会以配置错误退出。

## 配置

两处都可以写，环境变量覆盖同名的配置文件字段：

- 本地：复制 `.env.example` 为 `.env`（已被 gitignore）
- launchd：`~/.config/lark-mention/config.json`（安装脚本会从 `config.example.json` 生成一份，权限 600）

必填：

| 变量                 | 含义                                                                      |
| -------------------- | ------------------------------------------------------------------------- |
| `FEISHU_APP_ID`      | 飞书应用 App ID                                                           |
| `FEISHU_APP_SECRET`  | 飞书应用 App Secret                                                       |
| `FEISHU_CHAT_ID`     | 「开发测试」的 `chat_id`                                                  |
| `INFRA_MON_ROOT`     | `infra-mon` 检出目录，绝对路径                                            |
| `CODEX_ALLOWED_ROOT` | Codex 允许的根目录，绝对路径，必须包含上面的 cwd。默认同 `INFRA_MON_ROOT` |

常用可选项：

| 变量                        | 默认                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| `FEISHU_BOT_OPEN_ID`        | 空则启动时请求 `/open-apis/bot/v3/info`                                    |
| `FEISHU_BOT_NAME`           | `冯杨的吗喽`                                                               |
| `FEISHU_DOMAIN`             | `https://open.feishu.cn`                                                   |
| `CODEX_BIN`                 | `codex`                                                                    |
| `CODEX_HOME`                | `~/.codex`                                                                 |
| `CODEX_MODEL`               | 不传，沿用 Codex 账号默认模型                                              |
| `CODEX_IDLE_TIMEOUT_MS`     | `1800000`（30 分钟）                                                       |
| `CODEX_HARD_TIMEOUT_MS`     | `14400000`（4 小时）                                                       |
| `GITHUB_TOKEN`              | 空则不用 issue 标题，改用消息摘要                                          |
| `GITHUB_REPO`               | `mimironhz/issues`                                                         |
| `CLASSIFIER_MODEL`          | `gpt-6-luna`                                                               |
| `CLASSIFIER_BASE_URL`       | `https://api.openai.com/v1`                                                |
| `CLASSIFIER_API_KEY`        | 也可改用 `OPENAI_API_KEY`。空则只在标题里的 `[#号]` 唯一命中时才绑定旧会话 |
| `LARK_MENTION_STATE_DIR`    | `~/.local/state/lark-mention`                                              |
| `LARK_MENTION_TIMEZONE`     | `Asia/Shanghai`                                                            |
| `LARK_MENTION_CONFIG`       | 配置文件路径                                                               |
| `LARK_MENTION_LOCK_POLL_MS` | `5000`                                                                     |
| `LOG_LEVEL`                 | `info`                                                                     |

不要把真实的 App Secret、GitHub token 或 classifier key 提交进仓库。

## 本地运行

需要 Node 24（这台机器用 nvm）。Codex CLI 已登录，并且 `codex` 在 `PATH` 里。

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

脚本优先使用 `dist/lark-mention-darwin-arm64`（没有就用 Node 24 现场 `npm run package`），复制到 `~/.local/bin/lark-mention`，再把 plist 装到 `~/Library/LaunchAgents/cn.mimiron.lark-mention.plist`。LaunchAgent 只启动这个二进制，工作目录是 `~/.local/state/lark-mention`。`KeepAlive` 和 `RunAtLoad` 都打开。标准输出和错误写到该目录的 `logs/`。`PATH` 里仍然要能找到 `codex`（脚本会把当前 `codex` 所在目录加进去）。

卸掉服务（状态目录和 `~/.local/bin/lark-mention` 会留下）：

```bash
bash deploy/uninstall.sh
```

## 排障

**写入锁。** 桌面版 Codex 正打开同一条会话时，Codex CLI 会报 `already has an active writer`，锁文件在 `~/.codex/thread-writer-locks/<线程 id>.lock`。吗喽会在话题里说明一次并排队，等对方进程放开锁再继续。不要手动删这个文件：删了文件，原来的进程仍然占着已经打开的 inode，可能变成两个写入者。也不要为了腾锁去杀桌面端进程。

**超时。** Configure the idle and hard limits with `CODEX_IDLE_TIMEOUT_MS` and `CODEX_HARD_TIMEOUT_MS`.

**退出码 78。** launchd 把 78（`EX_CONFIG`）当成配置错误，**不会**再把进程拉起来。常见原因：App ID / Secret / chat_id 没填，`infra-mon` 路径不是绝对路径或不存在，`cwd` 跑到允许根目录外面，或者 `codex` 不在 launchd 的 `PATH` 里。看 `~/.local/state/lark-mention/logs/launchd.err.log` 里的 `config.invalid`。改完配置后执行 `launchctl kickstart -k gui/$(id -u)/cn.mimiron.lark-mention`，或重新跑 `deploy/install.sh`。

**飞书保存不了长连接。** 本机进程没在线，或 App ID 格式不对。长连接只支持企业自建应用，事件处理必须尽快返回；真正的 Codex 回合在进程内排队，不堵在事件回调里。

**同一条消息做了两遍。** 正常情况下 `message_id` 已写入 SQLite。若要清掉某一条的处理记录，停掉进程后编辑自己的 `state.sqlite`，不要去动 Codex 的 `state_5.sqlite`。

## Codex CLI

`src/codex/client.ts` invokes [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode). Each turn runs in a separate process. The prompt goes to stdin, and the bot consumes JSONL events from stdout.

- New session with `codex exec -C <cwd> --sandbox workspace-write --json -`
- Resume with `codex exec -C <cwd> --sandbox workspace-write --json resume <session-id> -`
- Record the session ID from `thread.started` when `turn.started` confirms submission.
