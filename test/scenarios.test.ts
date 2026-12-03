import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { CwdNotAllowedError, resolveInsideRoot } from "../src/codex/confine.js";
import { CodexDisconnectedError } from "../src/codex/errors.js";
import { CONFIRMATION_LEAD, DISCONNECT_NOTICE, LOCK_NOTICE } from "../src/copy.js";
import { ConfigError, exitCodeForStartupError } from "../src/exit.js";
import { normalizeFeishuEvent } from "../src/feishu/events.js";
import { filterInbound } from "../src/feishu/filter.js";
import { LarkFeishuGateway } from "../src/feishu/lark.js";
import { probeWriterLock, writerLockPath } from "../src/lock/probe.js";
import { LlmSessionClassifier } from "../src/matcher/classifier.js";
import { planConfirmation } from "../src/router/confirm.js";
import { StateStore } from "../src/session/store.js";
import { formatSessionTitle } from "../src/session/title.js";
import { TurnWatchdog } from "../src/turn/timeout.js";
import { build, cleanupHarness, inbound } from "./harness.js";

afterEach(() => {
  cleanupHarness();
});

const at = new Date("2026-11-30T08:11:00Z");

describe("filtering", () => {
  it("bot is not mentioned", () => {
    expect(
      filterInbound({
        chatId: "oc_dev",
        allowedChatId: "oc_dev",
        botOpenId: "ou_bot",
        botName: "冯杨的吗喽",
        mentions: [{ openId: "ou_human", name: "同事" }],
      }),
    ).toEqual({ ok: false, reason: "bot is not mentioned" });
  });

  it("mentions array missing", async () => {
    const event = normalizeFeishuEvent({
      message: {
        message_id: "om_bare",
        chat_id: "oc_dev",
        message_type: "text",
        content: JSON.stringify({ text: "没有 at" }),
      },
    });
    expect(event?.mentions).toEqual([]);
    const { codex, orchestrator } = build();
    if (!event) throw new Error("event");
    orchestrator.accept(event);
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
    expect(codex.createdThreadIds).toEqual([]);
  });

  it("other bot mentioned", async () => {
    const { codex, feishu, orchestrator } = build();
    orchestrator.accept(inbound({ mentions: [{ openId: "ou_other_bot", name: "别的机器人" }] }));
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
    expect(feishu.replies).toEqual([]);
  });

  it("wrong chat_id", async () => {
    const { codex, orchestrator } = build();
    orchestrator.accept(inbound({ chatId: "oc_somewhere_else" }));
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
  });

  it("message from the bot itself", async () => {
    const { codex, feishu, orchestrator } = build();
    orchestrator.accept(inbound({ senderOpenId: "ou_bot" }));
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
    expect(feishu.reactions).toEqual([]);
  });

  it("duplicate redelivered event with the same message_id is ignored after restart", async () => {
    const first = build({ issueTitle: "修复 Jenkins 超时" });
    const message = inbound();
    first.orchestrator.accept(message);
    first.orchestrator.accept(message);
    await first.orchestrator.drain();
    expect(first.codex.runs).toEqual(["thr_1"]);
    first.state.close();

    const reopened = new StateStore(first.dir);
    const second = build({ store: reopened, issueTitle: "修复 Jenkins 超时" });
    second.orchestrator.accept(message);
    await second.orchestrator.drain();
    expect(second.codex.runs).toEqual([]);
    expect(second.codex.createdThreadIds).toEqual([]);
    second.state.close();
  });
});

describe("thread routing", () => {
  it("mention in the main group opens a topic from that message and never posts to the main timeline", async () => {
    const { feishu, orchestrator } = build();
    orchestrator.accept(inbound({ messageId: "om_root" }));
    await orchestrator.drain();
    expect(feishu.replies.length).toBeGreaterThan(0);
    expect(feishu.replies.every((reply) => reply.kind === "reply-in-thread")).toBe(true);
    expect(feishu.replies[0]?.messageId).toBe("om_root");
    expect(feishu.replies.some((reply) => reply.kind !== "reply-in-thread")).toBe(false);
  });

  it("mention inside an existing topic replies in that topic", async () => {
    const { feishu, orchestrator } = build({
      sessions: [{ id: "thr_existing", title: "[飞书] [2026-11-29 09:00] [#830] 旧会话" }],
      match: "thr_existing",
    });
    orchestrator.accept(
      inbound({
        messageId: "om_in_topic",
        threadId: "omt_existing",
        rootId: "om_root",
      }),
    );
    await orchestrator.drain();
    expect(feishu.listed).toContain("omt_existing");
    expect(feishu.replies.every((reply) => reply.kind === "reply-in-thread")).toBe(true);
    expect(feishu.replies[0]?.messageId).toBe("om_root");
  });

  it("the Feishu sender sets reply_in_thread and has no main-timeline create call", async () => {
    const reply = async (payload: {
      path: { message_id: string };
      data: { reply_in_thread?: boolean; msg_type: string; content: string };
    }) => {
      captured.push(payload);
      return { code: 0, data: { message_id: "om_r", thread_id: "omt_new" } };
    };
    const create = async () => {
      throw new Error("posted to the main timeline");
    };
    const captured: Array<{
      path: { message_id: string };
      data: { reply_in_thread?: boolean };
    }> = [];
    const client = {
      im: {
        v1: {
          message: { reply, create },
          messageReaction: { create: async () => ({ code: 0 }) },
        },
      },
    };
    const gateway = new LarkFeishuGateway(client as never);
    const sent = await gateway.replyInThread("om_root", "在话题里", "seed");
    expect(sent.threadId).toBe("omt_new");
    expect(captured[0]?.path.message_id).toBe("om_root");
    expect(captured[0]?.data.reply_in_thread).toBe(true);
  });
});

describe("session matching", () => {
  it("topic text contains #830 and resumes the session whose title has #830", async () => {
    const title = "[飞书] [2026-11-29 09:00] [#830] 修复 Jenkins 超时";
    const { codex, orchestrator, classifierInputs } = build({
      sessions: [
        { id: "thr_other", title: "[飞书] [2026-11-28 09:00] [#100] 别的" },
        { id: "thr_830", title },
      ],
      classifier: new LlmSessionClassifier({
        model: "gpt-6-luna",
        baseUrl: "https://example.invalid/v1",
        apiKey: "",
      }),
    });
    orchestrator.accept(inbound({ threadId: "omt_topic" }));
    await orchestrator.drain();
    expect(codex.createdThreadIds).toEqual([]);
    expect(codex.runs).toEqual(["thr_830"]);
    expect(classifierInputs[0]?.issueRefs).toContain(830);
  });

  it("multiple refs in a topic pull every reply and the classifier picks the PR session", async () => {
    const { feishu, codex, orchestrator, classifierInputs } = build({
      sessions: [
        { id: "thr_issue", title: "[飞书] [2026-11-01 10:00] [#1154] 问题" },
        { id: "thr_pr", title: "[飞书] [2026-11-02 10:00] [#1158] 拉取请求" },
      ],
      classifier: {
        match: async (input) => (input.topicText.includes("#1158") ? "thr_pr" : null),
      },
    });
    feishu.topicMessages = [
      { messageId: "om_a", text: "先看 issue #1154" },
      { messageId: "om_b", text: "对应的 PR #1158 已经开了" },
    ];
    orchestrator.accept(
      inbound({
        messageId: "om_latest",
        threadId: "omt_multi",
        rawContent: JSON.stringify({ text: "@_user_1 看 PR #1158" }),
      }),
    );
    await orchestrator.drain();
    expect(feishu.listed).toContain("omt_multi");
    expect(classifierInputs).toHaveLength(1);
    expect(classifierInputs[0]?.topicText).toContain("#1154");
    expect(classifierInputs[0]?.topicText).toContain("#1158");
    expect(classifierInputs[0]?.issueRefs).toEqual(expect.arrayContaining([1154, 1158]));
    expect(codex.createdThreadIds).toEqual([]);
    expect(codex.runs).toEqual(["thr_pr"]);
  });

  it("no ref and the classifier says no match creates a new session", async () => {
    const { codex, orchestrator, state } = build({ match: null });
    orchestrator.accept(
      inbound({ rawContent: JSON.stringify({ text: "@_user_1 看一下构建失败" }) }),
    );
    await orchestrator.drain();
    expect(state.getBinding("omt_topic")?.title).toBe("[飞书] [2026-11-30 16:11] 看一下构建失败");
    expect(codex.runs).toEqual(["thr_1"]);
  });

  it("classifier error or timeout falls back to a new session and does not crash", async () => {
    const { codex, feishu, orchestrator } = build({
      classifierError: new Error("classifier timed out"),
    });
    await expect(
      (async () => {
        orchestrator.accept(inbound({ rawContent: JSON.stringify({ text: "@_user_1 随便看看" }) }));
        await orchestrator.drain();
      })(),
    ).resolves.toBeUndefined();
    expect(codex.createdThreadIds).toHaveLength(1);
    expect(codex.runs).toEqual(["thr_1"]);
    expect(feishu.replies.some((reply) => reply.text.startsWith("处理失败"))).toBe(false);
  });

  it("a topic already bound in SQLite resumes that session without re-matching", async () => {
    const first = build();
    first.orchestrator.accept(inbound());
    await first.orchestrator.drain();
    const callsAfterCreate = first.classifierInputs.length;
    first.orchestrator.accept(
      inbound({ messageId: "om_2", threadId: "omt_topic", rawContent: '{"text":"继续"}' }),
    );
    await first.orchestrator.drain();
    expect(first.classifierInputs).toHaveLength(callsAfterCreate);
    expect(first.codex.createdThreadIds).toHaveLength(1);
    expect(first.codex.runs).toEqual(["thr_1", "thr_1"]);
  });
});

describe("titles", () => {
  it("formats [飞书] [时间] [#issue] 摘要 and the without-issue variant", () => {
    expect(
      formatSessionTitle({
        at,
        timeZone: "Asia/Shanghai",
        issueNumber: 830,
        summary: "修复 Jenkins 超时",
      }),
    ).toBe("[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins 超时");
    expect(formatSessionTitle({ at, timeZone: "Asia/Shanghai", summary: "看一下构建" })).toBe(
      "[飞书] [2026-11-30 16:11] 看一下构建",
    );
  });

  it("takes the summary from the GitHub issue title", async () => {
    const { orchestrator, state } = build({ issueTitle: "修复 Jenkins 超时" });
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(state.getBinding("omt_topic")?.title).toBe(
      "[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins 超时",
    );
  });

  it("falls back to message text when the GitHub fetch fails", async () => {
    const { codex, orchestrator, state } = build({
      github: {
        fetchIssueTitle: async () => {
          throw new Error("GitHub 502");
        },
      },
    });
    orchestrator.accept(
      inbound({ rawContent: JSON.stringify({ text: "@_user_1 请看 #830 日志" }) }),
    );
    await orchestrator.drain();
    expect(state.getBinding("omt_topic")?.title).toBe(
      "[飞书] [2026-11-30 16:11] [#830] 请看 #830 日志",
    );
    expect(codex.runs).toEqual(["thr_1"]);
  });

  it("trims a long multiline summary", () => {
    const summary = `第一行说明\n第二行 ${"很长".repeat(30)}`;
    const title = formatSessionTitle({ at, timeZone: "Asia/Shanghai", issueNumber: 830, summary });
    expect(title).not.toContain("\n");
    expect(title.startsWith("[飞书] [2026-11-30 16:11] [#830] 第一行说明")).toBe(true);
    const marker = "[#830] ";
    const summaryPart = title.slice(title.indexOf(marker) + marker.length);
    expect(Array.from(summaryPart).length).toBeLessThanOrEqual(40);
  });

  it("keeps the Feishu session title on resume", async () => {
    const { codex, orchestrator, state } = build({ issueTitle: "修复 Jenkins 超时" });
    orchestrator.accept(inbound());
    await orchestrator.drain();
    const title = state.getBinding("omt_topic")?.title;
    orchestrator.accept(
      inbound({
        messageId: "om_2",
        threadId: "omt_topic",
        rawContent: JSON.stringify({ text: "@_user_1 再查 #831" }),
      }),
    );
    await orchestrator.drain();
    expect(state.getBinding("omt_topic")?.title).toBe(title);
    expect(codex.createdThreadIds).toEqual(["thr_1"]);
    expect(codex.runs).toEqual(["thr_1", "thr_1"]);
  });
});

describe("notices", () => {
  it("first binding posts one confirmation", async () => {
    const { feishu, orchestrator } = build();
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD))).toHaveLength(
      1,
    );
  });

  it("continuing only adds the Get reaction and posts no 已读 confirmation", async () => {
    const { feishu, orchestrator } = build();
    orchestrator.accept(inbound());
    await orchestrator.drain();
    orchestrator.accept(inbound({ messageId: "om_2", threadId: "omt_topic" }));
    await orchestrator.drain();
    expect(feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD))).toHaveLength(
      1,
    );
    expect(feishu.reactions).toEqual(["om_1:Get", "om_2:Get"]);
  });

  it("reconfirms instead of crashing when the bound session changes", async () => {
    const { feishu, codex, orchestrator, state } = build({
      sessions: [{ id: "thr_new", title: "[飞书] [2026-11-30 16:11] [#830] 新会话" }],
    });
    state.upsertBinding({
      feishuThreadId: "omt_topic",
      codexThreadId: "thr_new",
      title: "[飞书] [2026-11-30 16:11] [#830] 新会话",
      created: false,
      confirmed: true,
      confirmedSessionId: "thr_old",
    });
    feishu.topicMessages = [
      {
        messageId: "om_old",
        text: `${CONFIRMATION_LEAD}\n已关联：[飞书] [2026-11-01 09:00] [#830] 旧会话`,
      },
    ];
    expect(
      planConfirmation({
        confirmed: true,
        confirmedSessionId: "thr_old",
        boundSessionId: "thr_new",
        boundTitle: "[飞书] [2026-11-30 16:11] [#830] 新会话",
        topicMessages: feishu.topicMessages,
      }),
    ).toBe("reconfirm");
    await expect(
      (async () => {
        orchestrator.accept(inbound({ messageId: "om_next", threadId: "omt_topic" }));
        await orchestrator.drain();
      })(),
    ).resolves.toBeUndefined();
    expect(codex.createdThreadIds).toEqual([]);
    expect(codex.runs).toEqual(["thr_new"]);
    const confirmations = feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.text).toContain("新会话");
    expect(state.getBinding("omt_topic")?.confirmedSessionId).toBe("thr_new");
  });
});

describe("writer lock", () => {
  it("desktop holder posts one notice, queues, then resumes without forking or a new session", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "codex-home-"));
    const lockFile = writerLockPath(home, "thr_existing");
    mkdirSync(path.dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, "");
    const title = "[飞书] [2026-11-29 09:00] [#830] 修复 Jenkins 超时";
    const { feishu, codex, locks, orchestrator } = build({
      sessions: [{ id: "thr_existing", title }],
      match: "thr_existing",
      lock: "other",
    });
    orchestrator.accept(inbound({ threadId: "omt_topic" }));
    await orchestrator.drain();
    expect(feishu.replies.filter((reply) => reply.text === LOCK_NOTICE)).toHaveLength(1);
    expect(codex.createdThreadIds).toEqual([]);
    expect(codex.runs).toEqual([]);
    expect(existsSync(lockFile)).toBe(true);
    const commands: string[] = [];
    await probeWriterLock({
      codexHome: home,
      threadId: "thr_existing",
      run: async (command) => {
        commands.push(command);
        return { stdout: "4242\n", code: 0 };
      },
    });
    expect(commands).toEqual(["lsof"]);
    expect(existsSync(lockFile)).toBe(true);
    locks.current = "free";
    await orchestrator.tickLocks();
    await orchestrator.drain();
    expect(codex.runs).toEqual(["thr_existing"]);
    expect(codex.createdThreadIds).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });

  it("processes multiple messages queued while locked in order", async () => {
    const title = "[飞书] [2026-11-29 09:00] [#830] 修复 Jenkins 超时";
    const { codex, locks, orchestrator } = build({
      sessions: [{ id: "thr_existing", title }],
      match: "thr_existing",
      lock: "other",
    });
    orchestrator.accept(
      inbound({
        messageId: "om_first",
        threadId: "omt_topic",
        rawContent: JSON.stringify({ text: "第一条排队" }),
      }),
    );
    orchestrator.accept(
      inbound({
        messageId: "om_second",
        threadId: "omt_topic",
        rawContent: JSON.stringify({ text: "第二条排队" }),
      }),
    );
    await orchestrator.drain();
    expect(codex.turns).toEqual([]);
    locks.current = "free";
    await orchestrator.tickLocks();
    await orchestrator.drain();
    expect(codex.turns.map((turn) => turn.threadId)).toEqual(["thr_existing", "thr_existing"]);
    expect(codex.turns[0]?.text).toContain("第一条排队");
    expect(codex.turns[1]?.text).toContain("第二条排队");
    expect(codex.createdThreadIds).toEqual([]);
  });
});

describe("timeouts", () => {
  it("does not kill a 15 minute bit install while activity keeps arriving", () => {
    let now = 0;
    const watchdog = new TurnWatchdog({
      idleTimeoutMs: 30 * 60 * 1000,
      hardTimeoutMs: 4 * 60 * 60 * 1000,
      now: () => now,
    });
    watchdog.start();
    for (let minute = 1; minute <= 25; minute += 1) {
      now = minute * 60 * 1000;
      watchdog.markActivity();
      expect(watchdog.poll(), `minute ${minute}`).toBe("continue");
    }
  });

  it("30 minutes of no activity posts a stuck notice and asks the turn to stop", async () => {
    let now = Date.parse("2026-11-30T08:11:00Z");
    const { feishu, codex, orchestrator } = build({ now: () => new Date(now) });
    const original = codex.run.bind(codex);
    codex.run = async (input) => {
      input.onActivity?.();
      now += 30 * 60 * 1000;
      return original(input);
    };
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(feishu.replies.some((reply) => reply.text.includes("30 分钟"))).toBe(true);
    expect(codex.runs).toEqual(["thr_1"]);
  });

  it("enforces the 4 hour hard cap even when output is still arriving", async () => {
    let now = Date.parse("2026-11-30T08:11:00Z");
    const { feishu, codex, orchestrator } = build({ now: () => new Date(now) });
    const original = codex.run.bind(codex);
    codex.run = async (input) => {
      now += 4 * 60 * 60 * 1000;
      input.onActivity?.();
      return original(input);
    };
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(feishu.replies.some((reply) => reply.text.includes("4 小时"))).toBe(true);
  });

  it("an interrupted CLI process posts an unconfirmed outcome", async () => {
    const { feishu, codex, orchestrator } = build();
    const original = codex.run.bind(codex);
    codex.run = async (input) => {
      await original(input);
      throw new CodexDisconnectedError("codex exec exited");
    };
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(feishu.replies.map((reply) => reply.text)).toContain(DISCONNECT_NOTICE);
    expect(feishu.replies.some((reply) => reply.text.includes("已经开了 PR"))).toBe(false);
    expect(codex.createdThreadIds).toHaveLength(1);
  });
});

describe("confinement", () => {
  it("refuses cwd outside infra-mon, including traversal and symlink escapes", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "work-"));
    const root = path.join(parent, "infra-mon");
    const outside = path.join(parent, "other");
    const worktree = path.join(parent, "private-tmp-worktree");
    mkdirSync(root);
    mkdirSync(outside);
    mkdirSync(worktree);
    expect(() => resolveInsideRoot(outside, root)).toThrow(CwdNotAllowedError);
    expect(() => resolveInsideRoot(path.resolve(root, "..", "other"), root)).toThrow(
      CwdNotAllowedError,
    );
    const link = path.join(root, "escape");
    symlinkSync(outside, link);
    expect(() => resolveInsideRoot(link, root)).toThrow(CwdNotAllowedError);
    expect(() => resolveInsideRoot(worktree, root)).toThrow(CwdNotAllowedError);
    expect(resolveInsideRoot(worktree, worktree)).toBe(realpathSync(worktree));
    rmSync(parent, { recursive: true, force: true });
  });

  it("allows a /private/tmp style worktree only when that directory is the configured root", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "private-tmp-"));
    const checkout = path.join(parent, "infra-mon");
    const worktree = path.join(parent, "worktree");
    mkdirSync(checkout);
    mkdirSync(worktree);
    expect(() =>
      loadConfig(
        {
          ...envFor(checkout),
          INFRA_MON_ROOT: worktree,
          CODEX_ALLOWED_ROOT: checkout,
        },
        { binExists: () => true },
      ),
    ).toThrow(ConfigError);
    const configured = loadConfig(
      { ...envFor(worktree), INFRA_MON_ROOT: worktree, CODEX_ALLOWED_ROOT: worktree },
      { binExists: () => true },
    );
    const canonicalWorktree = realpathSync(worktree);
    expect(configured.codex.cwd).toBe(canonicalWorktree);
    expect(configured.codex.allowedRoot).toBe(canonicalWorktree);
    rmSync(parent, { recursive: true, force: true });
  });
});

describe("config and startup", () => {
  it("missing required env is exit code 78 with a clear message", () => {
    const root = mkdtempSync(path.join(tmpdir(), "infra-"));
    expect.assertions(2);
    try {
      loadConfig({ HOME: root, PATH: "/usr/bin" }, { binExists: () => true });
    } catch (error) {
      expect(exitCodeForStartupError(error)).toBe(78);
      expect(error instanceof Error ? error.message : "").toMatch(/FEISHU_APP_ID/);
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("creates the state dir when it is absent", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "state-parent-"));
    const dir = path.join(parent, "missing", "lark-mention");
    expect(existsSync(dir)).toBe(false);
    const store = new StateStore(dir);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(path.join(dir, "logs"))).toBe(true);
    expect(existsSync(path.join(dir, "state.sqlite"))).toBe(true);
    store.close();
    rmSync(parent, { recursive: true, force: true });
  });
});

function envFor(root: string): NodeJS.ProcessEnv {
  return {
    FEISHU_APP_ID: "cli_0123456789abcdef",
    FEISHU_APP_SECRET: "secret",
    FEISHU_CHAT_ID: "oc_dev",
    MALOU_MODE: "codex",
    INFRA_MON_ROOT: root,
    CODEX_ALLOWED_ROOT: root,
    HOME: root,
    PATH: "/usr/bin",
  };
}
