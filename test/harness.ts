import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { InboundMessage } from "../src/feishu/events.js";
import type { LockStatus, WriterLockProbe } from "../src/lock/probe.js";
import type { ClassifierInput, SessionClassifier } from "../src/matcher/classifier.js";
import type { IssueTitleClient } from "../src/session/github.js";
import { StateStore } from "../src/session/store.js";
import { Orchestrator, type CodexGateway, type FeishuGateway } from "../src/router/orchestrator.js";

const dirs: string[] = [];

export function cleanupHarness(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function inbound(partial: Partial<InboundMessage> = {}): InboundMessage {
  return {
    messageId: "om_1",
    chatId: "oc_dev",
    messageType: "text",
    rawContent: JSON.stringify({ text: "@_user_1 请看 #830" }),
    mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
    ...partial,
  };
}

export class FakeFeishu implements FeishuGateway {
  readonly replies: Array<{ messageId: string; text: string; kind: "reply-in-thread" }> = [];
  readonly reactions: string[] = [];
  readonly listed: string[] = [];
  topicMessages: Array<{ messageId: string; text: string }> = [];

  async replyInThread(
    messageId: string,
    text: string,
  ): Promise<{ messageId: string; threadId?: string }> {
    this.replies.push({ messageId, text, kind: "reply-in-thread" });
    return { messageId: `om_reply_${this.replies.length}`, threadId: "omt_topic" };
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    this.reactions.push(`${messageId}:${emojiType}`);
  }

  async listTopicMessages(threadId: string): Promise<Array<{ messageId: string; text: string }>> {
    this.listed.push(threadId);
    return this.topicMessages;
  }
}

export class FakeCodex implements CodexGateway {
  readonly created: string[] = [];
  readonly runs: string[] = [];
  readonly turns: Array<{ threadId: string; text: string }> = [];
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
    onActivity?: () => void;
    onSubmitted?: () => void;
    shouldStop?: () => "continue" | "idle" | "hard";
  }): Promise<{ status: string; text: string; stopped: "idle" | "hard" | null }> {
    input.onSubmitted?.();
    this.turns.push({ threadId: input.threadId, text: input.text });
    this.runs.push(input.threadId);
    const stopped = input.shouldStop?.() ?? this.stop;
    if (stopped !== "continue") return { status: "interrupted", text: "", stopped };
    return { status: "completed", text: "构建已恢复", stopped: null };
  }
}

export interface HarnessOptions {
  sessions?: Array<{ id: string; title: string }>;
  match?: string | null;
  lock?: LockStatus;
  now?: () => Date;
  issueTitle?: string | null;
  idleTimeoutMs?: number;
  hardTimeoutMs?: number;
  store?: StateStore;
  classifier?: SessionClassifier;
  classifierError?: Error;
  github?: IssueTitleClient;
}

export function build(options: HarnessOptions = {}) {
  const feishu = new FakeFeishu();
  const codex = new FakeCodex();
  codex.sessions = options.sessions ? [...options.sessions] : [];
  const locks: WriterLockProbe & { current: LockStatus } = {
    current: options.lock ?? "free",
    status: async () => locks.current,
  };
  const classifierInputs: ClassifierInput[] = [];
  const inner = options.classifier ?? {
    match: async () => options.match ?? null,
  };
  const classifier: SessionClassifier = {
    match: async (input, candidates) => {
      classifierInputs.push(input);
      if (options.classifierError) throw options.classifierError;
      return inner.match(input, candidates);
    },
  };
  const dir = options.store ? "" : mkdtempSync(path.join(tmpdir(), "state-"));
  if (dir) dirs.push(dir);
  const state = options.store ?? new StateStore(dir);
  const fixed = new Date("2026-11-30T08:11:00Z");
  const orchestrator = new Orchestrator({
    allowedChatId: "oc_dev",
    botOpenId: "ou_bot",
    botName: "冯杨的吗喽",
    cwd: "/infra-mon",
    githubRepo: "mimironhz/issues",
    timeZone: "Asia/Shanghai",
    idleTimeoutMs: options.idleTimeoutMs ?? 30 * 60 * 1000,
    hardTimeoutMs: options.hardTimeoutMs ?? 4 * 60 * 60 * 1000,
    progressIntervalMs: 60_000,
    store: state,
    feishu,
    codex,
    classifier,
    locks,
    github: options.github ?? {
      fetchIssueTitle: async () => options.issueTitle ?? null,
    },
    now: options.now ?? (() => fixed),
  });
  return { feishu, codex, locks, orchestrator, state, dir, classifierInputs };
}
