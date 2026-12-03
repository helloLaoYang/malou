import { filterInbound } from "../feishu/filter.js";
import type { InboundMessage } from "../feishu/events.js";
import type { LogFn } from "../logging.js";
import type { StateStore } from "../session/store.js";
import { buildMentionPayload, type FeishuMentionPayload } from "./payload.js";
import { deliverWebhook, redactSecrets } from "./webhook.js";

const TERMINAL = new Set(["sent", "rejected", "sending"]);

export interface ForwarderOptions {
  allowedChatId: string;
  botOpenId: string;
  botName: string;
  webhookUrl: string;
  webhookToken: string;
  maxAttempts: number;
  store: StateStore;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: LogFn;
}

/**
 * Accept a Feishu mention and POST it to the Grok webhook.
 * This type has no Feishu send/reply/reaction dependency.
 */
export class MentionForwarder {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: ForwarderOptions) {}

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
      this.options.log?.("listener.event_filtered", {
        reason: decision.reason,
        message_id: message.messageId,
      });
      if (this.options.store.claim(message) === "new") {
        this.options.store.markDone(message.messageId);
      }
      return;
    }
    if (this.options.store.claim(message) === "duplicate") {
      const existing = this.options.store.getForward(message.messageId);
      if (existing && TERMINAL.has(existing.status)) return;
    }
    const receivedAt = (this.options.now ?? (() => new Date()))();
    this.enqueue(() => this.deliver(message, receivedAt));
  }

  recover(): void {
    for (const row of this.options.store.listRetryableForwards()) {
      const payload = row.payload as FeishuMentionPayload;
      this.enqueue(() => this.sendRecorded(row.messageId, payload));
    }
  }

  drain(): Promise<void> {
    return this.tail;
  }

  private enqueue(task: () => Promise<void>): void {
    this.tail = this.tail.then(task, task);
  }

  private async deliver(message: InboundMessage, receivedAt: Date): Promise<void> {
    const payload = buildMentionPayload(message, receivedAt);
    if (!this.options.store.getForward(message.messageId)) {
      this.options.store.insertForward(message.messageId, payload);
    }
    await this.sendRecorded(message.messageId, payload);
  }

  private async sendRecorded(messageId: string, payload: FeishuMentionPayload): Promise<void> {
    const current = this.options.store.getForward(messageId);
    if (current && TERMINAL.has(current.status)) return;
    this.options.store.markForward(messageId, "sending", current?.attempts ?? 0, null);
    let result;
    try {
      result = await deliverWebhook({
        url: this.options.webhookUrl,
        token: this.options.webhookToken,
        payload,
        maxAttempts: this.options.maxAttempts,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      this.options.log?.("forward.failed", {
        message_id: messageId,
        error: redactSecrets(raw, [this.options.webhookToken]),
      });
      this.options.store.markForward(messageId, "failed", current?.attempts ?? 0, null);
      return;
    }
    this.options.store.markForward(messageId, result.outcome, result.attempts, result.status);
    if (result.outcome === "sent" || result.outcome === "rejected") {
      this.options.store.markDone(messageId);
    }
    this.options.log?.(`forward.${result.outcome}`, {
      message_id: messageId,
      status: result.status,
      attempts: result.attempts,
    });
  }
}
