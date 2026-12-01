import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexAppServer } from "../src/codex/client.js";
import { CodexDisconnectedError, JsonRpcError } from "../src/codex/errors.js";
import { CodexMethod } from "../src/codex/methods.js";
import {
  CODEX_APP_SERVER_ARGS,
  StdioJsonRpcTransport,
  type JsonRpcTransport,
  type ServerRequestHandler,
} from "../src/codex/transport.js";
import { parseIncomingLine } from "../src/codex/protocol.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeTransport implements JsonRpcTransport {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly childPid = 42;
  note: ((method: string, params: unknown) => void) | undefined;
  server: ServerRequestHandler | undefined;
  closed: ((error: CodexDisconnectedError) => void) | undefined;
  failResume = false;
  completeOnStart = true;
  disconnectAfterStart = false;
  failTurn = false;

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === CodexMethod.initialize) return { userAgent: "test" };
    if (method === CodexMethod.threadStart) return { thread: { id: "thr_1" } };
    if (method === CodexMethod.threadNameSet) return {};
    if (method === CodexMethod.threadList) {
      return {
        data: [{ id: "thr_a", name: "[飞书] [2026-11-30 16:11] [#830] 旧标题" }],
        nextCursor: null,
      };
    }
    if (method === CodexMethod.threadResume) {
      if (this.failResume) {
        throw new JsonRpcError(-32600, "thread thr_1 already has an active writer");
      }
      return { thread: { id: "thr_1" } };
    }
    if (method === CodexMethod.turnStart) {
      if (this.failTurn) throw new Error("turn failed before completion");
      if (this.disconnectAfterStart) {
        queueMicrotask(() => this.closed?.(new CodexDisconnectedError("codex app-server exited")));
        return { turn: { id: "turn_1", status: "inProgress" } };
      }
      if (this.completeOnStart) {
        queueMicrotask(() => {
          this.note?.("item/completed", {
            threadId: "thr_1",
            turnId: "turn_1",
            item: { type: "agentMessage", id: "item_1", text: "done" },
          });
          this.note?.("turn/completed", {
            threadId: "thr_1",
            turn: { id: "turn_1", status: "completed" },
          });
        });
      }
      return { turn: { id: "turn_1", status: "inProgress" } };
    }
    if (method === CodexMethod.turnInterrupt) {
      queueMicrotask(() => {
        this.note?.("turn/completed", {
          threadId: "thr_1",
          turn: { id: "turn_1", status: "interrupted" },
        });
      });
      return {};
    }
    if (method === CodexMethod.threadUnsubscribe) return { status: "unsubscribed" };
    return {};
  }

  async notify(method: string, params: unknown): Promise<void> {
    this.requests.push({ method, params });
  }

  onNotification(handler: (method: string, params: unknown) => void): void {
    this.note = handler;
  }

  onServerRequest(handler: ServerRequestHandler): void {
    this.server = handler;
  }

  onClose(handler: (error: CodexDisconnectedError) => void): void {
    this.closed = handler;
  }

  async close(): Promise<void> {}
}

function fakeChildProcess(): unknown {
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: () => void };
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: () => void };
  stdout.setEncoding = () => undefined;
  stderr.setEncoding = () => undefined;
  return {
    pid: 7,
    stdout,
    stderr,
    stdin: { write() {}, end() {} },
    on() {
      return this;
    },
    once() {
      return this;
    },
    kill() {},
    exitCode: null,
    signalCode: null,
    killed: false,
  };
}

function project(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "infra-"));
  dirs.push(dir);
  return dir;
}

describe("Codex app-server client", () => {
  it("parses responses, notifications, and server requests", () => {
    expect(parseIncomingLine('{"id":1,"result":{"ok":true}}')?.kind).toBe("response");
    expect(parseIncomingLine('{"method":"turn/completed","params":{}}')?.kind).toBe("notification");
    expect(
      parseIncomingLine('{"id":2,"method":"item/commandExecution/requestApproval","params":{}}')
        ?.kind,
    ).toBe("request");
  });

  it("starts a thread, names it once, and runs a turn inside the allowed root with network", async () => {
    const root = project();
    const transport = new FakeTransport();
    const client = new CodexAppServer({
      transport,
      allowedRoot: root,
      pollMs: 1,
      sleeper: { sleep: async () => undefined },
    });
    const created = await client.createSession({
      cwd: root,
      title: "[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins",
    });
    expect(created.id).toBe("thr_1");
    const result = await client.resumeAndRun({
      threadId: "thr_1",
      cwd: root,
      text: "请看 #830",
      shouldStop: () => "continue",
    });
    expect(result).toMatchObject({ status: "completed", text: "done", stopped: null });
    const methods = transport.requests.map((request) => request.method);
    expect(methods).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "thread/name/set",
      "thread/resume",
      "turn/start",
      "thread/unsubscribe",
    ]);
    expect(methods).not.toContain("thread/fork");
    const start = transport.requests.find((request) => request.method === "thread/start");
    expect(start?.params).toMatchObject({ sandbox: "workspace-write", approvalPolicy: "never" });
    const nameCalls = transport.requests.filter((request) => request.method === "thread/name/set");
    expect(nameCalls).toHaveLength(1);
    const turn = transport.requests.find((request) => request.method === "turn/start");
    expect(turn?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true, writableRoots: [root] },
    });
  });

  it("refuses a cwd outside the allowed root before sending thread/start", async () => {
    const root = project();
    const outside = project();
    const transport = new FakeTransport();
    const client = new CodexAppServer({ transport, allowedRoot: root });
    await expect(
      client.createSession({ cwd: outside, title: "[飞书] [2026-11-30 16:11] 笔记" }),
    ).rejects.toThrow(/outside the allowed root/);
    expect(transport.requests).toEqual([]);
  });

  it("surfaces an active writer without forking, and interrupts an idle turn", async () => {
    const root = project();
    const transport = new FakeTransport();
    transport.failResume = true;
    const client = new CodexAppServer({ transport, allowedRoot: root });
    await expect(
      client.resumeAndRun({ threadId: "thr_1", cwd: root, text: "继续" }),
    ).rejects.toThrow(/already has an active writer/);
    expect(transport.requests.map((request) => request.method)).not.toContain("thread/fork");

    const running = new FakeTransport();
    running.completeOnStart = false;
    const second = new CodexAppServer({
      transport: running,
      allowedRoot: root,
      pollMs: 1,
      sleeper: { sleep: async () => undefined },
    });
    const result = await second.resumeAndRun({
      threadId: "thr_1",
      cwd: root,
      text: "继续",
      shouldStop: () => "idle",
    });
    expect(result.stopped).toBe("idle");
    const interrupts = running.requests.filter((request) => request.method === "turn/interrupt");
    expect(interrupts).toEqual([
      { method: "turn/interrupt", params: { threadId: "thr_1", turnId: "turn_1" } },
    ]);
    expect(running.requests.at(-1)?.method).toBe("thread/unsubscribe");
  });

  it("sends sandbox networkAccess true on every turn/start", async () => {
    const root = project();
    const transport = new FakeTransport();
    const client = new CodexAppServer({
      transport,
      allowedRoot: root,
      pollMs: 1,
      sleeper: { sleep: async () => undefined },
    });
    await client.resumeAndRun({ threadId: "thr_1", cwd: root, text: "第一轮" });
    await client.resumeAndRun({ threadId: "thr_1", cwd: root, text: "第二轮" });
    const turns = transport.requests.filter((request) => request.method === "turn/start");
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn.params).toMatchObject({
        sandboxPolicy: { type: "workspaceWrite", networkAccess: true, writableRoots: [root] },
      });
    }
  });

  it("spawns only codex app-server, so codex exec is impossible", () => {
    expect([...CODEX_APP_SERVER_ARGS]).toEqual(["app-server"]);
    const spawnImpl = vi.fn(() => fakeChildProcess());
    new StdioJsonRpcTransport({
      bin: "codex",
      spawnImpl: spawnImpl as never,
    });
    expect(spawnImpl).toHaveBeenCalledWith("codex", ["app-server"], expect.any(Object));
    expect(spawnImpl.mock.calls.flat()).not.toContain("exec");
  });

  it("releases our writer lock after a failed turn", async () => {
    const root = project();
    const transport = new FakeTransport();
    transport.failTurn = true;
    const client = new CodexAppServer({
      transport,
      allowedRoot: root,
      pollMs: 1,
      sleeper: { sleep: async () => undefined },
    });
    await expect(
      client.resumeAndRun({ threadId: "thr_1", cwd: root, text: "继续" }),
    ).rejects.toThrow(/turn failed/);
    expect(transport.requests.map((request) => request.method)).toContain("thread/unsubscribe");
    expect(transport.requests.map((request) => request.method)).not.toContain("thread/fork");
  });

  it("releases the lock when app-server disconnects mid-turn", async () => {
    const root = project();
    const transport = new FakeTransport();
    transport.disconnectAfterStart = true;
    const client = new CodexAppServer({
      transport,
      allowedRoot: root,
      pollMs: 1,
      sleeper: { sleep: async () => undefined },
    });
    await expect(
      client.resumeAndRun({ threadId: "thr_1", cwd: root, text: "继续" }),
    ).rejects.toBeInstanceOf(CodexDisconnectedError);
    expect(transport.requests.map((request) => request.method)).toContain("thread/unsubscribe");
    expect(transport.requests.map((request) => request.method)).not.toContain("thread/fork");
  });

  it("declines approvals whose cwd leaves the allowed root", async () => {
    const root = project();
    const outside = project();
    const transport = new FakeTransport();
    new CodexAppServer({ transport, allowedRoot: root });
    const inside = await transport.server?.("item/commandExecution/requestApproval", { cwd: root });
    const rejected = await transport.server?.("item/fileChange/requestApproval", { cwd: outside });
    expect(inside).toEqual({ decision: "accept" });
    expect(rejected).toEqual({ decision: "decline" });
  });
});
