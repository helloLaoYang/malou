import { existsSync } from "node:fs";
import path from "node:path";

import { assertNotCodexStateDatabase } from "../codex/confine.js";

export type LockStatus = "free" | "self" | "other";

export interface WriterLockProbe {
  status(threadId: string): Promise<LockStatus>;
}

export interface CommandRunner {
  (command: string, args: string[]): Promise<{ stdout: string; code: number }>;
}

/** Lock files live at `$CODEX_HOME/thread-writer-locks/<thread-id>.lock`. Never delete them. */
export function writerLockPath(codexHome: string, threadId: string): string {
  if (!threadId || threadId.includes("/") || threadId.includes("\\") || threadId.includes("..")) {
    throw new Error("invalid thread id");
  }
  const file = path.join(codexHome, "thread-writer-locks", `${threadId}.lock`);
  assertNotCodexStateDatabase(file);
  return file;
}

/**
 * Ask who holds the advisory lock without acquiring it.
 * `lsof -t` prints holder pids. A missing file, or a file with no holder, is free.
 * Our app-server pid counts as `self`. Any other pid is `other`.
 */
export async function probeWriterLock(input: {
  codexHome: string;
  threadId: string;
  ourPid?: number;
  run?: CommandRunner;
}): Promise<LockStatus> {
  const file = writerLockPath(input.codexHome, input.threadId);
  if (!existsSync(file)) return "free";
  const run = input.run ?? defaultLsof;
  let result: { stdout: string; code: number };
  try {
    result = await run("lsof", ["-t", file]);
  } catch {
    return "free";
  }
  if (result.code !== 0 && !result.stdout.trim()) return "free";
  const pids = result.stdout
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  if (pids.length === 0) return "free";
  const others = pids.filter((pid) => pid !== input.ourPid);
  if (others.length === 0) return "self";
  return "other";
}

async function defaultLsof(
  command: string,
  args: string[],
): Promise<{ stdout: string; code: number }> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 5000 }, (error, stdout) => {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "number"
          ? error.code
          : error
            ? 1
            : 0;
      resolve({ stdout: stdout ?? "", code });
    });
  });
}
