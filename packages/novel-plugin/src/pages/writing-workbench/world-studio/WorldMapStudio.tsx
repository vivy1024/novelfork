/**
 * 世界地图与阵营星云交互画布 — WorldMapStudio
 *
 * 与后端 `/api/books/:bookId/world-map` 系列接口 100% 对齐：
 * - GET  /api/books/:bookId/world-map?syncJingwei=1
 * - PUT  /api/books/:bookId/world-map { map, expectedRevision }
 * - POST /api/books/:bookId/world-map/sync-jingwei
 * - GET  /api/books/:bookId/world-map/history
 * - POST /api/books/:bookId/world-map/restore { historyId }
 * - POST /api/books/:bookId/world-map/query { kind: "route" | "continuity", ... }
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  ViewportPortal,
  type Connection,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  Compass,
  Dice5,
  Download,
  ExternalLink,
  Globe2,
  History,
  ImagePlus,
  Layers,
  Loader2,
  Map as MapIcon,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  Ruler,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";

import {
  canvasToGeo,
  geoToCanvas,
  haversineKm,
  searchEarthCities,
  type EarthPresetCity,
} from "../../../engine/world-map/earth-data";
import {
  generateFantasyField,
  inferEdgeTerrainOnFantasy,
} from "../../../engine/world-map/fantasy-terrain";
import {
  BASEMAP_MODE_META,
  createClientDefaultBasemap,
  createClientEmptyWorldMap,
  FACTION_STANCE_META,
  FANTASY_PRESET_META,
  formatDistanceValue,
  formatDurationHours,
  formatHistoryStamp,
  LOCATION_KIND_META,
  resolveFactionColor,
  TERRAIN_META,
  TRAVEL_MODE_META,
  VISUAL_STYLE_META,
  type FantasyLandformPreset,
  type JingweiSyncCandidate,
  type MapShapeType,
  type MapStampKind,
  type ShortestPathResult,
  type SpatialContinuityReport,
  type TravelMode,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapAnnotation,
  type WorldMapApiBasemapUploadResponse,
  type WorldMapApiContinuityQueryResponse,
  type WorldMapApiGetResponse,
  type WorldMapApiHistoryResponse,
  type WorldMapApiProjectionResponse,
  type WorldMapApiRouteQueryResponse,
  type WorldMapApiSaveResponse,
  type WorldMapApiSmartLayoutResponse,
  type WorldMapApiSyncResponse,
  type WorldMapBasemap,
  type WorldMapBasemapMode,
  type WorldMapDocument,
  type WorldMapHistoryEntry,
  type WorldMapShapeAnnotation,
  type WorldMapStrokeAnnotation,
  type WorldMapVisualStyle,
  type WorldProjectionResult,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "./world-map-client-types";
import {
  WorldMapBasemapLayer,
  type ScaleCalibrationPoint,
} from "./WorldMapBasemapLayer";
import { WorldMapVersionsDrawer } from "./WorldMapVersionsDrawer";
import { WorldMapFogLayer } from "./WorldMapFogLayer";
import {
  MapDrawingToolbar,
  type MapCanvasTool,
} from "./MapDrawingToolbar";
import {
  drawAnnotationsToCanvas,
  hitTestAnnotation,
  MAP_STAMP_BY_KIND,
} from "./map-drawing-kit";
import {
  worldMapEdgeTypes,
  worldMapNodeTypes,
  type LocationNodeData,
  type WorldDiplomacyFlowEdge,
  type WorldFactionFlowNode,
  type WorldLocationFlowNode,
  type WorldRouteFlowEdge,
} from "./WorldMapNodes";

export interface WorldMapStudioProps {
  readonly bookId: string;
  /** 点击定位/查看设定条目时回调，避免强迫离开当前上下文。 */
  readonly onOpenEntry?: (entryId: string, title: string) => void;
  /** 外部定位到某个经纬条目对应的地图地点。 */
  readonly focusEntryId?: string | null;
  readonly className?: string;
}

type MapView = "geography" | "factions";

type Selection =
  | { readonly kind: "location"; readonly id: string }
  | { readonly kind: "edge"; readonly id: string }
  | { readonly kind: "faction"; readonly id: string }
  | null;

const ISSUE_KIND_LABEL: Record<string, string> = {
  "unreachable-travel": "路径不可达",
  "impossible-travel-speed": "瞬移时间矛盾",
  "hostile-territory-entry": "进入敌对控制区",
};

export function WorldMapStudio(props: WorldMapStudioProps) {
  return (
    <ReactFlowProvider key={props.bookId}>
      <WorldMapStudioInner {...props} />
    </ReactFlowProvider>
  );
}

function WorldMapStudioInner({ bookId, onOpenEntry, focusEntryId, className }: WorldMapStudioProps) {
  const colorMode = useColorScheme();
  const reactFlow = useReactFlow();
  const [map, setMap] = useState<WorldMapDocument>(createClientEmptyWorldMap);
  const [revision, setRevision] = useState<string | null>(null);
  const [projection, setProjection] = useState<WorldProjectionResult | null>(null);
  const [asOfChapter, setAsOfChapter] = useState<number | null>(null);
  const [trackedCharacter, setTrackedCharacter] = useState<string>("");
  /** 战争迷雾视角（Slice 1C）：author 上帝视角（全显+徽标）| pov 主角开荒视角（隐藏未探索节点+迷雾遮罩）。 */
  const [perspectiveMode, setPerspectiveMode] = useState<"author" | "pov">("author");
  const [viewportZoom, setViewportZoom] = useState(1);
  const [syncCandidates, setSyncCandidates] = useState<{
    locations: readonly JingweiSyncCandidate[];
    factions: readonly JingweiSyncCandidate[];
  }>({ locations: [], factions: [] });
  const [dirty, setDirty] = useState(false);

  // 子图钻取（null 表示顶层世界地图）
  const [drillParentId, setDrillParentId] = useState<string | null>(null);
  // AI 底图多版本与地名核验抽屉（Slice 2C）
  const [versionsDrawerOpen, setVersionsDrawerOpen] = useState(false);

  // 底图工坊、城市快搜与两点定标尺
  const [cityQuery, setCityQuery] = useState("");
  const [calibrating, setCalibrating] = useState(false);
  const [calibrationPoints, setCalibrationPoints] = useState<readonly ScaleCalibrationPoint[]>([]);
  const [calibrationDistanceInput, setCalibrationDistanceInput] = useState("500");
  const basemapUploadInputRef = useRef<HTMLInputElement | null>(null);
  const projectionSeqRef = useRef(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmSyncOverwrite, setConfirmSyncOverwrite] = useState(false);

  const loadSeqRef = useRef(0);
  const noticeTimerRef = useRef<number | null>(null);

  const [view, setView] = useState<MapView>("geography");
  const [selection, setSelection] = useState<Selection>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  // 新增地点
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<WorldLocationKind>("city");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // 两地寻路测距
  const [routeFrom, setRouteFrom] = useState("");
  const [routeTo, setRouteTo] = useState("");
  const [routeMode, setRouteMode] = useState<TravelMode>("walk");
  const [routeResult, setRouteResult] = useState<ShortestPathResult | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [routeBusy, setRouteBusy] = useState(false);
  const [highlightEdgeIds, setHighlightEdgeIds] = useState<Set<string>>(new Set());

  // 空间一致性体检
  const [continuity, setContinuity] = useState<SpatialContinuityReport | null>(null);
  const [continuityBusy, setContinuityBusy] = useState(false);

  // 51mazi 风格自由绘图 / 矢量图章 / 舆图文字工具状态 + 撤销/重做栈
  const [activeTool, setActiveTool] = useState<MapCanvasTool>("select");
  const [drawColor, setDrawColor] = useState("#8b3a2b");
  const [strokeSize, setStrokeSize] = useState(6);
  const [shapeType, setShapeType] = useState<MapShapeType>("arrow");
  const [stampKind, setStampKind] = useState<MapStampKind>("mountain");
  const [stampScale, setStampScale] = useState(1.1);
  const [textStyle, setTextStyle] = useState<"serif" | "sans" | "banner">("serif");
  const [draftAnnotation, setDraftAnnotation] = useState<WorldMapAnnotation | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [pendingTextAnchor, setPendingTextAnchor] = useState<{
    readonly worldX: number;
    readonly worldY: number;
    readonly clientX: number;
    readonly clientY: number;
  } | null>(null);
  const [pendingTextValue, setPendingTextValue] = useState("");
  const drawingPointerRef = useRef<{
    readonly mode: "stroke" | "shape" | "eraser";
    readonly startX: number;
    readonly startY: number;
    readonly draft: WorldMapStrokeAnnotation | WorldMapShapeAnnotation | null;
    readonly erasedAny: boolean;
  } | null>(null);
  const [undoStack, setUndoStack] = useState<readonly (readonly WorldMapAnnotation[])[]>([]);
  const [redoStack, setRedoStack] = useState<readonly (readonly WorldMapAnnotation[])[]>([]);

  // 历史快照抽屉
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<readonly WorldMapHistoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);

  // 右键快速绑实体上下文菜单（借鉴文以载道 MapView 右键关联设定实体）
  const [nodeContextMenu, setNodeContextMenu] = useState<{
    readonly nodeId: string;
    readonly kind: "location" | "faction";
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [bindableEntries, setBindableEntries] = useState<
    readonly { readonly id: string; readonly title: string; readonly category: string }[]
  >([]);
  const [bindQuery, setBindQuery] = useState("");
  const bindEntriesLoadedRef = useRef(false);

  const loadBindableEntries = useCallback(async () => {
    if (bindEntriesLoadedRef.current) return;
    bindEntriesLoadedRef.current = true;
    try {
      const res = await fetchJson<{ entities?: ReadonlyArray<{ entryId?: string; name?: string; category?: string }> }>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-structure`,
      );
      const list = (res.entities ?? [])
        .filter((e) => e && typeof e.entryId === "string" && e.name)
        .map((e) => ({ id: e.entryId!, title: String(e.name), category: String(e.category ?? "") }));
      setBindableEntries(list);
    } catch {
      bindEntriesLoadedRef.current = false;
    }
  }, [bookId]);

  const base = `/api/books/${encodeURIComponent(bookId)}/world-map`;
  const basemap: WorldMapBasemap = useMemo(
    () => map.basemap ?? createClientDefaultBasemap(),
    [map.basemap],
  );

  const flashNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice((current) => (current === message ? null : current));
    }, 2500);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setConflictError(false);
    setConfirmSyncOverwrite(false);
    try {
      const payload = await fetchJson<WorldMapApiGetResponse>(`${base}?syncJingwei=1&project=1`);
      if (seq !== loadSeqRef.current) return;
      setMap(payload.map ?? createClientEmptyWorldMap());
      setRevision(payload.revision ?? null);
      setProjection(payload.projection ?? null);
      setAsOfChapter(null);
      setSyncCandidates({
        locations: payload.syncCandidates?.locations ?? [],
        factions: payload.syncCandidates?.factions ?? [],
      });
      setDirty(false);
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : "世界地图加载失败");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadProjectionAtChapter = useCallback(async (chapter: number | null, pov?: string) => {
    const seq = ++projectionSeqRef.current;
    try {
      const params = new URLSearchParams();
      if (chapter !== null) params.set("asOfChapter", String(chapter));
      const povTrimmed = (pov ?? (perspectiveMode === "pov" ? trackedCharacter : "")).trim();
      if (povTrimmed) params.set("pov", povTrimmed);
      const qs = params.toString();
      const query = qs ? `?${qs}` : "";
      const response = await fetchJson<WorldMapApiProjectionResponse>(`${base}/projection${query}`);
      if (seq !== projectionSeqRef.current) return;
      if (response?.projection) {
        setProjection(response.projection);
      }
    } catch {
      // 投影时间切片失败时保留当前视图，不干扰编辑
    }
  }, [base, perspectiveMode, trackedCharacter]);

  // 外部从统一设定详情页点「在世界地图定位」时自动聚焦节点
  useEffect(() => {
    if (!focusEntryId) return;
    const loc = map.locations.find((item) => item.jingweiEntryId === focusEntryId || item.id === focusEntryId);
    if (loc) {
      setView("geography");
      setDrillParentId(loc.parentLocationId ?? null);
      setSelection({ kind: "location", id: loc.id });
      setInspectorOpen(true);
      return;
    }
    const fac = map.factions.find((item) => item.jingweiEntryId === focusEntryId || item.id === focusEntryId);
    if (fac) {
      setView("factions");
      setSelection({ kind: "faction", id: fac.id });
      setInspectorOpen(true);
    }
  }, [focusEntryId, map.locations, map.factions]);

  const mutateMap = useCallback((updater: (current: WorldMapDocument) => WorldMapDocument) => {
    setMap((current) => updater(current));
    setDirty(true);
  }, []);

  const handleBindNodeToEntry = useCallback(
    (nodeId: string, kind: "location" | "faction", entryId: string | undefined, entryTitle?: string) => {
      mutateMap((current) => {
        if (kind === "location") {
          return {
            ...current,
            locations: current.locations.map((loc) =>
              loc.id === nodeId
                ? { ...loc, ...(entryId ? { jingweiEntryId: entryId } : { jingweiEntryId: undefined }) }
                : loc,
            ),
          };
        }
        return {
          ...current,
          factions: current.factions.map((fac) =>
            fac.id === nodeId
              ? { ...fac, ...(entryId ? { jingweiEntryId: entryId } : { jingweiEntryId: undefined }) }
              : fac,
          ),
        };
      });
      setNodeContextMenu(null);
      setBindQuery("");
      flashNotice(entryId ? `已关联设定「${entryTitle ?? entryId}」，保存地图生效` : "已解除设定关联，保存地图生效");
    },
    [flashNotice, mutateMap],
  );

  const updateBasemap = useCallback(
    (patch: Partial<WorldMapBasemap>) => {
      mutateMap((current) => ({
        ...current,
        basemap: { ...(current.basemap ?? createClientDefaultBasemap()), ...patch },
      }));
    },
    [mutateMap],
  );

  // ─── 51mazi 风格绘图层：撤销 / 重做 / 落笔 / 图章 / 文字 / 橡皮 ─────────────

  const annotations = useMemo(() => map.annotations ?? [], [map.annotations]);

  const commitAnnotations = useCallback(
    (updater: (prev: readonly WorldMapAnnotation[]) => readonly WorldMapAnnotation[]) => {
      setMap((current) => {
        const prevList = current.annotations ?? [];
        const nextList = updater(prevList);
        if (nextList === prevList) return current;
        setUndoStack((stack) => [...stack.slice(-49), prevList]);
        setRedoStack([]);
        return {
          ...current,
          annotations: nextList.length > 0 ? [...nextList] : undefined,
        };
      });
      setDirty(true);
    },
    [],
  );

  const handleUndoAnnotation = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1]!;
      setMap((current) => {
        const curList = current.annotations ?? [];
        setRedoStack((r) => [...r.slice(-49), curList]);
        return {
          ...current,
          annotations: previous.length > 0 ? [...previous] : undefined,
        };
      });
      setDirty(true);
      setSelectedAnnotationId(null);
      return stack.slice(0, -1);
    });
  }, []);

  const handleRedoAnnotation = useCallback(() => {
    setRedoStack((stack) => {
      if (stack.length === 0) return stack;
      const next = stack[stack.length - 1]!;
      setMap((current) => {
        const curList = current.annotations ?? [];
        setUndoStack((u) => [...u.slice(-49), curList]);
        return {
          ...current,
          annotations: next.length > 0 ? [...next] : undefined,
        };
      });
      setDirty(true);
      setSelectedAnnotationId(null);
      return stack.slice(0, -1);
    });
  }, []);

  const handleClearAnnotations = useCallback(() => {
    commitAnnotations(() => []);
    setSelectedAnnotationId(null);
    flashNotice("已清空手绘标注层（地标与路线保留）");
  }, [commitAnnotations, flashNotice]);

  const confirmPendingText = useCallback(() => {
    if (!pendingTextAnchor) return;
    const text = pendingTextValue.trim();
    if (text) {
      const id = `ann-txt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      commitAnnotations((prev) => [
        ...prev,
        {
          id,
          kind: "text",
          x: Math.round(pendingTextAnchor.worldX),
          y: Math.round(pendingTextAnchor.worldY),
          text,
          fontSize: textStyle === "banner" ? 20 : 24,
          color: drawColor,
          style: textStyle,
          italic: false,
          letterSpacing: textStyle === "serif" ? 4 : 1.5,
          opacity: 0.94,
        },
      ]);
    }
    setPendingTextAnchor(null);
    setPendingTextValue("");
  }, [pendingTextAnchor, pendingTextValue, commitAnnotations, textStyle, drawColor]);

  // 容器自适应宽度：窄三栏模式下右侧工坊改为悬浮抽屉且默认收起，保证地图永远全幅清晰
  const studioRootRef = useRef<HTMLDivElement | null>(null);
  const [isCompactHost, setIsCompactHost] = useState(false);
  const autoCompactCollapsedRef = useRef(false);
  useEffect(() => {
    const el = studioRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const syncWidth = (width: number) => {
      if (width <= 0) return;
      const compact = width < 1040;
      setIsCompactHost(compact);
      if (compact && !autoCompactCollapsedRef.current) {
        autoCompactCollapsedRef.current = true;
        setInspectorOpen(false);
      }
    };
    syncWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
      syncWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 加载完成或切换底图模式且当前无节点时，自动将视口居中对准整张世界底图（2000×1000）
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const autoFramedBookRef = useRef<string | null>(null);
  const currentLayerLocationCount = useMemo(
    () =>
      map.locations.filter((loc) =>
        drillParentId === null ? !loc.parentLocationId : loc.parentLocationId === drillParentId,
      ).length,
    [map.locations, drillParentId],
  );
  const fitBasemapViewport = useCallback(
    (duration = 200) => {
      const el = canvasHostRef.current;
      if (!el || typeof reactFlow.setViewport !== "function") return;
      const rect = el.getBoundingClientRect();
      const cw = rect.width || 1000;
      const ch = rect.height || 620;
      if (cw <= 0 || ch <= 0) return;
      const topReserve = 48;
      const padX = 12;
      const padBottom = 10;
      const availW = Math.max(200, cw - padX * 2);
      const availH = Math.max(200, ch - topReserve - padBottom);
      const fullZoom = Math.min(availW / basemap.worldWidth, availH / basemap.worldHeight);
      // 当地球模式已有地点集中在局部（如东亚/中国区）且未超出单区域范围时，自动聚焦到地点所在区域并留足周围洲际地图视野，
      // 既铺满整张画布不留大片白边，又能一眼看清地名与地形；无地点或跨洲分布时居中展示完整地球。
      const layerLocs = map.locations.filter((loc) =>
        drillParentId === null ? !loc.parentLocationId : loc.parentLocationId === drillParentId,
      );
      if (layerLocs.length > 0) {
        let minX = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (const loc of layerLocs) {
          minX = Math.min(minX, loc.x);
          maxX = Math.max(maxX, loc.x);
          minY = Math.min(minY, loc.y);
          maxY = Math.max(maxY, loc.y);
        }
        const spanW = maxX - minX;
        const spanH = maxY - minY;
        const isRegionalCluster = spanW < basemap.worldWidth * 0.55 && spanH < basemap.worldHeight * 0.55;
        if (isRegionalCluster) {
          const padWorldX = Math.max(260, spanW * 0.45);
          const padWorldY = Math.max(170, spanH * 0.45);
          const boxW = Math.min(basemap.worldWidth, Math.max(680, spanW + padWorldX * 2));
          const boxH = Math.min(basemap.worldHeight, Math.max(380, spanH + padWorldY * 2));
          const focusZoom = Math.max(fullZoom, Math.min(1.35, Math.min(availW / boxW, availH / boxH)));
          const centerX = (minX + maxX) / 2;
          const centerY = (minY + maxY) / 2;
          let x = cw / 2 - centerX * focusZoom;
          let y = topReserve + availH / 2 - centerY * focusZoom;
          // 将视口夹紧在底图边界内，确保画布上下左右尽量由地图填满而非露白
          const minViewX = cw - basemap.worldWidth * focusZoom - padX;
          const maxViewX = padX;
          if (basemap.worldWidth * focusZoom > cw) {
            x = Math.max(minViewX, Math.min(maxViewX, x));
          } else {
            x = (cw - basemap.worldWidth * focusZoom) / 2;
          }
          const minViewY = ch - basemap.worldHeight * focusZoom - padBottom;
          const maxViewY = topReserve;
          if (basemap.worldHeight * focusZoom > availH) {
            y = Math.max(minViewY, Math.min(maxViewY, y));
          } else {
            y = topReserve + (availH - basemap.worldHeight * focusZoom) / 2;
          }
          reactFlow.setViewport({ x, y, zoom: focusZoom }, { duration });
          return;
        }
      }
      const zoom = Math.max(0.24, Math.min(1.25, fullZoom));
      const x = (cw - basemap.worldWidth * zoom) / 2;
      const y = topReserve + (availH - basemap.worldHeight * zoom) / 2;
      reactFlow.setViewport({ x, y, zoom }, { duration });
    },
    [basemap.worldWidth, basemap.worldHeight, drillParentId, map.locations, reactFlow],
  );

  // 加载完成或切换底图/层级时，始终先把视口居中对准整张底图（2000×1000），避免节点聚在局部把底图顶到屏幕下方
  useEffect(() => {
    if (loading || view !== "geography") return;
    const frameKey = `${bookId}:${basemap.mode}:${drillParentId ?? "root"}:${currentLayerLocationCount}`;
    if (autoFramedBookRef.current === frameKey) return;
    if (currentLayerLocationCount > 0 && basemap.mode === "free") return;
    autoFramedBookRef.current = frameKey;
    const raf = window.requestAnimationFrame(() => fitBasemapViewport(180));
    return () => window.cancelAnimationFrame(raf);
  }, [loading, view, bookId, basemap.mode, drillParentId, currentLayerLocationCount, fitBasemapViewport]);

  // 键盘快捷键（V/P/M/G/S/T/E 切换工具、Ctrl+Z/Y 撤销重做、Esc 回到浏览、Delete 删除选中标注）
  useEffect(() => {
    if (view !== "geography") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.isContentEditable)
      ) {
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) handleRedoAnnotation();
        else handleUndoAnnotation();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
        event.preventDefault();
        handleRedoAnnotation();
        return;
      }
      if (event.key === "Escape") {
        setActiveTool("select");
        setPendingTextAnchor(null);
        setSelectedAnnotationId(null);
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && selectedAnnotationId) {
        event.preventDefault();
        const delId = selectedAnnotationId;
        commitAnnotations((prev) => prev.filter((item) => item.id !== delId));
        setSelectedAnnotationId(null);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "v") setActiveTool("select");
      else if (key === "p") setActiveTool("pen");
      else if (key === "m") setActiveTool("highlighter");
      else if (key === "g") setActiveTool("shape");
      else if (key === "s") setActiveTool("stamp");
      else if (key === "t") setActiveTool("text");
      else if (key === "e") setActiveTool("eraser");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [view, handleUndoAnnotation, handleRedoAnnotation, selectedAnnotationId, commitAnnotations]);

  const handleDrawingPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || activeTool === "select") return;
      event.preventDefault();
      event.stopPropagation();
      const world = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });

      if (activeTool === "stamp") {
        const meta = MAP_STAMP_BY_KIND[stampKind];
        const id = `ann-stp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        commitAnnotations((prev) => [
          ...prev,
          {
            id,
            kind: "stamp",
            stampKind,
            x: Math.round(world.x),
            y: Math.round(world.y),
            scale: stampScale,
            rotation: 0,
            color: drawColor || meta?.defaultColor || "#785a3a",
            opacity: 0.95,
          },
        ]);
        return;
      }

      if (activeTool === "text") {
        const rect = event.currentTarget.getBoundingClientRect();
        setPendingTextAnchor({
          worldX: world.x,
          worldY: world.y,
          clientX: event.clientX - rect.left,
          clientY: event.clientY - rect.top,
        });
        setPendingTextValue("");
        return;
      }

      event.currentTarget.setPointerCapture?.(event.pointerId);

      if (activeTool === "eraser") {
        const hit = hitTestAnnotation(annotations, world.x, world.y, 14);
        if (hit) {
          commitAnnotations((prev) => prev.filter((item) => item.id !== hit.id));
        }
        drawingPointerRef.current = {
          mode: "eraser",
          startX: world.x,
          startY: world.y,
          draft: null,
          erasedAny: Boolean(hit),
        };
        return;
      }

      if (activeTool === "pen" || activeTool === "highlighter") {
        const id = `ann-str-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const draft: WorldMapStrokeAnnotation = {
          id,
          kind: "stroke",
          points: [
            [Number(world.x.toFixed(1)), Number(world.y.toFixed(1)), event.pressure || 0.5],
            [Number((world.x + 0.4).toFixed(1)), Number((world.y + 0.4).toFixed(1)), event.pressure || 0.5],
          ],
          color: drawColor,
          size: activeTool === "highlighter" ? Math.max(14, strokeSize * 2.4) : strokeSize,
          opacity: activeTool === "highlighter" ? 0.72 : 0.92,
          tool: activeTool,
        };
        drawingPointerRef.current = { mode: "stroke", startX: world.x, startY: world.y, draft, erasedAny: false };
        setDraftAnnotation(draft);
        return;
      }

      if (activeTool === "shape") {
        const id = `ann-shp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const draft: WorldMapShapeAnnotation = {
          id,
          kind: "shape",
          shapeType,
          x: Number(world.x.toFixed(1)),
          y: Number(world.y.toFixed(1)),
          width: 2,
          height: 2,
          color: drawColor,
          strokeWidth: Math.max(1.5, Math.min(12, strokeSize * 0.45)),
          opacity: 0.9,
          roughness: 1.35,
          seed: Math.max(1, Math.floor((Math.abs(world.x * 13 + world.y * 7) % 900_000) + 100)),
        };
        drawingPointerRef.current = { mode: "shape", startX: world.x, startY: world.y, draft, erasedAny: false };
        setDraftAnnotation(draft);
      }
    },
    [activeTool, reactFlow, stampKind, stampScale, drawColor, strokeSize, shapeType, annotations, commitAnnotations],
  );

  const handleDrawingPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const state = drawingPointerRef.current;
      if (!state) return;
      const world = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });

      if (state.mode === "eraser") {
        const hit = hitTestAnnotation(annotations, world.x, world.y, 16);
        if (hit) {
          commitAnnotations((prev) => prev.filter((item) => item.id !== hit.id));
        }
        return;
      }

      if (state.mode === "stroke" && state.draft?.kind === "stroke") {
        const pts = state.draft.points;
        const last = pts[pts.length - 1]!;
        if (Math.hypot(world.x - last[0], world.y - last[1]) < 2.5) return;
        const nextDraft: WorldMapStrokeAnnotation = {
          ...state.draft,
          points: [
            ...pts.slice(0, 1998),
            [Number(world.x.toFixed(1)), Number(world.y.toFixed(1)), event.pressure || 0.5],
          ],
        };
        drawingPointerRef.current = { ...state, draft: nextDraft };
        setDraftAnnotation(nextDraft);
        return;
      }

      if (state.mode === "shape" && state.draft?.kind === "shape") {
        const nextDraft: WorldMapShapeAnnotation = {
          ...state.draft,
          width: Number((world.x - state.startX).toFixed(1)),
          height: Number((world.y - state.startY).toFixed(1)),
        };
        drawingPointerRef.current = { ...state, draft: nextDraft };
        setDraftAnnotation(nextDraft);
      }
    },
    [reactFlow, annotations, commitAnnotations],
  );

  const handleDrawingPointerUp = useCallback(() => {
    const state = drawingPointerRef.current;
    drawingPointerRef.current = null;
    if (!state) return;
    if (state.draft) {
      const finished = state.draft;
      setDraftAnnotation(null);
      if (
        finished.kind === "shape"
        && Math.hypot(finished.width, finished.height) < 6
      ) {
        return;
      }
      commitAnnotations((prev) => [...prev, finished]);
    }
  }, [commitAnnotations]);

  // ─── 索引与聚光计算 ────────────────────────────────────────────────────────

  const selectedLocationId = selection?.kind === "location" ? selection.id : null;
  const selectedEdgeId = selection?.kind === "edge" ? selection.id : null;
  const selectedFactionId = selection?.kind === "faction" ? selection.id : null;

  const locationById = useMemo(
    () => new Map(map.locations.map((item) => [item.id, item])),
    [map.locations],
  );
  // 投影态优先用于势力外交展示（含时间切片与叙事记忆动态外交），未投影或脏编辑态退回本地 map.factions
  const activeFactions = useMemo(
    () => (!dirty && projection ? projection.map.factions : map.factions),
    [dirty, projection, map.factions],
  );
  const factionById = useMemo(
    () => new Map(activeFactions.map((item) => [item.id, item])),
    [activeFactions],
  );

  // 子图面包屑与每地点子地点计数
  const childCountByLocationId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const loc of map.locations) {
      if (loc.parentLocationId) {
        counts.set(loc.parentLocationId, (counts.get(loc.parentLocationId) ?? 0) + 1);
      }
    }
    return counts;
  }, [map.locations]);

  const drillBreadcrumbs = useMemo(() => {
    const chain: WorldLocationNode[] = [];
    const seen = new Set<string>();
    let cursor = drillParentId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const found = locationById.get(cursor);
      if (!found) break;
      chain.unshift(found);
      cursor = found.parentLocationId ?? null;
    }
    return chain;
  }, [drillParentId, locationById]);

  const visibleLocations = useMemo(
    () =>
      map.locations.filter((loc) =>
        drillParentId === null ? !loc.parentLocationId : loc.parentLocationId === drillParentId,
      ),
    [map.locations, drillParentId],
  );
  const visibleLocationIds = useMemo(
    () => new Set(visibleLocations.map((loc) => loc.id)),
    [visibleLocations],
  );

  // 取每个角色截至当前时间切片的驻留地点（支持包含树向上冒泡：人在子地点，父节点也显示在场）
  const residentsByLocation = useMemo(() => {
    const grouped = new Map<string, string[]>();
    const addResidentWithAncestors = (locationId: string, charName: string) => {
      const seen = new Set<string>();
      let cursor: string | undefined = locationId;
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const list = grouped.get(cursor) ?? [];
        if (!list.includes(charName)) list.push(charName);
        grouped.set(cursor, list);
        cursor = locationById.get(cursor)?.parentLocationId;
      }
    };

    if (!dirty && projection && projection.characterPositions.length > 0) {
      for (const pos of projection.characterPositions) {
        addResidentWithAncestors(pos.locationId, pos.characterName);
      }
      return grouped;
    }
    const latestByChar = new Map<string, { locationId: string; chapterNumber: number }>();
    for (const pin of map.characterPins) {
      if (asOfChapter !== null && pin.chapterNumber > asOfChapter) continue;
      const prev = latestByChar.get(pin.characterName);
      if (!prev || pin.chapterNumber >= prev.chapterNumber) {
        latestByChar.set(pin.characterName, { locationId: pin.locationId, chapterNumber: pin.chapterNumber });
      }
    }
    for (const [charName, info] of latestByChar.entries()) {
      addResidentWithAncestors(info.locationId, charName);
    }
    return grouped;
  }, [dirty, projection, map.characterPins, asOfChapter, locationById]);

  // 当前选中追踪角色的跨章轨迹点（世界坐标）
  const activeTrackPoints = useMemo(() => {
    if (!trackedCharacter || view !== "geography" || drillParentId !== null) return [];
    const track = projection?.characterTracks[trackedCharacter] ?? [];
    const points: Array<{ x: number; y: number; chapterNumber: number }> = [];
    for (const item of track) {
      if (asOfChapter !== null && item.chapterNumber > asOfChapter) continue;
      const loc = locationById.get(item.locationId);
      if (!loc) continue;
      // 子地点轨迹折叠到顶层坐标
      let top = loc;
      const guard = new Set<string>([top.id]);
      while (top.parentLocationId && !guard.has(top.parentLocationId)) {
        const parent = locationById.get(top.parentLocationId);
        if (!parent) break;
        guard.add(parent.id);
        top = parent;
      }
      points.push({ x: top.x, y: top.y, chapterNumber: item.chapterNumber });
    }
    return points;
  }, [trackedCharacter, view, drillParentId, projection, asOfChapter, locationById]);

  // 角色轨迹下拉候选
  const trackableCharacters = useMemo(() => {
    if (projection) return Object.keys(projection.characterTracks).sort();
    return [...new Set(map.characterPins.map((p) => p.characterName))].sort();
  }, [projection, map.characterPins]);

  const geoSpotlight = useMemo(() => {
    if (selectedLocationId) {
      const nodeIds = new Set<string>([selectedLocationId]);
      const edgeIds = new Set<string>();
      for (const edge of map.edges) {
        if (edge.fromLocationId === selectedLocationId || edge.toLocationId === selectedLocationId) {
          edgeIds.add(edge.id);
          nodeIds.add(edge.fromLocationId);
          nodeIds.add(edge.toLocationId);
        }
      }
      return { nodeIds, edgeIds };
    }
    if (selectedEdgeId) {
      const edge = map.edges.find((item) => item.id === selectedEdgeId);
      if (edge) {
        return {
          nodeIds: new Set([edge.fromLocationId, edge.toLocationId]),
          edgeIds: new Set([edge.id]),
        };
      }
    }
    return null;
  }, [selectedLocationId, selectedEdgeId, map.edges]);

  const activeDisclosureByLocationId = useMemo(() => {
    if (!projection?.disclosure) return {};
    if (perspectiveMode === "pov" && projection.disclosure.pov) {
      return projection.disclosure.pov.byLocation;
    }
    return projection.disclosure.reader;
  }, [projection, perspectiveMode]);

  const activeFrameDimensions = useMemo(() => {
    if (drillParentId) {
      const parentLoc = map.locations.find((loc) => loc.id === drillParentId);
      if (parentLoc?.submap) {
        return { width: parentLoc.submap.frameWidth, height: parentLoc.submap.frameHeight };
      }
      return { width: 1_000, height: 700 };
    }
    const bm = map.basemap ?? createClientDefaultBasemap();
    return { width: bm.worldWidth, height: bm.worldHeight };
  }, [drillParentId, map.locations, map.basemap]);

  const geoNodes = useMemo<WorldLocationFlowNode[]>(() => {
    const projectedNameById = new Map((projection?.map.locations ?? []).map((loc) => [loc.id, loc.name]));
    return visibleLocations
      .filter((location) => {
        if (perspectiveMode !== "pov") return true;
        const state = activeDisclosureByLocationId[location.id]?.state;
        return state !== "hidden";
      })
      .map((location) => {
        const faction = location.factionId
          ? factionById.get(location.factionId)
          : activeFactions.find((candidate) => candidate.controlledLocationIds.includes(location.id));
        const dimmed = geoSpotlight ? !geoSpotlight.nodeIds.has(location.id) : false;
        const displayName = !dirty && projectedNameById.get(location.id) ? projectedNameById.get(location.id)! : location.name;
        const disclosureState = activeDisclosureByLocationId[location.id]?.state;
        const posX = drillParentId && location.relativePin
          ? Math.round(location.relativePin.x * activeFrameDimensions.width)
          : location.x;
        const posY = drillParentId && location.relativePin
          ? Math.round(location.relativePin.y * activeFrameDimensions.height)
          : location.y;
        const data: LocationNodeData = {
          name: displayName,
          kind: location.kind,
          kindLabel: LOCATION_KIND_META[location.kind]?.label ?? "地点",
          factionColor: faction ? resolveFactionColor(faction) : undefined,
          factionName: faction?.name,
          isCapital: faction?.capitalLocationId === location.id,
          childCount: childCountByLocationId.get(location.id) ?? 0,
          residents: residentsByLocation.get(location.id) ?? [],
          dimmed,
          spotlight: geoSpotlight?.nodeIds.has(location.id) ?? false,
          ...(disclosureState ? { disclosure: disclosureState } : {}),
          ...(location.provenance?.status === "needs-review" ? { needsReview: true } : {}),
        };
        return {
          id: location.id,
          type: "location",
          position: { x: posX, y: posY },
          data,
        };
      });
  }, [visibleLocations, activeFactions, factionById, residentsByLocation, childCountByLocationId, geoSpotlight, projection, dirty, perspectiveMode, activeDisclosureByLocationId, drillParentId, activeFrameDimensions]);

  const renderedGeoNodeIds = useMemo(() => new Set(geoNodes.map((n) => n.id)), [geoNodes]);

  const geoEdges = useMemo<WorldRouteFlowEdge[]>(() => {
    return map.edges
      .filter((edge) => {
        if (!renderedGeoNodeIds.has(edge.fromLocationId) || !renderedGeoNodeIds.has(edge.toLocationId)) return false;
        if (asOfChapter !== null) {
          if (edge.validFromChapter !== undefined && asOfChapter < edge.validFromChapter) return false;
          if (edge.validUntilChapter !== undefined && asOfChapter > edge.validUntilChapter) return false;
        }
        return true;
      })
      .map((edge) => {
        const highlighted = highlightEdgeIds.has(edge.id);
        const selectedEdge = selectedEdgeId === edge.id;
        const dimmed = geoSpotlight
          ? !geoSpotlight.edgeIds.has(edge.id)
          : highlightEdgeIds.size > 0 && !highlighted;
        return {
          id: edge.id,
          type: "route",
          source: edge.fromLocationId,
          target: edge.toLocationId,
          data: {
            terrain: edge.terrain,
            terrainLabel: TERRAIN_META[edge.terrain]?.label ?? edge.terrain,
            distanceLabel: formatDistanceValue(edge.distance, edge.distanceUnit ?? map.scale.unit),
            label: edge.label,
            bidirectional: edge.bidirectional,
            highlighted,
            selectedEdge,
            dimmed,
          },
        };
      });
  }, [map.edges, map.scale.unit, visibleLocationIds, asOfChapter, highlightEdgeIds, selectedEdgeId, geoSpotlight]);

  // 阵营星云聚光
  const factionSpotlight = useMemo(() => {
    if (!selectedFactionId) return null;
    const focus = factionById.get(selectedFactionId);
    if (!focus) return null;
    const nodeIds = new Set<string>([selectedFactionId]);
    const edgeIds = new Set<string>();
    for (const rel of focus.relations ?? []) {
      nodeIds.add(rel.targetFactionId);
      edgeIds.add(`${selectedFactionId}->${rel.targetFactionId}`);
    }
    for (const faction of activeFactions) {
      for (const rel of faction.relations ?? []) {
        if (rel.targetFactionId === selectedFactionId) {
          nodeIds.add(faction.id);
          edgeIds.add(`${faction.id}->${selectedFactionId}`);
        }
      }
    }
    return { nodeIds, edgeIds };
  }, [selectedFactionId, factionById, activeFactions]);

  const factionNodes = useMemo<WorldFactionFlowNode[]>(() => {
    const count = activeFactions.length;
    const centerX = 400;
    const centerY = 280;
    const radius = Math.max(170, count * 36);
    return activeFactions.map((faction, index) => {
      const angle = (index / Math.max(count, 1)) * Math.PI * 2 - Math.PI / 2;
      const dimmed = factionSpotlight ? !factionSpotlight.nodeIds.has(faction.id) : false;
      const controlled = new Set(faction.controlledLocationIds);
      for (const loc of map.locations) {
        if (loc.factionId === faction.id) controlled.add(loc.id);
      }
      return {
        id: faction.id,
        type: "faction",
        position: {
          x: Math.round(centerX + Math.cos(angle) * radius),
          y: Math.round(centerY + Math.sin(angle) * radius),
        },
        data: {
          name: faction.name,
          summary: faction.summary,
          controlledCount: controlled.size,
          capitalName: faction.capitalLocationId ? locationById.get(faction.capitalLocationId)?.name : undefined,
          color: resolveFactionColor(faction),
          dimmed,
          spotlight: factionSpotlight?.nodeIds.has(faction.id) ?? false,
        },
      };
    });
  }, [activeFactions, map.locations, locationById, factionSpotlight]);

  const factionEdges = useMemo<WorldDiplomacyFlowEdge[]>(() => {
    const edges: WorldDiplomacyFlowEdge[] = [];
    for (const faction of activeFactions) {
      for (const rel of faction.relations ?? []) {
        const id = `${faction.id}->${rel.targetFactionId}`;
        edges.push({
          id,
          type: "diplomacy",
          source: faction.id,
          target: rel.targetFactionId,
          data: {
            stance: rel.stance,
            relationLabel: rel.note?.trim() || FACTION_STANCE_META[rel.stance]?.label || rel.stance,
            note: rel.note,
            dimmed: factionSpotlight ? !factionSpotlight.edgeIds.has(id) : false,
            spotlight: factionSpotlight?.edgeIds.has(id) ?? false,
          },
        });
      }
    }
    return edges;
  }, [activeFactions, factionSpotlight]);

  type MapFlowNode = WorldLocationFlowNode | WorldFactionFlowNode;
  const derivedNodes: MapFlowNode[] = view === "geography" ? geoNodes : factionNodes;
  const derivedEdges: (WorldRouteFlowEdge | WorldDiplomacyFlowEdge)[] = view === "geography" ? geoEdges : factionEdges;

  const [nodes, setNodes] = useState<MapFlowNode[]>(derivedNodes);
  useEffect(() => {
    setNodes(derivedNodes);
  }, [derivedNodes]);

  const onNodesChange = useCallback((changes: NodeChange<MapFlowNode>[]) => {
    setNodes((current) => applyNodeChanges(changes.filter((change) => change.type !== "remove"), current));
  }, []);

  const onNodeDragStop = useCallback(
    (_: unknown, node: { id: string; position: { x: number; y: number } }) => {
      if (view !== "geography") return;
      const nx = Math.round(node.position.x);
      const ny = Math.round(node.position.y);
      mutateMap((current) => {
        const bm = current.basemap ?? createClientDefaultBasemap();
        const syncGeo = bm.mode === "earth" && drillParentId === null;
        return {
          ...current,
          locations: current.locations.map((item) =>
            item.id === node.id
              ?                 {
                  ...item,
                  x: nx,
                  y: ny,
                  ...(syncGeo ? { geo: canvasToGeo({ x: nx, y: ny }, bm.worldWidth, bm.worldHeight) } : {}),
                  ...(drillParentId ? {
                    relativePin: {
                      x: Math.max(0, Math.min(1, nx / activeFrameDimensions.width)),
                      y: Math.max(0, Math.min(1, ny / activeFrameDimensions.height)),
                    },
                  } : {}),
                  provenance: { source: "author" as const, status: "confirmed" as const },
                }
              : item,
          ),
        };
      });
    },
    [view, drillParentId, mutateMap],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target || connection.source === connection.target) return;
      const fromId = connection.source;
      const toId = connection.target;
      const duplicate = map.edges.some(
        (edge) =>
          (edge.fromLocationId === fromId && edge.toLocationId === toId) ||
          (edge.bidirectional && edge.fromLocationId === toId && edge.toLocationId === fromId),
      );
      if (duplicate) return;
      const shortRand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
      const edgeId = `edge-${Date.now().toString(36)}-${shortRand}`;
      mutateMap((current) => {
        const alreadyExists = current.edges.some(
          (edge) =>
            (edge.fromLocationId === fromId && edge.toLocationId === toId) ||
            (edge.bidirectional && edge.fromLocationId === toId && edge.toLocationId === fromId),
        );
        if (alreadyExists) return current;
        const fromLoc = current.locations.find((loc) => loc.id === fromId);
        const toLoc = current.locations.find((loc) => loc.id === toId);
        const bm = current.basemap ?? createClientDefaultBasemap();

        let distance: number;
        let distanceUnit: "km" | "li" | undefined;
        let terrain: WorldRouteTerrain = "road";
        if (bm.mode === "earth" && fromLoc?.geo && toLoc?.geo) {
          distance = Math.max(1, Math.round(haversineKm(fromLoc.geo, toLoc.geo)));
          distanceUnit = "km";
          if (distance >= 1800) terrain = "air";
        } else {
          const pixelDist =
            fromLoc && toLoc ? Math.hypot(toLoc.x - fromLoc.x, toLoc.y - fromLoc.y) : 100;
          distance = Math.max(1, Math.round(pixelDist / Math.max(0.01, current.scale.pixelsPerUnit)));
          if (bm.mode === "fantasy" && fromLoc && toLoc && drillParentId === null) {
            const field = generateFantasyField({
              seed: bm.fantasySeed,
              preset: bm.fantasyPreset,
              seaLevel: bm.seaLevel,
              cols: 96,
              rows: 52,
            });
            terrain = inferEdgeTerrainOnFantasy(field, fromLoc, toLoc, bm.worldWidth, bm.worldHeight, bm.seaLevel);
          }
        }
        const nextEdge: WorldRouteEdge = {
          id: edgeId,
          fromLocationId: fromId,
          toLocationId: toId,
          bidirectional: true,
          distance,
          ...(distanceUnit ? { distanceUnit } : {}),
          terrain,
        };
        return { ...current, edges: [...current.edges, nextEdge] };
      });
      setSelection({ kind: "edge", id: edgeId });
      setInspectorOpen(true);
    },
    [map.edges, drillParentId, mutateMap],
  );

  // ─── 动作处理 ─────────────────────────────────────────────────────────────

  async function handleSave() {
    setBusy(true);
    setError(null);
    setConflictError(false);
    try {
      const response = await fetchJson<WorldMapApiSaveResponse>(base, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          map,
          expectedRevision: revision,
        }),
      });
      setMap(response.map);
      setRevision(response.revision ?? null);
      setDirty(false);
      setConfirmSyncOverwrite(false);
      flashNotice("世界地图已保存（旧版已自动留存快照）");
    } catch (cause) {
      const isConflict = cause instanceof ApiRequestError && cause.status === 409;
      setConflictError(isConflict);
      setError(
        isConflict
          ? "世界地图已被其他操作更新（版本冲突 409），请重新载入最新版本后再编辑。"
          : cause instanceof Error
            ? cause.message
            : "保存世界地图失败",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncJingwei(forceOverwrite = false) {
    if (dirty && !forceOverwrite) {
      setConfirmSyncOverwrite(true);
      return;
    }
    setConfirmSyncOverwrite(false);
    setBusy(true);
    setError(null);
    setConflictError(false);
    try {
      const response = await fetchJson<WorldMapApiSyncResponse>(`${base}/sync-jingwei`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setMap(response.map);
      setRevision(response.revision ?? null);
      setSyncCandidates({ locations: [], factions: [] });
      setDirty(false);
      const addedTotal = (response.addedLocations?.length ?? 0) + (response.addedFactions?.length ?? 0);
      const updatedSummaries = response.updatedSummaries ?? 0;
      flashNotice(
        addedTotal > 0
          ? `已从经纬同步 ${addedTotal} 项设定入图`
          : updatedSummaries > 0
            ? `已从经纬补齐 ${updatedSummaries} 项设定简介`
            : "经纬地点与势力均已在图中",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "从经纬同步失败");
    } finally {
      setBusy(false);
    }
  }

  function handleAddLocation() {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const shortRand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
    const id = `loc-${Date.now().toString(36)}-${shortRand}`;
    mutateMap((current) => {
      const siblings = current.locations.filter((loc) =>
        drillParentId === null ? !loc.parentLocationId : loc.parentLocationId === drillParentId,
      );
      const col = siblings.length % 4;
      const row = Math.floor(siblings.length / 4);
      const bm = current.basemap ?? createClientDefaultBasemap();
      const baseX = drillParentId === null ? Math.round(bm.worldWidth * 0.25) : Math.round(activeFrameDimensions.width * 0.2);
      const baseY = drillParentId === null ? Math.round(bm.worldHeight * 0.25) : Math.round(activeFrameDimensions.height * 0.2);
      const x = baseX + col * 200;
      const y = baseY + row * 140;
      const nextNode: WorldLocationNode = {
        id,
        name: trimmed,
        kind: newKind,
        x,
        y,
        ...(drillParentId ? {
          parentLocationId: drillParentId,
          relativePin: {
            x: Math.max(0, Math.min(1, x / activeFrameDimensions.width)),
            y: Math.max(0, Math.min(1, y / activeFrameDimensions.height)),
          },
        } : {}),
        ...(drillParentId === null && bm.mode === "earth" ? { geo: canvasToGeo({ x, y }, bm.worldWidth, bm.worldHeight) } : {}),
        provenance: { source: "author", status: "confirmed" },
      };
      return { ...current, locations: [...current.locations, nextNode] };
    });
    setNewName("");
    setSelection({ kind: "location", id });
    setInspectorOpen(true);
  }

  function handleAddEarthCity(city: EarthPresetCity) {
    const existing = map.locations.find((loc) => loc.name === city.name);
    if (existing) {
      setDrillParentId(existing.parentLocationId ?? null);
      setSelection({ kind: "location", id: existing.id });
      setInspectorOpen(true);
      flashNotice(`「${city.name}」已在图中，已为你定位`);
      return;
    }
    const shortRand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
    const id = `loc-city-${Date.now().toString(36)}-${shortRand}`;
    const pt = geoToCanvas({ lat: city.lat, lng: city.lng }, basemap.worldWidth, basemap.worldHeight);
    mutateMap((current) => ({
      ...current,
      basemap: { ...(current.basemap ?? createClientDefaultBasemap()), mode: "earth" },
      locations: [
        ...current.locations,
        {
          id,
          name: city.name,
          kind: city.kind,
          x: Math.round(pt.x),
          y: Math.round(pt.y),
          geo: { lat: city.lat, lng: city.lng },
          summary: `${city.country} · ${city.region}${city.aliases.length > 0 ? `（别名：${city.aliases.slice(0, 3).join("、")}）` : ""}`,
        },
      ],
    }));
    setCityQuery("");
    setDrillParentId(null);
    setSelection({ kind: "location", id });
    setInspectorOpen(true);
    flashNotice(`已按真实经纬度定位「${city.name}」`);
  }

  async function handleSmartLayout(relayoutExisting = false) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetchJson<WorldMapApiSmartLayoutResponse>(`${base}/smart-layout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ map, relayoutExisting, persist: false }),
      });
      setMap(response.map);
      setDirty(true);
      flashNotice(response.summary || "已完成一键智能排图（请确认后保存）");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "一键智能排图失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleBasemapFileUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setError("自定义底图体积不能超过 8 MiB。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const response = await fetchJson<WorldMapApiBasemapUploadResponse>(`${base}/basemap-assets`, {
        method: "POST",
        body: formData,
      });
      updateBasemap({
        mode: "custom-image",
        customImageFile: response.asset.fileName,
        ...(response.asset.width && response.asset.height
          ? {
              customImageWidth: response.asset.width,
              customImageHeight: response.asset.height,
              worldWidth: Math.min(4000, Math.max(800, response.asset.width)),
              worldHeight: Math.min(3000, Math.max(500, response.asset.height)),
            }
          : {}),
      });
      flashNotice("自定义底图已上传，可使用「两点定标尺」校准真实距离");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "上传自定义底图失败");
    } finally {
      setBusy(false);
    }
  }

  function handleApplyCalibration() {
    if (calibrationPoints.length !== 2) return;
    const realDist = Number(calibrationDistanceInput);
    if (!Number.isFinite(realDist) || realDist <= 0) {
      setError("标尺真实距离必须是大于 0 的数字。");
      return;
    }
    const px = Math.hypot(
      calibrationPoints[1]!.x - calibrationPoints[0]!.x,
      calibrationPoints[1]!.y - calibrationPoints[0]!.y,
    );
    if (px < 4) {
      setError("两个标定点距离过近，请重新点击画布选取两点。");
      return;
    }
    const pixelsPerUnit = Math.round((px / realDist) * 10000) / 10000;
    mutateMap((current) => ({
      ...current,
      scale: { ...current.scale, pixelsPerUnit: Math.max(0.0001, pixelsPerUnit) },
    }));
    setCalibrating(false);
    setCalibrationPoints([]);
    flashNotice(`比例尺已校准：1 ${map.scale.unit === "li" ? "里" : map.scale.unit === "day_walk" ? "日行" : "公里"} ≈ ${pixelsPerUnit} px`);
  }

  function handleExportPng() {
    try {
      // 完整 2× 高清四层合成：底图（地球/架空/自定义）+ 51mazi 手绘与图章 + 路径连线 + 舆图地标与在场角色
      const worldW = basemap.worldWidth;
      const worldH = basemap.worldHeight;
      const dpr = Math.min(2, Math.max(1.5, Math.floor(3200 / Math.max(1, worldW))));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(worldW * dpr);
      canvas.height = Math.round(worldH * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.scale(dpr, dpr);
      ctx.fillStyle = colorMode === "dark" ? "#0f172a" : "#f8fafc";
      ctx.fillRect(0, 0, worldW, worldH);

      // 第 1 层：底图（真实地球 Canvas / 架空浮雕 Canvas / 自定义上传图）
      const earthCanvas = document.querySelector<HTMLCanvasElement>("[data-testid='earth-atlas-canvas']");
      const fantasyCanvas = document.querySelector<HTMLCanvasElement>("[data-testid='fantasy-terrain-canvas']");
      const customImg = document.querySelector<HTMLImageElement>("[data-testid='custom-basemap-image']");
      if (basemap.mode === "earth" && earthCanvas) {
        ctx.drawImage(earthCanvas, 0, 0, worldW, worldH);
      } else if (basemap.mode === "fantasy" && fantasyCanvas) {
        ctx.drawImage(fantasyCanvas, 0, 0, worldW, worldH);
      } else if (basemap.mode === "custom-image" && customImg && customImg.complete) {
        ctx.drawImage(customImg, 0, 0, worldW, worldH);
      }

      // 第 2 层：手绘笔触 / 手绘几何 / 矢量图章 / 舆图文字
      if (annotations.length > 0) {
        drawAnnotationsToCanvas(ctx, canvas, annotations, colorMode === "dark");
      }

      // 第 3 层：路线与里程标注
      for (const edge of map.edges) {
        if (!visibleLocationIds.has(edge.fromLocationId) || !visibleLocationIds.has(edge.toLocationId)) continue;
        const a = locationById.get(edge.fromLocationId);
        const b = locationById.get(edge.toLocationId);
        if (!a || !b) continue;
        ctx.save();
        ctx.strokeStyle =
          edge.terrain === "blocked"
            ? "#dc2626"
            : edge.terrain === "portal"
              ? "#06b6d4"
              : edge.terrain === "sea"
                ? "#0284c7"
                : edge.terrain === "mountain"
                  ? "#92400e"
                  : "#64748b";
        ctx.lineWidth = 2.2;
        if (edge.terrain === "blocked") ctx.setLineDash([7, 5]);
        else if (edge.terrain === "portal") ctx.setLineDash([4, 5]);
        else if (edge.terrain === "sea") ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();
      }

      // 角色轨迹（如有）
      if (activeTrackPoints.length >= 2) {
        ctx.save();
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 3;
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        activeTrackPoints.forEach((pt, idx) => {
          if (idx === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        });
        ctx.stroke();
        ctx.restore();
      }

      // 第 4 层：舆图地标徽章 + 高对比描边宋体地名 + 在场角色微章
      for (const loc of visibleLocations) {
        const px = loc.x;
        const py = loc.y;
        const fac = loc.factionId ? factionById.get(loc.factionId) : undefined;
        const accent = fac ? resolveFactionColor(fac) : "#d97706";
        const isMajor = loc.kind === "capital" || (fac && fac.capitalLocationId === loc.id);
        const radius = isMajor ? 10 : 7;

        ctx.save();
        if (isMajor) {
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.4;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.arc(px, py, radius + 4.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2.2;
        ctx.stroke();

        // 地名描边排印
        ctx.font = `${isMajor ? "700 15px" : "600 13px"} "Noto Serif SC", "Songti SC", serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        const labelY = py + radius + 5;
        ctx.lineWidth = 3.6;
        ctx.strokeStyle = colorMode === "dark" ? "rgba(15, 23, 42, 0.9)" : "rgba(255, 251, 240, 0.92)";
        ctx.strokeText(loc.name, px, labelY);
        ctx.fillStyle = colorMode === "dark" ? "#f8fafc" : "#1e1b18";
        ctx.fillText(loc.name, px, labelY);
        ctx.restore();
      }

      const dataUrl = canvas.toDataURL("image/png");
      const anchor = document.createElement("a");
      anchor.href = dataUrl;
      anchor.download = `world-map-${bookId}.png`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      flashNotice("已导出高清四层世界地图 PNG");
    } catch {
      setError("导出 PNG 失败，请稍后重试。");
    }
  }

  function handleDeleteLocation(id: string) {
    mutateMap((current) => ({
      ...current,
      locations: current.locations
        .filter((loc) => loc.id !== id)
        .map((loc) => (loc.parentLocationId === id ? { ...loc, parentLocationId: undefined } : loc)),
      edges: current.edges.filter((edge) => edge.fromLocationId !== id && edge.toLocationId !== id),
      characterPins: current.characterPins.filter((pin) => pin.locationId !== id),
      factions: current.factions.map((fac) => ({
        ...fac,
        capitalLocationId: fac.capitalLocationId === id ? undefined : fac.capitalLocationId,
        controlledLocationIds: fac.controlledLocationIds.filter((locId) => locId !== id),
      })),
    }));
    if (drillParentId === id) setDrillParentId(null);
    setSelection(null);
    setConfirmDeleteId(null);
  }

  function handleDeleteEdge(id: string) {
    mutateMap((current) => ({
      ...current,
      edges: current.edges.filter((edge) => edge.id !== id),
    }));
    setSelection(null);
    setConfirmDeleteId(null);
  }

  async function handleQueryRoute() {
    if (!routeFrom || !routeTo || routeFrom === routeTo) return;
    setRouteBusy(true);
    setRouteError(null);
    setRouteResult(null);
    try {
      const response = await fetchJson<WorldMapApiRouteQueryResponse>(`${base}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "route",
          fromLocationId: routeFrom,
          toLocationId: routeTo,
          mode: routeMode,
        }),
      });
      const result = response.result;
      setRouteResult(result);
      setHighlightEdgeIds(new Set(result.legs.map((leg) => leg.edgeId)));
    } catch (cause) {
      setRouteError(cause instanceof Error ? cause.message : "寻路查询失败");
    } finally {
      setRouteBusy(false);
    }
  }

  function clearRouteHighlight() {
    setHighlightEdgeIds(new Set());
    setRouteResult(null);
    setRouteError(null);
  }

  async function handleContinuityCheck() {
    setContinuityBusy(true);
    setError(null);
    try {
      const response = await fetchJson<WorldMapApiContinuityQueryResponse>(`${base}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "continuity" }),
      });
      setContinuity(response.result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "空间一致性体检失败");
    } finally {
      setContinuityBusy(false);
    }
  }

  async function openHistory() {
    setHistoryOpen(true);
    setConfirmRestoreId(null);
    setHistoryBusy(true);
    try {
      const response = await fetchJson<WorldMapApiHistoryResponse>(`${base}/history`);
      setHistory(Array.isArray(response.history) ? response.history : []);
    } catch {
      setHistory([]);
    } finally {
      setHistoryBusy(false);
    }
  }

  async function handleRestore(historyId: string) {
    setHistoryBusy(true);
    setError(null);
    try {
      const response = await fetchJson<WorldMapApiSaveResponse>(`${base}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ historyId }),
      });
      setMap(response.map);
      setRevision(response.revision ?? null);
      setDirty(false);
      setConfirmRestoreId(null);
      setHistoryOpen(false);
      flashNotice("已恢复至选定历史版本");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "恢复地图版本失败");
    } finally {
      setHistoryBusy(false);
    }
  }

  const selectedLocation = selectedLocationId ? locationById.get(selectedLocationId) : undefined;
  const selectedEdge = selectedEdgeId ? map.edges.find((edge) => edge.id === selectedEdgeId) : undefined;
  const selectedFaction = selectedFactionId ? factionById.get(selectedFactionId) : undefined;
  const pendingSyncCount = syncCandidates.locations.length + syncCandidates.factions.length;
  const citySearchResults = useMemo(
    () => (basemap.mode === "earth" && cityQuery.trim().length > 0 ? searchEarthCities(cityQuery, 6) : []),
    [basemap.mode, cityQuery],
  );
  const maxTimelineChapter = useMemo(() => {
    const fromProjection = projection?.maxChapter ?? 0;
    const fromPins = map.characterPins.reduce((acc, pin) => Math.max(acc, pin.chapterNumber), 0);
    const fromEdges = map.edges.reduce(
      (acc, edge) => Math.max(acc, edge.validFromChapter ?? 0, edge.validUntilChapter ?? 0),
      0,
    );
    return Math.max(fromProjection, fromPins, fromEdges);
  }, [projection, map.characterPins, map.edges]);

  const selectClass =
    "min-h-8 rounded-md border border-border/70 bg-background px-2 py-1 text-xs outline-none transition-colors focus:border-primary";

  return (
    <div ref={studioRootRef} className={`relative flex h-full min-h-0 gap-2.5 bg-background ${className ?? ""}`} data-testid="world-map-studio">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {/* 顶栏：视角切换 + 底图模式 + 一键排图 + 工坊开关 + 单一 Primary 保存动作 */}
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/35 px-2 py-1.5">
          <div className="flex shrink-0 rounded-md bg-muted/70 p-0.5" role="tablist" aria-label="世界视图">
            <button
              type="button"
              role="tab"
              aria-selected={view === "geography"}
              className={`flex min-h-7 items-center gap-1 whitespace-nowrap rounded px-2 text-xs transition-colors ${
                view === "geography"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => {
                setView("geography");
                setSelection(null);
              }}
            >
              <MapIcon className="size-3.5 shrink-0" />
              地理地图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "factions"}
              className={`flex min-h-7 items-center gap-1 whitespace-nowrap rounded px-2 text-xs transition-colors ${
                view === "factions"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => {
                setView("factions");
                setSelection(null);
              }}
            >
              <Network className="size-3.5 shrink-0" />
              阵营星云
            </button>
          </div>

          {view === "geography" ? (
            <div className="flex shrink-0 items-center gap-1" data-testid="basemap-mode-switcher">
              <Globe2 className="size-3.5 shrink-0 text-muted-foreground" />
              <select
                aria-label="底图模式"
                value={basemap.mode}
                onChange={(event) => {
                  const nextMode = event.target.value as WorldMapBasemapMode;
                  updateBasemap({ mode: nextMode });
                }}
                className="h-7 rounded-md border border-border/70 bg-background px-1.5 text-xs outline-none focus:border-primary"
              >
                {Object.entries(BASEMAP_MODE_META).map(([modeKey, meta]) => (
                  <option key={modeKey} value={modeKey}>{meta.label}</option>
                ))}
              </select>
              <select
                aria-label="快捷切换画风"
                value={basemap.style}
                onChange={(event) => updateBasemap({ style: event.target.value as WorldMapVisualStyle })}
                className="h-7 rounded-md border border-border/70 bg-background px-1.5 text-xs outline-none focus:border-primary"
                title="切换舆图画风"
              >
                {Object.entries(VISUAL_STYLE_META).map(([styleKey, meta]) => (
                  <option key={styleKey} value={styleKey}>{meta.label}</option>
                ))}
              </select>
            </div>
          ) : null}

          <span className="shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums">
            {map.locations.length} 地点 · {map.edges.length} 路线 · {map.factions.length} 势力
          </span>
          {dirty ? (
            <Badge variant="outline" className="shrink-0 border-amber-500/40 bg-amber-500/10 text-2xs font-normal text-amber-700 dark:text-amber-300">
              未保存
            </Badge>
          ) : null}

          <div className="ml-auto flex flex-wrap items-center gap-1">
            {view === "geography" ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={busy}
                  onClick={() => setVersionsDrawerOpen(true)}
                  title="管理当前层级的 AI 生成底图版本与地名逐字人工核验"
                  data-testid="world-map-versions-button"
                >
                  <Layers className="size-3.5" />
                  底图版本
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={busy}
                  onClick={() => void handleSmartLayout(false)}
                  title="自动从经纬导入地点，按地球经纬度或架空方位智能排布并补主干路线"
                  data-testid="world-map-smart-layout"
                >
                  <Sparkles className="size-3.5" />
                  一键排图
                </Button>
              </>
            ) : null}
            {confirmSyncOverwrite ? (
              <span className="flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs" data-testid="world-map-sync-confirm">
                <span className="text-amber-700 dark:text-amber-300">同步将覆盖未保存修改</span>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  disabled={busy}
                  onClick={() => void handleSyncJingwei(true)}
                >
                  放弃未保存并同步
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => setConfirmSyncOverwrite(false)}
                >
                  取消
                </Button>
              </span>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                disabled={busy}
                onClick={() => void handleSyncJingwei(false)}
              >
                <Download className="size-3.5" />
                从经纬同步{pendingSyncCount > 0 ? `（${pendingSyncCount}）` : ""}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={handleExportPng}
              title="将当前地图导出为高清四层 PNG 图片"
            >
              <Download className="size-3.5" />
              导出图
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => void openHistory()}
            >
              <History className="size-3.5" />
              历史版本
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="重载世界地图"
              disabled={loading || busy}
              onClick={() => void load()}
            >
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
            <Button
              type="button"
              variant={inspectorOpen ? "secondary" : "outline"}
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setInspectorOpen((prev) => !prev)}
              data-testid="toggle-map-inspector"
            >
              <Compass className="size-3.5" />
              {inspectorOpen ? "收起工坊" : "地图工坊"}
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={busy || loading}
              onClick={() => void handleSave()}
            >
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              保存地图
            </Button>
          </div>
        </div>

        {/* 二级条：子图钻取面包屑 + 视角切换 + 世界时间轴滑块 */}
        {(drillBreadcrumbs.length > 0 || maxTimelineChapter > 0 || calibrating || view === "geography") ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted/25 px-3 py-1.5 text-xs ring-1 ring-border/40" data-testid="world-map-context-bar">
            {view === "geography" ? (
              <div
                className="inline-flex shrink-0 items-center rounded-md bg-background/80 p-0.5 ring-1 ring-border/50"
                role="group"
                aria-label="地图视角切换"
                data-testid="world-map-perspective-toggle"
              >
                <button
                  type="button"
                  aria-pressed={perspectiveMode === "author"}
                  className={`rounded px-2 py-0.5 text-2xs font-medium transition-colors ${
                    perspectiveMode === "author"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  onClick={() => {
                    setPerspectiveMode("author");
                    void loadProjectionAtChapter(asOfChapter, "");
                  }}
                >
                  作者视角
                </button>
                <button
                  type="button"
                  aria-pressed={perspectiveMode === "pov"}
                  className={`rounded px-2 py-0.5 text-2xs font-medium transition-colors ${
                    perspectiveMode === "pov"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  onClick={() => {
                    setPerspectiveMode("pov");
                    void loadProjectionAtChapter(asOfChapter, trackedCharacter);
                  }}
                >
                  主角开荒视角
                </button>
              </div>
            ) : null}
            {drillBreadcrumbs.length > 0 ? (
              <nav className="flex items-center gap-1" aria-label="子地图层级" data-testid="world-map-breadcrumbs">
                <Layers className="size-3.5 text-primary/80" />
                <button
                  type="button"
                  className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  onClick={() => {
                    setDrillParentId(null);
                    setSelection(null);
                  }}
                >
                  世界总图
                </button>
                {drillBreadcrumbs.map((crumb, idx) => (
                  <span key={crumb.id} className="flex items-center gap-1">
                    <ChevronRight className="size-3 text-muted-foreground" />
                    <button
                      type="button"
                      className={`rounded px-1.5 py-0.5 ${
                        idx === drillBreadcrumbs.length - 1
                          ? "bg-primary/10 font-medium text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                      onClick={() => {
                        setDrillParentId(crumb.id);
                        setSelection(null);
                      }}
                    >
                      {crumb.name}
                    </button>
                  </span>
                ))}
              </nav>
            ) : null}

            {maxTimelineChapter > 0 ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden" data-testid="world-map-timeline-bar">
                <Clock className="size-3.5 shrink-0 text-primary/80" />
                <span className="shrink-0 whitespace-nowrap text-2xs font-medium tabular-nums text-foreground">
                  {asOfChapter === null ? `最新（至第 ${maxTimelineChapter} 章）` : `第 ${asOfChapter} 章`}
                </span>
                {projection?.currentCalendarLabel ? (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                    {projection.currentCalendarLabel}
                  </span>
                ) : null}
                <input
                  type="range"
                  aria-label="世界时间轴章节滑块"
                  min={1}
                  max={maxTimelineChapter}
                  value={asOfChapter ?? maxTimelineChapter}
                  onChange={(event) => {
                    const ch = Number(event.target.value);
                    const nextCh = ch >= maxTimelineChapter ? null : ch;
                    setAsOfChapter(nextCh);
                    void loadProjectionAtChapter(nextCh);
                  }}
                  className="h-1.5 min-w-[60px] flex-1 accent-primary"
                />
                {asOfChapter !== null ? (
                  <button
                    type="button"
                    className="shrink-0 rounded px-1.5 py-0.5 text-2xs text-primary hover:bg-primary/10"
                    onClick={() => {
                      setAsOfChapter(null);
                      void loadProjectionAtChapter(null);
                    }}
                  >
                    回到最新
                  </button>
                ) : null}
                {trackableCharacters.length > 0 && view === "geography" ? (
                  <select
                    aria-label="追踪角色轨迹"
                    value={trackedCharacter}
                    onChange={(event) => setTrackedCharacter(event.target.value)}
                    className="min-h-7 rounded border border-border/60 bg-background px-1.5 text-2xs"
                  >
                    <option value="">轨迹：无</option>
                    {trackableCharacters.map((name) => (
                      <option key={name} value={name}>轨迹：{name}</option>
                    ))}
                  </select>
                ) : null}
              </div>
            ) : null}

            {calibrating ? (
              <div className="flex items-center gap-2 rounded bg-amber-500/12 px-2 py-0.5 text-2xs text-amber-700 dark:text-amber-300" data-testid="scale-calibration-banner">
                <Ruler className="size-3.5" />
                <span>
                  {calibrationPoints.length === 0
                    ? "请点击画布选取第 1 个标定点"
                    : calibrationPoints.length === 1
                      ? "请点击画布选取第 2 个标定点"
                      : "已选两点，请输入真实距离并应用："}
                </span>
                {calibrationPoints.length === 2 ? (
                  <>
                    <Input
                      aria-label="两点真实距离"
                      type="number"
                      min={1}
                      value={calibrationDistanceInput}
                      onChange={(event) => setCalibrationDistanceInput(event.target.value)}
                      className="h-6 w-20 bg-background px-1.5 text-2xs tabular-nums"
                    />
                    <span>{map.scale.unit === "li" ? "里" : map.scale.unit === "day_walk" ? "日行" : "公里"}</span>
                    <Button type="button" size="sm" className="h-6 px-2 text-2xs" onClick={handleApplyCalibration}>
                      应用标尺
                    </Button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="rounded px-1 text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    setCalibrating(false);
                    setCalibrationPoints([]);
                  }}
                >
                  取消
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 常驻页内报错 / 2.5s 成功提示 */}
        {error ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-destructive/35 bg-destructive/[0.06] px-3 py-1.5 text-xs text-destructive"
            data-testid="world-map-error"
          >
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="flex-1">{error}</span>
            {conflictError ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-7 px-2 text-xs"
                onClick={() => void load()}
              >
                重新载入最新地图
              </Button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setError(null);
                setConflictError(false);
              }}
              aria-label="关闭提示"
              className="rounded p-0.5 hover:bg-destructive/10"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}
        {notice ? (
          <div className="rounded-md bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300" data-testid="world-map-notice">
            {notice}
          </div>
        ) : null}

        {/* 主画布 */}
        <div
          ref={canvasHostRef}
          className="nf-canvas-animated nf-world-map-flow relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted/20 ring-1 ring-border/50"
        >
          {/* 强制 ViewportPortal 底图层沉于连线与地点节点之下（React Flow 12 默认把 portal 挂在 viewport 末尾） */}
          <style>{`
            .nf-world-map-flow .react-flow__viewport-portal { z-index: 0 !important; pointer-events: none; }
            .nf-world-map-flow .react-flow__edges { z-index: 2 !important; }
            .nf-world-map-flow .react-flow__edgelabel-renderer { z-index: 3 !important; }
            .nf-world-map-flow .react-flow__nodes { z-index: 4 !important; }
          `}</style>
          {loading ? (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/60 text-xs text-muted-foreground backdrop-blur-[1px]" data-testid="world-map-loading">
              <Loader2 className="mr-2 size-4 animate-spin" />
              正在载入世界地图…
            </div>
          ) : null}
          <ReactFlow
            nodes={nodes}
            edges={derivedEdges}
            nodeTypes={worldMapNodeTypes}
            edgeTypes={worldMapEdgeTypes}
            onNodesChange={onNodesChange}
            onConnect={view === "geography" ? onConnect : undefined}
            onNodeDragStop={onNodeDragStop}
            onNodeClick={(_, node) => {
              setNodeContextMenu(null);
              setConfirmDeleteId(null);
              if (node.type === "location") {
                setSelection({ kind: "location", id: node.id });
                setInspectorOpen(true);
              } else if (node.type === "faction") {
                setSelection((current) =>
                  current?.kind === "faction" && current.id === node.id ? null : { kind: "faction", id: node.id },
                );
                setInspectorOpen(true);
              }
            }}
            onNodeContextMenu={(event, node) => {
              event.preventDefault();
              if (node.type !== "location" && node.type !== "faction") return;
              const hostRect = canvasHostRef.current?.getBoundingClientRect();
              const x = hostRect ? Math.min(Math.max(8, event.clientX - hostRect.left), Math.max(8, hostRect.width - 250)) : 16;
              const y = hostRect ? Math.min(Math.max(8, event.clientY - hostRect.top), Math.max(8, hostRect.height - 260)) : 16;
              setBindQuery("");
              setNodeContextMenu({ nodeId: node.id, kind: node.type, x, y });
              void loadBindableEntries();
            }}
            onNodeDoubleClick={(_, node) => {
              if (view === "geography" && node.type === "location") {
                setDrillParentId(node.id);
                setSelection(null);
                clearRouteHighlight();
              }
            }}
            onEdgeClick={(_, edge) => {
              if (view !== "geography") return;
              setNodeContextMenu(null);
              setConfirmDeleteId(null);
              setSelection({ kind: "edge", id: edge.id });
              setInspectorOpen(true);
            }}
            onPaneClick={(event) => {
              setNodeContextMenu(null);
              if (calibrating && view === "geography") {
                const pos = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
                setCalibrationPoints((prev) => (prev.length >= 2 ? [pos] : [...prev, pos]));
                return;
              }
              if (view === "geography" && activeTool === "select") {
                const world = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
                const hit = hitTestAnnotation(annotations, world.x, world.y, 12);
                setSelectedAnnotationId(hit ? hit.id : null);
              }
              setSelection(null);
              setConfirmDeleteId(null);
              clearRouteHighlight();
            }}
            onInit={() => {
              if (view === "geography" && basemap.mode !== "free") {
                fitBasemapViewport(0);
              }
            }}
            onMoveEnd={(_, viewport) => {
              if (viewport && typeof viewport.zoom === "number" && Number.isFinite(viewport.zoom)) {
                setViewportZoom(viewport.zoom);
              }
            }}
            nodesDraggable={view === "geography" && !calibrating && activeTool === "select"}
            nodesConnectable={view === "geography" && !calibrating && activeTool === "select"}
            panOnDrag={activeTool === "select"}
            deleteKeyCode={null}
            colorMode={colorMode}
            fitView={view !== "geography" || basemap.mode === "free"}
            fitViewOptions={{ padding: 0.2, maxZoom: 1.05 }}
            minZoom={0.2}
            maxZoom={basemap.mode === "earth" && basemap.earthTiles?.enabled ? Math.min(32, Math.max(4, 2 ** Math.min(5, (basemap.earthTiles.maxZoom ?? 12) - 4))) : 4}
          >
            {view === "geography" ? (
              <ViewportPortal>
                <WorldMapBasemapLayer
                  bookId={bookId}
                  basemap={basemap}
                  map={map}
                  colorMode={colorMode}
                  insideSubmap={drillParentId !== null}
                  calibrationPoints={calibrationPoints}
                  activeTrackPoints={activeTrackPoints}
                  draftAnnotation={draftAnnotation}
                  selectedAnnotationId={selectedAnnotationId}
                  viewportZoom={viewportZoom}
                  onTileFallbackNotice={(msg) => flashNotice(msg)}
                />
                <WorldMapFogLayer
                  width={activeFrameDimensions.width}
                  height={activeFrameDimensions.height}
                  active={perspectiveMode === "pov"}
                  locations={visibleLocations}
                  disclosureByLocationId={activeDisclosureByLocationId}
                />
              </ViewportPortal>
            ) : null}
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} />
            <Controls showInteractive={false} position="bottom-right" />
          </ReactFlow>

          {/* 右键节点快速绑定设定条目菜单 */}
          {nodeContextMenu ? (() => {
            const targetLoc = nodeContextMenu.kind === "location"
              ? map.locations.find((l) => l.id === nodeContextMenu.nodeId)
              : undefined;
            const targetFac = nodeContextMenu.kind === "faction"
              ? map.factions.find((f) => f.id === nodeContextMenu.nodeId)
              : undefined;
            const currentEntryId = targetLoc?.jingweiEntryId ?? targetFac?.jingweiEntryId;
            const targetName = targetLoc?.name ?? targetFac?.name ?? "节点";
            const q = bindQuery.trim().toLowerCase();
            const candidates = bindableEntries
              .filter((e) => !q || e.title.toLowerCase().includes(q) || e.category.toLowerCase().includes(q))
              .slice(0, 12);
            return (
              <div
                style={{ left: nodeContextMenu.x, top: nodeContextMenu.y }}
                className="absolute z-40 w-60 rounded-lg border border-border bg-popover p-2 text-xs shadow-lg"
                data-testid="world-map-node-context-menu"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="truncate font-semibold text-foreground">{targetName}</span>
                  <button
                    type="button"
                    onClick={() => setNodeContextMenu(null)}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label="关闭菜单"
                  >
                    <X className="size-3" />
                  </button>
                </div>
                {currentEntryId && onOpenEntry ? (
                  <button
                    type="button"
                    className="mb-1 flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-primary hover:bg-primary/10"
                    onClick={() => {
                      onOpenEntry(currentEntryId, targetName);
                      setNodeContextMenu(null);
                    }}
                  >
                    <ExternalLink className="size-3 shrink-0" />
                    <span>打开已关联设定卡</span>
                  </button>
                ) : null}
                {currentEntryId ? (
                  <button
                    type="button"
                    className="mb-1.5 flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => handleBindNodeToEntry(nodeContextMenu.nodeId, nodeContextMenu.kind, undefined)}
                  >
                    <X className="size-3 shrink-0" />
                    <span>解除当前关联</span>
                  </button>
                ) : null}
                <div className="border-t border-border/60 pt-1.5">
                  <p className="mb-1 text-2xs text-muted-foreground">右键绑定设定条目：</p>
                  <Input
                    value={bindQuery}
                    onChange={(e) => setBindQuery(e.target.value)}
                    placeholder="搜索地点/势力/角色…"
                    className="mb-1.5 h-6 text-2xs"
                  />
                  <div className="max-h-36 space-y-0.5 overflow-y-auto">
                    {candidates.length === 0 ? (
                      <p className="px-1.5 py-2 text-center text-2xs text-muted-foreground">暂无可绑定条目</p>
                    ) : (
                      candidates.map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => handleBindNodeToEntry(nodeContextMenu.nodeId, nodeContextMenu.kind, entry.id, entry.title)}
                          className={`flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left transition-colors hover:bg-muted ${
                            currentEntryId === entry.id ? "bg-primary/10 font-medium text-primary" : "text-foreground"
                          }`}
                        >
                          <span className="truncate">{entry.title}</span>
                          {entry.category ? (
                            <span className="shrink-0 text-2xs text-muted-foreground">{entry.category}</span>
                          ) : null}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              </div>
            );
          })() : null}

          {/* 51mazi 风格悬浮绘图工具条（仅地理视图展示，居中悬浮不遮边） */}
          {view === "geography" ? (
            <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center px-3">
              <MapDrawingToolbar
                activeTool={activeTool}
                onToolChange={(tool) => {
                  setActiveTool(tool);
                  setPendingTextAnchor(null);
                  if (tool !== "select") setSelectedAnnotationId(null);
                }}
                color={drawColor}
                onColorChange={setDrawColor}
                strokeSize={strokeSize}
                onStrokeSizeChange={setStrokeSize}
                shapeType={shapeType}
                onShapeTypeChange={setShapeType}
                stampKind={stampKind}
                onStampKindChange={setStampKind}
                stampScale={stampScale}
                onStampScaleChange={setStampScale}
                textStyle={textStyle}
                onTextStyleChange={setTextStyle}
                canUndo={undoStack.length > 0}
                canRedo={redoStack.length > 0}
                onUndo={handleUndoAnnotation}
                onRedo={handleRedoAnnotation}
                annotationCount={annotations.length}
                onClearAnnotations={handleClearAnnotations}
              />
            </div>
          ) : null}

          {/* 绘图模式透明指针捕获层（压感笔触 / roughjs 图形 / 矢量图章落印 / 舆图文字 / 橡皮擦） */}
          {view === "geography" && activeTool !== "select" && !calibrating ? (
            <div
              className={`absolute inset-0 z-10 ${
                activeTool === "eraser"
                  ? "cursor-cell"
                  : activeTool === "text"
                    ? "cursor-text"
                    : "cursor-crosshair"
              }`}
              data-testid="map-drawing-overlay"
              onPointerDown={handleDrawingPointerDown}
              onPointerMove={handleDrawingPointerMove}
              onPointerUp={handleDrawingPointerUp}
              onPointerCancel={handleDrawingPointerUp}
            />
          ) : null}

          {/* 舆图文字内联落字输入框 */}
          {pendingTextAnchor ? (
            <div
              className="absolute z-30 flex items-center gap-1 rounded-lg border border-primary/50 bg-background/96 p-1.5 shadow-lg backdrop-blur-md"
              style={{
                left: Math.max(12, pendingTextAnchor.clientX - 10),
                top: Math.max(56, pendingTextAnchor.clientY - 18),
              }}
              data-testid="map-text-input-popover"
            >
              <Input
                autoFocus
                aria-label="舆图文字标注"
                placeholder="输入大洲、海域或山脉名…"
                value={pendingTextValue}
                onChange={(e) => setPendingTextValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    confirmPendingText();
                  } else if (e.key === "Escape") {
                    setPendingTextAnchor(null);
                  }
                }}
                className="h-7 w-44 text-xs"
              />
              <Button type="button" size="sm" className="h-7 px-2 text-xs" onClick={confirmPendingText}>
                落字
              </Button>
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-foreground"
                onClick={() => setPendingTextAnchor(null)}
                aria-label="取消落字"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : null}

          {/* 选中某处手绘标注时的快捷删除胶囊 */}
          {view === "geography" && selectedAnnotationId && activeTool === "select" ? (
            <div className="absolute bottom-3 left-3 z-20 flex items-center gap-2 rounded-lg border border-border/70 bg-background/94 px-2.5 py-1 text-xs shadow-md backdrop-blur-md">
              <span className="text-muted-foreground">已选中 1 处手绘/图章标注</span>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-6 px-2 text-2xs"
                onClick={() => {
                  const delId = selectedAnnotationId;
                  commitAnnotations((prev) => prev.filter((item) => item.id !== delId));
                  setSelectedAnnotationId(null);
                }}
              >
                删除 (Del)
              </Button>
            </div>
          ) : null}

          {!loading && view === "geography" && visibleLocations.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-xs text-muted-foreground" data-testid="world-map-empty">
              {drillParentId
                ? "该地点内部还没有子地点，可在右侧直接新建内部房间、峰脉或街区。"
                : "地图上还没有地点。可在右侧搜地球城市/直接新建，或点顶部「一键排图」「从经纬同步」。"}
            </div>
          ) : null}
          {!loading && view === "factions" && map.factions.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-xs text-muted-foreground" data-testid="world-factions-empty">
              还没有势力领地数据。可在经纬中建立势力条目后点击「从经纬同步」。
            </div>
          ) : null}
        </div>
      </div>

      {/* 右侧工坊检查器：宽屏停靠右侧，三栏窄屏悬浮抽屉不挤压地图 */}
      {inspectorOpen ? (
        <aside
          className={
            isCompactHost
              ? "nf-inspector-slide-in absolute bottom-2 right-2 top-12 z-30 w-[300px] max-w-[calc(100%-16px)] space-y-3.5 overflow-y-auto rounded-xl bg-background/96 p-3 text-xs shadow-xl ring-1 ring-border/70 backdrop-blur-md"
              : "nf-inspector-slide-in relative w-[300px] shrink-0 space-y-3.5 overflow-y-auto rounded-lg bg-muted/25 p-3 text-xs ring-1 ring-border/50"
          }
          data-testid="world-map-inspector"
        >
          <button
            type="button"
            aria-label="收起检查器"
            className="absolute right-2 top-2 rounded p-1 text-muted-foreground hover:bg-muted"
            onClick={() => setInspectorOpen(false)}
          >
            <X className="size-3.5" />
          </button>

          {/* 1. 选中对象编辑 / 新增地点 */}
          {selectedLocation ? (
            <section className="space-y-2.5 pr-5" data-testid="inspector-location">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-foreground">地点属性</div>
                {selectedLocation.provenance?.status === "needs-review" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-2xs"
                    data-testid="confirm-map-location"
                    onClick={() => {
                      mutateMap((current) => ({
                        ...current,
                        locations: current.locations.map((loc) =>
                          loc.id === selectedLocation.id
                            ? { ...loc, provenance: { source: "author", status: "confirmed" } }
                            : loc,
                        ),
                      }));
                      flashNotice(`已确认地点「${selectedLocation.name}」并锁定坐标`);
                    }}
                  >
                    确认此地点
                  </Button>
                ) : null}
              </div>
              <div className="space-y-1">
                <label className="text-2xs text-muted-foreground">名称</label>
                <Input
                  aria-label="地点名称"
                  value={selectedLocation.name}
                  onChange={(event) =>
                    mutateMap((current) => ({
                      ...current,
                      locations: current.locations.map((loc) =>
                        loc.id === selectedLocation.id ? { ...loc, name: event.target.value } : loc,
                      ),
                    }))
                  }
                  className="h-8 text-xs"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="text-2xs text-muted-foreground">类型</label>
                  <select
                    aria-label="地点类型"
                    value={selectedLocation.kind}
                    onChange={(event) =>
                      mutateMap((current) => ({
                        ...current,
                        locations: current.locations.map((loc) =>
                          loc.id === selectedLocation.id
                            ? { ...loc, kind: event.target.value as WorldLocationKind }
                            : loc,
                        ),
                      }))
                    }
                    className={`${selectClass} w-full`}
                  >
                    {Object.entries(LOCATION_KIND_META).map(([value, meta]) => (
                      <option key={value} value={value}>{meta.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-2xs text-muted-foreground">所属势力</label>
                  <select
                    aria-label="所属势力"
                    value={selectedLocation.factionId ?? ""}
                    onChange={(event) =>
                      mutateMap((current) => ({
                        ...current,
                        locations: current.locations.map((loc) =>
                          loc.id === selectedLocation.id
                            ? { ...loc, factionId: event.target.value || undefined }
                            : loc,
                        ),
                      }))
                    }
                    className={`${selectClass} w-full`}
                  >
                    <option value="">无归属</option>
                    {map.factions.map((fac) => (
                      <option key={fac.id} value={fac.id}>{fac.name}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-2xs text-muted-foreground">上级包含地点（子地图归属）</label>
                <select
                  aria-label="上级包含地点"
                  value={selectedLocation.parentLocationId ?? ""}
                  onChange={(event) =>
                    mutateMap((current) => ({
                      ...current,
                      locations: current.locations.map((loc) =>
                        loc.id === selectedLocation.id
                          ? { ...loc, parentLocationId: event.target.value || undefined }
                          : loc,
                      ),
                    }))
                  }
                  className={`${selectClass} w-full`}
                >
                  <option value="">顶层世界地图</option>
                  {map.locations
                    .filter((loc) => loc.id !== selectedLocation.id && loc.parentLocationId !== selectedLocation.id)
                    .map((loc) => (
                      <option key={loc.id} value={loc.id}>{loc.name}</option>
                    ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-2xs text-muted-foreground">地点简介</label>
                <Textarea
                  value={selectedLocation.summary ?? ""}
                  onChange={(event) =>
                    mutateMap((current) => ({
                      ...current,
                      locations: current.locations.map((loc) =>
                        loc.id === selectedLocation.id ? { ...loc, summary: event.target.value } : loc,
                      ),
                    }))
                  }
                  className="min-h-16 text-xs"
                  placeholder="地貌格局、标志建筑、气氛……"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8 gap-1 text-xs"
                  onClick={() => {
                    setDrillParentId(selectedLocation.id);
                    setSelection(null);
                  }}
                >
                  <Layers className="size-3.5" />
                  进入子图（{childCountByLocationId.get(selectedLocation.id) ?? 0}）
                </Button>
                {selectedLocation.jingweiEntryId && onOpenEntry ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-8 text-xs"
                    onClick={() => onOpenEntry(selectedLocation.jingweiEntryId!, selectedLocation.name)}
                  >
                    打开设定详情
                  </Button>
                ) : null}
                {confirmDeleteId === selectedLocation.id ? (
                  <span className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className="min-h-8 text-xs"
                      onClick={() => handleDeleteLocation(selectedLocation.id)}
                    >
                      确认移除
                    </Button>
                    <Button type="button" variant="ghost" size="sm" className="min-h-8 text-xs" onClick={() => setConfirmDeleteId(null)}>
                      取消
                    </Button>
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-8 gap-1 text-xs text-muted-foreground hover:text-destructive"
                    onClick={() => setConfirmDeleteId(selectedLocation.id)}
                  >
                    <Trash2 className="size-3.5" />
                    移出地图
                  </Button>
                )}
              </div>
            </section>
          ) : selectedEdge ? (
            <section className="space-y-2.5 pr-5" data-testid="inspector-edge">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <Route className="size-3.5 text-primary/80" />
                路径属性
              </div>
              <p className="text-2xs text-muted-foreground">
                {locationById.get(selectedEdge.fromLocationId)?.name ?? selectedEdge.fromLocationId}
                {selectedEdge.bidirectional ? " ⇄ " : " → "}
                {locationById.get(selectedEdge.toLocationId)?.name ?? selectedEdge.toLocationId}
              </p>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="text-2xs text-muted-foreground">地形/通道</label>
                  <select
                    aria-label="路径地形"
                    value={selectedEdge.terrain}
                    onChange={(event) =>
                      mutateMap((current) => ({
                        ...current,
                        edges: current.edges.map((edge) =>
                          edge.id === selectedEdge.id
                            ? { ...edge, terrain: event.target.value as WorldRouteTerrain }
                            : edge,
                        ),
                      }))
                    }
                    className={`${selectClass} w-full`}
                  >
                    {Object.entries(TERRAIN_META).map(([value, meta]) => (
                      <option key={value} value={value}>{meta.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-2xs text-muted-foreground">距离（{map.scale.unit}）</label>
                  <Input
                    type="number"
                    min={1}
                    aria-label="路径距离"
                    value={selectedEdge.distance}
                    onChange={(event) => {
                      const nextVal = Number(event.target.value);
                      if (!Number.isFinite(nextVal) || nextVal <= 0) return;
                      mutateMap((current) => ({
                        ...current,
                        edges: current.edges.map((edge) =>
                          edge.id === selectedEdge.id ? { ...edge, distance: nextVal } : edge,
                        ),
                      }));
                    }}
                    className="h-8 text-xs tabular-nums"
                  />
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-2xs text-muted-foreground">路径标签</label>
                <Input
                  value={selectedEdge.label ?? ""}
                  onChange={(event) =>
                    mutateMap((current) => ({
                      ...current,
                      edges: current.edges.map((edge) =>
                        edge.id === selectedEdge.id ? { ...edge, label: event.target.value || undefined } : edge,
                      ),
                    }))
                  }
                  placeholder="例如：官道、北境传送阵"
                  className="h-8 text-xs"
                />
              </div>
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={selectedEdge.bidirectional}
                  onChange={(event) =>
                    mutateMap((current) => ({
                      ...current,
                      edges: current.edges.map((edge) =>
                        edge.id === selectedEdge.id ? { ...edge, bidirectional: event.target.checked } : edge,
                      ),
                    }))
                  }
                />
                双向可通行
              </label>
              {confirmDeleteId === selectedEdge.id ? (
                <div className="flex items-center gap-1">
                  <Button type="button" variant="destructive" size="sm" className="min-h-8 text-xs" onClick={() => handleDeleteEdge(selectedEdge.id)}>
                    确认删除路线
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="min-h-8 text-xs" onClick={() => setConfirmDeleteId(null)}>
                    取消
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-8 gap-1 text-xs text-muted-foreground hover:text-destructive"
                  onClick={() => setConfirmDeleteId(selectedEdge.id)}
                >
                  <Trash2 className="size-3.5" />
                  删除路线
                </Button>
              )}
            </section>
          ) : selectedFaction ? (
            <section className="space-y-2.5 pr-5" data-testid="inspector-faction">
              <div className="flex items-center gap-2 font-medium text-foreground">
                <span className="size-2.5 rounded-full" style={{ background: resolveFactionColor(selectedFaction) }} />
                {selectedFaction.name}
              </div>
              {selectedFaction.summary ? (
                <p className="text-xs leading-relaxed text-muted-foreground">{selectedFaction.summary}</p>
              ) : null}
              <div className="text-2xs text-muted-foreground tabular-nums">
                掌控 {selectedFaction.controlledLocationIds.length} 处登记据点
                {selectedFaction.capitalLocationId
                  ? ` · 首府：${locationById.get(selectedFaction.capitalLocationId)?.name ?? selectedFaction.capitalLocationId}`
                  : ""}
              </div>
              {(selectedFaction.relations ?? []).length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {(selectedFaction.relations ?? []).map((rel, idx) => (
                    <Badge key={`${rel.targetFactionId}-${idx}`} variant="outline" className="text-2xs font-normal">
                      {FACTION_STANCE_META[rel.stance]?.label ?? rel.stance} → {factionById.get(rel.targetFactionId)?.name ?? rel.targetFactionId}
                    </Badge>
                  ))}
                </div>
              ) : null}
              {selectedFaction.jingweiEntryId && onOpenEntry ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8 text-xs"
                  onClick={() => onOpenEntry(selectedFaction.jingweiEntryId!, selectedFaction.name)}
                >
                  打开势力设定
                </Button>
              ) : null}
            </section>
          ) : (
            <section className="space-y-2 pr-5" data-testid="inspector-add-location">
              <div className="font-medium text-foreground">新增地点</div>
              <Input
                aria-label="新地点名称"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddLocation();
                  }
                }}
                placeholder="例如：青云宗山门"
                className="h-8 text-xs"
              />
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="新地点类型"
                  value={newKind}
                  onChange={(event) => setNewKind(event.target.value as WorldLocationKind)}
                  className={`${selectClass} flex-1`}
                >
                  {Object.entries(LOCATION_KIND_META).map(([value, meta]) => (
                    <option key={value} value={value}>{meta.label}</option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8 gap-1 text-xs"
                  disabled={!newName.trim()}
                  onClick={handleAddLocation}
                >
                  <Plus className="size-3.5" />
                  添加
                </Button>
              </div>
              <p className="text-2xs leading-relaxed text-muted-foreground">
                拖动节点即可排布世界格局，双击节点进入内部子图，从底部拖向另一节点顶部即可新建路径。
              </p>

              {/* 底图工坊：地球城市快搜 / 架空大陆参数 / 自定义底图上传与定标尺 */}
              <div className="space-y-2 border-t border-border/50 pt-2.5" data-testid="inspector-basemap-studio">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">底图与画风</span>
                  <select
                    aria-label="舆图画风"
                    value={basemap.style}
                    onChange={(event) => updateBasemap({ style: event.target.value as WorldMapVisualStyle })}
                    className="min-h-7 rounded border border-border/70 bg-background px-1.5 text-2xs"
                  >
                    {Object.entries(VISUAL_STYLE_META).map(([key, meta]) => (
                      <option key={key} value={key}>{meta.label}</option>
                    ))}
                  </select>
                </div>

                {basemap.mode === "earth" ? (
                  <div className="space-y-1.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted-foreground" />
                      <Input
                        aria-label="搜索地球城市落点"
                        value={cityQuery}
                        onChange={(event) => setCityQuery(event.target.value)}
                        placeholder="搜城市一键落点（如 北京 / 长安 / 东京）"
                        className="h-8 pl-7 text-xs"
                      />
                    </div>
                    {citySearchResults.length > 0 ? (
                      <ul className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border/50 bg-background p-1" data-testid="earth-city-results">
                        {citySearchResults.map((city) => (
                          <li key={`${city.country}-${city.name}`}>
                            <button
                              type="button"
                              className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-2xs hover:bg-muted"
                              onClick={() => handleAddEarthCity(city)}
                            >
                              <span className="font-medium text-foreground">{city.name}</span>
                              <span className="text-muted-foreground">{city.country} · {city.region}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="space-y-1.5 rounded-md border border-border/50 bg-background/70 p-2 text-2xs">
                      <label className="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground">
                        <span>启用在线 HTTPS 瓦片叠加</span>
                        <input
                          type="checkbox"
                          aria-label="启用在线瓦片"
                          checked={Boolean(basemap.earthTiles?.enabled)}
                          onChange={(event) => {
                            const enabled = event.target.checked;
                            updateBasemap({
                              earthTiles: {
                                enabled,
                                urlTemplate: basemap.earthTiles?.urlTemplate || "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
                                attribution: basemap.earthTiles?.attribution || "© OpenStreetMap contributors",
                                maxZoom: basemap.earthTiles?.maxZoom ?? 12,
                              },
                            });
                          }}
                        />
                      </label>
                      <p className="text-2xs leading-snug text-muted-foreground">
                        离线时使用内置 Natural Earth 110m/50m 矢量底图（不含城市级街道）；开启在线瓦片会产生外部网络请求并自动做等距圆柱重投影对齐，请自备合规瓦片模板并保留署名。
                      </p>
                      {basemap.earthTiles?.enabled ? (
                        <div className="space-y-1.5 pt-1">
                          <Input
                            aria-label="瓦片 URL 模板"
                            value={basemap.earthTiles.urlTemplate}
                            onChange={(event) =>
                              updateBasemap({
                                earthTiles: {
                                  ...basemap.earthTiles!,
                                  urlTemplate: event.target.value,
                                },
                              })
                            }
                            placeholder="https://example.com/{z}/{x}/{y}.png"
                            className="h-7 text-2xs"
                          />
                          <Input
                            aria-label="瓦片版权署名"
                            value={basemap.earthTiles.attribution}
                            onChange={(event) =>
                              updateBasemap({
                                earthTiles: {
                                  ...basemap.earthTiles!,
                                  attribution: event.target.value,
                                },
                              })
                            }
                            placeholder="© 瓦片数据提供方署名"
                            className="h-7 text-2xs"
                          />
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {basemap.mode === "fantasy" ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label="大陆形制"
                        value={basemap.fantasyPreset}
                        onChange={(event) => updateBasemap({ fantasyPreset: event.target.value as FantasyLandformPreset })}
                        className={`${selectClass} flex-1`}
                      >
                        {Object.entries(FANTASY_PRESET_META).map(([key, meta]) => (
                          <option key={key} value={key}>{meta.label}</option>
                        ))}
                      </select>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-8 gap-1 text-xs"
                        onClick={() => updateBasemap({ fantasySeed: ((basemap.fantasySeed * 1103515245 + 12345) & 0x7fffffff) || 1 })}
                        title="换一颗确定性地形种子重新生成大陆"
                        data-testid="fantasy-reroll-seed"
                      >
                        <Dice5 className="size-3.5" />
                        换一片大陆
                      </Button>
                    </div>
                    <label className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                      <span>海平面</span>
                      <input
                        type="range"
                        aria-label="海平面高度"
                        min={0.3}
                        max={0.65}
                        step={0.01}
                        value={basemap.seaLevel}
                        onChange={(event) => updateBasemap({ seaLevel: Number(event.target.value) })}
                        className="h-1.5 w-32 accent-primary"
                      />
                      <span className="tabular-nums">{Math.round(basemap.seaLevel * 100)}%</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-2xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={basemap.showFactionTerritories}
                        onChange={(event) => updateBasemap({ showFactionTerritories: event.target.checked })}
                      />
                      在陆地上自动染色势力疆域
                    </label>
                  </div>
                ) : null}

                {basemap.mode === "custom-image" ? (
                  <div className="space-y-1.5">
                    <input
                      ref={basemapUploadInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="hidden"
                      onChange={(event) => void handleBasemapFileUpload(event)}
                      data-testid="basemap-upload-input"
                    />
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-8 flex-1 gap-1 text-xs"
                        disabled={busy}
                        onClick={() => basemapUploadInputRef.current?.click()}
                      >
                        <ImagePlus className="size-3.5" />
                        {basemap.customImageFile ? "更换底图" : "上传底图（PNG/JPG/WebP）"}
                      </Button>
                      <Button
                        type="button"
                        variant={calibrating ? "default" : "outline"}
                        size="sm"
                        className="min-h-8 gap-1 text-xs"
                        onClick={() => {
                          setCalibrating((prev) => !prev);
                          setCalibrationPoints([]);
                        }}
                        data-testid="world-map-calibrate-scale"
                      >
                        <Ruler className="size-3.5" />
                        定标尺
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            </section>
          )}

          {/* 2. 两地寻路测距 */}
          <section className="space-y-2 border-t border-border/50 pt-3" data-testid="route-query-panel">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Compass className="size-3.5 text-primary/80" />
              两地寻路测距
            </div>
            {dirty ? (
              <p className="rounded bg-amber-500/10 px-2 py-1 text-2xs text-amber-700 dark:text-amber-300" data-testid="world-map-dirty-query-hint">
                当前有未保存修改；寻路测距与空间体检基于已保存版本，请先保存再测算。
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-1.5">
              <select aria-label="起点" value={routeFrom} onChange={(event) => setRouteFrom(event.target.value)} className={selectClass}>
                <option value="">选择起点…</option>
                {map.locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>{loc.name}</option>
                ))}
              </select>
              <select aria-label="终点" value={routeTo} onChange={(event) => setRouteTo(event.target.value)} className={selectClass}>
                <option value="">选择终点…</option>
                {map.locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>{loc.name}</option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-1.5">
              <select
                aria-label="出行方式"
                value={routeMode}
                onChange={(event) => setRouteMode(event.target.value as TravelMode)}
                className={`${selectClass} flex-1`}
              >
                {Object.entries(TRAVEL_MODE_META).map(([value, meta]) => (
                  <option key={value} value={value}>{meta.label}</option>
                ))}
              </select>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 text-xs"
                disabled={routeBusy || !routeFrom || !routeTo || routeFrom === routeTo}
                onClick={() => void handleQueryRoute()}
              >
                {routeBusy ? <Loader2 className="mr-1 size-3 animate-spin" /> : null}
                测算路线
              </Button>
            </div>
            {routeError ? (
              <p className="text-xs text-destructive" role="alert">{routeError}</p>
            ) : null}
            {routeResult ? (
              <div className="space-y-1.5 rounded-md bg-primary/[0.05] p-2.5 ring-1 ring-primary/20" data-testid="route-query-result">
                {routeResult.reachable ? (
                  <>
                    <div className="flex items-center justify-between text-2xs text-muted-foreground">
                      <span>
                        总距离{" "}
                        <strong className="font-medium text-foreground tabular-nums" data-testid="route-total-distance">
                          {formatDistanceValue(routeResult.totalDistance, map.scale.unit)}
                        </strong>
                      </span>
                      <span>
                        总耗时{" "}
                        <strong className="font-medium text-foreground tabular-nums" data-testid="route-total-duration">
                          {routeResult.formattedDuration || formatDurationHours(routeResult.totalHours)}
                        </strong>
                      </span>
                    </div>
                    <ol className="space-y-1">
                      {routeResult.legs.map((leg, index) => (
                        <li key={leg.edgeId} className="text-2xs leading-relaxed text-foreground/90">
                          <span className="tabular-nums text-muted-foreground">{index + 1}.</span>{" "}
                          {locationById.get(leg.from)?.name ?? leg.from} → {locationById.get(leg.to)?.name ?? leg.to}
                          <span className="tabular-nums text-muted-foreground">
                            {" · "}
                            {TERRAIN_META[leg.terrain as WorldRouteTerrain]?.label ?? leg.terrain}
                            {" · "}
                            {formatDurationHours(leg.hours)}
                          </span>
                        </li>
                      ))}
                    </ol>
                    <button
                      type="button"
                      className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      onClick={clearRouteHighlight}
                    >
                      清除路径高亮
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    {routeResult.blockedNotes.length > 0
                      ? routeResult.blockedNotes.join("；")
                      : "两地之间暂无可通行路线。"}
                  </p>
                )}
              </div>
            ) : null}
          </section>

          {/* 3. 空间一致性体检 */}
          <section className="space-y-2 border-t border-border/50 pt-3" data-testid="continuity-panel">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldCheck className="size-3.5 text-primary/80" />
                空间一致性体检
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 text-xs"
                disabled={continuityBusy}
                onClick={() => void handleContinuityCheck()}
              >
                {continuityBusy ? <Loader2 className="mr-1 size-3 animate-spin" /> : null}
                开始体检
              </Button>
            </div>
            {continuity ? (
              <div className="space-y-1.5" data-testid="continuity-result">
                <p className="text-2xs text-muted-foreground tabular-nums">
                  已检查 {continuity.checkedCharacters.length} 名角色 · {continuity.checkedPairs} 段跨章移动
                </p>
                {continuity.issues.length === 0 ? (
                  <p className="rounded-md bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
                    未发现瞬移或不可达空间矛盾。
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {continuity.issues.map((issue, index) => (
                      <li
                        key={`${issue.characterName}-${issue.fromChapter}-${issue.toChapter}-${index}`}
                        className="rounded-md bg-amber-500/10 px-2.5 py-2 text-xs ring-1 ring-amber-500/25"
                        data-testid="continuity-issue"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-medium text-amber-700 dark:text-amber-300">
                            {ISSUE_KIND_LABEL[issue.kind] ?? issue.kind}
                          </span>
                          <span className="text-2xs text-muted-foreground tabular-nums">
                            第 {issue.fromChapter}→{issue.toChapter} 章
                          </span>
                        </div>
                        <p className="mt-1 leading-relaxed text-foreground/90">{issue.detail}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </section>
        </aside>
      ) : null}

      {/* 历史快照抽屉（Sheet + Inline Confirm，不用 window.confirm） */}
      <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent className="w-[min(28rem,94vw)] overflow-y-auto sm:max-w-none" data-testid="map-history-drawer">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2 text-base">
              <History className="size-4" />
              世界地图历史快照
            </SheetTitle>
            <SheetDescription>
              每次保存都会自动留存旧版快照，可随时一键回退。
              {dirty ? " 注意：当前画布有未保存修改，恢复历史快照将会覆盖它们。" : ""}
            </SheetDescription>
          </SheetHeader>
          <div className="mt-3 space-y-2 pb-6">
            {historyBusy ? (
              <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在读取历史快照…
              </div>
            ) : history.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">暂无历史快照。</p>
            ) : (
              history.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 rounded-md bg-muted/35 px-3 py-2 text-xs ring-1 ring-border/50"
                  data-testid={`map-history-row-${item.id}`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium tabular-nums">{formatHistoryStamp(item.savedAt)}</p>
                    <p className="text-2xs text-muted-foreground tabular-nums">
                      {item.locationCount} 地点 · {item.edgeCount} 路线 · {item.factionCount} 势力
                    </p>
                  </div>
                  {confirmRestoreId === item.id ? (
                    <span className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="min-h-8 gap-1 text-xs"
                        disabled={historyBusy}
                        onClick={() => void handleRestore(item.id)}
                      >
                        <RotateCcw className="size-3" />
                        {dirty ? "覆盖未保存并恢复" : "确认恢复"}
                      </Button>
                      <Button type="button" variant="ghost" size="sm" className="min-h-8 text-xs" onClick={() => setConfirmRestoreId(null)}>
                        取消
                      </Button>
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-8 text-xs"
                      onClick={() => setConfirmRestoreId(item.id)}
                    >
                      恢复此版
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>
        </SheetContent>
      </Sheet>

      <WorldMapVersionsDrawer
        open={versionsDrawerOpen}
        onOpenChange={setVersionsDrawerOpen}
        bookId={bookId}
        scopeKey={drillParentId ?? "root"}
        scopeName={drillParentId ? (locationById.get(drillParentId)?.name ?? drillParentId) : "世界顶层"}
        scopeLocations={map.locations.filter((loc) => (drillParentId ? loc.parentLocationId === drillParentId : !loc.parentLocationId))}
        layer={map.layers?.[drillParentId ?? "root"]}
        onActivateVersion={(scopeKey, ver) => {
          mutateMap((current) => {
            const existingLayer = current.layers?.[scopeKey] ?? { versions: [] };
            const nextLayers = {
              ...(current.layers ?? {}),
              [scopeKey]: { ...existingLayer, activeVersionId: ver.versionId },
            };
            if (scopeKey === "root") {
              const bm = current.basemap ?? createClientDefaultBasemap();
              return {
                ...current,
                layers: nextLayers,
                basemap: { ...bm, mode: "custom-image", customImageAssetId: ver.assetId },
              };
            }
            return {
              ...current,
              layers: nextLayers,
              locations: current.locations.map((loc) => {
                if (loc.id !== scopeKey) return loc;
                const sub = loc.submap ?? { frameWidth: 1_000, frameHeight: 700 };
                const bm = sub.basemap ?? createClientDefaultBasemap();
                return {
                  ...loc,
                  submap: {
                    ...sub,
                    basemap: { ...bm, mode: "custom-image", customImageAssetId: ver.assetId, worldWidth: sub.frameWidth, worldHeight: sub.frameHeight },
                  },
                };
              }),
            };
          });
          flashNotice(`已切换底图版本「${ver.label}」（图钉按相对坐标自动对齐，记得点击保存）`);
        }}
        onAddGeneratedVersion={(scopeKey, ver) => {
          mutateMap((current) => {
            const existingLayer = current.layers?.[scopeKey] ?? { versions: [] };
            const nextLayers = {
              ...(current.layers ?? {}),
              [scopeKey]: {
                activeVersionId: ver.versionId,
                versions: [ver, ...existingLayer.versions].slice(0, 60),
              },
            };
            if (scopeKey === "root") {
              const bm = current.basemap ?? createClientDefaultBasemap();
              return {
                ...current,
                layers: nextLayers,
                basemap: { ...bm, mode: "custom-image", customImageAssetId: ver.assetId },
              };
            }
            return {
              ...current,
              layers: nextLayers,
              locations: current.locations.map((loc) => {
                if (loc.id !== scopeKey) return loc;
                const sub = loc.submap ?? { frameWidth: 1_000, frameHeight: 700 };
                const bm = sub.basemap ?? createClientDefaultBasemap();
                return {
                  ...loc,
                  submap: {
                    ...sub,
                    basemap: { ...bm, mode: "custom-image", customImageAssetId: ver.assetId, worldWidth: sub.frameWidth, worldHeight: sub.frameHeight },
                  },
                };
              }),
            };
          });
          flashNotice(`已生成并应用底图「${ver.label}」，请逐字核验地名并保存`);
        }}
        onUpdateRecognition={(scopeKey, versionId, locationId, status) => {
          mutateMap((current) => {
            const existingLayer = current.layers?.[scopeKey];
            if (!existingLayer) return current;
            const now = Date.now();
            return {
              ...current,
              layers: {
                ...(current.layers ?? {}),
                [scopeKey]: {
                  ...existingLayer,
                  versions: existingLayer.versions.map((ver) =>
                    ver.versionId !== versionId
                      ? ver
                      : {
                          ...ver,
                          recognitions: ver.recognitions.map((rec) =>
                            rec.locationId === locationId
                              ? { ...rec, status, ...(status === "verified" ? { verifiedAt: now } : {}) }
                              : rec,
                          ),
                        },
                  ),
                },
              },
            };
          });
        }}
      />
    </div>
  );
}
