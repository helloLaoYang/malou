import { describe, expect, it } from "vitest";

import { evaluateTurnTimeout, timeoutNotice, TurnWatchdog } from "../src/turn/timeout.js";

const idle = 30 * 60 * 1000;
const hard = 4 * 60 * 60 * 1000;

describe("evaluateTurnTimeout", () => {
  it("continues while the turn is still active", () => {
    expect(
      evaluateTurnTimeout({
        startedAtMs: 0,
        lastActivityAtMs: 10,
        nowMs: 20,
        idleTimeoutMs: idle,
        hardTimeoutMs: hard,
      }),
    ).toEqual({ action: "continue" });
  });

  it("interrupts after 30 minutes without activity", () => {
    expect(
      evaluateTurnTimeout({
        startedAtMs: 0,
        lastActivityAtMs: 0,
        nowMs: idle,
        idleTimeoutMs: idle,
        hardTimeoutMs: hard,
      }),
    ).toEqual({ action: "interrupt", reason: "idle" });
  });

  it("interrupts at the 4 hour hard limit even if activity is recent", () => {
    expect(
      evaluateTurnTimeout({
        startedAtMs: 0,
        lastActivityAtMs: hard - 1000,
        nowMs: hard,
        idleTimeoutMs: idle,
        hardTimeoutMs: hard,
      }),
    ).toEqual({ action: "interrupt", reason: "hard" });
  });

  it("prefers the hard limit when both deadlines have passed", () => {
    expect(
      evaluateTurnTimeout({
        startedAtMs: 0,
        lastActivityAtMs: 0,
        nowMs: hard + idle,
        idleTimeoutMs: idle,
        hardTimeoutMs: hard,
      }),
    ).toEqual({ action: "interrupt", reason: "hard" });
  });
});

describe("TurnWatchdog", () => {
  it("resets the idle clock when Codex emits activity", () => {
    let now = 0;
    const watchdog = new TurnWatchdog({ idleTimeoutMs: 100, hardTimeoutMs: 1000, now: () => now });
    watchdog.start();
    now = 90;
    watchdog.markActivity();
    now = 180;
    expect(watchdog.poll()).toBe("continue");
    now = 190;
    expect(watchdog.poll()).toBe("idle");
  });
});

describe("timeoutNotice", () => {
  it("describes both limits", () => {
    expect(timeoutNotice("idle", idle, hard)).toContain("30 分钟");
    expect(timeoutNotice("hard", idle, hard)).toContain("4 小时");
  });
});
