import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { ConfigError } from "../src/exit.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseEnv(root: string): NodeJS.ProcessEnv {
  return {
    FEISHU_APP_ID: "cli_0123456789abcdef",
    FEISHU_APP_SECRET: "secret",
    FEISHU_CHAT_ID: "oc_dev",
    MALOU_MODE: "codex",
    INFRA_MON_ROOT: root,
    CODEX_ALLOWED_ROOT: root,
    HOME: root,
    PATH: "/usr/bin",
  };
}

describe("loadConfig", () => {
  it("accepts a checkout that is the allowed root", () => {
    const root = mkdtempSync(path.join(tmpdir(), "infra-"));
    dirs.push(root);
    const config = loadConfig(baseEnv(root), { binExists: () => true });
    expect(config.codex.cwd).toBe(realpathSync(root));
    expect(config.codex.allowedRoot).toBe(realpathSync(root));
    expect(config.codex.idleTimeoutMs).toBe(1_800_000);
    expect(config.codex.hardTimeoutMs).toBe(14_400_000);
    expect(config.classifier.model).toBe("gpt-6-luna");
    expect(config.github.repo).toBe("mimironhz/issues");
    expect(config.mode).toBe("codex");
  });

  it("forwards mentions by default and does not require a Codex checkout", () => {
    const root = mkdtempSync(path.join(tmpdir(), "forward-"));
    dirs.push(root);
    const config = loadConfig({
      FEISHU_APP_ID: "cli_0123456789abcdef",
      FEISHU_APP_SECRET: "secret",
      FEISHU_CHAT_ID: "oc_dev",
      GROK_WEBHOOK_URL: "https://hooks.example/grok",
      GROK_WEBHOOK_TOKEN: "webhook-token",
      HOME: root,
      PATH: "/usr/bin",
    });
    expect(config.mode).toBe("forward");
    expect(config.forward.url).toBe("https://hooks.example/grok");
    expect(config.forward.token).toBe("webhook-token");
    expect(config.forward.maxAttempts).toBe(4);
    expect(config.codex.cwd).toBe("");
    expect(config.cardOperatorAllowlist).toEqual([]);
  });

  it("parses the card operator allowlist and treats an empty value as allow all", () => {
    const root = mkdtempSync(path.join(tmpdir(), "forward-"));
    dirs.push(root);
    const env = {
      FEISHU_APP_ID: "cli_0123456789abcdef",
      FEISHU_APP_SECRET: "secret",
      FEISHU_CHAT_ID: "oc_dev",
      GROK_WEBHOOK_URL: "https://hooks.example/grok",
      GROK_WEBHOOK_TOKEN: "webhook-token",
      HOME: root,
    };
    expect(
      loadConfig({ ...env, MALOU_CARD_OPERATOR_ALLOWLIST: " ou_a, ou_b ," }).cardOperatorAllowlist,
    ).toEqual(["ou_a", "ou_b"]);
    expect(loadConfig({ ...env, MALOU_CARD_OPERATOR_ALLOWLIST: "" }).cardOperatorAllowlist).toEqual(
      [],
    );
  });

  it("exits 78 when the webhook is missing and never accepts a placeholder token", () => {
    const root = mkdtempSync(path.join(tmpdir(), "forward-"));
    dirs.push(root);
    const env = {
      FEISHU_APP_ID: "cli_0123456789abcdef",
      FEISHU_APP_SECRET: "secret",
      FEISHU_CHAT_ID: "oc_dev",
      HOME: root,
    };
    expect(() => loadConfig(env)).toThrow(/GROK_WEBHOOK_URL/);
    expect(() =>
      loadConfig({
        ...env,
        GROK_WEBHOOK_URL: "https://hooks.example/grok",
        GROK_WEBHOOK_TOKEN: "replace-me",
      }),
    ).toThrow(/GROK_WEBHOOK_TOKEN/);
    expect(() => loadConfig({ ...env, MALOU_MODE: "codex-please" })).toThrow(/MALOU_MODE/);
  });

  it("rejects a relative root and a missing binary", () => {
    const root = mkdtempSync(path.join(tmpdir(), "infra-"));
    dirs.push(root);
    expect(() =>
      loadConfig(
        { ...baseEnv(root), INFRA_MON_ROOT: "relative", CODEX_ALLOWED_ROOT: root },
        { binExists: () => true },
      ),
    ).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv(root), { binExists: () => false })).toThrow(/Codex binary/);
  });
});
