import { describe, expect, it } from "vitest";

import { highlightFromChangeSet, canvasHighlightClass } from "./highlight";
import { layeredLayout, removeCycles } from "./layered-layout";

describe("分层布局", () => {
  it("按最长路径分层，层内居中", () => {
    const result = layeredLayout(
      [{ id: "s" }, { id: "a" }, { id: "b" }, { id: "e" }],
      [{ source: "s", target: "a" }, { source: "s", target: "b" }, { source: "a", target: "e" }, { source: "b", target: "e" }],
      { rankGap: 100, laneGap: 200, defaultWidth: 100 },
    );
    expect(result.ranks).toEqual({ s: 0, a: 1, b: 1, e: 2 });
    expect(result.positions.s!.y).toBe(0);
    expect(result.positions.a!.y).toBe(100);
    expect(result.positions.e!.y).toBe(200);
    // s 与 e 居中，a/b 左右并排
    expect(result.positions.s!.x).toBe(result.positions.e!.x);
    expect(Math.abs(result.positions.a!.x - result.positions.b!.x)).toBe(200);
  });

  it("有环时反向回边仍能分层", () => {
    const { reversed } = removeCycles(["a", "b", "c"], [{ source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" }]);
    expect(reversed).toEqual([{ source: "c", target: "a" }]);
    const result = layeredLayout([{ id: "a" }, { id: "b" }, { id: "c" }], [
      { source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" },
    ]);
    expect(result.ranks).toEqual({ a: 0, b: 1, c: 2 });
  });

  it("重心排序消除可避免的交叉", () => {
    // 上层 a1,a2；下层 b2 排在 b1 前面时 a1→b1、a2→b2 交叉
    const result = layeredLayout(
      [{ id: "a1" }, { id: "a2" }, { id: "b2" }, { id: "b1" }],
      [{ source: "a1", target: "b1" }, { source: "a2", target: "b2" }],
    );
    expect(result.crossings).toBe(0);
    expect(result.positions.a1!.x < result.positions.a2!.x).toBe(result.positions.b1!.x < result.positions.b2!.x);
  });

  it("pinned 节点不被重排，自动节点让开它的位置", () => {
    const pinnedPos = { x: -50, y: 110 };
    const result = layeredLayout(
      [
        { id: "s" },
        { id: "a", pinned: true, position: pinnedPos, width: 100 },
        { id: "b", width: 100 },
      ],
      [{ source: "s", target: "a" }, { source: "s", target: "b" }],
      { rankGap: 110, laneGap: 200, defaultWidth: 100 },
    );
    expect(result.positions.a).toEqual(pinnedPos);
    const b = result.positions.b!;
    const overlaps = b.x < pinnedPos.x + 100 && b.x + 100 > pinnedPos.x && b.y < pinnedPos.y + 64 && b.y + 64 > pinnedPos.y;
    expect(overlaps).toBe(false);
  });

  it("LR 方向交换坐标轴；未知端点与自环被忽略", () => {
    const result = layeredLayout([{ id: "a" }, { id: "b" }], [
      { source: "a", target: "b" }, { source: "a", target: "a" }, { source: "a", target: "ghost" },
    ], { direction: "LR", rankGap: 300 });
    expect(result.positions.b!.x).toBe(300);
    expect(result.positions.a!.x).toBe(0);
  });
});

describe("高亮", () => {
  it("由改动集生成三色高亮", () => {
    const map = highlightFromChangeSet({ created: ["n1"], changed: ["n2"], removed: ["n3"] });
    expect([...map]).toEqual([["n1", "created"], ["n2", "changed"], ["n3", "removed"]]);
    expect(canvasHighlightClass("created")).toBe("nf-canvas-hl nf-canvas-hl--created");
    expect(canvasHighlightClass(undefined)).toBe("");
  });
});
