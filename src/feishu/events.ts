import { isRecord, asString } from "../json.js";
import type { MentionRef } from "./filter.js";

export interface InboundMessage {
  messageId: string;
  chatId: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  messageType: string;
  rawContent: string;
  mentions: MentionRef[];
  senderOpenId?: string;
  senderName?: string;
}

/** Accept either the SDK event body or a full 2.0 envelope. */
export function normalizeFeishuEvent(data: unknown): InboundMessage | null {
  const root = isRecord(data) ? data : undefined;
  if (!root) return null;
  const event = isRecord(root.event) ? root.event : root;
  const message = isRecord(event.message) ? event.message : undefined;
  if (!message) return null;
  const messageId = asString(message.message_id);
  const chatId = asString(message.chat_id);
  if (!messageId || !chatId) return null;
  const sender = isRecord(event.sender) ? event.sender : undefined;
  const senderId = sender && isRecord(sender.sender_id) ? sender.sender_id : undefined;
  return {
    messageId,
    chatId,
    threadId: emptyToUndefined(asString(message.thread_id)),
    rootId: emptyToUndefined(asString(message.root_id)),
    parentId: emptyToUndefined(asString(message.parent_id)),
    messageType: asString(message.message_type) ?? "text",
    rawContent: asString(message.content) ?? "",
    mentions: parseMentions(message.mentions),
    senderOpenId: senderId ? asString(senderId.open_id) : undefined,
    senderName: sender
      ? emptyToUndefined(asString(sender.sender_name) ?? asString(sender.name))
      : undefined,
  };
}

function parseMentions(value: unknown): MentionRef[] {
  if (!Array.isArray(value)) return [];
  const mentions: MentionRef[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = item.id;
    let openId: string | undefined;
    if (typeof id === "string") openId = id;
    else if (isRecord(id)) openId = asString(id.open_id);
    const name = asString(item.name);
    const mention: MentionRef = {};
    if (openId) mention.openId = openId;
    if (name) mention.name = name;
    mentions.push(mention);
  }
  return mentions;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
