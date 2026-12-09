import * as Lark from "@larksuiteoapi/node-sdk";

import { log } from "../logging.js";
import { chunkText, extractPlainText, feishuUuid } from "./text.js";
import type { FeishuGateway, TopicMessage } from "../router/orchestrator.js";

type LarkClient = InstanceType<typeof Lark.Client>;

export function createLarkClients(input: { appId: string; appSecret: string; domain: string }): {
  client: LarkClient;
  wsClient: InstanceType<typeof Lark.WSClient>;
} {
  const base = { appId: input.appId, appSecret: input.appSecret, domain: input.domain };
  const client = new Lark.Client(base);
  const wsClient = new Lark.WSClient({
    ...base,
    loggerLevel: Lark.LoggerLevel.info,
    onReady: () => log("listener.connected", {}),
    onError: (error: Error) => log("listener.connection_failed", { error: error.message }),
    onReconnecting: () => log("listener.reconnecting", {}),
  });
  return { client, wsClient };
}

export async function fetchBotIdentity(
  client: LarkClient,
): Promise<{ openId: string; name?: string } | undefined> {
  const response = (await (
    client as LarkClient & {
      request(options: { url: string; method: "GET" }): Promise<{
        bot?: { open_id?: string; app_name?: string };
      }>;
    }
  ).request({
    url: "/open-apis/bot/v3/info",
    method: "GET",
  })) as { bot?: { open_id?: string; app_name?: string } };
  const openId = response.bot?.open_id;
  if (!openId) return undefined;
  const name = response.bot?.app_name;
  return name ? { openId, name } : { openId };
}

/**
 * SDK 1.77.0 delivers long-connection callbacks through EventDispatcher.
 * `WSClient.handleEventData` sends the handler's return value back to Feishu,
 * which is how `card.action.trigger` answers inside the 3-second limit.
 * `CardActionHandler` is the HTTP webhook adapter and is not used here.
 */
export function startFeishuListener(
  wsClient: InstanceType<typeof Lark.WSClient>,
  onEvent: (data: unknown) => void,
  onCardAction?: (data: unknown) => unknown,
): void {
  const handles: Record<string, (data: unknown) => Promise<unknown>> = {
    "im.message.receive_v1": async (data) => {
      try {
        onEvent(data);
      } catch (error) {
        log("listener.handler_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return undefined;
    },
  };
  if (onCardAction) {
    handles["card.action.trigger"] = async (data) => {
      try {
        return await onCardAction(data);
      } catch (error) {
        log("card_action.handler_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { toast: { type: "error", content: "处理失败" } };
      }
    };
  }
  void wsClient.start({
    eventDispatcher: new Lark.EventDispatcher({}).register(handles),
  });
  log("listener.started", {});
}

export class LarkFeishuGateway implements FeishuGateway {
  constructor(private readonly client: LarkClient) {}

  async replyInThread(
    messageId: string,
    text: string,
    dedupeKey: string,
  ): Promise<{ messageId: string; threadId?: string }> {
    const chunks = chunkText(text);
    let last: { messageId: string; threadId?: string } = { messageId };
    for (let index = 0; index < chunks.length; index += 1) {
      const body = chunks[index] ?? "";
      const response = await this.client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          content: JSON.stringify({ text: body }),
          msg_type: "text",
          reply_in_thread: true,
          uuid: feishuUuid(`${dedupeKey}:${index}`),
        },
      });
      assertOk(response, "reply");
      const data = response.data;
      last = {
        messageId: data?.message_id ?? messageId,
        ...(data?.thread_id ? { threadId: data.thread_id } : {}),
      };
    }
    return last;
  }

  async addReaction(messageId: string, emojiType: string): Promise<void> {
    const response = await this.client.im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    assertOk(response, "reaction");
  }

  async listTopicMessages(threadId: string): Promise<TopicMessage[]> {
    const messages: TopicMessage[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const response = await this.client.im.v1.message.list({
        params: {
          container_id_type: "thread",
          container_id: threadId,
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      assertOk(response, "list messages");
      for (const item of response.data?.items ?? []) {
        const messageId = item.message_id;
        const raw = item.body?.content ?? "";
        if (!messageId) continue;
        messages.push({
          messageId,
          text: extractPlainText(item.msg_type ?? "text", raw),
        });
      }
      if (!response.data?.has_more || !response.data.page_token) break;
      pageToken = response.data.page_token;
    }
    return messages;
  }
}

function assertOk(response: { code?: number; msg?: string }, action: string): void {
  if (typeof response.code === "number" && response.code !== 0) {
    throw new Error(`${action} failed: ${response.code} ${response.msg ?? ""}`.trim());
  }
}
