// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const mockFetchJson = vi.fn();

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
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
  Controls: () => null,
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom", Left: "left", Right: "right" },
  BaseEdge: () => null,
  EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
  getBezierPath: () => ["M0,0 L10,10", 5, 5],
}));

import { WorldMapStudio } from "./WorldMapStudio";
import { createClientEmptyWorldMap, type WorldMapDocument } from "./world-map-client-types";

const SAMPLE_MAP: WorldMapDocument = {
  schemaVersion: 1,
  scale: {
    unit: "km",
    pixelsPerUnit: 1,
    travelSpeeds: { walk: 4, ride: 15, flight: 120, boat: 8 },
  },
  // 显式给出新建默认底图（free 空白画布）：与 createClientDefaultBasemap() 同步，
  // 新文档不再默认真实地球（阶段 0 返工）
  basemap: {
    mode: "free",
    style: "modern",
    fantasySeed: 42109,
    fantasyPreset: "nine-provinces",
    seaLevel: 0.46,
    showFactionTerritories: true,
    worldWidth: 2000,
    worldHeight: 1000,
  },
  regions: [],
  locations: [
    { id: "loc-a", name: "青云宗", kind: "sect", x: 100, y: 100, factionId: "fac-1", jingweiEntryId: "ent-loc-a" },
    { id: "loc-b", name: "黑风城", kind: "city", x: 360, y: 120, factionId: "fac-2" },
    { id: "loc-c", name: "寒霜谷", kind: "dungeon", x: 600, y: 200 },
  ],
  edges: [
    { id: "edge-1", fromLocationId: "loc-a", toLocationId: "loc-b", bidirectional: true, distance: 120, terrain: "road" },
    { id: "edge-2", fromLocationId: "loc-b", toLocationId: "loc-c", bidirectional: true, distance: 80, terrain: "portal" },
  ],
  factions: [
    {
      id: "fac-1",
      name: "正道联盟",
      color: "#2563eb",
      capitalLocationId: "loc-a",
      controlledLocationIds: ["loc-a"],
      relations: [{ targetFactionId: "fac-2", stance: "war", note: "百年血仇" }],
    },
    {
      id: "fac-2",
      name: "魔宗",
      color: "#dc2626",
      capitalLocationId: "loc-b",
      controlledLocationIds: ["loc-b"],
      relations: [],
    },
  ],
  characterPins: [
    { id: "pin-1", characterName: "林凡", locationId: "loc-a", chapterNumber: 5, source: "derived" },
  ],
};

function setupDefaultApi(mapOverride?: WorldMapDocument) {
  const baseMap = mapOverride ?? SAMPLE_MAP;
  mockFetchJson.mockReset();
  mockFetchJson.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.includes("/world-map?syncJingwei=1")) {
      return {
        ok: true,
        map: baseMap,
        revision: "rev-001",
        syncCandidates: {
          locations: [{ id: "ent-new", title: "灵石矿脉", category: "locations" }],
          factions: [],
        },
      };
    }
    if (method === "PUT" && url.endsWith("/world-map")) {
      const parsed = JSON.parse(init?.body ?? "{}") as { map: WorldMapDocument };
      return { ok: true, map: parsed.map, revision: "rev-002" };
    }
    if (method === "POST" && url.endsWith("/world-map/sync-jingwei")) {
      return {
        ok: true,
        map: {
          ...baseMap,
          locations: [
            ...baseMap.locations,
            { id: "loc-new", name: "灵石矿脉", kind: "custom", x: 180, y: 260, jingweiEntryId: "ent-new" },
          ],
        },
        revision: "rev-003",
        addedLocations: [{ id: "loc-new", name: "灵石矿脉", kind: "custom", x: 180, y: 260 }],
        addedFactions: [],
        changed: true,
      };
    }
    if (method === "POST" && url.endsWith("/world-map/query")) {
      const req = JSON.parse(init?.body ?? "{}") as { kind: string };
      if (req.kind === "route") {
        return {
          ok: true,
          kind: "route",
          result: {
            reachable: true,
            totalDistance: 200,
            totalHours: 30.1,
            formattedDuration: "1 天 6 小时",
            path: [
              { locationId: "loc-a", name: "青云宗" },
              { locationId: "loc-b", name: "黑风城" },
              { locationId: "loc-c", name: "寒霜谷" },
            ],
            legs: [
              { edgeId: "edge-1", from: "loc-a", to: "loc-b", terrain: "road", distance: 120, hours: 30 },
              { edgeId: "edge-2", from: "loc-b", to: "loc-c", terrain: "portal", distance: 80, hours: 0.1 },
            ],
            blockedNotes: [],
          },
        };
      }
      if (req.kind === "continuity") {
        return {
          ok: true,
          kind: "continuity",
          result: {
            checkedCharacters: ["林凡"],
            checkedPairs: 1,
            issues: [
              {
                kind: "impossible-travel-speed",
                characterName: "林凡",
                fromChapter: 5,
                toChapter: 6,
                fromLocationId: "loc-a",
                fromLocationName: "青云宗",
                toLocationId: "loc-c",
                toLocationName: "寒霜谷",
                detail: "林凡在 2 小时内跨过需 30 小时的路程。",
              },
            ],
          },
        };
      }
    }
    if (method === "GET" && url.endsWith("/world-map/history")) {
      return {
        ok: true,
        history: [
          {
            id: "2026-11-27T08-00-00-000Z_abc12345",
            savedAt: "2026-11-27T08:00:00.000Z",
            revision: "abc12345",
            locationCount: 2,
            edgeCount: 1,
            factionCount: 2,
          },
        ],
      };
    }
    if (method === "POST" && url.endsWith("/world-map/restore")) {
      return { ok: true, map: SAMPLE_MAP, revision: "rev-restored" };
    }
    return {};
  });
}

afterEach(() => {
  cleanup();
});

describe("WorldMapStudio", () => {
  it("载入地图后支持地理地图与阵营星云切换，并在选中势力时触发聚光降噪", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);

    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());
    expect(screen.getByText(/3 地点 · 2 路线 · 2 势力/)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /阵营星云/ }));
    expect(screen.getByTestId("rf-node-fac-1")).toBeTruthy();
    expect(screen.getByTestId("rf-node-fac-2")).toBeTruthy();

    fireEvent.click(screen.getByTestId("rf-node-fac-1"));
    expect(screen.getByTestId("inspector-faction")).toBeTruthy();
    expect(screen.getByTestId("rf-edge-fac-1->fac-2").getAttribute("data-dimmed")).toBe("false");
  });

  it("支持新增地点并按后端 { map, expectedRevision } 契约保存", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("新地点名称"), { target: { value: "万宝楼" } });
    fireEvent.click(screen.getByRole("button", { name: /添加/ }));
    expect(screen.getByText(/4 地点/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /保存地图/ }));
    await waitFor(() => expect(screen.getByTestId("world-map-notice")).toBeTruthy());

    const putCall = mockFetchJson.mock.calls.find((call) => call[1]?.method === "PUT");
    expect(putCall?.[0]).toBe("/api/books/book-1/world-map");
    const sent = JSON.parse(putCall?.[1].body) as { map: WorldMapDocument; expectedRevision: string };
    expect(sent.expectedRevision).toBe("rev-001");
    expect(sent.map.locations.some((loc) => loc.name === "万宝楼")).toBe(true);
  });

  it("支持从经纬一键同步新地点（POST /sync-jingwei）", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /从经纬同步（1）/ })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /从经纬同步（1）/ }));
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-new")).toBeTruthy());
  });

  it("两地寻路测距调用 POST /query(kind=route) 并高亮最短路径与耗时", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("起点"), { target: { value: "loc-a" } });
    fireEvent.change(screen.getByLabelText("终点"), { target: { value: "loc-c" } });
    fireEvent.click(screen.getByRole("button", { name: /测算路线/ }));

    await waitFor(() => expect(screen.getByTestId("route-query-result")).toBeTruthy());
    expect(screen.getByTestId("route-total-distance").textContent).toContain("200 公里");
    expect(screen.getByTestId("route-total-duration").textContent).toContain("1 天 6 小时");
    expect(screen.getByTestId("rf-edge-edge-1").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-edge-edge-2").getAttribute("data-highlighted")).toBe("true");
  });

  it("空间一致性体检展示瞬移时间矛盾告警", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /开始体检/ }));
    await waitFor(() => expect(screen.getByTestId("continuity-result")).toBeTruthy());
    expect(screen.getByTestId("continuity-issue").textContent).toContain("瞬移时间矛盾");
    expect(screen.getByTestId("continuity-issue").textContent).toContain("第 5→6 章");
  });

  it("支持历史快照抽屉内联确认恢复，点击地点可回调 onOpenEntry", async () => {
    setupDefaultApi();
    const onOpenEntry = vi.fn();
    render(<WorldMapStudio bookId="book-1" onOpenEntry={onOpenEntry} />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    fireEvent.click(screen.getByTestId("rf-node-loc-a"));
    fireEvent.click(screen.getByRole("button", { name: "打开设定详情" }));
    expect(onOpenEntry).toHaveBeenCalledWith("ent-loc-a", "青云宗");

    fireEvent.click(screen.getByRole("button", { name: /历史版本/ }));
    await waitFor(() => expect(screen.getByTestId("map-history-row-2026-11-27T08-00-00-000Z_abc12345")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "恢复此版" }));
    fireEvent.click(screen.getByRole("button", { name: /确认恢复/ }));
    await waitFor(() => expect(screen.getByTestId("world-map-notice")).toBeTruthy());
  });

  it("存在未保存修改时，点击从经纬同步会先弹出页内确认，确认后才执行覆盖", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("新地点名称"), { target: { value: "未保存据点" } });
    fireEvent.click(screen.getByRole("button", { name: /添加/ }));
    expect(screen.getByTestId("world-map-dirty-query-hint")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /从经纬同步/ }));
    expect(screen.getByTestId("world-map-sync-confirm")).toBeTruthy();
    expect(mockFetchJson.mock.calls.some((call) => String(call[0]).includes("/sync-jingwei"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "放弃未保存并同步" }));
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-new")).toBeTruthy());
  });

  it("阶段 0 返工：底图模式/画风切换、一键排图与在线瓦片配置全部隐藏，新建默认底图为 free", async () => {
    setupDefaultApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    // 顶栏的底图模式下拉框、快捷切换画风下拉框与一键排图按钮不渲染
    expect(screen.queryByTestId("basemap-mode-switcher")).toBeNull();
    expect(screen.queryByTestId("world-map-smart-layout")).toBeNull();
    expect(screen.queryByLabelText("底图模式")).toBeNull();
    expect(screen.queryByLabelText("快捷切换画风")).toBeNull();
    expect(screen.queryByLabelText("舆图画风")).toBeNull();

    // 侧栏不引导搜地球城市，也没有在线瓦片配置控件
    expect(screen.queryByLabelText("搜索地球城市落点")).toBeNull();
    expect(screen.queryByLabelText("启用在线瓦片")).toBeNull();
    expect(screen.queryByLabelText("瓦片 URL 模板")).toBeNull();

    // 新建默认底图是 free 空白画布而不是真实地球：
    // free 模式下底图层本就按设计不渲染地球画布（空白画布），因此直接断言不存在地球渲染产物
    expect(createClientEmptyWorldMap().basemap?.mode).toBe("free");
    expect(screen.queryByTestId("earth-atlas-canvas")).toBeNull();
  });

  it("已有 mode=earth 旧文档仍能加载渲染：地球画布与节点正常、子图钻取与时间轴滑块可用", async () => {
    // 阶段 0 后新建默认改为 free；本用例显式构造 earth 底图验证旧文档兼容（渲染层保留至阶段 7）
    const earthMap: WorldMapDocument = {
      ...SAMPLE_MAP,
      basemap: { ...SAMPLE_MAP.basemap!, mode: "earth" },
    };
    setupDefaultApi(earthMap);
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());

    // 地球底图渲染层就绪且不报错
    expect(screen.getByTestId("world-map-basemap-layer").getAttribute("data-basemap-mode")).toBe("earth");
    expect(screen.getByTestId("earth-atlas-canvas")).toBeTruthy();

    // earth 文档下同样不再出现切模式入口与地球城市快搜
    expect(screen.queryByTestId("basemap-mode-switcher")).toBeNull();
    expect(screen.queryByLabelText("搜索地球城市落点")).toBeNull();
    expect(screen.queryByLabelText("启用在线瓦片")).toBeNull();

    // 存在角色锚点时自动出现时间轴滑块
    expect(screen.getByTestId("world-map-timeline-bar")).toBeTruthy();

    // 双击地点进入子图并显示面包屑
    fireEvent.doubleClick(screen.getByTestId("rf-node-loc-a"));
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("青云宗");
    fireEvent.click(screen.getByRole("button", { name: "世界总图" }));
    expect(screen.queryByTestId("world-map-breadcrumbs")).toBeNull();
  });

  it("主角开荒视角隐藏未披露节点并渲染迷雾层，检查器支持确认待审地点 (Slice 1C)", async () => {
    const mapPayload = {
      ok: true,
      revision: "rev-fog",
      map: {
        schemaVersion: 1,
        scale: { unit: "km", pixelsPerUnit: 2, travelSpeeds: { walk: 5, ride: 25, vehicle: 60, fly: 180 } },
        regions: [],
        locations: [
          { id: "loc-a", name: "青云城", kind: "city", x: 300, y: 200, provenance: { source: "ai", status: "needs-review" } },
          { id: "loc-b", name: "玄冥殿", kind: "sect", x: 500, y: 300, disclosure: { revealedFromChapter: 10 } },
        ],
        edges: [
          { id: "edge-ab", fromLocationId: "loc-a", toLocationId: "loc-b", bidirectional: true, distance: 100, terrain: "road" },
        ],
        factions: [],
        characterPins: [],
      },
      projection: {
        map: {
          schemaVersion: 1,
          scale: { unit: "km", pixelsPerUnit: 2, travelSpeeds: { walk: 5, ride: 25, vehicle: 60, fly: 180 } },
          regions: [],
          locations: [
            { id: "loc-a", name: "青云城", kind: "city", x: 300, y: 200 },
            { id: "loc-b", name: "玄冥殿", kind: "sect", x: 500, y: 300 },
          ],
          edges: [],
          factions: [],
          characterPins: [],
        },
        maxChapter: 5,
        characterPositions: [],
        characterTracks: {},
        factionRelations: [],
        timelineTicks: [],
        continuity: { issues: [], checkedCharacters: [], checkedPairs: 0 },
        continuityContext: { chapterStoryDays: {}, simultaneousChapterPairs: [], characterFactions: {} },
        disclosure: {
          reader: {
            "loc-a": { state: "revealed", source: "derived", revealedChapter: 1, retired: false },
            "loc-b": { state: "hidden", source: "override", revealedChapter: 10, retired: false },
          },
        },
        sourcesUsed: { jingwei: false, narrativeState: false, narrativeRelations: false, storyTime: false },
      },
      syncCandidates: { locations: [], factions: [] },
    };

    mockFetchJson.mockImplementation(async (url: string) => {
      if (url.includes("/projection")) return { ok: true, projection: mapPayload.projection };
      return mapPayload;
    });

    render(<WorldMapStudio bookId="book-fog" />);
    await waitFor(() => expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy());
    // 作者视角下两个地点都显示，且无迷雾层
    expect(screen.getByTestId("rf-node-loc-b")).toBeTruthy();
    expect(screen.queryByTestId("world-map-fog-layer")).toBeNull();

    // 切到主角开荒视角：玄冥殿被隐藏，关联路线隐藏，迷雾层挂载
    fireEvent.click(screen.getByRole("button", { name: "主角开荒视角" }));
    await waitFor(() => expect(screen.queryByTestId("rf-node-loc-b")).toBeNull());
    expect(screen.getByTestId("rf-node-loc-a")).toBeTruthy();
    expect(screen.getByTestId("world-map-fog-layer")).toBeTruthy();

    // 选中待审地点并点「确认此地点」
    fireEvent.click(screen.getByTestId("rf-node-loc-a"));
    const confirmBtn = await screen.findByTestId("confirm-map-location");
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(screen.queryByTestId("confirm-map-location")).toBeNull());
  });
});
