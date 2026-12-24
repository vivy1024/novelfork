import { describe, expect, it } from "vitest";
import { layoutRegionArcs } from "./atlas-region-labels";

const label = { id: "region:r", text: "中原大地", u: 0.5, v: 0.5, spanU: 0.18 };
const layout = (zoom: number) => layoutRegionArcs([label], 1000, 800, zoom);

describe("地形图地域弧形名", () => {
  it("沿用旧图两端都包含的缩放区间", () => {
    for (const z of [0.25, 0.8, 1.5, 2.2]) expect(layout(z).map(r => r.id)).toEqual([label.id]);
    for (const z of [0.2499, 2.2001, 4]) expect(layout(z)).toEqual([]);
  });

  it("字形以区域中心左右对称、沿弧上拱并切向旋转", () => {
    const run = layout(1)[0]!;
    const g = run.glyphs;
    expect(g.map(x => x.char).join("")).toBe(label.text);
    expect(g.map(x => x.x)).toEqual(g.map(x => x.x).sort((a, b) => a - b));
    expect(g[0]!.x + g[3]!.x).toBeCloseTo(1000);
    expect(g[0]!.y).toBeCloseTo(g[3]!.y);
    expect(g[0]!.y).toBeGreaterThan(g[1]!.y);
    expect(g[0]!.angle).toBeLessThan(0);
    expect(g[3]!.angle).toBeCloseTo(-g[0]!.angle);
  });

  it("地域名相撞时沿用旧图的稳定首项优先规则", () => {
    const overlaps = layoutRegionArcs([label, { ...label, id: "region:other", text: "邻域" }], 1000, 800, 1);
    expect(overlaps.map(r => r.id)).toEqual([label.id]);
  });
});
