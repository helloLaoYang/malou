import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { probeWriterLock, writerLockPath } from "../src/lock/probe.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function homeWithLock(threadId: string): { home: string; file: string } {
  const home = mkdtempSync(path.join(tmpdir(), "codex-home-"));
  dirs.push(home);
  const file = writerLockPath(home, threadId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  return { home, file };
}

describe("writer lock probe", () => {
  it("treats a missing lock file as free and never creates one", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "codex-home-"));
    dirs.push(home);
    const status = await probeWriterLock({
      codexHome: home,
      threadId: "thr_missing",
      run: async () => {
        throw new Error("lsof should not run");
      },
    });
    expect(status).toBe("free");
  });

  it("reports self only when the holder is our app-server", async () => {
    const { home, file } = homeWithLock("thr_1");
    const before = file;
    expect(
      await probeWriterLock({
        codexHome: home,
        threadId: "thr_1",
        ourPid: 42,
        run: async () => ({ stdout: "42\n", code: 0 }),
      }),
    ).toBe("self");
    expect(
      await probeWriterLock({
        codexHome: home,
        threadId: "thr_1",
        ourPid: 42,
        run: async () => ({ stdout: "42\n99\n", code: 0 }),
      }),
    ).toBe("other");
    expect(before).toBe(writerLockPath(home, "thr_1"));
  });

  it("reports free when the file exists but nobody holds it", async () => {
    const { home } = homeWithLock("thr_2");
    expect(
      await probeWriterLock({
        codexHome: home,
        threadId: "thr_2",
        run: async () => ({ stdout: "", code: 1 }),
      }),
    ).toBe("free");
  });

  it("rejects a thread id that could escape the lock directory", () => {
    expect(() => writerLockPath("/tmp/codex", "../state_5.sqlite")).toThrow(/invalid thread id/);
  });
});
