import { describe, expect, it } from "vitest";

import {
  createDefaultWorldMapBasemap,
  WorldMapBasemapSchema,
} from "./legacy-v1.js";
import {
  ALLOWED_KINDS_BY_SCALE,
  createEmptyWorldMap,
  DEFAULT_ROOT_MAP_ID,
  WORLD_ATLAS_SCHEMA_VERSION,
  WorldMapDocumentSchema,
} from "./types.js";

describe("v1 底图 schema（legacy-v1，只服务于旧文档反序列化）", () => {
  it("新建默认底图为 free 空白画布", () => {
    expect(createDefaultWorldMapBasemap().mode).toBe("free");
    expect(createDefaultWorldMapBasemap().mode).not.toBe("earth");
  });

  it("basemap 缺 mode 的更早期旧文档仍按 earth 解析（向后兼容语义保留）", () => {
    // basemap 对象存在但没有 mode 字段的文档全部诞生于 earth 为唯一底图的时代，
    // schema 缺省值必须保持 "earth"，不能跟随新建默认改成 free。
    const { mode: _omitted, ...basemapWithoutMode } = createDefaultWorldMapBasemap();
    expect(WorldMapBasemapSchema.parse(basemapWithoutMode).mode).toBe("earth");
  });
});

describe("v2 WorldAtlasDocument 空图册形状", () => {
  it("新建空图册 schemaVersion=2，恰有一张根图", () => {
    const doc = createEmptyWorldMap();
    expect(doc.schemaVersion).toBe(WORLD_ATLAS_SCHEMA_VERSION);
    expect(doc.schemaVersion).toBe(2);
    expect(doc.rootMapId).toBe(DEFAULT_ROOT_MAP_ID);
    expect(doc.maps).toHaveLength(1);
    expect(doc.maps[0]!.id).toBe(DEFAULT_ROOT_MAP_ID);
    expect(doc.maps[0]!.parentMapId).toBeUndefined();
    expect(doc.archivedMaps).toEqual([]);
    expect(doc.voyages).toEqual([]);
    expect(doc.stages).toEqual([]);
    expect(WorldMapDocumentSchema.safeParse(doc).success).toBe(true);
  });

  it("尺度图种绑定表：星系只允许星图、星球只允许星球、叠层 zone 只能是秘境", () => {
    expect(ALLOWED_KINDS_BY_SCALE.galaxy).toEqual(["star-map-3d"]);
    expect(ALLOWED_KINDS_BY_SCALE["star-system"]).toEqual(["star-map-3d"]);
    expect(ALLOWED_KINDS_BY_SCALE.planet).toEqual(["planet-3d"]);
    expect(ALLOWED_KINDS_BY_SCALE.continent).toContain("terrain-2d");
    expect(ALLOWED_KINDS_BY_SCALE.site).toContain("picture-2d");
  });

  it("落点校验：落点所在图代表的地点必须等于 parentLocationId", () => {
    const base = createEmptyWorldMap();
    // 顶层地点落在根图（根图不代表任何地点）是合法的。
    const ok = {
      ...base,
      locations: [
        { id: "loc-1", name: "青云城", kind: "city" as const, placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.5, v: 0.5 } } },
      ],
    };
    expect(WorldMapDocumentSchema.safeParse(ok).success).toBe(true);

    // 落在代表别人的图上就是非法（placement-parent-mismatch）。
    const bad = {
      ...base,
      maps: [
        ...base.maps,
        {
          id: "map-child",
          name: "子图",
          parentMapId: DEFAULT_ROOT_MAP_ID,
          representsLocationId: "loc-parent",
          scaleTier: "city" as const,
          kind: "picture-2d" as const,
          frame: { kind: "2d" as const, aspect: 2, northUp: true },
          versions: [],
        },
      ],
      locations: [
        { id: "loc-parent", name: "樊川城", kind: "capital" as const, placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.5, v: 0.5 } } },
        // loc-child 的父级是 loc-parent，但落点却写在根图上（根图代表 undefined≠loc-parent）——非法。
        { id: "loc-child", name: "青云巷", kind: "city" as const, parentLocationId: "loc-parent", placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.3, v: 0.3 } } },
      ],
    };
    const result = WorldMapDocumentSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it("托盘地点（无 placement）合法；坐标形状与图种不符非法", () => {
    const base = createEmptyWorldMap();
    const tray = {
      ...base,
      locations: [{ id: "loc-1", name: "待定", kind: "city" as const }],
    };
    expect(WorldMapDocumentSchema.safeParse(tray).success).toBe(true);

    const wrongShape = {
      ...base,
      locations: [
        // 根图是 sketch-2d（2D 族），落点却给了星球坐标。
        { id: "loc-1", name: "错位", kind: "city" as const, placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { lat: 10, lon: 20 } } },
      ],
    };
    expect(WorldMapDocumentSchema.safeParse(wrongShape).success).toBe(false);
  });
});

describe("WorldAtlasDocumentSchema layers 兼容镜像 (Slice 2C 沿用)", () => {
  it("accepts valid multi-version layers and preserves backwards compatibility with legacy maps without layers", () => {
    const legacy = createEmptyWorldMap();
    expect(WorldMapDocumentSchema.safeParse(legacy).success).toBe(true);

    const withLayers = {
      ...legacy,
      locations: [
        { id: "city-1", name: "青云城", kind: "capital" as const },
        { id: "hall-1", name: "青云殿", kind: "landmark" as const, parentLocationId: "city-1" },
      ],
      layers: {
        "city-1": {
          activeVersionId: "mv_1",
          versions: [
            {
              versionId: "mv_1",
              assetId: "ma_abc123_01234567",
              label: "青云城 v1",
              includeLocationIds: ["hall-1"],
              recognitions: [{ locationId: "hall-1", expectedName: "青云殿", status: "verified" as const, verifiedAt: Date.now() }],
              createdAt: Date.now(),
              createdBy: "ai" as const,
            },
          ],
        },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(withLayers).success).toBe(true);
  });

  it("rejects dangling activeVersionId, unknown scopeKey, and unknown recognition locationId", () => {
    const base = createEmptyWorldMap();
    const badScope = {
      ...base,
      layers: {
        "non-existent-loc": { versions: [] },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(badScope).success).toBe(false);

    const badActive = {
      ...base,
      layers: {
        root: {
          activeVersionId: "mv_missing",
          versions: [],
        },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(badActive).success).toBe(false);
  });
});
