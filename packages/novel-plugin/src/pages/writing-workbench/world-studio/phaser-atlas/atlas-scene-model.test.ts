import { describe, expect, it } from "vitest";

import type { MapNode, WorldAtlasDocument, WorldProjectionResult } from "../world-map-client-types";
import { projectionFog, projectionTrackLabels } from "./atlas-projection-overlay";
import {
  buildAtlasSceneModel,
  DASHED_TERRAINS,
  deriveLocationTier,
  deriveRouteTier,
} from "./atlas-scene-model";

const mapRoot: MapNode = {
  id: "map-root",
  name: "主大陆",
  scaleTier: "continent",
  kind: "terrain-2d",
  frame: { kind: "2d", width: 1000, height: 800, northUp: true },
  versions: [],
};

const baseDoc: WorldAtlasDocument = {
  schemaVersion: 2,
  scale: { unit: "km", pixelsPerUnit: 1 },
  rootMapId: "map-root",
  maps: [
    mapRoot,
    {
      id: "map-child",
      name: "天京内城",
      parentMapId: "map-root",
      representsLocationId: "loc-cap",
      scaleTier: "city",
      kind: "sketch-2d",
      frame: { kind: "2d", width: 1000, height: 800, northUp: true },
      versions: [],
    },
  ],
  archivedMaps: [],
  regions: [],
  locations: [
    { id: "loc-cap", name: "天京", kind: "capital", placement: { mapId: "map-root", pos: { u: 0.2, v: 0.3 } } },
    { id: "loc-city", name: "青州", kind: "city", placement: { mapId: "map-root", pos: { u: 0.6, v: 0.4 } } },
    { id: "loc-sect", name: "青云宗", kind: "sect", placement: { mapId: "map-root", pos: { u: 0.8, v: 0.7 } } },
    { id: "loc-secret", name: "隐秘洞府", kind: "dungeon", placement: { mapId: "map-root", pos: { u: 1.4, v: -0.2 } } },
    { id: "loc-unplaced", name: "待定之地", kind: "wilderness" },
  ],
  edges: [
    { id: "e-road", fromLocationId: "loc-cap", toLocationId: "loc-city", distance: 100, terrain: "road", bidirectional: true },
    { id: "e-sea", fromLocationId: "loc-city", toLocationId: "loc-sect", distance: 80, terrain: "sea", bidirectional: false },
    { id: "e-secret", fromLocationId: "loc-sect", toLocationId: "loc-secret", distance: 50, terrain: "secret", bidirectional: true },
  ],
  factions: [{ id: "f-1", name: "大周", color: "#b3261e", controlledLocationIds: ["loc-cap"] }],
  zones: [
    {
      id: "z-1",
      factionId: "f-1",
      mapId: "map-root",
      label: "京畿",
      points: [
        { u: -0.1, v: 0.1 },
        { u: 0.4, v: 0.1 },
        { u: 0.4, v: 1.2 },
      ],
    },
    {
      id: "z-other-map",
      factionId: "f-1",
      mapId: "map-child",
      label: "别图",
      points: [
        { u: 0.1, v: 0.1 },
        { u: 0.2, v: 0.1 },
        { u: 0.2, v: 0.2 },
      ],
    },
    {
      id: "z-too-few",
      factionId: "f-1",
      mapId: "map-root",
      label: "残缺",
      points: [
        { u: 0.1, v: 0.1 },
        { u: 0.2, v: 0.2 },
      ],
    },
  ],
  characterPins: [
    { id: "p-3", characterName: "林惊羽", locationId: "loc-secret", chapterNumber: 5, source: "author" },
    { id: "p-2", characterName: "林惊羽", locationId: "loc-city", chapterNumber: 3, source: "author" },
    { id: "p-1", characterName: "林惊羽", locationId: "loc-cap", chapterNumber: 1, source: "author" },
  ],
  voyages: [],
  stages: [],
  annotations: {},
};

function visit(characterName: string, locationId: string, chapterNumber: number, staleSinceChapter?: number) {
  return { characterName, locationId, locationName: "仅作服务端显示", chapterNumber, staleSinceChapter, mapId: mapRoot.id,
    pos: { u: 0.2, v: 0.3 }, source: "narrative-memory" as const, evidenceText: "不应进入画布" };
}

function makeProjection(overrides: Partial<WorldProjectionResult> = {}): WorldProjectionResult {
  return {
    map: baseDoc,
    maxChapter: 9,
    asOfChapter: 6,
    characterTracks: { 林惊羽: [visit("林惊羽", "loc-sect", 4, 5), visit("林惊羽", "loc-cap", 1), visit("林惊羽", "loc-secret", 2)] },
    byMapId: {
      "map-root": {
        mapId: "map-root",
        exploration: "explored",
        childMaps: [{ childMapId: "map-child", representsLocationId: "loc-cap", exploration: "hidden" }],
      },
    },
    disclosure: {
      reader: {
        "loc-cap": { state: "revealed" },
        "loc-city": { state: "rumored" },
        "loc-sect": { state: "revealed" },
        "loc-secret": { state: "hidden" },
      },
      pov: {
        character: "林惊羽",
        byLocation: {
          "loc-cap": { state: "revealed" },
          "loc-city": { state: "rumored" },
          "loc-sect": { state: "revealed" },
          "loc-secret": { state: "hidden" },
        },
      },
    },
    ...overrides,
  } as unknown as WorldProjectionResult;
}

describe("atlas-scene-model", () => {
  it("地形区域标签只取本图切片与披露的交集，已裁掉、同域未知地点和别图地点都不影响名称与几何", () => {
    const doc: WorldAtlasDocument = { ...baseDoc,
      regions: [{ id: "r", name: "作者私名" }, { id: "foreign", name: "别图名", bounds: { x: 0, y: 0, width: 1, height: 1 } }],
      locations: [...baseDoc.locations.map(l => ({ ...l, regionId: "r" })),
        { id: "away", name: "别图", kind: "city", regionId: "foreign", placement: { mapId: "map-child", pos: { u: 0.1, v: 0.2 } } }],
    };
    const projected = { ...doc, regions: [{ id: "r", name: "中原大地" }, { id: "future", name: "尚未出现" }],
      locations: [...doc.locations, { ...doc.locations[0]!, id: "later", regionId: "future" }] };
    const args = { currentMap: mapRoot, projection: makeProjection({ map: projected }), perspectiveMode: "pov" as const,
      doc: { ...doc, locations: doc.locations.filter(l => l.id !== "loc-sect") } };
    const regions = buildAtlasSceneModel(args).regionLabels;
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ id: "region:r", text: "中原大地", u: 0.4, v: 0.35 });
    expect(regions[0]!.spanU).toBeCloseTo(0.4);
    expect(buildAtlasSceneModel({ ...args, projection: null }).regionLabels).toEqual([]);
    expect(buildAtlasSceneModel({ ...args, currentMap: { ...mapRoot, kind: "sketch-2d" } }).regionLabels).toEqual([]);
  });

  it("按 kind 推导缩放等级与真实中文显示名，虚线地形沿用 DASHED_TERRAINS 口径", () => {
    expect(deriveLocationTier("capital")).toBe(0);
    expect(deriveLocationTier("city")).toBe(1);
    expect(deriveLocationTier("sect")).toBe(2);
    expect(deriveLocationTier("wilderness")).toBe(3);

    expect(deriveRouteTier("road")).toBe(0);
    expect(deriveRouteTier("sea")).toBe(1);
    expect(deriveRouteTier("secret")).toBe(2);
    expect(DASHED_TERRAINS.has("sea")).toBe(true);
    expect(DASHED_TERRAINS.has("road")).toBe(false);

    const model = buildAtlasSceneModel({ doc: baseDoc, currentMap: mapRoot, projection: null, perspectiveMode: "author" });
    expect(model.locations.find((l) => l.id === "loc-sect")?.tierName).toBe("宗门/组织");
    expect(model.locations.find((l) => l.id === "loc-secret")?.tierName).toBe("秘境/险地");
  });

  it("作者视角不过滤隐藏地点、保留子地图入口并夹紧越界坐标", () => {
    const model = buildAtlasSceneModel({
      doc: baseDoc,
      currentMap: mapRoot,
      projection: makeProjection(),
      perspectiveMode: "author",
    });

    expect(model.locations.map((l) => l.id)).toContain("loc-secret");
    expect(model.routes.map((r) => r.id)).toContain("e-secret");
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapId).toBe("map-child");
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapCount).toBe(1);

    const secret = model.locations.find((l) => l.id === "loc-secret")!;
    expect(secret.u).toBe(1);
    expect(secret.v).toBe(0);
    expect(model.regions[0]?.points[0]?.u).toBe(0);
    expect(model.regions[0]?.points[2]?.v).toBe(1);
  });

  it("角色视角（pov）过滤隐藏地点、关联路线、轨迹点与隐藏子地图入口，并携带 disclosureState", () => {
    const model = buildAtlasSceneModel({
      doc: baseDoc,
      currentMap: mapRoot,
      projection: makeProjection(),
      perspectiveMode: "pov",
    });

    expect(model.locations.map((l) => l.id)).not.toContain("loc-secret");
    expect(model.labels.map((l) => l.id)).not.toContain("loc-secret");
    expect(model.routes.map((r) => r.id)).not.toContain("e-secret");
    expect(model.tracks[0]?.points.map((p) => p.locationId)).toEqual(["loc-cap", "loc-sect"]);
    expect(model.tracks[0]?.points.at(-1)).toMatchObject({ startsSegment: true, staleSinceChapter: 5 });
    expect(projectionTrackLabels(model.tracks, 0)[0]?.text).toBe("林惊羽 · 第4章 · 上次确认");
    expect(JSON.stringify(model)).not.toContain("不应进入画布");

    expect(model.locations.find((l) => l.id === "loc-cap")?.disclosureState).toBe("revealed");
    expect(model.locations.find((l) => l.id === "loc-city")?.disclosureState).toBe("rumored");
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapId).toBeUndefined();
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapCount).toBe(0);
  });

  it("读者与投影缺失的受限视角不读取任何手标或角色轨迹；无落位不穿雾", () => {
    const source = makeProjection();
    const projection = { ...source, disclosure: { reader: source.disclosure.reader },
      map: { ...baseDoc, locations: baseDoc.locations.map((loc) => loc.id === "loc-city" ? { ...loc, placement: undefined } : loc) } };
    const args = { doc: baseDoc, currentMap: mapRoot, perspectiveMode: "pov" as const };
    const reader = buildAtlasSceneModel({ ...args, projection });
    expect(reader.tracks).toEqual([]);
    expect(projectionFog(reader)).toEqual([{ u: 0.2, v: 0.3, radius: 185, rumored: false }, { u: 0.8, v: 0.7, radius: 145, rumored: false }]);
    const empty = buildAtlasSceneModel({ ...args, projection: null });
    expect([empty.regions, empty.locations, empty.routes, empty.tracks, projectionFog(empty)]).toEqual([[], [], [], [], []]);
  });

  it("仅展示角色自己的已披露足迹；传闻圈不披露谁去过", () => {
    const projection = makeProjection({ characterTracks: {
      林惊羽: [visit("林惊羽", "loc-cap", 1), visit("林惊羽", "loc-city", 2), visit("林惊羽", "loc-sect", 5, 5)],
      他人: [visit("他人", "loc-cap", 3)],
    } });
    const model = buildAtlasSceneModel({ projection, doc: baseDoc, currentMap: mapRoot, perspectiveMode: "pov" });
    expect(model.tracks.map((track) => track.characterName)).toEqual(["林惊羽"]);
    expect(model.tracks[0]?.points.map((p) => p.locationId)).toEqual(["loc-cap", "loc-sect"]);
    expect(projectionTrackLabels(model.tracks, 0)[0]?.text).toContain("手标待复核");
    expect(projectionFog(model)).toContainEqual({ u: 0.6, v: 0.4, radius: 145, rumored: true });
  });

  it("作者从本章投影读取记忆足迹，不补回已被切片移除的地点、路线或未来失效标记", () => {
    const doc = { ...baseDoc, locations: baseDoc.locations.filter((loc) => loc.id !== "loc-secret"), edges: [], characterPins: [] };
    const args = { doc, currentMap: mapRoot, perspectiveMode: "author" as const, projection: makeProjection() };
    const model = buildAtlasSceneModel({ ...args, asOfChapter: 4 });
    expect(model.routes).toEqual([]);
    expect(projectionFog(model)).toBeNull();
    expect(model.tracks[0]?.points.map((p) => p.chapterNumber)).toEqual([1, 4]);
    expect(model.tracks[0]?.points.at(-1)?.staleSinceChapter).toBeUndefined();
    expect(buildAtlasSceneModel({ ...args, asOfChapter: 1 }).tracks[0]?.points).toHaveLength(1);
  });

  it("正确计算选中、悬停、高亮与 dimmed 状态", () => {
    const model = buildAtlasSceneModel({
      doc: baseDoc,
      currentMap: mapRoot,
      projection: null,
      perspectiveMode: "author",
      selection: { kind: "location", id: "loc-cap" },
      hoveredId: "loc-city",
      changeHighlights: new Map([["loc-sect", "created"]]),
    });

    expect(model.locations.find((l) => l.id === "loc-cap")?.dimmed).toBe(false);
    expect(model.locations.find((l) => l.id === "loc-city")?.dimmed).toBe(false);
    expect(model.locations.find((l) => l.id === "loc-sect")?.dimmed).toBe(false);
    expect(model.locations.find((l) => l.id === "loc-secret")?.dimmed).toBe(true);
  });

  it("区域按 mapId 过滤并丢弃少于 3 个顶点的多边形，轨迹按章节升序排列", () => {
    const model = buildAtlasSceneModel({
      doc: baseDoc,
      currentMap: mapRoot,
      projection: null,
      perspectiveMode: "author",
    });

    expect(model.regions.map((r) => r.id)).toEqual(["z-1"]);
    expect(model.regions[0]?.color).toBe("#b3261e");
    expect(model.tracks[0]?.points.map((p) => p.chapterNumber)).toEqual([1, 3, 5]);
  });
});
