export interface TurnTimeoutInput {
  startedAtMs: number;
  lastActivityAtMs: number;
  nowMs: number;
  idleTimeoutMs: number;
  hardTimeoutMs: number;
}

export type TimeoutDecision =
  { action: "continue" } | { action: "interrupt"; reason: "idle" | "hard" };

/** Hard limit wins when both deadlines have passed. Activity is any Codex turn event. */
export function evaluateTurnTimeout(input: TurnTimeoutInput): TimeoutDecision {
  if (input.nowMs - input.startedAtMs >= input.hardTimeoutMs) {
    return { action: "interrupt", reason: "hard" };
  }
  if (input.nowMs - input.lastActivityAtMs >= input.idleTimeoutMs) {
    return { action: "interrupt", reason: "idle" };
  }
  return { action: "continue" };
}

export class TurnWatchdog {
  private startedAtMs = 0;
  private lastActivityAtMs = 0;
  private running = false;

  constructor(
    private readonly options: {
      idleTimeoutMs: number;
      hardTimeoutMs: number;
      now: () => number;
    },
  ) {}

  start(): void {
    const now = this.options.now();
    this.startedAtMs = now;
    this.lastActivityAtMs = now;
    this.running = true;
  }

  markActivity(): void {
    if (!this.running) return;
    this.lastActivityAtMs = this.options.now();
  }

  poll(): "continue" | "idle" | "hard" {
    if (!this.running) return "continue";
    const decision = evaluateTurnTimeout({
      startedAtMs: this.startedAtMs,
      lastActivityAtMs: this.lastActivityAtMs,
      nowMs: this.options.now(),
      idleTimeoutMs: this.options.idleTimeoutMs,
      hardTimeoutMs: this.options.hardTimeoutMs,
    });
    return decision.action === "continue" ? "continue" : decision.reason;
  }
}

export function timeoutNotice(
  reason: "idle" | "hard",
  idleTimeoutMs: number,
  hardTimeoutMs: number,
): string {
  if (reason === "idle") {
    const minutes = Math.max(1, Math.round(idleTimeoutMs / 60_000));
    return `Codex 回合已连续 ${minutes} 分钟没有活动，已中断本次回合。`;
  }
  const hours = Math.max(1, Math.round(hardTimeoutMs / 3_600_000));
  return `Codex 回合已达到 ${hours} 小时上限，已中断本次回合。`;
}
