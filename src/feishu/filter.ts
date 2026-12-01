export interface MentionRef {
  openId?: string;
  name?: string;
}

export interface FilterInput {
  chatId: string;
  allowedChatId: string;
  mentions: readonly MentionRef[];
  botOpenId?: string;
  botName: string;
  senderOpenId?: string;
}

export type FilterDecision = { ok: true } | { ok: false; reason: string };

/**
 * React only when this bot is @mentioned in the one configured group.
 * Reason strings are stable log values.
 */
export function filterInbound(input: FilterInput): FilterDecision {
  if (input.chatId !== input.allowedChatId) {
    return { ok: false, reason: "chat not allowed" };
  }
  if (input.botOpenId && input.senderOpenId && input.senderOpenId === input.botOpenId) {
    return { ok: false, reason: "sender is bot" };
  }
  if (input.mentions.length === 0) {
    return { ok: false, reason: "mentions missing" };
  }
  const mentioned = input.mentions.some((mention) =>
    mentionMatchesBot(mention, input.botOpenId, input.botName),
  );
  if (!mentioned) return { ok: false, reason: "bot is not mentioned" };
  return { ok: true };
}

function mentionMatchesBot(
  mention: MentionRef,
  botOpenId: string | undefined,
  botName: string,
): boolean {
  if (botOpenId && mention.openId && mention.openId === botOpenId) return true;
  if (botName && mention.name && mention.name === botName) return true;
  return false;
}
