import { describe, expect, it } from "vitest";

import { chunkText, extractPlainText, feishuUuid } from "../src/feishu/text.js";

describe("feishu text", () => {
  it("strips mention placeholders and reads post bodies", () => {
    expect(extractPlainText("text", JSON.stringify({ text: "@_user_1 请看 #830" }))).toBe(
      "请看 #830",
    );
    const post = {
      title: "构建",
      content: [
        [
          { tag: "at", user_name: "吗喽" },
          { tag: "text", text: " 看 " },
          { tag: "a", text: "issue", href: "https://github.com/mimironhz/issues/issues/830" },
        ],
      ],
    };
    expect(extractPlainText("post", JSON.stringify(post))).toContain("830");
    expect(extractPlainText("post", JSON.stringify(post))).toContain("构建");
  });

  it("chunks by unicode scalar and keeps reply uuids short", () => {
    expect(chunkText("你好世界", 2)).toEqual(["你好", "世界"]);
    expect(feishuUuid("confirm:om_1")).toHaveLength(32);
  });
});
