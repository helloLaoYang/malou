const WRITER_LOCK_SNIPPET = "already has an active writer";

export class WriterLockBusyError extends Error {
  readonly threadId: string;

  constructor(threadId: string, message?: string) {
    super(message ?? `thread ${threadId} already has an active writer`);
    this.name = "WriterLockBusyError";
    this.threadId = threadId;
  }
}

export class CodexDisconnectedError extends Error {
  constructor(message = "codex exec disconnected") {
    super(message);
    this.name = "CodexDisconnectedError";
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
