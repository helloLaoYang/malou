import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { assertNotCodexStateDatabase } from "../src/codex/confine.js";
import type { InboundMessage } from "../src/feishu/events.js";
import { StateStore } from "../src/session/store.js";

const dirs: string[] = [];

function tempStore(): { dir: string; store: StateStore } {
  const dir = mkdtempSync(path.join(tmpdir(), "lark-mention-"));
  dirs.push(dir);
  return { dir, store: new StateStore(dir) };
}

const message: InboundMessage = {
  messageId: "om_1",
  chatId: "oc_dev",
  messageType: "text",
  rawContent: JSON.stringify({ text: "@_user_1 #830" }),
  mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("message dedupe", () => {
  it("claims a message id once and ignores redelivery", () => {
    const { store } = tempStore();
    expect(store.claim(message)).toBe("new");
    expect(store.claim(message)).toBe("duplicate");
    expect(store.getJob("om_1")?.status).toBe("inflight");
  });

  it("survives reopening the same sqlite file", () => {
    const { dir, store } = tempStore();
    store.claim(message);
    store.markDone("om_1");
    store.close();
    const reopened = new StateStore(dir);
    expect(reopened.claim(message)).toBe("duplicate");
    expect(reopened.getJob("om_1")?.status).toBe("done");
    expect(reopened.listRecoverable()).toEqual([]);
    const events = readFileSync(path.join(dir, "events.jsonl"), "utf8");
    expect(events).toContain("message.claimed");
    reopened.close();
  });

  it("keeps an in-flight message recoverable after a restart", () => {
    const { dir, store } = tempStore();
    store.claim(message);
    store.updateJob("om_1", { phase: "submitted", codexThreadId: "thr_1" });
    store.close();
    const reopened = new StateStore(dir);
    expect(reopened.listRecoverable().map((job) => job.phase)).toEqual(["submitted"]);
    reopened.close();
  });

  it("lists previously bound sessions once for matching after a restart", () => {
    const { dir, store } = tempStore();
    for (const feishuThreadId of ["omt_1", "omt_2"]) {
      store.upsertBinding({
        feishuThreadId,
        codexThreadId: "thr_existing",
        title: "[飞书] [#830] 修复构建",
        created: false,
        confirmed: true,
        confirmedSessionId: "thr_existing",
      });
    }
    store.close();
    const reopened = new StateStore(dir);
    expect(reopened.listBoundSessions()).toEqual([
      { id: "thr_existing", title: "[飞书] [#830] 修复构建" },
    ]);
    reopened.close();
  });

  it("refuses to open Codex's own state database", () => {
    expect(() => assertNotCodexStateDatabase("/Users/me/.codex/state_5.sqlite")).toThrow(
      /state database/,
    );
  });
});
