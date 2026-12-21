import { describe, expect, it } from "vitest";

import type { AtlasSceneLocation } from "./atlas-scene-model";
import {
  computeLodZoom,
  filterTracksByChapter,
  iconAlphaFor,
  iconFrameFor,
  lodOverridesFor,
  pickNearestLocation,
  routeMinScaleFor,
} from "./atlas-view-model";

function loc(id: string, u: number, v: number, extra: Partial<AtlasSceneLocation> = {}): AtlasSceneLocation {
  return {
    id, name: id, kind: "city", tier: 1, tierName: "城", u, v, childMapCount: 0,
    selected: false, hovered: false, dimmed: false, inferred: false, ...extra,
  };
}

describe("Phaser 只读视图纯逻辑", () => {
  it("LOD 缩放按密度换算：地点越少越早显示低等级", () => {
    const dense = computeLodZoom(1, 1600, 5000);
    const sparse = computeLodZoom(1, 1600, 500);
    expect(sparse).toBeGreaterThan(dense);
    expect(lodOverridesFor(50)?.iconShowZoom).toEqual([0, 0, 0, 0]);
    expect(lodOverridesFor(5000)).toBeUndefined();
    expect(routeMinScaleFor(50, 1600)).toEqual([0, 0, 0]);
    const [a, b, c] = routeMinScaleFor(5000, 1600);
    expect(a).toBe(0);
    expect(b).toBeLessThan(c);
  });

  it("拾取半径内最近的可见地点", () => {
    const visible = [loc("a", 0.5, 0.5), loc("b", 0.52, 0.5)];
    expect(pickNearestLocation(visible, 830, 400, 20, 1600, 800)?.id).toBe("b");
    expect(pickNearestLocation(visible, 100, 100, 20, 1600, 800)).toBeNull();
  });

  it("时间轴只保留截至本章的足迹，全书规划不过滤", () => {
    const tracks = [{
      characterName: "林",
      points: [1, 4, 9].map((n) => ({ locationId: `l${n}`, chapterNumber: n, u: 0, v: 0 })),
    }, { characterName: "后来者", points: [{ locationId: "x", chapterNumber: 20, u: 0, v: 0 }] }];
    const at5 = filterTracksByChapter(tracks, 5);
    expect(at5).toHaveLength(1);
    expect(at5[0]!.points.map((p) => p.chapterNumber)).toEqual([1, 4]);
    expect(filterTracksByChapter(tracks, null)).toHaveLength(2);
  });

  it("推断地点用独立图标帧，传闻与弱化降低透明度", () => {
    expect(iconFrameFor({ tier: 2, inferred: true })).toBe("t2i");
    expect(iconFrameFor({ tier: 0, inferred: false })).toBe("t0");
    expect(iconAlphaFor({ dimmed: false, disclosureState: "rumored" })).toBeCloseTo(0.55);
    expect(iconAlphaFor({ dimmed: true, disclosureState: "revealed" })).toBeCloseTo(0.35);
  });
});
