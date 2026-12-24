// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildEngravedCastlePaths, buildEngravedForestPaths, buildEngravedHillPaths, buildEngravedMountainPaths } from "../map-drawing-kit";
import { resolveMapMotion } from "../map-motion";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import type { AtlasStageCallbacks, AtlasStageData } from "../phaser-atlas/atlas-phaser-stage";
import { cullAtlasScene } from "../phaser-atlas/lod-culling";
import { bakeStaticTile, buildStaticScene, planVisibleTiles, type BakeContext } from "../phaser-atlas/static-layer-cache";
import { terrainPaletteFromTheme } from "../phaser-atlas/atlas-theme";
import { createSaveTerrainVersionCommand } from "../useMapCommandHistory";
import { createClientEmptyWorldMap, isPos2D, resolveMapBasemapImageUrl, type MapNode, type MapVersion, type WorldAtlasDocument } from "../world-map-client-types";
import { PhaserAtlasView, type PhaserAtlasViewProps } from "./PhaserAtlasView";

// jsdom 没有 GPU，只替换引擎边界；投影、生成器、主题解析、抽屉、笔刷与命令都使用真实实现。
const stage = vi.hoisted(() => ({ update: vi.fn<(data: AtlasStageData) => void>(), setCallbacks: vi.fn<(c: AtlasStageCallbacks) => void>(),
  setDraftPreview: vi.fn(), setAnnotations: vi.fn(), cancelGesture: vi.fn(), destroy: vi.fn(), getStats: () => ({ zoom: 1 }),
  clientToPos: vi.fn(() => ({ u: 0.4, v: 0.6 })), focusLocation: vi.fn(), zoomBy: vi.fn() }));
vi.mock("../phaser-atlas/phaser-loader", () => ({ loadPhaser: async () => ({}) }));
vi.mock("../phaser-atlas/atlas-phaser-stage", () => ({ createAtlasStage: async () => stage }));
vi.mock("@/hooks/use-api", () => ({ useAuthorizedMediaUrl: () => null }));
beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
afterEach(() => { cleanup(); document.documentElement.classList.remove("dark"); vi.clearAllMocks(); vi.restoreAllMocks(); });

function fixture() {
  const base = createClientEmptyWorldMap();
  const v1: MapVersion = { versionId: "v1", label: "初版地形", assetId: "ma_terrain_00000001", includeLocationIds: [], recognitions: [],
    generationParams: { seed: 42109, template: "nine-provinces", cellCount: 600, width: 1200, height: 800, seaLevel: 20, patches: [] }, createdAt: 1700000000000, createdBy: "author" };
  const currentMap: MapNode = { ...base.maps[0]!, name: "九州山河图", kind: "terrain-2d", scaleTier: "continent", activeVersionId: v1.versionId, versions: [v1],
    frame: { kind: "2d", aspect: 1.5, extentKm: { w: 1200, h: 800 }, northUp: true } };
  const mapId = currentMap.id;
  const child: MapNode = { ...base.maps[0]!, id: "长安内城", parentMapId: mapId, representsLocationId: "长安" };
  const doc: WorldAtlasDocument = { ...base, maps: [currentMap, child], regions: [{ id: "中原", name: "中原大地", bounds: { x: 0.2, y: 0.2, width: 0.5, height: 0.4 } }],
    locations: [{ id: "长安", name: "长安", kind: "capital", regionId: "中原", placement: { mapId, pos: { u: 0.45, v: 0.45 } } },
      { id: "古洞", name: "幽冥古洞", kind: "dungeon", regionId: "中原", placement: { mapId, pos: { u: 0.72, v: 0.62 } } }, { id: "洛阳", name: "洛阳", kind: "city" }],
    edges: [{ id: "唐道", fromLocationId: "长安", toLocationId: "古洞", distance: 120, bidirectional: true, terrain: "road" }],
    factions: [{ id: "唐", name: "大唐", controlledLocationIds: ["长安"] }], zones: [{ id: "关中", factionId: "唐", mapId, points: [{ u: 0.3, v: 0.3 }, { u: 0.6, v: 0.3 }, { u: 0.5, v: 0.6 }] }] };
  return { bookId: "book", currentMap, doc, projection: null, perspectiveMode: "author", selection: null, onSelectionChange: vi.fn(), onDrillIntoMap: vi.fn(),
    motion: resolveMapMotion(true), editing: { doc, onPlaceLocation: vi.fn(), onSaveTerrainParams: vi.fn(), onExecuteCommand: vi.fn() } } satisfies PhaserAtlasViewProps;
}
async function mount() {
  const props = fixture(); const view = render(<PhaserAtlasView {...props} />);
  await waitFor(() => expect(stage.update.mock.lastCall?.[0].terrain).toBeTruthy());
  await screen.findByRole("region", { name: "地图编辑工具" });
  return { props, view, model: stage.update.mock.lastCall![0].model, input: stage.setCallbacks.mock.lastCall![0] };
}

// 在同一整图瓦片上记录实际画笔，不依靠已经退役的 SVG 子元素顺序。
function bakedLayers(data: AtlasStageData) {
  const { model, terrain, worldWidth, worldHeight, theme } = data;
  const scene = buildStaticScene({ worldWidth, worldHeight, themeKey: theme.key, basemapKey: null, terrain, regions: model.regions, routes: model.routes }, () => "region");
  const paths = new Set(terrain!.coastlinePaths), rivers = new Set(terrain!.riverPaths);
  const sequence: string[] = [];
  const ctx = { fillStyle: "", strokeStyle: "", globalAlpha: 1, save() {}, restore() {}, setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, setLineDash() {},
    fillRect() { sequence.push("底色"); }, fill(path?: string) { sequence.push(path ? (rivers.has(path) ? "河流" : "雕版") : this.globalAlpha === 0.14 ? "势力" : "海陆高程"); },
    stroke(path?: string) { if (path) sequence.push(paths.has(path) ? "海岸" : "雕版"); else if (this.strokeStyle === "route") sequence.push("路线"); } };
  const tile = planVisibleTiles(worldWidth, worldHeight, { left: 0, top: 0, right: worldWidth, bottom: worldHeight }, 0.25).tiles[0]!;
  bakeStaticTile(ctx as unknown as BakeContext, scene, tile, { makePath: (d) => d as unknown as Path2D, style: {
    paper: theme.background, ink: theme.foreground, mutedInk: theme.muted, ...terrainPaletteFromTheme(theme), regionFallback: "region", route: ["route", "route", "route"], routeWidthPx: [2, 1.5, 1], routeMinScale: [0, 0, 0] } });
  return [...new Set(sequence)];
}

describe("Phaser 地形画布与共享底图契约", () => {
  it("亮暗主题更新地形与舞台配色；保留海陆、海岸、河流、雕版、势力、路线、地点、地名与比例尺指北针", async () => {
    const { model } = await mount();
    const host = screen.getByTestId("phaser-atlas-host");
    function setBackground(hex: string, dark: boolean) { host.style.setProperty("--background", hex); document.documentElement.classList.toggle("dark", dark); }
    act(() => { setBackground("#202020", true); });
    await waitFor(() => expect(stage.update.mock.lastCall![0].theme).toMatchObject({ background: "#202020", dark: true }));
    const order = ["底色", "海陆高程", "海岸", "河流", "雕版", "势力", "路线"];
    expect(bakedLayers(stage.update.mock.lastCall![0])).toEqual(order);
    const terrain = stage.update.mock.lastCall![0].terrain!;
    act(() => { setBackground("#fafafa", false); });
    await waitFor(() => expect(stage.update.mock.lastCall![0].theme).toMatchObject({ background: "#fafafa", dark: false }));
    expect(bakedLayers(stage.update.mock.lastCall![0])).toEqual(order);
    expect(terrain.cells.some(c => c.isLand)).toBe(true); expect(terrain.cells.some(c => !c.isLand)).toBe(true);
    for (const layer of [terrain.coastlinePaths, terrain.riverPaths, terrain.reliefs, model.regions, model.routes, model.locations, model.labels]) expect(layer.length).toBeGreaterThan(0);
    expect(screen.getByTestId("map-compass").getAttribute("aria-label")).toContain("上北下南"); expect(screen.getByTestId("map-scale-bar").getAttribute("aria-label")).toMatch(/比例尺.+km/i);
    for (const file of ["PhaserAtlasView.tsx", "TerrainNewVersionDrawer.tsx", "../phaser-atlas/PhaserAtlasTerrainControls.tsx"]) {
      const text = readFileSync(resolve(__dirname, file), "utf8"); expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\boklch\s*\(|!important|rounded-full/);
    }
  });
  it("模板与种子只在抽屉编辑；另存新版本与迁移作为一个命令，可完整撤销", async () => {
    const { props } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "地图设置" })); expect(screen.queryByTestId("terrain-drawer-seed-input")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "地形版本" })); expect(screen.getByTestId("terrain-version-item-v1").textContent).toContain("初版地形");
    expect((screen.getByTestId("terrain-drawer-seed-input") as HTMLInputElement).value).toBe("42109"); expect(screen.getByTestId("terrain-drawer-preview-compare")).toBeTruthy();
    expect(screen.getByText(/切换版本只换底图，保留当前点位/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("terrain-drawer-template-archipelago")); fireEvent.change(screen.getByTestId("terrain-drawer-seed-input"), { target: { value: "77889" } });
    fireEvent.click(screen.getByTestId("terrain-drawer-confirm-btn")); expect(props.editing.onSaveTerrainParams).toHaveBeenCalledOnce();
    const [params, options] = props.editing.onSaveTerrainParams.mock.lastCall!; expect(params).toMatchObject({ template: "archipelago", seed: 77889 }); expect(options.label).toContain("破碎群岛");
    const old = props.currentMap.versions[0]!; const next = { ...old, versionId: "v2", label: options.label, generationParams: params };
    const prevPositionsByLocationId = Object.fromEntries(props.doc.locations.flatMap(loc => isPos2D(loc.placement?.pos) && options.relocatedPositions?.[loc.id] ? [[loc.id, loc.placement!.pos]] : []));
    const cmd = createSaveTerrainVersionCommand({ mapId: props.currentMap.id, newVersion: next, prevActiveVersionId: old.versionId, prevPositionsByLocationId, nextPositionsByLocationId: options.relocatedPositions });
    const saved = cmd.redo(props.doc); expect(saved.maps[0]).toMatchObject({ activeVersionId: "v2", versions: [next, old] });
    const undone = cmd.undo(saved); expect(undone.maps[0]!.versions).toEqual([old]); expect(undone.maps[0]!.activeVersionId).toBe("v1"); expect(undone.locations).toEqual(props.doc.locations);
  });
  it("舞台笔划由工具消费，先撤销再重做；显式保存沿用现有模板和种子", async () => {
    const { props, input } = await mount(); fireEvent.click(screen.getByLabelText("抬高", { exact: true }));
    const point = { pos: { u: 0.5, v: 0.45 }, locationId: null, clientX: 400, clientY: 320 };
    act(() => { expect(input.onPoint?.(point)).toBe(true); });
    const save = () => screen.queryByRole("button", { name: /保存地形版本/ });
    expect(save()).toBeTruthy(); fireEvent.click(screen.getByLabelText("撤销地图编辑")); expect(save()).toBeNull();
    expect(props.editing.onSaveTerrainParams).not.toHaveBeenCalled(); fireEvent.click(screen.getByLabelText("重做地图编辑")); fireEvent.click(save()!);
    expect(props.editing.onSaveTerrainParams.mock.lastCall![0]).toMatchObject({ seed: 42109, template: "nine-provinces", patches: [{ ...point.pos, delta: expect.any(Number) }] });
    expect(props.editing.onSaveTerrainParams.mock.lastCall![0].patches[0].delta).toBeGreaterThan(0);
  });
  it("舞台同时收到分级地名和所属地域标签，放大才显示低级地名", async () => {
    const { model } = await mount(); const names = (zoom: number) => cullAtlasScene(model, { minU: 0, minV: 0, maxU: 1, maxV: 1, zoom }).labels.map(l => l.text);
    expect(names(0.001)).toContain("长安"); expect(names(0.001)).not.toContain("幽冥古洞"); expect(names(2)).toContain("幽冥古洞");
    expect(model).toMatchObject({ regionLabels: [expect.objectContaining({ id: "region:中原", text: "中原大地" })] });
  });
  it("地形中子地图可钻入，托盘落点直接采用舞台世界坐标", async () => {
    const { props, view, model } = await mount(); const child = model.locations.find(loc => loc.id === "长安")?.childMapId; expect(child).toBe("长安内城");
    view.rerender(<PhaserAtlasView {...props} selection={{ kind: "location", id: "长安" }} />); fireEvent.click(screen.getByRole("button", { name: "进入子地图" }));
    expect(props.onDrillIntoMap).toHaveBeenCalledWith(child);
    fireEvent.drop(screen.getByTestId("phaser-atlas-host"), { clientX: 400, clientY: 320, dataTransfer: { types: [TRAY_LOCATION_DRAG_MIME], getData: () => "洛阳" } });
    expect(stage.clientToPos).toHaveBeenCalled(); expect(props.editing.onPlaceLocation).toHaveBeenCalledWith("洛阳", { u: 0.4, v: 0.6 });
  });
  it("resolveMapBasemapImageUrl 兼容补读旧版 v1 customImageAssetId 与 customImageFile（含子图）", () => {
    const base = createClientEmptyWorldMap();
    const rootNode = { ...base.maps[0]!, kind: "picture-2d" as const, versions: [] };

    // 1. 根图读取 v1 customImageAssetId
    const withAsset = resolveMapBasemapImageUrl("book-1", rootNode, {
      rootMapId: rootNode.id,
      basemap: { customImageAssetId: "ma_img_1234abcd" },
      locations: [],
    });
    expect(withAsset).toEqual({
      kind: "media-asset",
      url: "/api/books/book-1/media-assets/ma_img_1234abcd/content",
    });

    // 2. 根图读取 v1 customImageFile
    const withFile = resolveMapBasemapImageUrl("book-1", rootNode, {
      rootMapId: rootNode.id,
      basemap: { customImageFile: "legacy-root.png" },
      locations: [],
    });
    expect(withFile).toEqual({
      kind: "legacy-basemap-file",
      url: "/api/books/book-1/world-map/basemap-assets/legacy-root.png",
    });

    // 3. 子图读取对应地点的 submap.basemap.customImageFile
    const childNode: MapNode = {
      id: "map-sub-1",
      name: "长安内城",
      parentMapId: rootNode.id,
      representsLocationId: "loc-ca",
      scaleTier: "city",
      kind: "picture-2d",
      frame: { kind: "2d", aspect: 1.5, northUp: true },
      versions: [],
    };
    const withSubmapFile = resolveMapBasemapImageUrl("book-1", childNode, {
      rootMapId: rootNode.id,
      locations: [
        {
          id: "loc-ca",
          name: "长安",
          kind: "capital",
          submap: { basemap: { customImageFile: "changan.jpg" } },
        },
      ],
    });
    expect(withSubmapFile).toEqual({
      kind: "legacy-basemap-file",
      url: "/api/books/book-1/world-map/basemap-assets/changan.jpg",
    });
  });

  it("resolveMapBasemapImageUrl 图层优先级：激活版本（含刚上传）> 历史版本 > v1 旧字段", () => {
    const base = createClientEmptyWorldMap();
    const mkVersion = (versionId: string, assetId: string): MapVersion => ({
      versionId,
      assetId,
      label: versionId,
      includeLocationIds: [],
      recognitions: [],
      createdAt: 1_700_000_000_000,
      createdBy: "author",
    });
    const docWithLegacy = {
      rootMapId: "map-root",
      basemap: { customImageAssetId: "ma_legacy_1234abcd", customImageFile: "legacy-root.png" },
      locations: [],
    };

    // 1. 激活版本（新上传）盖住更靠前的旧版本与 v1 字段
    const nodeActiveWins: MapNode = {
      ...base.maps[0]!,
      kind: "picture-2d",
      versions: [mkVersion("ver-new-ai", "ma_newai_11111111"), mkVersion("ver-upload", "ma_uplod_22222222")],
      activeVersionId: "ver-upload",
    };
    expect(resolveMapBasemapImageUrl("book-1", nodeActiveWins, docWithLegacy)).toEqual({
      kind: "media-asset",
      url: "/api/books/book-1/media-assets/ma_uplod_22222222/content",
      activeVersion: nodeActiveWins.versions[1],
    });

    // 2. 无激活版本时退回第一个带 assetId 的历史版本，旧字段不得越过版本表
    const nodeFallback: MapNode = {
      ...base.maps[0]!,
      kind: "picture-2d",
      versions: [mkVersion("ver-only", "ma_only1_33333333")],
    };
    const fallback = resolveMapBasemapImageUrl("book-1", nodeFallback, docWithLegacy);
    expect(fallback.kind).toBe("media-asset");
    expect(fallback.url).toBe("/api/books/book-1/media-assets/ma_only1_33333333/content");

    // 3. 激活版本指向不存在的版本号（悬空引用）时不得被占位版本抢跑，退回最新真实底图版本
    const nodeDanglingActive: MapNode = {
      ...base.maps[0]!,
      kind: "picture-2d",
      versions: [mkVersion("ver-stale", "ma_stale_44444444")],
      activeVersionId: "ver-not-exists",
    };
    const dangling = resolveMapBasemapImageUrl("book-1", nodeDanglingActive, docWithLegacy);
    expect(dangling.url).toBe("/api/books/book-1/media-assets/ma_stale_44444444/content");

    // 4. 激活版本是程序化地形版本（generationParams，assetId 为占位符）时跳过它，
    //    退回历史真实底图版本，绝不拿占位 ID 去拼媒体端点（否则必然 404）
    const terrainVersion: MapVersion = {
      ...mkVersion("ver-terrain", "ma_terrain_66666666"),
      generationParams: { seed: 42109 },
    };
    const nodeTerrainActive: MapNode = {
      ...base.maps[0]!,
      kind: "terrain-2d",
      versions: [terrainVersion, mkVersion("ver-ai-old", "ma_aiold_55555555")],
      activeVersionId: "ver-terrain",
    };
    const terrainActive = resolveMapBasemapImageUrl("book-1", nodeTerrainActive, docWithLegacy);
    expect(terrainActive.url).toBe("/api/books/book-1/media-assets/ma_aiold_55555555/content");

    // 5. 版本表为空时 v1 旧字段兜底（原有兼容行为不变）
    const nodeEmptyVersions: MapNode = { ...base.maps[0]!, kind: "picture-2d", versions: [] };
    const legacyFallback = resolveMapBasemapImageUrl("book-1", nodeEmptyVersions, docWithLegacy);
    expect(legacyFallback.url).toBe("/api/books/book-1/media-assets/ma_legacy_1234abcd/content");
  });

  it("resolveMapBasemapImageUrl 兼容解析旧路由 /world-map/files/... 形式的 customImageFile 引用", () => {
    const base = createClientEmptyWorldMap();
    const rootNode = { ...base.maps[0]!, kind: "picture-2d" as const, versions: [] };
    const cases: Array<[string, string | null]> = [
      // 完整旧路由 URL → 取文件名
      ["/api/books/book-1/world-map/files/basemap-m3abc123-deadbeef.png", "/api/books/book-1/world-map/basemap-assets/basemap-m3abc123-deadbeef.png"],
      // basemap-assets 完整 URL → 同样取文件名（幂等）
      ["/api/books/book-1/world-map/basemap-assets/basemap-m3abc123-deadbeef.webp", "/api/books/book-1/world-map/basemap-assets/basemap-m3abc123-deadbeef.webp"],
      // 相对路径与 query 尾巴
      ["story/world-map-assets/basemap-x1.png?v=2", "/api/books/book-1/world-map/basemap-assets/basemap-x1.png"],
      // URL 编码的中文文件名 → 解码后原样回编
      ["basemap-%E9%95%BF%E5%AE%89.png", `/api/books/book-1/world-map/basemap-assets/${encodeURIComponent("basemap-长安.png")}`],
      // 路径穿越与非法名 → 放弃底图（kind none）
      ["../../etc/passwd.png", null],
      ["not an image!.png", null],
    ];
    for (const [input, expected] of cases) {
      const resolved = resolveMapBasemapImageUrl("book-1", rootNode, {
        rootMapId: rootNode.id,
        basemap: { customImageFile: input },
        locations: [],
      });
      if (expected === null) {
        expect(resolved.kind, `输入 ${input} 应放弃底图`).toBe("none");
      } else {
        expect(resolved.url, `输入 ${input}`).toBe(expected);
        expect(resolved.kind).toBe("legacy-basemap-file");
      }
    }
  });

  it("铜版画图章 SVG 路径辅助函数（山/丘/林/城）输出有效路径", () => {
    const mountain = buildEngravedMountainPaths(100, 120, 20);
    const hill = buildEngravedHillPaths(100, 120, 14);
    const forest = buildEngravedForestPaths(100, 120, 1);
    const castle = buildEngravedCastlePaths(100, 120, 18);

    for (const stamp of [mountain, hill, forest, castle]) {
      expect(stamp.light).toMatch(/^M /);
      expect(stamp.shade).toMatch(/^M /);
      expect(stamp.hatch).toMatch(/^M /);
      expect(stamp.outline).toMatch(/^M /);
      expect(stamp.detail).toMatch(/^M /);
    }
  });
});
