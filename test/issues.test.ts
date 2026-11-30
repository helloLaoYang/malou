import { describe, expect, it } from "vitest";

import { extractIssueRefs, primaryIssueNumber } from "../src/session/issues.js";

describe("extractIssueRefs", () => {
  it("collects hash refs and GitHub issue or pull URLs in order", () => {
    const text = [
      "先看 #830",
      "https://github.com/mimironhz/issues/issues/831",
      "以及 https://github.com/mimironhz/issues/pull/45",
      "重复 #830",
    ].join(" ");
    expect(extractIssueRefs(text).map((ref) => ref.number)).toEqual([830, 831, 45]);
  });

  it("does not treat a non-numeric hash as an issue", () => {
    expect(extractIssueRefs("color #fff and build #12")).toEqual([{ number: 12, kind: "hash" }]);
  });

  it("prefers the configured repo over a foreign URL", () => {
    const refs = extractIssueRefs(
      "https://github.com/other/repo/pull/9 and #830 https://github.com/mimironhz/issues/issues/831",
    );
    expect(primaryIssueNumber(refs, "mimironhz/issues")).toBe(831);
  });

  it("keeps the GitHub URL when the same number was also written as a hash", () => {
    const refs = extractIssueRefs(
      "已处理：#1165、#1166、#1167。后续在 #1166 跟进。https://github.com/mimironhz/issues/issues/1166",
    );
    expect(primaryIssueNumber(refs, "mimironhz/issues")).toBe(1166);
    expect(refs.find((ref) => ref.number === 1166)?.kind).toBe("issue");
  });

  it("falls back to a bare hash when no URL matches the repo", () => {
    const refs = extractIssueRefs("https://github.com/other/repo/issues/9 请看 #830");
    expect(primaryIssueNumber(refs, "mimironhz/issues")).toBe(830);
  });
});
