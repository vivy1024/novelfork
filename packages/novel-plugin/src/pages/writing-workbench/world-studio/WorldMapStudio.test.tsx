// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const mockFetchJson = vi.fn();
const mockFitView = vi.fn();
const mockZoomIn = vi.fn();
const mockZoomOut = vi.fn();
const mockSetViewport = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => mockFetchJson(...args),
  useAuthorizedMediaUrl: (src: string | null | undefined) => src ?? null,
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    constructor(message: string, status?: number) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ViewportPortal: ({ children }: { children: ReactNode }) => <div data-testid="mock-viewport-portal">{children}</div>,
  useReactFlow: () => ({
    screenToFlowPosition: (pt: { x: number; y: number }) => pt,
    fitView: (...args: unknown[]) => mockFitView(...args),
    zoomIn: (...args: unknown[]) => mockZoomIn(...args),
    zoomOut: (...args: unknown[]) => mockZoomOut(...args),
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    setViewport: (...args: unknown[]) => mockSetViewport(...args),
  }),
  ReactFlow: ({
    nodes = [],
    edges = [],
    onNodeClick,
    onNodeDoubleClick,
    children,
  }: {
    nodes?: Array<{ id: string; type: string; data: Record<string, unknown> }>;
    edges?: Array<{ id: string; source: string; target: string; data?: Record<string, unknown> }>;
    onNodeClick?: (event: unknown, node: { id: string; type: string }) => void;
    onNodeDoubleClick?: (event: unknown, node: { id: string; type: string }) => void;
    children?: ReactNode;
  }) => (
    <div data-testid="mock-reactflow" data-node-count={nodes.length} data-edge-count={edges.length}>
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          data-testid={`rf-node-${node.id}`}
          data-node-type={node.type}
          data-has-child-map={String(Boolean(node.data.childMapId))}
          data-dimmed={String(Boolean(node.data.dimmed))}
          onClick={() => onNodeClick?.({}, node)}
          onDoubleClick={() => onNodeDoubleClick?.({}, node)}
        >
          {String(node.data.name ?? node.id)}
        </button>
      ))}
      {edges.map((edge) => (
        <div
          key={edge.id}
          data-testid={`rf-edge-${edge.id}`}
          data-highlighted={String(Boolean(edge.data?.highlighted))}
          data-dimmed={String(Boolean(edge.data?.dimmed))}
        />
      ))}
      {children}
    </div>
  ),
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  BaseEdge: () => null,
  EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
  getBezierPath: () => ["M0,0 L10,10", 5, 5],
  getStraightPath: () => ["M0,0 L10,10", 5, 5],
}));

import { WorldMapStudio } from "./WorldMapStudio";
import { buildMapTree } from "./WorldMapTree";
import { buildViewportTransitionOptions, resolveMapMotion } from "./map-motion";
import {
  createAddLocationCommand,
  createCommandHistoryState,
  createMoveLocationCommand,
  MAX_MAP_COMMAND_HISTORY,
  pushCommandToHistory,
  redoCommandInHistory,
  undoCommandInHistory,
} from "./useMapCommandHistory";
import {
  computeScaleBar,
  createClientEmptyWorldMap,
  type WorldAtlasDocument,
} from "./world-map-client-types";

/** 构造贴合《这个世界修仙讲科学》结构的分层 v2 地图测试样例：关中 → 樊川 → 中转站（地表/矿井叠层）+ 待放置托盘。 */
function buildSampleAtlas(): WorldAtlasDocument {
  return {
    schemaVersion: 2,
    rootMapId: "map-guanzhong",
    scale: {
      unit: "km",
      pixelsPerUnit: 1,
      travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 },
    },
    maps: [
      {
        id: "map-guanzhong",
        name: "关中",
        scaleTier: "region",
        kind: "picture-2d",
        frame: { kind: "2d", aspect: 2, extentKm: { w: 120, h: 60 }, northUp: true },
        versions: [],
      },
      {
        id: "map-fanchuan",
        name: "樊川区",
        parentMapId: "map-guanzhong",
        representsLocationId: "loc-fanchuan",
        scaleTier: "city",
        kind: "sketch-2d",
        frame: { kind: "2d", aspect: 1.6, extentKm: { w: 16, h: 10 }, northUp: true },
        versions: [],
      },
      {
        id: "map-hub-surface",
        name: "麻坪中转站（地表）",
        parentMapId: "map-fanchuan",
        representsLocationId: "loc-hub",
        scaleTier: "site",
        kind: "sketch-2d",
        stack: { order: 0, layerKind: "surface", label: "地表" },
        frame: { kind: "2d", aspect: 1.5, northUp: true },
        versions: [],
      },
      {
        id: "map-hub-mine",
        name: "终南三号矿深井",
        parentMapId: "map-fanchuan",
        representsLocationId: "loc-hub",
        scaleTier: "site",
        kind: "sketch-2d",
        stack: { order: -1, layerKind: "underground", label: "矿井" },
        frame: { kind: "2d", aspect: 1.5, northUp: true },
        versions: [],
      },
    ],
    archivedMaps: [
      {
        id: "map-old-archived",
        name: "旧版樊川草图",
        parentMapId: "map-guanzhong",
        scaleTier: "city",
        kind: "sketch-2d",
        frame: { kind: "2d", aspect: 2, northUp: true },
        versions: [],
        archiveMeta: { reason: "rebuild", archivedAt: 1_700_000_000_000 },
      },
    ],
    regions: [],
    locations: [
      {
        id: "loc-fanchuan",
        name: "樊川区",
        kind: "city",
        placement: { mapId: "map-guanzhong", pos: { u: 0.45, v: 0.6 } },
        factionId: "fac-1",
        jingweiEntryId: "ent-fanchuan",
        attributes: { 勒: 1.2 },
      },
      {
        id: "loc-xijing",
        name: "西京市",
        kind: "capital",
        placement: { mapId: "map-guanzhong", pos: { u: 0.3, v: 0.35 } },
        factionId: "fac-1",
        attributes: { 勒: 2.8 },
      },
      {
        id: "loc-hub",
        name: "麻坪货运中转站",
        kind: "landmark",
        parentLocationId: "loc-fanchuan",
        placement: { mapId: "map-fanchuan", pos: { u: 0.52, v: 0.48 } },
      },
      {
        id: "loc-mine-shaft",
        name: "深井三号巷道",
        kind: "dungeon",
        parentLocationId: "loc-hub",
        placement: { mapId: "map-hub-mine", pos: { u: 0.4, v: 0.7 } },
      },
      // 未落位托盘地点（模拟 v1 earth 迁移）
      {
        id: "loc-tray-1",
        name: "杜陵镇",
        kind: "city",
      },
      {
        id: "loc-tray-2",
        name: "樊川四高",
        kind: "sect",
      },
    ],
    edges: [
      {
        id: "edge-gz-1",
        fromLocationId: "loc-fanchuan",
        toLocationId: "loc-xijing",
        bidirectional: true,
        distance: 28,
        terrain: "road",
        label: "樊川专线",
      },
    ],
    factions: [
      {
        id: "fac-1",
        name: "西京灵科署",
        color: "#2563eb",
        capitalLocationId: "loc-xijing",
        controlledLocationIds: ["loc-xijing", "loc-fanchuan"],
      },
    ],
    zones: [],
    characterPins: [
      { id: "pin-1", characterName: "薛行之", locationId: "loc-fanchuan", chapterNumber: 1, source: "author" },
    ],
    voyages: [],
    stages: [
      {
        id: "stage-1",
        name: "寒门助修 · 樊川",
        status: "confirmed",
        source: "author",
        mapIds: ["map-fanchuan"],
        role: "main",
        chapterRange: { from: 1, to: 90 },
        protagonistStage: "胎息 → 练气三层",
        factions: [],
        resources: [],
        rivals: [],
        coreEvents: [],
        evidenceChapters: [],
      },
    ],
    annotations: {},
  };
}

function setupMockApi(atlasOverride?: WorldAtlasDocument) {
  const baseDoc = atlasOverride ?? buildSampleAtlas();
  mockFetchJson.mockReset();
  mockFitView.mockReset();
  mockZoomIn.mockReset();
  mockZoomOut.mockReset();
  mockSetViewport.mockReset();

  mockFetchJson.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.includes("/world-map?")) {
      return {
        ok: true,
        map: baseDoc,
        revision: "rev-v2-001",
        syncCandidates: {
          locations: [{ id: "ent-sync-1", title: "南山灵城", category: "locations" }],
          factions: [],
        },
        projection: {
          map: baseDoc,
          maxChapter: 5,
          characterPositions: [
            {
              characterName: "薛行之",
              locationId: "loc-fanchuan",
              locationName: "樊川区",
              chapterNumber: 1,
              source: "author",
              mapId: "map-guanzhong",
              pos: { u: 0.45, v: 0.6 },
            },
          ],
          characterTracks: {},
          factionRelations: [],
          timelineTicks: [],
          continuity: { issues: [], checkedCharacters: ["薛行之"], checkedPairs: 0 },
          continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
          disclosure: {
            reader: {
              "loc-fanchuan": { state: "revealed", source: "derived", revealedChapter: 1, retired: false },
              "loc-xijing": { state: "hidden", source: "override", revealedChapter: 10, retired: false },
            },
          },
          byMapId: {},
          activeVoyages: [],
          sourcesUsed: { jingwei: true, narrativeState: false, narrativeRelations: false, storyTime: false },
        },
      };
    }
    if (method === "PUT" && url.endsWith("/world-map")) {
      const parsed = JSON.parse(init?.body ?? "{}") as { map: WorldAtlasDocument };
      return { ok: true, map: parsed.map, revision: "rev-v2-002" };
    }
    if (method === "POST" && url.endsWith("/world-map/rebuild")) {
      const req = JSON.parse(init?.body ?? "{}") as { mapId: string; kind: WorldAtlasDocument["maps"][number]["kind"] };
      const rebuiltId = "map-rebuilt-01";
      const nextMaps = baseDoc.maps.map((m) => (m.id === req.mapId ? { ...m, id: rebuiltId, kind: req.kind } : m));
      return {
        ok: true,
        map: { ...baseDoc, rootMapId: req.mapId === baseDoc.rootMapId ? rebuiltId : baseDoc.rootMapId, maps: nextMaps },
        revision: "rev-rebuilt",
        newMapId: rebuiltId,
        migratedPlacements: 2,
        trayPlacements: 0,
      };
    }
    if (method === "POST" && url.endsWith("/world-map/restore-archived")) {
      return { ok: true, map: baseDoc, revision: "rev-restored-archived" };
    }
    if (method === "POST" && url.endsWith("/world-map/wrap-root")) {
      const req = JSON.parse(init?.body ?? "{}") as { name: string; scaleTier: WorldAtlasDocument["maps"][number]["scaleTier"]; kind: WorldAtlasDocument["maps"][number]["kind"] };
      const newRootId = "map-wrapped-root";
      const wrappedDoc: WorldAtlasDocument = {
        ...baseDoc,
        rootMapId: newRootId,
        maps: [
          {
            id: newRootId,
            name: req.name,
            scaleTier: req.scaleTier,
            kind: req.kind,
            frame: { kind: "2d", aspect: 2, northUp: true },
            versions: [],
          },
          ...baseDoc.maps.map((m) => (m.id === baseDoc.rootMapId ? { ...m, parentMapId: newRootId } : m)),
        ],
      };
      return { ok: true, map: wrappedDoc, revision: "rev-wrapped", newRootMapId };
    }
    if (method === "POST" && url.endsWith("/world-map/delete-map")) {
      const req = JSON.parse(init?.body ?? "{}") as { mapId: string };
      return {
        ok: true,
        map: { ...baseDoc, maps: baseDoc.maps.filter((m) => m.id !== req.mapId) },
        revision: "rev-deleted",
        reparentedChildMapIds: [],
        trayLocationIds: [],
      };
    }
    if (method === "GET" && url.endsWith("/world-map/history")) {
      return { ok: true, history: [] };
    }
    if (method === "POST" && url.endsWith("/world-map/query")) {
      return {
        ok: true,
        kind: "route",
        result: {
          reachable: true,
          totalDistance: 28,
          totalHours: 7,
          formattedDuration: "7 小时",
          path: [
            { locationId: "loc-fanchuan", name: "樊川区" },
            { locationId: "loc-xijing", name: "西京市" },
          ],
          legs: [{ edgeId: "edge-gz-1", from: "loc-fanchuan", to: "loc-xijing", terrain: "road", distance: 28, hours: 7 }],
          blockedNotes: [],
        },
      };
    }
    return { ok: true };
  });
}

afterEach(() => {
  cleanup();
});

describe("WorldMapStudio (阶段 2 · 分层外壳与 2D 平面图)", () => {
  it("渲染目录树、面包屑与 2D 画布，支持子图双击钻入、叠层标签切换与面包屑返回", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);

    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());
    expect(screen.getByTestId("world-map-tree")).toBeTruthy();
    expect(screen.getByTestId("map-tree-item-map-guanzhong")).toBeTruthy();
    expect(screen.getByTestId("map-tree-item-map-fanchuan")).toBeTruthy();
    expect(screen.getByTestId("rf-node-loc-fanchuan").getAttribute("data-has-child-map")).toBe("true");
    // 比例尺、指北针、自动图例与数值专题着色开关均可见
    expect(screen.getByTestId("map-scale-bar")).toBeTruthy();
    expect(screen.getByTestId("map-compass")).toBeTruthy();
    expect(screen.getByTestId("map-auto-legend")).toBeTruthy();
    expect(screen.getByTestId("thematic-attr-勒")).toBeTruthy();

    // 双击「樊川区」节点钻入子图
    fireEvent.doubleClick(screen.getByTestId("rf-node-loc-fanchuan"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("关中");
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("樊川区");
    expect(screen.getByTestId("sketch-2d-grid")).toBeTruthy();

    // 再双击「麻坪货运中转站」钻入其地表层，应展示「矿井｜地表」叠层标签栏
    fireEvent.doubleClick(screen.getByTestId("rf-node-loc-hub"));
    expect(screen.getByTestId("world-map-stack-tabs")).toBeTruthy();
    expect(screen.getByTestId("stack-tab-map-hub-mine").textContent).toContain("矿井");
    expect(screen.getByTestId("stack-tab-map-hub-surface").textContent).toContain("地表");

    // 切换到「矿井」叠层
    fireEvent.click(screen.getByTestId("stack-tab-map-hub-mine"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-hub-mine");
    expect(screen.getByTestId("rf-node-loc-mine-shaft")).toBeTruthy();

    // 点击面包屑祖先「关中」直接返回顶层
    fireEvent.click(screen.getByTestId("breadcrumb-item-map-guanzhong"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-guanzhong");
  });

  it("彻底下线旧四模式切换、画风切换、智能排图与在线瓦片入口", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());

    expect(screen.queryByTestId("basemap-mode-switcher")).toBeNull();
    expect(screen.queryByTestId("world-map-smart-layout")).toBeNull();
    expect(screen.queryByLabelText("底图模式")).toBeNull();
    expect(screen.queryByLabelText("快捷切换画风")).toBeNull();
    expect(screen.queryByLabelText("舆图画风")).toBeNull();
    expect(screen.queryByLabelText("启用在线瓦片")).toBeNull();
    expect(screen.queryByText(/真实地球|架空大陆|自定义底图|自由拓扑/)).toBeNull();
    expect(screen.queryByText(/现代舆图|古卷羊皮|水墨山河/)).toBeNull();
    expect(screen.queryByText(/智能排图/)).toBeNull();
  });

  it("目录树对孤儿地图自动提根展示，绝不静默丢弃", () => {
    const doc = buildSampleAtlas();
    const withOrphan: WorldAtlasDocument = {
      ...doc,
      maps: [
        ...doc.maps,
        {
          id: "map-orphan",
          name: "失联秘境",
          parentMapId: "map-missing-parent",
          scaleTier: "site",
          kind: "sketch-2d",
          frame: { kind: "2d", aspect: 1.5, northUp: true },
          versions: [],
        },
      ],
    };
    const built = buildMapTree(withOrphan);
    const orphanRoot = built.roots.find((r) => r.map.id === "map-orphan");
    expect(orphanRoot).toBeTruthy();
    expect(orphanRoot?.isOrphanPromoted).toBe(true);
  });

  it("待放置托盘展示未落位地点并支持无障碍点击放到画布中心及撤销", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("placement-tray")).toBeTruthy());

    expect(screen.getByTestId("tray-location-loc-tray-1")).toBeTruthy();
    expect(screen.getByTestId("tray-location-loc-tray-2")).toBeTruthy();

    // 点击「放中心」将「杜陵镇」落位到当前关中图
    fireEvent.click(screen.getByTestId("tray-place-center-loc-tray-1"));
    expect(screen.queryByTestId("tray-location-loc-tray-1")).toBeNull();
    expect(screen.getByTestId("rf-node-loc-tray-1")).toBeTruthy();

    // 点击撤销按钮可一步撤回至托盘
    fireEvent.click(screen.getByTestId("map-tool-undo"));
    expect(screen.getByTestId("tray-location-loc-tray-1")).toBeTruthy();
    expect(screen.queryByTestId("rf-node-loc-tray-1")).toBeNull();
  });

  it("建图向导按尺度动态过滤图种，全部五类图种（含地形图/星球/星图）均已解锁可选", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("map-tree-create-btn")).toBeTruthy());

    fireEvent.click(screen.getByTestId("map-tree-create-btn"));
    await waitFor(() => expect(screen.getByTestId("map-create-wizard")).toBeTruthy());

    // 切到「星球」尺度：列出 planet-3d，已启用可选
    fireEvent.click(screen.getByTestId("wizard-scale-planet"));
    const planetKindBtn = screen.getByTestId("wizard-kind-planet-3d") as HTMLButtonElement;
    expect(planetKindBtn.disabled).toBe(false);
    expect(planetKindBtn.getAttribute("data-coming-soon")).toBe("false");

    // 切到「恒星系」尺度：列出 star-map-3d，已启用可选
    fireEvent.click(screen.getByTestId("wizard-scale-star-system"));
    const starKindBtn = screen.getByTestId("wizard-kind-star-map-3d") as HTMLButtonElement;
    expect(starKindBtn.disabled).toBe(false);
    expect(starKindBtn.getAttribute("data-coming-soon")).toBe("false");

    // 切到「大陆/洲」尺度：terrain-2d 已解锁可选
    fireEvent.click(screen.getByTestId("wizard-scale-continent"));
    const terrainKindBtn = screen.getByTestId("wizard-kind-terrain-2d") as HTMLButtonElement;
    expect(terrainKindBtn.disabled).toBe(false);

    // 切到「城镇」尺度：列出 sketch-2d 与 picture-2d，且允许创建提交
    fireEvent.click(screen.getByTestId("wizard-scale-city"));
    expect((screen.getByTestId("wizard-kind-sketch-2d") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("wizard-kind-picture-2d") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("地图名称"), { target: { value: "杜陵镇平面图" } });
    fireEvent.click(screen.getByTestId("wizard-submit-btn"));

    await waitFor(() => expect(screen.queryByTestId("map-create-wizard")).toBeNull());
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("杜陵镇平面图");
  });

  it("支持舞台卡新增与地图设置里的重建抽屉（迁移预览 + 撤销归档）与就地删除确认", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());

    // 切换到「舞台」Tab 并新增一条舞台卡
    fireEvent.click(screen.getByTestId("inspector-tab-stage"));
    expect(screen.getByTestId("stage-inspector-tab")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("新舞台名称"), { target: { value: "废案重译 · 西京" } });
    fireEvent.click(screen.getByTestId("stage-create-btn"));
    expect(screen.getByText("废案重译 · 西京")).toBeTruthy();

    // 先切到非根子图「樊川区」，检查设置里的重建抽屉与就地删除
    fireEvent.click(screen.getByTestId("map-tree-item-map-fanchuan"));
    fireEvent.click(screen.getByTestId("inspector-tab-settings"));
    fireEvent.click(screen.getByTestId("inspector-rebuild-layer-btn"));
    await waitFor(() => expect(screen.getByTestId("rebuild-layer-drawer")).toBeTruthy());
    expect(screen.getByTestId("rebuild-migration-preview").textContent).toContain("将自动迁移");
    expect(screen.getByTestId("archived-map-map-old-archived")).toBeTruthy();
    fireEvent.click(screen.getByTestId("restore-archived-map-old-archived"));
    await waitFor(() => expect(screen.queryByTestId("rebuild-layer-drawer")).toBeNull());

    // 就地删除确认（不弹 window.confirm）
    fireEvent.click(screen.getByTestId("inspector-delete-map-btn"));
    expect(screen.getByTestId("delete-map-inline-confirm")).toBeTruthy();
  });

  it("主角视角切换启用战争迷雾并隐藏未披露地点", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-xijing")).toBeTruthy());

    fireEvent.click(screen.getByTestId("perspective-pov-btn"));
    expect(screen.getByTestId("world-map-fog-layer")).toBeTruthy();
    expect(screen.queryByTestId("rf-node-loc-xijing")).toBeNull();
    expect(screen.getByTestId("rf-node-loc-fanchuan")).toBeTruthy();
  });

  it("支持键盘 Enter 钻入、Backspace 返回、快捷键切工具（输入框聚焦时忽略）及顶层补上层 wrap-root", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-fanchuan")).toBeTruthy());

    // 选中「樊川区」后按 Enter 钻入子图
    fireEvent.click(screen.getByTestId("rf-node-loc-fanchuan"));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");

    // 按 M 切到测距工具，再按 Esc 回到选择工具，再按 Backspace 返回上一层「关中」
    fireEvent.keyDown(window, { key: "m" });
    expect(screen.getByTestId("map-tool-measure").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("map-tool-select").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-guanzhong");

    // 输入框获得焦点时，按 M 不应切换工具
    const input = screen.getByLabelText("新地点名称");
    fireEvent.keyDown(input, { key: "m" });
    expect(screen.getByTestId("map-tool-select").getAttribute("aria-pressed")).toBe("true");

    // 左侧目录树点「在顶层上方补一层」调 POST /wrap-root
    fireEvent.click(screen.getByTestId("map-tree-wrap-root-btn"));
    await waitFor(() => expect(screen.getByTestId("map-create-wizard")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("地图名称"), { target: { value: "九州大陆" } });
    fireEvent.click(screen.getByTestId("wizard-submit-btn"));
    await waitFor(() => {
      const wrapCall = mockFetchJson.mock.calls.find((call) => String(call[0]).endsWith("/world-map/wrap-root"));
      expect(wrapCall).toBeTruthy();
    });
  });

  it("切到 terrain-2d 与 planet-3d 节点时分别挂载真实地形图与 3D/降级视图，且 prefers-reduced-motion 下不生成缩放时长", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const base = buildSampleAtlas();
      const withExtraKinds: WorldAtlasDocument = {
        ...base,
        maps: [
          ...base.maps,
          {
            id: "map-terrain",
            name: "九州地形图",
            parentMapId: "map-guanzhong",
            scaleTier: "continent",
            kind: "terrain-2d",
            frame: { kind: "2d", aspect: 1.5, extentKm: { w: 2400, h: 1600 } },
            versions: [],
          },
          {
            id: "map-planet",
            name: "地球（立体预览）",
            parentMapId: "map-guanzhong",
            scaleTier: "planet",
            kind: "planet-3d",
            frame: { kind: "planet", radiusKm: 6371, textureKind: "bundled-earth" },
            versions: [],
          },
        ],
      };
      setupMockApi(withExtraKinds);
      render(<WorldMapStudio bookId="book-1" />);
      await waitFor(() => expect(screen.getByTestId("plane-2d-view")).toBeTruthy());

      expect(screen.getByTestId("plane-2d-view").getAttribute("data-reduced-motion")).toBe("true");
      expect(mockFitView).toHaveBeenCalledWith(expect.objectContaining({ duration: 0 }));

      // 切到 terrain-2d 节点：挂载真实 TerrainView + 托盘可见
      fireEvent.click(screen.getByTestId("map-tree-item-map-terrain"));
      await waitFor(() => expect(screen.getByTestId("terrain-view")).toBeTruthy());
      expect(screen.getByTestId("placement-tray")).toBeTruthy();

      // 切到 planet-3d 节点：在 jsdom 无 WebGL 环境下平滑切到降级视图并保留托盘
      fireEvent.click(screen.getByTestId("map-tree-item-map-planet"));
      await waitFor(() => expect(screen.getByTestId("webgl-fallback-banner")).toBeTruthy());
      expect(screen.getByTestId("placement-tray")).toBeTruthy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

describe("useMapCommandHistory 命令栈单元测试", () => {
  it("支持连续撤销与重做，并在超出上限 100 时丢弃最旧命令", () => {
    let doc = createClientEmptyWorldMap();
    let history = createCommandHistoryState(MAX_MAP_COMMAND_HISTORY);

    // 推入 105 条新增地点命令
    for (let i = 1; i <= 105; i += 1) {
      const cmd = createAddLocationCommand({
        id: `loc-${i}`,
        name: `地点-${i}`,
        kind: "city",
        placement: { mapId: "map-root", pos: { u: 0.5, v: 0.5 } },
      });
      doc = cmd.redo(doc);
      history = pushCommandToHistory(history, cmd);
    }

    expect(doc.locations.length).toBe(105);
    expect(history.past.length).toBe(MAX_MAP_COMMAND_HISTORY);
    expect(history.future.length).toBe(0);

    // 撤销 2 步再重做 1 步
    const u1 = undoCommandInHistory(history, doc);
    history = u1.state;
    doc = u1.doc;
    expect(doc.locations.length).toBe(104);

    const u2 = undoCommandInHistory(history, doc);
    history = u2.state;
    doc = u2.doc;
    expect(doc.locations.length).toBe(103);

    const r1 = redoCommandInHistory(history, doc);
    history = r1.state;
    doc = r1.doc;
    expect(doc.locations.length).toBe(104);

    // 移动命令撤销/重做坐标精准还原
    const moveCmd = createMoveLocationCommand({
      locationId: "loc-1",
      locationName: "地点-1",
      mapId: "map-root",
      fromPos: { u: 0.5, v: 0.5 },
      toPos: { u: 0.8, v: 0.2 },
    });
    doc = moveCmd.redo(doc);
    history = pushCommandToHistory(history, moveCmd);
    expect(doc.locations.find((l) => l.id === "loc-1")?.placement?.pos).toEqual({ u: 0.8, v: 0.2 });
    expect(history.future.length).toBe(0);

    const undoneMove = undoCommandInHistory(history, doc);
    expect(undoneMove.doc.locations.find((l) => l.id === "loc-1")?.placement?.pos).toEqual({ u: 0.5, v: 0.5 });
  });
});

describe("map-motion 与比例尺纯函数测试", () => {
  it("在 prefers-reduced-motion: reduce 下不生成缩放过渡时长，并关闭路线流动与落位弹簧", () => {
    const normal = resolveMapMotion(false);
    expect(normal.drillZoomMs).toBe(600);
    expect(normal.drillFadeMs).toBe(180);
    expect(normal.stackSwitchMs).toBe(180);
    expect(normal.placeSpringMs).toBe(220);
    expect(normal.spotlightMs).toBe(140);
    expect(normal.routeFlowEnabled).toBe(true);
    expect(buildViewportTransitionOptions(normal, "drill")).toEqual({ duration: 600, interpolate: "smooth" });

    const reduced = resolveMapMotion(true);
    expect(reduced.drillZoomMs).toBe(0);
    expect(reduced.drillFadeMs).toBe(160);
    expect(reduced.backZoomMs).toBe(0);
    expect(reduced.stackSwitchMs).toBe(0);
    expect(reduced.placeSpringMs).toBe(0);
    expect(reduced.spotlightMs).toBe(0);
    expect(reduced.routeFlowEnabled).toBe(false);
    expect(buildViewportTransitionOptions(reduced, "drill")).toEqual({ duration: 0 });
    expect(buildViewportTransitionOptions(reduced, "back")).toEqual({ duration: 0 });
  });

  it("Azgaar 取整分段比例尺按 10 的幂取整并分为 5 段", () => {
    const bar = computeScaleBar({ extentWidthKm: 120, canvasWidthPx: 1600, zoom: 1 });
    expect(bar.segments).toBe(5);
    expect([5, 10, 20]).toContain(bar.totalKm);
    expect(bar.totalPx).toBeGreaterThanOrEqual(50);
  });
});
