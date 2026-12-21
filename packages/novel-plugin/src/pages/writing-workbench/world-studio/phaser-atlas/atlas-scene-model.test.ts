import { describe, expect, it } from "vitest";

import type { MapNode, WorldAtlasDocument, WorldProjectionResult } from "../world-map-client-types";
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

function makeProjection(overrides: Partial<WorldProjectionResult> = {}): WorldProjectionResult {
  return {
    map: baseDoc,
    byMapId: {
      "map-root": {
        mapId: "map-root",
        exploration: "explored",
        childMaps: [{ childMapId: "map-child", representsLocationId: "loc-cap", exploration: "hidden" }],
      },
    },
    disclosure: {
      reader: {
        "loc-cap": { state: "known" },
        "loc-city": { state: "rumored" },
        "loc-sect": { state: "known" },
        "loc-secret": { state: "hidden" },
      },
      pov: {
        character: "林惊羽",
        byLocation: {
          "loc-cap": { state: "known" },
          "loc-city": { state: "rumored" },
          "loc-sect": { state: "known" },
          "loc-secret": { state: "hidden" },
        },
      },
    },
    ...overrides,
  } as unknown as WorldProjectionResult;
}

describe("atlas-scene-model", () => {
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
    expect(model.tracks[0]?.points.map((p) => p.locationId)).toEqual(["loc-cap", "loc-city"]);

    expect(model.locations.find((l) => l.id === "loc-cap")?.disclosureState).toBe("known");
    expect(model.locations.find((l) => l.id === "loc-city")?.disclosureState).toBe("rumored");
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapId).toBeUndefined();
    expect(model.locations.find((l) => l.id === "loc-cap")?.childMapCount).toBe(0);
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
