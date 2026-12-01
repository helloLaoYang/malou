import { isRecord, asString } from "../json.js";
import { VERSION } from "../version.js";
import { resolveInsideRoot } from "./confine.js";
import { asWriterLockError, CodexDisconnectedError, JsonRpcError } from "./errors.js";
import {
  ApprovalRequest,
  CLIENT_NAME,
  CodexMethod,
  CodexNotification,
  THREAD_LIST_SOURCE_KINDS,
} from "./methods.js";
import { workspaceWritePolicy } from "./sandbox.js";
import type { JsonRpcTransport } from "./transport.js";

export interface CodexSessionSummary {
  id: string;
  title: string;
}

export interface TurnResult {
  status: string;
  text: string;
  stopped: "idle" | "hard" | null;
}

export interface RunTurnInput {
  threadId: string;
  cwd: string;
  text: string;
  onActivity?: () => void;
  onSubmitted?: () => void;
  onProgress?: (line: string) => Promise<void> | void;
  shouldStop?: () => "continue" | "idle" | "hard";
}

export interface Sleeper {
  sleep(ms: number): Promise<void>;
}

const defaultSleeper: Sleeper = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Single client for `codex app-server`. Every JSON-RPC method this daemon sends lives here.
 */
export class CodexAppServer {
  private started = false;
  private readonly collectors: TurnCollector[] = [];

  constructor(
    private readonly options: {
      transport: JsonRpcTransport;
      allowedRoot: string;
      model?: string;
      pollMs?: number;
      sleeper?: Sleeper;
    },
  ) {
    options.transport.onNotification((method, params) => {
      for (const collector of this.collectors) collector.push(method, params);
    });
    options.transport.onServerRequest((method, params) => this.handleServerRequest(method, params));
    options.transport.onClose((error) => {
      for (const collector of this.collectors) collector.fail(error);
    });
  }

  get childPid(): number | undefined {
    return this.options.transport.childPid;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.transport.request(CodexMethod.initialize, {
      clientInfo: {
        name: CLIENT_NAME,
        title: "冯杨的吗喽",
        version: VERSION,
      },
    });
    await this.options.transport.notify(CodexMethod.initialized, {});
    this.started = true;
  }

  async listSessions(): Promise<CodexSessionSummary[]> {
    await this.start();
    const sessions: CodexSessionSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10 && sessions.length < 300; page += 1) {
      const params: Record<string, unknown> = {
        limit: 100,
        cwd: [this.options.allowedRoot],
        sourceKinds: [...THREAD_LIST_SOURCE_KINDS],
        archived: false,
        sortKey: "updated_at",
      };
      if (cursor) params.cursor = cursor;
      const result = await this.request(CodexMethod.threadList, params, "");
      const record = asRecord(result);
      const data = record && Array.isArray(record.data) ? record.data : [];
      for (const item of data) {
        const thread = asRecord(item);
        const id = thread ? asString(thread.id) : undefined;
        const title = thread ? asString(thread.name) : undefined;
        if (id && title?.trim()) sessions.push({ id, title: title.trim() });
      }
      const next = record ? asString(record.nextCursor) : undefined;
      if (!next) break;
      cursor = next;
    }
    return sessions;
  }

  /** Create a thread and name it exactly once. Does not rename on later turns. */
  async createSession(input: { cwd: string; title: string }): Promise<{ id: string }> {
    if (input.title.includes("飞书提及")) {
      throw new Error("refusing session title that contains 飞书提及");
    }
    const cwd = resolveInsideRoot(input.cwd, this.options.allowedRoot);
    await this.start();
    const started = await this.request(
      CodexMethod.threadStart,
      {
        cwd,
        sandbox: "workspace-write",
        approvalPolicy: "never",
        serviceName: CLIENT_NAME,
        ...(this.options.model ? { model: this.options.model } : {}),
      },
      "",
    );
    const id = threadIdFrom(started);
    if (!id) throw new Error("thread/start did not return a thread id");
    await this.request(CodexMethod.threadNameSet, { threadId: id, name: input.title }, id);
    return { id };
  }

  async resumeAndRun(input: RunTurnInput): Promise<TurnResult> {
    const cwd = resolveInsideRoot(input.cwd, this.options.allowedRoot);
    await this.start();
    const threadId = input.threadId;
    await this.request(
      CodexMethod.threadResume,
      {
        threadId,
        excludeTurns: true,
        cwd,
        sandbox: "workspace-write",
        approvalPolicy: "never",
      },
      threadId,
    );
    const collector = new TurnCollector();
    this.collectors.push(collector);
    let stopped: "idle" | "hard" | null = null;
    let turnId = "";
    const sleeper = this.options.sleeper ?? defaultSleeper;
    const pollMs = this.options.pollMs ?? 1000;
    let stopLoop = false;
    const stopper = (async () => {
      try {
        while (!stopLoop) {
          await sleeper.sleep(pollMs);
          if (stopLoop || !turnId || stopped) continue;
          const decision = input.shouldStop?.() ?? "continue";
          if (decision === "continue") continue;
          stopped = decision;
          await this.request(CodexMethod.turnInterrupt, { threadId, turnId }, threadId);
        }
      } catch {
        // The turn result is what the caller waits on. A failed interrupt still unsubscribes below.
      }
    })();
    try {
      const started = await this.request(
        CodexMethod.turnStart,
        {
          threadId,
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: workspaceWritePolicy(this.options.allowedRoot),
          input: [{ type: "text", text: input.text }],
          ...(this.options.model ? { model: this.options.model } : {}),
        },
        threadId,
      );
      turnId = turnIdFrom(started);
      if (!turnId) throw new Error("turn/start did not return a turn id");
      input.onSubmitted?.();
      collector.bind(turnId, threadId, input.onActivity, input.onProgress);
      const outcome = await collector.done;
      return { status: outcome.status, text: outcome.text, stopped };
    } finally {
      stopLoop = true;
      this.collectors.splice(this.collectors.indexOf(collector), 1);
      void stopper;
      try {
        await this.request(CodexMethod.threadUnsubscribe, { threadId }, threadId);
      } catch {
        // Unsubscribing releases our writer lock. A failed unsubscribe must not hide the turn result.
      }
    }
  }

  async close(): Promise<void> {
    await this.options.transport.close();
  }

  private async request(method: string, params: unknown, threadId: string): Promise<unknown> {
    try {
      return await this.options.transport.request(method, params);
    } catch (error) {
      if (error instanceof CodexDisconnectedError) throw error;
      const locked = asWriterLockError(error, threadId);
      if (locked) throw locked;
      if (error instanceof JsonRpcError) throw error;
      throw error;
    }
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    const record = asRecord(params) ?? {};
    const cwd = asString(record.cwd) ?? this.options.allowedRoot;
    const allowed = cwdIsAllowed(cwd, this.options.allowedRoot);
    if (method === ApprovalRequest.command || method === ApprovalRequest.fileChange) {
      return { decision: allowed ? "accept" : "decline" };
    }
    if (method === ApprovalRequest.permissions) {
      return {
        permissions: allowed ? (record.permissions ?? {}) : {},
        scope: "turn",
      };
    }
    if (method === ApprovalRequest.elicitation) {
      return { action: "decline", content: null };
    }
    throw new Error(`unsupported app-server request ${method}`);
  }
}

function cwdIsAllowed(cwd: string, allowedRoot: string): boolean {
  try {
    resolveInsideRoot(cwd, allowedRoot);
    return true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function threadIdFrom(result: unknown): string | undefined {
  const record = asRecord(result);
  const thread = record ? asRecord(record.thread) : undefined;
  return thread ? asString(thread.id) : undefined;
}

function turnIdFrom(result: unknown): string {
  const record = asRecord(result);
  const turn = record ? asRecord(record.turn) : undefined;
  return (turn && asString(turn.id)) || "";
}

class TurnCollector {
  readonly done: Promise<{ status: string; text: string }>;
  private resolveDone: (value: { status: string; text: string }) => void = () => undefined;
  private rejectDone: (error: Error) => void = () => undefined;
  private turnId = "";
  private threadId = "";
  private bound = false;
  private pendingError: Error | undefined;
  private readonly buffered: Array<{ method: string; params: unknown }> = [];
  private readonly texts = new Map<string, string>();
  private textOrder: string[] = [];
  private settled = false;

  constructor() {
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
  }

  bind(
    turnId: string,
    threadId: string,
    onActivity?: () => void,
    onProgress?: (line: string) => Promise<void> | void,
  ): void {
    this.turnId = turnId;
    this.threadId = threadId;
    this.onActivity = onActivity;
    this.onProgress = onProgress;
    this.bound = true;
    if (this.pendingError) {
      this.fail(this.pendingError);
      return;
    }
    const pending = this.buffered.splice(0);
    for (const item of pending) this.handle(item.method, item.params);
  }

  fail(error: Error): void {
    if (this.settled) return;
    if (!this.bound) {
      this.pendingError = error;
      return;
    }
    this.settled = true;
    this.rejectDone(error);
  }

  private onActivity: (() => void) | undefined;
  private onProgress: ((line: string) => Promise<void> | void) | undefined;

  push(method: string, params: unknown): void {
    if (!this.bound) {
      this.buffered.push({ method, params });
      return;
    }
    this.handle(method, params);
  }

  private handle(method: string, params: unknown): void {
    if (this.settled) return;
    const record = asRecord(params) ?? {};
    const eventThread = asString(record.threadId);
    if (eventThread && eventThread !== this.threadId) return;
    const turn = asRecord(record.turn);
    const eventTurn = asString(record.turnId) ?? (turn ? asString(turn.id) : undefined);
    if (eventTurn && eventTurn !== this.turnId) return;
    this.onActivity?.();
    if (method === CodexNotification.itemCompleted || method === CodexNotification.itemStarted) {
      const progress = progressLine(method, record);
      if (progress) void this.onProgress?.(progress);
      const agent = agentText(record);
      if (agent && method === CodexNotification.itemCompleted) {
        if (!this.texts.has(agent.itemId)) this.textOrder.push(agent.itemId);
        this.texts.set(agent.itemId, agent.text);
      }
    }
    if (
      method === CodexNotification.agentMessageDelta ||
      method === CodexNotification.commandOutputDelta
    ) {
      return;
    }
    if (method === CodexNotification.turnCompleted) {
      const status = (turn && asString(turn.status)) || "completed";
      this.finish(status);
    }
  }

  private finish(status: string): void {
    if (this.settled) return;
    this.settled = true;
    const text = this.textOrder
      .map((id) => this.texts.get(id) ?? "")
      .filter((item) => item.trim())
      .join("\n")
      .trim();
    this.resolveDone({ status, text });
    void this.rejectDone;
  }
}

function progressLine(method: string, params: Record<string, unknown>): string | undefined {
  const item = asRecord(params.item);
  if (!item) return undefined;
  if (item.type === "commandExecution" && method === CodexNotification.itemStarted) {
    const command = asString(item.command);
    if (!command) return undefined;
    const flat = command.replace(/\s+/g, " ").trim();
    return `正在执行：${flat.length > 180 ? `${flat.slice(0, 180)}…` : flat}`;
  }
  if (item.type === "fileChange" && method === CodexNotification.itemCompleted) return "已修改文件";
  return undefined;
}

function agentText(params: Record<string, unknown>): { itemId: string; text: string } | undefined {
  const item = asRecord(params.item);
  if (!item || item.type !== "agentMessage") return undefined;
  const text = asString(item.text);
  const itemId = asString(item.id);
  if (!text || !itemId) return undefined;
  return { itemId, text };
}
