/**
 * toTabKind 映射表全量核对。
 *
 * 侧栏所有可点击的 entry kind 都必须命中一个确定的 tab 图标分类。
 * （旧版 toTabView「按节点类型归属工作区」已随内层侧栏下线删除：
 * 标签统一落在「点开它的工作区」，由分区同步效果决定 activeView。）
 * 这里 pins 住整张表，防止新增资源类型时静默落进 default 分支而用错图标。
 */
import { describe, expect, it } from "vitest";

import type { WorkbenchResourceNode } from "../useWorkbenchResources";
import { toTabKind } from "./IdeWorkbench";

const capabilities = { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false };

function node(kind: WorkbenchResourceNode["kind"], metadata?: Record<string, unknown>): WorkbenchResourceNode {
  return { id: `test:${kind}`, kind, title: kind, capabilities, metadata };
}

describe("toTabKind：每种入口节点的 tab 图标分类", () => {
  it.each([
    ["角色卡/世界录条目", node("jingwei-entry"), "jingwei-entry"],
    ["经纬分区", node("jingwei-section"), "jingwei-entry"],
    ["经纬入口", node("jingwei"), "jingwei-entry"],
    ["故事画布（story-progression）", node("story-progression"), "story-map"],
    ["工作流", node("file", { isWorkflowRun: true }), "tool"],
    ["章后事实", node("file", { isNarrativeMemoryEntry: true }), "memory-entry"],
    ["分析工具节点", node("tool"), "tool"],
    ["章节", node("chapter"), "chapter"],
    ["大纲文档", node("story"), "file"],
    ["叙事线快照", node("narrative-line"), "story-map"],
    ["文件", node("file", { isFile: true }), "file"],
  ] as const)("%s → %s", (_label, n, kind) => {
    expect(toTabKind(n)).toBe(kind);
  });

  it("章后事实优先识别为 memory-entry 而不是 file（metadata 先于 kind）", () => {
    expect(toTabKind(node("file", { isFile: true, isNarrativeMemoryEntry: true }))).toBe("memory-entry");
  });
});
