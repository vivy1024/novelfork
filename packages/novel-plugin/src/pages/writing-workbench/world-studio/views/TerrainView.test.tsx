// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  buildEngravedCastlePaths,
  buildEngravedForestPaths,
  buildEngravedHillPaths,
  buildEngravedMountainPaths,
} from "../map-drawing-kit";
import { resolveMapMotion } from "../map-motion";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import {
  createSaveTerrainVersionCommand,
} from "../useMapCommandHistory";
import {
  createClientEmptyWorldMap,
  resolveMapBasemapImageUrl,
  type MapNode,
  type MapVersion,
  type WorldAtlasDocument,
} from "../world-map-client-types";
import { TerrainView, type TerrainViewProps } from "./TerrainView";

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
});

function createTerrainFixture(): { readonly doc: WorldAtlasDocument; readonly currentMap: MapNode; readonly childMap: MapNode } {
  const base = createClientEmptyWorldMap();
  const rootMap: MapNode = {
    id: "map-terrain-root",
    name: "九州山河图",
    scaleTier: "continent",
    kind: "terrain-2d",
    frame: { kind: "2d", aspect: 1.5, extentKm: { w: 1200, h: 800 }, northUp: true },
    versions: [
      {
        versionId: "ver-1",
        assetId: "ma_terrain_00000001",
        label: "初版地形",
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
        createdBy: "author",
      },
    ],
    activeVersionId: "ver-1",
  };
  const childMap: MapNode = {
    id: "map-capital-detail",
    name: "长安城坊图",
    parentMapId: rootMap.id,
    representsLocationId: "loc-capital",
    scaleTier: "city",
    kind: "sketch-2d",
    frame: { kind: "2d", aspect: 1.5, extentKm: { w: 20, h: 14 }, northUp: true },
    versions: [],
  };
  const doc: WorldAtlasDocument = {
    ...base,
    rootMapId: rootMap.id,
    maps: [rootMap, childMap],
    regions: [
      {
        id: "reg-central",
        name: "中原大地",
        bounds: { x: 0.2, y: 0.2, width: 0.5, height: 0.4 },
      },
    ],
    factions: [
      {
        id: "fac-tang",
        name: "大唐",
        color: "var(--chart-4)",
        capitalLocationId: "loc-capital",
        controlledLocationIds: ["loc-capital"],
      },
    ],
    locations: [
      {
        id: "loc-capital",
        name: "长安",
        kind: "capital",
        regionId: "reg-central",
        factionId: "fac-tang",
        placement: { mapId: rootMap.id, pos: { u: 0.45, v: 0.45 } },
      },
      {
        id: "loc-cave",
        name: "幽冥古洞",
        kind: "dungeon",
        regionId: "reg-central",
        placement: { mapId: rootMap.id, pos: { u: 0.72, v: 0.62 } },
      },
      {
        id: "loc-tray",
        name: "洛阳",
        kind: "city",
      },
    ],
    edges: [
      {
        id: "edge-1",
        fromLocationId: "loc-capital",
        toLocationId: "loc-cave",
        bidirectional: true,
        distance: 120,
        terrain: "road",
      },
    ],
    zones: [
      {
        id: "zone-1",
        factionId: "fac-tang",
        mapId: rootMap.id,
        points: [
          { u: 0.3, v: 0.3 },
          { u: 0.6, v: 0.3 },
          { u: 0.5, v: 0.6 },
        ],
      },
    ],
  };
  return { doc, currentMap: rootMap, childMap };
}

function renderTerrainView(overrides: Partial<TerrainViewProps> = {}) {
  const { doc, currentMap, childMap } = createTerrainFixture();
  const onSelectionChange = vi.fn();
  const onDrillIntoMap = vi.fn();
  const onSaveTerrainParams = vi.fn();
  const onPlaceLocationAt = vi.fn();
  const onDropTrayLocation = vi.fn();
  const onUpdateLocationPos = vi.fn();

  const utils = render(
    <TerrainView
      doc={doc}
      currentMap={currentMap}
      projection={null}
      perspectiveMode="author"
      selection={null}
      onSelectionChange={onSelectionChange}
      motion={resolveMapMotion(false)}
      onDropTrayLocation={onDropTrayLocation}
      onDrillIntoMap={onDrillIntoMap}
      onSaveTerrainParams={onSaveTerrainParams}
      onPlaceLocationAt={onPlaceLocationAt}
      onUpdateLocationPos={onUpdateLocationPos}
      {...overrides}
    />,
  );

  return {
    ...utils,
    doc,
    currentMap,
    childMap,
    onSelectionChange,
    onDrillIntoMap,
    onSaveTerrainParams,
    onPlaceLocationAt,
    onDropTrayLocation,
    onUpdateLocationPos,
  };
}

describe("TerrainView & TerrainLayer", () => {
  it("亮色与暗色模式下均按 9 层顺序渲染，且源码不含硬编码十六进制色或 oklch() 字面量", () => {
    const expectedOrder = [
      "ocean",
      "coastline",
      "elevation",
      "rivers",
      "reliefs",
      "zones",
      "routes",
      "locations",
      "labels",
    ];

    const first = renderTerrainView();
    const svgLight = screen.getByTestId("terrain-layer");
    const layersLight = Array.from(svgLight.querySelectorAll(":scope > g[data-terrain-layer]")).map((el) =>
      el.getAttribute("data-terrain-layer"),
    );
    expect(layersLight).toEqual(expectedOrder);
    expect(screen.getByTestId("map-scale-bar")).toBeTruthy();
    expect(screen.getByTestId("map-compass")).toBeTruthy();
    first.unmount();

    // 暗色模式
    document.documentElement.classList.add("dark");
    renderTerrainView();
    const svgDark = screen.getByTestId("terrain-layer");
    const layersDark = Array.from(svgDark.querySelectorAll(":scope > g[data-terrain-layer]")).map((el) =>
      el.getAttribute("data-terrain-layer"),
    );
    expect(layersDark).toEqual(expectedOrder);

    // 静态约束：三份地形视图源码禁止硬编码十六进制色值、字面 oklch(、!important 与 rounded-full 按钮
    for (const file of ["TerrainLayer.tsx", "TerrainView.tsx", "TerrainNewVersionDrawer.tsx"]) {
      const src = readFileSync(resolve(__dirname, file), "utf8");
      expect(src, `${file} 不应包含硬编码十六进制色值`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${file} 不应包含字面 oklch()`).not.toMatch(/\boklch\s*\(/);
      expect(src, `${file} 不应包含 !important`).not.toContain("!important");
      expect(src, `${file} 不应使用 rounded-full 按钮`).not.toContain("rounded-full");
    }
  });

  it("主画布工具栏锁定当前版本（无模板下拉框与种子输入框），通过抽屉另存新版本后版本数 +1 且旧版本保留可撤销", () => {
    const { container, doc, currentMap, onSaveTerrainParams } = renderTerrainView();

    // 主工具栏不得包含任何随时可改模板或种子的控件
    expect(screen.queryByTestId("terrain-template-select")).toBeNull();
    expect(screen.queryByTestId("terrain-seed-input")).toBeNull();
    expect(screen.queryByTestId("terrain-sealevel-slider")).toBeNull();
    expect(container.querySelector("select")).toBeNull();

    // 只读展示当前激活版本信息
    const readonlyBadge = screen.getByTestId("terrain-readonly-version");
    expect(readonlyBadge.textContent).toContain("初版地形");
    expect(readonlyBadge.textContent).toContain("九州四海");
    expect(readonlyBadge.textContent).toContain("42109");

    // 打开「另存为新地形版本…」抽屉
    fireEvent.click(screen.getByTestId("terrain-open-version-drawer-btn"));
    expect(screen.getByTestId("terrain-version-drawer")).toBeTruthy();
    expect(screen.getByText(/切换版本只换底图，保留当前点位/)).toBeTruthy();
    expect(screen.getByTestId("terrain-drawer-preview-compare")).toBeTruthy();
    expect(screen.getByTestId("terrain-drawer-impact-box")).toBeTruthy();

    // 在抽屉中选择新模板与新种子并确认另存
    fireEvent.click(screen.getByTestId("terrain-drawer-template-archipelago"));
    const drawerSeed = screen.getByTestId("terrain-drawer-seed-input") as HTMLInputElement;
    fireEvent.change(drawerSeed, { target: { value: "77889" } });
    fireEvent.click(screen.getByTestId("terrain-drawer-confirm-btn"));

    expect(onSaveTerrainParams).toHaveBeenCalledTimes(1);
    const [savedParams, saveOpts] = onSaveTerrainParams.mock.calls[0]!;
    expect(savedParams.template).toBe("archipelago");
    expect(savedParams.seed).toBe(77889);
    expect(saveOpts?.label).toContain("破碎群岛");

    // 验证命令栈执行后版本数 +1、旧版本 ver-1 原封不动保留，且支持一步 undo 回到 ver-1
    const newVersion: MapVersion = {
      versionId: "ver-2",
      assetId: "ma_terrain_00013045",
      label: saveOpts?.label ?? "破碎群岛 v2",
      includeLocationIds: [],
      recognitions: [],
      generationParams: { ...savedParams },
      createdAt: 1_700_000_010_000,
      createdBy: "author",
    };
    const cmd = createSaveTerrainVersionCommand({
      mapId: currentMap.id,
      prevActiveVersionId: currentMap.activeVersionId,
      newVersion,
      nextPositionsByLocationId: saveOpts?.relocatedPositions,
    });
    const afterDoc = cmd.redo(doc);
    const updatedMap = afterDoc.maps.find((m) => m.id === currentMap.id)!;
    expect(updatedMap.versions).toHaveLength(2);
    expect(updatedMap.activeVersionId).toBe("ver-2");
    expect(updatedMap.versions.some((v) => v.versionId === "ver-1")).toBe(true);
    expect(updatedMap.versions.find((v) => v.versionId === "ver-1")?.generationParams?.template).toBe("nine-provinces");

    const undoneDoc = cmd.undo(afterDoc);
    const undoneMap = undoneDoc.maps.find((m) => m.id === currentMap.id)!;
    expect(undoneMap.versions).toHaveLength(1);
    expect(undoneMap.activeVersionId).toBe("ver-1");
  });

  it("使用抬高笔刷修整后可将补丁另存为修整新版本（不改当前模板与种子），也支持撤销补丁", () => {
    const { onSaveTerrainParams } = renderTerrainView();

    fireEvent.click(screen.getByTestId("terrain-mode-raise"));
    expect(screen.getByTestId("terrain-brush-controls")).toBeTruthy();
    const stage = screen.getByTestId("terrain-canvas-stage");
    fireEvent.pointerDown(stage, { button: 0, clientX: 300, clientY: 220 });
    fireEvent.pointerUp(stage, { button: 0, clientX: 300, clientY: 220 });
    expect(screen.getByTestId("terrain-patch-count").textContent).toContain("1 笔");

    fireEvent.click(screen.getByTestId("terrain-save-params-btn"));
    expect(onSaveTerrainParams).toHaveBeenCalledTimes(1);
    const [saved, opts] = onSaveTerrainParams.mock.calls[0]!;
    expect(saved.template).toBe("nine-provinces");
    expect(saved.seed).toBe(42109);
    expect(saved.patches).toHaveLength(1);
    expect(saved.patches[0]!.delta).toBeGreaterThan(0);
    expect(opts?.label).toContain("笔刷修整");

    // 撤销补丁
    fireEvent.click(screen.getByTestId("terrain-undo-patch-btn"));
    expect(screen.getByTestId("terrain-patch-count").textContent).toContain("0 笔");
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

  it("三级地名按当前缩放 zoom 遵循 LOD 显隐区间，区域名使用 textPath 弧线", () => {
    renderTerrainView();

    const regionLabel = () => screen.getByTestId("terrain-label-region:reg-central");
    const cityLabel = () => screen.getByTestId("terrain-label-loc-capital");
    const minorLabel = () => screen.getByTestId("terrain-label-loc-cave");

    // 初始 zoom = 1.0：region (0.2..2.4) 与 city (0.6..6) 可见，minor (1.4..6) 隐藏
    expect(regionLabel().querySelector("textPath")).not.toBeNull();
    expect(regionLabel().getAttribute("data-lod-visible")).toBe("true");
    expect(cityLabel().getAttribute("data-lod-visible")).toBe("true");
    expect(minorLabel().getAttribute("data-lod-visible")).toBe("false");

    // 放大 2 次（1.25^2 ≈ 1.56）：minor 显示
    const zoomInBtn = screen.getByTestId("terrain-zoom-in-btn");
    fireEvent.click(zoomInBtn);
    fireEvent.click(zoomInBtn);
    expect(minorLabel().getAttribute("data-lod-visible")).toBe("true");
    expect(regionLabel().getAttribute("data-lod-visible")).toBe("true");

    // 继续放大至 > 2.4x（1.25^5 ≈ 3.05）：region 隐去，city/minor 保留
    fireEvent.click(zoomInBtn);
    fireEvent.click(zoomInBtn);
    fireEvent.click(zoomInBtn);
    expect(regionLabel().getAttribute("data-lod-visible")).toBe("false");
    expect(cityLabel().getAttribute("data-lod-visible")).toBe("true");
    expect(minorLabel().getAttribute("data-lod-visible")).toBe("true");
  });

  it("双击子图框触发 onDrillIntoMap，从托盘拖放地点触发 onPlaceLocationAt", () => {
    const { childMap, onDrillIntoMap, onPlaceLocationAt } = renderTerrainView();

    const childFrame = screen.getByTestId("terrain-child-frame-loc-capital");
    fireEvent.doubleClick(childFrame);
    expect(onDrillIntoMap).toHaveBeenCalledTimes(1);
    expect(onDrillIntoMap).toHaveBeenCalledWith(childMap.id);

    const root = screen.getByTestId("terrain-view");
    fireEvent.drop(root, {
      clientX: 400,
      clientY: 300,
      dataTransfer: {
        types: [TRAY_LOCATION_DRAG_MIME],
        getData: (mime: string) => (mime === TRAY_LOCATION_DRAG_MIME ? "loc-tray" : ""),
      },
    });
    expect(onPlaceLocationAt).toHaveBeenCalledTimes(1);
    expect(onPlaceLocationAt.mock.calls[0]![0]).toBe("loc-tray");
    const pos = onPlaceLocationAt.mock.calls[0]![1];
    expect(pos.u).toBeGreaterThanOrEqual(0);
    expect(pos.u).toBeLessThanOrEqual(1);
    expect(pos.v).toBeGreaterThanOrEqual(0);
    expect(pos.v).toBeLessThanOrEqual(1);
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
