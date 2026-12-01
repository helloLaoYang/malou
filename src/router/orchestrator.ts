import { asWriterLockError, CodexDisconnectedError } from "../codex/errors.js";
import {
  confirmationMessage,
  CONFIRMATION_LEAD,
  DISCONNECT_NOTICE,
  LOCK_NOTICE,
  RESTART_NOTICE,
} from "../copy.js";
import { filterInbound } from "../feishu/filter.js";
import type { InboundMessage } from "../feishu/events.js";
import { decideRoute, type ThreadRoute } from "../feishu/routing.js";
import { extractPlainText, feishuUuid } from "../feishu/text.js";
import type { WriterLockProbe } from "../lock/probe.js";
import type { LogFn } from "../logging.js";
import type { SessionClassifier } from "../matcher/classifier.js";
import type { IssueTitleClient } from "../session/github.js";
import { extractIssueRefs, primaryIssueNumber } from "../session/issues.js";
import type { StateStore, TopicBinding } from "../session/store.js";
import { formatSessionTitle, sanitizeSummary } from "../session/title.js";
import { timeoutNotice, TurnWatchdog } from "../turn/timeout.js";
import { planConfirmation } from "./confirm.js";
import { requestsNewSession } from "./new-session.js";
import { buildTurnPrompt } from "./prompt.js";

export interface TopicMessage {
  messageId: string;
  text: string;
}

export interface FeishuGateway {
  replyInThread(
    messageId: string,
    text: string,
    dedupeKey: string,
  ): Promise<{ messageId: string; threadId?: string }>;
  addReaction(messageId: string, emojiType: string): Promise<void>;
  listTopicMessages(threadId: string): Promise<TopicMessage[]>;
}

export interface CodexGateway {
  listSessions(): Promise<Array<{ id: string; title: string }>>;
  run(input: {
    threadId?: string;
    cwd: string;
    text: string;
    onActivity?: () => void;
    onSubmitted?: (threadId: string) => void;
    onProgress?: (line: string) => Promise<void> | void;
    shouldStop?: () => "continue" | "idle" | "hard";
  }): Promise<{ status: string; text: string; stopped: "idle" | "hard" | null }>;
}

export interface OrchestratorOptions {
  allowedChatId: string;
  botOpenId: string;
  botName: string;
  cwd: string;
  githubRepo: string;
  timeZone: string;
  idleTimeoutMs: number;
  hardTimeoutMs: number;
  progressIntervalMs: number;
  store: StateStore;
  feishu: FeishuGateway;
  codex: CodexGateway;
  classifier: SessionClassifier;
  locks: WriterLockProbe;
  github: IssueTitleClient;
  now?: () => Date;
  log?: LogFn;
}

interface SessionChoice {
  id?: string;
  title: string;
  created: boolean;
  issueNumber?: number;
  issueTitle: string | null;
}

export class Orchestrator {
  private readonly queues = new Map<string, InboundMessage[]>();
  private readonly pumps = new Map<string, Promise<void>>();
  private readonly blockedKeys = new Set<string>();
  private readonly now: () => Date;
  private readonly log: LogFn;

  constructor(private readonly options: OrchestratorOptions) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
  }

  accept(message: InboundMessage): void {
    const decision = filterInbound({
      chatId: message.chatId,
      allowedChatId: this.options.allowedChatId,
      mentions: message.mentions,
      botOpenId: this.options.botOpenId,
      botName: this.options.botName,
      senderOpenId: message.senderOpenId,
    });
    if (!decision.ok) {
      if (this.options.store.claim(message) === "duplicate") {
        this.log("listener.event_duplicate", { message_id: message.messageId });
        return;
      }
      this.options.store.markDone(message.messageId);
      this.log("listener.event_filtered", {
        reason: decision.reason,
        message_id: message.messageId,
      });
      this.options.store.appendEvent("listener.event_filtered", {
        reason: decision.reason,
        messageId: message.messageId,
      });
      return;
    }
    if (this.options.store.claim(message) === "duplicate") {
      this.log("listener.event_duplicate", { message_id: message.messageId });
      return;
    }
    this.log("listener.event_accepted", {
      message_id: message.messageId,
      chat_id: message.chatId,
    });
    this.ensureQueued(message);
    this.kick(this.queueKey(message));
  }

  async recover(): Promise<void> {
    for (const job of this.options.store.listRecoverable()) {
      if (job.phase === "submitted") {
        let topicKey = job.topicKey ?? job.payload.threadId;
        try {
          const reply = await this.options.feishu.replyInThread(
            job.payload.messageId,
            RESTART_NOTICE,
            feishuUuid(`restart:${job.payload.messageId}`),
          );
          topicKey ??= reply.threadId;
        } catch (error) {
          this.log("router.restart_notice_failed", {
            message_id: job.messageId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (
          topicKey &&
          job.createdSession &&
          job.codexThreadId &&
          job.title &&
          this.options.store.getBinding(topicKey)?.codexThreadId !== job.codexThreadId
        ) {
          this.bindUnconfirmedSession(topicKey, job.codexThreadId, job.title);
        }
        this.options.store.markDone(job.messageId);
        this.log("router.turn_interrupted_by_restart", { message_id: job.messageId });
        continue;
      }
      this.ensureQueued(job.payload);
      this.kick(this.queueKey(job.payload));
    }
  }

  async tickLocks(): Promise<void> {
    const blocked = this.options.store.listRecoverable().filter((job) => job.status === "blocked");
    const threadIds = [
      ...new Set(blocked.map((job) => job.codexThreadId).filter((id): id is string => Boolean(id))),
    ];
    for (const threadId of threadIds) {
      const status = await this.options.locks.status(threadId);
      if (status === "other") continue;
      this.options.store.clearLockNotices(threadId);
      const jobs = blocked.filter((job) => job.codexThreadId === threadId);
      for (const job of jobs) {
        this.options.store.updateJob(job.messageId, { status: "inflight" });
        this.ensureQueued(job.payload);
      }
      this.log("router.writer_lock_resumed", { thread_id: threadId });
      const keys = new Set(jobs.map((job) => this.queueKey(job.payload)));
      for (const key of keys) {
        this.blockedKeys.delete(key);
        this.kick(key);
      }
    }
  }

  async drain(): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const pending = [...this.pumps.values()];
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  private queueKey(message: InboundMessage): string {
    if (message.threadId) return `topic:${message.threadId}`;
    return `new:${message.messageId}`;
  }

  private ensureQueued(message: InboundMessage): void {
    const key = this.queueKey(message);
    const queue = this.queues.get(key) ?? [];
    if (queue.some((item) => item.messageId === message.messageId)) return;
    queue.push(message);
    this.queues.set(key, queue);
  }

  private kick(key: string): void {
    if (this.pumps.has(key)) return;
    const run = (async () => {
      try {
        await this.pump(key);
      } finally {
        this.pumps.delete(key);
        const pending = this.queues.get(key);
        if (pending && pending.length > 0 && !this.blockedKeys.has(key)) this.kick(key);
      }
    })();
    this.pumps.set(key, run);
  }

  private async pump(key: string): Promise<void> {
    for (;;) {
      const next = this.queues.get(key)?.[0];
      if (!next) return;
      const result = await this.safeProcess(next);
      if (result === "blocked") {
        this.blockedKeys.add(key);
        return;
      }
      this.queues.get(key)?.shift();
    }
  }

  private async safeProcess(message: InboundMessage): Promise<"done" | "blocked"> {
    try {
      return await this.process(message);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.log("router.failed", { message_id: message.messageId, error: text });
      try {
        await this.options.feishu.replyInThread(
          message.messageId,
          `处理失败：${text}`,
          feishuUuid(`error:${message.messageId}`),
        );
      } catch {
        // The topic may be unreachable. The message is still finished so a redelivery cannot loop.
      }
      this.options.store.markDone(message.messageId);
      return "done";
    }
  }

  private async process(message: InboundMessage): Promise<"done" | "blocked"> {
    const text = extractPlainText(message.messageType, message.rawContent);
    const route = decideRoute(message);
    const job = this.options.store.getJob(message.messageId);
    const topicHint =
      (route.kind === "existing-topic" ? route.threadId : undefined) ?? job?.topicKey ?? undefined;
    const binding = topicHint ? this.options.store.getBinding(topicHint) : undefined;
    const forceNew = requestsNewSession(text);

    if (binding && !forceNew) {
      const lock = await this.options.locks.status(binding.codexThreadId);
      if (lock === "other") {
        await this.queueForLock(message, binding.codexThreadId, binding.feishuThreadId);
        return "blocked";
      }
      const plan = await this.confirmationPlan(binding, route);
      const continuing = plan === "skip";
      if (plan === "reconfirm") {
        await this.postConfirmation(
          message,
          route,
          {
            id: binding.codexThreadId,
            title: binding.title,
            created: binding.created,
          },
          true,
        );
      }
      await this.react(message);
      try {
        await this.executeTurn(
          message,
          binding.codexThreadId,
          buildTurnPrompt({
            text,
            context: continuing ? undefined : await this.corpusFor(route, text),
            repo: this.options.githubRepo,
          }),
        );
      } catch (error) {
        const locked = asWriterLockError(error, binding.codexThreadId);
        if (!locked || this.options.store.getJob(message.messageId)?.phase === "submitted") {
          throw error;
        }
        await this.queueForLock(message, binding.codexThreadId, binding.feishuThreadId);
        return "blocked";
      }
      this.options.store.markDone(message.messageId);
      this.log("router.session_resumed", {
        thread_id: binding.codexThreadId,
        message_id: message.messageId,
      });
      return "done";
    }

    const corpus = await this.corpusFor(route, text);
    const choice = await this.resolveSession(message, corpus, text, { forceNew });
    const threadId = choice.id;
    if (threadId) {
      const lock = await this.options.locks.status(threadId);
      if (lock === "other") {
        await this.queueForLock(
          message,
          threadId,
          route.kind === "existing-topic" ? route.threadId : undefined,
          choice,
        );
        return "blocked";
      }
      await this.postConfirmation(message, route, { ...choice, id: threadId });
      await this.react(message);
    }
    try {
      await this.executeTurn(
        message,
        threadId,
        buildTurnPrompt({
          text,
          context: corpus,
          issueNumber: choice.issueNumber,
          issueTitle: choice.issueTitle,
          repo: this.options.githubRepo,
        }),
        threadId ? undefined : { route, title: choice.title },
      );
    } catch (error) {
      if (
        !threadId ||
        !asWriterLockError(error, threadId) ||
        this.options.store.getJob(message.messageId)?.phase === "submitted"
      ) {
        throw error;
      }
      const bound = this.topicFor(message, route);
      await this.queueForLock(message, threadId, bound, choice);
      return "blocked";
    }
    this.options.store.markDone(message.messageId);
    return "done";
  }

  private topicFor(message: InboundMessage, route: ThreadRoute): string | undefined {
    if (route.kind === "existing-topic") return route.threadId;
    return this.options.store.getJob(message.messageId)?.topicKey ?? undefined;
  }

  private async corpusFor(route: ThreadRoute, text: string): Promise<string> {
    if (route.kind !== "existing-topic") return text;
    try {
      const messages = await this.options.feishu.listTopicMessages(route.threadId);
      const joined = messages
        .map((item) => item.text.trim())
        .filter((item) => item && !item.startsWith(CONFIRMATION_LEAD) && item !== LOCK_NOTICE)
        .join("\n");
      if (!joined) return text;
      return joined.includes(text) ? joined : `${joined}\n${text}`;
    } catch (error) {
      this.log("feishu.topic_list_failed", {
        thread_id: route.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return text;
    }
  }

  private async resolveSession(
    message: InboundMessage,
    corpus: string,
    text: string,
    options?: { forceNew?: boolean },
  ): Promise<SessionChoice> {
    const job = this.options.store.getJob(message.messageId);
    const refs = extractIssueRefs(corpus);
    const issueNumber =
      primaryIssueNumber(extractIssueRefs(text), this.options.githubRepo) ??
      primaryIssueNumber(refs, this.options.githubRepo);
    if (job?.codexThreadId && job.title) {
      return {
        id: job.codexThreadId,
        title: job.title,
        created: job.createdSession,
        issueNumber,
        issueTitle: null,
      };
    }
    let issueTitle: string | null = null;
    if (issueNumber !== undefined) {
      try {
        issueTitle = await this.options.github.fetchIssueTitle(issueNumber);
      } catch (error) {
        this.log("github.issue_title_failed", {
          issue: issueNumber,
          error: error instanceof Error ? error.message : String(error),
        });
        issueTitle = null;
      }
    }
    const sessions = options?.forceNew ? [] : await this.options.codex.listSessions();
    let matched: string | null = null;
    try {
      matched = options?.forceNew
        ? null
        : await this.options.classifier.match(
            {
              topicText: corpus,
              issueRefs: refs.map((ref) => ref.number),
              ...(issueTitle ? { issueTitle } : {}),
            },
            sessions.map((session) => ({ threadId: session.id, title: session.title })),
          );
    } catch (error) {
      this.log("matcher.classifier_failed", {
        message_id: message.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      matched = null;
    }
    if (matched && sessions.some((session) => session.id === matched)) {
      const title = sessions.find((session) => session.id === matched)?.title ?? "已有会话";
      this.options.store.updateJob(message.messageId, {
        codexThreadId: matched,
        title,
        createdSession: false,
      });
      return { id: matched, title, created: false, issueNumber, issueTitle };
    }
    const title = formatSessionTitle({
      at: this.now(),
      timeZone: this.options.timeZone,
      issueNumber,
      summary: sanitizeSummary(issueTitle ?? text),
    });
    return { title, created: true, issueNumber, issueTitle };
  }

  private async confirmationPlan(
    binding: TopicBinding,
    route: ThreadRoute,
  ): Promise<"skip" | "reconfirm"> {
    let topicMessages: Array<{ text: string }> = [];
    if (route.kind === "existing-topic") {
      try {
        topicMessages = await this.options.feishu.listTopicMessages(route.threadId);
      } catch (error) {
        this.log("feishu.topic_list_failed", {
          thread_id: route.threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return planConfirmation({
      confirmed: binding.confirmed,
      confirmedSessionId: binding.confirmedSessionId,
      boundSessionId: binding.codexThreadId,
      boundTitle: binding.title,
      topicMessages,
    });
  }

  private async postConfirmation(
    message: InboundMessage,
    route: ThreadRoute,
    choice: Required<Pick<SessionChoice, "id" | "title" | "created">>,
    force = false,
  ): Promise<void> {
    const known =
      (route.kind === "existing-topic" ? route.threadId : undefined) ??
      this.options.store.getJob(message.messageId)?.topicKey ??
      undefined;
    const existing = known ? this.options.store.getBinding(known) : undefined;
    if (
      !force &&
      existing?.confirmed &&
      (existing.confirmedSessionId ?? existing.codexThreadId) === choice.id
    ) {
      return;
    }
    const anchor = message.rootId || message.messageId;
    const reply = await this.options.feishu.replyInThread(
      anchor,
      confirmationMessage(choice.title, choice.created),
      feishuUuid(`confirm:${message.messageId}`),
    );
    const topicKey = known ?? reply.threadId;
    if (!topicKey) throw new Error("飞书没有返回 thread_id，无法把回复留在话题内");
    const binding: TopicBinding = {
      feishuThreadId: topicKey,
      codexThreadId: choice.id,
      title: choice.title,
      created: choice.created,
      confirmed: true,
      confirmedSessionId: choice.id,
    };
    this.options.store.upsertBinding(binding);
    this.options.store.updateJob(message.messageId, { topicKey, codexThreadId: choice.id });
    this.log("router.session_bound", {
      thread_id: choice.id,
      topic_id: topicKey,
      message_id: message.messageId,
    });
  }

  private async queueForLock(
    message: InboundMessage,
    codexThreadId: string,
    topicKey: string | undefined,
    choice?: Pick<SessionChoice, "title" | "created">,
  ): Promise<void> {
    const anchor = message.rootId || message.messageId;
    const noticeKey = topicKey ?? `msg:${message.messageId}`;
    let resolvedTopic = topicKey;
    if (!this.options.store.hasLockNotice(codexThreadId, noticeKey)) {
      const reply = await this.options.feishu.replyInThread(
        anchor,
        LOCK_NOTICE,
        feishuUuid(`lock:${codexThreadId}:${message.messageId}`),
      );
      resolvedTopic = topicKey ?? reply.threadId;
      this.options.store.recordLockNotice(codexThreadId, noticeKey);
      if (resolvedTopic) this.options.store.recordLockNotice(codexThreadId, resolvedTopic);
      this.log("router.writer_lock_queued", {
        thread_id: codexThreadId,
        message_id: message.messageId,
      });
    }
    if (resolvedTopic && choice && !this.options.store.getBinding(resolvedTopic)) {
      this.options.store.upsertBinding({
        feishuThreadId: resolvedTopic,
        codexThreadId,
        title: choice.title,
        created: choice.created,
        confirmed: false,
        confirmedSessionId: null,
      });
    }
    this.options.store.updateJob(message.messageId, {
      status: "blocked",
      codexThreadId,
      ...(resolvedTopic ? { topicKey: resolvedTopic } : {}),
    });
  }

  private async react(message: InboundMessage): Promise<void> {
    try {
      await this.options.feishu.addReaction(message.messageId, "Get");
    } catch (error) {
      this.log("feishu.reaction_failed", {
        message_id: message.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private bindUnconfirmedSession(topicKey: string, id: string, title: string): void {
    this.options.store.upsertBinding({
      feishuThreadId: topicKey,
      codexThreadId: id,
      title,
      created: true,
      confirmed: false,
      confirmedSessionId: null,
    });
  }

  private async executeTurn(
    message: InboundMessage,
    threadId: string | undefined,
    prompt: string,
    newSession?: { route: ThreadRoute; title: string },
  ): Promise<void> {
    const watchdog = new TurnWatchdog({
      idleTimeoutMs: this.options.idleTimeoutMs,
      hardTimeoutMs: this.options.hardTimeoutMs,
      now: () => this.now().getTime(),
    });
    watchdog.start();
    let lastProgress = 0;
    let submittedThreadId = threadId;
    let confirmation: Promise<void> | undefined;
    let result: { status: string; text: string; stopped: "idle" | "hard" | null };
    try {
      result = await this.options.codex.run({
        ...(threadId ? { threadId } : {}),
        cwd: this.options.cwd,
        text: prompt,
        onActivity: () => watchdog.markActivity(),
        onSubmitted: (id) => {
          submittedThreadId = id;
          const topicKey = newSession ? this.topicFor(message, newSession.route) : undefined;
          this.options.store.updateJob(message.messageId, {
            phase: "submitted",
            codexThreadId: id,
            ...(newSession ? { title: newSession.title, createdSession: true } : {}),
            ...(topicKey ? { topicKey } : {}),
          });
          if (newSession) {
            const choice = { id, title: newSession.title, created: true };
            if (topicKey) {
              this.bindUnconfirmedSession(topicKey, id, newSession.title);
            }
            this.log("router.session_created", { thread_id: id, message_id: message.messageId });
            confirmation = this.postConfirmation(message, newSession.route, choice)
              .catch((error: unknown) => {
                this.log("router.confirmation_failed", {
                  message_id: message.messageId,
                  error: error instanceof Error ? error.message : String(error),
                });
              })
              .then(() => this.react(message));
          }
        },
        onProgress: async (line) => {
          const now = this.now().getTime();
          if (now - lastProgress < this.options.progressIntervalMs) return;
          lastProgress = now;
          await confirmation;
          await this.options.feishu.replyInThread(
            message.messageId,
            `进度：${line}`,
            feishuUuid(`progress:${message.messageId}:${now}`),
          );
        },
        shouldStop: () => watchdog.poll(),
      });
    } catch (error) {
      await confirmation;
      if (error instanceof CodexDisconnectedError) {
        await this.options.feishu.replyInThread(
          message.messageId,
          DISCONNECT_NOTICE,
          feishuUuid(`disconnect:${message.messageId}`),
        );
        this.log("router.codex_exec_disconnected", {
          message_id: message.messageId,
          thread_id: submittedThreadId,
        });
        return;
      }
      throw error;
    }
    await confirmation;
    if (result.stopped) {
      this.log("router.turn_timeout", {
        reason: result.stopped,
        message_id: message.messageId,
        thread_id: submittedThreadId,
      });
      if (result.text.trim()) {
        await this.options.feishu.replyInThread(
          message.messageId,
          result.text,
          feishuUuid(`result:${message.messageId}`),
        );
      }
      await this.options.feishu.replyInThread(
        message.messageId,
        timeoutNotice(result.stopped, this.options.idleTimeoutMs, this.options.hardTimeoutMs),
        feishuUuid(`timeout:${message.messageId}`),
      );
      return;
    }
    const body = result.text.trim() || `Codex 回合已结束（状态：${result.status}）。`;
    await this.options.feishu.replyInThread(
      message.messageId,
      body,
      feishuUuid(`result:${message.messageId}`),
    );
    this.log("router.turn_completed", {
      status: result.status,
      message_id: message.messageId,
      thread_id: submittedThreadId,
    });
  }
}
