import { CONFIRMATION_LEAD } from "../copy.js";

export interface ConfirmationMessage {
  text: string;
}

/**
 * Decide whether to post 「已读，已关联 Codex 会话」.
 * A changed binding or a topic read-back that names a different session re-confirms.
 * It never throws: the previous bot crashed when the read-back did not match.
 */
export function planConfirmation(input: {
  confirmed: boolean;
  confirmedSessionId: string | null;
  boundSessionId: string;
  boundTitle: string;
  topicMessages: readonly ConfirmationMessage[];
}): "skip" | "reconfirm" {
  if (!input.confirmed) return "reconfirm";
  if (input.confirmedSessionId !== null && input.confirmedSessionId !== input.boundSessionId) {
    return "reconfirm";
  }
  if (confirmationReadBackMismatch(input.topicMessages, input.boundSessionId)) return "reconfirm";
  return "skip";
}

/**
 * Only a read-back that names a different Codex session id is a mismatch.
 * Older wording in the topic must not make every later message post another 已读.
 */
export function confirmationReadBackMismatch(
  messages: readonly ConfirmationMessage[],
  boundSessionId: string,
): boolean {
  const notes = messages.filter((message) => message.text.includes(CONFIRMATION_LEAD));
  const latest = notes.at(-1);
  if (!latest || !boundSessionId) return false;
  const named = latest.text.match(/Codex session:\s*(\S+)/);
  if (!named?.[1]) return false;
  return named[1] !== boundSessionId;
}
