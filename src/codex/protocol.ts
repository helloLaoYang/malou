import { isRecord, asString, asNumber } from "../json.js";

export type JsonRpcId = number | string;

export interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export type Incoming =
  | { kind: "response"; id: JsonRpcId; result?: unknown; error?: JsonRpcErrorBody }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "request"; id: JsonRpcId; method: string; params: unknown };

export function parseIncomingLine(line: string): Incoming | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const id = value.id;
  const hasId = typeof id === "number" || typeof id === "string";
  const method = asString(value.method);
  if (hasId && method) {
    return { kind: "request", id, method, params: value.params };
  }
  if (hasId) {
    return { kind: "response", id, result: value.result, error: parseError(value.error) };
  }
  if (method) return { kind: "notification", method, params: value.params };
  return null;
}

function parseError(value: unknown): JsonRpcErrorBody | undefined {
  if (!isRecord(value)) return undefined;
  const message = asString(value.message) ?? "app-server request failed";
  const code = asNumber(value.code) ?? -32000;
  return { code, message, data: value.data };
}

/** One JSON object per line. Incomplete trailing data stays buffered. */
export class LineBuffer {
  private buffer = "";

  push(chunk: string): Incoming[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    const incoming: Incoming[] = [];
    for (const line of lines) {
      const parsed = parseIncomingLine(line);
      if (parsed) incoming.push(parsed);
    }
    return incoming;
  }
}
