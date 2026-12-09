import type { InboundMessage } from "../feishu/events.js";
import { extractPlainText } from "../feishu/text.js";
import { requestsNewSession } from "../router/new-session.js";
import { extractGithubUrls, extractIssueRefs } from "../session/issues.js";

export interface FeishuMentionPayload {
  type: "feishu.message";
  event_type: "feishu.mention";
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

export function buildMentionPayload(
  message: InboundMessage,
  receivedAt: Date,
): FeishuMentionPayload {
  const text = extractPlainText(message.messageType, message.rawContent);
  const refs = extractIssueRefs(text);
  return {
    type: "feishu.message",
    event_type: "feishu.mention",
    chat_id: message.chatId,
    thread_id: message.threadId ?? null,
    root_message_id: message.rootId ?? message.messageId,
    message_id: message.messageId,
    sender_open_id: message.senderOpenId ?? null,
    sender_name: message.senderName ?? null,
    text,
    topic_title: null,
    issues: refs.map((ref) => ref.number),
    github_urls: extractGithubUrls(text),
    is_new_session_request: requestsNewSession(text),
    received_at: receivedAt.toISOString(),
  };
}
