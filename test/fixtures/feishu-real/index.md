# 吗喽真实飞书话题 — 单元测试夹具

这些夹具来自 Mac 上吗喽的**只读**本地记录（`lark-mention` SQLite / `events.jsonl` / 日志，以及更早的 OpenCode `lark-mentions` state），已脱敏。用于 malou 仓库 PR #1 的单元测试，**不要对飞书真实发消息**。

生成时间：2026-11-30 Asia/Shanghai。未调用飞书读写 API（本地 jobs 已含提及正文和部分话题历史）。未修改 `~/.local/state/lark-mention`、`~/.codex`，也未触碰 launchd。

## 规模

- 去重后的飞书话题：**13** 个（主群提及若随后形成话题，与该话题合并计数）。
- lark-mention 受理的提及 job：13 条（2026-11-13 至 11-25）。
- OpenCode 时期 job：23 条（另有若干仅存在于那一时期的话题；#830 与后期重叠）。
- events.jsonl：865 行；唯一 chat_id 即「开发测试」群（夹具中为 `chat_devtest`）。
- 过滤：`bot is not mentioned` 221 次，`mentions missing` 37 次，`accepted` 13 次（12 条已在话题内，1 条在主群）。

## 新工程应遵守的行为（断言时以这些为准）

1. **监听范围**：只响应「开发测试」群里对「冯杨的吗喽」的 @。其他群、未被 @、只有 @ 别人的消息一律忽略（不回复、不反应）。
2. **只在话题里说话**：所有回复都发在话题内。主群 @ 且还没有话题时，以该消息为根新开话题，之后只在话题里回，主群一条都不回。
3. **继续已有会话**：只在消息上点 Get 表情，不再发送「已读，已关联 Codex 会话」。
4. **写锁**：若桌面 Codex 占着该会话的编辑权，在话题里只发一次提示，等锁释放后再接上；不分叉、不另开新会话、不抢锁、不结束桌面进程。
5. **会话标题**：仅在创建时命名，格式 `[飞书] [时间] [#issue] 摘要`；没有 issue 则省略 `[#issue]` 段。摘要取 issue 标题。继续会话时不改名。
6. **会话匹配**：用模型按消息上下文比对已有 Codex 会话标题；匹配不上再新建。一个话题已有绑定时优先续用绑定会话。
7. **Codex 约束**：只在 infra-mon 目录跑，只用 app-server，不用 `codex exec`。
8. **超时**：30 分钟没有动静视为卡住，最长不超过 4 小时。超时后用户再次 @，应 resume 原会话。
9. **幂等**：同一 message_id 的重复投递或 reprocess 不得重复开会话、不得刷屏。

## 脱敏说明

- 真人显示名与 open_id 换成稳定别名：`UserOwner`/`user_owner`、`UserA`–`UserE`、`UserQA`，以及仅在 mention 里出现的 `user_u01`…。
- GitHub 登录名换成 `gh_owner`、`gh_qa`、`gh_ext_a`、`gh_ext_b`。
- 机器人：`冯杨的吗喽` / `bot_malou`（**保留产品名，因为这是 @ 触发词**），以及另一个机器人 `Groot` / `bot_groot`。
- 群：`chat_devtest` = 「开发测试」。消息 / 话题 / 会话 / 表情 id 换成 `mid_*`、`thread_*`、`sess_*`、`reac_*`，关系保持不变。
- 已去掉 tenant_key、路径中的本机用户名、token 类字段。保留 issue/PR 编号、中文工作内容和相对时间。
- 本目录不含真实 id 对照表。

## 话题目录

| ID | 标题 | 时期 | 场景标签 | 含正文 | job 数 |
|----|------|------|----------|--------|--------|
| `topic-830-personnel` | 人员管理 #830 / 发布到测试环境 | opencode+lark-mention | in-thread-mention, ambiguous-session, writer-lock-conflict, resume-fallback-create… | 是 | 6 |
| `topic-1154-device-detail` | #1154 设备名称跳转详情（主群提及开题 + 超时后续） | lark-mention | main-group-mention-opens-topic, no-title-match-create-session, old-title-format-feishu-mention-timestamp, precheck-failed… | 是 | 3 |
| `topic-1166-datepicker` | #1166 / #1167 设备档案时间选择器 | lark-mention | in-thread-mention, multi-issue-numbers-in-one-message, mentioned-together-with-user, create-or-bind-session… | 是 | 3 |
| `topic-exam-training` | 考试培训 open issues 话题 | lark-mention | in-thread-mention, many-issue-numbers-in-one-message, close-accepted-issues-followup, session-missing-from-index | 是 | 2 |
| `topic-qrcode-950` | 二维码重构 / 园区 type=10 空响应 | lark-mention | in-thread-mention, resume-session-with-non-feishu-title, short-followups-done, multiple-continues-same-topic | 是 | 4 |
| `topic-pr-verification` | 统计待人工验证的 PR / 合并入 ci-testing | opencode | main-group-mention-opens-topic, legacy-opencode, multi-turn-same-topic, recovery-after-unknown-prompt-outcome… | 是 | 6 |
| `topic-950-schema` | #950 自定义 schema mimiron:// | opencode | in-thread-mention, legacy-opencode, mentioned-by-groot | 是 | 1 |
| `topic-rebuild-ci-testing` | 重建 ci-testing 并合并 QA-ready PR | opencode | main-group-mention-opens-topic, legacy-opencode, followup-in-new-thread | 是 | 2 |
| `topic-rebuild-ci-testing-user-d` | 另一用户同样要求重建 ci-testing | opencode | main-group-mention, legacy-opencode, possibly-no-thread-recorded | 是 | 1 |
| `topic-diagrams` | 查询 issues/PR 是否涉及 /diagrams | opencode | main-group-mention-opens-topic, legacy-opencode, bare-mention-followup | 是 | 2 |
| `topic-mobile-explore` | 先探索汇总当前移动端页面 | opencode | in-thread-mention, legacy-opencode | 是 | 1 |
| `topic-1087-bug` | #1087 测试与根因 / 会话关联错误后新建 | opencode | in-thread-mention, legacy-opencode, wrong-session-user-asks-new-session, explicit-new-session-request | 是 | 2 |
| `topic-pwchrome` | Playwright → Chrome 链路验证 PWCHROME-20261113-A | opencode | main-group-mention-opens-topic, legacy-opencode, multi-turn-verification, instruction-change-mid-topic | 是 | 3 |

### topic-830-personnel

「开发测试」里由 UserA 发起、Groot 建了 Issue #830 的人员管理话题。吗喽在该话题中被多次 @：先走 OpenCode 会话（含一次指错 session、后由 UserOwner 纠正），再在 lark-mention 阶段被要求「发布到测试环境」。这条消息被多次排队/重放：先因话题绑定了多个会话被判 Ambiguous，再遇到沙箱策略错误和写锁冲突，最终按标题匹配到 #830 会话并回复尚未发布、阻塞是写权限。

- 文件：`topics/topic-830-personnel.json`
- 话题/根消息：`thread_830` / `mid_830_root`
- Issues： #830
- PRs： #1152
- 场景：in-thread-mention, ambiguous-session, writer-lock-conflict, resume-fallback-create, sandbox-policy-error, blocked-notice-failed, reprocess-duplicate, title-match-issue-830, legacy-opencode-session, wrong-session-correction, old-ack-message-already-associated
- 新规则下的期望：
  - 只在本话题（thread）内回复，不在主群发消息。
  - 本话题已有绑定会话时，继续处理只点 Get 表情，不再发送「已读，已关联…」文本。
  - 新建会话时标题应为「[飞书] [时间] [#830] 摘要」，摘要取 issue 标题（人员管理），只在创建时命名，后续继续会话不改名。
  - 桌面 Codex 占写锁时：在话题里只发一次占用提示，等待锁释放后在同一会话继续，不分叉、不另开新会话。
  - 优先续用本话题已绑定的会话；只有匹配不上时才新建。不要把 OpenCode 旧会话和多个同名「发布到测试环境」会话搅在一起后静默选错。
  - Codex 仅限 infra-mon，只用 app-server。
- 缺口：
  - 早期 live_resume 的消息在 events 中没有正文，可从本话题 messageContent 还原部分上下文。

### topic-1154-device-detail

UserOwner 在主群（尚无话题）@吗喽处理 Issue #1154。机器人因标题匹配置信度不足新建了会话，当时标题是旧格式「飞书提及 2026/11/16 15:09:08」，并发了「已读，已关联」文本。会话确认后约 20 分钟 app-server 断开（历史 20 分钟超时），该 job 以 blocked 收场。随后 UserOwner 在该新话题里说「继续处理」（replyKey :resume-after-timeout），同一会话续上并开了 Draft PR #1158，标题被改成带 #1154 的新格式。再追问 CI/Chrome 验收时直接续会话（有 ack_skipped_same_session）。

- 文件：`topics/topic-1154-device-detail.json`
- 话题/根消息：`thread_1154` / `mid_1154_root`
- Issues： #1154
- PRs： #1158
- 场景：main-group-mention-opens-topic, no-title-match-create-session, old-title-format-feishu-mention-timestamp, precheck-failed, app-server-disconnect-20min-timeout, resume-after-timeout, continue-bound-session, ack-skipped-same-session, ci-chrome-verification-followup
- 新规则下的期望：
  - 主群 @吗喽 且不在话题里时：以该消息为根新开话题，之后所有回复都在话题内，主群不再回。
  - 新建会话标题应为「[飞书] [2026-11-16 15:09] [#1154] 设备名称点击可以跳转到设备详情页」（或等价 issue 标题摘要），只在创建时命名，继续时不改名。
  - 继续已绑定会话：只点 Get 表情，不发「已读，已关联」文本。
  - 超时/断开后，用户在同一话题再 @ 时，应续用原会话（与历史 :resume-after-timeout 一致），不要另开会话。
  - 新规则空闲超时为 30 分钟（最长 4 小时）；可用本话题的 20 分钟历史断开作为「超时后续聊」夹具，但断言应按 30 分钟新阈值来写（或把 20 分钟标为历史行为）。
- 缺口：
  - precheck_failed 的 command_failed 没有更细的命令输出落在 events 里。

### topic-1166-datepicker

UserB 在话题里让 Groot 处理 #1165/#1166/#1167 是否重复。Groot 的回复同时 @了 UserOwner 和吗喽，说明 #1166 与 #1167 重复并关了 #1167。随后 UserOwner 在同一话题 @吗喽「修复这个问题」「进行ci和chrome验证」。吗喽新建了接近新格式的标题并继续同一会话。

- 文件：`topics/topic-1166-datepicker.json`
- 话题/根消息：`thread_1166` / `mid_039`
- Issues： #1165, #1166, #1167
- 场景：in-thread-mention, multi-issue-numbers-in-one-message, mentioned-together-with-user, create-or-bind-session, continue-bound-session, ci-chrome-verification-followup
- 新规则下的期望：
  - 消息同时 @吗喽和用户时，只要吗喽被提及且在「开发测试」话题内，就应受理。
  - 一条消息里出现多个 issue/PR 号（#1165/#1166/#1167）：路由和标题应抓住本话题主问题（#1166），不要拆成多个会话。
  - 新建标题格式「[飞书] [时间] [#1166] 摘要」；继续时只点 Get，不改标题、不发已读文本。
  - 全部回复在原话题内。

### topic-exam-training

有人在考试培训话题里 @吗喽（并 @了 UserQA、UserOwner），贴了一组长清单。随后 UserOwner 让吗喽把完成验收的 issues 关掉。绑定会话未出现在 Codex session_index 里（标题未知）。

- 文件：`topics/topic-exam-training.json`
- 话题/根消息：`thread_exam` / `mid_exam_root`
- Issues： #1171, #1195, #1199, #960, #957, #963, #959, #961, #969, #852, #853, #875, #876, #877, #808, #857, #460, #519, #479, #679
- 场景：in-thread-mention, many-issue-numbers-in-one-message, close-accepted-issues-followup, session-missing-from-index
- 新规则下的期望：
  - 多 issue 清单视为同一话题上下文，不要按每个编号拆会话。
  - 继续已绑定会话：只点 Get，话题内回复。
  - 若会话索引里找不到标题，仍应按话题绑定的 session id 续用，而不是仅靠标题匹配失败就新建。
- 缺口：
  - 绑定的 Codex session 不在 session_index.jsonl 中，没有标题/改名历史。

### topic-qrcode-950

已有话题（根消息为讨论二维码/Issue #950）里，UserOwner 连续 @吗喽：「done」「done，你去验证一下啊」「客户端的问题」「园区 type=10 仍返回 HTTP 200 空内容」。路由续用了标题为「二维码重构」（历史「重新梳理 Issue #950 方案」）的已有 Codex 会话，该标题不含「[飞书]」前缀。

- 文件：`topics/topic-qrcode-950.json`
- 话题/根消息：`thread_qrcode` / `mid_qrcode_root`
- Issues： #950
- 场景：in-thread-mention, resume-session-with-non-feishu-title, short-followups-done, multiple-continues-same-topic
- 新规则下的期望：
  - 继续已绑定会话，只点 Get，不因标题没有 [飞书] 前缀就新建会话。
  - 不要在继续时把旧标题改成 [飞书] 格式。
  - 多次短 follow-up 都在同一话题、同一会话串行处理。
- 缺口：
  - 该话题在 lark-mention 的 jobs 里 messageContent 较少，根消息完整讨论可能不完整；未调用飞书只读接口补全文。

### topic-pr-verification

OpenCode 时期：UserOwner 在主群 @吗喽统计还没验证、待测试人工验收的 PR，随后在新话题里多轮细化（Chrome+CI 已过但未提测、是否已合入 ci-testing、给 UserQA 加 assignee、处理 8 个 PR 的 CI、合并 PR #958、「同意」、以及「你在上班么」）。新建标题为旧格式「2026/10/27 18:12 统计待人工验证的 PR」。中途有一次 recovery（Prompt outcome unknown; do not resubmit）。

- 文件：`topics/topic-pr-verification.json`
- 话题/根消息：`thread_pr_verify` / `mid_pr_verify_root`
- PRs： #1030, #1031, #958
- 场景：main-group-mention-opens-topic, legacy-opencode, multi-turn-same-topic, recovery-after-unknown-prompt-outcome, casual-followup
- 新规则下的期望：
  - 主群 @ 则新开话题，之后只在话题里回复。
  - 新会话标题：「[飞书] [2026-10-27 18:12] 统计待人工验证的 PR」（无 issue 则省略 [#issue] 段）。
  - 后续多轮（含「同意」、闲聊式「你在上班么」）续同一会话，只点 Get。
  - 这些夹具来自 OpenCode 时代，新工程应只用 Codex app-server，不要调用 OpenCode。

### topic-950-schema

OpenCode 时期：Groot 在已有话题里 @吗喽，说明已把自定义 schema mimiron:// 补到 Issue #950。这是一次由另一个机器人触发吗喽的提及。

- 文件：`topics/topic-950-schema.json`
- 话题/根消息：`thread_950_schema` / `mid_950_schema_root`
- Issues： #950
- 场景：in-thread-mention, legacy-opencode, mentioned-by-groot
- 新规则下的期望：
  - 只要「开发测试」话题里 @了吗喽，即使发送者是另一个机器人（Groot），也应受理。
  - 若该话题已有绑定会话则续用并只点 Get；否则按 #950 新建「[飞书] [时间] [#950] 摘要」。
- 缺口：
  - 根消息完整上下文可能不在 job 的 messageContent 里。

### topic-rebuild-ci-testing

OpenCode 时期：UserOwner 在主群要求重建 ci-testing 并逐一重新合并 QA-ready 的 PR；随后在新话题里补充「解决 10 个冲突跳过的问题…全部合并完成后触发 jenkins」。

- 文件：`topics/topic-rebuild-ci-testing.json`
- 话题/根消息：`thread_rebuild_ci` / `mid_rebuild_ci_root`
- 场景：main-group-mention-opens-topic, legacy-opencode, followup-in-new-thread
- 新规则下的期望：
  - 主群 @ 开新话题；后续只在话题内回复。
  - 标题：「[飞书] [时间] 重建 ci-testing 并逐一重新合并 QA-ready 的 PR」（无 issue 号则省略号段）。
  - 续聊只点 Get。

### topic-rebuild-ci-testing-user-d

OpenCode 时期：UserD 也在主群 @吗喽「重建 ci-testing 并逐一重新合并 QA-ready 的 PR」。本地没有记录到由此产生的 thread_id，可能仍停在主群，或话题信息未写入 state。

- 文件：`topics/topic-rebuild-ci-testing-user-d.json`
- 话题/根消息：`None` / `mid_rebuild_ci_user_d`
- 场景：main-group-mention, legacy-opencode, possibly-no-thread-recorded
- 新规则下的期望：
  - 主群 @ 必须新开话题再回复，不能在主群直回。
  - 与 UserOwner 那条「重建 ci-testing」是否合并为同一会话：若上下文相同且策略允许匹配已有会话标题，可以续用；否则新建。新规则用模型按标题匹配，匹配不上就新建。夹具应保留「另一用户提出几乎相同的主群任务」这一情形。
- 缺口：
  - 没有记录到 thread_id，也没有后续话题消息。未调用飞书接口核对该消息是否被做成话题。

### topic-diagrams

OpenCode 时期：UserOwner 在主群询问 issues 和 PR 有没有 /diagrams 页面；随后在话题里只发了一次单独的 @吗喽（几乎无正文）。

- 文件：`topics/topic-diagrams.json`
- 话题/根消息：`thread_diagrams` / `mid_diagrams_root`
- 场景：main-group-mention-opens-topic, legacy-opencode, bare-mention-followup
- 新规则下的期望：
  - 主群 @ 开话题；后续只在话题回复。
  - 标题含时间与摘要「查询 issues 和 PR 是否涉及 /diagrams」，无 issue 号则省略 [#issue]。
  - 仅 @ 没有新指令时，应续用已绑定会话（或明确提示缺少新指令），不要误建新会话。

### topic-mobile-explore

OpenCode 时期：UserOwner 在已有话题里 @吗喽「处理这个问题，先对当前的移动端页面进行探索汇总」。

- 文件：`topics/topic-mobile-explore.json`
- 话题/根消息：`thread_mobile` / `mid_mobile_root`
- 场景：in-thread-mention, legacy-opencode
- 新规则下的期望：
  - 在原话题回复。
  - 若为新会话，标题「[飞书] [时间] 摘要」；能从话题上下文提取 issue 号则加上。
  - 继续已有绑定则只点 Get。
- 缺口：
  - 根消息原文可能不完整，不确定当时是否已有明确 issue 号。

### topic-1087-bug

OpenCode 时期：UserOwner 在话题里请吗喽测 Issue #1087 并分析根因；随后表示「会话关联的有问题，新建一个会话进行处理」，并给出主需求 issue 链接。这是用户明确要求因绑错会话而新开会话的夹具。

- 文件：`topics/topic-1087-bug.json`
- 话题/根消息：`thread_1087` / `mid_1087_root`
- Issues： #1087
- 场景：in-thread-mention, legacy-opencode, wrong-session-user-asks-new-session, explicit-new-session-request
- 新规则下的期望：
  - 默认续用本话题已绑定会话。
  - 当用户明确说「会话关联有问题，请新建会话」时，应创建新会话（不要强行 resume 错误会话），标题「[飞书] [时间] [#1087] 摘要」，并仍在同一飞书话题里回复。
  - 不要在主群发消息。
- 缺口：
  - 发出根消息的 UserE 没有记到显示名，夹具里只用 user_e。

### topic-pwchrome

OpenCode 时期：UserOwner 在主群发起「链路验证 PWCHROME-20261113-A」（OpenCode → Playwright CLI → 本机 Chrome），随后在话题里两次复测（验证页迁到 localhost、最终要求 headless: false）。

- 文件：`topics/topic-pwchrome.json`
- 话题/根消息：`thread_pwchrome` / `mid_pwchrome_root`
- 场景：main-group-mention-opens-topic, legacy-opencode, multi-turn-verification, instruction-change-mid-topic
- 新规则下的期望：
  - 主群 @ 开话题后只在话题回复。
  - 标题：「[飞书] [时间] 链路验证 PWCHROME-20261113-A」（无 issue 号）。
  - 后续复测续同一会话，只点 Get，不因补充约束而改标题。

## 横切场景（不绑定单一话题或跨话题）

- `scenarios/scenario-message-filter.json` — 过滤：未 @ / 无 mention / 主群开题
- `scenarios/scenario-duplicate-reprocess.json` — 重复投递与手动 reprocess
- `scenarios/scenario-writer-lock.json` — 写锁冲突，只提示一次
- `scenarios/scenario-timeout-resume.json` — #1154 约 20 分钟断开后 resume
- `scenarios/scenario-session-title-format.json` — 会话标题格式与禁止继续时改名
- `scenarios/scenario-ambiguous-and-fallback.json` — 会话不明确、resume fallback、沙箱策略错误
- `scenarios/scenario-listener-lifecycle.json` — 监听进程启停与就绪超时

## 建议优先覆盖的单元测试

1. 过滤矩阵：未 @、无 mention、已 @ 在话题内、已 @ 在主群、非目标群。
2. 主群 @ → 必须创建话题（用 #1154 根消息、PR 统计根消息）。
3. 继续已绑定会话 → 只产生 Get 反应，不产生「已读，已关联」文本（#1154 继续、#1166 验证、二维码「done」）。
4. 标题格式：创建时的正向例子（#1166、#1154 期望标题）与负例（「飞书提及 时间」、「[飞书] 继续处理」不应再出现）。
5. 写锁：一次提示 + 等待，不新建会话（#830）。
6. 超时后续：#1154 的 `:resume-after-timeout` 必须 resume 同一 `sess_codex_1154`。
7. 重复 message_id / reprocess 幂等（#830 发布到测试环境）。
8. 一条消息多个 issue 号不要拆会话（#1166、考试培训清单）。
9. 用户明确要求「会话关联有问题，请新建会话」（#1087）。
10. 从 OpenCode `ses_*` 迁移：不要再 resume 已不可用的旧会话，也不要因此静默新建一串同名会话。

## 数据缺口

- **未调用飞书 API**。吗喽源码目录已删除，launchd plist 里没有 App Secret；本机虽有 lark-cli 登录配置，但本地库已覆盖全部受理提及的正文，故没有发任何请求。
- `events.jsonl` 与被过滤消息没有正文，过滤测试只用结构字段。
- 考试培训绑定的 Codex 会话不在 `session_index.jsonl`，没有标题。
- UserD 那条「重建 ci-testing」没有记录到 thread_id。
- 部分早期话题的根消息上下文可能不完整。
- 历史超时是 20 分钟；新规则是 30 分钟。夹具里两种都注明了。
- 2026-11-25 之后没有新的 events（当时监听已基本停掉）。

