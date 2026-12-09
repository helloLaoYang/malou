import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CardActionForwarder,
  type CardCallbackResponse,
  type FeishuCardActionPayload,
} from "../src/forward/card-action.js";
import { readStoredCard } from "../src/forward/card-file.js";
import { cardFromMessageContent } from "../src/feishu/card-message.js";
import { startFeishuListener } from "../src/feishu/lark.js";
import { StateStore } from "../src/session/store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function releaseCard(): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { summary: { content: "前端 PR 服务端发布确认" } },
    header: {
      title: { tag: "plain_text", content: "前端 PR 服务端发布确认" },
      template: "orange",
    },
    body: {
      elements: [
        {
          tag: "form",
          name: "release_form",
          elements: [
            {
              tag: "checker",
              name: "pr_1276",
              checked: false,
              text: {
                tag: "lark_md",
                content: "[#1276](https://example.test/1276) 工单",
              },
            },
            {
              tag: "checker",
              name: "pr_1289",
              checked: true,
              text: { tag: "lark_md", content: "这条保持测试里另行覆盖" },
            },
            { tag: "input", name: "remark", required: false },
            {
              tag: "button",
              name: "btn_confirm_release",
              text: { tag: "plain_text", content: "确认发布" },
            },
            {
              tag: "button",
              name: "btn_postpone",
              text: { tag: "plain_text", content: "暂不发布" },
            },
          ],
        },
      ],
    },
  };
}

function forwarder(options?: {
  allowlist?: string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  dir?: string;
  loadCard?: (openMessageId: string) => Promise<Record<string, unknown> | null>;
  readCardFile?: (name: string) => Record<string, unknown> | null;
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
  const dir = options?.dir ?? mkdtempSync(path.join(tmpdir(), "card-action-"));
  if (!options?.dir) dirs.push(dir);
  const store = new StateStore(dir);
  const bot = new CardActionForwarder({
    webhookUrl: "https://hooks.example/grok",
    webhookToken: "super-secret-token",
    allowlist: options?.allowlist ?? [],
    store,
    loadCard: options?.loadCard ?? (async () => releaseCard()),
    ...(options?.readCardFile ? { readCardFile: options.readCardFile } : {}),
    fetchImpl: impl,
    sleep: async () => undefined,
    now: options?.now ?? (() => new Date("2026-12-09T03:03:00.000Z")),
    ...(options?.log ? { log: options.log } : {}),
  });
  return {
    bot,
    posts,
    auths,
    store,
    dir,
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
    const response = await bot.handle(click);
    expect(response.toast).toEqual({ type: "success", content: "已确认发布" });
    expect(personIds(response)).toEqual(["ou_owner"]);
    expect(markdownText(response)).toContain("已由");
    expect(markdownText(response)).toContain(
      "确认发布：PR #1276、#1247，环境 蔚县、乌兰114。备注：SQL 已在蔚县执行",
    );
    expect(markdownText(response)).not.toContain("ou_owner");
    expect(JSON.stringify(response.card)).not.toMatch(/<at[\s>]/);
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
    const response = await bot.handle(flat);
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

  it("logs only top-level key names when a payload cannot be parsed", async () => {
    const lines: string[] = [];
    const { bot } = forwarder({
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
    });
    const response = await bot.handle({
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
    const response = await bot.handle(click);
    expect(startedFetch).toBe(true);
    expect(response.toast.content).toBe("已确认发布");
    release(new Response("ok", { status: 200 }));
    await bot.drain();
  });

  it("uses 已暂缓 for a postpone click", async () => {
    const { bot } = forwarder();
    const response = await bot.handle({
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
    const response = await bot.handle({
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
    expect(markdownText(response)).toContain("已由");
    expect(markdownText(response)).toContain("确认发布：PR #1276，环境 蔚县");
    expect(markdownText(response)).toContain("2024-12-09 08:00");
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
    const response = await bot.handle(click);
    expect(response).toEqual({ toast: { type: "error", content: "无权限操作" } });
    expect(response.card).toBeUndefined();
    await bot.drain();
    expect(posts).toEqual([]);
    expect(lines.join("\n")).not.toContain("super-secret-token");
    expect(lines.join("\n")).not.toContain("verification-token-must-not-leak");
    expect(lines.join("\n")).not.toContain("card-update-token");
  });

  it("rejects a second click on the same card, including after a restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "card-lock-"));
    dirs.push(dir);
    let loads = 0;
    const first = forwarder({
      dir,
      loadCard: async () => {
        loads += 1;
        return releaseCard();
      },
    });
    await first.bot.handle(click);
    const again = await first.bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_again" },
      event: { ...click.event, token: "another-token" },
    });
    await first.bot.drain();
    expect(again.toast).toEqual({ type: "info", content: "已处理，请勿重复提交" });
    expect(first.posts).toHaveLength(1);
    expect(loads).toBe(1);
    first.store.close();

    const restarted = forwarder({
      dir,
      loadCard: async () => {
        loads += 1;
        return releaseCard();
      },
    });
    const afterRestart = await restarted.bot.handle(click);
    await restarted.bot.drain();
    expect(afterRestart.toast.content).toBe("已处理，请勿重复提交");
    expect(restarted.posts).toHaveLength(0);
    expect(loads).toBe(1);
    restarted.store.close();
  });

  it("keeps an optional frontend-only section and disables the submitted form", async () => {
    const frontend = {
      tag: "markdown",
      content: "**④ 纯前端 PR（无需服务端确认）**\n[#1241](https://example.test/1241) 只改页面",
    };
    const original = releaseCard();
    const elements = (original.body as { elements: unknown[] }).elements;
    elements.push(frontend);
    const checker = (elements[0] as { elements: Array<Record<string, unknown>> }).elements[0] as {
      text: { content: string };
    };
    checker.text.content = "[#1276](https://example.test/1276) 工单 <at id=ou_dev></at>";
    const { bot } = forwarder({ loadCard: async () => original });
    const response = await bot.handle(click);
    const card = response.card?.data;
    expect(card?.config).toMatchObject({ update_multi: true });
    expect(card?.header).toMatchObject({ template: "green" });
    const body = card?.body as { elements: Array<{ content?: string }> };
    expect(body.elements.find((element) => element.content?.includes("纯前端"))?.content).toBe(
      frontend.content,
    );
    const locked = JSON.stringify(card);
    expect(locked).toContain("[#1276](https://example.test/1276) 工单 <at id=ou_dev></at>");
    expect(locked).toContain('"name":"pr_1276"');
    expect(locked).toMatch(/"name":"pr_1276"[\s\S]*"checked":true[\s\S]*"disabled":true/);
    expect(locked).toMatch(/"name":"pr_1289"[\s\S]*"checked":false[\s\S]*"disabled":true/);
    expect(locked).toContain('"default_value":"SQL 已在蔚县执行"');
    expect(locked).toContain('"name":"btn_confirm_release"');
    expect(locked).toContain('"name":"btn_postpone"');
    const buttons = [...locked.matchAll(/"tag":"button"[\s\S]*?"disabled":true/g)];
    expect(buttons.length).toBeGreaterThanOrEqual(2);

    const without = releaseCard();
    const plain = forwarder({ loadCard: async () => without });
    const other = await plain.bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_plain" },
      event: {
        ...click.event,
        token: "plain-token",
        context: { ...click.event.context, open_message_id: "om_plain" },
      },
    });
    expect(JSON.stringify(other.card)).not.toContain("纯前端 PR");
  });

  it("forwards the click and returns a summary card when the message API has no card", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "card-retry-"));
    dirs.push(dir);
    const failed = forwarder({ dir, loadCard: async () => null });
    const response = await failed.bot.handle(click);
    await failed.bot.drain();
    expect(response.toast.content).toBe("已确认发布");
    expect(JSON.stringify(response.card)).not.toContain('"tag":"button"');
    expect(JSON.stringify(response.card)).toContain("PR #1276");
    expect(JSON.stringify(response.card)).toContain('"show_name":true');
    expect(failed.posts).toHaveLength(1);
    const again = await failed.bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_second" },
      event: { ...click.event, token: "second-token" },
    });
    await failed.bot.drain();
    expect(again.toast.content).toBe("已处理，请勿重复提交");
    expect(failed.posts).toHaveLength(1);
    failed.store.close();
  });

  it("rejects Feishu json_card render trees and still forwards the click", async () => {
    const render = JSON.stringify({
      body: {
        id: "_1",
        property: {
          direction: "vertical",
          elements: [
            {
              id: "_2",
              property: {
                elements: [
                  {
                    id: "_2_0",
                    property: { content: "以下前端 PR ...", textAlign: "left" },
                    tag: "plain_text",
                  },
                ],
              },
              tag: "column",
            },
          ],
        },
      },
    });
    const content = JSON.stringify({ json_card: render });
    expect(cardFromMessageContent(content)).toBeNull();
    const { bot, posts } = forwarder({
      loadCard: async () => cardFromMessageContent(content),
    });
    const response = await bot.handle(click);
    await bot.drain();
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(response.card)).not.toContain("以下前端 PR");
    expect(JSON.stringify(response.card)).not.toContain('"_1"');
    expect(JSON.stringify(response.card)).not.toContain('"tag":"button"');
    expect(JSON.stringify(response.card)).toContain("PR #1276");
  });

  it("locks the card named by card_file and rejects path traversal", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "card-files-"));
    dirs.push(root);
    const cardDir = path.join(root, "card-test");
    mkdirSync(cardDir);
    const frontend =
      "**④ 纯前端 PR（无需服务端确认）**\n[#1241](https://example.test/1241) 只改页面";
    const stored = releaseCard();
    (stored.body as { elements: unknown[] }).elements.push({
      tag: "markdown",
      content: frontend,
    });
    writeFileSync(path.join(cardDir, "release-20261209.json"), JSON.stringify(stored));
    writeFileSync(path.join(root, "secret.json"), JSON.stringify({ schema: "2.0", secret: true }));
    symlinkSync(path.join(root, "secret.json"), path.join(cardDir, "linked.json"));

    let apiLoads = 0;
    const { bot, posts } = forwarder({
      loadCard: async () => {
        apiLoads += 1;
        return null;
      },
      readCardFile: (name) => readStoredCard(cardDir, name),
    });
    const response = await bot.handle({
      ...click,
      event: {
        ...click.event,
        action: {
          ...click.event.action,
          value: { action: "server_release_confirm", card_file: "release-20261209.json" },
        },
      },
    });
    await bot.drain();
    expect(apiLoads).toBe(0);
    expect(posts).toHaveLength(1);
    const body = response.card?.data.body as { elements: Array<{ content?: string }> };
    expect(body.elements.find((element) => element.content === frontend)?.content).toBe(frontend);
    expect(JSON.stringify(response.card)).toContain('"disabled":true');

    const escaped = await bot.handle({
      ...click,
      header: { ...click.header, event_id: "evt_escape" },
      event: {
        ...click.event,
        token: "escape-token",
        context: { ...click.event.context, open_message_id: "om_escape" },
        action: {
          ...click.event.action,
          value: { action: "server_release_confirm", card_file: "../secret.json" },
        },
      },
    });
    expect(readStoredCard(cardDir, "../secret.json")).toBeNull();
    expect(readStoredCard(cardDir, "linked.json")).toBeNull();
    expect(JSON.stringify(escaped.card)).not.toContain('"secret":true');
    expect(JSON.stringify(escaped.card)).not.toContain('"tag":"button"');
  });

  it("reads a raw card body, including a frontend-only section outside the form", () => {
    const section = {
      tag: "markdown",
      content: "**④ 纯前端 PR（无需服务端确认）**\n[#1241](https://example.test/1241) 只改页面",
    };
    const card = {
      schema: "2.0",
      body: { elements: [{ tag: "form", elements: [] }, section] },
    };
    expect(cardFromMessageContent(JSON.stringify(card))?.body).toEqual(card.body);
    expect(cardFromMessageContent(JSON.stringify(JSON.stringify({ card })))?.body).toEqual(
      card.body,
    );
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
    const response = await bot.handle({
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
