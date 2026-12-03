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
  createClientEmptyWorldMap,
  type MapNode,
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

    // 静态约束：两份新视图源码禁止硬编码十六进制色值、字面 oklch(、!important 与 rounded-full 按钮
    for (const file of ["TerrainLayer.tsx", "TerrainView.tsx"]) {
      const src = readFileSync(resolve(__dirname, file), "utf8");
      expect(src, `${file} 不应包含硬编码十六进制色值`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src, `${file} 不应包含字面 oklch()`).not.toMatch(/\boklch\s*\(/);
      expect(src, `${file} 不应包含 !important`).not.toContain("!important");
      expect(src, `${file} 不应使用 rounded-full 按钮`).not.toContain("rounded-full");
    }
  });

  it("切换模板、修改种子并使用抬高笔刷后更新 patches，并触发 onSaveTerrainParams", () => {
    const { onSaveTerrainParams } = renderTerrainView();

    // 切换模板
    const select = screen.getByTestId("terrain-template-select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "archipelago" } });
    expect(select.value).toBe("archipelago");

    // 修改种子
    const seedInput = screen.getByTestId("terrain-seed-input") as HTMLInputElement;
    fireEvent.change(seedInput, { target: { value: "77889" } });
    expect(seedInput.value).toBe("77889");

    // 切换抬高笔刷并在画布点击一笔
    fireEvent.click(screen.getByTestId("terrain-mode-raise"));
    expect(screen.getByTestId("terrain-brush-controls")).toBeTruthy();
    const stage = screen.getByTestId("terrain-canvas-stage");
    fireEvent.pointerDown(stage, { button: 0, clientX: 300, clientY: 220 });
    fireEvent.pointerUp(stage, { button: 0, clientX: 300, clientY: 220 });
    expect(screen.getByTestId("terrain-patch-count").textContent).toContain("1 笔");

    // 保存地形参数
    fireEvent.click(screen.getByTestId("terrain-save-params-btn"));
    expect(onSaveTerrainParams).toHaveBeenCalledTimes(1);
    const saved = onSaveTerrainParams.mock.calls[0]![0];
    expect(saved.template).toBe("archipelago");
    expect(saved.seed).toBe(77889);
    expect(saved.patches).toHaveLength(1);
    expect(saved.patches[0]!.delta).toBeGreaterThan(0);

    // 撤销补丁
    fireEvent.click(screen.getByTestId("terrain-undo-patch-btn"));
    expect(screen.getByTestId("terrain-patch-count").textContent).toContain("0 笔");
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
