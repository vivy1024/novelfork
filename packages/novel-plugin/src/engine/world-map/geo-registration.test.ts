import { describe, expect, it } from "vitest";
import { earthToPlane, GeoRegistrationSchema, MERCATOR_LIMIT, projectEarthPosition, type GeoRegistration } from "./geo-registration.js";
import { createEmptyWorldMap, MapNodeSchema, WorldMapDocumentSchema } from "./types.js";

const frame = { kind: "2d", aspect: 1, northUp: true } as const;
const registration: GeoRegistration = {
  source: "sample@1.0.0", crs: "WGS84", projection: "web-mercator",
  west: -20, south: 0, east: 20, north: 60,
};

describe("旧图与地球配准", () => {
  it("未配准不改变旧书，旧经纬提示不替代正式落点", () => {
    const doc = createEmptyWorldMap();
    const [map] = doc.maps;
    doc.locations.push({
      id: "inn", kind: "city", name: "客栈", legacyGeo: { lat: 20, lng: 60 },
      placement: { mapId: map.id, pos: { u: 0, v: 1 } },
    });
    const old = WorldMapDocumentSchema.parse(doc);
    expect(old.maps[0]).not.toHaveProperty("geoRegistration");
    expect(projectEarthPosition(old.maps[0], doc.locations[0].placement!.pos)).toBeNull();
    const next = WorldMapDocumentSchema.parse({ ...doc, maps: [{ ...map, geoRegistration: registration }] });
    expect(next.locations).toEqual(old.locations);
    expect(projectEarthPosition(next.maps[0], next.locations[0].placement!.pos)).toEqual([-20, 0]);
  });

  it("墨卡托纵向不是经纬度均分，任意往返不改原点", () => {
    const map = { frame, geoRegistration: registration };
    const geo = projectEarthPosition(map, { u: 0.5, v: 0.5 })!;
    expect(geo[0]).toBe(0);
    expect(geo[1]).toBeCloseTo(35.26438968, 7);
    const initial = { u: 0.17, v: 0.81 };
    let p = initial;
    for (let i = 0; i < 30; i++) p = earthToPlane(registration, projectEarthPosition(map, p)!)!;
    expect(p.u).toBeCloseTo(initial.u, 11);
    expect(p.v).toBeCloseTo(initial.v, 11);
  });

  it("向东跨日界线取短区间，保留角点，区间外不强制吸边", () => {
    const r = { ...registration, west: 170, east: -170 };
    const map = { frame, geoRegistration: GeoRegistrationSchema.parse(r) };
    expect(projectEarthPosition(map, { u: 0.75, v: 1 })).toEqual([-175, 0]);
    expect(earthToPlane(r, [-175, 0])).toEqual({ u: 0.75, v: 1 });
    expect(earthToPlane(r, [180, 60])).toEqual(earthToPlane(r, [-180, 60]));
    expect(earthToPlane(r, [0, 45])).toBeNull();
    expect(earthToPlane(r, [170, -1])).toBeNull();
    expect(earthToPlane(r, [185, 1])).toBeNull();
    expect(projectEarthPosition(map, { u: 1.01, v: 0 })).toBeNull();
  });

  it("全球四边可还原，越界、极区、退化范围及外链数据源均拒绝", () => {
    const r = { ...registration, west: -180, east: 180, north: MERCATOR_LIMIT, south: -MERCATOR_LIMIT };
    const map = { frame, geoRegistration: GeoRegistrationSchema.parse(r) };
    for (const u of [0, 1]) for (const v of [0, 1]) {
      expect(earthToPlane(r, projectEarthPosition(map, { u, v })!)).toEqual({ u, v });
    }
    for (const bad of [{ west: -181 }, { north: 89 }, { south: -90 }, { north: 0 }, { west: 20 },
      { west: 180, east: -180 }, { source: "https://example.invalid" }, { west: Number.NaN }]) {
      expect(GeoRegistrationSchema.safeParse({ ...registration, ...bad }).success).toBe(false);
    }
  });

  it("星球原坐标直通；星图、非北向及坐标族不匹配不参与配准", () => {
    const planet = { kind: "planet", radiusKm: 6371, textureKind: "bundled-earth" } as const;
    const pos = { lon: 170, lat: 45 };
    expect(projectEarthPosition({ frame: planet }, pos)).toEqual([170, 45]);
    expect(projectEarthPosition({ frame: planet }, { ...pos, lat: 90 })).toBeNull();
    expect(projectEarthPosition({ frame }, pos)).toBeNull();
    for (const unsupported of [planet, { ...frame, northUp: false }, { kind: "space", unit: "AU", extent: 3 } as const]) {
      expect(MapNodeSchema.safeParse({ ...createEmptyWorldMap().maps[0], frame: unsupported, geoRegistration: registration }).success).toBe(false);
      expect(projectEarthPosition({ frame: unsupported, geoRegistration: registration }, { u: 1, v: 1 })).toBeNull();
    }
  });
});
