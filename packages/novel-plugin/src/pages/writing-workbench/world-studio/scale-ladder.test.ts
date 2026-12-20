import { describe, expect, it } from "vitest";

import {
  ATLAS_COMFORTABLE_WIDTH,
  ATLAS_INSPECTOR_MIN_WIDTH,
  ATLAS_INSPECTOR_WIDTH,
  ATLAS_MIN_CANVAS_WIDTH,
  ATLAS_TREE_MIN_WIDTH,
  ATLAS_TREE_WIDTH,
  DEFAULT_ATLAS_SIDEBAR_PREFERENCES,
  loadAtlasSidebarPreferences,
  planAtlasSidePanels,
  resolveAtlasLayoutStorageKey,
  resolveAtlasResponsiveLayout,
  saveAtlasSidebarPreferences,
} from "./atlas-layout";
import {
  buildScaleLadder,
  mapKindDimension,
  resolveDimensionTarget,
  scaleTierDimension,
} from "./scale-ladder";
import { createClientEmptyWorldMap, type MapNode, type WorldAtlasDocument } from "./world-map-client-types";

function map(partial: Pick<MapNode, "id" | "name" | "scaleTier" | "kind"> & Partial<MapNode>): MapNode {
  const frame: MapNode["frame"] = partial.kind === "planet-3d"
    ? { kind: "planet", radiusKm: 6371, textureKind: "bundled-earth" }
    : partial.kind === "star-map-3d"
      ? { kind: "space", unit: "AU", extent: 60 }
      : { kind: "2d", aspect: 2, northUp: true };
  return { frame, versions: [], ...partial } as MapNode;
}

function atlas(maps: MapNode[], rootMapId: string): WorldAtlasDocument {
  return { ...createClientEmptyWorldMap(), rootMapId, maps };
}

/** 只有 2D 区域根图 + 城镇子图（新书最常见的形态）。 */
const flatDoc = atlas([
  map({ id: "root", name: "关中", scaleTier: "region", kind: "sketch-2d" }),
  map({ id: "city", name: "樊川区", parentMapId: "root", scaleTier: "city", kind: "sketch-2d" }),
], "root");

/** 星系 → 星球 → 区域 → 城镇的全尺度链。 */
const fullDoc = atlas([
  map({ id: "galaxy", name: "银河", scaleTier: "galaxy", kind: "star-map-3d" }),
  map({ id: "planet", name: "地球", parentMapId: "galaxy", scaleTier: "planet", kind: "planet-3d" }),
  map({ id: "region", name: "关中", parentMapId: "planet", scaleTier: "region", kind: "picture-2d" }),
  map({ id: "city", name: "樊川区", parentMapId: "region", scaleTier: "city", kind: "sketch-2d" }),
], "galaxy");

function byId(doc: WorldAtlasDocument, id: string): MapNode {
  return doc.maps.find((m) => m.id === id)!;
}

describe("scale-ladder：尺度阶梯与 2D/3D 维度切换", () => {
  it("图种与尺度的天然维度：星系/恒星系/星球是 3D，大陆及以下是 2D", () => {
    expect(mapKindDimension("planet-3d")).toBe("3d");
    expect(mapKindDimension("star-map-3d")).toBe("3d");
    expect(mapKindDimension("terrain-2d")).toBe("2d");
    expect(mapKindDimension("sketch-2d")).toBe("2d");
    expect(scaleTierDimension("galaxy")).toBe("3d");
    expect(scaleTierDimension("star-system")).toBe("3d");
    expect(scaleTierDimension("planet")).toBe("3d");
    expect(scaleTierDimension("continent")).toBe("2d");
    expect(scaleTierDimension("site")).toBe("2d");
  });

  it("只有 2D 层时：3D 按钮给出「顶层补上层 + 预选星球」，比根图大的尺度走 wrap-root，更细的尺度挂子图", () => {
    const current = byId(flatDoc, "root");
    const to3d = resolveDimensionTarget(flatDoc, current, "3d");
    expect(to3d.action).toEqual({ type: "create", preset: { mode: "wrap-root", scaleTier: "planet" } });
    expect(resolveDimensionTarget(flatDoc, current, "2d").action).toEqual({ type: "current", mapId: "root" });

    const ladder = buildScaleLadder(flatDoc, current);
    expect(ladder.map((s) => s.tier)).toEqual(["galaxy", "star-system", "planet", "continent", "region", "city", "site"]);
    const step = (tier: string) => ladder.find((s) => s.tier === tier)!;
    expect(step("region").action).toEqual({ type: "current", mapId: "root" });
    expect(step("city").action).toEqual({ type: "navigate", mapId: "city", direction: "drill" });
    expect(step("planet").action).toEqual({ type: "create", preset: { mode: "wrap-root", scaleTier: "planet" } });
    expect(step("galaxy").action).toEqual({ type: "create", preset: { mode: "wrap-root", scaleTier: "galaxy" } });
    // 本书没有「场所」：挂到当前路径上最深的、比它大的那张图（当前区域根图）下面
    expect(step("site").action).toEqual({ type: "create", preset: { mode: "child", parentMapId: "root", scaleTier: "site" } });
  });

  it("全尺度链：2D ⇄ 3D 走最近的另一维度地图（区域往上回星球、星球往下钻区域）", () => {
    const region = byId(fullDoc, "region");
    expect(resolveDimensionTarget(fullDoc, region, "3d").action).toEqual({ type: "navigate", mapId: "planet", direction: "back" });
    const planet = byId(fullDoc, "planet");
    expect(resolveDimensionTarget(fullDoc, planet, "2d").action).toEqual({ type: "navigate", mapId: "region", direction: "drill" });
    const city = byId(fullDoc, "city");
    expect(resolveDimensionTarget(fullDoc, city, "3d").action).toEqual({ type: "navigate", mapId: "planet", direction: "back" });

    const ladder = buildScaleLadder(fullDoc, planet);
    const step = (tier: string) => ladder.find((s) => s.tier === tier)!;
    expect(step("galaxy").action).toEqual({ type: "navigate", mapId: "galaxy", direction: "back" });
    expect(step("planet").action).toEqual({ type: "current", mapId: "planet" });
    expect(step("city").action).toEqual({ type: "navigate", mapId: "city", direction: "drill" });
    // 星球与区域之间缺「大陆」：挂到路径上最深的、比大陆大的图（当前星球）下面
    expect(step("continent").action).toEqual({ type: "create", preset: { mode: "child", parentMapId: "planet", scaleTier: "continent" } });
    // 根图是星系，「恒星系」比根图细：不走 wrap-root，挂到星系下
    expect(step("star-system").action).toEqual({ type: "create", preset: { mode: "child", parentMapId: "galaxy", scaleTier: "star-system" } });
  });

  it("只有 3D 层时：2D 按钮给出「在当前图下新建大陆」", () => {
    const doc = atlas([map({ id: "planet", name: "地球", scaleTier: "planet", kind: "planet-3d" })], "planet");
    expect(resolveDimensionTarget(doc, byId(doc, "planet"), "2d").action).toEqual({
      type: "create",
      preset: { mode: "child", parentMapId: "planet", scaleTier: "continent" },
    });
  });
});

describe("atlas-layout：外壳变窄时保住画布宽度", () => {
  it("三栏放得下时不动；画布不足时先收检查器再收目录树；宽度未知不动", () => {
    const both = { treeOpen: true, inspectorOpen: true };
    expect(ATLAS_COMFORTABLE_WIDTH).toBe(ATLAS_TREE_WIDTH + ATLAS_INSPECTOR_WIDTH + ATLAS_MIN_CANVAS_WIDTH);
    expect(planAtlasSidePanels(ATLAS_COMFORTABLE_WIDTH, both)).toEqual(both);
    // 真机 1440 宽、左右栏都展开时外壳约 630px：画布只剩约 170px → 收检查器（画布约 434px 仍不足）→ 再收目录树
    expect(planAtlasSidePanels(630, both)).toEqual({ treeOpen: false, inspectorOpen: false });
    // 外壳 800px：只收检查器即可（画布 604px）
    expect(planAtlasSidePanels(800, both)).toEqual({ treeOpen: true, inspectorOpen: false });
    // 作者已收起检查器：只要画布够就保留目录树
    expect(planAtlasSidePanels(700, { treeOpen: true, inspectorOpen: false })).toEqual({ treeOpen: true, inspectorOpen: false });
    expect(planAtlasSidePanels(0, both)).toEqual(both);
  });

  it("resolveAtlasResponsiveLayout：窄屏临时限宽或临时收起不覆盖原偏好，拉宽后完整恢复，支持窄屏手动强制展开", () => {
    const customPrefs = {
      treeWidth: 260,
      inspectorWidth: 340,
      treeOpen: true,
      inspectorOpen: true,
    };

    // 宽屏 1280px：sideBudget = 800 >= 260 + 340，原样保留自定义宽度
    const wide = resolveAtlasResponsiveLayout(1280, customPrefs);
    expect(wide.treeOpen).toBe(true);
    expect(wide.inspectorOpen).toBe(true);
    expect(wide.treeWidth).toBe(260);
    expect(wide.inspectorWidth).toBe(340);
    expect(wide.temporarilyClamped).toBe(false);

    // 中屏 980px：sideBudget = 500，两栏最小和 156+220=376 <= 500，两栏仍开启但检查器临时限宽到 240px
    const medium = resolveAtlasResponsiveLayout(980, customPrefs);
    expect(medium.treeOpen).toBe(true);
    expect(medium.inspectorOpen).toBe(true);
    expect(medium.treeWidth).toBe(260);
    expect(medium.inspectorWidth).toBe(240);
    expect(medium.temporarilyClamped).toBe(true);

    // 较窄 800px：sideBudget = 320 < 376，先临时收起检查器，目录树保留 260px
    const narrow = resolveAtlasResponsiveLayout(800, customPrefs);
    expect(narrow.treeOpen).toBe(true);
    expect(narrow.inspectorOpen).toBe(false);
    expect(narrow.treeWidth).toBe(260);
    expect(narrow.temporarilyClamped).toBe(true);

    // 极窄 600px：sideBudget = 120 < ATLAS_TREE_MIN_WIDTH(156)，两栏均临时收起
    const compact = resolveAtlasResponsiveLayout(600, customPrefs);
    expect(compact.treeOpen).toBe(false);
    expect(compact.inspectorOpen).toBe(false);

    // 极窄下作者手动点「展开目录」：尊重 manualOverrides 展开目录并夹紧到最小可用宽度
    const manualTree = resolveAtlasResponsiveLayout(600, customPrefs, { treeOpen: true });
    expect(manualTree.treeOpen).toBe(true);
    expect(manualTree.treeWidth).toBeGreaterThanOrEqual(ATLAS_TREE_MIN_WIDTH);
    expect(ATLAS_INSPECTOR_MIN_WIDTH).toBeGreaterThan(ATLAS_TREE_MIN_WIDTH);

    // 重新拉宽回 1280px：输入同一个 customPrefs，立即恢复 260 / 340
    const restored = resolveAtlasResponsiveLayout(1280, customPrefs);
    expect(restored.treeWidth).toBe(260);
    expect(restored.inspectorWidth).toBe(340);
    expect(restored.treeOpen).toBe(true);
    expect(restored.inspectorOpen).toBe(true);
  });

  it("按工作区与书籍隔离保存侧栏偏好", () => {
    const store = new Map<string, string>();
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { pathname: "/next/books/b1" },
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => { store.set(k, v); },
        },
      },
    });
    try {
      expect(loadAtlasSidebarPreferences("book-a")).toEqual(DEFAULT_ATLAS_SIDEBAR_PREFERENCES);
      saveAtlasSidebarPreferences("book-a", { treeWidth: 240, inspectorWidth: 320, treeOpen: true, inspectorOpen: false });
      saveAtlasSidebarPreferences("book-b", { treeWidth: 180, inspectorWidth: 400, treeOpen: false, inspectorOpen: true });
      saveAtlasSidebarPreferences("book-a", { treeWidth: 300, inspectorWidth: 280, treeOpen: true, inspectorOpen: true }, "atlas-lab");

      expect(resolveAtlasLayoutStorageKey("book-a", "workbench")).not.toBe(resolveAtlasLayoutStorageKey("book-a", "atlas-lab"));
      expect(loadAtlasSidebarPreferences("book-a")).toEqual({
        treeWidth: 240,
        inspectorWidth: 320,
        treeOpen: true,
        inspectorOpen: false,
      });
      expect(loadAtlasSidebarPreferences("book-b")).toEqual({
        treeWidth: 180,
        inspectorWidth: 400,
        treeOpen: false,
        inspectorOpen: true,
      });
      expect(loadAtlasSidebarPreferences("book-a", "atlas-lab")).toEqual({
        treeWidth: 300,
        inspectorWidth: 280,
        treeOpen: true,
        inspectorOpen: true,
      });
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
    }
  });
});
