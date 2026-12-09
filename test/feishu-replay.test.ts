import http from "node:http";
import https from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexDisconnectedError } from "../src/codex/errors.js";
import { MentionForwarder } from "../src/forward/forwarder.js";
import { CONFIRMATION_LEAD, DISCONNECT_NOTICE, LOCK_NOTICE } from "../src/copy.js";
import { deterministicMatch } from "../src/matcher/classifier.js";
import type { InboundMessage } from "../src/feishu/events.js";
import { Orchestrator, type FeishuGateway } from "../src/router/orchestrator.js";
import { requestsNewSession } from "../src/router/new-session.js";
import { extractGithubUrls, extractIssueRefs } from "../src/session/issues.js";
import { StateStore } from "../src/session/store.js";
import { TurnWatchdog } from "../src/turn/timeout.js";
import { loadFixtures, type FixtureJob, type TopicFixture } from "./feishu-replay-load.js";
import { FakeCodex } from "./harness.js";

vi.mock("@larksuiteoapi/node-sdk", () => {
  class DeniedFeishuClient {
    constructor() {
      throw new Error("real Feishu client forbidden");
    }
  }
  return {
    Client: DeniedFeishuClient,
    WSClient: DeniedFeishuClient,
    EventDispatcher: DeniedFeishuClient,
  };
});

const networkBlocked = (label: string) => {
  const denied = () => {
    throw new Error(`fixture replay blocked a real network call: ${label}`);
  };
  return denied;
};
http.request = networkBlocked("http.request") as typeof http.request;
http.get = networkBlocked("http.get") as typeof http.get;
https.request = networkBlocked("https.request") as typeof https.request;
https.get = networkBlocked("https.get") as typeof https.get;
globalThis.fetch = networkBlocked("fetch") as typeof fetch;
class DeniedWebSocket {
  constructor() {
    throw new Error("fixture replay blocked a real WebSocket");
  }
}
globalThis.WebSocket = DeniedWebSocket as unknown as typeof WebSocket;

const fixtures = loadFixtures();
const dirs: string[] = [];

afterEach(() => {
  dirs.splice(0);
});

describe("fixture replay guard", () => {
  it("fails if a real Feishu client or a real HTTP call is constructed", async () => {
    const sdk = await import("@larksuiteoapi/node-sdk");
    expect(() => new sdk.WSClient({ appId: "cli_0123456789abcdef", appSecret: "x" })).toThrow(
      /real Feishu client forbidden/,
    );
    expect(() => new sdk.Client({ appId: "cli_0123456789abcdef", appSecret: "x" })).toThrow(
      /real Feishu client forbidden/,
    );
    expect(() => http.request({ host: "open.feishu.cn" })).toThrow(/real network call/);
    expect(() => fetch("https://open.feishu.cn")).toThrow(/real network call/);
    expect(() => new WebSocket("wss://open.feishu.cn")).toThrow(/real WebSocket/);
  });
});

describe("real Feishu topic replay", () => {
  it.each(fixtures.topics.map((topic) => [topic.id, topic] as const))(
    "%s follows the new rules",
    async (_id, topic) => {
      const replay = await replayTopic(topic);
      expect(replay.mainTimelinePosts).toEqual([]);
      expect(replay.feishu.replies.every((reply) => reply.kind === "reply-in-thread")).toBe(true);
      expect(replay.feishu.reactions).toEqual(topic.jobs.map((job) => `${job.message_id}:Get`));
      expect(replay.newSessionTitles).toHaveLength(replay.codex.createdThreadIds.length);
      for (const title of replay.newSessionTitles) {
        expect(title).toMatch(/^\[飞书\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]( \[#\d+\])? \S/);
        expect(title).not.toContain("飞书提及");
        expect(title).not.toContain("[#]");
      }
      expect(replay.feishu.replies.filter((reply) => reply.text === LOCK_NOTICE)).toHaveLength(0);
      assertTopic(topic, replay);
    },
  );
});

describe("cross-cutting fixture scenarios", () => {
  it("filters mentions that are not this bot, missing, or in another chat", async () => {
    const { orchestrator, codex, feishu } = setup({ threadId: "thread_filter" });
    const filter = fixtures.scenarios.messageFilter;
    for (const sample of filter.samples.bot_is_not_mentioned) {
      orchestrator.accept(sampleToInbound(sample, "mentioned-other"));
    }
    for (const sample of filter.samples.mentions_missing) {
      orchestrator.accept(sampleToInbound(sample, "missing"));
    }
    orchestrator.accept(
      inboundFrom("mid_other_chat", "chat_other", "thread_x", "@冯杨的吗喽 看一下", true),
    );
    await orchestrator.drain();
    expect(codex.runs).toEqual([]);
    expect(codex.createdThreadIds).toEqual([]);
    expect(feishu.replies).toEqual([]);
    expect(feishu.reactions).toEqual([]);
  });

  it("opens a topic for an accepted main-group mention and stays inside an existing topic", async () => {
    const { orchestrator, feishu, codex } = setup({ threadId: "thread_from_main" });
    const main = fixtures.scenarios.messageFilter.samples.accepted_main_group[0];
    if (!main) throw new Error("missing main-group sample");
    orchestrator.accept(sampleToInbound(main, "bot"));
    await orchestrator.drain();
    expect(feishu.replies[0]?.kind).toBe("reply-in-thread");
    expect(feishu.replies[0]?.messageId).toBe(main.message_id);
    expect(codex.createdThreadIds).toHaveLength(1);

    const threaded = fixtures.scenarios.messageFilter.samples.accepted_in_thread[0];
    if (!threaded) throw new Error("missing in-thread sample");
    const { orchestrator: second, feishu: feishu2 } = setup({
      threadId: String(threaded.thread_id),
    });
    second.accept(sampleToInbound(threaded, "bot"));
    await second.drain();
    expect(feishu2.replies.every((reply) => reply.kind === "reply-in-thread")).toBe(true);
    expect(feishu2.replies[0]?.messageId).toBe(threaded.root_id ?? threaded.message_id);
  });

  it("dedupes a redelivered message id and does not run Codex twice", async () => {
    const topic = topicById("topic-830-personnel");
    const job = topic.jobs.find((item) => item.message_id === "mid_830_publish");
    if (!job) throw new Error("missing publish job");
    const { orchestrator, codex, feishu } = setup({
      threadId: "thread_830",
      sessions: [
        { id: "sess_codex_830_final", title: "[飞书] [2026-11-13 13:57] [#830] 人员管理" },
      ],
      binding: {
        feishuThreadId: "thread_830",
        codexThreadId: "sess_codex_830_final",
        title: "[飞书] [2026-11-13 13:57] [#830] 人员管理",
      },
    });
    const message = jobToInbound(job);
    orchestrator.accept(message);
    orchestrator.accept(message);
    await orchestrator.drain();
    orchestrator.accept(message);
    await orchestrator.drain();
    expect(codex.runs).toEqual(["sess_codex_830_final"]);
    expect(codex.createdThreadIds).toEqual([]);
    expect(feishu.replies.filter((reply) => reply.text === "构建已恢复")).toHaveLength(1);
    expect(feishu.replies.some((reply) => reply.text.includes(CONFIRMATION_LEAD))).toBe(false);
  });

  it("posts one writer-lock notice, queues, and resumes the same session", async () => {
    const topic = topicById("topic-830-personnel");
    const job = topic.jobs.find((item) => item.message_id === "mid_830_publish");
    if (!job) throw new Error("missing publish job");
    const { orchestrator, codex, feishu, locks } = setup({
      threadId: "thread_830",
      lock: "other",
      sessions: [
        { id: "sess_codex_830_final", title: "[飞书] [2026-11-13 13:57] [#830] 人员管理" },
      ],
      binding: {
        feishuThreadId: "thread_830",
        codexThreadId: "sess_codex_830_final",
        title: "[飞书] [2026-11-13 13:57] [#830] 人员管理",
      },
    });
    orchestrator.accept(jobToInbound(job));
    orchestrator.accept(
      inboundFrom("mid_830_again", "chat_devtest", "thread_830", "@冯杨的吗喽 再发一次", true),
    );
    await orchestrator.drain();
    expect(feishu.replies.filter((reply) => reply.text === LOCK_NOTICE)).toHaveLength(1);
    expect(codex.createdThreadIds).toEqual([]);
    expect(codex.runs).toEqual([]);
    locks.current = "free";
    await orchestrator.tickLocks();
    await orchestrator.drain();
    expect(codex.runs).toEqual(["sess_codex_830_final", "sess_codex_830_final"]);
    expect(codex.createdThreadIds).toEqual([]);
    expect(feishu.replies.filter((reply) => reply.text === LOCK_NOTICE)).toHaveLength(1);
  });

  it("does not treat the historical ~20 minute gap as idle, and does treat 30 minutes as stuck", () => {
    const elapsed = fixtures.scenarios.timeout.historical_timeout.elapsed_ms_after_ack;
    expect(elapsed).toBeLessThan(30 * 60 * 1000);
    let now = 0;
    const watchdog = new TurnWatchdog({
      idleTimeoutMs: 30 * 60 * 1000,
      hardTimeoutMs: 4 * 60 * 60 * 1000,
      now: () => now,
    });
    watchdog.start();
    now = elapsed;
    expect(watchdog.poll()).toBe("continue");
    now = 30 * 60 * 1000;
    expect(watchdog.poll()).toBe("idle");
  });

  it("resumes the same session after a disconnect when the user mentions again", async () => {
    const topic = topicById("topic-1154-device-detail");
    const first = topic.jobs[0];
    const again = topic.jobs[1];
    if (!first || !again) throw new Error("missing 1154 jobs");
    const replay = await replayTopic(topic, {
      failFirstTurn: true,
    });
    expect(replay.codex.createdThreadIds).toHaveLength(1);
    expect(replay.newSessionTitles[0]).toContain("[#1154]");
    expect(new Set(replay.codex.runs)).toEqual(new Set([replay.codex.runs[0]]));
    expect(replay.codex.runs.length).toBeGreaterThanOrEqual(2);
    expect(replay.feishu.replies.some((reply) => reply.text === DISCONNECT_NOTICE)).toBe(true);
    expect(replay.feishu.replies.some((reply) => reply.text.includes("已经开了 PR"))).toBe(false);
    const confirmations = replay.feishu.replies.filter((reply) =>
      reply.text.includes(CONFIRMATION_LEAD),
    );
    expect(confirmations).toHaveLength(1);
  });
});

function topicById(id: string): TopicFixture {
  const topic = fixtures.topics.find((item) => item.id === id);
  if (!topic) throw new Error(id);
  return topic;
}

function assertTopic(topic: TopicFixture, replay: Replay): void {
  const confirmations = replay.feishu.replies.filter((reply) =>
    reply.text.includes(CONFIRMATION_LEAD),
  );
  if (topic.id === "topic-1087-bug") {
    expect(requestsNewSession(topic.jobs[1]?.event.content ?? "")).toBe(true);
    expect(replay.codex.createdThreadIds).toHaveLength(2);
    expect(replay.codex.runs[0]).not.toBe(replay.codex.runs[1]);
    // The new-session message names issue 967 as 主需求. The topic started on 1087.
    expect(replay.newSessionTitles[1]).toMatch(/\[#(967|1087)\]/);
    expect(confirmations.length).toBeGreaterThanOrEqual(2);
    return;
  }
  expect(new Set(replay.codex.runs).size).toBe(1);
  if (replay.prebound) {
    expect(replay.codex.createdThreadIds).toEqual([]);
    expect(confirmations).toHaveLength(0);
    expect(replay.codex.runs.every((id) => id === replay.preboundId)).toBe(true);
    return;
  }
  expect(replay.codex.createdThreadIds).toHaveLength(1);
  expect(confirmations).toHaveLength(1);
  const title = replay.newSessionTitles[0] ?? "";
  switch (topic.id) {
    case "topic-1154-device-detail":
      expect(title).toContain("[2026-11-16 15:09]");
      expect(title).toContain("[#1154]");
      expect(title).toContain("设备名称");
      break;
    case "topic-1166-datepicker":
      expect(title).toContain("[#1166]");
      expect(title).toContain("时间选择器");
      expect(replay.codex.createdThreadIds).toHaveLength(1);
      break;
    case "topic-830-personnel":
      expect(title).toContain("[#830]");
      expect(title).toContain("人员管理");
      break;
    case "topic-exam-training":
      expect(title).toMatch(/\[#\d+\]/);
      expect(replay.codex.runs).toHaveLength(2);
      break;
    case "topic-pr-verification":
      expect(title).toContain("[2026-10-27 18:12]");
      expect(title).toContain("人工验证");
      expect(title).not.toMatch(/\[#\d+\]/);
      expect(replay.codex.runs).toHaveLength(6);
      break;
    case "topic-rebuild-ci-testing":
    case "topic-rebuild-ci-testing-user-d":
      expect(title).toContain("重建");
      expect(title).not.toMatch(/\[#\d+\]/);
      break;
    case "topic-diagrams":
      expect(title).not.toMatch(/\[#\d+\]/);
      expect(replay.codex.runs).toHaveLength(2);
      break;
    case "topic-pwchrome":
      expect(title).toContain("PWCHROME-20261113-A");
      expect(title).not.toMatch(/\[#\d+\]/);
      expect(replay.codex.runs).toHaveLength(3);
      break;
    case "topic-950-schema":
      expect(title).toContain("[#950]");
      break;
    default:
      break;
  }
}

interface Replay {
  feishu: ReplayFeishu;
  codex: FakeCodex;
  newSessionTitles: string[];
  prebound: boolean;
  preboundId: string | null;
  mainTimelinePosts: string[];
}

async function replayTopic(
  topic: TopicFixture,
  options?: { failFirstTurn?: boolean },
): Promise<Replay> {
  const prebound = sessionExistedBefore(topic);
  const session = topic.jobs[0]?.session;
  const replay = setup({
    threadId: topic.thread_id ?? `thread_opened_${topic.id}`,
    sessions: prebound && session?.title ? [{ id: session.id, title: session.title }] : [],
    binding:
      prebound && topic.thread_id && session?.title
        ? { feishuThreadId: topic.thread_id, codexThreadId: session.id, title: session.title }
        : undefined,
    topicMessages: topic.messages.map((message) => ({
      messageId: message.message_id,
      text: message.text,
    })),
  });
  let failed = false;
  if (options?.failFirstTurn) {
    const original = replay.codex.run.bind(replay.codex);
    replay.codex.run = async (input) => {
      const result = await original(input);
      if (!failed) {
        failed = true;
        throw new CodexDisconnectedError("codex exec exited");
      }
      return result;
    };
  }
  for (const job of topic.jobs) {
    replay.now = new Date(job.received_at.iso);
    replay.orchestrator.accept(jobToInbound(job));
    await replay.orchestrator.drain();
  }
  const newSessionPrefix = `${CONFIRMATION_LEAD}\n已新建：`;
  return {
    feishu: replay.feishu,
    codex: replay.codex,
    newSessionTitles: replay.feishu.replies
      .filter((reply) => reply.text.startsWith(newSessionPrefix))
      .map((reply) => reply.text.slice(newSessionPrefix.length)),
    prebound,
    preboundId: prebound ? (session?.id ?? null) : null,
    mainTimelinePosts: replay.feishu.mainTimelinePosts,
  };
}

function sessionExistedBefore(topic: TopicFixture): boolean {
  const reason = topic.jobs[0]?.route_reason ?? "";
  const session = topic.jobs[0]?.session;
  return (
    session?.kind === "codex" &&
    Boolean(session.title) &&
    /Matched Codex thread by title|Continuing the single session already bound/.test(reason)
  );
}

interface SampleEvent {
  message_id: string;
  chat_id?: string;
  thread_id?: string;
  root_id?: string;
  reply_to?: string;
  sender_id?: string;
  mention_ids?: string[];
  has_thread?: boolean;
}

function sampleToInbound(
  sample: SampleEvent,
  mode: "mentioned-other" | "missing" | "bot",
): InboundMessage {
  const chatId = sample.chat_id === "id_005" ? "chat_devtest" : (sample.chat_id ?? "chat_devtest");
  const mentions =
    mode === "missing"
      ? []
      : mode === "bot"
        ? [{ openId: "bot_malou", name: "冯杨的吗喽" }]
        : (sample.mention_ids ?? ["user_u01"]).map((id) => ({ openId: id, name: id }));
  return {
    messageId: sample.message_id,
    chatId,
    ...(sample.has_thread && sample.thread_id ? { threadId: sample.thread_id } : {}),
    ...(sample.root_id ? { rootId: sample.root_id } : {}),
    ...(sample.reply_to ? { parentId: sample.reply_to } : {}),
    messageType: "text",
    rawContent: JSON.stringify({ text: mode === "bot" ? "@冯杨的吗喽 看一下" : "hello" }),
    mentions,
    ...(sample.sender_id ? { senderOpenId: sample.sender_id } : {}),
  };
}

function jobToInbound(job: TopicFixture["jobs"][number]): InboundMessage {
  const event = job.event;
  return inboundFrom(
    job.message_id,
    event.chat_id || "chat_devtest",
    event.thread_id,
    event.content,
    true,
    event.root_id,
    event.reply_to,
    event.sender_id,
  );
}

function inboundFrom(
  messageId: string,
  chatId: string,
  threadId: string | null | undefined,
  text: string,
  mentioned: boolean,
  rootId?: string | null,
  parentId?: string | null,
  senderId?: string | null,
): InboundMessage {
  return {
    messageId,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(rootId ? { rootId } : {}),
    ...(parentId ? { parentId } : {}),
    messageType: "text",
    rawContent: JSON.stringify({ text }),
    mentions: mentioned ? [{ openId: "bot_malou", name: "冯杨的吗喽" }] : [],
    ...(senderId ? { senderOpenId: senderId } : {}),
  };
}

class ReplayFeishu implements FeishuGateway {
  readonly replies: Array<{ messageId: string; text: string; kind: "reply-in-thread" }> = [];
  readonly reactions: string[] = [];
  readonly mainTimelinePosts: string[] = [];
  topicMessages: Array<{ messageId: string; text: string }> = [];
  constructor(private readonly threadId: string) {}
  async replyInThread(
    messageId: string,
    text: string,
  ): Promise<{ messageId: string; threadId?: string }> {
    this.replies.push({ messageId, text, kind: "reply-in-thread" });
    this.topicMessages.push({ messageId: `reply_${this.replies.length}`, text });
    return { messageId: `reply_${this.replies.length}`, threadId: this.threadId };
  }
  async addReaction(messageId: string, emojiType: string): Promise<void> {
    this.reactions.push(`${messageId}:${emojiType}`);
  }
  async listTopicMessages(): Promise<Array<{ messageId: string; text: string }>> {
    return this.topicMessages;
  }
}

function setup(options: {
  threadId: string;
  sessions?: Array<{ id: string; title: string }>;
  binding?: { feishuThreadId: string; codexThreadId: string; title: string };
  lock?: "free" | "other";
  topicMessages?: Array<{ messageId: string; text: string }>;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "replay-"));
  dirs.push(dir);
  const state = new StateStore(dir);
  const feishu = new ReplayFeishu(options.threadId);
  feishu.topicMessages = options.topicMessages ?? [];
  const codex = new FakeCodex();
  codex.sessions = options.sessions ? [...options.sessions] : [];
  const locks = {
    current: options.lock ?? ("free" as "free" | "other"),
    status: async () => locks.current,
  };
  if (options.binding) {
    state.upsertBinding({
      ...options.binding,
      created: false,
      confirmed: true,
      confirmedSessionId: options.binding.codexThreadId,
    });
  }
  let now = new Date("2026-11-16T15:09:08+08:00");
  const orchestrator = new Orchestrator({
    allowedChatId: "chat_devtest",
    botOpenId: "bot_malou",
    botName: "冯杨的吗喽",
    cwd: "/infra-mon",
    githubRepo: "mimironhz/issues",
    timeZone: "Asia/Shanghai",
    idleTimeoutMs: 30 * 60 * 1000,
    hardTimeoutMs: 4 * 60 * 60 * 1000,
    progressIntervalMs: 60_000,
    store: state,
    feishu,
    codex,
    classifier: {
      match: async (input, candidates) => deterministicMatch(input.issueRefs, candidates),
    },
    locks,
    github: { fetchIssueTitle: async (issue) => fixtures.issueTitles.get(issue) ?? null },
    now: () => now,
  });
  return {
    orchestrator,
    feishu,
    codex,
    locks,
    state,
    get now() {
      return now;
    },
    set now(value: Date) {
      now = value;
    },
  };
}

describe("fixture replay webhook payloads", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("posts one exact payload per accepted mention in all 13 topics and never sends Feishu", async () => {
    expect(fixtures.topics).toHaveLength(13);
    const posted: unknown[] = [];
    for (const topic of fixtures.topics) {
      const dir = mkdtempSync(path.join(tmpdir(), "forward-replay-"));
      dirs.push(dir);
      const store = new StateStore(dir);
      let now = new Date(0);
      const forwarder = new MentionForwarder({
        allowedChatId: "chat_devtest",
        botOpenId: "bot_malou",
        botName: "冯杨的吗喽",
        webhookUrl: "https://hooks.example/grok",
        webhookToken: "fixture-token",
        maxAttempts: 4,
        store,
        now: () => now,
        sleep: async () => undefined,
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer fixture-token");
          expect(headers.get("content-type")).toBe("application/json");
          posted.push(JSON.parse(String(init?.body)));
          return new Response("ok", { status: 200 });
        },
      });
      for (const job of topic.jobs) {
        now = new Date(job.received_at.iso);
        forwarder.accept(jobToMention(job));
        await forwarder.drain();
        expect(posted.at(-1)).toEqual(expectedPayload(job));
      }
      expect(store.getForward(topic.jobs[0]?.message_id ?? "")?.status).toBe("sent");
      store.close();
    }

    const root = posted.find(
      (body) => isPayload(body) && body.message_id === "mid_1154_root",
    ) as PayloadBody;
    expect(root).toEqual({
      type: "feishu.message",
      event_type: "feishu.mention",
      chat_id: "chat_devtest",
      thread_id: null,
      root_message_id: "mid_1154_root",
      message_id: "mid_1154_root",
      sender_open_id: "user_owner",
      sender_name: null,
      text: "@冯杨的吗喽 https://github.com/mimironhz/issues/issues/1154 处理一下这个问题",
      topic_title: null,
      issues: [1154],
      github_urls: ["https://github.com/mimironhz/issues/issues/1154"],
      is_new_session_request: false,
      received_at: "2026-11-16T07:09:08.000Z",
    });

    const renamed = posted.find(
      (body) => isPayload(body) && body.message_id === "mid_099",
    ) as PayloadBody;
    expect(renamed.is_new_session_request).toBe(true);
    expect(renamed.issues).toEqual([967]);
    expect(renamed.github_urls).toEqual(["https://github.com/mimironhz/issues/issues/967"]);
    expect(renamed.sender_name).toBe("UserOwner");

    const duplicated = posted.find(
      (body) => isPayload(body) && body.message_id === "mid_1166_groot",
    ) as PayloadBody;
    expect(duplicated.issues).toEqual([1165, 1166, 1167]);
    expect(duplicated.github_urls).toEqual(["https://github.com/mimironhz/issues/issues/1166"]);

    const forwarderSource = readFileSync(path.resolve("src/forward/forwarder.ts"), "utf8");
    expect(forwarderSource).not.toMatch(
      /replyInThread|addReaction|LarkFeishuGateway|createLarkClients/,
    );
    const indexSource = readFileSync(path.resolve("src/index.ts"), "utf8");
    const runForward = indexSource.slice(
      indexSource.indexOf("function runForward"),
      indexSource.indexOf("function thisModulePath"),
    );
    expect(runForward).not.toMatch(/LarkFeishuGateway|replyInThread|addReaction|CodexExecClient/);
    expect(() => globalThis.fetch("https://open.feishu.cn")).toThrow(/fixture replay blocked/);
  });
});

interface PayloadBody {
  type: string;
  event_type: string;
  chat_id: string;
  thread_id: string | null;
  root_message_id: string;
  message_id: string;
  sender_open_id: string | null;
  sender_name: string | null;
  text: string;
  topic_title: string | null;
  issues: number[];
  github_urls: string[];
  is_new_session_request: boolean;
  received_at: string;
}

function isPayload(value: unknown): value is PayloadBody {
  return typeof value === "object" && value !== null && "message_id" in value;
}

function expectedPayload(job: FixtureJob): PayloadBody {
  const text = job.event.content;
  return {
    type: "feishu.message",
    event_type: "feishu.mention",
    chat_id: job.event.chat_id || "chat_devtest",
    thread_id: job.event.thread_id || null,
    root_message_id: job.event.root_id || job.message_id,
    message_id: job.message_id,
    sender_open_id: job.event.sender_id || null,
    sender_name: job.event.sender_name || null,
    text,
    topic_title: null,
    issues: extractIssueRefs(text).map((ref) => ref.number),
    github_urls: extractGithubUrls(text),
    is_new_session_request: requestsNewSession(text),
    received_at: new Date(job.received_at.iso).toISOString(),
  };
}

function jobToMention(job: FixtureJob): InboundMessage {
  const event = job.event;
  return {
    messageId: job.message_id,
    chatId: event.chat_id || "chat_devtest",
    ...(event.thread_id ? { threadId: event.thread_id } : {}),
    ...(event.root_id ? { rootId: event.root_id } : {}),
    ...(event.reply_to ? { parentId: event.reply_to } : {}),
    messageType: "text",
    rawContent: JSON.stringify({ text: event.content }),
    mentions: [{ openId: "bot_malou", name: "冯杨的吗喽" }],
    ...(event.sender_id ? { senderOpenId: event.sender_id } : {}),
    ...(event.sender_name ? { senderName: event.sender_name } : {}),
  };
}
