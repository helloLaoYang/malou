import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CONFIRMATION_LEAD, LOCK_NOTICE, RESTART_NOTICE } from "../src/copy.js";
import type { InboundMessage } from "../src/feishu/events.js";
import type { WriterLockProbe, LockStatus } from "../src/lock/probe.js";
import type { SessionClassifier } from "../src/matcher/classifier.js";
import { StateStore } from "../src/session/store.js";
import { Orchestrator, type CodexGateway, type FeishuGateway } from "../src/router/orchestrator.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(): StateStore {
  const dir = mkdtempSync(path.join(tmpdir(), "state-"));
  dirs.push(dir);
  return new StateStore(dir);
}

function inbound(partial: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: "om_1",
    chatId: "oc_dev",
    messageType: "text",
    rawContent: JSON.stringify({ text: "@_user_1 请看 #830" }),
    mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
    ...partial,
  };
}

class FakeFeishu implements FeishuGateway {
  readonly replies: Array<{ messageId: string; text: string }> = [];
  readonly reactions: string[] = [];
  topicMessages: Array<{ messageId: string; text: string }> = [];

  async replyInThread(
    messageId: string,
    text: string,
  ): Promise<{ messageId: string; threadId?: string }> {
    this.replies.push({ messageId, text });
    return { messageId: `om_reply_${this.replies.length}`, threadId: "omt_topic" };
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    this.reactions.push(`${messageId}:${emojiType}`);
  }

  async listTopicMessages(): Promise<Array<{ messageId: string; text: string }>> {
    return this.topicMessages;
  }
}

class FakeCodex implements CodexGateway {
  readonly created: string[] = [];
  readonly runs: string[] = [];
  sessions: Array<{ id: string; title: string }> = [];
  stop: "continue" | "idle" | "hard" = "continue";

  async listSessions(): Promise<Array<{ id: string; title: string }>> {
    return this.sessions;
  }

  async createSession(input: { cwd: string; title: string }): Promise<{ id: string }> {
    this.created.push(input.title);
    const id = `thr_${this.created.length}`;
    this.sessions.push({ id, title: input.title });
    return { id };
  }

  async resumeAndRun(input: {
    threadId: string;
    text: string;
    onSubmitted?: () => void;
    shouldStop?: () => "continue" | "idle" | "hard";
  }): Promise<{ status: string; text: string; stopped: "idle" | "hard" | null }> {
    input.onSubmitted?.();
    this.runs.push(input.threadId);
    const stopped = input.shouldStop?.() ?? this.stop;
    if (stopped !== "continue") return { status: "interrupted", text: "", stopped };
    return { status: "completed", text: "构建已恢复", stopped: null };
  }
}

function build(options?: {
  sessions?: Array<{ id: string; title: string }>;
  match?: string | null;
  lock?: LockStatus;
  now?: Date;
  issueTitle?: string | null;
  idleTimeoutMs?: number;
  hardTimeoutMs?: number;
}) {
  const feishu = new FakeFeishu();
  const codex = new FakeCodex();
  codex.sessions = options?.sessions ?? [];
  const locks: WriterLockProbe & { current: LockStatus } = {
    current: options?.lock ?? "free",
    status: async () => locks.current,
  };
  const classifier: SessionClassifier = {
    match: async () => options?.match ?? null,
  };
  const state = store();
  const orchestrator = new Orchestrator({
    allowedChatId: "oc_dev",
    botOpenId: "ou_bot",
    botName: "冯杨的吗喽",
    cwd: "/infra-mon",
    githubRepo: "mimironhz/issues",
    timeZone: "Asia/Shanghai",
    idleTimeoutMs: options?.idleTimeoutMs ?? 30 * 60 * 1000,
    hardTimeoutMs: options?.hardTimeoutMs ?? 4 * 60 * 60 * 1000,
    progressIntervalMs: 60_000,
    store: state,
    feishu,
    codex,
    classifier,
    locks,
    github: {
      fetchIssueTitle: async () => options?.issueTitle ?? null,
    },
    now: () => options?.now ?? new Date("2026-11-30T08:11:00Z"),
  });
  return { feishu, codex, locks, orchestrator, state };
}

describe("orchestrator", () => {
  it("drops messages that are not a mention in the configured group", async () => {
    const { feishu, codex, orchestrator } = build();
    orchestrator.accept(inbound({ chatId: "oc_other" }));
    orchestrator.accept(inbound({ messageId: "om_2", mentions: [] }));
    orchestrator.accept(
      inbound({ messageId: "om_3", mentions: [{ openId: "ou_other", name: "别人" }] }),
    );
    await orchestrator.drain();
    expect(codex.created).toEqual([]);
    expect(codex.runs).toEqual([]);
    expect(feishu.replies).toEqual([]);
    expect(feishu.reactions).toEqual([]);
  });

  it("dedupes a redelivered message id", async () => {
    const { codex, orchestrator } = build({ issueTitle: "修复 Jenkins 超时" });
    const message = inbound();
    orchestrator.accept(message);
    orchestrator.accept(message);
    await orchestrator.drain();
    expect(codex.runs).toEqual(["thr_1"]);
  });

  it("creates one session, names it from the issue, and confirms once", async () => {
    const { feishu, codex, orchestrator } = build({ issueTitle: "修复 Jenkins 超时" });
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(codex.created).toEqual(["[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins 超时"]);
    expect(feishu.replies[0]?.text.startsWith(CONFIRMATION_LEAD)).toBe(true);
    expect(feishu.replies.at(-1)?.text).toBe("构建已恢复");
    expect(feishu.reactions).toEqual(["om_1:Get"]);

    orchestrator.accept(
      inbound({ messageId: "om_2", threadId: "omt_topic", rawContent: '{"text":"继续"}' }),
    );
    await orchestrator.drain();
    expect(codex.created).toHaveLength(1);
    expect(codex.runs).toEqual(["thr_1", "thr_1"]);
    expect(feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD))).toHaveLength(
      1,
    );
    expect(feishu.reactions).toEqual(["om_1:Get", "om_2:Get"]);
  });

  it("omits the issue segment when the message has no number", async () => {
    const { codex, orchestrator } = build();
    orchestrator.accept(
      inbound({ rawContent: JSON.stringify({ text: "@_user_1 看一下构建失败" }) }),
    );
    await orchestrator.drain();
    expect(codex.created).toEqual(["[飞书] [2026-11-30 16:11] 看一下构建失败"]);
  });

  it("binds a new topic to an existing session without renaming it", async () => {
    const title = "[飞书] [2026-11-29 09:00] [#830] 修复 Jenkins 超时";
    const { feishu, codex, orchestrator } = build({
      sessions: [{ id: "thr_existing", title }],
      match: "thr_existing",
    });
    orchestrator.accept(inbound());
    await orchestrator.drain();
    expect(codex.created).toEqual([]);
    expect(codex.runs).toEqual(["thr_existing"]);
    expect(feishu.replies[0]?.text).toContain(CONFIRMATION_LEAD);
    expect(feishu.replies[0]?.text).toContain(title);

    orchestrator.accept(inbound({ messageId: "om_2", threadId: "omt_topic" }));
    await orchestrator.drain();
    expect(codex.created).toEqual([]);
    expect(feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD))).toHaveLength(
      1,
    );
    expect(feishu.reactions).toContain("om_2:Get");
  });

  it("queues on a writer lock, posts one notice, and resumes the same session", async () => {
    const title = "[飞书] [2026-11-29 09:00] [#830] 修复 Jenkins 超时";
    const { feishu, codex, locks, orchestrator } = build({
      sessions: [{ id: "thr_existing", title }],
      match: "thr_existing",
      lock: "other",
    });
    orchestrator.accept(inbound({ threadId: "omt_topic" }));
    await orchestrator.drain();
    orchestrator.accept(inbound({ messageId: "om_2", threadId: "omt_topic" }));
    await orchestrator.drain();
    expect(codex.created).toEqual([]);
    expect(codex.runs).toEqual([]);
    expect(feishu.replies.filter((reply) => reply.text === LOCK_NOTICE)).toHaveLength(1);
    expect(feishu.replies.some((reply) => reply.text.includes(CONFIRMATION_LEAD))).toBe(false);

    locks.current = "free";
    await orchestrator.tickLocks();
    await orchestrator.drain();
    expect(codex.runs).toEqual(["thr_existing", "thr_existing"]);
    expect(codex.created).toEqual([]);
    expect(feishu.replies.filter((reply) => reply.text.includes(CONFIRMATION_LEAD))).toHaveLength(
      1,
    );
  });

  it("posts an idle timeout instead of waiting forever", async () => {
    const { feishu, orchestrator } = build();
    const original = FakeCodex.prototype.resumeAndRun;
    FakeCodex.prototype.resumeAndRun = async function (input) {
      this.runs.push(input.threadId);
      input.onSubmitted?.();
      return { status: "interrupted", text: "做到一半", stopped: "idle" };
    };
    orchestrator.accept(inbound());
    await orchestrator.drain();
    FakeCodex.prototype.resumeAndRun = original;
    expect(feishu.replies.some((reply) => reply.text.includes("30 分钟"))).toBe(true);
    expect(feishu.replies.some((reply) => reply.text === "做到一半")).toBe(true);
  });

  it("does not submit a turn again after a restart once it was submitted", async () => {
    const { feishu, codex, orchestrator, state } = build();
    const message = inbound();
    state.claim(message);
    state.updateJob(message.messageId, { phase: "submitted", codexThreadId: "thr_9" });
    await orchestrator.recover();
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
    expect(feishu.replies.map((reply) => reply.text)).toEqual([RESTART_NOTICE]);
    expect(state.getJob(message.messageId)?.status).toBe("done");
  });
});
