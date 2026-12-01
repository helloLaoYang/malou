import { createHash } from "node:crypto";

import { isRecord, asString } from "../json.js";

export function extractPlainText(messageType: string, rawContent: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent) as unknown;
  } catch {
    return stripMentionPlaceholders(rawContent).trim();
  }
  if (!isRecord(parsed)) return "";
  if (messageType === "text" || (typeof parsed.text === "string" && parsed.content === undefined)) {
    return stripMentionPlaceholders(asString(parsed.text) ?? "").trim();
  }
  const chunks: string[] = [];
  const title = asString(parsed.title);
  if (title) chunks.push(title);
  walk(parsed.content, chunks);
  if (typeof parsed.text === "string") chunks.push(parsed.text);
  return stripMentionPlaceholders(chunks.join(" ")).replace(/\s+/g, " ").trim();
}

export function stripMentionPlaceholders(text: string): string {
  return text.replace(/@_user_\d+/g, " ").replace(/@_all\b/g, " ");
}

export function chunkText(text: string, limit = 8000): string[] {
  const chars = Array.from(text);
  if (chars.length === 0) return [""];
  if (chars.length <= limit) return [text];
  const chunks: string[] = [];
  for (let index = 0; index < chars.length; index += limit) {
    chunks.push(chars.slice(index, index + limit).join(""));
  }
  return chunks;
}

/** Feishu reply uuid is at most 50 characters. Same seed collapses redeliveries for one hour. */
export function feishuUuid(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

function walk(node: unknown, out: string[]): void {
  if (typeof node === "string") {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return;
  }
  if (!isRecord(node)) return;
  const tag = asString(node.tag);
  if (tag === "at") return;
  const href = asString(node.href);
  if (href) out.push(href);
  const text = asString(node.text);
  if (text && tag !== "at") out.push(text);
  if (node.content !== undefined) walk(node.content, out);
}
