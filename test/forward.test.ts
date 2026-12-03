import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { InboundMessage } from "../src/feishu/events.js";
import { MentionForwarder } from "../src/forward/forwarder.js";
import { redactSecrets } from "../src/forward/webhook.js";
import type { LogFn } from "../src/logging.js";
import { applySecretSources } from "../src/secrets.js";
import { StateStore } from "../src/session/store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mention(messageId = "om_1"): InboundMessage {
  return {
    messageId,
    chatId: "oc_dev",
    threadId: "omt_1",
    rootId: "om_root",
    messageType: "text",
    rawContent: JSON.stringify({
      text: "@冯杨的吗喽 看一下 https://github.com/mimironhz/issues/issues/1154",
    }),
    mentions: [{ openId: "bot", name: "冯杨的吗喽" }],
    senderOpenId: "ou_user",
    senderName: "UserOwner",
  };
}

function forwarder(options: {
  dir: string;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  log?: LogFn;
}): MentionForwarder {
  return new MentionForwarder({
    allowedChatId: "oc_dev",
    botOpenId: "bot",
    botName: "冯杨的吗喽",
    webhookUrl: "https://hooks.example/grok",
    webhookToken: "super-secret-token",
    maxAttempts: options.maxAttempts ?? 4,
    store: new StateStore(options.dir),
    fetchImpl: options.fetchImpl,
    sleep: options.sleep ?? (async () => undefined),
    now: () => new Date("2026-12-03T00:00:00.000Z"),
    ...(options.log ? { log: options.log } : {}),
  });
}

describe("webhook delivery", () => {
  it("retries 5xx and network errors with backoff, and does not retry 4xx", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forward-retry-"));
    dirs.push(dir);
    const sleeps: number[] = [];
    let calls = 0;
    const bot = forwarder({
      dir,
      maxAttempts: 4,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) return new Response("busy", { status: 503 });
        return new Response("ok", { status: 200 });
      },
    });
    bot.accept(mention());
    await bot.drain();
    expect(calls).toBe(3);
    expect(sleeps).toEqual([250, 1000]);

    const dir4 = mkdtempSync(path.join(tmpdir(), "forward-4xx-"));
    dirs.push(dir4);
    let rejected = 0;
    const four = forwarder({
      dir: dir4,
      sleep: async () => {
        throw new Error("4xx must not wait");
      },
      fetchImpl: async () => {
        rejected += 1;
        return new Response("no", { status: 401 });
      },
    });
    four.accept(mention("om_rejected"));
    await four.drain();
    expect(rejected).toBe(1);
    const store = new StateStore(dir4);
    expect(store.getForward("om_rejected")?.status).toBe("rejected");
    store.close();
    const again = forwarder({
      dir: dir4,
      fetchImpl: async () => {
        rejected += 1;
        return new Response("ok", { status: 200 });
      },
    });
    again.recover();
    again.accept(mention("om_rejected"));
    await again.drain();
    expect(rejected).toBe(1);

    const dirNet = mkdtempSync(path.join(tmpdir(), "forward-net-"));
    dirs.push(dirNet);
    let network = 0;
    const lines: string[] = [];
    const logged = forwarder({
      dir: dirNet,
      maxAttempts: 3,
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
      fetchImpl: async () => {
        network += 1;
        if (network === 1) throw new TypeError("network down super-secret-token");
        return new Response("ok", { status: 200 });
      },
    });
    logged.accept(mention("om_net"));
    await logged.drain();
    expect(network).toBe(2);
    expect(lines.join("\n")).not.toContain("super-secret-token");
    expect(redactSecrets("bearer super-secret-token", ["super-secret-token"])).toBe(
      "bearer [redacted]",
    );
  });

  it("does not post a sent mention again after a restart, and retries a failed one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forward-dedupe-"));
    dirs.push(dir);
    let calls = 0;
    const ok: typeof fetch = async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    };
    const first = forwarder({ dir, fetchImpl: ok });
    first.accept(mention("om_once"));
    first.accept(mention("om_once"));
    await first.drain();
    expect(calls).toBe(1);

    const restarted = forwarder({ dir, fetchImpl: ok });
    restarted.recover();
    restarted.accept(mention("om_once"));
    await restarted.drain();
    expect(calls).toBe(1);

    const failedDir = mkdtempSync(path.join(tmpdir(), "forward-failed-"));
    dirs.push(failedDir);
    let failures = 0;
    const failing = forwarder({
      dir: failedDir,
      maxAttempts: 2,
      fetchImpl: async () => {
        failures += 1;
        return new Response("down", { status: 502 });
      },
    });
    failing.accept(mention("om_later"));
    await failing.drain();
    expect(failures).toBe(2);
    const closed = new StateStore(failedDir);
    expect(closed.getForward("om_later")?.status).toBe("failed");
    closed.close();

    const recovered = forwarder({
      dir: failedDir,
      fetchImpl: async () => {
        failures += 1;
        return new Response("ok", { status: 200 });
      },
    });
    recovered.recover();
    await recovered.drain();
    expect(failures).toBe(3);
    const done = new StateStore(failedDir);
    expect(done.getForward("om_later")?.status).toBe("sent");
    done.close();
  });

  it("reads the webhook token from the env file and does not print it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forward-env-"));
    dirs.push(dir);
    const file = path.join(dir, "env");
    writeFileSync(file, "GROK_WEBHOOK_TOKEN=from-env-file\n", { mode: 0o600 });
    const previous = process.env.GROK_WEBHOOK_TOKEN;
    delete process.env.GROK_WEBHOOK_TOKEN;
    const env: NodeJS.ProcessEnv = { LARK_MENTION_ENV_FILE: file };
    try {
      applySecretSources(env);
      expect(env.GROK_WEBHOOK_TOKEN).toBe("from-env-file");
    } finally {
      if (previous === undefined) delete process.env.GROK_WEBHOOK_TOKEN;
      else process.env.GROK_WEBHOOK_TOKEN = previous;
    }
  });
});
