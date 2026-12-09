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
    expect(personIds(response)).toEqual(["ou_owner"]);
    expect(markdownText(response)).toContain("已由");
    expect(markdownText(response)).toContain(
      "确认发布：PR #1276、#1247，环境 蔚县、乌兰114。备注：SQL 已在蔚县执行",
    );
    expect(markdownText(response)).not.toContain("ou_owner");
    expect(JSON.stringify(response.card)).not.toMatch(/<at[\s>]/);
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

  it("parses the flattened schema 2.0 object the WS EventDispatcher delivers", async () => {
    const flat = flattenLikeSdk177(click);
    expect(flat.schema).toBe("2.0");
    expect(flat.event).toBeUndefined();
    expect(flat.header).toBeUndefined();
    expect(flat.event_type).toBe("card.action.trigger");
    expect(flat.token).toBe("card-update-token");
    expect(flat).not.toHaveProperty("event");
    const { bot, posts } = forwarder();
    const response = bot.handle(flat);
    expect(response.toast.content).toBe("已确认发布");
    expect(personIds(response)).toEqual(["ou_owner"]);
    expect(markdownText(response)).toContain("PR #1276");
    expect(markdownText(response)).toContain("环境 蔚县");
    expect(markdownText(response)).not.toContain("ou_owner");
    await bot.drain();
    expect(posts[0]).toMatchObject({
      type: "feishu.card_action",
      event_id: "evt_release_1",
      token: "card-update-token",
      chat_id: "oc_dev",
      open_message_id: "om_card",
      action: {
        name: "btn_confirm_release",
        value: { action: "server_release_confirm" },
        form_value: { pr_1276: true, env_weixian: true },
      },
    });
    expect(JSON.stringify(posts)).not.toContain("verification-token-must-not-leak");
  });

  it("logs only top-level key names when a payload cannot be parsed", () => {
    const lines: string[] = [];
    const { bot } = forwarder({
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
    });
    const response = bot.handle({
      schema: "2.0",
      header: { token: "verification-token-must-not-leak", event_id: "evt_hidden" },
      secret_value: "do-not-log-this-value",
    });
    expect(response).toEqual({ toast: { type: "error", content: "无法识别的操作" } });
    const logged = lines.join("\n");
    expect(logged).toContain("card_action.ignored");
    expect(logged).toContain("header,schema,secret_value");
    expect(logged).not.toContain("do-not-log-this-value");
    expect(logged).not.toContain("verification-token-must-not-leak");
    expect(logged).not.toContain("evt_hidden");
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
    expect(personIds(response)).toEqual(["ou_owner"]);
    expect(markdownText(response)).toContain("暂缓");
    expect(markdownText(response)).not.toContain("ou_owner");
  });

  it("shows a person chip instead of the raw open_id when the callback has no name", async () => {
    const openId = "ou_bcb9c8262218a7b853702aad4ce15df3";
    const { bot, posts } = forwarder();
    const response = bot.handle({
      schema: "2.0",
      header: {
        event_id: "evt_real",
        token: "verification-token-must-not-leak",
        create_time: "1733702400000",
        event_type: "card.action.trigger",
      },
      event: {
        operator: { open_id: openId },
        token: "card-update-token-real",
        action: {
          value: { action: "server_release_confirm" },
          name: "btn_confirm_release",
          form_value: { pr_1276: true, env_weixian: true, remark: "" },
        },
        context: { open_message_id: "om_real", open_chat_id: "oc_dev" },
      },
    });
    expect(personIds(response)).toEqual([openId]);
    expect(JSON.stringify(response.card)).toContain('"show_name":true');
    expect(markdownText(response)).toBe("已由\n确认发布：PR #1276，环境 蔚县");
    expect(markdownText(response)).not.toContain(openId);
    expect(JSON.stringify(response.card)).not.toMatch(/<at[\s>]/);
    const summary = response.card?.data.config;
    expect(JSON.stringify(summary)).not.toContain(openId);
    await bot.drain();
    expect(posts[0]?.operator).toEqual({ open_id: openId });
    expect(posts[0]?.operator).not.toHaveProperty("name");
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

/**
 * Same merge as @larksuiteoapi/node-sdk 1.77.0 RequestHandle.parse when
 * `schema` is present: rest, then header, then event. Event wins on `token`.
 */
function flattenLikeSdk177(envelope: {
  schema: string;
  header: Record<string, unknown>;
  event: Record<string, unknown>;
}): Record<string, unknown> {
  const { header, event, ...rest } = envelope;
  return Object.assign(
    Object.assign(Object.assign({ event_type: header.event_type }, rest), header),
    event,
  );
}

function markdownText(response: CardCallbackResponse): string {
  return collect(response.card?.data, "markdown", "content").join("\n");
}

function personIds(response: CardCallbackResponse): string[] {
  return collect(response.card?.data, "person", "user_id");
}

function collect(node: unknown, tag: string, field: string): string[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => collect(item, tag, field));
  const record = node as Record<string, unknown>;
  const own =
    record.tag === tag && typeof record[field] === "string" ? [String(record[field])] : [];
  return [...own, ...Object.values(record).flatMap((value) => collect(value, tag, field))];
}
