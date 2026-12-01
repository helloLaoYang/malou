import { describe, expect, it } from "vitest";

import { filterInbound } from "../src/feishu/filter.js";

const base = {
  allowedChatId: "oc_dev",
  botOpenId: "ou_bot",
  botName: "冯杨的吗喽",
};

describe("filterInbound", () => {
  it("rejects a chat that is not the configured group", () => {
    expect(
      filterInbound({
        ...base,
        chatId: "oc_other",
        mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
      }),
    ).toEqual({ ok: false, reason: "chat not allowed" });
  });

  it("rejects an event with no mentions", () => {
    expect(filterInbound({ ...base, chatId: "oc_dev", mentions: [] })).toEqual({
      ok: false,
      reason: "mentions missing",
    });
  });

  it("rejects a mention of someone else", () => {
    expect(
      filterInbound({
        ...base,
        chatId: "oc_dev",
        mentions: [{ openId: "ou_other", name: "别人" }],
      }),
    ).toEqual({ ok: false, reason: "bot is not mentioned" });
  });

  it("accepts this bot by open_id or display name", () => {
    expect(
      filterInbound({
        ...base,
        chatId: "oc_dev",
        mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
      }),
    ).toEqual({ ok: true });
    expect(
      filterInbound({
        ...base,
        botOpenId: "",
        chatId: "oc_dev",
        mentions: [{ name: "冯杨的吗喽" }],
      }),
    ).toEqual({ ok: true });
  });

  it("ignores the bot's own messages", () => {
    expect(
      filterInbound({
        ...base,
        chatId: "oc_dev",
        senderOpenId: "ou_bot",
        mentions: [{ openId: "ou_bot", name: "冯杨的吗喽" }],
      }),
    ).toEqual({ ok: false, reason: "sender is bot" });
  });
});
