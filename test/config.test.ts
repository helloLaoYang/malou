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
