import { describe, expect, it } from "vitest";

import {
  assertKindAllowed,
  checkKindAllowed,
  migratePositions,
  pos2DToPlanet,
  posPlanetTo2D,
} from "./map-kinds.js";
import { ALLOWED_KINDS_BY_SCALE, MAP_KINDS, SCALE_TIERS } from "./types.js";

describe("尺度与图种绑定（§3.3）", () => {
  it("每个尺度至少有一个允许图种，且第一个推荐值自身合法", () => {
    for (const tier of SCALE_TIERS) {
      const allowed = ALLOWED_KINDS_BY_SCALE[tier];
      expect(allowed.length).toBeGreaterThan(0);
      expect(checkKindAllowed(tier, allowed[0]!).ok).toBe(true);
    }
  });

  it("星系/恒星系只允许星图 3D；星球只允许星球 3D", () => {
    expect(checkKindAllowed("galaxy", "star-map-3d").ok).toBe(true);
    expect(checkKindAllowed("star-system", "star-map-3d").ok).toBe(true);
    expect(checkKindAllowed("planet", "planet-3d").ok).toBe(true);
    for (const kind of MAP_KINDS) {
      if (kind !== "star-map-3d") {
        expect(checkKindAllowed("galaxy", kind).ok).toBe(false);
        expect(checkKindAllowed("star-system", kind).ok).toBe(false);
      }
      if (kind !== "planet-3d") {
        expect(checkKindAllowed("planet", kind).ok).toBe(false);
      }
    }
  });

  it("大陆/区域不允许 sketch-2d；城/场所允许 sketch-2d 与 picture-2d", () => {
    expect(checkKindAllowed("continent", "sketch-2d").ok).toBe(false);
    expect(checkKindAllowed("region", "sketch-2d").ok).toBe(false);
    expect(checkKindAllowed("continent", "picture-2d").ok).toBe(true);
    expect(checkKindAllowed("region", "terrain-2d").ok).toBe(true);
    expect(checkKindAllowed("city", "sketch-2d").ok).toBe(true);
    expect(checkKindAllowed("site", "picture-2d").ok).toBe(true);
    expect(checkKindAllowed("city", "terrain-2d").ok).toBe(false);
  });

  it("叠层按叠层规则：地下/秘境允许 sketch 与 picture，不受母尺度限制", () => {
    // 区域尺度本来不允许 sketch-2d，但作为叠层（地下溶洞）是允许的。
    expect(checkKindAllowed("region", "sketch-2d", true).ok).toBe(true);
    expect(checkKindAllowed("region", "picture-2d", true).ok).toBe(true);
    expect(checkKindAllowed("region", "terrain-2d", true).ok).toBe(false);
    expect(checkKindAllowed("city", "star-map-3d", true).ok).toBe(false);
  });

  it("assertKindAllowed 在不匹配时抛出带可选图种的中文错误", () => {
    expect(() => assertKindAllowed("galaxy", "picture-2d")).toThrowError(/星图/);
    expect(() => assertKindAllowed("region", "sketch-2d")).toThrowError(/图片地图/);
    expect(() => assertKindAllowed("city", "sketch-2d")).not.toThrow();
  });
});

describe("migratePositions 坐标迁移", () => {
  const items = [
    { refId: "loc-a", pos: { u: 0.25, v: 0.5 } },
    { refId: "loc-b", pos: { u: 1, v: 0 } },
  ];

  it("2D ↔ 2D 直通（默认 crop：坐标原样保留）", () => {
    const result = migratePositions("picture-2d", "sketch-2d", items);
    expect(result.every((r) => r.migrated)).toBe(true);
    expect(result[0]!.pos).toEqual({ u: 0.25, v: 0.5 });
    expect(result[1]!.pos).toEqual({ u: 1, v: 0 });
  });

  it("2D → 2D 的 fit 模式：宽图内容进窄图上下留白并居中", () => {
    // 旧图 2:1，新图 1:1：内容高度占比 0.5，v 映射到 [0.25, 0.75]。
    const result = migratePositions("picture-2d", "sketch-2d", [
      { refId: "x", pos: { u: 0.5, v: 0 } },
      { refId: "y", pos: { u: 0.5, v: 1 } },
    ], { aspectMode: "fit", fromAspect: 2, toAspect: 1 });
    expect(result[0]!.pos).toEqual({ u: 0.5, v: 0.25 });
    expect(result[1]!.pos).toEqual({ u: 0.5, v: 0.75 });
  });

  it("2D → 2D 的 fit 模式：窄图内容进宽图左右留白并居中", () => {
    // 旧图 1:1，新图 2:1：内容宽度占比 0.5，u 映射到 [0.25, 0.75]。
    const result = migratePositions("sketch-2d", "picture-2d", [
      { refId: "x", pos: { u: 0, v: 0.5 } },
      { refId: "y", pos: { u: 1, v: 0.5 } },
    ], { aspectMode: "fit", fromAspect: 1, toAspect: 2 });
    expect(result[0]!.pos).toEqual({ u: 0.25, v: 0.5 });
    expect(result[1]!.pos).toEqual({ u: 0.75, v: 0.5 });
  });

  it("2D → planet-3d：等距圆柱（u 中线 → lon 0，v 顶 → lat +85）", () => {
    const pos = pos2DToPlanet({ u: 0.5, v: 0 });
    expect(pos.lon).toBeCloseTo(0);
    expect(pos.lat).toBeCloseTo(85);
    const equator = pos2DToPlanet({ u: 0.5, v: 0.5 });
    expect(equator.lat).toBeCloseTo(0);

    const result = migratePositions("picture-2d", "planet-3d", [
      { refId: "a", pos: { u: 0, v: 0.5 } },
    ]);
    expect(result[0]!.migrated).toBe(true);
    expect(result[0]!.pos).toMatchObject({ lon: -180, lat: 0 });
  });

  it("planet-3d → 2D：经纬度回落到归一化坐标并夹取", () => {
    const pos = posPlanetTo2D({ lat: 0, lon: 0 });
    expect(pos.u).toBeCloseTo(0.5);
    expect(pos.v).toBeCloseTo(0.5);

    const result = migratePositions("planet-3d", "terrain-2d", [
      { refId: "a", pos: { lat: 85, lon: -180 } },
      { refId: "b", pos: { lat: -85, lon: 180 } },
    ]);
    expect(result[0]!.pos).toMatchObject({ u: 0, v: 0 });
    expect(result[1]!.pos).toMatchObject({ u: 1, v: 1 });
  });

  it("涉及星图的互换全部进托盘（migrated=false，绝不丢弃数据、由调用方进托盘）", () => {
    const starItems = [{ refId: "star-1", pos: { x: 1, y: 2, z: 3 } }];
    expect(migratePositions("star-map-3d", "picture-2d", starItems)[0]!.migrated).toBe(false);
    expect(migratePositions("star-map-3d", "planet-3d", starItems)[0]!.migrated).toBe(false);
    expect(migratePositions("picture-2d", "star-map-3d", items)[0]!.migrated).toBe(false);
    expect(migratePositions("planet-3d", "star-map-3d", [
      { refId: "p", pos: { lat: 10, lon: 20 } },
    ])[0]!.migrated).toBe(false);
    // 跨星图重建（两张都是 star-map-3d 但不是同一张图语义）也进托盘。
    expect(migratePositions("star-map-3d", "star-map-3d", starItems)[0]!.migrated).toBe(false);
  });

  it("坐标族与来源图种不一致的数据不可信：进托盘而不是瞎换算", () => {
    // 星球图里混进了 u/v 坐标（脏数据）：宁可托盘，不做静默直通。
    const dirty = [{ refId: "dirty", pos: { u: 0.5, v: 0.5 } }];
    expect(migratePositions("planet-3d", "terrain-2d", dirty)[0]!.migrated).toBe(false);
  });

  it("同族 planet → planet / 同族 2D 不同图种直通", () => {
    const planets = [{ refId: "a", pos: { lat: 12, lon: 34 } }];
    expect(migratePositions("planet-3d", "planet-3d", planets)[0]!).toMatchObject({ migrated: true, pos: { lat: 12, lon: 34 } });
    expect(migratePositions("terrain-2d", "picture-2d", items)[0]!.migrated).toBe(true);
  });
});
