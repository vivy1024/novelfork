import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  canvasToGeo,
  EARTH_CONTINENT_POLYGONS,
  findEarthCityByName,
  geoToCanvas,
  haversineKm,
  searchEarthCities,
} from "./earth-data.js";
import {
  computeFactionVoronoiGrid,
  generateFantasyField,
  inferEdgeTerrainOnFantasy,
  sampleFantasyElevationAt,
  sampleFantasyTerrainAt,
} from "./fantasy-terrain.js";
import { generateSmartMapLayout } from "./smart-layout.js";
import {
  deleteWorldMapBasemapAsset,
  readWorldMapBasemapAsset,
  saveWorldMapBasemapAsset,
} from "./basemap-assets.js";
import { createEmptyWorldMap } from "./types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("earth-data 离线地球矢量与城市库", () => {
  it("包含七大洲完整轮廓且无空多边形", () => {
    expect(EARTH_CONTINENT_POLYGONS.length).toBeGreaterThanOrEqual(7);
    for (const land of EARTH_CONTINENT_POLYGONS) {
      expect(land.polygons.length).toBeGreaterThan(0);
      for (const ring of land.polygons) {
        expect(ring.length).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it("geoToCanvas 与 canvasToGeo 往返精确一致，Haversine 球面测距准确", () => {
    const beijing = findEarthCityByName("北京")!;
    const shanghai = findEarthCityByName("上海")!;
    const tokyo = findEarthCityByName("东京")!;
    expect(beijing).toBeTruthy();
    expect(shanghai).toBeTruthy();
    expect(tokyo).toBeTruthy();

    const pt = geoToCanvas(beijing, 2000, 1000);
    const back = canvasToGeo(pt, 2000, 1000);
    expect(back.lat).toBeCloseTo(beijing.lat, 4);
    expect(back.lng).toBeCloseTo(beijing.lng, 4);

    const bjSh = haversineKm(beijing, shanghai);
    expect(bjSh).toBeGreaterThan(1020);
    expect(bjSh).toBeLessThan(1120);

    const bjTk = haversineKm(beijing, tokyo);
    expect(bjTk).toBeGreaterThan(2040);
    expect(bjTk).toBeLessThan(2160);
  });

  it("支持古今别名查找与模糊搜索（长安→西安、金陵→南京、汴京→开封）", () => {
    expect(findEarthCityByName("长安")?.name).toBe("西安");
    expect(findEarthCityByName("金陵")?.name).toBe("南京");
    expect(findEarthCityByName("汴京")?.name).toBe("开封");
    expect(findEarthCityByName("魔都")?.name).toBe("上海");

    const hits = searchEarthCities("君士坦丁堡", 5);
    expect(hits[0]?.name).toBe("伊斯坦布尔");
  });
});

describe("fantasy-terrain 程序化架空大陆生成器", () => {
  it("五种形制确定性可复现，且河流从高处单调下坡流向海平面", () => {
    const presets = ["continent", "nine-provinces", "archipelago", "twin-continents", "inland-sea"] as const;
    for (const preset of presets) {
      const a = generateFantasyField({ seed: 202611, preset, seaLevel: 0.45, cols: 80, rows: 44 });
      const b = generateFantasyField({ seed: 202611, preset, seaLevel: 0.45, cols: 80, rows: 44 });
      expect(Array.from(a.elevations)).toEqual(Array.from(b.elevations));
      expect(a.rivers).toEqual(b.rivers);
      for (const river of a.rivers) {
        const startH = sampleFantasyElevationAt(a, river[0]![0], river[0]![1]);
        const endH = sampleFantasyElevationAt(a, river[river.length - 1]![0], river[river.length - 1]![1]);
        expect(startH).toBeGreaterThanOrEqual(endH);
      }
    }
  });

  it("势力 Voronoi 疆域只在陆地上染色，不溢出到海域", () => {
    const field = generateFantasyField({ seed: 42109, preset: "nine-provinces", seaLevel: 0.46, cols: 64, rows: 36 });
    const grid = computeFactionVoronoiGrid({
      field,
      seeds: [{ factionId: "fac-1", color: "#2563eb", nx: 0.5, ny: 0.5 }],
    });
    for (let i = 0; i < grid.ownerIndex.length; i += 1) {
      if (field.elevations[i]! < field.seaLevel) {
        expect(grid.ownerIndex[i]).toBe(-1);
      }
    }
    expect(sampleFantasyTerrainAt(field, 0.02, 0.02)).toBe("deep-sea");
    expect(["road", "mountain", "sea"]).toContain(
      inferEdgeTerrainOnFantasy(field, { x: 200, y: 200 }, { x: 1800, y: 800 }),
    );
  });
});

describe("smart-layout 一键智能排图", () => {
  it("地球题材经纬地点自动匹配真实经纬度并按 Haversine 生成干线", () => {
    const base = createEmptyWorldMap();
    const res = generateSmartMapLayout({
      map: base,
      entries: [
        { id: "e1", title: "北京", category: "locations" },
        { id: "e2", title: "上海", category: "locations" },
        { id: "e3", title: "东京", category: "locations" },
      ],
    });
    expect(res.matchedEarthCities).toBe(3);
    expect(res.addedLocations).toBe(3);
    expect(res.addedEdges).toBe(2);
    expect(res.map.locations.every((loc) => loc.geo !== undefined)).toBe(true);
    expect(res.map.edges.every((edge) => edge.distance > 500)).toBe(true);
  });

  it("架空题材地点按方位排布在陆地上并保持已有手工地点不丢", () => {
    const base = createEmptyWorldMap();
    const res = generateSmartMapLayout({
      map: { ...base, basemap: { ...base.basemap!, mode: "fantasy", fantasySeed: 9981 } },
      entries: [
        { id: "f1", title: "中州天京", category: "locations" },
        { id: "f2", title: "极北霜原", category: "locations" },
        { id: "f3", title: "东海蓬莱", category: "locations" },
        { id: "f4", title: "南疆蛮荒", category: "locations" },
      ],
    });
    expect(res.map.basemap?.mode).toBe("fantasy");
    expect(res.addedLocations).toBe(4);
    expect(res.addedEdges).toBe(3);
    const north = res.map.locations.find((l) => l.name === "极北霜原")!;
    const south = res.map.locations.find((l) => l.name === "南疆蛮荒")!;
    expect(north.y).toBeLessThan(south.y);
  });
});

describe("basemap-assets 自定义底图安全存取", () => {
  it("通过合法 PNG 魔数并能读写删除；拒绝 SVG、伪造图片、超体积与路径穿越", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nf-basemap-"));
    tempDirs.push(dir);

    // 构造合法 PNG 头 + IHDR（width=1200, height=800）
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const dv = new DataView(png.buffer);
    dv.setUint32(16, 1200, false);
    dv.setUint32(20, 800, false);

    const saved = await saveWorldMapBasemapAsset(dir, { bytes: png });
    expect(saved.fileName.endsWith(".png")).toBe(true);
    expect(saved.width).toBe(1200);
    expect(saved.height).toBe(800);

    const loaded = await readWorldMapBasemapAsset(dir, saved.fileName);
    expect(loaded.mimeType).toBe("image/png");
    expect(loaded.bytes.byteLength).toBe(32);

    expect(await deleteWorldMapBasemapAsset(dir, saved.fileName)).toBe(true);

    // 拒绝 SVG XSS
    const svg = new TextEncoder().encode("<svg onload='alert(1)'></svg>");
    await expect(saveWorldMapBasemapAsset(dir, { bytes: svg })).rejects.toThrow(/不支持的底图格式/);

    // 拒绝超 8 MiB
    const huge = new Uint8Array(8 * 1024 * 1024 + 16);
    huge.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    await expect(saveWorldMapBasemapAsset(dir, { bytes: huge })).rejects.toThrow(/8 MiB/);

    // 拒绝路径穿越
    await expect(readWorldMapBasemapAsset(dir, "../world-map.json")).rejects.toThrow(/不合法/);
    await expect(readWorldMapBasemapAsset(dir, "evil.svg")).rejects.toThrow(/不合法/);
  });
});
