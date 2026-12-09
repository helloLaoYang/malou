import { asString, isRecord } from "../json.js";
import type { LogFn } from "../logging.js";
import { deliverWebhook } from "./webhook.js";

const ENV_LABELS: Record<string, string> = {
  env_weixian: "蔚县",
  env_malai: "马来",
  env_wulan114: "乌兰114",
  env_wulanqianqi: "乌兰前旗",
  env_gangcheng: "港城",
};

/** One initial try plus two retries. The Feishu callback itself is not retried. */
const CARD_FORWARD_ATTEMPTS = 3;
const DEFAULT_DEDUPE_TTL_MS = 10 * 60 * 1000;

export interface CardOperator {
  open_id: string | null;
  union_id?: string;
  user_id?: string;
  name?: string;
}

export interface FeishuCardActionPayload {
  type: "feishu.card_action";
  event_id: string | null;
  token: string | null;
  operator: CardOperator;
  chat_id: string | null;
  open_message_id: string | null;
  action: {
    value: Record<string, unknown> | null;
    form_value: Record<string, unknown> | null;
    name: string | null;
  };
  timestamp: string;
}

export interface CardToast {
  type: "info" | "success" | "error" | "warning";
  content: string;
}

export interface CardCallbackResponse {
  toast: CardToast;
  card?: {
    type: "raw";
    data: Record<string, unknown>;
  };
}

interface ParsedAction {
  eventId: string | null;
  token: string | null;
  operator: CardOperator;
  chatId: string | null;
  openMessageId: string | null;
  value: Record<string, unknown> | null;
  formValue: Record<string, unknown> | null;
  name: string | null;
  timestamp: string;
}

export interface CardActionForwarderOptions {
  webhookUrl: string;
  webhookToken: string;
  allowlist: readonly string[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  ttlMs?: number;
  log?: LogFn;
}

/**
 * Turn a Feishu card callback into an immediate toast plus replacement card,
 * and POST the click to the Grok webhook without waiting for that POST.
 */
export class CardActionForwarder {
  private readonly seen = new Map<string, number>();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: CardActionForwarderOptions) {}

  handle(data: unknown): CardCallbackResponse {
    const parsed = parseCardAction(data, (this.options.now ?? (() => new Date()))());
    if (!parsed) {
      this.options.log?.("card_action.ignored", {
        reason: "unrecognized",
        keys: topLevelKeys(data),
      });
      return { toast: { type: "error", content: "无法识别的操作" } };
    }
    if (!this.operatorAllowed(parsed.operator.open_id)) {
      this.options.log?.("card_action.denied", { open_id: parsed.operator.open_id });
      return { toast: { type: "error", content: "无权限操作" } };
    }
    const response = buildCardCallbackResponse(parsed);
    if (!this.claim(parsed.eventId, parsed.token)) {
      this.options.log?.("card_action.duplicate", { event_id: parsed.eventId });
      return response;
    }
    this.post(toPayload(parsed));
    return response;
  }

  drain(): Promise<void> {
    return this.tail;
  }

  private operatorAllowed(openId: string | null): boolean {
    if (this.options.allowlist.length === 0) return true;
    return Boolean(openId && this.options.allowlist.includes(openId));
  }

  private claim(eventId: string | null, token: string | null): boolean {
    const now = (this.options.now ?? (() => new Date()))().getTime();
    for (const [key, expires] of this.seen) {
      if (expires <= now) this.seen.delete(key);
    }
    const keys = [eventId, token].filter((key): key is string => Boolean(key));
    if (keys.length === 0) return true;
    if (keys.some((key) => this.seen.has(key))) return false;
    const expires = now + (this.options.ttlMs ?? DEFAULT_DEDUPE_TTL_MS);
    for (const key of keys) this.seen.set(key, expires);
    return true;
  }

  private post(payload: FeishuCardActionPayload): void {
    const task = deliverWebhook({
      url: this.options.webhookUrl,
      token: this.options.webhookToken,
      payload,
      maxAttempts: CARD_FORWARD_ATTEMPTS,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
    }).then((result) => {
      const fields = {
        event_id: payload.event_id,
        status: result.status,
        attempts: result.attempts,
      };
      if (result.outcome === "sent") {
        this.options.log?.("card_action.forwarded", fields);
        return;
      }
      this.options.log?.("card_action.forward_failed", { ...fields, outcome: result.outcome });
    });
    this.tail = this.tail.then(
      () => task,
      () => task,
    );
  }
}

export function parseCardAction(data: unknown, now: Date): ParsedAction | null {
  if (!isRecord(data)) return null;
  const header = isRecord(data.header) ? data.header : {};
  const nested = isRecord(data.event) ? data.event : undefined;
  // Raw 2.0 envelope: { schema, header, event: { operator, action, context } }.
  if (nested && isRecord(nested.action)) {
    return readAction(header, nested, now);
  }
  // @larksuiteoapi/node-sdk 1.77.0 RequestHandle.parse flattens a schema 2.0
  // callback before the WS handler sees it. `schema` stays, `header` and
  // `event` are removed, and their fields are copied onto the top level
  // (event last, so `token` is the per-click update token). `action` is
  // therefore on `data`, not on `data.event`.
  if (isRecord(data.action)) {
    return readAction(header, data, now);
  }
  return null;
}

/** Comma-separated own-property names. Values are never included. */
export function topLevelKeys(data: unknown): string {
  if (Array.isArray(data)) return "array";
  if (!isRecord(data)) return typeof data;
  const keys = Object.keys(data).sort();
  return keys.length === 0 ? "(none)" : keys.join(",");
}

export function buildCardCallbackResponse(action: ParsedAction): CardCallbackResponse {
  const kind = actionKind(action.value, action.name);
  const tail = actionTail(kind, action.formValue);
  const knownName = action.operator.name;
  const title = kind === "postpone" ? "已暂缓" : kind === "confirm" ? "已确认发布" : "已收到";
  const template = kind === "postpone" ? "orange" : "green";
  const toast =
    kind === "postpone"
      ? { type: "info" as const, content: "已暂缓" }
      : { type: "success" as const, content: title };
  return {
    toast,
    card: {
      type: "raw",
      data: summaryCard(title, template, {
        openId: action.operator.open_id,
        fallbackName: knownName || "未知用户",
        tail,
        preview: knownName
          ? `已由 ${knownName} ${tail}`
          : kind === "postpone"
            ? "已暂缓"
            : `已${tail}`,
      }),
    },
  };
}

function readAction(
  header: Record<string, unknown>,
  event: Record<string, unknown>,
  now: Date,
): ParsedAction | null {
  const action = isRecord(event.action) ? event.action : undefined;
  if (!action) return null;
  const context = isRecord(event.context) ? event.context : {};
  const operator = isRecord(event.operator) ? event.operator : {};
  const openId = text(operator.open_id) ?? text(event.open_id);
  const unionId = text(operator.union_id);
  const userId = text(operator.user_id);
  const name = text(operator.name);
  const operatorPayload: CardOperator = { open_id: openId };
  if (unionId) operatorPayload.union_id = unionId;
  if (userId) operatorPayload.user_id = userId;
  if (name) operatorPayload.name = name;
  // header.token is the app verification token. event.token is the per-click
  // update token. The SDK's flattened object keeps event.token in `token`.
  const token = text(event.token);
  return {
    eventId: text(header.event_id) ?? text(event.event_id),
    token,
    operator: operatorPayload,
    chatId: text(context.open_chat_id) ?? text(event.open_chat_id) ?? text(event.chat_id),
    openMessageId: text(context.open_message_id) ?? text(event.open_message_id),
    value: plainRecord(action.value),
    formValue: plainRecord(action.form_value),
    name: text(action.name),
    timestamp: timestampFrom(header.create_time ?? event.create_time, now),
  };
}

function toPayload(action: ParsedAction): FeishuCardActionPayload {
  return {
    type: "feishu.card_action",
    event_id: action.eventId,
    token: action.token,
    operator: action.operator,
    chat_id: action.chatId,
    open_message_id: action.openMessageId,
    action: {
      value: action.value,
      form_value: action.formValue,
      name: action.name,
    },
    timestamp: action.timestamp,
  };
}

/**
 * Feishu renders a person chip from the open_id. `<at>` would notify the
 * person when this shared card updates in the group; the person component
 * only displays the name and avatar.
 */
function summaryCard(
  title: string,
  template: string,
  parts: { openId: string | null; fallbackName: string; tail: string; preview: string },
): Record<string, unknown> {
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      summary: { content: parts.preview },
    },
    header: {
      title: { tag: "plain_text", content: title },
      template,
    },
    body: {
      direction: "vertical",
      elements: summaryElements(parts),
    },
  };
}

function summaryElements(parts: {
  openId: string | null;
  fallbackName: string;
  tail: string;
}): unknown[] {
  if (!parts.openId) {
    return [{ tag: "markdown", content: `已由 ${parts.fallbackName} ${parts.tail}` }];
  }
  return [
    {
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "4px",
      columns: [
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [{ tag: "markdown", content: "已由" }],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [
            {
              tag: "person",
              user_id: parts.openId,
              show_avatar: true,
              show_name: true,
              size: "extra_small",
              style: "capsule",
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [{ tag: "markdown", content: parts.tail }],
        },
      ],
    },
  ];
}

function actionTail(
  kind: "confirm" | "postpone" | "other",
  form: Record<string, unknown> | null,
): string {
  if (kind === "postpone") return "暂缓";
  if (kind === "other") return "提交";
  const prs: string[] = [];
  const envs: string[] = [];
  let remark = "";
  for (const [key, value] of Object.entries(form ?? {})) {
    if (key === "remark" && typeof value === "string" && value.trim()) {
      remark = value.trim();
      continue;
    }
    if (!isChecked(value)) continue;
    const pr = /^pr_(\d+)$/.exec(key);
    if (pr?.[1]) {
      prs.push(`#${pr[1]}`);
      continue;
    }
    if (key.startsWith("env_")) envs.push(ENV_LABELS[key] ?? key.slice("env_".length));
  }
  const details: string[] = [];
  if (prs.length > 0) details.push(`PR ${prs.join("、")}`);
  if (envs.length > 0) details.push(`环境 ${envs.join("、")}`);
  const head = details.length > 0 ? `确认发布：${details.join("，")}` : "确认发布";
  return remark ? `${head}。备注：${remark}` : head;
}

function actionKind(
  value: Record<string, unknown> | null,
  name: string | null,
): "confirm" | "postpone" | "other" {
  const key = value && typeof value.action === "string" ? value.action : "";
  if (key === "server_release_postpone" || name === "btn_postpone") return "postpone";
  if (key === "server_release_confirm" || name === "btn_confirm_release") return "confirm";
  return "other";
}

function isChecked(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "boolean" || typeof item === "number") {
      out[key] = item;
    }
  }
  return out;
}

function timestampFrom(raw: unknown, now: Date): string {
  const textValue = text(raw);
  if (textValue && /^\d{10,16}$/.test(textValue)) {
    const numeric = Number(textValue);
    const millis =
      textValue.length >= 16
        ? Math.floor(numeric / 1000)
        : textValue.length <= 10
          ? numeric * 1000
          : numeric;
    const date = new Date(millis);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return now.toISOString();
}

function text(value: unknown): string | null {
  const parsed = asString(value)?.trim();
  return parsed ? parsed : null;
}
