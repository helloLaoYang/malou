import { isRecord } from "../json.js";

export interface LockCardInput {
  kind: "confirm" | "postpone" | "other";
  form: Record<string, unknown> | null;
  openId: string | null;
  timeLabel: string;
  detail: string;
}

/**
 * Disable the submitted card in place of a summary.
 * Checkers, the remark field, and both buttons stop accepting input.
 * Every other element, including an optional read-only block outside the form,
 * is left as it was.
 */
export function lockSubmittedCard(
  card: Record<string, unknown>,
  input: LockCardInput,
): Record<string, unknown> {
  const next = structuredClone(card);
  const config = isRecord(next.config) ? { ...next.config } : {};
  config.update_multi = true;
  next.config = config;

  const title = statusTitle(input.kind);
  const template = input.kind === "postpone" ? "orange" : "green";
  const header = isRecord(next.header) ? { ...next.header } : {};
  header.template = template;
  next.header = header;

  const elements = elementList(next);
  if (elements) elements.unshift(...statusElements(input, title));
  walk(next, (node) => {
    if (node.tag === "checker" && typeof node.name === "string") {
      if (input.form && Object.prototype.hasOwnProperty.call(input.form, node.name)) {
        node.checked = isChecked(input.form[node.name]);
      }
      node.disabled = true;
      node.overall_checkable = false;
      return;
    }
    if (node.tag === "input") {
      const name = typeof node.name === "string" ? node.name : "";
      const submitted = name && input.form && name in input.form ? input.form[name] : "";
      node.disabled = true;
      node.default_value = typeof submitted === "string" ? submitted : "";
      return;
    }
    if (node.tag === "button") node.disabled = true;
  });
  return next;
}

/** Used when the original schema 2.0 card is not available. No buttons. */
export function summaryLockedCard(input: LockCardInput): Record<string, unknown> {
  const title = statusTitle(input.kind);
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: "plain_text", content: title },
      template: input.kind === "postpone" ? "orange" : "green",
    },
    body: { direction: "vertical", elements: statusElements(input, title) },
  };
}

export function formatCardTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}

function statusTitle(kind: LockCardInput["kind"]): string {
  if (kind === "postpone") return "已暂缓";
  if (kind === "confirm") return "已确认发布";
  return "已收到";
}

function statusElements(input: LockCardInput, title: string): unknown[] {
  const person = input.openId
    ? {
        tag: "person",
        user_id: input.openId,
        show_avatar: true,
        show_name: true,
        size: "extra_small",
        style: "capsule",
      }
    : { tag: "markdown", content: "未知用户" };
  return [
    {
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [{ tag: "markdown", content: `**${title}**` }],
        },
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
          elements: [person],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [{ tag: "markdown", content: input.timeLabel }],
        },
      ],
    },
    { tag: "markdown", content: input.detail },
  ];
}

function elementList(card: Record<string, unknown>): unknown[] | null {
  if (isRecord(card.body) && Array.isArray(card.body.elements)) return card.body.elements;
  if (Array.isArray(card.elements)) return card.elements;
  return null;
}

function walk(node: unknown, visit: (record: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!isRecord(node)) return;
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}

function isChecked(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}
