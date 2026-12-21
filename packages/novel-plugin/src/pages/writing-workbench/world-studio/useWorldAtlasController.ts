/**
 * 分层世界地图控制器 Hook：集中承载数据读写、树结构变更 API、命令栈、投影与键盘快捷键。
 *
 * 将状态与网络副作用从 `WorldAtlasShell.tsx` 拆离，确保外壳视图与控制器都简洁易维护（各自 < 600 行）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useReactFlow } from "@xyflow/react";

import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import {
  clampAtlasInspectorWidth,
  clampAtlasTreeWidth,
  loadAtlasSidebarPreferences,
  saveAtlasSidebarPreferences,
  type AtlasSidebarPreferences,
} from "./atlas-layout";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";
import {
  highlightFromChangeSet,
  useCanvasHighlight,
  useCanvasSelectionReporter,
} from "../canvas-kit";
import { diffWorldMapDocuments } from "../../../engine/world-map/map-diff";
import type { CreateLocalMapInput, MapCreateWizardPreset, WrapRootSubmitInput } from "./MapCreateWizard";
import { resolveToolByShortcutKey, type MapCanvasTool } from "./MapDrawingToolbar";
import { buildViewportTransitionOptions, useMapMotion } from "./map-motion";
import type { RebuildLayerSubmitInput } from "./RebuildLayerDrawer";
import {
  createAddLocationCommand,
  createDeleteEdgeCommand,
  createPlaceLocationCommand,
  createSaveTerrainVersionCommand,
  createTogglePinnedCommand,
  useMapCommandHistory,
} from "./useMapCommandHistory";
import { edgeVisibleAt } from "../../../engine/world-map/spatial-query";
import { TERRAIN_TEMPLATE_LABELS, type TerrainGenerationParams } from "../../../engine/world-map/terrain";
import type { SpacePlacementPayload } from "./space/FallbackSpaceView";
import type { AtlasSelection } from "./views/Plane2DView";
import type { MeasureOverlayState } from "./views/Plane2DOverlays";
import type { TerrainSaveVersionOptions } from "./views/TerrainView";
import type { InspectorTabKey } from "./WorldAtlasInspector";
import {
  buildMapBreadcrumbPath,
  createClientEmptyWorldMap,
  createDefaultFrameForKind,
  getMapStackTabs,
  isPos2D,
  type JingweiSyncCandidate,
  type MapNode,
  type MapRecognitionStatus,
  type MapVersion,
  type Pos,
  type Pos2D,
  type ShortestPathResult,
  type SpatialContinuityReport,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapApiBasemapUploadResponse,
  type WorldMapApiContinuityQueryResponse,
  type WorldMapApiDeleteMapResponse,
  type WorldMapApiGetResponse,
  type WorldMapApiHistoryResponse,
  type WorldMapApiProjectionResponse,
  type WorldMapApiRebuildResponse,
  type WorldMapApiRestoreArchivedResponse,
  type WorldMapApiRouteQueryResponse,
  type WorldMapApiSaveResponse,
  type WorldMapApiSyncResponse,
  type WorldMapApiUndoResponse,
  type WorldMapApiWrapRootResponse,
  type WorldMapCollabSummary,
  type WorldMapHistoryEntry,
  type WorldProjectionResult,
} from "./world-map-client-types";

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/** AI（或恢复）刚改过地图：面板顶部的合并提示条用。 */
export interface WorldMapAgentChange {
  readonly revision: number;
  readonly updatedBy: "agent" | "restore";
  readonly created: number;
  readonly changed: number;
  readonly removed: number;
  readonly label?: string;
  /** 可撤销时给出版本 id（AI 写入且有写入前快照）。 */
  readonly undoVersionId?: string;
}

function makeClientId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
}

export function useWorldAtlasController(bookId: string, focusEntryId?: string | null, focusEntrySeq?: number) {
  const reactFlow = useReactFlow();
  const motion = useMapMotion();

  const [doc, setDoc] = useState<WorldAtlasDocument>(createClientEmptyWorldMap);
  const [revision, setRevision] = useState<string | null>(null);
  const [collab, setCollab] = useState<WorldMapCollabSummary | null>(null);
  const collabRef = useRef<WorldMapCollabSummary | null>(null);
  /** 上一版已加载的地图（AI 改图后据此算增改删）。 */
  const docRef = useRef<WorldAtlasDocument | null>(null);
  const [agentChange, setAgentChange] = useState<WorldMapAgentChange | null>(null);
  const [undoingAgentChange, setUndoingAgentChange] = useState(false);
  // AI 改图后的合并高亮：新增绿、修改黄、删除红，6 秒后自动淡出（减少动效时不闪烁，见 canvas-theme.css）。
  const changeHighlight = useCanvasHighlight();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflictBanner, setConflictBanner] = useState(false);
  const [notice, setNotice] = useState<{ readonly tone: "info" | "error"; readonly text: string } | null>(null);

  const [activeMapId, setActiveMapId] = useState<string>("map-root");
  const [transitionMode, setTransitionMode] = useState<"none" | "drill" | "back" | "stack">("none");
  const [sidebarPrefs, setSidebarPrefs] = useState<AtlasSidebarPreferences>(() => loadAtlasSidebarPreferences(bookId));
  const [inspectorTab, setInspectorTab] = useState<InspectorTabKey>("location");
  const [activeTool, setActiveTool] = useState<MapCanvasTool>("select");
  const [selection, setSelection] = useState<AtlasSelection>(null);
  const [justPlacedLocationId, setJustPlacedLocationId] = useState<string | null>(null);

  useLayoutEffect(() => {
    setSidebarPrefs(loadAtlasSidebarPreferences(bookId));
  }, [bookId]);

  const updateSidebarPrefs = useCallback(
    (patch: Partial<AtlasSidebarPreferences>) => {
      setSidebarPrefs((prev) => {
        const next: AtlasSidebarPreferences = {
          treeWidth: patch.treeWidth !== undefined ? clampAtlasTreeWidth(patch.treeWidth) : prev.treeWidth,
          inspectorWidth: patch.inspectorWidth !== undefined ? clampAtlasInspectorWidth(patch.inspectorWidth) : prev.inspectorWidth,
          treeOpen: patch.treeOpen !== undefined ? patch.treeOpen : prev.treeOpen,
          inspectorOpen: patch.inspectorOpen !== undefined ? patch.inspectorOpen : prev.inspectorOpen,
        };
        saveAtlasSidebarPreferences(bookId, next);
        return next;
      });
    },
    [bookId],
  );

  const treeOpen = sidebarPrefs.treeOpen;
  const inspectorOpen = sidebarPrefs.inspectorOpen;
  const setTreeOpen = useCallback((open: boolean) => updateSidebarPrefs({ treeOpen: open }), [updateSidebarPrefs]);
  const setInspectorOpen = useCallback((open: boolean) => updateSidebarPrefs({ inspectorOpen: open }), [updateSidebarPrefs]);
  const commitTreeWidth = useCallback((width: number) => updateSidebarPrefs({ treeWidth: width }), [updateSidebarPrefs]);
  const commitInspectorWidth = useCallback((width: number) => updateSidebarPrefs({ inspectorWidth: width }), [updateSidebarPrefs]);

  const [syncCandidates, setSyncCandidates] = useState<{
    readonly locations: readonly JingweiSyncCandidate[];
    readonly factions: readonly JingweiSyncCandidate[];
  }>({ locations: [], factions: [] });
  const [syncing, setSyncing] = useState(false);
  const [confirmSyncDirty, setConfirmSyncDirty] = useState(false);

  const [projection, setProjection] = useState<WorldProjectionResult | null>(null);
  const [projectionStatus, setProjectionStatus] = useState<"loading" | "ready" | "error">("loading");
  // 进度条的长度不跟着当前切片清空，否则拖动或连续回放会被重置到第一章。
  const [chapterLimit, setChapterLimit] = useState(1);
  const [perspectiveMode, setPerspectiveMode] = useState<"author" | "reader" | "pov">("author");
  const [povCharacter, setPovCharacter] = useState<string>("");
  const [latestWrittenChapter, setLatestWrittenChapter] = useState(0);
  // undefined：未选截止章（含新书）；null：作者明确选择全书规划。
  const [asOfChapter, setAsOfChapter] = useState<number | null | undefined>();

  const [measureState, setMeasureState] = useState<MeasureOverlayState | null>(null);
  const [routeQueryResult, setRouteQueryResult] = useState<ShortestPathResult | null>(null);
  const [routeQueryLoading, setRouteQueryLoading] = useState(false);
  const [continuityReport, setContinuityReport] = useState<SpatialContinuityReport | null>(null);
  const [continuityLoading, setContinuityLoading] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<readonly WorldMapHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardPreset, setWizardPreset] = useState<MapCreateWizardPreset | null>(null);
  const [wizardError, setWizardError] = useState<string | null>(null);
  const [wrappingRoot, setWrappingRoot] = useState(false);
  const [rebuildOpen, setRebuildOpen] = useState(false);
  const [rebuildSubmitting, setRebuildSubmitting] = useState(false);
  const [rebuildError, setRebuildError] = useState<string | null>(null);
  const [deletingMap, setDeletingMap] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [uploadingBasemap, setUploadingBasemap] = useState(false);

  const baseApi = `/api/books/${encodeURIComponent(bookId)}/world-map`;
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const atlasReqSeqRef = useRef(0);
  const projectionReqSeqRef = useRef(0);
  const routeReqSeqRef = useRef(0);

  const beginProjection = useCallback(() => {
    // 切片改变后，旧位置、原句、寻路结果和仍在途的请求一起失效；不清空可编辑文档。
    setProjection(null);
    setProjectionStatus("loading");
    routeReqSeqRef.current++;
    setRouteQueryResult(null);
    setRouteQueryLoading(false);
    setMeasureState(null);
    setContinuityReport(null);
    setContinuityLoading(false);
    return ++projectionReqSeqRef.current;
  }, []);

  const acceptProjection = useCallback((seq: number, result: WorldProjectionResult | null | undefined, chapter: number | null, pov?: string) => {
    if (seq !== projectionReqSeqRef.current) return;
    if (!result || (result.asOfChapter ?? null) !== chapter || result.disclosure.pov?.character !== pov) {
      setProjectionStatus("error");
      return;
    }
    setChapterLimit((prev) => Math.max(1, result.maxChapter, chapter === null ? 1 : prev));
    const visible = (id: string) => !pov || (result.disclosure.pov?.byLocation[id]?.state ?? "hidden") !== "hidden";
    const allowed = (point: WorldProjectionResult["characterPositions"][number]) =>
      (chapter === null || point.chapterNumber <= chapter) && (!pov || point.characterName === pov) && visible(point.locationId);
    setProjection({
      ...result,
      characterPositions: result.characterPositions.filter(allowed),
      characterTracks: Object.fromEntries(Object.entries(result.characterTracks)
        .filter(([name]) => !pov || name === pov)
        .map(([name, track]) => [name, track.filter(allowed)])),
      activeVoyages: result.activeVoyages.filter((v) => (chapter === null || v.departChapter <= chapter)
        && visible(v.fromLocationId) && visible(v.toLocationId)),
      staleChapters: result.staleChapters?.filter((n) => chapter === null || n <= chapter),
    });
    setProjectionStatus("ready");
  }, []);

  const refreshProjection = useCallback(async (chapter: number | null | undefined, overrides?: { perspectiveMode?: "author" | "reader" | "pov"; povCharacter?: string }) => {
    const seq = beginProjection();
    const mode = overrides?.perspectiveMode ?? perspectiveMode;
    const pov = mode === "pov" ? (overrides?.povCharacter ?? povCharacter).trim() : undefined;
    if (chapter === undefined || (chapter === null && mode !== "author") || pov === "") {
      setProjectionStatus("ready");
      return;
    }
    const params = new URLSearchParams();
    if (chapter !== null) params.set("asOfChapter", String(chapter));
    if (pov) params.set("pov", pov);
    if (mode === "reader") params.set("observer", "reader");
    try {
      const res = await fetchJson<WorldMapApiProjectionResponse>(`${baseApi}/projection${params.size ? `?${params}` : ""}`);
      if (seq !== projectionReqSeqRef.current) return;
      if (res.empty) setProjectionStatus("ready");
      else acceptProjection(seq, res.projection, chapter, pov);
    } catch {
      if (seq === projectionReqSeqRef.current) setProjectionStatus("error");
    }
  }, [acceptProjection, baseApi, beginProjection, perspectiveMode, povCharacter]);

  const showNotice = useCallback((text: string, tone: "info" | "error" = "info") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    if (tone === "info") {
      noticeTimerRef.current = setTimeout(() => setNotice(null), 2500);
    }
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  const editSeq = useRef(0);
  const applyDocumentMutation = useCallback((updater: (prev: WorldAtlasDocument) => WorldAtlasDocument) => {
    editSeq.current++;
    setDoc((prev) => updater(prev));
    setDirty(true);
    setConflictBanner(false);
  }, []);

  const history = useMapCommandHistory({ onApplyDocument: applyDocumentMutation });

  // 首载之后的热刷新不再点亮整屏 loading：否则画布被卸载重建，视口与选中项全丢。
  const atlasLoadedOnceRef = useRef(false);

  const loadAtlas = useCallback(async () => {
    if (perspectiveMode !== "author") return;
    const seq = ++atlasReqSeqRef.current;
    // 仅在截止章匹配时复用随图返回的作者投影。
    const initial = !atlasLoadedOnceRef.current;
    const projectionSeq = beginProjection();
    if (initial) setLoading(true);
    setLoadError(null);
    setConflictBanner(false);
    try {
      const cutoff = asOfChapter ? `&asOfChapter=${asOfChapter}` : "";
      const data = await fetchJson<WorldMapApiGetResponse>(`${baseApi}?syncJingwei=1&project=1${cutoff}`);
      if (seq !== atlasReqSeqRef.current) return;
      const nextDoc = data.map?.schemaVersion === 2 && Array.isArray(data.map.maps) && data.map.maps.length > 0
        ? data.map
        : createClientEmptyWorldMap();
      const prevCollab = collabRef.current;
      const nextCollab = data.collab ?? null;
      if (
        atlasLoadedOnceRef.current && prevCollab && nextCollab && docRef.current
        && nextCollab.revision > prevCollab.revision && nextCollab.updatedBy !== "user"
      ) {
        // 合并更新：AI 或恢复刚改过地图——整图换新，但把增改删标出来，作者一眼看到动了哪里。
        const changes = diffWorldMapDocuments(docRef.current as never, nextDoc as never);
        changeHighlight.show(highlightFromChangeSet(changes));
        const latest = nextCollab.versions.find((v) => v.revision === nextCollab.revision);
        setAgentChange({
          revision: nextCollab.revision,
          updatedBy: nextCollab.updatedBy,
          created: changes.created.length,
          changed: changes.changed.length,
          removed: changes.removed.length,
          ...(latest?.label ? { label: latest.label } : {}),
          ...(latest && latest.author === "agent" && latest.writeBeforeRevisionId ? { undoVersionId: latest.id } : {}),
        });
      }
      collabRef.current = nextCollab;
      setCollab(nextCollab);
      setDoc(nextDoc);
      setRevision(data.revision ?? null);
      if (projectionSeq === projectionReqSeqRef.current) {
        const latest = data.latestWrittenChapter ?? latestWrittenChapter;
        const chapter = initial || asOfChapter === latestWrittenChapter ? latest || undefined : asOfChapter;
        setLatestWrittenChapter(latest);
        setAsOfChapter(chapter);
        setChapterLimit(Math.max(1, latest, data.projection?.maxChapter ?? 0));
        if (chapter === undefined || nextDoc.locations.length === 0) setProjectionStatus("ready");
        else if (data.projection && (data.projection.asOfChapter ?? null) === chapter) {
          acceptProjection(projectionSeq, data.projection, chapter);
        } else void refreshProjection(chapter);
      }
      setSyncCandidates(data.syncCandidates ?? { locations: [], factions: [] });
      setActiveMapId((prev) => (nextDoc.maps.some((m) => m.id === prev) ? prev : nextDoc.rootMapId));
      setDirty(false);
      history.clear();
      atlasLoadedOnceRef.current = true;
    } catch (error) {
      if (seq !== atlasReqSeqRef.current) return;
      if (projectionSeq === projectionReqSeqRef.current) setProjectionStatus("error");
      const message = error instanceof Error ? error.message : "加载世界地图失败。";
      if (atlasLoadedOnceRef.current) showNotice(message, "error");
      else setLoadError(message);
    } finally {
      if (seq === atlasReqSeqRef.current) setLoading(false);
    }
  }, [acceptProjection, asOfChapter, baseApi, beginProjection, history, latestWrittenChapter, perspectiveMode, refreshProjection, showNotice]);

  useEffect(() => {
    // 换书等价首次加载：恢复整屏 loading 语义。
    atlasLoadedOnceRef.current = false;
    void loadAtlas();
    return () => {
      atlasReqSeqRef.current++;
      projectionReqSeqRef.current++;
      routeReqSeqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  // 世界地图领域热刷新（T2.2）：经纬条目同步、章节结算、写章、地图自身变更后自动重拉。
  // 作者在画布上有未保存改动时只刷新投影数据，不整图重载（避免踩掉本地编辑）；
  // 事件合并防抖 150ms，整个改图过程保持画布视口与选中项不动。
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  docRef.current = doc;
  const asOfChapterRef = useRef(asOfChapter);
  asOfChapterRef.current = asOfChapter;

  useEffect(() => {
    if (!focusEntryId || perspectiveMode !== "author") return;
    // 搜索目标是地图原生 id；来自设定卡的请求仍按经纬绑定查找。
    if (focusEntryId.startsWith("search:map:")) {
      const mapId = focusEntryId.slice("search:map:".length);
      if (doc.maps.some(m => m.id === mapId)) {
        setActiveMapId(mapId);
        setSelection(null);
      }
      return;
    }
    const matched = focusEntryId.startsWith("search:location:")
      ? doc.locations.find(loc => loc.id === focusEntryId.slice("search:location:".length))
      : doc.locations.find(loc => loc.jingweiEntryId === focusEntryId || loc.id === focusEntryId);
    if (!matched) return;
    if (matched.placement?.mapId && doc.maps.some((m) => m.id === matched.placement!.mapId)) {
      setActiveMapId(matched.placement.mapId);
    }
    setSelection({ kind: "location", id: matched.id });
    setInspectorTab("location");
    setInspectorOpen(true);
  }, [doc.locations, doc.maps, focusEntryId, focusEntrySeq, perspectiveMode]);

  // 导航、画布、计数和检查器共用只读切片；所有编辑、撤销、保存仍只操作完整草稿 doc。
  const viewDoc = useMemo<WorldAtlasDocument>(() => {
    const source = perspectiveMode === "author" ? doc : projection?.map;
    if (!source?.maps.length) return createClientEmptyWorldMap();
    const disclosure = perspectiveMode === "pov" ? projection?.disclosure.pov?.byLocation : projection?.disclosure.reader;
    const visible = (id: string) => perspectiveMode === "author" || (disclosure?.[id]?.state ?? "hidden") !== "hidden";
    const projectedRoads = new Map(projection?.map.edges.map((edge) => [edge.id, edge]));
    const hasStateChange = new Set(projection?.beliefs?.current.flatMap(({ observer, claim }) =>
      observer === "objective" && "routeId" in claim ? [claim.routeId] : []));
    return {
      ...source,
      locations: perspectiveMode === "author" ? source.locations : source.locations.filter((loc) => visible(loc.id)),
      edges: source.edges.filter((edge) => asOfChapter === undefined
        ? edge.validFromChapter === undefined && edge.validUntilChapter === undefined
        : edgeVisibleAt(edge, asOfChapter ?? undefined) && visible(edge.fromLocationId) && visible(edge.toLocationId))
        .map((edge) => {
          const projected = hasStateChange.has(edge.id) && projectedRoads.get(edge.id);
          return projected ? { ...edge, terrain: projected.terrain, blockedReason: projected.blockedReason } : edge;
        }),
      voyages: source.voyages.filter((v) => projection && (asOfChapter === null || v.departChapter <= (asOfChapter ?? 0))
        && visible(v.fromLocationId) && visible(v.toLocationId)),
      characterPins: [],
    };
  }, [asOfChapter, doc, perspectiveMode, projection]);
  const currentMap: MapNode = useMemo(
    () => viewDoc.maps.find((m) => m.id === activeMapId) ?? viewDoc.maps.find((m) => m.id === viewDoc.rootMapId) ?? viewDoc.maps[0]!,
    [activeMapId, viewDoc.maps, viewDoc.rootMapId],
  );
  const breadcrumbs = useMemo(() => buildMapBreadcrumbPath(viewDoc, currentMap.id), [currentMap.id, viewDoc]);
  const stackTabs = useMemo(() => getMapStackTabs(viewDoc, currentMap.id), [currentMap.id, viewDoc]);
  const trayLocations = useMemo(() => viewDoc.locations.filter((loc) => !loc.placement), [viewDoc.locations]);
  const isPlane2D = currentMap.kind === "picture-2d" || currentMap.kind === "sketch-2d";

  const navigateToMap = useCallback((targetMapId: string, mode: "none" | "drill" | "back" | "stack" = "none") => {
    if (targetMapId === currentMap.id) return;
    setTransitionMode(mode);
    setActiveMapId(targetMapId);
    setSelection(null);
    setMeasureState(null);
  }, [currentMap.id]);

  useWritingProgressRefresh(bookId, () => {
    if (dirtyRef.current || perspectiveMode !== "author") {
      void refreshProjection(asOfChapterRef.current);
      if (dirtyRef.current) void checkAgentChangeWhileDirty();
    } else void loadAtlas();
  }, { scopes: ["world-map", "jingwei", "chapter", "memory"], debounceMs: 150 });

  /** 作者有未保存改动时 AI 改了地图：不整图重载踩掉本地编辑，只提示。 */
  const checkAgentChangeWhileDirty = useCallback(async () => {
    try {
      const res = await fetchJson<WorldMapCollabSummary & { readonly ok: boolean }>(`${baseApi}/collab`);
      const prev = collabRef.current;
      if (prev && res.revision > prev.revision && res.updatedBy !== "user") {
        showNotice("AI 刚修改了世界地图。你还有未保存的改动：直接保存会提示冲突，可先记下改动后重新加载查看 AI 的修改。");
      }
    } catch {
      // 轮询失败不打扰作者：保存时的 409 仍会兜底。
    }
  }, [baseApi, showNotice]);

  /** 撤销 AI 的这次修改（按写入前快照精确恢复；之后又有修改时服务端拒绝并说明）。 */
  const undoAgentChange = useCallback(async (versionId: string) => {
    if (dirtyRef.current) {
      showNotice("还有未保存的改动，请先保存或放弃后再撤销 AI 的修改。", "error");
      return;
    }
    setUndoingAgentChange(true);
    try {
      await fetchJson<WorldMapApiUndoResponse>(`${baseApi}/undo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ versionId }),
      });
      setAgentChange(null);
      showNotice("已撤销 AI 的这次修改");
      await loadAtlas();
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "撤销失败。", "error");
    } finally {
      setUndoingAgentChange(false);
    }
  }, [baseApi, loadAtlas, showNotice]);

  const dismissAgentChange = useCallback(() => {
    setAgentChange(null);
    changeHighlight.clear();
  }, [changeHighlight]);

  /** 固定/解除固定地点或路线（固定后 AI 写入不改坐标与路线参数）。 */
  const togglePinned = useCallback((target: "location" | "edge", id: string) => {
    if (target === "location") {
      const loc = doc.locations.find((item) => item.id === id);
      if (loc) history.execute(createTogglePinnedCommand({ target, id, name: loc.name, pinned: !loc.pinned }));
      return;
    }
    const edge = doc.edges.find((item) => item.id === id);
    if (!edge) return;
    const from = doc.locations.find((l) => l.id === edge.fromLocationId)?.name ?? edge.fromLocationId;
    const to = doc.locations.find((l) => l.id === edge.toLocationId)?.name ?? edge.toLocationId;
    history.execute(createTogglePinnedCommand({ target, id, name: `${from}→${to}`, pinned: !edge.pinned }));
  }, [doc.edges, doc.locations, history]);

  // 作者选区回传（防抖 300ms；只在作者视角上报，读者/角色视角可能选到未披露地点）。
  const existingElementIds = useMemo(
    () => new Set<string>([...doc.locations.map((l) => l.id), ...doc.edges.map((e) => e.id)]),
    [doc.edges, doc.locations],
  );
  useCanvasSelectionReporter({
    endpoint: perspectiveMode === "author" ? `${baseApi}/selection` : null,
    selectedIds: selection ? [selection.id] : [],
    existingIds: existingElementIds,
  });

  const changePerspectiveMode = useCallback((mode: "author" | "reader" | "pov") => {
    if (mode === perspectiveMode) return;
    // 只在进入角色视角时从可见投影选择默认人选，清空输入不能触发全书查询。
    const chapter = mode !== "author" && asOfChapter === null ? latestWrittenChapter || undefined : asOfChapter;
    const name = mode === "pov" && !povCharacter.trim()
      ? projection?.characterPositions.find((point) => point.chapterNumber <= (chapter ?? 0) && !point.staleSinceChapter)?.characterName ?? ""
      : povCharacter;
    setActiveTool("select");
    setInspectorTab("location");
    setNotice(null);
    setPovCharacter(name);
    setPerspectiveMode(mode);
    setAsOfChapter(chapter);
    void refreshProjection(chapter, { perspectiveMode: mode, povCharacter: name });
  }, [asOfChapter, latestWrittenChapter, perspectiveMode, povCharacter, projection, refreshProjection]);

  const changePovCharacter = useCallback((name: string) => {
    setPovCharacter(name);
    if (perspectiveMode === "pov") {
      void refreshProjection(asOfChapter, { povCharacter: name });
    }
  }, [asOfChapter, perspectiveMode, refreshProjection]);

  const placeLocationOnCurrentMap = useCallback((locationId: string, pos: Pos) => {
    const loc = doc.locations.find((item) => item.id === locationId);
    if (!loc || perspectiveMode !== "author") return;
    history.execute(createPlaceLocationCommand({
      locationId: loc.id,
      locationName: loc.name,
      prevPlacement: loc.placement,
      prevParentLocationId: loc.parentLocationId,
      nextPlacement: { mapId: currentMap.id, pos, source: "author" },
      nextParentLocationId: currentMap.representsLocationId,
    }));
    setSelection({ kind: "location", id: loc.id });
    setJustPlacedLocationId(loc.id);
    setTimeout(() => setJustPlacedLocationId((cur) => (cur === loc.id ? null : cur)), 320);
  }, [currentMap.id, currentMap.representsLocationId, doc.locations, history, perspectiveMode]);

  const placeLocationFromSpace = useCallback((locationId: string, payload: SpacePlacementPayload) => {
    placeLocationOnCurrentMap(locationId, payload.pos);
  }, [placeLocationOnCurrentMap]);

  const saveTerrainParams = useCallback((params: TerrainGenerationParams, options?: TerrainSaveVersionOptions) => {
    const serialized: Record<string, unknown> = {
      seed: params.seed,
      template: params.template,
      seaLevel: params.seaLevel,
      cellCount: params.cellCount,
      width: params.width,
      height: params.height,
      patches: params.patches.map((p) => ({ u: p.u, v: p.v, radius: p.radius, delta: p.delta })),
    };
    const seedHex = (Math.abs(Math.floor(params.seed)) >>> 0).toString(16).padStart(8, "0").slice(-8);
    const nextIndex = currentMap.versions.length + 1;
    const defaultLabel = params.patches.length > 0
      ? `笔刷修整 v${nextIndex}（${params.patches.length} 笔）`
      : `${TERRAIN_TEMPLATE_LABELS[params.template]} v${nextIndex}（#${params.seed}）`;
    const newVersion: MapVersion = {
      versionId: makeClientId("ver"),
      assetId: `ma_terrain_${seedHex}`,
      label: options?.label?.trim() || defaultLabel,
      includeLocationIds: [],
      recognitions: [],
      generationParams: serialized,
      createdAt: Date.now(),
      createdBy: "author",
    };

    const prevPositionsByLocationId: Record<string, Pos2D> = {};
    if (options?.relocatedPositions) {
      for (const locId of Object.keys(options.relocatedPositions)) {
        const existing = doc.locations.find((l) => l.id === locId);
        if (existing?.placement?.mapId === currentMap.id && isPos2D(existing.placement.pos)) {
          prevPositionsByLocationId[locId] = existing.placement.pos;
        }
      }
    }

    history.execute(createSaveTerrainVersionCommand({
      mapId: currentMap.id,
      prevActiveVersionId: currentMap.activeVersionId ?? currentMap.versions[0]?.versionId,
      newVersion,
      ...(Object.keys(prevPositionsByLocationId).length > 0 ? { prevPositionsByLocationId } : {}),
      ...(options?.relocatedPositions && Object.keys(options.relocatedPositions).length > 0
        ? { nextPositionsByLocationId: options.relocatedPositions }
        : {}),
    }));
    showNotice(`已新建地形版本「${newVersion.label}」（旧版本已保留，可随时切回），请记得保存地图`);
  }, [currentMap.activeVersionId, currentMap.id, currentMap.versions, doc.locations, history, showNotice]);

  const moveLocationToTray = useCallback((locationId: string) => {
    const loc = doc.locations.find((item) => item.id === locationId);
    if (!loc || !loc.placement) return;
    history.execute(createPlaceLocationCommand({
      locationId: loc.id,
      locationName: loc.name,
      prevPlacement: loc.placement,
      prevParentLocationId: loc.parentLocationId,
      nextPlacement: undefined,
      nextParentLocationId: loc.parentLocationId,
    }));
  }, [doc.locations, history]);

  const addLocationAtCenter = useCallback((name: string, kind: WorldLocationKind) => {
    const defaultPos: Pos = currentMap.kind === "planet-3d"
      ? { lat: 34.2, lon: 108.9 }
      : currentMap.kind === "star-map-3d"
        ? { x: 0, y: 0, z: 0 }
        : { u: 0.5, v: 0.5 };
    const newLoc: WorldLocationNode = {
      id: makeClientId("loc"),
      name,
      kind,
      ...(currentMap.representsLocationId ? { parentLocationId: currentMap.representsLocationId } : {}),
      placement: { mapId: currentMap.id, pos: defaultPos },
      provenance: { source: "author", status: "confirmed" },
    };
    history.execute(createAddLocationCommand(newLoc));
    setSelection({ kind: "location", id: newLoc.id });
  }, [currentMap.id, currentMap.kind, currentMap.representsLocationId, history]);

  const deleteEdgeById = useCallback((edgeId: string) => {
    const target = doc.edges.find((e) => e.id === edgeId);
    if (target) history.execute(createDeleteEdgeCommand(target));
  }, [doc.edges, history]);

  const handleSave = useCallback(async () => {
    const seq = projectionReqSeqRef.current;
    const savingEdit = editSeq.current;
    setSaving(true);
    setConflictBanner(false);
    try {
      const res = await fetchJson<WorldMapApiSaveResponse>(baseApi, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ map: doc, expectedRevision: revision }),
      });
      setRevision(res.revision ?? null);
      if (res.collab && collabRef.current) {
        collabRef.current = { ...collabRef.current, ...res.collab };
        setCollab(collabRef.current);
      }
      // 请求在途时作者可能继续编辑或已切换视角。确认旧稿落盘不等于覆盖新的本地改动。
      const unchanged = savingEdit === editSeq.current;
      if (unchanged) {
        setDoc(res.map);
        setDirty(false);
      }
      if (seq === projectionReqSeqRef.current) {
        void refreshProjection(asOfChapter);
        showNotice(unchanged ? "世界地图已保存" : "已保存上一版，后续改动仍待保存");
      }
    } catch (error) {
      if (seq !== projectionReqSeqRef.current) return;
      if (error instanceof ApiRequestError && error.status === 409) {
        setConflictBanner(true);
        showNotice(error.message?.trim() || "地图已在其他位置更新（版本冲突 409），请重新加载后再保存。", "error");
      } else {
        showNotice(error instanceof Error ? error.message : "保存地图失败。", "error");
      }
    } finally {
      setSaving(false);
    }
  }, [asOfChapter, baseApi, doc, refreshProjection, revision, showNotice]);

  const executeSyncJingwei = useCallback(async () => {
    setSyncing(true);
    setConfirmSyncDirty(false);
    try {
      const res = await fetchJson<WorldMapApiSyncResponse>(`${baseApi}/sync-jingwei`, { method: "POST" });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      setSyncCandidates({ locations: [], factions: [] });
      history.clear();
      const addedCount = res.addedLocations.length + res.addedFactions.length;
      showNotice(
        addedCount > 0
          ? `已从经纬同步 ${res.addedLocations.length} 个地点（进待放置托盘）、${res.addedFactions.length} 个势力`
          : "经纬设定已是最新",
      );
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "同步经纬失败。", "error");
    } finally {
      setSyncing(false);
    }
  }, [baseApi, history, showNotice]);

  const handleCreateLocalMap = useCallback((input: CreateLocalMapInput) => {
    const baseFrame = createDefaultFrameForKind(input.kind, input.scaleTier);
    const frame = baseFrame.kind === "2d" && input.extentWidthKm && input.extentHeightKm
      ? { ...baseFrame, extentKm: { w: input.extentWidthKm, h: input.extentHeightKm } }
      : baseFrame;
    const newMap: MapNode = {
      id: makeClientId("map"),
      name: input.name,
      parentMapId: input.parentMapId,
      ...(input.representsLocationId ? { representsLocationId: input.representsLocationId } : {}),
      scaleTier: input.scaleTier,
      kind: input.kind,
      ...(input.stack ? { stack: input.stack } : {}),
      frame,
      versions: [],
      provenance: { source: "author", status: "confirmed" },
      createdAt: Date.now(),
    };
    applyDocumentMutation((prev) => {
      const maps = input.mode === "stack"
        ? prev.maps.map((m) =>
            m.id === currentMap.id && !m.stack
              ? { ...m, stack: { order: 0, layerKind: "surface" as const, label: "地表" } }
              : m)
        : prev.maps;
      return { ...prev, maps: [...maps, newMap] };
    });
    navigateToMap(newMap.id, input.mode === "stack" ? "stack" : "drill");
    showNotice(`已创建「${newMap.name}」，请记得保存地图`);
  }, [applyDocumentMutation, currentMap.id, navigateToMap, showNotice]);

  const handleWrapRootAbove = useCallback(async (input: WrapRootSubmitInput) => {
    setWrappingRoot(true);
    setWizardError(null);
    try {
      const res = await fetchJson<WorldMapApiWrapRootResponse>(`${baseApi}/wrap-root`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      setWizardOpen(false);
      navigateToMap(res.newRootMapId, "back");
      showNotice(`已在顶层上方补建「${input.name}」`);
    } catch (error) {
      setWizardError(error instanceof Error ? error.message : "补建上层地图失败。");
    } finally {
      setWrappingRoot(false);
    }
  }, [baseApi, history, navigateToMap, showNotice]);

  const handleRebuildLayer = useCallback(async (input: RebuildLayerSubmitInput) => {
    setRebuildSubmitting(true);
    setRebuildError(null);
    try {
      const res = await fetchJson<WorldMapApiRebuildResponse>(`${baseApi}/rebuild`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      if (res.newMapId) setActiveMapId(res.newMapId);
      setRebuildOpen(false);
      showNotice(`图层已重建：迁移 ${res.migratedPlacements} 个地点，${res.trayPlacements} 个进托盘`);
    } catch (error) {
      setRebuildError(error instanceof Error ? error.message : "重建图层失败。");
    } finally {
      setRebuildSubmitting(false);
    }
  }, [baseApi, history, showNotice]);

  const handleRestoreArchived = useCallback(async (archivedId: string) => {
    setRebuildSubmitting(true);
    setRebuildError(null);
    try {
      const res = await fetchJson<WorldMapApiRestoreArchivedResponse>(`${baseApi}/restore-archived`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archivedId }),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      if (res.map.maps.some((m) => m.id === archivedId)) setActiveMapId(archivedId);
      setRebuildOpen(false);
      showNotice("已从归档回收站恢复旧图");
    } catch (error) {
      setRebuildError(error instanceof Error ? error.message : "撤销归档失败。");
    } finally {
      setRebuildSubmitting(false);
    }
  }, [baseApi, history, showNotice]);

  const handleDeleteCurrentMap = useCallback(async () => {
    setDeletingMap(true);
    try {
      const fallbackMapId = currentMap.parentMapId ?? doc.rootMapId;
      const res = await fetchJson<WorldMapApiDeleteMapResponse>(`${baseApi}/delete-map`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mapId: currentMap.id }),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      setActiveMapId(res.map.maps.some((m) => m.id === fallbackMapId) ? fallbackMapId : res.map.rootMapId);
      showNotice(`已删除「${currentMap.name}」（旧图已进归档回收站，可撤销）`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "删除地图失败。", "error");
    } finally {
      setDeletingMap(false);
    }
  }, [baseApi, currentMap.id, currentMap.name, currentMap.parentMapId, doc.rootMapId, history, showNotice]);

  const handleUploadBasemapFile = useCallback(async (file: File) => {
    setUploadingBasemap(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetchJson<WorldMapApiBasemapUploadResponse>(`${baseApi}/basemap-assets`, {
        method: "POST",
        body: form,
      });
      // 上传的底图落进统一媒体资产库（assetId），在这里写成当前地图的新 MapVersion
      // 并置为激活版本，随文档 PUT 持久化——刷新/换机后底图不再丢失，
      // 也不再依赖此前仅存活于内存的 uploadedBasemapByMapId。
      const baseName = file.name.replace(/\.[a-zA-Z0-9]{2,5}$/u, "").trim() || "自定义底图";
      const newVersion: MapVersion = {
        versionId: makeClientId("ver"),
        assetId: res.assetId,
        label: `上传底图「${baseName}」`,
        includeLocationIds: [],
        recognitions: [],
        createdAt: Date.now(),
        createdBy: "author",
      };
      applyDocumentMutation((prev) => ({
        ...prev,
        maps: prev.maps.map((m) => {
          if (m.id !== currentMap.id) return m;
          const nextFrame = res.asset.width && res.asset.height && m.frame.kind === "2d"
            ? { ...m.frame, aspect: Math.max(0.4, Math.min(4, res.asset.width / res.asset.height)) }
            : m.frame;
          return {
            ...m,
            frame: nextFrame,
            activeVersionId: newVersion.versionId,
            versions: [newVersion, ...m.versions].slice(0, 60),
          };
        }),
      }));
      showNotice(`底图「${baseName}」已上传并设为当前版本，请记得保存地图`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "上传底图失败。", "error");
    } finally {
      setUploadingBasemap(false);
    }
  }, [applyDocumentMutation, baseApi, currentMap.id, showNotice]);

  const runRouteQuery = useCallback(async (fromId: string, toId: string, measuring = false) => {
    const seq = ++routeReqSeqRef.current;
    setRouteQueryResult(null);
    if (!measuring) setMeasureState(null);
    setRouteQueryLoading(true);
    try {
      if (asOfChapter === undefined || (perspectiveMode !== "author" && !projection)) {
        throw new Error("请先选择截止章，并等当前视角加载完成再测算。");
      }
      const res = await fetchJson<WorldMapApiRouteQueryResponse>(`${baseApi}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "route",
          fromLocationId: fromId,
          toLocationId: toId,
          ...(asOfChapter !== null ? { asOfChapter } : {}),
          ...(perspectiveMode === "reader" ? { observer: "reader" } : {}),
          ...(perspectiveMode === "pov" ? { pov: povCharacter.trim() } : {}),
        }),
      });
      if (seq !== routeReqSeqRef.current) return;
      setRouteQueryResult(res.result);
      if (measuring) setMeasureState((prev) => (prev ? { ...prev, loading: false, routeResult: res.result } : prev));
    } catch (error) {
      if (seq !== routeReqSeqRef.current) return;
      const message = error instanceof Error ? error.message : "路线测算失败。";
      if (measuring) setMeasureState((prev) => (prev ? { ...prev, loading: false, error: message } : prev));
      else showNotice(message, "error");
    } finally {
      if (seq === routeReqSeqRef.current) setRouteQueryLoading(false);
    }
  }, [asOfChapter, baseApi, perspectiveMode, povCharacter, projection, showNotice]);

  const handleMeasureBetweenLocations = useCallback((fromId: string, toId: string) =>
    runRouteQuery(fromId, toId, true), [runRouteQuery]);

  const runContinuityCheck = useCallback(async () => {
    if (perspectiveMode !== "author" || asOfChapter === undefined) return showNotice("请先在作者视角选择章节或全书规划。", "error");
    const seq = projectionReqSeqRef.current;
    setContinuityLoading(true);
    try {
      const res = await fetchJson<WorldMapApiContinuityQueryResponse>(`${baseApi}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "continuity", ...(asOfChapter !== null ? { asOfChapter } : {}) }),
      });
      if (seq === projectionReqSeqRef.current) setContinuityReport(res.result);
    } catch (error) {
      if (seq === projectionReqSeqRef.current) showNotice(error instanceof Error ? error.message : "空间体检失败。", "error");
    } finally {
      if (seq === projectionReqSeqRef.current) setContinuityLoading(false);
    }
  }, [asOfChapter, baseApi, perspectiveMode, showNotice]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await fetchJson<WorldMapApiHistoryResponse>(`${baseApi}/history`);
      setHistoryEntries(res.history ?? []);
    } catch {
      // 忽略偶发读取失败
    } finally {
      setHistoryLoading(false);
    }
  }, [baseApi]);

  const restoreHistory = useCallback(async (historyId: string) => {
    const seq = projectionReqSeqRef.current;
    try {
      const res = await fetchJson<WorldMapApiSaveResponse>(`${baseApi}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ historyId, expectedRevision: revision }),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      if (!res.map.maps.some((m) => m.id === activeMapId)) setActiveMapId(res.map.rootMapId);
      if (seq === projectionReqSeqRef.current) void refreshProjection(asOfChapter);
      showNotice("已恢复至选定历史快照");
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) {
        setConflictBanner(true);
        showNotice("地图已有新版本，本次未还原。请刷新并核对后再操作。", "error");
        return;
      }
      showNotice(error instanceof Error ? error.message : "恢复历史快照失败。", "error");
    }
  }, [activeMapId, asOfChapter, baseApi, history, refreshProjection, revision, showNotice]);

  // 版本抽屉变更回调
  const handleActivateVersion = useCallback((_scopeKey: string, version: MapVersion) => {
    applyDocumentMutation((prev) => ({
      ...prev,
      maps: prev.maps.map((m) => (m.id === currentMap.id ? { ...m, activeVersionId: version.versionId } : m)),
    }));
    showNotice(`已换用底图「${version.label}」，点位保持不变。`);
  }, [applyDocumentMutation, currentMap.id, showNotice]);

  const handleUpdateRecognition = useCallback((_scopeKey: string, versionId: string, locationId: string, status: MapRecognitionStatus) => {
    applyDocumentMutation((prev) => ({
      ...prev,
      maps: prev.maps.map((m) => {
        if (m.id !== currentMap.id) return m;
        return {
          ...m,
          versions: m.versions.map((ver) =>
            ver.versionId !== versionId
              ? ver
              : {
                  ...ver,
                  recognitions: ver.recognitions.map((rec) =>
                    rec.locationId === locationId
                      ? { ...rec, status, verifiedAt: status === "verified" ? Date.now() : rec.verifiedAt }
                      : rec),
                }),
        };
      }),
    }));
  }, [applyDocumentMutation, currentMap.id]);

  const handleAddGeneratedVersion = useCallback((_scopeKey: string, nextVersion: MapVersion) => {
    applyDocumentMutation((prev) => ({
      ...prev,
      maps: prev.maps.map((m) =>
        m.id === currentMap.id
          ? { ...m, activeVersionId: nextVersion.versionId, versions: [nextVersion, ...m.versions] }
          : m),
    }));
    showNotice(`已添加新底图版本：${nextVersion.label}`);
  }, [applyDocumentMutation, currentMap.id, showNotice]);

  // 全局键盘快捷键与导航
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inSeparator = event.target instanceof HTMLElement && Boolean(event.target.closest('[role="separator"]'));
      if (wizardOpen || rebuildOpen || versionsOpen || inSeparator || isEditableEventTarget(event.target)) return;
      if (perspectiveMode !== "author" && (event.ctrlKey || event.metaKey || resolveToolByShortcutKey(event.key))) return;

      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === "z" && !event.shiftKey) {
          event.preventDefault();
          const cmd = history.undo();
          if (cmd) showNotice(`已撤销：${cmd.label}`);
          return;
        }
        if ((lower === "z" && event.shiftKey) || lower === "y") {
          event.preventDefault();
          const cmd = history.redo();
          if (cmd) showNotice(`已重做：${cmd.label}`);
          return;
        }
        return;
      }

      if (!event.altKey && !event.metaKey && !event.ctrlKey && event.key.length === 1) {
        const mapped = resolveToolByShortcutKey(event.key);
        if (mapped) {
          event.preventDefault();
          setActiveTool(mapped);
          return;
        }
      }

      if (event.key === "Enter" && selection?.kind === "location") {
        const child = viewDoc.maps.find((m) => m.parentMapId === currentMap.id && m.representsLocationId === selection.id);
        if (child) {
          event.preventDefault();
          navigateToMap(child.id, "drill");
        }
        return;
      }

      if (event.key === "Backspace" || event.key === "Escape") {
        if (activeTool !== "select") {
          setActiveTool("select");
          return;
        }
        if (currentMap.parentMapId) {
          event.preventDefault();
          navigateToMap(currentMap.parentMapId, "back");
        }
        return;
      }

      const inTree = event.target instanceof HTMLElement && Boolean(event.target.closest('[data-testid="world-map-tree"]'));
      if (inTree || !isPlane2D) return;

      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        if (typeof reactFlow.zoomIn === "function") void reactFlow.zoomIn(buildViewportTransitionOptions(motion, "fit"));
      } else if (event.key === "-") {
        event.preventDefault();
        if (typeof reactFlow.zoomOut === "function") void reactFlow.zoomOut(buildViewportTransitionOptions(motion, "fit"));
      } else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        if (typeof reactFlow.getViewport === "function" && typeof reactFlow.setViewport === "function") {
          event.preventDefault();
          const vp = reactFlow.getViewport();
          const step = 64;
          const dx = event.key === "ArrowLeft" ? step : event.key === "ArrowRight" ? -step : 0;
          const dy = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
          void reactFlow.setViewport({ x: vp.x + dx, y: vp.y + dy, zoom: vp.zoom }, { duration: motion.reduced ? 0 : 140 });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTool,
    currentMap.id,
    currentMap.parentMapId,
    viewDoc.maps,
    perspectiveMode,
    history,
    isPlane2D,
    motion,
    navigateToMap,
    reactFlow,
    rebuildOpen,
    selection,
    showNotice,
    versionsOpen,
    wizardOpen,
  ]);

  return {
    motion,
    doc,
    viewDoc,
    collab,
    agentChange,
    undoingAgentChange,
    undoAgentChange,
    dismissAgentChange,
    changeHighlights: changeHighlight.highlights,
    togglePinned,
    loading,
    loadError,
    dirty,
    saving,
    conflictBanner,
    notice,
    showNotice,
    currentMap,
    breadcrumbs,
    stackTabs,
    trayLocations,
    isPlane2D,
    transitionMode,
    sidebarPrefs,
    treeOpen,
    setTreeOpen,
    inspectorOpen,
    setInspectorOpen,
    commitTreeWidth,
    commitInspectorWidth,
    inspectorTab,
    setInspectorTab,
    activeTool,
    setActiveTool,
    selection,
    setSelection,
    justPlacedLocationId,
    syncCandidates,
    syncing,
    confirmSyncDirty,
    setConfirmSyncDirty,
    projection,
    projectionStatus,
    chapterLimit,
    latestWrittenChapter,
    perspectiveMode,
    povCharacter,
    changePovCharacter,
    changePerspectiveMode,
    asOfChapter,
    setAsOfChapter,
    measureState,
    setMeasureState,
    routeQueryResult,
    routeQueryLoading,
    continuityReport,
    continuityLoading,
    historyEntries,
    historyLoading,
    wizardOpen,
    setWizardOpen,
    wizardPreset,
    setWizardPreset,
    wizardError,
    setWizardError,
    wrappingRoot,
    rebuildOpen,
    setRebuildOpen,
    rebuildSubmitting,
    rebuildError,
    setRebuildError,
    deletingMap,
    versionsOpen,
    setVersionsOpen,
    uploadingBasemap,
    history,
    applyDocumentMutation,
    loadAtlas,
    navigateToMap,
    refreshProjection,
    placeLocationOnCurrentMap,
    placeLocationFromSpace,
    saveTerrainParams,
    moveLocationToTray,
    addLocationAtCenter,
    deleteEdgeById,
    handleSave,
    executeSyncJingwei,
    handleCreateLocalMap,
    handleWrapRootAbove,
    handleRebuildLayer,
    handleRestoreArchived,
    handleDeleteCurrentMap,
    handleUploadBasemapFile,
    runRouteQuery,
    handleMeasureBetweenLocations,
    runContinuityCheck,
    loadHistory,
    restoreHistory,
    handleActivateVersion,
    handleUpdateRecognition,
    handleAddGeneratedVersion,
  };
}
