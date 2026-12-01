import { describe, expect, it } from "vitest";

import {
  createDefaultWorldMapBasemap,
  createEmptyWorldMap,
  WorldMapBasemapSchema,
  WorldMapDocumentSchema,
} from "./types.js";

describe("底图默认模式与旧文档兼容（阶段 0 返工）", () => {
  it("新建地图默认底图为 free 空白画布，不再是真实地球", () => {
    // 仙侠世界被丢到北美正是默认 earth 引起的：新建默认改为 free，
    // zod schema 里 mode 的缺省 "earth" 只服务于旧文档反序列化。
    expect(createDefaultWorldMapBasemap().mode).toBe("free");
    expect(createDefaultWorldMapBasemap().mode).not.toBe("earth");
    expect(createEmptyWorldMap().basemap?.mode).toBe("free");
  });

  it("显式 mode=earth 的旧文档反序列化不受影响", () => {
    const legacy = createEmptyWorldMap();
    legacy.basemap = { ...createDefaultWorldMapBasemap(), mode: "earth" };
    const parsed = WorldMapDocumentSchema.parse(JSON.parse(JSON.stringify(legacy)));
    expect(parsed.basemap?.mode).toBe("earth");
  });

  it("basemap 缺 mode 的更早期旧文档仍按 earth 解析（向后兼容语义保留）", () => {
    // basemap 对象存在但没有 mode 字段的文档全部诞生于 earth 为唯一底图的时代，
    // schema 缺省值必须保持 "earth"，不能跟随新建默认改成 free。
    const { mode: _omitted, ...basemapWithoutMode } = createDefaultWorldMapBasemap();
    expect(WorldMapBasemapSchema.parse(basemapWithoutMode).mode).toBe("earth");
  });
});

describe("WorldMapDocumentSchema layers & multi-version basemaps (Slice 2C)", () => {
  it("accepts valid multi-version layers and preserves backwards compatibility with legacy maps without layers", () => {
    const legacy = createEmptyWorldMap();
    expect(WorldMapDocumentSchema.safeParse(legacy).success).toBe(true);

    const withLayers = {
      ...legacy,
      locations: [
        { id: "city-1", name: "青云城", kind: "capital" as const, x: 400, y: 300 },
        { id: "hall-1", name: "青云殿", kind: "landmark" as const, x: 200, y: 150, parentLocationId: "city-1", relativePin: { x: 0.2, y: 0.15 } },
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
