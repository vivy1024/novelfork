/**
 * 世界地图持久化层测试（v2）：原子写、历史快照滚动、恢复、乐观并发、
 * v1→v2 读时迁移（备份永不删除）、经纬同步进托盘。
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectJingweiSyncCandidates,
  deleteMapNode,
  listWorldMapHistory,
  loadWorldMap,
  rebuildMapLayer,
  restoreArchivedMap,
  restoreWorldMapFromHistory,
  saveWorldMap,
  syncLocationsAndFactionsFromJingwei,
  V1_MIGRATION_BACKUP_PREFIX,
  WorldMapError,
  WORLD_MAP_RELATIVE_PATH,
  wrapRootMapAbove,
} from "./store.js";
import {
  createEmptyWorldMap,
  DEFAULT_ROOT_MAP_ID,
  WORLD_ATLAS_SCHEMA_VERSION,
  WorldAtlasDocumentSchema,
  type WorldMapDocument,
} from "./types.js";

let tempDir: string;
let bookRoot: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-worldmap-store-${crypto.randomUUID()}`);
  bookRoot = join(tempDir, "book-1");
  await mkdir(bookRoot, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function makeMap(overrides: Partial<WorldMapDocument> = {}): WorldMapDocument {
  return {
    ...createEmptyWorldMap(),
    locations: [
      { id: "loc-a", name: "青云城", kind: "city", placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.3, v: 0.3 } } },
      { id: "loc-b", name: "白帝城", kind: "capital", placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.6, v: 0.5 } } },
    ],
    ...overrides,
  };
}

describe("世界地图持久化（v2）", () => {
  it("无文件时返回带默认比例尺的空图册（schemaVersion=2，恰一张根图）", async () => {
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBeNull();
    expect(loaded.map.schemaVersion).toBe(WORLD_ATLAS_SCHEMA_VERSION);
    expect(loaded.map.schemaVersion).toBe(2);
    expect(loaded.map.scale.unit).toBe("km");
    expect(loaded.map.scale.travelSpeeds.walk).toBeGreaterThan(0);
    // v2：ship 航速无默认值——未设置时航程检查只提示不阻断。
    expect(loaded.map.scale.travelSpeeds.ship).toBeUndefined();
    expect(loaded.map.locations).toEqual([]);
    expect(loaded.map.maps).toHaveLength(1);
  });

  it("保存后可读回，内容一致且 revision 非空", async () => {
    const map = makeMap();
    const saved = await saveWorldMap(bookRoot, { map });
    expect(saved.revision).toMatch(/^[a-f0-9]{64}$/u);

    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBe(saved.revision);
    expect(loaded.map.locations.map((l) => l.name)).toEqual(["青云城", "白帝城"]);

    const raw = await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw).schemaVersion).toBe(2);
  });

  it("落点一致性由 schema 把关：父级与落点图失配时拒绝写盘", async () => {
    const map = makeMap();
    // 给青云城编一个子地点，但把它错落到根图（根图不代表青云城）。
    const child = {
      id: "loc-child",
      name: "青云东巷",
      kind: "custom" as const,
      parentLocationId: "loc-a",
      placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.4, v: 0.4 } },
    };
    await expect(saveWorldMap(bookRoot, {
      map: { ...map, locations: [...map.locations, child] },
    })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    expect((await loadWorldMap(bookRoot)).revision).toBeNull();
  });

  it("覆盖写入前旧版本进入历史快照，滚动保留最近 10 份", async () => {
    await saveWorldMap(bookRoot, { map: makeMap() });
    for (let i = 0; i < 12; i += 1) {
      await saveWorldMap(bookRoot, {
        map: makeMap({ locations: [{ id: "loc-a", name: `第${i}版`, kind: "city" }] }),
      });
    }
    const history = await listWorldMapHistory(bookRoot);
    expect(history.length).toBe(10);
    expect(history[0]!.locationCount).toBe(1);
    expect(history[0]!.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  });

  it("从历史快照恢复后内容回滚，且恢复动作本身也生成新快照", async () => {
    const v1 = await saveWorldMap(bookRoot, {
      map: makeMap({ locations: [{ id: "loc-a", name: "旧版地名", kind: "city" }] }),
    });
    await saveWorldMap(bookRoot, {
      map: makeMap({ locations: [{ id: "loc-a", name: "新版地名", kind: "city" }] }),
    });
    const history = await listWorldMapHistory(bookRoot);
    expect(history.length).toBe(1);

    const restored = await restoreWorldMapFromHistory(bookRoot, history[0]!.id);
    expect(restored.map.locations[0]!.name).toBe("旧版地名");
    const afterHistory = await listWorldMapHistory(bookRoot);
    expect(afterHistory.length).toBe(2);
    expect(restored.revision).toBe(v1.revision);
  });

  it("恢复到不存在或非法的快照报对应错误", async () => {
    await expect(restoreWorldMapFromHistory(bookRoot, "../../etc/passwd")).rejects.toMatchObject({
      code: "WORLD_MAP_INVALID_INPUT",
    });
    await expect(restoreWorldMapFromHistory(bookRoot, "nonexistent")).rejects.toMatchObject({
      code: "WORLD_MAP_NOT_FOUND",
    });
  });

  it("expectedRevision 乐观并发：版本匹配放行，不匹配抛 409 对应错误", async () => {
    const saved = await saveWorldMap(bookRoot, { map: makeMap() });

    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: saved.revision,
      enforceRevision: true,
    })).resolves.toBeTruthy();

    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: "stale-revision",
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });

    await expect(saveWorldMap(bookRoot, {
      map: makeMap(),
      expectedRevision: null,
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_REVISION_CONFLICT" });
  });

  it("结构不合法的地图被拒绝且不写盘", async () => {
    await expect(saveWorldMap(bookRoot, {
      map: { schemaVersion: 2, locations: [] },
    })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.revision).toBeNull();
  });

  it("损坏文件报 WORLD_MAP_CORRUPTED 并带三段式解释", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "{not json", "utf8");
    const error = await loadWorldMap(bookRoot).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorldMapError);
    expect((error as WorldMapError).code).toBe("WORLD_MAP_CORRUPTED");
    expect((error as WorldMapError).explanation).toMatchObject({
      what: expect.any(String),
      why: expect.any(String),
      next: expect.any(String),
    });
  });

  it("H5：重复 id 的地图被拒绝且不写盘", async () => {
    const dup = makeMap();
    dup.locations.push({ id: "loc-a", name: "同名ID的另一座城", kind: "city" });
    await expect(saveWorldMap(bookRoot, { map: dup })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });
    expect((await loadWorldMap(bookRoot)).revision).toBeNull();
  });

  it("H5：悬空端点/引用与时间窗颠倒都被拒绝", async () => {
    const danglingEdge = makeMap();
    danglingEdge.edges.push({
      id: "e-ghost", fromLocationId: "loc-a", toLocationId: "loc-nowhere",
      bidirectional: true, distance: 10, terrain: "road",
    });
    await expect(saveWorldMap(bookRoot, { map: danglingEdge })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    const invertedWindow = makeMap();
    invertedWindow.edges.push({
      id: "e-ab", fromLocationId: "loc-a", toLocationId: "loc-b",
      bidirectional: true, distance: 10, terrain: "road",
      validFromChapter: 20, validUntilChapter: 5,
    });
    await expect(saveWorldMap(bookRoot, { map: invertedWindow })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    const danglingPin = makeMap();
    danglingPin.characterPins.push({
      id: "pin-1", characterName: "林舟", locationId: "loc-nowhere", chapterNumber: 1, source: "author",
    });
    await expect(saveWorldMap(bookRoot, { map: danglingPin })).rejects.toMatchObject({ code: "WORLD_MAP_INVALID_INPUT" });

    const valid = makeMap();
    valid.edges.push({
      id: "e-ab", fromLocationId: "loc-a", toLocationId: "loc-b",
      bidirectional: true, distance: 10, terrain: "road",
    });
    valid.characterPins.push({
      id: "pin-1", characterName: "林舟", locationId: "loc-a", chapterNumber: 1, source: "author",
    });
    await expect(saveWorldMap(bookRoot, { map: valid })).resolves.toBeTruthy();
  });
});

describe("v1→v2 读时迁移", () => {
  async function writeV1Fixture(): Promise<void> {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const v1 = {
      schemaVersion: 1,
      scale: { unit: "km", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
      basemap: { mode: "earth", style: "modern", fantasySeed: 42109, fantasyPreset: "nine-provinces", seaLevel: 0.46, showFactionTerritories: true, worldWidth: 2000, worldHeight: 1000 },
      regions: [],
      locations: [
        { id: "loc-bj", name: "北京", kind: "capital", x: 1666, y: 260, geo: { lat: 39.9042, lng: 116.4074 } },
      ],
      edges: [],
      factions: [],
      characterPins: [],
    };
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), JSON.stringify(v1, null, 2), "utf8");
  }

  it("earth 模式 v1 文档：地点全部进托盘，geo 收进 legacyGeo，磁盘原文不动", async () => {
    await writeV1Fixture();
    const rawBefore = await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8");

    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.map.schemaVersion).toBe(2);
    const bj = loaded.map.locations.find((l) => l.name === "北京")!;
    // earth 模式没有任何可信换算：全部进托盘。
    expect(bj.placement).toBeUndefined();
    // geo 收进 legacyGeo 作「建议坐标」供作者在星球上摆点。
    expect(bj.legacyGeo).toMatchObject({ lat: 39.9042, lng: 116.4074 });

    // 迁移只在内存挂载，磁盘原文（schemaVersion=1）不动。
    const rawAfter = await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8");
    expect(rawAfter).toBe(rawBefore);
    expect(JSON.parse(rawAfter).schemaVersion).toBe(1);
  });

  it("首次覆盖保存前完整备份 v1 原文，且该备份永不参与滚动删除", async () => {
    await writeV1Fixture();
    const loaded = await loadWorldMap(bookRoot);

    // 连续保存 12 次（滚动窗口 10 份）：v1 备份必须还在。
    let current = loaded.map;
    for (let i = 0; i < 12; i += 1) {
      const saved = await saveWorldMap(bookRoot, { map: { ...current, locations: [...current.locations] } });
      current = saved.map;
    }

    const historyDir = join(bookRoot, "story", ".history", "world-map");
    const files = await readdir(historyDir);
    const backupFiles = files.filter((name) => name.startsWith(V1_MIGRATION_BACKUP_PREFIX));
    expect(backupFiles.length).toBe(1);
    // 备份内容是 v1 原文。
    const backup = JSON.parse(await readFile(join(historyDir, backupFiles[0]!), "utf8"));
    expect(backup.schemaVersion).toBe(1);
    // 滚动窗口的 10 份普通快照不包括这份备份。
    const rolling = await listWorldMapHistory(bookRoot);
    expect(rolling.length).toBeLessThanOrEqual(10);
    expect(rolling.every((entry) => !entry.id.startsWith(V1_MIGRATION_BACKUP_PREFIX))).toBe(true);
    // 磁盘上现在已是 v2。
    expect(JSON.parse(await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8")).schemaVersion).toBe(2);
  });

  it("custom/free/fantasy 模式 v1 文档：x/y 归一进根图 placement", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const v1 = {
      schemaVersion: 1,
      scale: { unit: "km", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
      basemap: { mode: "fantasy", style: "ink", fantasySeed: 42109, fantasyPreset: "nine-provinces", seaLevel: 0.46, showFactionTerritories: true, worldWidth: 2000, worldHeight: 1000 },
      regions: [],
      locations: [
        { id: "loc-x", name: "青云城", kind: "city", x: 1000, y: 500 },
      ],
      edges: [],
      factions: [],
      characterPins: [],
    };
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), JSON.stringify(v1, null, 2), "utf8");

    const loaded = await loadWorldMap(bookRoot);
    const loc = loaded.map.locations[0]!;
    expect(loc.placement).toBeDefined();
    expect(loc.placement!.mapId).toBe(loaded.map.rootMapId);
    expect("u" in loc.placement!.pos).toBe(true);
    if ("u" in loc.placement!.pos) {
      expect(loc.placement!.pos.u).toBeCloseTo(0.5, 5);
      expect(loc.placement!.pos.v).toBeCloseTo(0.5, 5);
    }
  });

  it("v1 非根层子图历史版本无损迁移：location 作用域 layers 挂到新建子图，relativePin 落回子图", async () => {
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const v1 = {
      schemaVersion: 1,
      scale: { unit: "km", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
      basemap: { mode: "custom-image", style: "modern", customImageFile: "city.png", worldWidth: 2000, worldHeight: 1000 },
      regions: [],
      locations: [
        { id: "loc-city", name: "青云城", kind: "city", x: 1000, y: 500, submap: { frameWidth: 1000, frameHeight: 700, basemap: { mode: "custom-image", customImageFile: "alley.png" } } },
        { id: "loc-alley", name: "东巷", kind: "custom", x: 1100, y: 520, parentLocationId: "loc-city", relativePin: { x: 0.3, y: 0.4 } },
      ],
      edges: [],
      factions: [],
      characterPins: [],
      layers: {
        root: { versions: [{ versionId: "v-root-1", assetId: "ma_upload_1234abcd", label: "根图版本", createdAt: 1, createdBy: "ai" }], activeVersionId: "v-root-1" },
        "loc-city": { versions: [{ versionId: "v-sub-1", assetId: "ma_upload_abcd1234", label: "子图版本", createdAt: 2, createdBy: "author" }], activeVersionId: "v-sub-1" },
      },
    };
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), JSON.stringify(v1, null, 2), "utf8");

    const loaded = await loadWorldMap(bookRoot);
    // 子图被迁出来，representsLocationId 指向父地点，历史版本原样挂上。
    const childMap = loaded.map.maps.find((m) => m.representsLocationId === "loc-city");
    expect(childMap).toBeDefined();
    expect(childMap!.parentMapId).toBe(loaded.map.rootMapId);
    expect(childMap!.versions).toHaveLength(1);
    expect(childMap!.versions[0]!.assetId).toBe("ma_upload_abcd1234");
    expect(childMap!.activeVersionId).toBe("v-sub-1");
    // 根图版本也保留。
    const rootMap = loaded.map.maps.find((m) => m.id === loaded.map.rootMapId)!;
    expect(rootMap.versions).toHaveLength(1);
    // 带 relativePin 的子地点落回子图（落点一致性成立），不进托盘。
    const alley = loaded.map.locations.find((l) => l.id === "loc-alley")!;
    expect(alley.placement?.mapId).toBe(childMap!.id);
    expect(alley.placement && "u" in alley.placement.pos ? alley.placement.pos.u : 0).toBeCloseTo(0.3, 5);
    // deprecated layers 镜像字段仍原样保留。
    expect(loaded.map.layers?.["loc-city"]?.versions).toHaveLength(1);
  });
});

describe("树操作：wrapRootMapAbove / deleteMapNode / rebuildMapLayer / restoreArchivedMap", () => {
  it("wrapRootMapAbove 在最顶层上方补一层，原根图与子图关系保留", () => {
    const doc = makeMap();
    const withEarth: WorldMapDocument = {
      ...doc,
      locations: [...doc.locations, { id: "loc-earth", name: "地球", kind: "landmark" }],
    };
    const wrapped = wrapRootMapAbove(withEarth, { name: "太阳系", scaleTier: "star-system", kind: "star-map-3d" });
    expect(wrapped.rootMapId).not.toBe(DEFAULT_ROOT_MAP_ID);
    expect(wrapped.maps).toHaveLength(2);
    const oldRoot = wrapped.maps.find((m) => m.id === DEFAULT_ROOT_MAP_ID)!;
    expect(oldRoot.parentMapId).toBe(wrapped.rootMapId);
    // 原有落点（loc-a 落在旧根图上）原样不动。
    expect(wrapped.locations.find((l) => l.id === "loc-a")!.placement?.mapId).toBe(DEFAULT_ROOT_MAP_ID);
  });

  it("deleteMapNode：子图提级、落点回托盘、归档可一步撤销", () => {
    const base = makeMap();
    const withChild: WorldMapDocument = {
      ...base,
      maps: [
        ...base.maps,
        {
          id: "map-city",
          name: "青云城内景",
          parentMapId: DEFAULT_ROOT_MAP_ID,
          representsLocationId: "loc-a",
          scaleTier: "city" as const,
          kind: "picture-2d" as const,
          frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 1,
        },
        {
          id: "map-alley",
          name: "东巷",
          parentMapId: "map-city",
          representsLocationId: "loc-alley",
          scaleTier: "site" as const,
          kind: "picture-2d" as const,
          frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 1,
        },
      ],
      locations: [
        ...base.locations,
        { id: "loc-alley", name: "东巷", kind: "custom", parentLocationId: "loc-a", placement: { mapId: "map-city", pos: { u: 0.5, v: 0.5 } } },
        { id: "loc-door", name: "巷口茶铺", kind: "custom", parentLocationId: "loc-alley", placement: { mapId: "map-alley", pos: { u: 0.2, v: 0.2 } } },
      ],
    };
    const result = deleteMapNode(withChild, "map-city");
    expect(result.doc.archivedMaps).toHaveLength(1);
    // 东巷图提级挂到根图。
    expect(result.doc.maps.find((m) => m.id === "map-alley")!.parentMapId).toBe(DEFAULT_ROOT_MAP_ID);
    // 落在被删图上的东巷回托盘。
    expect(result.trayLocationIds).toContain("loc-alley");
    // 落在提级子图上的茶铺不动。
    expect(result.doc.locations.find((l) => l.id === "loc-door")!.placement?.mapId).toBe("map-alley");

    // 一步撤销：归档恢复后原图回来、落点还原。
    const restored = restoreArchivedMap(result.doc, result.doc.archivedMaps[0]!.id);
    expect(restored.maps.some((m) => m.id === "map-city")).toBe(true);
    expect(restored.locations.find((l) => l.id === "loc-alley")!.placement?.mapId).toBe("map-city");
  });

  it("配准图重建星球沿用配准投影并保留落位来源", () => {
    const base = makeMap();
    base.maps[0].geoRegistration = { west: 100, east: 120, south: 20, north: 40, crs: "WGS84", projection: "web-mercator", source: "test@1" };
    base.locations[0].placement = { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.5, v: 0 }, source: "inferred", reference: "据原文推断" };
    const { doc } = rebuildMapLayer(base, DEFAULT_ROOT_MAP_ID, "planet-3d", { scaleTier: "planet" });
    expect(doc.locations[0].placement).toMatchObject({ pos: { lon: 110, lat: 40 }, source: "inferred", reference: "据原文推断" });
  });

  it("rebuildMapLayer：2D→星球换算落点；涉及星图全部进托盘", () => {
    const base = makeMap();
    const res = rebuildMapLayer(base, DEFAULT_ROOT_MAP_ID, "planet-3d", { scaleTier: "planet", name: "母星" });
    expect(res.migratedPlacements).toBe(2);
    expect(res.trayPlacements).toBe(0);
    const a = res.doc.locations.find((l) => l.id === "loc-a")!;
    expect("lat" in a.placement!.pos).toBe(true);
    expect(res.doc.archivedMaps).toHaveLength(1);

    // 星图方向：没有任何可信换算，全部进托盘。
    const starDoc: WorldMapDocument = {
      ...base,
      maps: base.maps.map((m) => m.id === DEFAULT_ROOT_MAP_ID
        ? { ...m, scaleTier: "star-system" as const, kind: "star-map-3d" as const, frame: { kind: "space" as const, unit: "AU" as const, extent: 60 } }
        : m),
      locations: base.locations.map((l) => l.placement
        ? { ...l, placement: { mapId: l.placement.mapId, pos: { x: 1, y: 2, z: 0 } } }
        : l),
    };
    const starRes = rebuildMapLayer(starDoc, DEFAULT_ROOT_MAP_ID, "planet-3d", { scaleTier: "planet" });
    expect(starRes.migratedPlacements).toBe(0);
    expect(starRes.trayPlacements).toBe(2);
    expect(starRes.doc.locations.every((l) => l.placement === undefined)).toBe(true);
  });

  it("rebuild 撤销级联安全解绑：新子图挂回原图、zones/stages/annotations 不留悬空引用", () => {
    const base = makeMap();
    const withChild: WorldMapDocument = {
      ...base,
      maps: [
        ...base.maps,
        {
          id: "map-city",
          name: "青云城内景",
          parentMapId: DEFAULT_ROOT_MAP_ID,
          representsLocationId: "loc-a",
          scaleTier: "city" as const,
          kind: "picture-2d" as const,
          frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 1,
        },
      ],
      factions: [{ id: "fac-1", name: "玄天宗", color: "#123456", controlledLocationIds: [] }],
      zones: [
        { id: "zone-1", factionId: "fac-1", mapId: DEFAULT_ROOT_MAP_ID, points: [{ u: 0.1, v: 0.1 }, { u: 0.4, v: 0.1 }, { u: 0.4, v: 0.4 }] },
      ],
      stages: [
        { id: "stage-1", name: "序幕", status: "confirmed" as const, source: "author" as const, mapIds: [DEFAULT_ROOT_MAP_ID], chapterRange: { from: 1 } },
      ],
      annotations: {
        [DEFAULT_ROOT_MAP_ID]: [{ id: "ann-1", kind: "text" as const, x: 0.2, y: 0.2, text: "标注", color: "#ffffff" }],
      },
    };
    const res = rebuildMapLayer(withChild, DEFAULT_ROOT_MAP_ID, "terrain-2d", { scaleTier: "region", newMapId: "map-rebuilt" });
    expect(res.doc.maps.some((m) => m.id === "map-rebuilt")).toBe(true);
    // 重建把子图改挂到新图上。
    expect(res.doc.maps.find((m) => m.id === "map-city")!.parentMapId).toBe("map-rebuilt");

    // 重建之后、撤销之前：作者又在新图上新建了一张孙图、画了势力范围与标注。
    const afterEdits: WorldMapDocument = {
      ...res.doc,
      maps: [
        ...res.doc.maps,
        {
          id: "map-alley",
          name: "东巷",
          parentMapId: "map-rebuilt",
          representsLocationId: "loc-alley",
          scaleTier: "site" as const,
          kind: "picture-2d" as const,
          frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 2,
        },
      ],
      locations: [
        ...res.doc.locations,
        { id: "loc-alley", name: "东巷", kind: "custom", parentLocationId: "loc-a" },
      ],
      zones: [
        ...res.doc.zones,
        { id: "zone-2", factionId: "fac-1", mapId: "map-rebuilt", points: [{ u: 0.5, v: 0.5 }, { u: 0.8, v: 0.5 }, { u: 0.8, v: 0.8 }] },
      ],
      stages: [
        { id: "stage-2", name: "新篇", status: "candidate" as const, source: "author" as const, mapIds: ["map-rebuilt"], chapterRange: { from: 5 } },
      ],
      annotations: {
        ...res.doc.annotations,
        "map-rebuilt": [{ id: "ann-2", kind: "text" as const, x: 0.1, y: 0.1, text: "新图标注", color: "#ffffff" }],
      },
    };

    const restored = restoreArchivedMap(afterEdits, res.doc.archivedMaps[0]!.id);
    // 原图回来了，新图被移除。
    expect(restored.maps.some((m) => m.id === DEFAULT_ROOT_MAP_ID)).toBe(true);
    expect(restored.maps.some((m) => m.id === "map-rebuilt")).toBe(false);
    // 快照里的子图（map-city）按快照挂回原图；重建后新建的孙图（map-alley）也安全挂回原图，不悬空。
    expect(restored.maps.find((m) => m.id === "map-city")!.parentMapId).toBe(DEFAULT_ROOT_MAP_ID);
    expect(restored.maps.find((m) => m.id === "map-alley")!.parentMapId).toBe(DEFAULT_ROOT_MAP_ID);
    // zones / stages / annotations 重定向到被恢复的原图，不留指向已消失新图的悬空引用。
    expect(restored.zones.every((z) => z.mapId !== "map-rebuilt")).toBe(true);
    expect(restored.zones.find((z) => z.id === "zone-2")!.mapId).toBe(DEFAULT_ROOT_MAP_ID);
    expect(restored.stages.flatMap((s) => s.mapIds)).not.toContain("map-rebuilt");
    expect(restored.annotations["map-rebuilt"]).toBeUndefined();
    expect(restored.annotations[DEFAULT_ROOT_MAP_ID]!.some((ann) => ann.id === "ann-2")).toBe(true);
    // 落点快照还原：loc-a/loc-b 的 placement 指向原图。
    expect(restored.locations.find((l) => l.id === "loc-a")!.placement?.mapId).toBe(DEFAULT_ROOT_MAP_ID);
    // 整份文档通过完整性校验（不再有悬空引用）。
    expect(() => WorldAtlasDocumentSchema.parse(restored)).not.toThrow();
  });
});

describe("经纬同步（v2：新地点一律进托盘）", () => {
  const jingweiEntries = [
    { id: "entry-1", title: "落霞宗", category: "locations", fields: { kind: "sect" }, summaryMd: "主角师门", contentMd: "" },
    { id: "entry-2", title: "黑水沼泽", category: "locations", fields: {}, summaryMd: null, contentMd: "危险禁地" },
    { id: "entry-3", title: "玄天宗", category: "factions", fields: {}, summaryMd: "正道魁首", contentMd: "" },
    { id: "entry-4", title: "血刀门", category: "factions", fields: {}, summaryMd: null, contentMd: "" },
    { id: "entry-5", title: "林舟", category: "characters", fields: {}, summaryMd: null, contentMd: "" },
  ];

  it("经纬地点/势力入图全部进托盘（无 placement，绝不编造坐标），角色分类不入图", () => {
    const result = syncLocationsAndFactionsFromJingwei(createEmptyWorldMap(), jingweiEntries);
    expect(result.addedLocations).toEqual(["落霞宗", "黑水沼泽"]);
    expect(result.addedFactions).toEqual(["玄天宗", "血刀门"]);
    expect(result.map.locations).toHaveLength(2);
    expect(result.map.factions).toHaveLength(2);

    const sect = result.map.locations.find((l) => l.name === "落霞宗")!;
    expect(sect.kind).toBe("sect");
    expect(sect.jingweiEntryId).toBe("entry-1");
    expect(sect.summary).toBe("主角师门");
    // v2：同步器不知道该把地点放到哪张图，一律进托盘（v1 gridPosition 硬塞已删除）。
    expect(sect.placement).toBeUndefined();
    expect(result.map.locations.every((l) => l.placement === undefined)).toBe(true);
  });

  it("绝不覆盖作者已有的元数据；同步可重复执行幂等", () => {
    const manual = createEmptyWorldMap();
    manual.locations.push({
      id: "loc-manual",
      name: "落霞宗",
      kind: "city",
      placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.7, v: 0.6 } },
      jingweiEntryId: "entry-1",
    });
    manual.factions.push({
      id: "fac-manual",
      name: "玄天宗",
      color: "#123456",
      jingweiEntryId: "entry-3",
      controlledLocationIds: ["loc-manual"],
    });

    const result = syncLocationsAndFactionsFromJingwei(manual, jingweiEntries);
    expect(result.addedLocations).toEqual(["黑水沼泽"]);
    expect(result.addedFactions).toEqual(["血刀门"]);
    const sect = result.map.locations.find((l) => l.name === "落霞宗")!;
    expect(sect.placement).toMatchObject({ mapId: DEFAULT_ROOT_MAP_ID });
    expect(sect.kind).toBe("city");
    const faction = result.map.factions.find((f) => f.name === "玄天宗")!;
    expect(faction.color).toBe("#123456");

    const second = syncLocationsAndFactionsFromJingwei(result.map, jingweiEntries);
    expect(second.addedLocations).toEqual([]);
    expect(second.addedFactions).toEqual([]);
  });

  it("同名不同经纬条目不重复入图", () => {
    const result = syncLocationsAndFactionsFromJingwei(createEmptyWorldMap(), [
      { id: "e1", title: "云州城", category: "locations", fields: { x: 500, y: 600 }, summaryMd: null, contentMd: "" },
      { id: "e2", title: "云州城", category: "locations", fields: {}, summaryMd: null, contentMd: "" },
    ]);
    expect(result.addedLocations).toEqual(["云州城"]);
    expect(result.map.locations).toHaveLength(1);
    // v1 的 fields.x/y 在 v2 下不再被当作坐标：进托盘。
    expect(result.map.locations[0]!.placement).toBeUndefined();
  });

  it("collectJingweiSyncCandidates 预演只报未入图候选，不修改地图", () => {
    const map = createEmptyWorldMap();
    map.locations.push({ id: "loc-1", name: "落霞宗", kind: "sect", jingweiEntryId: "entry-1" });
    const candidates = collectJingweiSyncCandidates(map, jingweiEntries);
    expect(candidates.locations.map((e) => e.title)).toEqual(["黑水沼泽"]);
    expect(candidates.factions.map((e) => e.title)).toEqual(["玄天宗", "血刀门"]);
    expect(map.locations).toHaveLength(1);
  });

  it("H4：已入图实体补空缺 summary 计入 updatedSummaries，幂等后为 0", () => {
    const map = createEmptyWorldMap();
    map.locations.push({
      id: "loc-luoxia", name: "落霞宗", kind: "sect", jingweiEntryId: "entry-1",
    });
    map.factions.push({
      id: "fac-xuan", name: "玄天宗", color: "#123456", jingweiEntryId: "entry-3", controlledLocationIds: ["loc-luoxia"],
    });
    const result = syncLocationsAndFactionsFromJingwei(map, jingweiEntries);
    expect(result.addedLocations).toEqual(["黑水沼泽"]);
    expect(result.addedFactions).toEqual(["血刀门"]);
    expect(result.updatedSummaries).toBe(2);
    expect(result.map.locations.find((l) => l.name === "落霞宗")!.summary).toBe("主角师门");

    const second = syncLocationsAndFactionsFromJingwei(result.map, jingweiEntries);
    expect(second.updatedSummaries).toBe(0);
  });
});

describe("图种/尺度与地形版本防原地覆盖锁（阶段 1.1 & v1 备份保护）", () => {
  function makeTerrainDoc(): WorldMapDocument {
    const base = makeMap();
    return {
      ...base,
      maps: base.maps.map((m) =>
        m.id === DEFAULT_ROOT_MAP_ID
          ? {
              ...m,
              scaleTier: "continent" as const,
              kind: "terrain-2d" as const,
              frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
              activeVersionId: "ver-1",
              versions: [
                {
                  versionId: "ver-1",
                  assetId: "ma_terrain_0000a47d",
                  label: "初版九州",
                  includeLocationIds: [],
                  recognitions: [],
                  generationParams: {
                    seed: 42109,
                    template: "nine-provinces",
                    seaLevel: 20,
                    cellCount: 600,
                    width: 1200,
                    height: 800,
                    patches: [],
                  },
                  createdAt: 1_700_000_000_000,
                  createdBy: "author" as const,
                },
              ],
            }
          : m),
    };
  }

  it("拒绝原地修改已有地图的 kind 或 scaleTier（WORLD_MAP_KIND_LOCKED），并带三段式 explanation", async () => {
    const initial = await saveWorldMap(bookRoot, { map: makeTerrainDoc() });

    const changedKind: WorldMapDocument = {
      ...initial.map,
      maps: initial.map.maps.map((m) =>
        m.id === DEFAULT_ROOT_MAP_ID ? { ...m, kind: "picture-2d" as const } : m),
    };
    const kindErr = await saveWorldMap(bookRoot, {
      map: changedKind,
      expectedRevision: initial.revision,
      enforceRevision: true,
    }).catch((e: unknown) => e);
    expect(kindErr).toBeInstanceOf(WorldMapError);
    expect((kindErr as WorldMapError).code).toBe("WORLD_MAP_KIND_LOCKED");
    expect((kindErr as WorldMapError).explanation).toMatchObject({
      what: expect.any(String),
      why: expect.any(String),
      next: expect.any(String),
    });

    const changedScale: WorldMapDocument = {
      ...initial.map,
      maps: initial.map.maps.map((m) =>
        m.id === DEFAULT_ROOT_MAP_ID ? { ...m, scaleTier: "region" as const } : m),
    };
    await expect(saveWorldMap(bookRoot, {
      map: changedScale,
      expectedRevision: initial.revision,
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_KIND_LOCKED" });

    // 磁盘原文未被污染
    expect((await loadWorldMap(bookRoot)).revision).toBe(initial.revision);
  });

  it("拒绝原地修改已有版本的地形模板、种子、海平面或补丁（WORLD_MAP_VERSION_IMMUTABLE），也拒绝删掉已有版本", async () => {
    const initial = await saveWorldMap(bookRoot, { map: makeTerrainDoc() });

    for (const mutatedParams of [
      { template: "archipelago" },
      { seed: 99999 },
      { seaLevel: 42 },
      { patches: [{ u: 0.4, v: 0.4, radius: 0.08, delta: 16 }] },
    ]) {
      const mutated: WorldMapDocument = {
        ...initial.map,
        maps: initial.map.maps.map((m) =>
          m.id === DEFAULT_ROOT_MAP_ID
            ? {
                ...m,
                versions: m.versions.map((ver) =>
                  ver.versionId === "ver-1"
                    ? { ...ver, generationParams: { ...ver.generationParams, ...mutatedParams } }
                    : ver),
              }
            : m),
      };
      const err = await saveWorldMap(bookRoot, {
        map: mutated,
        expectedRevision: initial.revision,
        enforceRevision: true,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorldMapError);
      expect((err as WorldMapError).code).toBe("WORLD_MAP_VERSION_IMMUTABLE");
      expect((err as WorldMapError).explanation).toMatchObject({
        what: expect.any(String),
        why: expect.any(String),
        next: expect.any(String),
      });
    }

    // 用新版本替换而非保留旧版本（丢弃 ver-1）同样拒绝
    const droppedOldVersion: WorldMapDocument = {
      ...initial.map,
      maps: initial.map.maps.map((m) =>
        m.id === DEFAULT_ROOT_MAP_ID
          ? {
              ...m,
              activeVersionId: "ver-2",
              versions: [
                {
                  versionId: "ver-2",
                  assetId: "ma_terrain_0001869f",
                  label: "群岛新版",
                  includeLocationIds: [],
                  recognitions: [],
                  generationParams: {
                    seed: 99999,
                    template: "archipelago",
                    seaLevel: 20,
                    cellCount: 600,
                    width: 1200,
                    height: 800,
                    patches: [],
                  },
                  createdAt: 1_700_000_001_000,
                  createdBy: "author" as const,
                },
              ],
            }
          : m),
    };
    await expect(saveWorldMap(bookRoot, {
      map: droppedOldVersion,
      expectedRevision: initial.revision,
      enforceRevision: true,
    })).rejects.toMatchObject({ code: "WORLD_MAP_VERSION_IMMUTABLE" });
  });

  it("新增版本（保留旧版本）与新增子地图均可正常保存，且支持切回旧版本", async () => {
    const initial = await saveWorldMap(bookRoot, { map: makeTerrainDoc() });
    const nextVersion = {
      versionId: "ver-2",
      assetId: "ma_terrain_0001869f",
      label: "群岛新版",
      includeLocationIds: [],
      recognitions: [],
      generationParams: {
        seed: 99999,
        template: "archipelago",
        seaLevel: 26,
        cellCount: 600,
        width: 1200,
        height: 800,
        patches: [],
      },
      createdAt: 1_700_000_001_000,
      createdBy: "author" as const,
    };
    const withNewVersion: WorldMapDocument = {
      ...initial.map,
      maps: [
        ...initial.map.maps.map((m) =>
          m.id === DEFAULT_ROOT_MAP_ID
            ? { ...m, activeVersionId: "ver-2", versions: [nextVersion, ...m.versions] }
            : m),
        {
          id: "map-sub-city",
          name: "青云城坊图",
          parentMapId: DEFAULT_ROOT_MAP_ID,
          representsLocationId: "loc-a",
          scaleTier: "city" as const,
          kind: "sketch-2d" as const,
          frame: { kind: "2d" as const, aspect: 1.5, northUp: true },
          versions: [],
          createdAt: 1_700_000_002_000,
        },
      ],
    };

    const saved = await saveWorldMap(bookRoot, {
      map: withNewVersion,
      expectedRevision: initial.revision,
      enforceRevision: true,
    });
    const rootAfter = saved.map.maps.find((m) => m.id === DEFAULT_ROOT_MAP_ID)!;
    expect(rootAfter.versions).toHaveLength(2);
    expect(rootAfter.activeVersionId).toBe("ver-2");

    // 切回旧版本 ver-1 正常放行
    const switchedBack: WorldMapDocument = {
      ...saved.map,
      maps: saved.map.maps.map((m) =>
        m.id === DEFAULT_ROOT_MAP_ID ? { ...m, activeVersionId: "ver-1" } : m),
    };
    const savedBack = await saveWorldMap(bookRoot, {
      map: switchedBack,
      expectedRevision: saved.revision,
      enforceRevision: true,
    });
    expect(savedBack.map.maps.find((m) => m.id === DEFAULT_ROOT_MAP_ID)!.activeVersionId).toBe("ver-1");
  });

  it("v1 迁移备份写失败时拒绝覆盖原文件，保留磁盘上的 v1 原文", async () => {
    await mkdir(join(bookRoot, "story", ".history"), { recursive: true });
    // 用同名普通文件占住 .history/world-map 目录路径，制造备份写入失败
    await writeFile(join(bookRoot, "story", ".history", "world-map"), "blocker-file", "utf8");
    const v1Raw = JSON.stringify({
      schemaVersion: 1,
      scale: { unit: "km", pixelsPerUnit: 1, travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 } },
      basemap: { mode: "fantasy", style: "ink", fantasySeed: 42109, fantasyPreset: "nine-provinces", seaLevel: 0.46, showFactionTerritories: true, worldWidth: 2000, worldHeight: 1000 },
      regions: [],
      locations: [{ id: "loc-1", name: "青云城", kind: "city", x: 500, y: 500 }],
      edges: [],
      factions: [],
      characterPins: [],
    }, null, 2);
    await writeFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), v1Raw, "utf8");

    const loaded = await loadWorldMap(bookRoot);
    await expect(saveWorldMap(bookRoot, { map: loaded.map })).rejects.toMatchObject({
      code: "WORLD_MAP_V1_BACKUP_FAILED",
    });
    // 磁盘上的 v1 原文一丝不动
    const diskRaw = await readFile(join(bookRoot, WORLD_MAP_RELATIVE_PATH), "utf8");
    expect(diskRaw).toBe(v1Raw);
    expect(JSON.parse(diskRaw).schemaVersion).toBe(1);
  });
});
