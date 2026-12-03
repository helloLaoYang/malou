import type { FeishuMentionPayload } from "./payload.js";

const BACKOFF_MS = [250, 1000, 2000, 5000, 8000, 10000, 15000];

export type DeliveryOutcome = "sent" | "rejected" | "failed";

export interface DeliveryResult {
  outcome: DeliveryOutcome;
  status: number | null;
  attempts: number;
}

export interface DeliverOptions {
  url: string;
  token: string;
  payload: FeishuMentionPayload;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

export async function deliverWebhook(options: DeliverOptions): Promise<DeliveryResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const maxAttempts = options.maxAttempts ?? 4;
  let lastStatus: number | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(options.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(options.payload),
      });
      lastStatus = response.status;
      if (response.ok) return { outcome: "sent", status: response.status, attempts: attempt };
      if (response.status >= 400 && response.status < 500) {
        return { outcome: "rejected", status: response.status, attempts: attempt };
      }
    } catch {
      lastStatus = null;
    }
    if (attempt < maxAttempts) {
      const wait = BACKOFF_MS[attempt - 1] ?? 15000;
      await sleep(wait);
    }
  }
  return { outcome: "failed", status: lastStatus, attempts: maxAttempts };
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
