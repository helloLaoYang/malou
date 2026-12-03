import { spawnSync } from "node:child_process";

import { loadDotEnv } from "./dotenv.js";

/**
 * Fill GROK_WEBHOOK_TOKEN from LARK_MENTION_ENV_FILE, then from the macOS Keychain.
 * The token is written only into the process environment. It is never logged.
 */
export function applySecretSources(env: NodeJS.ProcessEnv): void {
  const file = env.LARK_MENTION_ENV_FILE?.trim();
  if (file) loadDotEnv(file);
  if (env !== process.env && process.env.GROK_WEBHOOK_TOKEN && !env.GROK_WEBHOOK_TOKEN) {
    env.GROK_WEBHOOK_TOKEN = process.env.GROK_WEBHOOK_TOKEN;
  }
  if (env.GROK_WEBHOOK_TOKEN?.trim()) return;
  const service = env.GROK_WEBHOOK_KEYCHAIN_SERVICE?.trim();
  if (!service || process.platform !== "darwin") return;
  const token = readGenericPassword(service);
  if (!token) return;
  env.GROK_WEBHOOK_TOKEN = token;
  if (env === process.env) process.env.GROK_WEBHOOK_TOKEN = token;
}

function readGenericPassword(service: string): string {
  const result = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) return "";
  return (result.stdout ?? "").trim();
}
