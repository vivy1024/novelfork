/**
 * 2D 地形图管线验收测试（移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE）。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MIN_MOUNTAIN_RADIUS,
  TERRAIN_LABEL_LOD,
  TERRAIN_TEMPLATES,
  extractCoastlines,
  fillDepressions,
  generateHeightmap,
  generateRivers,
  generateTerrainBundle,
  isLabelInLodRange,
  mulberry32,
  normalizeTerrainParams,
  placeReliefIcons,
  placeTerrainLabels,
  riverWidthForFlux,
  type TerrainLabelInput,
} from "./index.js";
import * as worldMap from "../index.js";

const base = normalizeTerrainParams({ seed: 42109, template: "nine-provinces", cellCount: 3600 });

describe("确定性", () => {
  it("mulberry32 同种子同序列", () => {
    const a = mulberry32(123);
    const b = mulberry32(123);
    for (let i = 0; i < 50; i += 1) expect(a()).toBe(b());
  });

  it.each(TERRAIN_TEMPLATES)("模板 %s：同种子同参数两次生成逐像素一致", (template) => {
    const a = generateTerrainBundle({ ...base, template });
    const b = generateTerrainBundle({ ...base, template });
    expect(a.heightmap.heightHash).toBe(b.heightmap.heightHash);
    expect(Array.from(a.heightmap.heights)).toEqual(Array.from(b.heightmap.heights));
    expect(a.coastlines.map((c) => c.svgPath)).toEqual(b.coastlines.map((c) => c.svgPath));
    expect(a.rivers.map((r) => r.svgPath)).toEqual(b.rivers.map((r) => r.svgPath));
    expect(a.reliefs).toEqual(b.reliefs);
  });

  it("不同种子 / 不同模板 / 补丁会改变指纹", () => {
    const h0 = generateHeightmap(base).heightHash;
    expect(generateHeightmap({ ...base, seed: 7 }).heightHash).not.toBe(h0);
    expect(generateHeightmap({ ...base, template: "archipelago" }).heightHash).not.toBe(h0);
    const patched = generateHeightmap({ ...base, patches: [{ u: 0.5, v: 0.5, radius: 0.1, delta: 30 }] });
    expect(patched.heightHash).not.toBe(h0);
    expect(h0).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("heightmap", () => {
  const hm = generateHeightmap(base);

  it("Voronoi 单元拓扑完整、高程在 0..100", () => {
    expect(hm.cells.length).toBeGreaterThan(3400);
    expect(hm.heights.length).toBe(hm.cells.length);
    for (const cell of hm.cells) {
      expect(cell.height).toBeGreaterThanOrEqual(0);
      expect(cell.height).toBeLessThanOrEqual(100);
      expect(cell.polygon.length).toBeGreaterThanOrEqual(3);
      expect(cell.neighbors.length).toBeGreaterThan(0);
      for (const nb of cell.neighbors) expect(hm.cells[nb].neighbors).toContain(cell.id);
    }
  });

  it("isLand / isCoast 定义一致", () => {
    const sea = base.seaLevel;
    for (const cell of hm.cells) {
      expect(cell.isLand).toBe(cell.height >= sea);
      const touchesSea = cell.neighbors.some((nb) => hm.heights[nb] < sea);
      expect(cell.isCoast).toBe(cell.isLand && touchesSea);
    }
  });

  it.each(TERRAIN_TEMPLATES)("模板 %s 陆海比例合理（同时有陆地与海洋）", (template) => {
    const m = generateHeightmap({ ...base, template });
    const land = m.cells.filter((c) => c.isLand).length / m.cells.length;
    expect(land).toBeGreaterThan(0.12);
    expect(land).toBeLessThan(0.9);
  });

  it("内海环陆：画布中央为海；东西双陆：中轴竖带海洋占比高于两翼", () => {
    const inland = generateHeightmap({ ...base, template: "inland-sea" });
    const center = inland.cells.filter((c) => Math.hypot(c.x - 600, c.y - 400) < 80);
    expect(center.filter((c) => !c.isLand).length / center.length).toBeGreaterThan(0.6);

    const twin = generateHeightmap({ ...base, template: "twin-continents" });
    const seaRatio = (x0: number, x1: number) => {
      const band = twin.cells.filter((c) => c.x >= x0 && c.x < x1 && c.y > 160 && c.y < 640);
      return band.filter((c) => !c.isLand).length / band.length;
    };
    expect(seaRatio(560, 640)).toBeGreaterThan(seaRatio(200, 400));
    expect(seaRatio(560, 640)).toBeGreaterThan(seaRatio(800, 1000));
  });

  it("破碎群岛产出多个独立海岛", () => {
    const b = generateTerrainBundle({ ...base, template: "archipelago" });
    expect(b.coastlines.filter((c) => c.isIsland).length).toBeGreaterThanOrEqual(5);
  });

  it("笔刷补丁：正 delta 抬高中心，负 delta 压低中心", () => {
    const at = (m: ReturnType<typeof generateHeightmap>) => {
      const c = m.cells.reduce((best, cell) =>
        Math.hypot(cell.x - 300, cell.y - 400) < Math.hypot(best.x - 300, best.y - 400) ? cell : best,
      );
      return c.height;
    };
    const h0 = at(hm);
    expect(at(generateHeightmap({ ...base, patches: [{ u: 0.25, v: 0.5, radius: 0.08, delta: 30 }] }))).toBeGreaterThan(h0);
    expect(at(generateHeightmap({ ...base, patches: [{ u: 0.25, v: 0.5, radius: 0.08, delta: -30 }] }))).toBeLessThanOrEqual(Math.max(0, h0 - 1));
  });
});

describe("coastline", () => {
  it.each(TERRAIN_TEMPLATES)("模板 %s：海岸环闭合、平滑路径合法、面积过滤生效", (template) => {
    const hm = generateHeightmap({ ...base, template });
    const coasts = extractCoastlines(hm);
    expect(coasts.length).toBeGreaterThan(0);
    const minArea = (base.width * base.height) / hm.cells.length / 3;
    for (const c of coasts) {
      expect(c.svgPath.startsWith("M")).toBe(true);
      expect(c.svgPath.endsWith("Z")).toBe(true);
      expect(c.svgPath).toContain("Q");
      expect(c.points.length).toBeGreaterThanOrEqual(6);
      expect(Math.abs(c.area)).toBeGreaterThanOrEqual(minArea);
      if (c.isIsland) expect(c.area).toBeGreaterThan(0);
    }
    // 按 |area| 降序
    for (let i = 1; i < coasts.length; i += 1) expect(Math.abs(coasts[i].area)).toBeLessThanOrEqual(Math.abs(coasts[i - 1].area));
  });

  it("陆地环面积总和与陆地单元面积同量级（环方向统一：陆地为正）", () => {
    const hm = generateHeightmap(base);
    const coasts = extractCoastlines(hm, { minArea: 0 });
    const netArea = coasts.reduce((s, c) => s + c.area, 0);
    const cellArea = (base.width * base.height) / hm.cells.length;
    const landArea = hm.cells.filter((c) => c.isLand).length * cellArea;
    expect(netArea).toBeGreaterThan(landArea * 0.6);
    expect(netArea).toBeLessThan(landArea * 1.4);
  });
});

describe("rivers", () => {
  it("填洼后每个陆地格都有严格下坡邻格（无内陆死胡同）", () => {
    const hm = generateHeightmap(base);
    const filled = fillDepressions(hm);
    for (const cell of hm.cells) {
      if (!cell.isLand) continue;
      expect(cell.neighbors.some((nb) => filled[nb] < filled[cell.id])).toBe(true);
    }
  });

  it.each(TERRAIN_TEMPLATES)("模板 %s：沿程高程单调不增、点数 >= 4、宽度随流量单调", (template) => {
    const hm = generateHeightmap({ ...base, template });
    const rivers = generateRivers(hm);
    expect(rivers.length).toBeGreaterThan(0);
    for (const river of rivers) {
      expect(river.points.length).toBeGreaterThanOrEqual(4);
      for (let i = 1; i < river.points.length; i += 1) {
        expect(river.points[i].height).toBeLessThanOrEqual(river.points[i - 1].height);
        expect(river.points[i].width).toBeGreaterThanOrEqual(river.points[i - 1].width);
      }
      for (const p of river.points) {
        expect(p.width).toBeGreaterThanOrEqual(0.6);
        expect(p.width).toBeLessThanOrEqual(8);
      }
      expect(river.svgPath.startsWith("M")).toBe(true);
      expect(river.svgPath.endsWith("Z")).toBe(true);
      expect(river.centerLinePath.startsWith("M")).toBe(true);
      expect(river.maxFlux).toBeGreaterThan(0);
    }
  });

  it("宽度公式：max(0.6, min(8, flux^0.7/140))，单调随流量", () => {
    expect(riverWidthForFlux(0)).toBe(0.6);
    expect(riverWidthForFlux(1e9)).toBe(8);
    expect(riverWidthForFlux(2000)).toBeCloseTo(Math.pow(2000, 0.7) / 140, 10);
    let prev = 0;
    for (let f = 0; f < 50000; f += 500) {
      const w = riverWidthForFlux(f);
      expect(w).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });
});

describe("relief", () => {
  it.each(TERRAIN_TEMPLATES)("模板 %s：山符号两两间距 >= 默认最小半径，且按 baseY 升序", (template) => {
    const hm = generateHeightmap({ ...base, template });
    const icons = placeReliefIcons(hm);
    expect(icons.length).toBeGreaterThan(0);
    const mountains = icons.filter((i) => i.kind === "mountain");
    for (let i = 0; i < mountains.length; i += 1) {
      for (let j = i + 1; j < mountains.length; j += 1) {
        const d = Math.hypot(mountains[i].x - mountains[j].x, mountains[i].y - mountains[j].y);
        // 坐标经两位小数取整，留 0.02 容差
        expect(d).toBeGreaterThanOrEqual(DEFAULT_MIN_MOUNTAIN_RADIUS - 0.02);
      }
    }
    for (let i = 1; i < icons.length; i += 1) expect(icons[i].baseY).toBeGreaterThanOrEqual(icons[i - 1].baseY);
    for (const icon of icons) {
      expect(icon.scale).toBeGreaterThanOrEqual(0.7);
      expect(icon.scale).toBeLessThanOrEqual(1.45);
    }
  });

  it("高程分带：山 >= max(sea+40, 62)，丘陵在 sea+24..sea+40", () => {
    const hm = generateHeightmap({ ...base, template: "inland-sea" });
    const icons = placeReliefIcons(hm);
    const heightOf = (id: string) => hm.heights[Number(id.split("-").pop())];
    const sea = base.seaLevel;
    for (const icon of icons) {
      const h = heightOf(icon.id);
      if (icon.kind === "mountain") expect(h).toBeGreaterThanOrEqual(Math.max(sea + 40, 62));
      if (icon.kind === "hill") {
        expect(h).toBeGreaterThanOrEqual(sea + 24);
        expect(h).toBeLessThan(sea + 40);
      }
      if (icon.kind === "forest") expect(h).toBeLessThan(sea + 24);
    }
  });

  it("minMountainRadius 入参覆盖生效", () => {
    const hm = generateHeightmap({ ...base, template: "inland-sea" });
    const radius = 60;
    const mountains = placeReliefIcons(hm, { minMountainRadius: radius }).filter((i) => i.kind === "mountain");
    expect(mountains.length).toBeLessThan(placeReliefIcons(hm).filter((i) => i.kind === "mountain").length);
    for (let i = 0; i < mountains.length; i += 1) {
      for (let j = i + 1; j < mountains.length; j += 1) {
        expect(Math.hypot(mountains[i].x - mountains[j].x, mountains[i].y - mountains[j].y)).toBeGreaterThanOrEqual(radius - 0.02);
      }
    }
  });
});

describe("labels", () => {
  const inputs: TerrainLabelInput[] = [
    { id: "r1", text: "青州", tier: "region", x: 300, y: 300, spanPx: 260 },
    { id: "r2", text: "冀州", tier: "region", x: 310, y: 305, priority: 50 },
    { id: "c1", text: "临淄城", tier: "city", x: 500, y: 500, priority: 80 },
    { id: "c2", text: "即墨", tier: "city", x: 505, y: 502, priority: 40 },
    { id: "c3", text: "远方小镇", tier: "city", x: 900, y: 100 },
    { id: "m1", text: "古渡口", tier: "minor", x: 700, y: 650 },
  ];

  it("三级 LOD 区间清晰可测", () => {
    const placed = placeTerrainLabels(inputs, { zoom: 1 });
    const byTier = (tier: string) => placed.find((p) => p.tier === tier)!;
    expect(byTier("region")).toMatchObject({ zoomMin: 0.25, zoomMax: 2.2 });
    expect(byTier("city")).toMatchObject({ zoomMin: 0.55, zoomMax: 4.5 });
    expect(byTier("minor")).toMatchObject({ zoomMin: 1.35, zoomMax: 8 });
    expect(TERRAIN_LABEL_LOD.region.zoomMin).toBeLessThan(TERRAIN_LABEL_LOD.city.zoomMin);
    expect(TERRAIN_LABEL_LOD.city.zoomMin).toBeLessThan(TERRAIN_LABEL_LOD.minor.zoomMin);
    expect(isLabelInLodRange(byTier("minor"), 1)).toBe(false);
    expect(isLabelInLodRange(byTier("minor"), 2)).toBe(true);
    expect(isLabelInLodRange(byTier("region"), 3)).toBe(false);
  });

  it("同级碰撞：高优先级保留，低优先级微调或隐藏；region 不微调直接隐藏", () => {
    const placed = placeTerrainLabels(inputs, { zoom: 1 });
    const get = (id: string) => placed.find((p) => p.id === id)!;
    expect(get("r1").visible).toBe(true);
    expect(get("r2").visible).toBe(false);
    expect(get("c1").visible).toBe(true);
    expect(get("c1")).toMatchObject({ x: 500, y: 500 });
    // c2 与 c1 重叠：要么被微调到不重叠位置，要么隐藏
    const c2 = get("c2");
    if (c2.visible) expect(c2.x !== 505 || c2.y !== 502).toBe(true);
    expect(get("c3").visible).toBe(true);
    expect(placed.map((p) => p.id)).toEqual(inputs.map((i) => i.id));
  });

  it("同级可见标签包围盒两两不重叠", () => {
    const dense: TerrainLabelInput[] = Array.from({ length: 40 }, (_, i) => ({
      id: `c${i}`,
      text: `城${i}`,
      tier: "city" as const,
      x: 400 + (i % 8) * 18,
      y: 300 + Math.floor(i / 8) * 10,
      priority: 100 - i,
    }));
    const placed = placeTerrainLabels(dense, { zoom: 1 }).filter((p) => p.visible);
    expect(placed.length).toBeGreaterThan(1);
    expect(placed.length).toBeLessThan(dense.length);
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const a = placed[i];
        const b = placed[j];
        const overlap = Math.abs(a.x - b.x) * 2 < a.width + b.width - 0.05 && Math.abs(a.y - b.y) * 2 < a.height + b.height - 0.05;
        expect(overlap).toBe(false);
      }
    }
  });

  it("不同级别互不参与碰撞", () => {
    const placed = placeTerrainLabels(
      [
        { id: "r", text: "中州", tier: "region", x: 300, y: 300 },
        { id: "c", text: "洛邑", tier: "city", x: 300, y: 300 },
        { id: "m", text: "渡口", tier: "minor", x: 300, y: 300 },
      ],
      { zoom: 1 },
    );
    expect(placed.every((p) => p.visible)).toBe(true);
  });

  it("region 级输出沿缓弧线的 arcSvgPath，其他级不输出", () => {
    const placed = placeTerrainLabels(inputs, { zoom: 1 });
    const region = placed.find((p) => p.id === "r1")!;
    expect(region.arcSvgPath).toMatch(/^M[\d.-]+,[\d.-]+ A[\d.]+,[\d.]+ 0 0 1 [\d.-]+,[\d.-]+$/);
    // nums = [x0, y0, rx, ry, rot, largeArc, sweep, x1, y1]；弦长 = 标签宽度，两端点对称于锚点
    const [x0, y0, , , , , sweep, x1, y1] = region.arcSvgPath!.match(/-?[\d.]+/g)!.map(Number);
    expect(x1 - x0).toBeCloseTo(region.width, 1);
    expect((x0 + x1) / 2).toBeCloseTo(region.x, 1);
    expect(y1).toBe(y0);
    expect(sweep).toBe(1); // 上凸缓弧，从左到右书写
    expect(placed.filter((p) => p.tier !== "region").every((p) => p.arcSvgPath === undefined)).toBe(true);
  });

  it("缩放越大碰撞越少（包围盒按屏幕像素反比缩放）", () => {
    const dense: TerrainLabelInput[] = Array.from({ length: 30 }, (_, i) => ({
      id: `m${i}`,
      text: `小地${i}`,
      tier: "minor" as const,
      x: 200 + (i % 6) * 14,
      y: 200 + Math.floor(i / 6) * 8,
    }));
    const visible = (zoom: number) => placeTerrainLabels(dense, { zoom }).filter((p) => p.visible).length;
    expect(visible(6)).toBeGreaterThan(visible(1.5));
  });
});

describe("管线串联与性能", () => {
  it("world-map 公共出口已 re-export 地形管线", () => {
    expect(worldMap.generateTerrainBundle).toBe(generateTerrainBundle);
    expect(worldMap.placeTerrainLabels).toBe(placeTerrainLabels);
  });

  it("normalizeTerrainParams 校正非法输入", () => {
    const p = normalizeTerrainParams({
      template: "unknown" as never,
      cellCount: 999999,
      seaLevel: -3,
      patches: [{ u: 2, v: -1, radius: 9, delta: 100 }, { u: "x" } as never],
    });
    expect(p.template).toBe("nine-provinces");
    expect(p.cellCount).toBe(10000);
    expect(p.seaLevel).toBe(5);
    expect(p.patches).toEqual([{ u: 1, v: 0, radius: 0.4, delta: 60 }]);
  });

  it.each(TERRAIN_TEMPLATES)("模板 %s：10000 格整套管线 <= 800ms", (template) => {
    generateTerrainBundle({ ...base, template, cellCount: 10000, seed: 3 }); // 预热 JIT
    const started = performance.now();
    const bundle = generateTerrainBundle({ ...base, template, cellCount: 10000 });
    const wall = performance.now() - started;
    console.info(`[terrain-perf] ${template} cells=${bundle.heightmap.cells.length} elapsedMs=${bundle.elapsedMs} wallMs=${wall.toFixed(1)}`);
    expect(bundle.heightmap.cells.length).toBeGreaterThanOrEqual(9900);
    expect(bundle.elapsedMs).toBeLessThanOrEqual(800);
    expect(wall).toBeLessThanOrEqual(800);
    expect(bundle.coastlines.length).toBeGreaterThan(0);
    expect(bundle.rivers.length).toBeGreaterThan(0);
    expect(bundle.reliefs.length).toBeGreaterThan(0);
  });
});
