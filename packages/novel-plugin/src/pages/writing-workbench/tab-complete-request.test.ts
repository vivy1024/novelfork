// @vitest-environment node
import { describe, expect, it } from "vitest";

import { buildTabCompleteRequestBody, TAB_COMPLETE_CONTEXT_CHARS, TAB_COMPLETE_MAX_TOKENS } from "./tab-complete-request";

describe("Tab 续写请求体", () => {
  it("按 /inline-write 的契约发 beforeText、chapterNumber 与 maxTokens，不再发后端不认的 context", () => {
    const body = buildTabCompleteRequestBody("雨还在下。她停在门前，", 11, 7);
    expect(body).toEqual({ mode: "continuation", beforeText: "雨还在下。她停在门前，", chapterNumber: 7, maxTokens: TAB_COMPLETE_MAX_TOKENS });
    expect(body).not.toHaveProperty("context");
  });

  it("只取光标前的前文，最多 500 字", () => {
    const content = `${"甲".repeat(TAB_COMPLETE_CONTEXT_CHARS + 20)}乙丙`;
    const body = buildTabCompleteRequestBody(content, TAB_COMPLETE_CONTEXT_CHARS + 20, 3);
    expect(body.beforeText).toHaveLength(TAB_COMPLETE_CONTEXT_CHARS);
    expect(body.beforeText).not.toContain("乙");
  });

  it("没有章号时不发 chapterNumber，让后端用自己的默认值", () => {
    expect(buildTabCompleteRequestBody("abc", 3, undefined)).not.toHaveProperty("chapterNumber");
    expect(buildTabCompleteRequestBody("abc", 3, 0)).not.toHaveProperty("chapterNumber");
  });
});
