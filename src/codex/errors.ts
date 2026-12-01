import { WRITER_LOCK_SNIPPET } from "./methods.js";

export class WriterLockBusyError extends Error {
  readonly threadId: string;

  constructor(threadId: string, message?: string) {
    super(message ?? `thread ${threadId} already has an active writer`);
    this.name = "WriterLockBusyError";
    this.threadId = threadId;
  }
}

export class CodexDisconnectedError extends Error {
  constructor(message = "codex app-server disconnected") {
    super(message);
    this.name = "CodexDisconnectedError";
  }
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export function isWriterLockMessage(message: string): boolean {
  return message.toLowerCase().includes(WRITER_LOCK_SNIPPET);
}

export function asWriterLockError(
  error: unknown,
  threadId: string,
): WriterLockBusyError | undefined {
  if (error instanceof WriterLockBusyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (isWriterLockMessage(message)) return new WriterLockBusyError(threadId, message);
  return undefined;
}
