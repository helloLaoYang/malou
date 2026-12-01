import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { earlyExitCode, shouldStartDaemon, versionText } from "../src/cli.js";

describe("cli", () => {
  it("prints a version string and treats --version as exit 0", () => {
    expect(versionText()).toMatch(/^lark-mention \d+\.\d+\.\d+/);
    expect(earlyExitCode(["node", "lark-mention", "--version"])).toBe(0);
    expect(earlyExitCode(["node", "lark-mention"])).toBeUndefined();
  });

  it("starts for node dist/index.js and for a SEA symlink, not for the test runner", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-"));
    const nodeBin = path.join(dir, "node");
    const script = path.join(dir, "index.js");
    const sea = path.join(dir, "lark-mention");
    const link = path.join(dir, "link");
    writeFileSync(nodeBin, "");
    writeFileSync(script, "");
    writeFileSync(sea, "");
    symlinkSync(sea, link);

    expect(shouldStartDaemon(["node", script], nodeBin, script)).toBe(true);
    expect(shouldStartDaemon(["node", path.join(dir, "vitest")], nodeBin, script)).toBe(false);
    expect(shouldStartDaemon([sea, sea, "--version"], sea, script)).toBe(true);
    expect(shouldStartDaemon([sea, link, "--version"], sea, script)).toBe(true);
  });
});
