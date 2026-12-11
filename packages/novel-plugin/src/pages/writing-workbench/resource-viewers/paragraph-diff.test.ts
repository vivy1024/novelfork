import { describe, expect, it } from "vitest";
import { applyParagraphDiffHunks, computeParagraphDiffHunks } from "./paragraph-diff";

describe("章节段落 Diff", () => {
  it("相同段落折叠为上下文，独立变更可混合采纳", () => {
    const original = "甲。\n\n原句一。\n中间不动。\n原句二。\n章末。";
    const revised = "甲。\n\n改句一。\n中间不动。\n改句二。\n章末。";
    const hunks = computeParagraphDiffHunks(original, revised);
    expect(hunks).toEqual([
      { id: "hunk-1", originalStart: 2, originalLines: ["原句一。"], revisedLines: ["改句一。"] },
      { id: "hunk-2", originalStart: 4, originalLines: ["原句二。"], revisedLines: ["改句二。"] },
    ]);
    expect(applyParagraphDiffHunks(original, hunks, (id) => id === "hunk-1")).toBe("甲。\n\n改句一。\n中间不动。\n原句二。\n章末。");
    expect(applyParagraphDiffHunks(original, hunks, () => false)).toBe(original);
    expect(applyParagraphDiffHunks(original, hunks, () => true)).toBe(revised);
  });

  it.each([
    ["甲\n\n乙\n丙\n", "序\n甲\n\n丙\n丁\n"],
    ["", "　　从零写起。"],
    ["删掉全段。", ""],
    ["风吹。\n回声。\n风吹。", "风吹。\n风吹。\n回响。"],
  ])("全采纳可无损重建候选：%j → %j", (original, revised) => {
    const hunks = computeParagraphDiffHunks(original, revised);
    expect(applyParagraphDiffHunks(original, hunks, () => true)).toBe(revised);
  });

  it("相同文本不产生变更，兼容换行符", () => {
    expect(computeParagraphDiffHunks("甲\r\n乙", "甲\n乙")).toEqual([]);
  });
});
