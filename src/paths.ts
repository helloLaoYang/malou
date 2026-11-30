import { homedir } from "node:os";
import path from "node:path";

export function defaultStateDir(home = homedir()): string {
  return path.join(home, ".local", "state", "lark-mention");
}

export function defaultConfigPath(home = homedir()): string {
  return path.join(home, ".config", "lark-mention", "config.json");
}

export function defaultCodexHome(home = homedir(), envCodexHome?: string): string {
  const fromEnv = envCodexHome?.trim();
  if (fromEnv) return fromEnv;
  return path.join(home, ".codex");
}
