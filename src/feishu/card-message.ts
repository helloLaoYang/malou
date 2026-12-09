import { isRecord } from "../json.js";

const CARD_LOAD_TIMEOUT_MS = 1800;

interface MessageGetClient {
  im: {
    v1: {
      message: {
        get: (payload: {
          path: { message_id: string };
          params?: { card_msg_content_type?: string };
        }) => Promise<{
          code?: number;
          data?: { items?: Array<{ body?: { content?: string } }> };
        }>;
      };
    };
  };
}

/**
 * Read the interactive card JSON that was sent as this message.
 * `raw_card_content` is the original card, including optional sections
 * outside the form. The call is bounded so the callback can still return
 * inside Feishu's 3 second limit.
 */
export async function loadInteractiveCard(
  client: MessageGetClient,
  messageId: string,
): Promise<Record<string, unknown> | null> {
  const response = await withTimeout(
    client.im.v1.message.get({
      path: { message_id: messageId },
      params: { card_msg_content_type: "raw_card_content" },
    }),
    CARD_LOAD_TIMEOUT_MS,
  );
  if (typeof response.code === "number" && response.code !== 0) return null;
  const content = response.data?.items?.[0]?.body?.content;
  if (!content) return null;
  return cardFromMessageContent(content);
}

export function cardFromMessageContent(content: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  if (isRecord(parsed.card)) return parsed.card;
  if (parsed.schema === "2.0" || isRecord(parsed.body) || Array.isArray(parsed.elements)) {
    return parsed;
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("card load timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
