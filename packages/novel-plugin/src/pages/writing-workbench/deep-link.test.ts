import { describe, expect, it } from "vitest";

import { formatWorkbenchDeepLinkId, parseWorkbenchDeepLinkId, resolveWorkbenchDeepLink } from "./deep-link";

describe("parseWorkbenchDeepLinkId", () => {
  it("解析全部九类深链目标", () => {
    expect(parseWorkbenchDeepLinkId("chapter:12")).toEqual({ type: "chapter", chapterNumber: 12 });
    expect(parseWorkbenchDeepLinkId("world-map:entry-1")).toEqual({ type: "world-map", entryId: "entry-1" });
    expect(parseWorkbenchDeepLinkId("jingwei-entry:abc")).toEqual({ type: "jingwei-entry", entryId: "abc" });
    expect(parseWorkbenchDeepLinkId("outline-volume:2")).toEqual({ type: "outline-volume", volumeIndex: 2 });
    expect(parseWorkbenchDeepLinkId("outline-volume")).toEqual({ type: "outline-volume" });
    expect(parseWorkbenchDeepLinkId("foreshadow:hook-1")).toEqual({ type: "foreshadow", entryId: "hook-1" });
    expect(parseWorkbenchDeepLinkId("foreshadow")).toEqual({ type: "foreshadow" });
    expect(parseWorkbenchDeepLinkId("memory-chapter:7")).toEqual({ type: "memory-chapter", chapterNumber: 7 });
    expect(parseWorkbenchDeepLinkId("style-preset")).toEqual({ type: "style-preset" });
    expect(parseWorkbenchDeepLinkId("mechanism")).toEqual({ type: "mechanism" });
    expect(parseWorkbenchDeepLinkId("dissect-doc:拆文库/小说/书/报告.md")).toEqual({ type: "dissect-doc", path: "拆文库/小说/书/报告.md" });
  });

  it("非法输入与未知目标返回 null", () => {
    expect(parseWorkbenchDeepLinkId("")).toBeNull();
    expect(parseWorkbenchDeepLinkId(undefined)).toBeNull();
    expect(parseWorkbenchDeepLinkId("chapter:0")).toBeNull();
    expect(parseWorkbenchDeepLinkId("chapter:abc")).toBeNull();
    expect(parseWorkbenchDeepLinkId("unknown:1")).toBeNull();
    expect(parseWorkbenchDeepLinkId("world-map:")).toBeNull();
  });

  it("format 与 parse 往返一致", () => {
    for (const target of [
      { type: "chapter", chapterNumber: 3 },
      { type: "jingwei-entry", entryId: "e1" },
      { type: "foreshadow", entryId: "h1" },
      { type: "memory-chapter", chapterNumber: 9 },
      { type: "style-preset" },
    ] as const) {
      expect(parseWorkbenchDeepLinkId(formatWorkbenchDeepLinkId(target))).toEqual(target);
    }
  });
});

describe("resolveWorkbenchDeepLink", () => {
  it("id 字符串与结构化 metadata.target 都能解析", () => {
    expect(resolveWorkbenchDeepLink({ kind: "workbench-deep-link", id: "chapter:5" })).toEqual({ target: { type: "chapter", chapterNumber: 5 } });
    expect(resolveWorkbenchDeepLink({
      kind: "workbench-deep-link",
      id: "x",
      metadata: { target: { type: "jingwei-entry", entryId: "abc" }, label: "查看设定" },
    })).toEqual({ target: { type: "jingwei-entry", entryId: "abc" }, label: "查看设定" });
  });

  it("非 deep-link artifact 与坏数据返回 null", () => {
    expect(resolveWorkbenchDeepLink(null)).toBeNull();
    expect(resolveWorkbenchDeepLink({ kind: "chapter", id: "chapter:5" })).toBeNull();
    expect(resolveWorkbenchDeepLink({ kind: "workbench-deep-link", id: "unknown:1" })).toBeNull();
  });
});

describe("workflow-proposal 深链", () => {
  it("字符串与结构化两种形态都解析为打开工作流提议差异审阅，格式化可往返", () => {
    expect(parseWorkbenchDeepLinkId("workflow-proposal:fanqie")).toEqual({ type: "workflow-proposal", recipeId: "fanqie" });
    expect(formatWorkbenchDeepLinkId({ type: "workflow-proposal", recipeId: "fanqie" })).toBe("workflow-proposal:fanqie");
    expect(resolveWorkbenchDeepLink({
      kind: "workbench-deep-link",
      id: "workflow-proposal:fanqie",
      metadata: { label: "打开差异预览", target: { type: "workflow-proposal", recipeId: "fanqie" } },
    })).toEqual({ target: { type: "workflow-proposal", recipeId: "fanqie" }, label: "打开差异预览" });
  });
});
