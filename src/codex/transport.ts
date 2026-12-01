import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { log } from "../logging.js";
import { CodexDisconnectedError, JsonRpcError } from "./errors.js";
import { LineBuffer, type Incoming, type JsonRpcId } from "./protocol.js";

export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown>;

export interface JsonRpcTransport {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  onNotification(handler: (method: string, params: unknown) => void): void;
  onServerRequest(handler: ServerRequestHandler): void;
  onClose(handler: (error: CodexDisconnectedError) => void): void;
  close(): Promise<void>;
  readonly childPid: number | undefined;
}

/** The only Codex entrypoint this daemon spawns. `codex exec` is not an argument we ever pass. */
export const CODEX_APP_SERVER_ARGS = ["app-server"] as const;

export interface SpawnFn {
  (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
  ): ChildProcessWithoutNullStreams;
}

export class StdioJsonRpcTransport implements JsonRpcTransport {
  readonly childPid: number | undefined;
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly lines = new LineBuffer();
  private readonly pending = new Map<
    JsonRpcId,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private nextId = 1;
  private notificationHandler: ((method: string, params: unknown) => void) | undefined;
  private serverRequestHandler: ServerRequestHandler | undefined;
  private closeHandler: ((error: CodexDisconnectedError) => void) | undefined;
  private closed = false;

  constructor(options: {
    bin: string;
    codexHome?: string;
    spawnImpl?: SpawnFn;
    env?: NodeJS.ProcessEnv;
  }) {
    const spawnImpl = options.spawnImpl ?? defaultSpawn;
    const env = { ...(options.env ?? process.env) };
    if (options.codexHome) env.CODEX_HOME = options.codexHome;
    this.proc = spawnImpl(options.bin, [...CODEX_APP_SERVER_ARGS], { env });
    this.childPid = this.proc.pid;
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      for (const incoming of this.lines.push(chunk)) this.dispatch(incoming);
    });
    this.proc.stderr.on("data", (chunk: string) => {
      if (process.env.LOG_LEVEL === "debug") {
        for (const line of chunk.split("\n")) {
          if (line.trim()) log("codex.stderr", { line: line.trim() });
        }
      }
    });
    this.proc.on("exit", (code) => {
      this.rejectAll(new Error(`codex app-server exited (${code ?? "null"})`));
    });
    this.proc.on("error", (error) => {
      this.rejectAll(error);
    });
    // A crash of this daemon must not leave app-server holding writer locks.
    // The kernel drops the flock when that process dies.
    process.on("exit", () => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // The child has already exited.
      }
    });
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("codex app-server transport is closed");
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.send({ method, id, params });
    return promise;
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.closed) throw new Error("codex app-server transport is closed");
    this.send({ method, params });
  }

  onNotification(handler: (method: string, params: unknown) => void): void {
    this.notificationHandler = handler;
  }

  onServerRequest(handler: ServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  onClose(handler: (error: CodexDisconnectedError) => void): void {
    this.closeHandler = handler;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.proc.stdin.end();
    const exited = new Promise<void>((resolve) => {
      this.proc.once("exit", () => resolve());
    });
    this.proc.kill("SIGTERM");
    await Promise.race([exited, delay(2000)]);
    if (this.proc.exitCode === null && !this.proc.killed) this.proc.kill("SIGKILL");
  }

  private dispatch(incoming: Incoming): void {
    if (incoming.kind === "response") {
      const pending = this.pending.get(incoming.id);
      if (!pending) return;
      this.pending.delete(incoming.id);
      if (incoming.error) {
        pending.reject(
          new JsonRpcError(incoming.error.code, incoming.error.message, incoming.error.data),
        );
        return;
      }
      pending.resolve(incoming.result);
      return;
    }
    if (incoming.kind === "notification") {
      this.notificationHandler?.(incoming.method, incoming.params);
      return;
    }
    void this.answer(incoming.id, incoming.method, incoming.params);
  }

  private async answer(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = this.serverRequestHandler
        ? await this.serverRequestHandler(method, params)
        : {};
      this.send({ id, result: result ?? {} });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.send({ id, error: { code: -32603, message } });
    }
  }

  private send(message: unknown): void {
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rejectAll(error: Error): void {
    const disconnected =
      error instanceof CodexDisconnectedError ? error : new CodexDisconnectedError(error.message);
    this.closeHandler?.(disconnected);
    for (const pending of this.pending.values()) pending.reject(disconnected);
    this.pending.clear();
  }
}

function defaultSpawn(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
