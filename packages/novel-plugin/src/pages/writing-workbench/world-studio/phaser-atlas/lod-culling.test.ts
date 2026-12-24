import { describe, expect, it } from "vitest";

import type { AtlasSceneModel } from "./atlas-scene-model";
import { cullAtlasScene, DEFAULT_LOD_THRESHOLDS } from "./lod-culling";

const sampleModel: AtlasSceneModel = {
  mapId: "m1",
  perspectiveMode: "author",
  locations: [
    { id: "cap", name: "京城", kind: "capital", tier: 0, tierName: "都城", u: 0.5, v: 0.5, childMapCount: 0, selected: false, hovered: false, dimmed: false },
    { id: "city", name: "东城", kind: "city", tier: 1, tierName: "城池", u: 0.52, v: 0.5, childMapCount: 0, selected: false, hovered: false, dimmed: false },
    { id: "town", name: "青云宗", kind: "sect", tier: 2, tierName: "宗门/组织", u: 0.54, v: 0.5, childMapCount: 0, selected: false, hovered: false, dimmed: false },
    { id: "vil", name: "山村", kind: "wilderness", tier: 3, tierName: "荒野", u: 0.56, v: 0.5, childMapCount: 0, selected: false, hovered: false, dimmed: false },
    { id: "vil-sel", name: "选中村", kind: "wilderness", tier: 3, tierName: "荒野", u: 0.5, v: 0.52, childMapCount: 0, selected: true, hovered: false, dimmed: false },
    { id: "edge-in", name: "留白内", kind: "capital", tier: 0, tierName: "都城", u: 0.71, v: 0.5, childMapCount: 0, selected: false, hovered: false, dimmed: false },
    { id: "out", name: "域外", kind: "capital", tier: 0, tierName: "都城", u: 0.95, v: 0.95, childMapCount: 0, selected: false, hovered: false, dimmed: false },
  ],
  labels: [
    { id: "cap", text: "京城", tier: 0, priority: 0, u: 0.5, v: 0.5, selected: false, hovered: false },
    { id: "city", text: "东城", tier: 1, priority: 1000, u: 0.52, v: 0.5, selected: false, hovered: false },
    { id: "town", text: "青云宗", tier: 2, priority: 2000, u: 0.54, v: 0.5, selected: false, hovered: false },
    { id: "vil", text: "山村", tier: 3, priority: 3000, u: 0.56, v: 0.5, selected: false, hovered: false },
  ],
  routes: [
    { id: "r0", fromLocationId: "cap", toLocationId: "city", terrain: "road", tier: 0, dashed: false, bidirectional: true, points: [{ u: 0.5, v: 0.5 }, { u: 0.52, v: 0.5 }], selected: false, hovered: false, highlighted: false },
    { id: "r1", fromLocationId: "cap", toLocationId: "town", terrain: "sea", tier: 1, dashed: true, bidirectional: true, points: [{ u: 0.5, v: 0.5 }, { u: 0.54, v: 0.5 }], selected: false, hovered: false, highlighted: false },
    { id: "r2", fromLocationId: "cap", toLocationId: "vil", terrain: "secret", tier: 2, dashed: true, bidirectional: true, points: [{ u: 0.5, v: 0.5 }, { u: 0.56, v: 0.5 }], selected: false, hovered: false, highlighted: false },
  ],
  regions: [],
  regionLabels: [],
  tracks: [],
};

const baseView = { minU: 0.3, minV: 0.3, maxU: 0.7, maxV: 0.7 };

describe("lod-culling", () => {
  it("远景只显示高等级地点/标签/路线，选中地点在任何缩放下都保留", () => {
    const res = cullAtlasScene(sampleModel, { ...baseView, zoom: 0.01 });
    expect(res.locations.map((l) => l.id)).toEqual(["cap", "vil-sel", "edge-in"]);
    expect(res.labels.map((l) => l.id)).toEqual(["cap"]);
    expect(res.routes.map((r) => r.id)).toEqual(["r0"]);
  });

  it("视野边缘留白内的地点保留，超出留白的视野外地点被裁掉", () => {
    const res = cullAtlasScene(sampleModel, { ...baseView, zoom: 0.01 });
    // maxU=0.7, marginU=0.02 => 0.71 保留，0.95 裁掉
    expect(res.locations.map((l) => l.id)).toContain("edge-in");
    expect(res.locations.map((l) => l.id)).not.toContain("out");
  });

  it("地点图标缩放阈值边界（低于隐藏，恰在阈值上显示）", () => {
    const [, zCity, zTown, zVil] = DEFAULT_LOD_THRESHOLDS.iconShowZoom;

    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zCity - 0.001 }).locations.map((l) => l.id)).not.toContain("city");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zCity }).locations.map((l) => l.id)).toContain("city");

    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zTown - 0.001 }).locations.map((l) => l.id)).not.toContain("town");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zTown }).locations.map((l) => l.id)).toContain("town");

    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zVil - 0.001 }).locations.map((l) => l.id)).not.toContain("vil");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: zVil }).locations.map((l) => l.id)).toContain("vil");
  });

  it("标签与路线缩放阈值边界（低于隐藏，恰在阈值上显示）", () => {
    const [, lzCity, lzTown, lzVil] = DEFAULT_LOD_THRESHOLDS.labelShowZoom;
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzCity - 0.001 }).labels.map((l) => l.id)).not.toContain("city");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzCity }).labels.map((l) => l.id)).toContain("city");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzTown - 0.001 }).labels.map((l) => l.id)).not.toContain("town");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzTown }).labels.map((l) => l.id)).toContain("town");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzVil - 0.001 }).labels.map((l) => l.id)).not.toContain("vil");
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: lzVil }).labels.map((l) => l.id)).toContain("vil");

    const [, rz1, rz2] = DEFAULT_LOD_THRESHOLDS.routeShowZoom;
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: rz1 - 0.001 }).routes.map((r) => r.id)).toEqual(["r0"]);
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: rz1 }).routes.map((r) => r.id)).toEqual(["r0", "r1"]);
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: rz2 - 0.001 }).routes.map((r) => r.id)).toEqual(["r0", "r1"]);
    expect(cullAtlasScene(sampleModel, { ...baseView, zoom: rz2 }).routes.map((r) => r.id)).toEqual(["r0", "r1", "r2"]);
  });
});
