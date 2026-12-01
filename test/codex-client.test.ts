import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexExecClient } from "../src/codex/client.js";
import { CodexDisconnectedError, WriterLockBusyError } from "../src/codex/errors.js";

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "infra-")));
  dirs.push(dir);
  return dir;
}

function fakeCodex() {
  const root = project();
  const bin = path.join(root, "codex");
  const codexHome = path.join(root, "codex-home");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const resume = args.indexOf("resume");
const threadId = resume < 0 ? "new-thread" : args[resume + 2];
const emit = (type, fields = {}) => console.log(JSON.stringify({ type, ...fields }));
function run() {
  if (prompt === "locked") {
    console.error("thread already has an active writer");
    process.exitCode = 1;
    return;
  }
  if (prompt === "wait") {
    process.on("SIGINT", () => {
      clearInterval(keepAlive);
      emit("item.completed", {
        item: { type: "agent_message", id: "partial", text: "interrupted cleanly" },
      });
    });
    const keepAlive = setInterval(() => {}, 1000);
  }
  emit("thread.started", { thread_id: threadId });
  emit("turn.started");
  if (prompt === "wait") return;
  if (prompt === "failed") {
    emit("turn.failed", { error: { message: "model request failed" } });
    process.exitCode = 1;
    return;
  }
  if (prompt === "disconnected") return;
  emit("item.started", { item: { type: "command_execution", command: "git   status" } });
  emit("item.completed", { item: { type: "file_change" } });
  emit("item.completed", {
    item: {
      type: "agent_message",
      id: "reply",
      text: JSON.stringify({
        args, prompt, cwd: process.cwd(), codexHome: process.env.CODEX_HOME,
        hasFeishuSecret: Object.hasOwn(process.env, "FEISHU_APP_SECRET"),
      }),
    },
  });
  emit("turn.completed");
}
run();
`,
    { mode: 0o700 },
  );
  const client = new CodexExecClient({ bin, codexHome, allowedRoot: root, model: "test-model" });
  return { client, root, codexHome };
}

describe("Codex exec client", () => {
  it("uses the checked directory, sends stdin losslessly, and reads JSONL results and progress", async () => {
    const { client, root, codexHome } = fakeCodex();
    vi.stubEnv("FEISHU_APP_SECRET", "daemon-only-test-value");
    const onSubmitted = vi.fn();
    const onProgress = vi.fn();
    const onActivity = vi.fn();
    const text = "--help\n请核对 InfraMon\n$(git status)";
    const result = await client.run({ cwd: root, text, onSubmitted, onProgress, onActivity });

    expect(result).toMatchObject({ status: "completed", stopped: null });
    expect(JSON.parse(result.text)).toEqual({
      args: [
        "exec",
        "-C",
        root,
        "--sandbox",
        "workspace-write",
        "-c",
        'approval_policy="never"',
        "-c",
        `sandbox_workspace_write.writable_roots=${JSON.stringify([root])}`,
        "-c",
        "sandbox_workspace_write.network_access=true",
        "--json",
        "--model",
        "test-model",
        "-",
      ],
      cwd: root,
      codexHome,
      hasFeishuSecret: false,
      prompt: text,
    });
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith("new-thread");
    expect(onProgress.mock.calls).toEqual([["正在执行：git status"], ["已修改文件"]]);
    expect(onActivity).toHaveBeenCalled();
  });

  it("resumes the explicit session using the same confined directory", async () => {
    const { client, root } = fakeCodex();
    const onSubmitted = vi.fn();
    const result = await client.run({
      threadId: "previous-thread",
      cwd: root,
      text: "继续",
      onSubmitted,
    });

    expect(JSON.parse(result.text)).toMatchObject({ cwd: root, prompt: "继续" });
    expect(JSON.parse(result.text).args.slice(-4)).toEqual([
      "resume",
      "--",
      "previous-thread",
      "-",
    ]);
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith("previous-thread");
  });

  it("rejects a symlink escape before invoking exec", async () => {
    const { client, root } = fakeCodex();
    const link = path.join(root, "outside");
    symlinkSync(project(), link);
    await expect(client.run({ cwd: link, text: "不能运行" })).rejects.toThrow(
      /outside the allowed root/,
    );
  });

  it("surfaces a busy writer without submitting or creating a new thread", async () => {
    const { client, root } = fakeCodex();
    const onSubmitted = vi.fn();
    await expect(
      client.run({ threadId: "previous-thread", cwd: root, text: "locked", onSubmitted }),
    ).rejects.toBeInstanceOf(WriterLockBusyError);
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it("surfaces a failed JSONL turn and an exit without a completed turn", async () => {
    const { client, root } = fakeCodex();
    await expect(client.run({ cwd: root, text: "failed" })).rejects.toThrow("model request failed");
    await expect(client.run({ cwd: root, text: "disconnected" })).rejects.toBeInstanceOf(
      CodexDisconnectedError,
    );
  });

  it("interrupts an idle child and returns the partial result after process exit", async () => {
    const { client, root } = fakeCodex();
    await expect(
      client.run({ cwd: root, text: "wait", shouldStop: () => "idle" }),
    ).resolves.toEqual({ status: "interrupted", stopped: "idle", text: "interrupted cleanly" });
  });

  it("stops all live children on close and rejects new turns", async () => {
    const { client, root } = fakeCodex();
    const onSubmitted = vi.fn();
    const turns = [
      client.run({ cwd: root, text: "wait", onSubmitted }),
      client.run({ cwd: root, text: "wait", onSubmitted }),
    ];
    const outcomes = Promise.allSettled(turns);
    await vi.waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(2));
    await client.close();

    for (const result of await outcomes) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: expect.any(CodexDisconnectedError),
      });
    }
    await expect(client.run({ cwd: root, text: "after close" })).rejects.toBeInstanceOf(
      CodexDisconnectedError,
    );
  });
});
