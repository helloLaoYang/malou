const FORBIDDEN_TITLE_PHRASE = "飞书提及";

export function sanitizeSummary(summary: string, maxChars = 40): string {
  const collapsed = summary.replace(/\s+/g, " ").replaceAll(FORBIDDEN_TITLE_PHRASE, "").trim();
  const cut = Array.from(collapsed).slice(0, maxChars).join("").trim();
  return cut || "新话题";
}

export function formatSessionTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/**
 * New Codex thread title, set exactly once:
 * `[飞书] [时间] [#issue号] 内容摘要`
 * The `[#issue号]` segment is omitted when no issue/PR number was found.
 */
export function formatSessionTitle(input: {
  at: Date;
  timeZone: string;
  issueNumber?: number | null;
  summary: string;
}): string {
  const time = formatSessionTime(input.at, input.timeZone);
  const summary = sanitizeSummary(input.summary);
  const issue =
    input.issueNumber !== undefined &&
    input.issueNumber !== null &&
    Number.isInteger(input.issueNumber)
      ? ` [#${input.issueNumber}]`
      : "";
  const title = `[飞书] [${time}]${issue} ${summary}`;
  if (title.includes(FORBIDDEN_TITLE_PHRASE)) {
    throw new Error("refusing session title that contains 飞书提及");
  }
  return title;
}
