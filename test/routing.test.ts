import { describe, expect, it } from "vitest";

import { decideRoute } from "../src/feishu/routing.js";

describe("decideRoute", () => {
  it("starts a topic when the mention is on the main timeline", () => {
    expect(decideRoute({})).toEqual({ kind: "start-topic" });
    expect(decideRoute({ threadId: "  " })).toEqual({ kind: "start-topic" });
  });

  it("stays inside an existing topic", () => {
    expect(decideRoute({ threadId: "omt_1" })).toEqual({
      kind: "existing-topic",
      threadId: "omt_1",
    });
  });

  it("never selects the main group timeline", () => {
    const route = decideRoute({ threadId: null });
    expect(route.kind).not.toBe("main-timeline");
    expect(route.kind === "start-topic" || route.kind === "existing-topic").toBe(true);
  });
});
