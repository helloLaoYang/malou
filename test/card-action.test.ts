import { describe, expect, it, vi } from "vitest";

import {
  CardActionForwarder,
  type CardCallbackResponse,
  type FeishuCardActionPayload,
} from "../src/forward/card-action.js";
import { startFeishuListener } from "../src/feishu/lark.js";

const { started } = vi.hoisted(() => ({
  started: [] as Array<{
    eventDispatcher: { handles: Map<string, (data: unknown) => Promise<unknown>> };
  }>,
}));

vi.mock("@larksuiteoapi/node-sdk", () => {
  class EventDispatcher {
    handles = new Map<string, (data: unknown) => Promise<unknown>>();
    register(handlers: Record<string, (data: unknown) => Promise<unknown>>) {
      for (const [key, handler] of Object.entries(handlers)) this.handles.set(key, handler);
      return this;
    }
  }
  class WSClient {
    start(options: { eventDispatcher: EventDispatcher }) {
      started.push(options);
    }
  }
  return {
    EventDispatcher,
    WSClient,
    Client: class Client {},
    LoggerLevel: { info: "info" },
  };
});

const click = {
  schema: "2.0",
  header: {
    event_id: "evt_release_1",
    token: "verification-token-must-not-leak",
    create_time: "1733702400000",
    event_type: "card.action.trigger",
    app_id: "cli_0123456789abcdef",
  },
  event: {
    operator: {
      open_id: "ou_owner",
      union_id: "on_owner",
      user_id: "user_owner",
      name: "UserOwner",
    },
    token: "card-update-token",
    action: {
      value: { action: "server_release_confirm" },
      tag: "button",
      name: "btn_confirm_release",
      form_value: {
        pr_1276: true,
        pr_1289: false,
        pr_1247: true,
        env_weixian: true,
        env_malai: false,
        env_wulan114: true,
        remark: "SQL 已在蔚县执行",
      },
    },
    context: {
      open_message_id: "om_card",
      open_chat_id: "oc_dev",
    },
  },
};

function forwarder(options?: {
  allowlist?: string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  ttlMs?: number;
  log?: (
    event: string,
    fields?: Record<string, string | number | boolean | null | undefined>,
  ) => void;
}) {
  const posts: FeishuCardActionPayload[] = [];
  const auths: string[] = [];
  let calls = 0;
  const impl: typeof fetch =
    options?.fetchImpl ??
    (async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      auths.push(headers.get("authorization") ?? "");
      posts.push(JSON.parse(String(init?.body)) as FeishuCardActionPayload);
      return new Response("ok", { status: 200 });
    });
  const bot = new CardActionForwarder({
    webhookUrl: "https://hooks.example/grok",
    webhookToken: "super-secret-token",
    allowlist: options?.allowlist ?? [],
    fetchImpl: impl,
    sleep: async () => undefined,
    now: options?.now ?? (() => new Date("2026-12-09T03:03:00.000Z")),
    ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options?.log ? { log: options.log } : {}),
  });
  return {
    bot,
    posts,
    auths,
    get calls() {
      return calls;
    },
  };
}

describe("card action callbacks", () => {
  it("registers card.action.trigger on the long connection and returns its response", async () => {
    started.length = 0;
    const ws = new (await import("@larksuiteoapi/node-sdk")).WSClient({
      appId: "cli_0123456789abcdef",
      appSecret: "secret",
    });
    startFeishuListener(
      ws,
      () => undefined,
      () => ({ toast: { type: "info", content: "ok" } }),
    );
    const handles = started[0]?.eventDispatcher.handles;
    expect(handles?.has("im.message.receive_v1")).toBe(true);
    expect(handles?.has("card.action.trigger")).toBe(true);
    await expect(handles?.get("card.action.trigger")?.({ event_id: "evt" })).resolves.toEqual({
      toast: { type: "info", content: "ok" },
    });

    started.length = 0;
    startFeishuListener(ws, () => undefined);
    expect(started[0]?.eventDispatcher.handles.has("card.action.trigger")).toBe(false);
  });

  it("forwards the click and replaces the card with a read-only summary", async () => {
    const { bot, posts, auths } = forwarder();
    const response = bot.handle(click);
    expect(response.toast).toEqual({ type: "success", content: "已确认发布" });
    expect(cardText(response)).toBe(
      "已由 UserOwner 确认发布：PR #1276、#1247，环境 蔚县、乌兰114。备注：SQL 已在蔚县执行",
    );
    expect(JSON.stringify(response.card)).not.toMatch(/"tag":"button"|"tag":"form"/);
    expect(response.card?.data.schema).toBe("2.0");
    await bot.drain();
    expect(auths).toEqual(["Bearer super-secret-token"]);
    expect(posts).toEqual([
      {
        type: "feishu.card_action",
        event_id: "evt_release_1",
        token: "card-update-token",
        operator: {
          open_id: "ou_owner",
          union_id: "on_owner",
          user_id: "user_owner",
          name: "UserOwner",
        },
        chat_id: "oc_dev",
        open_message_id: "om_card",
        action: {
          value: { action: "server_release_confirm" },
          form_value: click.event.action.form_value,
          name: "btn_confirm_release",
        },
        timestamp: "2024-12-09T00:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(posts)).not.toContain("verification-token-must-not-leak");
    expect(JSON.stringify(posts)).not.toContain("super-secret-token");
  });

  it("does not wait for the webhook before returning the card", async () => {
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let startedFetch = false;
    const { bot } = forwarder({
      fetchImpl: () => {
        startedFetch = true;
        return gate;
      },
    });
    const response = bot.handle(click);
    expect(startedFetch).toBe(true);
    expect(response.toast.content).toBe("已确认发布");
    release(new Response("ok", { status: 200 }));
    await bot.drain();
  });

  it("uses 已暂缓 for a postpone click", () => {
    const { bot } = forwarder();
    const response = bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_postpone" },
      event: {
        ...click.event,
        token: "postpone-token",
        action: {
          value: { action: "server_release_postpone" },
          name: "btn_postpone",
          form_value: { pr_1276: true },
        },
      },
    });
    expect(response.toast).toEqual({ type: "info", content: "已暂缓" });
    expect(cardText(response)).toBe("已由 UserOwner 暂缓");
  });

  it("rejects operators outside the allowlist and does not forward", async () => {
    const lines: string[] = [];
    const { bot, posts } = forwarder({
      allowlist: ["ou_other"],
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
    });
    const response = bot.handle(click);
    expect(response).toEqual({ toast: { type: "error", content: "无权限操作" } });
    expect(response.card).toBeUndefined();
    await bot.drain();
    expect(posts).toEqual([]);
    expect(lines.join("\n")).not.toContain("super-secret-token");
    expect(lines.join("\n")).not.toContain("verification-token-must-not-leak");
    expect(lines.join("\n")).not.toContain("card-update-token");
  });

  it("drops a repeated event id or token inside the TTL", async () => {
    let now = new Date("2026-12-09T03:03:00.000Z");
    const { bot, posts } = forwarder({ now: () => now, ttlMs: 1_000 });
    bot.handle(click);
    bot.handle(click);
    bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_other" },
      event: { ...click.event, token: "card-update-token" },
    });
    await bot.drain();
    expect(posts).toHaveLength(1);

    now = new Date(now.getTime() + 1_000);
    bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_later" },
      event: { ...click.event, token: "later-token" },
    });
    await bot.drain();
    expect(posts).toHaveLength(2);
  });

  it("retries a failed POST and still returned the card on the first call", async () => {
    let calls = 0;
    const { bot } = forwarder({
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) return new Response("down", { status: 503 });
        return new Response("ok", { status: 200 });
      },
    });
    const response = bot.handle({
      event_type: "card.action.trigger",
      event_id: "evt_flat",
      token: "flat-token",
      operator: { open_id: "ou_owner" },
      action: { value: { action: "server_release_confirm" }, name: "btn_confirm_release" },
      context: { open_chat_id: "oc_dev", open_message_id: "om_flat" },
    });
    expect(response.toast.content).toBe("已确认发布");
    await bot.drain();
    expect(calls).toBe(3);
  });
});

function cardText(response: CardCallbackResponse): string {
  const elements = response.card?.data.body;
  if (!elements || typeof elements !== "object" || !("elements" in elements)) return "";
  const list = elements.elements;
  if (!Array.isArray(list) || !list[0] || typeof list[0] !== "object" || !("content" in list[0])) {
    return "";
  }
  return String(list[0].content);
}
