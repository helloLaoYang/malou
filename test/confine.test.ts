import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CwdNotAllowedError, resolveInsideRoot } from "../src/codex/confine.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveInsideRoot", () => {
  it("allows the root and a child directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "infra-"));
    dirs.push(root);
    const child = path.join(root, "services");
    mkdirSync(child);
    expect(resolveInsideRoot(root, root)).toBe(realpathSync(root));
    expect(resolveInsideRoot(child, root)).toBe(realpathSync(child));
  });

  it("refuses a sibling path and a symlink that escapes the root", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "work-"));
    dirs.push(parent);
    const root = path.join(parent, "infra-mon");
    const outside = path.join(parent, "other");
    const prefixed = path.join(parent, "infra-mon-evil");
    mkdirSync(root);
    mkdirSync(outside);
    mkdirSync(prefixed);
    expect(() => resolveInsideRoot(outside, root)).toThrow(CwdNotAllowedError);
    expect(() => resolveInsideRoot(prefixed, root)).toThrow(CwdNotAllowedError);
    const link = path.join(root, "escape");
    symlinkSync(outside, link);
    expect(() => resolveInsideRoot(link, root)).toThrow(CwdNotAllowedError);
  });
});
