// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorldMapTree } from "./WorldMapTree";
import {
  createClientEmptyWorldMap,
  type MapNode,
  type WorldAtlasDocument,
  type WorldProjectionResult,
} from "./world-map-client-types";

afterEach(() => {
  cleanup();
});

function buildAtlas(): WorldAtlasDocument {
  const base = createClientEmptyWorldMap();
  const root: MapNode = {
    id: "map-root-x",
    name: "根图大陆",
    scaleTier: "continent",
    kind: "picture-2d",
    frame: { kind: "2d", aspect: 2, northUp: true },
    versions: [],
  };
  const childVisible: MapNode = {
    id: "map-town",
    name: "青石镇",
    parentMapId: root.id,
    representsLocationId: "loc-town",
    scaleTier: "city",
    kind: "sketch-2d",
    frame: { kind: "2d", aspect: 1.5, northUp: true },
    versions: [],
  };
  const childHidden: MapNode = {
    id: "map-secret",
    name: "幽暗秘境",
    parentMapId: root.id,
    representsLocationId: "loc-secret",
    scaleTier: "site",
    kind: "sketch-2d",
    frame: { kind: "2d", aspect: 1.5, northUp: true },
    versions: [],
  };
  const grandChild: MapNode = {
    id: "map-secret-depth",
    name: "秘境最深处",
    parentMapId: "map-secret",
    representsLocationId: "loc-secret-depth",
    scaleTier: "room",
    kind: "sketch-2d",
    frame: { kind: "2d", aspect: 1.5, northUp: true },
    versions: [],
  };
  return {
    ...base,
    rootMapId: root.id,
    maps: [root, childVisible, childHidden, grandChild],
    locations: [
      { id: "loc-town", name: "青石镇", kind: "city", placement: { mapId: root.id, pos: { u: 0.4, v: 0.4 } } },
      { id: "loc-secret", name: "幽暗秘境", kind: "dungeon", placement: { mapId: root.id, pos: { u: 0.8, v: 0.8 } } },
      { id: "loc-secret-depth", name: "秘境最深处", kind: "dungeon", placement: { mapId: "map-secret", pos: { u: 0.5, v: 0.5 } } },
      { id: "loc-tavern", name: "悦来客栈", kind: "landmark", placement: { mapId: "map-town", pos: { u: 0.3, v: 0.3 } } },
    ],
  };
}

function buildPovProjection(): WorldProjectionResult {
  return {
    map: undefined,
    maxChapter: 30,
    characterPositions: [],
    characterTracks: {},
    factionRelations: [],
    timelineTicks: [],
    continuity: { issues: [] },
    disclosure: {
      reader: {
        "loc-secret": { state: "hidden" },
        "loc-secret-depth": { state: "hidden" },
      },
      pov: {
        character: "薛行之",
        byLocation: {
          "loc-town": { state: "revealed" },
          "loc-secret": { state: "hidden" },
          "loc-secret-depth": { state: "hidden" },
          "loc-tavern": { state: "rumored" },
        },
      },
    },
    byMapId: {
      "map-root-x": {
        mapId: "map-root-x",
        locations: [],
        trayCount: 0,
        childMaps: [
          { childMapId: "map-town", name: "青石镇", representsLocationId: "loc-town", exploration: "partial", anchorExtentPresent: false },
          { childMapId: "map-secret", name: "幽暗秘境", representsLocationId: "loc-secret", exploration: "hidden", anchorExtentPresent: false },
        ],
      },
      "map-secret": {
        mapId: "map-secret",
        parentMapId: "map-root-x",
        locations: [],
        trayCount: 0,
        childMaps: [
          { childMapId: "map-secret-depth", name: "秘境最深处", representsLocationId: "loc-secret-depth", exploration: "explored", anchorExtentPresent: false },
        ],
      },
    },
    activeVoyages: [],
    continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
    sourcesUsed: { jingwei: false, narrativeState: false, narrativeRelations: false, storyTime: false },
  } as unknown as WorldProjectionResult;
}

function renderTree(overrides?: Partial<React.ComponentProps<typeof WorldMapTree>>) {
  const props: React.ComponentProps<typeof WorldMapTree> = {
    doc: buildAtlas(),
    activeMapId: "map-root-x",
    onSelectMap: vi.fn(),
    onOpenCreateWizard: vi.fn(),
    ...overrides,
  };
  render(<WorldMapTree {...props} />);
  return props;
}

describe("WorldMapTree 主角视角隐藏", () => {
  it("作者视角（不传 perspectiveMode）行为不变：全部子图与孙图照常展示", () => {
    renderTree();
    expect(screen.queryByTestId("map-tree-item-map-root-x")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-town")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-secret")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-secret-depth")).toBeTruthy();
  });

  it("主角视角：投影探索度为 hidden 的子图整棵子树隐藏，partial/explored 保留", () => {
    renderTree({ projection: buildPovProjection(), perspectiveMode: "pov" });
    // 根图与已披露子图保留
    expect(screen.queryByTestId("map-tree-item-map-root-x")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-town")).toBeTruthy();
    // hidden 子图及其孙图（即使孙图本身是 explored）一并消失
    expect(screen.queryByTestId("map-tree-item-map-secret")).toBeNull();
    expect(screen.queryByTestId("map-tree-item-map-secret-depth")).toBeNull();
  });

  it("主角视角：地点数量徽标不含 hidden 地点，总数徽标只数可见地图", () => {
    renderTree({ projection: buildPovProjection(), perspectiveMode: "pov" });
    const townItem = screen.getByTestId("map-tree-item-map-town");
    // loc-tavern 是 rumored（可见），计数保留
    expect(townItem.textContent).toContain("1");
    // 目录计数 4 张图 → 隐藏 2 张后剩 2 张
    const aside = screen.getByTestId("world-map-tree");
    expect(aside.textContent).toContain("(2)");
  });

  it("主角视角：投影未覆盖父图时按 POV 披露表兜底隐藏代表地点为 hidden 的子图", () => {
    const projection = buildPovProjection();
    // 抹掉 byMapId 里的父图分组，模拟投影未产出该父图数据
    const stripped = {
      ...projection,
      byMapId: {},
    } as unknown as WorldProjectionResult;
    renderTree({ projection: stripped, perspectiveMode: "pov" });
    expect(screen.queryByTestId("map-tree-item-map-town")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-secret")).toBeNull();
  });

  it("主角视角：孤儿提根图不隐藏（骨架保留），根图永不隐藏", () => {
    const doc = buildAtlas();
    const orphan: MapNode = {
      id: "map-orphan",
      name: "失落残图",
      parentMapId: "map-nonexistent-parent",
      representsLocationId: "loc-secret",
      scaleTier: "region",
      kind: "sketch-2d",
      frame: { kind: "2d", aspect: 2, northUp: true },
      versions: [],
    };
    const withOrphan: WorldAtlasDocument = { ...doc, maps: [...doc.maps, orphan] };
    renderTree({
      doc: withOrphan,
      projection: buildPovProjection(),
      perspectiveMode: "pov",
    });
    expect(screen.queryByTestId("map-tree-item-map-root-x")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-orphan")).toBeTruthy();
  });

  it("projection 为 null 时 pov 模式不隐藏任何节点（投影未加载完成前不误伤）", () => {
    renderTree({ projection: null, perspectiveMode: "pov" });
    expect(screen.queryByTestId("map-tree-item-map-secret")).toBeTruthy();
    expect(screen.queryByTestId("map-tree-item-map-secret-depth")).toBeTruthy();
  });
});
