import { describe, expect, it } from "vitest";

import type { AtlasSceneLabel, AtlasTier } from "./atlas-scene-model";
import { layoutAtlasLabels } from "./label-collision";

const project = (u: number, v: number) => ({ x: u * 800, y: v * 600 });

/** 确定性伪随机数生成器（Mulberry32） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  const aLeft = a.x - a.width / 2;
  const aRight = a.x + a.width / 2;
  const aTop = a.y - a.height;
  const aBottom = a.y;

  const bLeft = b.x - b.width / 2;
  const bRight = b.x + b.width / 2;
  const bTop = b.y - b.height;
  const bBottom = b.y;

  return !(aRight <= bLeft || aLeft >= bRight || aBottom <= bTop || aTop >= bBottom);
}

describe("label-collision", () => {
  it("同输入（及乱序输入）得到完全相同的确定性结果", () => {
    const labels: AtlasSceneLabel[] = [
      { id: "vil", text: "清坪村", tier: 3, priority: 3000, u: 0.5, v: 0.5, selected: false, hovered: false },
      { id: "cap", text: "天京", tier: 0, priority: 0, u: 0.5, v: 0.5, selected: false, hovered: false },
      { id: "far", text: "白鹿城", tier: 1, priority: 1000, u: 0.2, v: 0.2, selected: false, hovered: false },
    ];

    const first = layoutAtlasLabels(labels, { width: 800, height: 600, project });
    const second = layoutAtlasLabels([...labels].reverse(), { width: 800, height: 600, project });

    expect(first.placed.map((p) => p.id)).toEqual(["cap", "far"]);
    expect(first.hiddenCount).toBe(1);
    expect(second.placed).toEqual(first.placed);
    expect(second.hiddenCount).toBe(first.hiddenCount);
  });

  it("120 个固定种子随机标签避让后，所有 placed 标签两两矩形不重叠", () => {
    const rand = mulberry32(20261220);
    const labels: AtlasSceneLabel[] = [];
    for (let i = 0; i < 120; i++) {
      const tier = Math.floor(rand() * 4) as AtlasTier;
      labels.push({
        id: `loc-${i}`,
        text: `地名${i}`,
        tier,
        priority: tier * 1000 + Math.floor(rand() * 500),
        u: rand(),
        v: rand(),
        selected: false,
        hovered: false,
      });
    }

    const res = layoutAtlasLabels(labels, { width: 800, height: 600, project });
    expect(res.placed.length + res.hiddenCount).toBe(labels.length);
    expect(res.placed.length).toBeGreaterThan(0);

    for (let i = 0; i < res.placed.length; i++) {
      for (let j = i + 1; j < res.placed.length; j++) {
        expect(rectsOverlap(res.placed[i]!, res.placed[j]!)).toBe(false);
      }
    }
  });

  it("屏幕外标签被隐藏并计入 hiddenCount", () => {
    const labels: AtlasSceneLabel[] = [
      { id: "in", text: "城内", tier: 0, priority: 0, u: 0.5, v: 0.5, selected: false, hovered: false },
      { id: "out-r", text: "极东", tier: 0, priority: 0, u: 1.5, v: 0.5, selected: false, hovered: false },
      { id: "out-t", text: "极北", tier: 0, priority: 0, u: 0.5, v: -0.5, selected: false, hovered: false },
    ];

    const res = layoutAtlasLabels(labels, { width: 800, height: 600, project });
    expect(res.placed.map((p) => p.id)).toEqual(["in"]);
    expect(res.hiddenCount).toBe(2);
  });

  it("受 maxLabels 截断，超出部分计入 hiddenCount", () => {
    const labels: AtlasSceneLabel[] = [
      { id: "a", text: "甲", tier: 0, priority: 0, u: 0.2, v: 0.2, selected: false, hovered: false },
      { id: "b", text: "乙", tier: 0, priority: 1, u: 0.5, v: 0.2, selected: false, hovered: false },
      { id: "c", text: "丙", tier: 0, priority: 2, u: 0.8, v: 0.2, selected: false, hovered: false },
    ];

    const res = layoutAtlasLabels(labels, { width: 800, height: 600, project, maxLabels: 2 });
    expect(res.placed.map((p) => p.id)).toEqual(["a", "b"]);
    expect(res.hiddenCount).toBe(1);
  });

  it("选中/悬停的低等级标签优先于重叠的高等级标签", () => {
    const labels: AtlasSceneLabel[] = [
      { id: "cap", text: "天京", tier: 0, priority: 0, u: 0.5, v: 0.5, selected: false, hovered: false },
      { id: "vil-sel", text: "清坪村", tier: 3, priority: 3000, u: 0.5, v: 0.5, selected: true, hovered: false },
      { id: "city", text: "东城", tier: 1, priority: 1000, u: 0.2, v: 0.2, selected: false, hovered: false },
      { id: "vil-hov", text: "南坞", tier: 3, priority: 3000, u: 0.2, v: 0.2, selected: false, hovered: true },
    ];

    const res = layoutAtlasLabels(labels, { width: 800, height: 600, project });
    expect(res.placed.map((p) => p.id)).toEqual(["vil-hov", "vil-sel"]);
    expect(res.hiddenCount).toBe(2);
  });
});
