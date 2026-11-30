import { describe, expect, it } from "vitest";

import {
  deterministicMatch,
  interpretClassifierPayload,
  LlmSessionClassifier,
} from "../src/matcher/classifier.js";
import { rankCandidates } from "../src/matcher/rank.js";

const candidates = [
  { threadId: "thr_a", title: "[飞书] [2026-11-30 16:11] [#830] 修复 Jenkins" },
  { threadId: "thr_b", title: "[飞书] [2026-11-30 16:00] 看日志" },
];

describe("classifier", () => {
  it("rejects a thread id that is not in the candidate list", () => {
    expect(interpretClassifierPayload('{"threadId":"thr_missing"}', new Set(["thr_a"]))).toBeNull();
    expect(interpretClassifierPayload('{"threadId": null}', new Set(["thr_a"]))).toBeNull();
    expect(
      interpretClassifierPayload('```json\n{"threadId":"thr_a"}\n```', new Set(["thr_a"])),
    ).toBe("thr_a");
  });

  it("falls back to a unique [#issue] title when the model is unavailable", async () => {
    expect(deterministicMatch([830], candidates)).toBe("thr_a");
    expect(deterministicMatch([830, 1], candidates)).toBe("thr_a");
    expect(deterministicMatch([], candidates)).toBeNull();
    const classifier = new LlmSessionClassifier({
      model: "gpt-6-luna",
      baseUrl: "https://example.invalid/v1",
      apiKey: "",
    });
    await expect(
      classifier.match({ topicText: "请看 #830", issueRefs: [830] }, candidates),
    ).resolves.toBe("thr_a");
  });

  it("uses the configured model response when it names a candidate", async () => {
    const classifier = new LlmSessionClassifier({
      model: "gpt-6-luna",
      baseUrl: "https://example.invalid/v1",
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        expect(body.model).toBe("gpt-6-luna");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"threadId":"thr_b"}' } }] }),
          { status: 200 },
        );
      },
    });
    await expect(
      classifier.match({ topicText: "看日志", issueRefs: [] }, candidates),
    ).resolves.toBe("thr_b");
  });

  it("ranks an issue title ahead of newer unrelated sessions", () => {
    const ranked = rankCandidates(
      [
        { threadId: "new", title: "今天的笔记" },
        { threadId: "old", title: "处理 #830 的构建" },
      ],
      [830],
      1,
    );
    expect(ranked.map((item) => item.threadId)).toEqual(["old"]);
  });
});
