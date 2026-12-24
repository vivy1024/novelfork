// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { projectionFog, projectionTrackLabels } from "./phaser-atlas/atlas-projection-overlay";
import { createAtlasStage, stageFrame } from "./world-map-stage.test-support";

const mockFetchJson = vi.fn();
vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => mockFetchJson(...args),
  useAuthorizedMediaUrl: (src: string | null | undefined) => src ?? null,
  ApiRequestError: class ApiRequestError extends Error {
    status?: number;
    constructor(message: string, options?: { status?: number }) {
      super(message);
      this.status = options?.status;
    }
  },
}));

vi.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

vi.mock("./phaser-atlas/phaser-loader", () => ({ loadPhaser: async () => ({}) }));
vi.mock("./phaser-atlas/atlas-phaser-stage", () => ({ createAtlasStage }));

import { ApiRequestError } from "@/hooks/use-api";
import { WorldMapStudio } from "./WorldMapStudio";
import { TRAY_LOCATION_DRAG_MIME } from "./PlacementTray";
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

function setupMockApi(atlasOverride?: WorldAtlasDocument, savedSnapshot?: WorldAtlasDocument) {
  const baseDoc = atlasOverride ?? buildSampleAtlas();
  mockFetchJson.mockReset();
  mockFetchJson.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && (url.includes("/world-map?") || url.includes("/world-map/projection"))) {
      const params = new URL(url, "https://example.test").searchParams;
      const pov = params.get("pov");
      const chapter = Number(params.get("asOfChapter")) || undefined;
      const restricted = pov || params.get("observer") === "reader";
      const byLocation = {
        "loc-fanchuan": { state: "revealed", source: "derived", revealedChapter: 1, retired: false },
        "loc-xijing": { state: "hidden", source: "override", revealedChapter: 10, retired: false },
      };
      return {
        ok: true,
        latestWrittenChapter: 5,
        map: baseDoc,
        revision: "rev-v2-001",
        syncCandidates: {
          locations: [{ id: "ent-sync-1", title: "南山灵城", category: "locations" }],
          factions: [],
        },
        projection: {
          map: restricted ? { ...baseDoc, locations: baseDoc.locations.slice(0, 1), edges: [], factions: [] } : baseDoc,
          asOfChapter: chapter,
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
          disclosure: pov ? { reader: {}, pov: { character: pov, byLocation } } : { reader: byLocation },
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
    if (method === "GET" && url.includes("/world-map/evidence?")) {
      const params = new URL(url, "https://example.test").searchParams;
      const locationId = params.get("locationId");
      const observer = params.get("observer");
      const asOfChapter = Number(params.get("asOfChapter")) || null;
      return {
        ok: true, observer, asOfChapter,
        target: locationId ? { locationId } : { routeId: params.get("routeId") },
        current: [], nextOffset: null,
        records: observer === "author" && locationId === "loc-fanchuan" && (asOfChapter === null || asOfChapter >= 2)
          ? [{ id: "ev-fc-2", kind: "event", chapterNumber: 2, summary: "樊川区出现异常灵光",
              chapterAvailable: true, quote: "樊川四高操场上忽然亮起异常灵光。" }]
          : [],
      };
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
            frame: req.kind === "planet-3d"
              ? { kind: "planet", radiusKm: 6371, textureKind: "bundled-earth" }
              : req.kind === "star-map-3d"
                ? { kind: "space", unit: "ly", extent: 50_000 }
                : { kind: "2d", aspect: 2, northUp: true },
            versions: [],
          },
          ...baseDoc.maps.map((m) => (m.id === baseDoc.rootMapId ? { ...m, parentMapId: newRootId } : m)),
        ],
      };
      return { ok: true, map: wrappedDoc, revision: "rev-wrapped", newRootMapId: newRootId };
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
      return { ok: true, history: savedSnapshot ? [{
        id: "snapshot-before-move", savedAt: 1_700_000_000_000,
        locationCount: savedSnapshot.locations.length, edgeCount: savedSnapshot.edges.length, factionCount: savedSnapshot.factions.length,
      }] : [] };
    }
    if (method === "POST" && url.endsWith("/world-map/restore") && savedSnapshot) {
      return { ok: true, map: savedSnapshot, revision: "rev-restored-snapshot" };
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

const localStore = new Map<string, string>();
if (typeof window !== "undefined" && typeof window.localStorage?.getItem !== "function") {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => localStore.get(k) ?? null,
      setItem: (k: string, v: string) => { localStore.set(k, String(v)); },
      removeItem: (k: string) => { localStore.delete(k); },
      clear: () => { localStore.clear(); },
    },
  });
}

afterEach(() => {
  cleanup();
  localStore.clear();
  try { window.localStorage?.clear?.(); } catch { /* ignore */ }
});

describe("WorldMapStudio (阶段 2 · 分层外壳与 2D 平面图)", () => {
  it("只切换底图并保留搬迁后的点位，完整快照才恢复旧地图状态", async () => {
    const base = buildSampleAtlas();
    const versions = ["旧底图", "新底图"].map((label, index) => ({
      versionId: `base-${index}`, assetId: `asset-${index}`, label,
      includeLocationIds: [], recognitions: [], createdAt: 1_700_000_000_000 + index, createdBy: "author" as const,
    }));
    const current: WorldAtlasDocument = {
      ...base,
      maps: base.maps.map((map) => map.id === base.rootMapId ? { ...map, versions, activeVersionId: "base-1" } : map),
    };
    const snapshot: WorldAtlasDocument = {
      ...current,
      locations: current.locations.map((location) => location.id === "loc-xijing"
        ? { ...location, placement: { mapId: "map-fanchuan", pos: { u: 0.2, v: 0.4 } } }
        : location),
    };
    setupMockApi(current, snapshot);
    render(<WorldMapStudio bookId="book-1" />);

    fireEvent.click(await screen.findByRole("button", { name: "地图设置", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /底图版本与地名核验/ }));
    expect(screen.getByText(/切换版本只换底图，保留当前点位/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "换用此底图" }));
    expect(screen.getByText("已换用底图「旧底图」，点位保持不变。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByTestId("world-map-save-btn"));
    const saveRequest = mockFetchJson.mock.calls.find(([url, init]) => url.endsWith("/world-map") && init?.method === "PUT");
    const saved = JSON.parse(saveRequest?.[1].body).map as WorldAtlasDocument;
    expect(saved.maps.find((map) => map.id === current.rootMapId)?.activeVersionId).toBe("base-0");
    expect(saved.locations).toEqual(current.locations);
    expect(screen.queryByTestId("stage-location-loc-xijing")).toBeTruthy();

    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    fireEvent.click(screen.getByRole("tab", { name: "设置", exact: true }));
    expect(screen.getByText(/恢复完整地图快照会一并恢复/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "恢复此版" }));
    fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
    await waitFor(() => expect(screen.queryByTestId("stage-location-loc-xijing")).toBeNull());
    expect(mockFetchJson).toHaveBeenCalledWith(expect.stringMatching(/\/world-map\/restore$/), expect.objectContaining({ method: "POST", body: JSON.stringify({ historyId: "snapshot-before-move", expectedRevision: "rev-v2-002" }) }));
  });

  it("渲染目录树、面包屑与 2D 画布，支持子图双击钻入、叠层标签切换与面包屑返回", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);

    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    expect(screen.getByTestId("world-map-tree")).toBeTruthy();
    expect(screen.getByTestId("map-tree-item-map-guanzhong")).toBeTruthy();
    expect(screen.getByTestId("map-tree-item-map-fanchuan")).toBeTruthy();
    await screen.findByTestId("stage-location-loc-fanchuan");
    expect(stageFrame().model.locations.find((loc) => loc.id === "loc-fanchuan")?.childMapId).toBe("map-fanchuan");
    // 比例尺、指北针、自动图例与数值专题着色开关均可见
    expect(screen.getByTestId("map-scale-bar")).toBeTruthy();
    expect(screen.getByTestId("map-compass")).toBeTruthy();
    expect(screen.getByTestId("map-auto-legend")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "地图设置", exact: true }));
    fireEvent.change(screen.getByLabelText("专题着色"), { target: { value: "勒" } });
    expect(screen.getByLabelText("勒图例")).toBeTruthy();

    // 双击「樊川区」节点钻入子图
    fireEvent.doubleClick(await screen.findByTestId("stage-location-loc-fanchuan"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("关中");
    expect(screen.getByTestId("world-map-breadcrumbs").textContent).toContain("樊川区");
    await waitFor(() => expect(stageFrame().sketchGrid).toBe(true));

    // 再双击「麻坪货运中转站」钻入其地表层，应展示「矿井｜地表」叠层标签栏
    fireEvent.doubleClick(await screen.findByTestId("stage-location-loc-hub"));
    expect(screen.getByTestId("world-map-stack-tabs")).toBeTruthy();
    expect(screen.getByTestId("stack-tab-map-hub-mine").textContent).toContain("矿井");
    expect(screen.getByTestId("stack-tab-map-hub-surface").textContent).toContain("地表");

    await waitFor(() => expect(stageFrame().model.mapId).toBe("map-hub-surface"));
    // 地表层就绪后切到矿井，确认舞台收到的不是前一层模型。
    fireEvent.click(screen.getByTestId("stack-tab-map-hub-mine"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-hub-mine");
    expect(await screen.findByTestId("stage-location-loc-mine-shaft")).toBeTruthy();

    // 点击面包屑祖先「关中」直接返回顶层
    fireEvent.click(screen.getByTestId("breadcrumb-item-map-guanzhong"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-guanzhong");
  });

  it("彻底下线旧四模式切换、画风切换、智能排图与在线瓦片入口", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());

    await screen.findByTestId("test-atlas-stage");
    expect(screen.getByTestId("phaser-atlas-host")).toBeTruthy();
    expect(document.querySelector(".react-flow")).toBeNull();
    expect(screen.queryByTestId("terrain-view")).toBeNull();
    expect(screen.queryByText(/新视图（预览）|改用旧视图/)).toBeNull();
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
    expect(await screen.findByTestId("stage-location-loc-tray-1")).toBeTruthy();
    expect(stageFrame().model.locations.find((loc) => loc.id === "loc-tray-1")).toMatchObject({ u: 0.5, v: 0.5 });

    // 点击撤销按钮可一步撤回至托盘
    fireEvent.click(screen.getByRole("button", { name: "撤销地图编辑" }));
    expect(screen.getByTestId("tray-location-loc-tray-1")).toBeTruthy();
    expect(screen.queryByTestId("stage-location-loc-tray-1")).toBeNull();
  });

  it("托盘拖放使用画布相对坐标，越界不落位；保存时保留转换后的点位", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-drop" />);
    await screen.findByTestId("stage-location-loc-fanchuan");
    const host = screen.getByTestId("phaser-atlas-host");
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 800, 400));
    function dropAt(clientX: number, clientY: number) {
      const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperty(event, "dataTransfer", { value: { types: [TRAY_LOCATION_DRAG_MIME], getData: (type: string) => type === TRAY_LOCATION_DRAG_MIME ? "loc-tray-1" : "" } });
      fireEvent(host, event);
    }
    dropAt(99, 350);
    expect(screen.getByTestId("tray-location-loc-tray-1")).toBeTruthy();
    dropAt(300, 350);
    expect(await screen.findByTestId("stage-location-loc-tray-1")).toBeTruthy();
    expect(screen.queryByTestId("tray-location-loc-tray-1")).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId("world-map-save-btn")));
    const put = mockFetchJson.mock.calls.find(([url, init]) => url.endsWith("/world-map") && init?.method === "PUT");
    const saved: WorldAtlasDocument = JSON.parse(put?.[1].body).map;
    expect(saved.locations.find((loc) => loc.id === "loc-tray-1")?.placement).toMatchObject({ mapId: saved.rootMapId, pos: { u: 0.25, v: 0.75 } });
  });

  it("建图向导按尺度动态过滤图种，全部五类图种（含地形图/星球/星图）均已解锁可选", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("world-atlas-shell")).toBeTruthy());
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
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
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));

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

  it("按已写进度打开，空投影不回退到未来手标；道路只在有效章出现，保存不裁剪原稿", async () => {
    const base = buildSampleAtlas();
    const draft = {
      ...base,
      edges: [{ ...base.edges[0]!, validFromChapter: 3, validUntilChapter: 4 }],
      characterPins: [{ ...base.characterPins[0]!, chapterNumber: 9 }],
    };
    setupMockApi(draft);
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      if (!res.projection) return res;
      const future = { ...res.projection.characterPositions[0], chapterNumber: 9 };
      res.projection.maxChapter = 9;
      res.projection.characterPositions = res.projection.asOfChapter ? [] : [future];
      res.projection.characterTracks = { 薛行之: [future] };
      return res;
    });
    render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    const chapter = screen.getByLabelText("投影章节号") as HTMLInputElement;
    expect(chapter.value).toBe("5");
    expect(screen.queryByTestId("stage-route-edge-gz-1")).toBeNull();
    fireEvent.click(screen.getByTestId("scrubber-latest-btn"));
    await waitFor(() => expect(stageFrame().tracks).toMatchObject([{ characterName: "薛行之", points: [{ locationId: "loc-fanchuan", chapterNumber: 9 }] }]));
    expect(projectionTrackLabels(stageFrame().tracks, 0).map((label) => label.text)).toEqual(["薛行之 · 第9章"]);
    expect(screen.getByTestId("scrubber-status").textContent).toContain("1 名角色在位");
    for (const n of [1, 3, 4, 5]) {
      fireEvent.change(chapter, { target: { value: String(n) } });
      await screen.findByTestId("scrubber-status");
      expect(Boolean(screen.queryByTestId("stage-route-edge-gz-1"))).toBe(n === 3 || n === 4);
      expect(stageFrame().tracks).toEqual([]);
      expect(screen.getByTestId("scrubber-status").textContent).toContain("0 名角色在位");
    }
    await act(async () => fireEvent.click(screen.getByTestId("world-map-save-btn")));
    const put = mockFetchJson.mock.calls.find(([url, init]) => String(url).endsWith("/world-map") && init?.method === "PUT");
    expect(JSON.parse(put?.[1].body).map).toEqual(draft);
  });

  it("保存回包晚于下一次编辑时保留草稿，并按已选章节重新投影", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mockFetchJson.mockImplementation(async (url, init) => {
      if (init?.method === "PUT" && String(url).endsWith("/world-map")) await pending;
      return respond(url, init);
    });
    render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    fireEvent.click(screen.getByTestId("world-map-save-btn"));
    fireEvent.change(screen.getByLabelText("新地点名称"), { target: { value: "新渡口" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    await act(async () => { release(); });
    expect(screen.getByTestId("world-map-save-btn").textContent).toContain("*");
    expect(mockFetchJson.mock.calls.some(([url]) => url.includes("/projection?asOfChapter=5"))).toBe(true);
    await act(async () => fireEvent.click(screen.getByTestId("world-map-save-btn")));
    const put = mockFetchJson.mock.calls.filter(([url, init]) => String(url).endsWith("/world-map") && init?.method === "PUT").at(-1);
    expect(JSON.parse(put?.[1].body)).toMatchObject({ expectedRevision: "rev-v2-002",
      map: { locations: expect.arrayContaining([expect.objectContaining({ name: "新渡口" })]) } });
  });
  it("未写新书不显示全书手标，未选章的角色和空角色名都不会发出作者查询", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url) => ({ ...await respond(url), latestWrittenChapter: 0 }));
    render(<WorldMapStudio bookId="book-new" />);
    await screen.findByText("请选择截止章");
    await screen.findByTestId("stage-location-loc-fanchuan");
    expect(stageFrame().tracks).toEqual([]);
    fireEvent.click(screen.getByTestId("perspective-pov-btn"));
    fireEvent.change(screen.getByLabelText("投影章节号"), { target: { value: "1" } });
    expect(screen.getByText("请输入角色名")).toBeTruthy();
    expect(mockFetchJson.mock.calls.some(([url]) => url.includes("/projection"))).toBe(false);
  });

  it("作者展开后才读取素材，核对画面后仅保存指定角色、章末和版本，不把媒体记录写入地图", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    const asset = {
      assetId: "ma_harbor_12345678", bookId: "book-1", kind: "image", status: "ready", revision: 3,
      title: "渡口", fileName: "ma_harbor_12345678.png", mimeType: "image/png", prompt: "作者私记",
      boundEntityRef: { scope: "location", entityId: "loc-fanchuan" },
    };
    mockFetchJson.mockImplementation(async (url, init) => {
      if (url.includes("/media-assets?")) return { assets: [asset, { ...asset, title: "底图", boundEntityRef: { scope: "world-map-layer" } }] };
      const result = await respond(url, init);
      if (result.projection) result.projection.characterPositions[0].entityId = "xue";
      return result;
    });
    render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    const summary = await screen.findByText(/第 5 章末试演配图/);
    expect(mockFetchJson.mock.calls.some(([url]) => url.includes("/media-assets?"))).toBe(false);
    fireEvent.click(summary);
    fireEvent.change(await screen.findByLabelText("配图可见角色"), { target: { value: "xue" } });
    const select = screen.getByLabelText("试演场景图");
    expect(select.textContent).not.toContain("底图");
    fireEvent.change(select, { target: { value: asset.assetId } });
    const allow = screen.getByRole("button", { name: "允许此角色查看" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    fireEvent.load(screen.getByAltText("核对试演配图"));
    expect(allow.disabled).toBe(false);
    fireEvent.click(allow);
    await act(async () => fireEvent.click(screen.getByTestId("world-map-save-btn")));
    const put = mockFetchJson.mock.calls.find(([url, init]) => String(url).endsWith("/world-map") && init?.method === "PUT");
    const saved: WorldAtlasDocument = JSON.parse(put?.[1].body).map;
    expect(saved.locations.find((p) => p.id === "loc-fanchuan")?.rehearsalImages).toEqual([
      { chapterNumber: 5, characterId: "xue", assetId: asset.assetId, revision: 3 },
    ]);
    expect(JSON.stringify(saved)).not.toContain("作者私记");
  });
  it("最后确认不是当前在位，失效章手标标为待复核，地点记忆显示重结算提示", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url) => {
      const res = await respond(url);
      if (!res.projection) return res;
      const last = { ...res.projection.characterPositions[0], staleSinceChapter: 3 };
      res.projection.characterPositions = [last, { ...last, characterName: "沈砚", chapterNumber: 3 }];
      res.projection.staleChapters = [3];
      res.projection.characterTracks = { 薛行之: [last] };
      return res;
    });
    render(<WorldMapStudio bookId="book-1" />);
    expect((await screen.findByTestId("scrubber-status")).textContent).toContain("0 名角色在位");
    expect(screen.getByText("薛行之：上次确认在第1章樊川区，第3章待重结算")).toBeTruthy();
    expect(screen.getByText("沈砚：第3章樊川区手标待复核，第3章待重结算")).toBeTruthy();
    await screen.findByTestId("stage-location-loc-fanchuan");
    expect(projectionTrackLabels(stageFrame().tracks, 0).map((label) => label.text)).toEqual(["薛行之 · 第1章 · 上次确认"]);
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByText("樊川区出现异常灵光");
    expect(screen.getByTestId("inspector-world-evidence").textContent).toContain("第3章待重结算");
  });

  it("切章时立即隐藏旧位置与原句，投影失败及迟到响应不回填，切书后清空选择", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mockFetchJson.mockImplementation(async (url) => {
      const res = await respond(url);
      if (url.includes("asOfChapter=4")) await pending;
      if (url.includes("asOfChapter=3")) throw new Error("请求失败");
      return res;
    });
    const { rerender } = render(<WorldMapStudio bookId="book-1" onOpenChapter={vi.fn()} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByTestId("world-evidence-open-chapter");
    const chapter = screen.getByLabelText("投影章节号");
    fireEvent.change(chapter, { target: { value: "4" } });
    expect(screen.queryByTestId("inspector-world-evidence")).toBeNull();
    await screen.findByTestId("stage-location-loc-fanchuan");
    expect(stageFrame().tracks).toEqual([]);
    fireEvent.change(chapter, { target: { value: "3" } });
    await screen.findByText(/暂时无法加载本章地图/);
    await act(async () => { release(); });
    expect(screen.queryByTestId("scrubber-status")).toBeNull();
    expect(screen.queryByTestId("world-evidence-open-chapter")).toBeNull();
    rerender(<WorldMapStudio bookId="book-2" />);
    await screen.findByTestId("scrubber-status");
    expect(screen.queryByTestId("inspector-world-evidence")).toBeNull();
  });

  it("恢复历史快照携带当前版本，冲突时不覆盖工作区", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url, init) => {
      if (url.endsWith("/history")) return { ok: true, history: [{ id: "old-map", savedAt: "2025-04-01T00:00:00Z" }] };
      if (url.endsWith("/restore")) throw new ApiRequestError("地图已更新", { status: 409 });
      return respond(url, init);
    });
    render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    fireEvent.click(screen.getByTestId("inspector-tab-settings"));
    fireEvent.click(await screen.findByText("恢复此版"));
    fireEvent.click(screen.getByText("确认恢复"));
    await screen.findByText(/地图已有新版本，本次未还原/);
    expect(screen.getByTestId("stage-location-loc-fanchuan")).toBeTruthy();
    const restore = mockFetchJson.mock.calls.find(([url]) => url.endsWith("/restore"));
    expect(JSON.parse(restore?.[1].body)).toEqual({ historyId: "old-map", expectedRevision: "rev-v2-001" });
    fireEvent.click(screen.getByTestId("perspective-reader-btn"));
    await screen.findByTestId("scrubber-status");
    expect(screen.queryByText("重新加载最新地图")).toBeNull();
    expect(screen.queryByTestId("stage-location-loc-xijing")).toBeNull();
  });

  it("地点记忆切换立即清空；被取代的成功、失败与跨书响应都不能覆盖当前面板", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mockFetchJson.mockImplementation(async (url) => {
      const res = await respond(url);
      if (url.includes("book-2") && res.target) return { ...res, records: [] };
      if (res.target?.locationId === "loc-xijing") {
        await pending;
        return { ...res, records: [{ kind: "fact", chapterNumber: 1, summary: "西京迟到的记录" }] };
      }
      if (res.target && res.asOfChapter === 4) throw new Error("请求失败");
      return res;
    });
    const { rerender } = render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByText(/樊川四高操场上忽然亮起/);
    fireEvent.click(await screen.findByTestId("stage-location-loc-xijing"));
    expect(screen.queryByText(/樊川四高操场上忽然亮起/)).toBeNull();
    expect(screen.getByTestId("inspector-world-evidence").getAttribute("aria-busy")).toBe("true");
    fireEvent.change(screen.getByLabelText("投影章节号"), { target: { value: "4" } });
    await screen.findByTestId("inspector-world-evidence");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByText(/地图证据读取失败/);
    rerender(<WorldMapStudio bookId="book-2" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByText(/暂无可见证据/);
    await act(async () => { release(); });
    expect(screen.queryByText(/樊川四高操场上忽然亮起/)).toBeNull();
    expect(screen.queryByText("西京迟到的记录")).toBeNull();
    expect(screen.getByText(/暂无可见证据/)).toBeTruthy();
  });

  it("切角色期间不复用作者地图，失败与迟到响应不泄露原句；读者与角色按各自说法寻路", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      const params = new URL(url, "https://example.test").searchParams;
      const pov = params.get("pov");
      if (pov === "尚未返回") await pending;
      if (pov === "不存在") throw new Error("不可见");
      if (res.projection && (pov || params.get("observer"))) {
        const p = res.projection;
        p.map.locations = res.map.locations.slice(0, 2);
        p.map.edges = res.map.edges;
        (p.disclosure.pov?.byLocation ?? p.disclosure.reader)["loc-xijing"].state = "revealed";
        p.beliefs = { current: [{ claim: { routeId: "edge-gz-1", passable: !!pov }, summary: pov ? "第2章来信：石桥可通行" : "第3章旁白：石桥已断" }] };
        if (!pov) p.characterPositions = [];
      }
      return res;
    });
    render(<WorldMapStudio bookId="book-1" />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    fireEvent.click(screen.getByTestId("perspective-pov-btn"));
    await screen.findByText("第2章来信：石桥可通行");
    const measure = async (observer: { pov: string } | { observer: string }) => {
      fireEvent.click(screen.getByTestId("inspector-tab-route"));
      fireEvent.change(screen.getByLabelText("起点"), { target: { value: "loc-fanchuan" } });
      fireEvent.change(screen.getByLabelText("终点"), { target: { value: "loc-xijing" } });
      fireEvent.click(screen.getByText("测算路线"));
      await screen.findByTestId("route-query-result");
      const query = mockFetchJson.mock.calls.filter(([url]) => url.endsWith("/query")).at(-1);
      expect(JSON.parse(query?.[1].body)).toEqual({ kind: "route", fromLocationId: "loc-fanchuan", toLocationId: "loc-xijing", asOfChapter: 5, ...observer });
    };
    await measure({ pov: "薛行之" });
    const pov = screen.getByTestId("pov-character-input");
    fireEvent.change(pov, { target: { value: "尚未返回" } });
    expect(screen.queryByTestId("route-query-result")).toBeNull();
    expect(screen.queryByTestId("stage-location-loc-fanchuan")).toBeNull();
    fireEvent.change(pov, { target: { value: "不存在" } });
    await screen.findByText(/无法加载角色视角/);
    fireEvent.click(screen.getByTestId("perspective-reader-btn"));
    await screen.findByText("第3章旁白：石桥已断");
    await act(async () => { release(); });
    expect(screen.queryByText("第2章来信：石桥可通行")).toBeNull();
    expect(screen.queryByTestId("scrubber-latest-btn")).toBeNull();
    expect(screen.queryByText("按当前进度")).toBeNull();
    expect(screen.getByTestId("scrubber-status").textContent).not.toContain(" / ");
    await measure({ observer: "reader" });
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    expect(mockFetchJson.mock.calls.some(([url]) => url.includes("/memory"))).toBe(false);
  });

  it("主角视角切换启用战争迷雾并隐藏未披露地点", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("stage-location-loc-xijing")).toBeTruthy());

    fireEvent.click(screen.getByTestId("perspective-pov-btn"));
    expect(await screen.findByTestId("stage-location-loc-fanchuan")).toBeTruthy();
    expect(projectionFog(stageFrame().model)).toHaveLength(1);
    expect(screen.queryByTestId("stage-location-loc-xijing")).toBeNull();
    expect(screen.queryByTestId("world-map-save-btn")).toBeNull();
    expect(screen.queryByTestId("inspector-tab-settings")).toBeNull();
  });

  it("支持键盘 Enter 钻入、Backspace 返回、快捷键切工具（输入框聚焦时忽略）及顶层补上层 wrap-root", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("stage-location-loc-fanchuan")).toBeTruthy());

    // 选中「樊川区」后按 Enter 钻入子图
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");

    // 按 M 切到测距工具，再按 Esc 回到选择工具，再按 Backspace 返回上一层「关中」
    await screen.findByTestId("stage-location-loc-hub");
    const host = screen.getByTestId("phaser-atlas-host");
    fireEvent.keyDown(host, { key: "m" });
    expect(screen.getByRole("button", { name: "测距", exact: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(host, { key: "Escape" });
    expect(screen.getByLabelText("选择", { selector: "button" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-guanzhong");

    // 输入框获得焦点时，按 M 不应切换工具
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    const input = screen.getByLabelText("新地点名称");
    fireEvent.click(await screen.findByRole("button", { name: "地图设置", exact: true }));
    input.focus();
    fireEvent.keyDown(input, { key: "m" });
    expect(screen.getByRole("button", { name: "测距", exact: true }).getAttribute("aria-pressed")).toBe("false");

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
      await waitFor(() => expect(screen.getByTestId("phaser-atlas-view")).toBeTruthy());

      await waitFor(() => expect(stageFrame().reducedMotion).toBe(true));
      expect(buildViewportTransitionOptions(resolveMapMotion(stageFrame().reducedMotion)).duration).toBe(0);
      expect(document.querySelector(".react-flow")).toBeNull();

      fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
      // 地形和图片都由 Phaser 挂载，不再并列旧地形视图。
      fireEvent.click(screen.getByTestId("map-tree-item-map-terrain"));
      await waitFor(() => expect(stageFrame().model.mapId).toBe("map-terrain"));
      await waitFor(() => expect(stageFrame().terrain?.cells.length).toBeGreaterThan(0), { timeout: 5_000 });
      expect(screen.queryByTestId("terrain-view")).toBeNull();
      expect(document.querySelector(".react-flow")).toBeNull();
      expect(screen.getByTestId("placement-tray")).toBeTruthy();

      // 切到 planet-3d 节点：在 jsdom 无 WebGL 环境下平滑切到降级视图并保留托盘
      fireEvent.click(screen.getByTestId("map-tree-item-map-planet"));
      // 首次载入独立 3D 模块的时间不应算作降级行为失败。
      expect(await screen.findByTestId("webgl-fallback-banner", {}, { timeout: 5_000 })).toBeTruthy();
      expect(screen.getByTestId("placement-tray")).toBeTruthy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("尺度与 2D/3D 切换条常驻顶栏下方：已有尺度一键切图；本书没有 3D 层时「3D 立体」打开顶层补层向导并预选星球", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-1" />);
    await waitFor(() => expect(screen.getByTestId("world-map-scale-switcher")).toBeTruthy());
    const shell = screen.getByTestId("world-atlas-shell");

    // 根图「关中」是区域 · 图片地图（2D）：2D 按下、区域是当前尺度，3D 按钮是「补建」形态
    expect(screen.getByTestId("world-map-dimension-2d").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("world-map-dimension-3d").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("world-map-dimension-3d").getAttribute("data-action")).toBe("create");
    expect(screen.getByTestId("world-map-scale-region").getAttribute("aria-current")).toBe("true");
    expect(screen.getByTestId("world-map-scale-planet").getAttribute("data-dimension")).toBe("3d");
    expect(screen.getByTestId("world-map-scale-planet").getAttribute("data-action")).toBe("create");
    expect(screen.getByTestId("world-map-current-kind").textContent).toContain("区域");

    // 点「城镇」直接钻入樊川区，再点「区域」回到关中
    fireEvent.click(screen.getByTestId("world-map-scale-city"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-fanchuan");
    expect(screen.getByTestId("world-map-scale-city").getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByTestId("world-map-scale-region"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-guanzhong");

    // 本书还没有 3D 层：点「3D 立体」打开顶层补层向导，预选「星球」尺度与 3D 星球图种
    fireEvent.click(screen.getByTestId("world-map-dimension-3d"));
    await waitFor(() => expect(screen.getByTestId("map-create-wizard")).toBeTruthy());
    expect(screen.getByTestId("map-create-wizard").textContent).toContain("在顶层上方补一层");
    expect(screen.getByTestId("wizard-scale-planet").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByTestId("wizard-kind-planet-3d") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("地图名称"), { target: { value: "玄黄星" } });
    fireEvent.click(screen.getByTestId("wizard-submit-btn"));
    await waitFor(() => {
      const wrapCall = mockFetchJson.mock.calls.find((call) => String(call[0]).endsWith("/world-map/wrap-root"));
      expect(wrapCall).toBeTruthy();
      expect(JSON.parse(String((wrapCall![1] as { body?: string }).body))).toMatchObject({ name: "玄黄星", scaleTier: "planet", kind: "planet-3d" });
    });
    // 补建后落到新的 3D 星球根图（jsdom 无 WebGL → 降级视图），3D 按钮转为按下
    await waitFor(() => expect(shell.getAttribute("data-active-map-id")).toBe("map-wrapped-root"));
    await waitFor(() => expect(screen.getByTestId("webgl-fallback-banner")).toBeTruthy(), { timeout: 5000 });
    expect(screen.getByTestId("world-map-dimension-3d").getAttribute("aria-pressed")).toBe("true");
  });

  it("尺度与 2D/3D 切换条：有 3D 星球层时一键 3D ⇄ 2D 来回切换视图；比根图更大的星系尺度走顶层补层并预选星图", async () => {
    const base = buildSampleAtlas();
    const withPlanetRoot: WorldAtlasDocument = {
      ...base,
      rootMapId: "map-planet",
      maps: [
        {
          id: "map-planet",
          name: "玄黄星",
          scaleTier: "planet",
          kind: "planet-3d",
          frame: { kind: "planet", radiusKm: 6371, textureKind: "bundled-earth" },
          versions: [],
        },
        ...base.maps.map((m) => (m.id === base.rootMapId ? { ...m, parentMapId: "map-planet" } : m)),
      ],
    };
    setupMockApi(withPlanetRoot);
    render(<WorldMapStudio bookId="book-1" />);

    // 首屏落在根图（3D 星球）：jsdom 无 WebGL，挂载降级视图
    await waitFor(() => expect(screen.getByTestId("webgl-fallback-banner")).toBeTruthy());
    const shell = screen.getByTestId("world-atlas-shell");
    expect(shell.getAttribute("data-active-map-kind")).toBe("planet-3d");
    expect(screen.getByTestId("world-map-dimension-3d").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("world-map-scale-switcher").getAttribute("data-current-dimension")).toBe("3d");

    // 「2D 平面」：钻到最近的 2D 层（关中），挂载 2D 画布
    fireEvent.click(screen.getByTestId("world-map-dimension-2d"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-guanzhong");
    await waitFor(() => expect(screen.getByTestId("phaser-atlas-view")).toBeTruthy());
    expect(screen.getByTestId("world-map-dimension-2d").getAttribute("aria-pressed")).toBe("true");

    // 「3D 立体」：回到星球层
    fireEvent.click(screen.getByTestId("world-map-dimension-3d"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-planet");
    await waitFor(() => expect(screen.getByTestId("webgl-fallback-banner")).toBeTruthy());

    // 尺度阶梯里点「星球」也能从 2D 层直接回到 3D
    fireEvent.click(screen.getByTestId("world-map-scale-region"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-guanzhong");
    fireEvent.click(screen.getByTestId("world-map-scale-planet"));
    expect(shell.getAttribute("data-active-map-id")).toBe("map-planet");

    // 星系比根图（星球）更大且本书没有：顶层补层向导预选「星系/银河」与 3D 星图
    expect(screen.getByTestId("world-map-scale-galaxy").getAttribute("data-action")).toBe("create");
    fireEvent.click(screen.getByTestId("world-map-scale-galaxy"));
    await waitFor(() => expect(screen.getByTestId("map-create-wizard")).toBeTruthy());
    expect(screen.getByTestId("wizard-scale-galaxy").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByTestId("wizard-kind-star-map-3d") as HTMLButtonElement).disabled).toBe(false);
  });

  it("核实推断坐标与确认地点互不干扰，修改后仅替换落点并清空旧依据", async () => {
    const atlas = buildSampleAtlas();
    const location = atlas.locations[0];
    location.provenance = { source: "ai", status: "needs-review" };
    location.placement = { ...location.placement!, source: "inferred", reference: "在城东三里" };
    setupMockApi(atlas);
    render(<WorldMapStudio bookId="book-1" />);
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    expect(screen.getByText("坐标来源：推断")).toBeTruthy();
    expect(screen.getByText(/推断坐标，尚未核实/)).toBeTruthy();
    expect(screen.getByText("坐标依据：在城东三里")).toBeTruthy();
    const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "确认坐标" });
    const u = screen.getByLabelText("横向 U");
    for (const value of ["", "1.5"]) {
      fireEvent.change(u, { target: { value } });
      expect(confirm.disabled).toBe(true);
    }
    fireEvent.change(u, { target: { value: "0.3" } });
    expect(screen.getByText("坐标来源：推断")).toBeTruthy();
    fireEvent.click(confirm);
    expect(screen.getByText("坐标来源：作者")).toBeTruthy();
    expect(screen.queryByText(/在城东三里/)).toBeNull();
    expect(screen.getByRole("button", { name: "确认地点" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("world-map-save-btn"));
    const request = mockFetchJson.mock.calls.find(([url, init]) => url.endsWith("/world-map") && init?.method === "PUT");
    const saved = JSON.parse(request?.[1].body).map as WorldAtlasDocument;
    expect(saved.locations[0]).toEqual({ ...location, placement: { mapId: atlas.rootMapId, pos: { u: 0.3, v: 0.6 }, source: "author" } });
  });

  it("资料库和联网依据随选中地点切换，确认原位不改变数值", async () => {
    const atlas = buildSampleAtlas();
    atlas.locations[0].placement = { ...atlas.locations[0].placement!, source: "cbdb", reference: "条目 101" };
    atlas.locations[1].placement = { ...atlas.locations[1].placement!, source: "web", reference: "地方志" };
    setupMockApi(atlas);
    render(<WorldMapStudio bookId="book-1" />);
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    expect(screen.getByText("坐标来源：资料库")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("横向 U"), { target: { value: "0.8" } });
    fireEvent.click(await screen.findByTestId("stage-location-loc-xijing"));
    expect(screen.getByText("坐标来源：联网")).toBeTruthy();
    expect(screen.queryByText(/条目 101/)).toBeNull();
    expect(screen.getByText("坐标依据：地方志")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认坐标" }));
    expect(screen.getByText("坐标来源：作者")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("横向 U").value).toBe("0.3");
    expect(screen.getByLabelText<HTMLInputElement>("纵向 V").value).toBe("0.35");
  });

  it("阶段3：托盘展示章后新地点原句与忽略动作，选中地点可按章回看原句并一键跳回该章定位", async () => {
    const base = buildSampleAtlas();
    const withChapterTray: WorldAtlasDocument = {
      ...base,
      locations: [
        ...base.locations,
        {
          id: "loc-tray-quote",
          name: "暗河鬼市",
          kind: "landmark",
          tags: ["第3章出场"],
          summary: "第 3 章新出场：「沈砚掀开石板，顺着台阶潜入地底的暗河鬼市。」",
          provenance: { source: "ai", status: "needs-review" },
        },
      ],
    };
    setupMockApi(withChapterTray);
    const onOpenChapter = vi.fn();

    render(<WorldMapStudio bookId="book-1" onOpenChapter={onOpenChapter} />);
    await waitFor(() => expect(screen.getByTestId("phaser-atlas-view")).toBeTruthy());

    // 1. 待放置托盘展示来源章节、原句，并支持点击忽略
    const trayItem = screen.getByTestId("tray-location-loc-tray-quote");
    expect(trayItem.textContent).toContain("暗河鬼市");
    expect(trayItem.textContent).toContain("第3章出场");
    expect(trayItem.textContent).toContain("顺着台阶潜入地底的暗河鬼市");

    fireEvent.click(screen.getByTestId("tray-dismiss-loc-tray-quote"));
    expect(screen.queryByTestId("tray-location-loc-tray-quote")).toBeNull();

    // 2. 在画布点选「樊川区」节点，右侧检查器展示按章记忆与原句回看，点原句触发带 quote 的章节跳转
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    const memoryBox = await screen.findByTestId("inspector-world-evidence");
    await waitFor(() => expect(memoryBox.textContent).toContain("樊川四高操场上忽然亮起异常灵光"));

    fireEvent.click(screen.getByTestId("world-evidence-open-chapter"));
    expect(onOpenChapter).toHaveBeenCalledWith(2, "樊川四高操场上忽然亮起异常灵光。");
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
      fromPlacement: { mapId: "map-root", pos: { u: 0.5, v: 0.5 }, source: "cbdb", reference: "条目 101" },
      toPos: { u: 0.8, v: 0.2 },
    });
    doc = moveCmd.redo(doc);
    history = pushCommandToHistory(history, moveCmd);
    expect(doc.locations.find((l) => l.id === "loc-1")?.placement).toEqual({
      mapId: "map-root", pos: { u: 0.8, v: 0.2 }, source: "author",
    });
    expect(history.future.length).toBe(0);

    const undoneMove = undoCommandInHistory(history, doc);
    expect(undoneMove.doc.locations.find((l) => l.id === "loc-1")?.placement).toEqual({
      mapId: "map-root", pos: { u: 0.5, v: 0.5 }, source: "cbdb", reference: "条目 101",
    });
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

describe("P1 · 一张地图，两个工作方式（沉浸浏览 / 证据对照）", () => {
  it("默认沉浸浏览：无演示样书噪音，目录与时间轴收为轻量控件，点选地点才浮出详情，Esc/关闭归还焦点", async () => {
    setupMockApi();
    render(<WorldMapStudio bookId="book-p1-immersive" />);
    const shell = await screen.findByTestId("world-atlas-shell");
    expect(shell.getAttribute("data-layout-mode")).toBe("immersive");
    expect(screen.getByTestId("atlas-layout-immersive").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("atlas-layout-evidence").getAttribute("aria-pressed")).toBe("false");

    // 严禁混入实验原型甲乙/样书/面积调试/场景预设文案
    expect(shell.textContent).not.toMatch(/版式甲|版式乙|演示样书|画布占比|沪上 2077/);

    // 默认不展开目录侧栏、不浮出检查器，时间轴收为单行胶囊
    expect(screen.queryByTestId("world-map-tree")).toBeNull();
    expect(screen.queryByTestId("atlas-immersive-floating-card")).toBeNull();
    expect(screen.getByTestId("immersive-scrubber-bar")).toBeTruthy();
    expect(screen.getByTestId("immersive-scrubber-toggle").getAttribute("aria-expanded")).toBe("false");

    // WebGL 地点共用画布焦点；关闭详情归还焦点到画布，保留重新查看入口。
    const locBtn = await screen.findByTestId("stage-location-loc-fanchuan");
    const mapHost = screen.getByTestId("phaser-atlas-host");
    mapHost.focus();
    fireEvent.click(locBtn);
    expect(await screen.findByTestId("atlas-immersive-floating-card")).toBeTruthy();
    fireEvent.keyDown(shell, { key: "Escape" });
    expect(screen.queryByTestId("atlas-immersive-floating-card")).toBeNull();
    expect(document.activeElement).toBe(mapHost);
    expect(screen.getByTestId("immersive-reopen-detail")).toBeTruthy();
  });

  it("沉浸浏览 ⇄ 证据对照热切不重建画布、不丢层级/选择/章节/未保存草稿，切回证据对照默认重开，偏好按书隔离", async () => {
    setupMockApi();
    const { unmount } = render(<WorldMapStudio bookId="book-p1-switch" />);
    await screen.findByTestId("scrubber-status");

    const initialMainStage = screen.getByTestId("world-atlas-main-stage");

    // 钻入子图、落位新地点产生 dirty 草稿、切换章号并选中地点
    fireEvent.click(screen.getByTestId("tray-place-center-loc-tray-1"));
    expect(screen.getByTestId("world-map-save-btn").textContent).toContain("*");
    fireEvent.doubleClick(await screen.findByTestId("stage-location-loc-fanchuan"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");
    fireEvent.change(screen.getByLabelText("投影章节号"), { target: { value: "3" } });
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-hub"));
    expect(screen.getByTestId("atlas-immersive-floating-card")).toBeTruthy();

    // 在同一图层上连续切换布局：画布 DOM 实例完全不变（零卸载重建）
    const submapCanvasBeforeSwitch = screen.getByTestId("test-atlas-stage");

    // 切到证据对照：画布节点不重建，层级、选中地点、章号、未保存草稿全部保留
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-layout-mode")).toBe("evidence");
    expect(screen.getByTestId("world-atlas-main-stage")).toBe(initialMainStage);
    expect(screen.getByTestId("test-atlas-stage")).toBe(submapCanvasBeforeSwitch);
    expect(screen.getByTestId("world-atlas-shell").getAttribute("data-active-map-id")).toBe("map-fanchuan");
    expect((screen.getByLabelText("地点名称") as HTMLInputElement).value).toBe("麻坪货运中转站");
    expect((screen.getByLabelText("投影章节号") as HTMLInputElement).value).toBe("3");
    expect(screen.getByTestId("world-map-save-btn").textContent).toContain("*");

    // 在证据对照中手动收起检查器 -> 切回沉浸 -> 再切回证据对照：默认重新展开检查器
    fireEvent.click(screen.getByTestId("inspector-collapse-btn"));
    expect(screen.queryByTestId("world-atlas-inspector")).toBeNull();
    fireEvent.click(screen.getByTestId("atlas-layout-immersive"));
    expect(screen.getByTestId("world-atlas-main-stage")).toBe(initialMainStage);
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    expect(screen.getByTestId("world-atlas-inspector")).toBeTruthy();

    // 卸载后重新挂载同书恢复证据对照，另一本书仍默认沉浸浏览
    unmount();
    const { rerender } = render(<WorldMapStudio bookId="book-p1-switch" />);
    expect((await screen.findByTestId("world-atlas-shell")).getAttribute("data-layout-mode")).toBe("evidence");
    rerender(<WorldMapStudio bookId="book-p1-other" />);
    expect((await screen.findByTestId("world-atlas-shell")).getAttribute("data-layout-mode")).toBe("immersive");
  });

  it("窄容器宽度（即使全屏视口很宽）在证据对照模式下自动降级为抽屉并保留「第 N 章 · 证据」入口", async () => {
    setupMockApi();
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "world-atlas-shell") {
        return { width: 520, height: 720, top: 0, left: 0, right: 520, bottom: 720, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      render(<WorldMapStudio bookId="book-p1-narrow" />);
      const shell = await screen.findByTestId("world-atlas-shell");
      await screen.findByTestId("scrubber-status");
      fireEvent.click(screen.getByTestId("atlas-layout-evidence"));

      expect(shell.getAttribute("data-evidence-drawer")).toBe("true");
      const trigger = screen.getByTestId("atlas-evidence-drawer-trigger");
      expect(trigger.textContent).toContain("第 5 章 · 证据");
      expect(screen.queryByTestId("atlas-evidence-drawer")).toBeNull();

      trigger.focus();
      fireEvent.click(trigger);
      expect(await screen.findByTestId("atlas-evidence-drawer")).toBeTruthy();
      fireEvent.keyDown(shell, { key: "Escape" });
      expect(screen.queryByTestId("atlas-evidence-drawer")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
    }
  });

  it("路线按地图边 ID 取证，翻页只追加历史；章号可用但原句失效时只跳章，缺章不能跳转", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    const queries: Record<string, string>[] = [];
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      if (!res.target) return res;
      const params = Object.fromEntries(new URL(url, "https://example.test").searchParams);
      queries.push(params);
      const belief = { kind: "belief", observer: "reader", claim: { routeId: "edge-gz-1", passable: true }, chapterNumber: 4 };
      return params.offset ? { ...res, current: [{ ...belief, summary: "旧结论不能复活" }], records: [
        { ...belief, chapterNumber: 2, summary: "早期读者认知", chapterAvailable: false, quote: "缺章原文" },
        { ...belief, chapterNumber: 1, summary: "来源未核对", quote: "未核验原文" },
      ] } : { ...res, current: [{ ...belief, summary: "读者目前所知" }], nextOffset: 50,
        locationLinks: [{ locationId: "loc-xijing", entryId: "entry-xijing" }],
        records: [{ ...belief, chapterAvailable: true, summary: "专线已经恢复" }] };
    });
    const onOpenChapter = vi.fn();
    const onOpenEntry = vi.fn();
    render(<WorldMapStudio bookId="book-route" onOpenChapter={onOpenChapter} onOpenEntry={onOpenEntry} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(screen.getByTestId("stage-route-edge-gz-1"));
    fireEvent.click(await screen.findByTestId("world-evidence-more"));
    await screen.findByText("早期读者认知");
    const first = { routeId: "edge-gz-1", observer: "author", asOfChapter: "5" };
    expect(queries).toEqual([first, { ...first, offset: "50" }]);
    expect(screen.getByText("读者目前所知")).toBeTruthy();
    expect(screen.queryByText("旧结论不能复活")).toBeNull();
    expect(screen.getByText("专线已经恢复")).toBeTruthy();
    expect(screen.queryByText(/缺章原文|未核验原文/)).toBeNull();
    expect(screen.queryByTestId("world-evidence-more")).toBeNull();
    fireEvent.click(screen.getByTestId("world-evidence-open-chapter"));
    expect(onOpenChapter).toHaveBeenCalledWith(4);
    fireEvent.click(screen.getByText("地点 · 西京市"));
    expect(onOpenEntry).toHaveBeenCalledWith("entry-xijing", "西京市");
  });

  it("续页被拒清除原文和跳转，重试从首屏重新核对权限", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    const offsets: (string | null)[] = [];
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      if (!res.target) return res;
      const offset = new URL(url, "https://example.test").searchParams.get("offset");
      offsets.push(offset);
      if (offset) throw new ApiRequestError("当前无法查看此对象的证据。", { status: 403 });
      return { ...res, nextOffset: 50 };
    });
    render(<WorldMapStudio bookId="book-access" onOpenChapter={vi.fn()} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    fireEvent.click(await screen.findByTestId("world-evidence-more"));
    await screen.findByText(/当前无法查看此对象的证据/);
    expect(screen.queryByTestId("world-evidence-open-chapter")).toBeNull();
    expect(screen.queryByText(/樊川四高操场上/)).toBeNull();
    fireEvent.click(screen.getByText("重试"));
    await screen.findByTestId("world-evidence-open-chapter");
    expect(offsets).toEqual([null, "50", null]);
  });

  it("作者只打开接口绑定的地点与曾到访人物，全书时才给出关联伏笔", async () => {
    const atlas = buildSampleAtlas();
    atlas.characterPins[0] = { ...atlas.characterPins[0]!, jingweiEntryId: "character-entry" };
    setupMockApi(atlas);
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      if (!res.target) return res;
      return { ...res, locationLinks: [{ locationId: "loc-fanchuan", entryId: "ent-fanchuan" }],
        characterEntryIds: ["character-entry"], foreshadowEntryIds: ["foreshadow-entry"] };
    });
    const onOpenEntry = vi.fn();
    const onOpenForeshadow = vi.fn();
    render(<WorldMapStudio bookId="book-links" onOpenEntry={onOpenEntry} onOpenForeshadow={onOpenForeshadow} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    fireEvent.click(await screen.findByText("地点 · 樊川区"));
    fireEvent.click(screen.getByText("曾到访 · 薛行之"));
    expect(onOpenEntry.mock.calls).toEqual([["ent-fanchuan", "樊川区"], ["character-entry", "薛行之"]]);
    expect(screen.queryByText(/关联伏笔/)).toBeNull();
    fireEvent.click(screen.getByTestId("scrubber-latest-btn"));
    fireEvent.click(await screen.findByText("关联伏笔 1"));
    expect(onOpenForeshadow).toHaveBeenCalledWith("foreshadow-entry");
    const request = mockFetchJson.mock.calls.filter(([url]) => url.includes("/world-map/evidence?")).at(-1)!;
    expect(Object.fromEntries(new URL(request[0], "https://example.test").searchParams))
      .toEqual({ observer: "author", locationId: "loc-fanchuan" });
  });

  it("作者切角色、换人及切读者时清空原句与跳转，优先按实体 ID 取证，不回填迟到页或串视角回包", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    const queries: Record<string, string>[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      const params = Object.fromEntries(new URL(url, "https://example.test").searchParams);
      const observer = { characterId: "ent:xue&1" };
      const claim = { locationId: "loc-fanchuan", state: "开放" };
      if (res.projection && params.pov === "薛行之") {
        res.projection.beliefs = { current: [{ observer, claim, summary: "投影不能补详情" }] };
      }
      if (!res.target) return res;
      queries.push(params);
      if (params.offset) {
        await pending;
        return { ...res, records: [{ kind: "event", summary: "迟到的作者记录", chapterNumber: 1 }] };
      }
      if (params.observer === "author") return { ...res, nextOffset: 50, characterEntryIds: ["author-only"] };
      if (params.observer === "reader") return { ...res, observer: "author", records: [{ kind: "event", summary: "串视角记录", chapterNumber: 2 }] };
      if (params.pov !== "ent:xue&1") return res;
      return { ...res, disclosure: { state: "rumored" }, characterEntryIds: ["author-only"], records: [
        { kind: "belief", observer, claim, summary: "角色听闻", chapterNumber: 3, chapterAvailable: true, quote: "不可见原句" },
        { kind: "event", summary: "作者记忆", chapterNumber: 1 },
        { kind: "belief", observer: "objective", claim, summary: "客观真相", chapterNumber: 1 },
        { kind: "belief", observer: { characterId: "other" }, claim, summary: "其他角色的说法", chapterNumber: 3 },
      ] };
    });
    render(<WorldMapStudio bookId="book-observers" onOpenEntry={vi.fn()} onOpenChapter={vi.fn()} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));
    await screen.findByTestId("world-evidence-open-chapter");
    fireEvent.click(screen.getByTestId("world-evidence-more"));
    fireEvent.click(screen.getByTestId("perspective-pov-btn"));
    expect(screen.queryByTestId("world-evidence-open-chapter")).toBeNull();
    expect(screen.queryByText(/樊川四高操场上/)).toBeNull();
    await screen.findByText("角色听闻");
    await act(async () => { release(); });
    expect(screen.getByText("仅有传闻")).toBeTruthy();
    expect(screen.queryByText(/投影不能补详情|不可见原句|客观真相|作者记忆|迟到的作者记录|其他角色的说法/)).toBeNull();
    expect(screen.queryByTestId("world-evidence-links")).toBeNull();
    expect(screen.queryByTestId("world-evidence-open-chapter")).toBeNull();
    fireEvent.change(screen.getByTestId("pov-character-input"), { target: { value: "旧书角色" } });
    expect(screen.queryByText("角色听闻")).toBeNull();
    await screen.findByText("当前认知未知");
    fireEvent.click(screen.getByTestId("perspective-reader-btn"));
    await screen.findByText(/地图证据读取失败/);
    expect(screen.queryByText("串视角记录")).toBeNull();
    const target = { locationId: "loc-fanchuan", asOfChapter: "5" };
    expect(queries).toEqual([
      { ...target, observer: "author" }, { ...target, observer: "author", offset: "50" },
      { ...target, observer: "character", pov: "ent:xue&1" }, { ...target, observer: "character", pov: "旧书角色" },
      { ...target, observer: "reader" },
    ]);
  });

  it("作者视角按授权数据分组对照「客观事实 / 读者已知 / 角色认知」并可回看原句；缺少比较数据时不推算误信", async () => {
    setupMockApi();
    const respond = mockFetchJson.getMockImplementation()!;
    mockFetchJson.mockImplementation(async (url, init) => {
      const res = await respond(url, init);
      const objective = { eventId: "b-obj", observer: "objective", chapterNumber: 3,
        claim: { locationId: "loc-fanchuan", state: "灵脉封锁" }, summary: "第3章叙述：「灵脉封锁」" };
      if (res.projection) {
        res.projection.beliefs = { current: [{ ...objective, evidenceText: "未核验的投影原句" }], history: [] };
      }
      if (res.target) {
        const reader = { eventId: "b-reader", observer: "reader", chapterNumber: 4,
          claim: { locationId: "loc-fanchuan", state: "外松内紧" }, summary: "第4章叙述：「外松内紧」" };
        const character = { eventId: "b-char", observer: { characterId: "ent:book:xue" }, observerName: "薛行之",
          chapterNumber: 5, claim: { locationId: "loc-fanchuan", state: "仍可自由出入" }, action: "misbelief",
          summary: "第5章听闻：误信「仍可自由出入」" };
        res.current = res.asOfChapter === 4 ? [objective] : [objective, reader, character];
        res.records = res.asOfChapter === 4 ? [] : [{ ...character, kind: "belief", chapterAvailable: true,
          quote: "薛行之听茶博士说樊川已经解禁。" }];
      }
      return res;
    });

    const onOpenChapter = vi.fn();
    render(<WorldMapStudio bookId="book-p1-evidence" onOpenChapter={onOpenChapter} />);
    await screen.findByTestId("scrubber-status");
    fireEvent.click(screen.getByTestId("atlas-layout-evidence"));
    fireEvent.click(await screen.findByTestId("stage-location-loc-fanchuan"));

    await screen.findByTestId("inspector-perspective-comparison");
    expect(screen.getByTestId("inspector-world-evidence").textContent).toContain("樊川区 · 分视角证据");
    expect(screen.queryByText(/未核验的投影原句/)).toBeNull();
    expect(screen.getByTestId("world-evidence-records").textContent).toContain("当前有效");
    expect(screen.getByTestId("perspective-group-objective").textContent).toContain("客观事实");
    expect(screen.getByTestId("perspective-group-reader").textContent).toContain("读者已知");
    expect(screen.getByTestId("perspective-group-character").textContent).toContain("薛行之");
    expect(screen.getByTestId("perspective-group-character").textContent).toContain("误信");
    expect(screen.queryByTestId("perspective-partial-hint")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "回看第5章原句" }));
    expect(onOpenChapter).toHaveBeenCalledWith(5, "薛行之听茶博士说樊川已经解禁。");

    // 切到仅有单一客观记录的第 4 章：只展示可用证据并提示不做前端推算
    fireEvent.change(screen.getByLabelText("投影章节号"), { target: { value: "4" } });
    await screen.findByTestId("perspective-partial-hint");
    expect(screen.queryByTestId("perspective-group-character")).toBeNull();
  });
});
