import { describe, expect, it } from "vitest";

import { formatSessionTitle } from "../src/session/title.js";

const at = new Date("2026-11-30T08:11:00Z");

describe("formatSessionTitle", () => {
  it("includes the issue number and the issue title summary", () => {
    expect(
      formatSessionTitle({
        at,
        timeZone: "Asia/Shanghai",
        issueNumber: 830,
        summary: "修复 Jenkins 超时",
      }),
    ).toBe("[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins 超时");
  });

  it("omits the issue segment when no number was found", () => {
    expect(
      formatSessionTitle({
        at,
        timeZone: "Asia/Shanghai",
        summary: "看一下构建失败",
      }),
    ).toBe("[飞书] [2026-11-30 16:11] 看一下构建失败");
  });

  it("never uses a 飞书提及 name", () => {
    const title = formatSessionTitle({
      at,
      timeZone: "Asia/Shanghai",
      summary: "飞书提及 请看日志",
    });
    expect(title).not.toContain("飞书提及");
    expect(title.endsWith("请看日志")).toBe(true);
  });
});
