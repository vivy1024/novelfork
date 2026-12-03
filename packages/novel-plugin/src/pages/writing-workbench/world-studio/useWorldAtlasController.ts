/**
 * 分层世界地图控制器 Hook：集中承载数据读写、树结构变更 API、命令栈、投影与键盘快捷键。
 *
 * 将状态与网络副作用从 `WorldAtlasShell.tsx` 拆离，确保外壳视图与控制器都简洁易维护（各自 < 600 行）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useReactFlow } from "@xyflow/react";

import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import type { CreateLocalMapInput, MapCreateWizardPreset, WrapRootSubmitInput } from "./MapCreateWizard";
import { resolveToolByShortcutKey, type MapCanvasTool } from "./MapDrawingToolbar";
import { buildViewportTransitionOptions, useMapMotion } from "./map-motion";
import type { RebuildLayerSubmitInput } from "./RebuildLayerDrawer";
import {
  createAddLocationCommand,
  createDeleteEdgeCommand,
  createPlaceLocationCommand,
  useMapCommandHistory,
} from "./useMapCommandHistory";
import type { TerrainGenerationParams } from "../../../engine/world-map/terrain";
import type { SpacePlacementPayload } from "./space/FallbackSpaceView";
import type { AtlasSelection } from "./views/Plane2DView";
import type { MeasureOverlayState } from "./views/Plane2DOverlays";
import type { InspectorTabKey } from "./WorldAtlasInspector";
import {
  buildMapBreadcrumbPath,
  createClientEmptyWorldMap,
  createDefaultFrameForKind,
  getMapStackTabs,
  type JingweiSyncCandidate,
  type MapNode,
  type MapRecognitionStatus,
  type MapVersion,
  type Pos,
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
  type WorldMapApiWrapRootResponse,
  type WorldMapHistoryEntry,
  type WorldProjectionResult,
} from "./world-map-client-types";

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function makeClientId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
}

export function useWorldAtlasController(bookId: string, focusEntryId?: string | null) {
  const reactFlow = useReactFlow();
  const motion = useMapMotion();

  const [doc, setDoc] = useState<WorldAtlasDocument>(createClientEmptyWorldMap);
  const [revision, setRevision] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflictBanner, setConflictBanner] = useState(false);
  const [notice, setNotice] = useState<{ readonly tone: "info" | "error"; readonly text: string } | null>(null);

  const [activeMapId, setActiveMapId] = useState<string>("map-root");
  const [transitionMode, setTransitionMode] = useState<"none" | "drill" | "back" | "stack">("none");
  const [treeOpen, setTreeOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTabKey>("location");
  const [activeTool, setActiveTool] = useState<MapCanvasTool>("select");
  const [selection, setSelection] = useState<AtlasSelection>(null);
  const [justPlacedLocationId, setJustPlacedLocationId] = useState<string | null>(null);

  const [syncCandidates, setSyncCandidates] = useState<{
    readonly locations: readonly JingweiSyncCandidate[];
    readonly factions: readonly JingweiSyncCandidate[];
  }>({ locations: [], factions: [] });
  const [syncing, setSyncing] = useState(false);
  const [confirmSyncDirty, setConfirmSyncDirty] = useState(false);

  const [projection, setProjection] = useState<WorldProjectionResult | null>(null);
  const [perspectiveMode, setPerspectiveMode] = useState<"author" | "pov">("author");
  const [asOfChapter, setAsOfChapter] = useState<number | null>(null);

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
  const [uploadedBasemapByMapId, setUploadedBasemapByMapId] = useState<Readonly<Record<string, string>>>({});

  const baseApi = `/api/books/${encodeURIComponent(bookId)}/world-map`;
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectionReqSeqRef = useRef(0);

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

  const applyDocumentMutation = useCallback((updater: (prev: WorldAtlasDocument) => WorldAtlasDocument) => {
    setDoc((prev) => updater(prev));
    setDirty(true);
    setConflictBanner(false);
  }, []);

  const history = useMapCommandHistory({ onApplyDocument: applyDocumentMutation });

  const loadAtlas = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setConflictBanner(false);
    try {
      const data = await fetchJson<WorldMapApiGetResponse>(`${baseApi}?syncJingwei=1&project=1`);
      const nextDoc = data.map?.schemaVersion === 2 && Array.isArray(data.map.maps) && data.map.maps.length > 0
        ? data.map
        : createClientEmptyWorldMap();
      setDoc(nextDoc);
      setRevision(data.revision ?? null);
      setProjection(data.projection ?? null);
      setSyncCandidates(data.syncCandidates ?? { locations: [], factions: [] });
      setActiveMapId((prev) => (nextDoc.maps.some((m) => m.id === prev) ? prev : nextDoc.rootMapId));
      setDirty(false);
      history.clear();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "加载世界地图失败。");
    } finally {
      setLoading(false);
    }
  }, [baseApi, history]);

  useEffect(() => {
    void loadAtlas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  useEffect(() => {
    if (!focusEntryId) return;
    const matched = doc.locations.find((loc) => loc.jingweiEntryId === focusEntryId);
    if (!matched) return;
    if (matched.placement?.mapId && doc.maps.some((m) => m.id === matched.placement!.mapId)) {
      setActiveMapId(matched.placement.mapId);
    }
    setSelection({ kind: "location", id: matched.id });
    setInspectorTab("location");
    setInspectorOpen(true);
  }, [doc.locations, doc.maps, focusEntryId]);

  const currentMap: MapNode = useMemo(
    () => doc.maps.find((m) => m.id === activeMapId) ?? doc.maps.find((m) => m.id === doc.rootMapId) ?? doc.maps[0]!,
    [activeMapId, doc.maps, doc.rootMapId],
  );
  const breadcrumbs = useMemo(() => buildMapBreadcrumbPath(doc, currentMap.id), [currentMap.id, doc]);
  const stackTabs = useMemo(() => getMapStackTabs(doc, currentMap.id), [currentMap.id, doc]);
  const trayLocations = useMemo(() => doc.locations.filter((loc) => !loc.placement), [doc.locations]);
  const isPlane2D = currentMap.kind === "picture-2d" || currentMap.kind === "sketch-2d";

  const navigateToMap = useCallback((targetMapId: string, mode: "none" | "drill" | "back" | "stack" = "none") => {
    if (targetMapId === currentMap.id) return;
    setTransitionMode(mode);
    setActiveMapId(targetMapId);
    setSelection(null);
    setMeasureState(null);
  }, [currentMap.id]);

  const refreshProjection = useCallback(async (chapter: number | null) => {
    const seq = ++projectionReqSeqRef.current;
    try {
      const qs = chapter !== null ? `?asOfChapter=${chapter}` : "";
      const res = await fetchJson<WorldMapApiProjectionResponse>(`${baseApi}/projection${qs}`);
      if (seq !== projectionReqSeqRef.current) return;
      setProjection(res.projection ?? null);
    } catch {
      // 投影失败不阻断画布编辑
    }
  }, [baseApi]);

  const placeLocationOnCurrentMap = useCallback((locationId: string, pos: Pos) => {
    const loc = doc.locations.find((item) => item.id === locationId);
    if (!loc) return;
    history.execute(createPlaceLocationCommand({
      locationId: loc.id,
      locationName: loc.name,
      prevPlacement: loc.placement,
      prevParentLocationId: loc.parentLocationId,
      nextPlacement: { mapId: currentMap.id, pos },
      nextParentLocationId: currentMap.representsLocationId,
    }));
    setSelection({ kind: "location", id: loc.id });
    setJustPlacedLocationId(loc.id);
    setTimeout(() => setJustPlacedLocationId((cur) => (cur === loc.id ? null : cur)), 320);
  }, [currentMap.id, currentMap.representsLocationId, doc.locations, history]);

  const placeLocationFromSpace = useCallback((locationId: string, payload: SpacePlacementPayload) => {
    placeLocationOnCurrentMap(locationId, payload.pos);
  }, [placeLocationOnCurrentMap]);

  const saveTerrainParams = useCallback((params: TerrainGenerationParams) => {
    const serialized: Record<string, unknown> = {
      seed: params.seed,
      template: params.template,
      seaLevel: params.seaLevel,
      cellCount: params.cellCount,
      width: params.width,
      height: params.height,
      patches: params.patches.map((p) => ({ u: p.u, v: p.v, radius: p.radius, delta: p.delta })),
    };
    applyDocumentMutation((prev) => ({
      ...prev,
      maps: prev.maps.map((m) => {
        if (m.id !== currentMap.id) return m;
        const active = (m.activeVersionId ? m.versions.find((v) => v.versionId === m.activeVersionId) : undefined) ?? m.versions[0];
        if (active) {
          return {
            ...m,
            activeVersionId: active.versionId,
            versions: m.versions.map((v) =>
              v.versionId === active.versionId ? { ...v, generationParams: serialized } : v),
          };
        }
        const seedHex = (Math.abs(Math.floor(params.seed)) >>> 0).toString(16).padStart(8, "0").slice(-8);
        const newVersion: MapVersion = {
          versionId: makeClientId("ver"),
          assetId: `ma_terrain_${seedHex}`,
          label: `地形种子 #${params.seed}`,
          includeLocationIds: [],
          recognitions: [],
          generationParams: serialized,
          createdAt: Date.now(),
          createdBy: "author",
        };
        return {
          ...m,
          activeVersionId: newVersion.versionId,
          versions: [newVersion],
        };
      }),
    }));
    showNotice("已更新地形生成参数，请记得保存地图");
  }, [applyDocumentMutation, currentMap.id, showNotice]);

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
    setSaving(true);
    setConflictBanner(false);
    try {
      const res = await fetchJson<WorldMapApiSaveResponse>(baseApi, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ map: doc, expectedRevision: revision }),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      showNotice("世界地图已保存");
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) {
        setConflictBanner(true);
        showNotice("地图已在其他位置更新（版本冲突 409），请重新加载后再保存。", "error");
      } else {
        showNotice(error instanceof Error ? error.message : "保存地图失败。", "error");
      }
    } finally {
      setSaving(false);
    }
  }, [baseApi, doc, revision, showNotice]);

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
      setUploadedBasemapByMapId((prev) => ({ ...prev, [currentMap.id]: res.url }));
      if (res.asset.width && res.asset.height) {
        const aspect = Math.max(0.4, Math.min(4, res.asset.width / res.asset.height));
        applyDocumentMutation((prev) => ({
          ...prev,
          maps: prev.maps.map((m) =>
            m.id === currentMap.id && m.frame.kind === "2d" ? { ...m, frame: { ...m.frame, aspect } } : m),
        }));
      }
      showNotice("底图图片已上传");
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "上传底图失败。", "error");
    } finally {
      setUploadingBasemap(false);
    }
  }, [applyDocumentMutation, baseApi, currentMap.id, showNotice]);

  const runRouteQuery = useCallback(async (fromId: string, toId: string) => {
    setRouteQueryLoading(true);
    try {
      const res = await fetchJson<WorldMapApiRouteQueryResponse>(`${baseApi}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "route",
          fromLocationId: fromId,
          toLocationId: toId,
          ...(asOfChapter !== null ? { asOfChapter } : {}),
        }),
      });
      setRouteQueryResult(res.result);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "路线测算失败。", "error");
    } finally {
      setRouteQueryLoading(false);
    }
  }, [asOfChapter, baseApi, showNotice]);

  const handleMeasureBetweenLocations = useCallback(async (fromId: string, toId: string) => {
    try {
      const res = await fetchJson<WorldMapApiRouteQueryResponse>(`${baseApi}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "route",
          fromLocationId: fromId,
          toLocationId: toId,
          ...(asOfChapter !== null ? { asOfChapter } : {}),
        }),
      });
      setRouteQueryResult(res.result);
      setMeasureState((prev) => (prev ? { ...prev, loading: false, routeResult: res.result } : prev));
    } catch (error) {
      setMeasureState((prev) => (prev ? { ...prev, loading: false, error: error instanceof Error ? error.message : "测距失败" } : prev));
    }
  }, [asOfChapter, baseApi]);

  const runContinuityCheck = useCallback(async () => {
    setContinuityLoading(true);
    try {
      const res = await fetchJson<WorldMapApiContinuityQueryResponse>(`${baseApi}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "continuity" }),
      });
      setContinuityReport(res.result);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "空间体检失败。", "error");
    } finally {
      setContinuityLoading(false);
    }
  }, [baseApi, showNotice]);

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
    try {
      const res = await fetchJson<WorldMapApiSaveResponse>(`${baseApi}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ historyId }),
      });
      setDoc(res.map);
      setRevision(res.revision ?? null);
      setDirty(false);
      history.clear();
      if (!res.map.maps.some((m) => m.id === activeMapId)) setActiveMapId(res.map.rootMapId);
      showNotice("已恢复至选定历史快照");
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "恢复历史快照失败。", "error");
    }
  }, [activeMapId, baseApi, history, showNotice]);

  // 版本抽屉变更回调
  const handleActivateVersion = useCallback((_scopeKey: string, version: MapVersion) => {
    applyDocumentMutation((prev) => ({
      ...prev,
      maps: prev.maps.map((m) => (m.id === currentMap.id ? { ...m, activeVersionId: version.versionId } : m)),
    }));
    showNotice(`已切换底图版本：${version.label}`);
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
      if (wizardOpen || rebuildOpen || versionsOpen || isEditableEventTarget(event.target)) return;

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
        const child = doc.maps.find((m) => m.parentMapId === currentMap.id && m.representsLocationId === selection.id);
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
    doc.maps,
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
    treeOpen,
    setTreeOpen,
    inspectorOpen,
    setInspectorOpen,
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
    perspectiveMode,
    setPerspectiveMode,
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
    uploadedBasemapByMapId,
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
