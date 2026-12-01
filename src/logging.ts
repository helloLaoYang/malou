export type LogFields = Record<string, string | number | boolean | null | undefined>;

function formatValue(value: string | number | boolean): string {
  if (typeof value !== "string") return String(value);
  if (/^[\w./:@+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

export function formatLog(event: string, fields: LogFields = {}): string {
  const parts = ["[lark-mention]", event];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${key}=${formatValue(value)}`);
  }
  return parts.join(" ");
}

export type LogFn = (event: string, fields?: LogFields) => void;

export function createLogger(write: (line: string) => void = (line) => console.log(line)): LogFn {
  return (event, fields) => {
    write(formatLog(event, fields));
  };
}

export const log: LogFn = createLogger();
