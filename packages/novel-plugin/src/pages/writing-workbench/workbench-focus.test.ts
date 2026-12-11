import { describe, expect, it } from "vitest";

import { deriveWorkbenchActiveFocus, formatWorkbenchFocusCapsule, resolveZoneLabel } from "./workbench-focus";

describe("workbench-focus 分区中文名", () => {
  it("写作台当前分区标识都映射成中文名", () => {
    expect(resolveZoneLabel("write")).toBe("写章");
    expect(resolveZoneLabel("lore")).toBe("立书");
    expect(resolveZoneLabel("outline")).toBe("谋篇");
    expect(resolveZoneLabel("workflow")).toBe("流水线");
    expect(resolveZoneLabel("dissect")).toBe("养料");
    expect(resolveZoneLabel("settings")).toBe("本书设置");
    // 旧五步分区标识仍然认
    expect(resolveZoneLabel("03-writing")).toBe("执笔");
  });

  it("没登记的内部标识不原样露出", () => {
    expect(resolveZoneLabel("some-new-zone")).toBe("工作台");
    expect(resolveZoneLabel(undefined)).toBe("工作台");
    expect(resolveZoneLabel("  ")).toBe("工作台");
  });

  it("右栏胶囊「当前跟随」显示中文分区名，不显示 write", () => {
    const zoneOnly = deriveWorkbenchActiveFocus({ activeZone: "write" });
    expect(zoneOnly && formatWorkbenchFocusCapsule(zoneOnly)).toBe("写章");
    const chapter = deriveWorkbenchActiveFocus({ activeZone: "write", selectedNode: { id: "chapter:3", title: "第3章 雨夜", kind: "chapter" } });
    expect(chapter && formatWorkbenchFocusCapsule(chapter)).toBe("写章 · 第3章 雨夜");
  });

  it("选中节点没有标题时退回分区名，不显示内部 ID", () => {
    const focus = deriveWorkbenchActiveFocus({ activeZone: "lore", selectedNode: { id: "file-dir:story", kind: "group" } });
    expect(focus && formatWorkbenchFocusCapsule(focus)).toBe("立书");
  });
});
