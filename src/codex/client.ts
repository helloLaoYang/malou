import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { asString, isRecord } from "../json.js";
import type { LogFn } from "../logging.js";
import { resolveInsideRoot } from "./confine.js";
import { CodexDisconnectedError, isWriterLockMessage, WriterLockBusyError } from "./errors.js";

export interface TurnResult {
  status: string;
  text: string;
  stopped: "idle" | "hard" | null;
}

export interface RunTurnInput {
  threadId?: string;
  cwd: string;
  text: string;
  onActivity?: () => void;
  onSubmitted?: (threadId: string) => void;
  onProgress?: (line: string) => Promise<void> | void;
  shouldStop?: () => "continue" | "idle" | "hard";
}

interface RunningChild {
  interrupt(): void;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const WATCHDOG_POLL_MS = 1000;
const INTERRUPT_GRACE_MS = 5000;
const FAILURE_MESSAGE_LIMIT = 600;

export class CodexExecClient {
  private readonly children = new Set<RunningChild>();
  private closing = false;

  constructor(
    private readonly options: {
      bin: string;
      codexHome: string;
      allowedRoot: string;
      model?: string;
      log?: LogFn;
    },
  ) {}

  async run(input: RunTurnInput): Promise<TurnResult> {
    if (this.closing) throw new CodexDisconnectedError();
    const root = resolveInsideRoot(this.options.allowedRoot, this.options.allowedRoot);
    const cwd = resolveInsideRoot(input.cwd, root);
    const args = this.commandArgs(cwd, root, input.threadId);
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: this.options.codexHome };
    delete env.FEISHU_APP_SECRET;
    const child = spawn(this.options.bin, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderr = createInterface({ input: child.stderr, crlfDelay: Infinity });
    let killTimer: NodeJS.Timeout | undefined;
    let childError: Error | undefined;
    const running: RunningChild = {
      interrupt() {
        if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGINT");
        killTimer = setTimeout(() => child.kill("SIGKILL"), INTERRUPT_GRACE_MS);
      },
      closed: new Promise((resolve) => {
        child.on("error", (error) => {
          childError = error;
        });
        child.once("close", (code, signal) => {
          clearTimeout(killTimer);
          resolve({ code, signal });
        });
      }),
    };
    this.children.add(running);

    let stopped: TurnResult["stopped"] = null;
    let threadId: string | undefined;
    let submitted = false;
    let completed = false;
    let writerLocked = false;
    let failure: string | undefined;
    let callbackError: unknown;
    const texts = new Map<string, string>();
    let progress = Promise.resolve();

    const handleEvent = (line: string): void => {
      const event = parseEvent(line);
      if (!event) return;
      input.onActivity?.();
      switch (event.type) {
        case "thread.started":
          threadId = asString(event.thread_id);
          return;
        case "turn.started":
          if (!threadId || (input.threadId && threadId !== input.threadId)) {
            throw new Error("codex exec reported an unexpected session id");
          }
          if (!submitted) {
            submitted = true;
            input.onSubmitted?.(threadId);
          }
          return;
        case "turn.completed":
          completed = true;
          return;
        case "turn.failed":
          failure = isRecord(event.error) ? asString(event.error.message) : undefined;
          return;
        case "error":
          failure = asString(event.message);
          return;
      }

      const item = isRecord(event.item) ? event.item : undefined;
      if (!item) return;
      if (event.type === "item.completed" && item.type === "agent_message") {
        const id = asString(item.id);
        const text = asString(item.text);
        if (id && text?.trim()) texts.set(id, text);
      }
      const notice = progressLine(event.type, item);
      if (notice) {
        progress = progress
          .then(() => input.onProgress?.(notice))
          .catch((error: unknown) => {
            this.options.log?.("codex.progress_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    };

    const failCallback = (error: unknown): void => {
      callbackError = error;
      running.interrupt();
    };
    stdout.on("line", (line: string) => {
      if (callbackError !== undefined) return;
      try {
        handleEvent(line);
      } catch (error) {
        failCallback(error);
      }
    });
    stderr.on("line", (line: string) => {
      if (isWriterLockMessage(line)) writerLocked = true;
    });
    child.stdin.on("error", () => {
      // The process may close stdin early; its exit and JSONL events describe the outcome.
    });
    child.stdin.end(input.text);

    const watchdog = input.shouldStop
      ? setInterval(() => {
          if (stopped || callbackError !== undefined) return;
          try {
            const decision = input.shouldStop?.();
            if (!decision || decision === "continue") return;
            stopped = decision;
            running.interrupt();
          } catch (error) {
            failCallback(error);
          }
        }, WATCHDOG_POLL_MS)
      : undefined;

    let exit;
    try {
      exit = await running.closed;
    } finally {
      clearInterval(watchdog);
      stdout.close();
      stderr.close();
      this.children.delete(running);
    }
    await progress;

    const text = [...texts.values()].join("\n").trim();
    if (callbackError !== undefined) throw callbackError;
    if (stopped) return { status: "interrupted", text, stopped };
    if (exit.code === 0 && completed && submitted) {
      return { status: "completed", text, stopped: null };
    }
    this.options.log?.("codex.exec_failed", exit);
    if (
      !submitted &&
      input.threadId &&
      (writerLocked || (failure && isWriterLockMessage(failure)))
    ) {
      throw new WriterLockBusyError(input.threadId);
    }
    if (childError) throw new CodexDisconnectedError(childError.message);
    if (failure) {
      throw new Error(
        failure.length > FAILURE_MESSAGE_LIMIT
          ? `${failure.slice(0, FAILURE_MESSAGE_LIMIT)}…`
          : failure,
      );
    }
    if (exit.code !== null && exit.code !== 0) {
      throw new Error(`codex exec exited with code ${exit.code}`);
    }
    throw new CodexDisconnectedError("codex exec stopped before the turn completed");
  }

  async close(): Promise<void> {
    this.closing = true;
    const children = [...this.children];
    for (const child of children) child.interrupt();
    await Promise.all(children.map((child) => child.closed));
  }

  private commandArgs(cwd: string, root: string, threadId: string | undefined): string[] {
    const args = [
      "exec",
      "-C",
      cwd,
      "--sandbox",
      "workspace-write",
      "-c",
      'approval_policy="never"',
      "-c",
      `sandbox_workspace_write.writable_roots=${JSON.stringify([root])}`,
      "-c",
      "sandbox_workspace_write.network_access=true",
      "--json",
    ];
    if (this.options.model) args.push("--model", this.options.model);
    if (threadId) args.push("resume", "--", threadId);
    args.push("-");
    return args;
  }
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (isRecord(value)) return value;
  } catch {
    // Stdout can still contain CLI diagnostics outside the JSONL stream.
  }
  return undefined;
}

function progressLine(type: unknown, item: Record<string, unknown>): string | undefined {
  if (type === "item.started" && item.type === "command_execution") {
    const command = asString(item.command)?.replace(/\s+/g, " ").trim();
    if (command) return `正在执行：${command.length > 180 ? `${command.slice(0, 180)}…` : command}`;
  }
  if (type === "item.completed" && item.type === "file_change") return "已修改文件";
  return undefined;
}
