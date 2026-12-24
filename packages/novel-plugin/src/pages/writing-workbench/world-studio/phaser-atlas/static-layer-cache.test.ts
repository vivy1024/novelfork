import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TERRAIN_PARAMS, type TerrainReliefIcon } from "../../../../engine/world-map/terrain";
import { buildEngravedMountainPaths, buildEngravedHillPaths, buildEngravedForestPaths } from "../map-drawing-kit";
import { generateStaticTerrain } from "./terrain-static";

import type { AtlasSceneRegion, AtlasSceneRoute } from "./atlas-scene-model";
import {
  bakeStaticTile,
  buildStaticScene,
  chooseTileScale,
  computeStaticLayerSignature,
  containFit,
  mixHex,
  pickStaticRoute,
  planVisibleTiles,
  StaticItemIndex,
  TileLruCache,
  type BakeContext,
  type StaticLayerInput,
  type StaticLayerStyle,
} from "./static-layer-cache";

function route(id: string, u1: number, v1: number, u2: number, v2: number, extra: Partial<AtlasSceneRoute> = {}): AtlasSceneRoute {
  return {
    id,
    fromLocationId: `${id}-a`,
    toLocationId: `${id}-b`,
    terrain: "road",
    tier: 0,
    dashed: false,
    bidirectional: true,
    points: [{ u: u1, v: v1 }, { u: u2, v: v2 }],
    selected: false,
    hovered: false,
    highlighted: false,
    ...extra,
  };
}

function region(id: string, pts: [number, number][]): AtlasSceneRegion {
  return { id, factionId: "f", color: "#336699", points: pts.map(([u, v]) => ({ u, v })) };
}

const baseInput: StaticLayerInput = {
  worldWidth: 1600,
  worldHeight: 800,
  basemapKey: null,
  sketchGrid: false,
  terrain: null,
  regions: [region("z1", [[0.1, 0.1], [0.3, 0.1], [0.2, 0.3]])],
  routes: [route("r1", 0.1, 0.1, 0.9, 0.9), route("r2", 0.05, 0.9, 0.2, 0.95, { tier: 2, terrain: "secret", dashed: true })],
  themeKey: "light",
};

const style: StaticLayerStyle = {
  paper: "#f7f3ea",
  ink: "#443f3c",
  mutedInk: "#998a73",
  sea: "#9fc3d9",
  landLow: "#e9e3cf",
  landHigh: "#a07a50",
  coast: "#335577",
  river: "#7fb0d0",
  regionFallback: "#888888",
  route: ["#553322", "#775533", "#997755"],
  routeWidthPx: [2, 1.5, 1],
  routeMinScale: [0, 0, 1],
};

/** 只记录调用的 Canvas2D 替身。 */
function recordingCtx(): BakeContext & { calls: string[] } {
  const calls: string[] = [];
  const rec = (name: string) => (..._args: unknown[]) => { calls.push(name); };
  return {
    calls,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    lineJoin: "miter",
    lineCap: "butt",
    save: rec("save"),
    restore: rec("restore"),
    setTransform: rec("setTransform"),
    clearRect: rec("clearRect"),
    fillRect: rec("fillRect"),
    beginPath: rec("beginPath"),
    moveTo: rec("moveTo"),
    lineTo: rec("lineTo"),
    closePath: rec("closePath"),
    fill: rec("fill"),
    stroke: rec("stroke"),
    setLineDash: rec("setLineDash"),
    drawImage: rec("drawImage"),
  };
}

describe("静态图层签名", () => {
  it("选中 / 悬停 / 高亮变化不改变签名，几何与主题变化才会改变", () => {
    const sig = computeStaticLayerSignature(baseInput);
    const selected = computeStaticLayerSignature({
      ...baseInput,
      routes: baseInput.routes.map((r) => ({ ...r, selected: true, hovered: true, highlighted: true, highlight: "changed" as const })),
    });
    expect(selected).toBe(sig);

    const moved = computeStaticLayerSignature({ ...baseInput, routes: [route("r1", 0.1, 0.1, 0.9, 0.8), baseInput.routes[1]!] });
    expect(moved).not.toBe(sig);
    expect(computeStaticLayerSignature({ ...baseInput, themeKey: "dark" })).not.toBe(sig);
    expect(computeStaticLayerSignature({ ...baseInput, basemapKey: "/a.png" })).not.toBe(sig);
  });
});

describe("瓦片规划", () => {
  it("档位取不小于缩放的 2 的幂并夹在上下限", () => {
    expect(chooseTileScale(1)).toBe(1);
    expect(chooseTileScale(1.2)).toBe(2);
    expect(chooseTileScale(0.3)).toBe(0.5);
    expect(chooseTileScale(0.001)).toBe(1 / 8);
    expect(chooseTileScale(100)).toBe(16);
    expect(chooseTileScale(0.6, 2)).toBe(2);
  });

  it("只返回视野内的瓦片，边缘瓦片按世界尺寸截断", () => {
    const plan = planVisibleTiles(1600, 800, { left: 0, top: 0, right: 1600, bottom: 800 }, 1);
    expect(plan.cols).toBe(4);
    expect(plan.rows).toBe(2);
    expect(plan.tiles).toHaveLength(8);
    const last = plan.tiles[plan.tiles.length - 1]!;
    expect(last.x + last.w).toBe(1600);
    expect(last.y + last.h).toBe(800);

    const zoomed = planVisibleTiles(1600, 800, { left: 600, top: 300, right: 700, bottom: 360 }, 4);
    expect(zoomed.tiles.map((t) => t.key)).toEqual(["4:4:2", "4:5:2"]);
    const withMargin = planVisibleTiles(1600, 800, { left: 600, top: 300, right: 700, bottom: 360 }, 4, { marginTiles: 1 });
    expect(withMargin.tiles.length).toBeGreaterThan(zoomed.tiles.length);
  });
});

describe("条目分桶索引", () => {
  it("查询只返回相交条目、去重并保持插入顺序", () => {
    const index = new StaticItemIndex<string>(100, 100, 4, 4);
    index.insert("wide", { minX: 0, minY: 0, maxX: 100, maxY: 10 });
    index.insert("corner", { minX: 80, minY: 80, maxX: 95, maxY: 95 });
    index.insert("mid", { minX: 40, minY: 40, maxX: 45, maxY: 45 });
    expect(index.query({ minX: 0, minY: 0, maxX: 100, maxY: 100 })).toEqual(["wide", "corner", "mid"]);
    expect(index.query({ minX: 85, minY: 85, maxX: 90, maxY: 90 })).toEqual(["corner"]);
    expect(index.query({ minX: 50, minY: 50, maxX: 60, maxY: 60 })).toEqual([]);
  });
});

describe("路线拾取", () => {
  it("只命中当前档位附近的可见线段，不把整个包围盒当作路线", () => {
    const scene = buildStaticScene(baseInput, () => "#112233", undefined, () => 1);
    expect(pickStaticRoute(scene.routeIndex, 800, 400, 6, 1)).toBe("r1");
    expect(pickStaticRoute(scene.routeIndex, 800, 400, 6, 0.5)).toBeNull();
    expect(pickStaticRoute(scene.routeIndex, 800, 600, 6, 1)).toBeNull();
  });
});

describe("瓦片烘焙", () => {
  it("只画与瓦片相交的区域和路线，低档位不画小路", () => {
    const scene = buildStaticScene(baseInput, (c) => c ?? "#000000");
    const plan = planVisibleTiles(1600, 800, { left: 0, top: 0, right: 1600, bottom: 800 }, 0.5);
    expect(plan.tiles).toHaveLength(2);
    const left = bakeStaticTile(recordingCtx(), scene, plan.tiles[0]!, { style });
    expect(left.regions).toBe(1);
    // 0.5 档位低于 tier2 的 routeMinScale=1，密道不烘焙。
    expect(left.routes).toBe(1);

    const near = planVisibleTiles(1600, 800, { left: 0, top: 700, right: 200, bottom: 800 }, 2);
    const stats = bakeStaticTile(recordingCtx(), scene, near.tiles[0]!, { style });
    expect(stats.routes).toBeGreaterThanOrEqual(1);
  });

  it("地形单元只烘焙相交部分，底图按 object-contain 落位", () => {
    const scene = buildStaticScene({
      ...baseInput,
      terrain: {
        hash: "h",
        seaLevel: 20,
        cells: [
          { polygon: [[0, 0], [100, 0], [100, 100]], height: 50, isLand: true },
          { polygon: [[1500, 700], [1600, 700], [1600, 800]], height: 5, isLand: false },
        ],
        reliefs: [],
        coastlinePaths: [],
        riverPaths: [],
      },
    }, (c) => c ?? "#000");
    const tile = planVisibleTiles(1600, 800, { left: 0, top: 0, right: 10, bottom: 10 }, 4).tiles[0]!;
    const ctx = recordingCtx();
    const stats = bakeStaticTile(ctx, scene, tile, { style, basemap: { image: {} as CanvasImageSource, width: 800, height: 800 } });
    expect(stats.terrainCells).toBe(1);
    // 方形底图在 2:1 画布内居中，左上角瓦片不含底图。
    expect(ctx.calls).not.toContain("drawImage");
    expect(containFit(800, 800, 1600, 800)).toEqual({ x: 400, y: 0, w: 800, h: 800 });
    const midTile = planVisibleTiles(1600, 800, { left: 700, top: 300, right: 710, bottom: 310 }, 4).tiles[0]!;
    const midCtx = recordingCtx();
    bakeStaticTile(midCtx, scene, midTile, { style, basemap: { image: {} as CanvasImageSource, width: 800, height: 800 } });
    expect(midCtx.calls).toContain("drawImage");
  });
});

describe("雕版和草图纸", () => {
  const empty = { ...baseInput, regions: [], routes: [] };
  const tiles = planVisibleTiles(1600, 800, { left: 0, top: 0, right: 1023, bottom: 300 }, 1).tiles;

  it("用旧图三套几何绘制受光面、背阴面、排线、轮廓、细节；跨瓦片符号两侧均绘制", () => {
    const icon = (kind: TerrainReliefIcon["kind"], x: number, baseY: number): TerrainReliefIcon => ({ id: `${kind}:${x}`, kind, x, y: baseY, baseY, scale: 1 });
    const scene = buildStaticScene({ ...empty, terrain: {
      hash: "engraved", seaLevel: 20, cells: [], coastlinePaths: [], riverPaths: [],
      reliefs: [icon("mountain", 40, 30), icon("hill", 42, 35), icon("forest", 515, 40), icon("mountain", 1510, 42)],
    } }, () => "");
    const actual = (tile: typeof tiles[number]) => {
      const ctx = recordingCtx();
      const makePath = vi.fn((_d: string) => ({} as Path2D));
      bakeStaticTile(ctx, scene, tile, { style, makePath });
      expect(ctx.calls.filter(op => op === "fill" || op === "stroke")).toEqual(
        Array.from({ length: makePath.mock.calls.length / 5 }, () => ["fill", "fill", "stroke", "stroke", "stroke"]).flat(),
      );
      return makePath.mock.calls.map(([d]) => d);
    };
    const forest = Object.values(buildEngravedForestPaths(515, 40, 1));
    expect(actual(tiles[0]!)).toEqual([...Object.values(buildEngravedMountainPaths(40, 30, 16)), ...Object.values(buildEngravedHillPaths(42, 35, 12)), ...forest]);
    expect(actual(tiles[1]!)).toEqual(forest);
  });

  it("网格切换使静态签名失效；各瓦片使用同一世界原点的 40 像素间距", () => {
    const off = buildStaticScene(empty, () => "");
    const on = buildStaticScene({ ...empty, sketchGrid: true }, () => "");
    expect(off.signature).not.toBe(on.signature);
    const offCtx = recordingCtx();
    bakeStaticTile(offCtx, off, tiles[1]!, { style });
    expect(offCtx.calls).not.toContain("stroke");
    for (const tile of tiles) {
      const ctx = recordingCtx();
      const move = vi.spyOn(ctx, "moveTo");
      bakeStaticTile(ctx, on, tile, { style });
      const vertical = move.mock.calls.filter(([x, y]) => x > tile.x && y === 0).map(([x]) => x);
      expect(vertical[0]).toBe(tile.col === 0 ? 40 : 520);
      expect(vertical.every(x => x % 40 === 0)).toBe(true);
      expect(ctx.calls.filter(op => op === "stroke")).toHaveLength(1);
    }
  });

  it("同参数复用地形生成任务与雕版数据，换种子使瓦片签名失效", async () => {
    const params = { ...DEFAULT_TERRAIN_PARAMS, cellCount: 800 };
    const task = generateStaticTerrain(params);
    expect(generateStaticTerrain({ ...params })).toBe(task);
    const layer = await task;
    expect(layer.reliefs.length).toBeGreaterThan(0);
    expect(layer.reliefs.map(i => i.baseY)).toEqual(layer.reliefs.map(i => i.baseY).sort((a, b) => a - b));
    expect(await generateStaticTerrain(params)).toBe(layer);
    const other = await generateStaticTerrain({ ...params, seed: params.seed + 1 });
    expect(computeStaticLayerSignature({ ...empty, terrain: layer })).not.toBe(computeStaticLayerSignature({ ...empty, terrain: other }));
  });
});

describe("瓦片 LRU 与颜色工具", () => {
  it("超上限回收最久未用，固定集合内的键保留", () => {
    const disposed: string[] = [];
    const cache = new TileLruCache<number>(2, (k) => disposed.push(k));
    cache.set("a", 1);
    cache.set("b", 2);
    cache.get("a");
    cache.set("c", 3);
    expect(disposed).toEqual(["b"]);
    cache.set("d", 4, new Set(["a"]));
    expect(disposed).toEqual(["b", "c"]);
    expect(cache.keys().sort()).toEqual(["a", "d"]);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("mixHex 线性插值", () => {
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixHex("#102030", "#102030", 0.3)).toBe("#102030");
  });
});
