import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { cardFromMessageContent } from "../feishu/card-message.js";
import { isRecord } from "../json.js";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Basename only. Rejects directories, absolute paths, and `..`. */
export function cardFileBasename(value: Record<string, unknown> | null): string | null {
  const raw = value && typeof value.card_file === "string" ? value.card_file.trim() : "";
  if (!raw || raw.includes("..") || !SAFE_NAME.test(raw)) return null;
  return raw;
}

export function readStoredCard(dir: string, name: string): Record<string, unknown> | null {
  const base = cardFileBasename({ card_file: name });
  if (!base) return null;
  let root: string;
  try {
    if (!statSync(dir).isDirectory()) return null;
    root = realpathSync(dir);
  } catch {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(path.resolve(root, base));
  } catch {
    return null;
  }
  if (path.dirname(real) !== root) return null;
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return null;
  }
  const card = cardFromMessageContent(text);
  return card && isRecord(card) ? card : null;
}
