/**
 * Phaser 二维世界地图。图片、草图与地形使用同一画布；作者编辑，读者和角色只读。
 * 数据沿用外壳传入的文档与本章投影；视角裁剪、本章高亮、时间轴过滤复用 phaser-atlas 的 M0 纯逻辑。
 * 舞台只报告手势，不直接修改地图；命令交给外壳的共享历史。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Loader2, Maximize, Minus, Plus, Redo2, Undo2, X } from "lucide-react";

import { useAuthorizedMediaUrl } from "@/hooks/use-api";
import { Button } from "@/components/ui/button";
import type { CanvasHighlightMap } from "../../canvas-kit";
import type { MapMotionProfile } from "../map-motion";
import { buildAtlasSceneModel, type AtlasSceneModel } from "../phaser-atlas/atlas-scene-model";
import type { AtlasStageCallbacks, AtlasStageData, AtlasStageHandle, AtlasStagePoint, AtlasStageStats } from "../phaser-atlas/atlas-phaser-stage";
import { PhaserAtlasAnnotations, usePhaserAtlasAnnotations } from "../phaser-atlas/PhaserAtlasAnnotations";
import { PhaserAtlasTerrainControls, usePhaserTerrainThematic, type PhaserAtlasTerrainEditor } from "../phaser-atlas/PhaserAtlasTerrainControls";
import { PhaserAtlasMapActions, PhaserAtlasMeasureOverlay, usePhaserAtlasMapActions, type PhaserAtlasMapActionOptions } from "../phaser-atlas/PhaserAtlasMapActions";
import { PhaserMapEditTools, usePhaserMapEditTools, type PhaserMapEditOptions } from "../phaser-atlas/PhaserMapEditTools";
import { createMoveLocationCommand } from "../useMapCommandHistory";
import { resolveToolByShortcutKey, type MapCanvasTool } from "../MapDrawingToolbar";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import { resolveAtlasTheme, type AtlasTheme } from "../phaser-atlas/atlas-theme";
import { summarizeScene } from "../phaser-atlas/atlas-view-model";
import { loadPhaser } from "../phaser-atlas/phaser-loader";
import type { StaticTerrainLayer } from "../phaser-atlas/static-layer-cache";
import { generateStaticTerrain, readTerrainParamsForMap } from "../phaser-atlas/terrain-static";
import { ROUTE_TERRAIN_STROKE, type AtlasSelection } from "../atlas-view-contracts";
import {
  getPlane2DCanvasSize,
  LOCATION_KIND_META,
  resolveMapBasemapImageUrl,
  type MapNode,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldProjectionResult,
} from "../world-map-client-types";

export interface PhaserAtlasViewProps {
  readonly bookId: string;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly asOfChapter?: number | null;
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (selection: AtlasSelection) => void;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly changeHighlights?: CanvasHighlightMap;
  readonly motion: MapMotionProfile;
  readonly onDrillIntoMap?: (targetMapId: string) => void;
  readonly bottomRightSlot?: ReactNode;
  /** 作者草稿和既有命令通道；不向读者/角色传递写能力。 */
  readonly mapActions?: Pick<PhaserAtlasMapActionOptions, "onMeasureBetweenLocations" | "onSetMeasureState" | "measureState" | "onUploadBasemapFile" | "onOpenVersionsDrawer" | "uploadingBasemap">;
  readonly editing?: Omit<PhaserMapEditOptions, "enabled" | "currentMap" | "onSelectionChange" | "onSaveTerrainParams"> & PhaserAtlasTerrainEditor & {
    readonly onPlaceLocation: (locationId: string, pos: Pos2D) => void;
  };
}

const DISCLOSURE_LABEL: Record<string, string> = { hidden: "未披露", rumored: "传闻", revealed: "已知" };
const SOURCE_LABEL: Record<string, string> = { cbdb: "史料（CBDB）", web: "网络资料", inferred: "推断", author: "作者" };

type DevSynthetic = { model: AtlasSceneModel; worldWidth: number; worldHeight: number } | null;

function isDev(): boolean {
  return Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
}

export function PhaserAtlasView({
  bookId,
  doc,
  currentMap,
  projection,
  perspectiveMode,
  asOfChapter,
  selection,
  onSelectionChange,
  highlightedEdgeIds,
  changeHighlights,
  motion,
  onDrillIntoMap,
  bottomRightSlot,
  mapActions,
  editing,
}: PhaserAtlasViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<AtlasStageHandle | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [theme, setTheme] = useState<AtlasTheme | null>(null);
  const [terrain, setTerrain] = useState<StaticTerrainLayer | null>(null);
  const [terrainError, setTerrainError] = useState(false);
  const [basemap, setBasemap] = useState<AtlasStageData["basemap"]>(null);
  const [synthetic, setSynthetic] = useState<DevSynthetic>(null);
  const [stats, setStats] = useState<AtlasStageStats | null>(null);
  const showHud = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("atlasHud");

  // ── 世界尺寸：地形图沿用生成参数画布，其余沿用 2D 画布口径（坐标归一不变） ──
  const editor = perspectiveMode === "author" && !synthetic ? editing : undefined;
  const tools = usePhaserMapEditTools({ ...editor, enabled: !!editor, currentMap, doc: editor?.doc ?? doc, onSelectionChange });
  const savedTerrain = useMemo(() => (currentMap.kind === "terrain-2d" ? readTerrainParamsForMap(currentMap) : null), [currentMap]);
  const terrainParams = tools.terrainDraft ?? savedTerrain;
  const world = useMemo(() => {
    if (terrainParams) return { width: terrainParams.width, height: terrainParams.height };
    return getPlane2DCanvasSize(currentMap);
  }, [currentMap, terrainParams]);

  useEffect(() => {
    setTerrainError(false);
    if (!terrainParams) {
      setTerrain(null);
      return;
    }
    let alive = true;
    void generateStaticTerrain(terrainParams).then(
      (layer) => { if (alive) setTerrain(layer); },
      () => { if (alive) { setTerrain(null); setTerrainError(true); } },
    );
    return () => { alive = false; };
  }, [terrainParams]);

  // ── 图片底图：与旧视图同一数据源（激活版本优先），鉴权加载后作为烘焙源 ──
  const basemapMeta = useMemo(() => resolveMapBasemapImageUrl(bookId, currentMap, doc), [bookId, currentMap, doc]);
  const basemapUrl = useAuthorizedMediaUrl(currentMap.kind === "picture-2d" ? basemapMeta.url ?? null : null);
  useEffect(() => {
    if (!basemapUrl) {
      setBasemap(null);
      return;
    }
    let alive = true;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (alive) setBasemap({ key: basemapUrl, image: img, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => { if (alive) setBasemap(null); };
    img.src = basemapUrl;
    return () => { alive = false; };
  }, [basemapUrl]);

  // ── 主题：挂载与 <html> 类名 / 主题属性变化时重新解析令牌 ──
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const apply = () => setTheme(resolveAtlasTheme(host));
    apply();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(apply);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
    return () => observer.disconnect();
  }, []);

  // ── 场景模型（M0）：作者视角用草稿，读者 / 角色视角用服务端已裁剪的投影 ──
  const realModel = useMemo(
    () => buildAtlasSceneModel({
      // 地点/路线来自外壳切片；另外传递同一章、同一视角的轨迹与披露，不混入作者快照。
      doc, currentMap, projection, asOfChapter,
      perspectiveMode,
      selection,
      ...(changeHighlights ? { changeHighlights } : {}),
      ...(highlightedEdgeIds ? { highlightedEdgeIds } : {}),
    }),
    [asOfChapter, changeHighlights, currentMap, doc, highlightedEdgeIds, perspectiveMode, projection, selection],
  );
  const model = synthetic?.model ?? realModel;
  const worldWidth = synthetic?.worldWidth ?? world.width;
  const worldHeight = synthetic?.worldHeight ?? world.height;
  const tracks = model.tracks;
  const [showGrid, setShowGrid] = useState(true);
  const sketchGrid = showGrid && currentMap.kind === "sketch-2d" && !synthetic;

  const [panel, setPanel] = useState<"structure" | "annotations" | "settings">("structure");
  const thematic = usePhaserTerrainThematic(doc, currentMap);
  const annotations = usePhaserAtlasAnnotations({ perspectiveMode, currentMap, doc, enabled: !!editor && panel === "annotations", onExecuteCommand: editor?.onExecuteCommand });
  const actions = usePhaserAtlasMapActions({ ...(editor ? mapActions : {}), doc, currentMap, perspectiveMode, locations: model.locations, routes: model.routes, regions: model.regions, factions: doc.factions });
  function choosePanel(next: typeof panel) {
    if (next === panel) return;
    stageRef.current?.cancelGesture();
    annotations.setTool(null); tools.setTool("select"); actions.stop();
    setPanel(next);
  }
  const stageData = useMemo<AtlasStageData | null>(() => {
    if (!theme) return null;
    return {
      model,
      worldWidth,
      worldHeight,
      sketchGrid,
      terrain: synthetic ? null : terrain,
      basemap: synthetic ? null : basemap,
      theme,
      tracks,
      routeColor: (route) => theme.resolve(ROUTE_TERRAIN_STROKE[route.terrain], theme.muted),
      reducedMotion: motion.reduced,
      thematicColors: !synthetic ? thematic.locationColors : undefined,
    };
  }, [basemap, model, motion.reduced, sketchGrid, synthetic, terrain, theme, thematic.locationColors, tracks, worldHeight, worldWidth]);

  const selectLocation = useCallback((id: string | null) => {
    onSelectionChange(id ? { kind: "location", id } : null);
  }, [onSelectionChange]);
  // 手势跨多帧，监听器只注册一次，每次分派时读取最新工具与权限。
  const bindings = useRef({ editor, tools, annotations, actions, panel, currentMap, selectLocation, onSelectionChange, onDrillIntoMap });
  useLayoutEffect(() => { bindings.current = { editor, tools, annotations, actions, panel, currentMap, selectLocation, onSelectionChange, onDrillIntoMap }; });
  const dragging = useRef<WorldAtlasDocument["locations"][number] | null>(null);
  const callbacks = useMemo<AtlasStageCallbacks>(() => {
    const dragFinish = (end: boolean, { locationId, pos }: AtlasStagePoint) => {
      const { editor, tools, currentMap } = bindings.current;
      const source = dragging.current;
      dragging.current = null;
      if (!editor) return;
      if (bindings.current.panel === "annotations") { bindings.current.annotations.onDrag(end ? "end" : "cancel", pos); return; }
      if (bindings.current.panel !== "structure" || tools.onDrag(end ? "end" : "cancel", pos)) return;
      if (!end || !source?.placement || source.id !== locationId || source.placement.mapId !== currentMap.id) return;
      const live = editor.doc.locations.find((loc) => loc.id === source.id);
      if (live?.placement !== source.placement || live?.pinned !== source.pinned) return;
      editor.onExecuteCommand?.(createMoveLocationCommand({ locationId: source.id, locationName: source.name, fromPlacement: source.placement, fromPinned: source.pinned, toPos: pos }));
    };
    return {
      get previewLocationDrag() { return bindings.current.panel === "structure" && bindings.current.tools.tool === "select"; },
      onSelectLocation: (id) => bindings.current.selectLocation(id),
      onSelectRoute: (id) => bindings.current.onSelectionChange({ kind: "edge", id }),
      onDrillIntoMap: (id) => bindings.current.onDrillIntoMap?.(id),
      onPoint: (e) => {
        const { panel, editor, tools, annotations, actions } = bindings.current;
        if (!editor) return false;
        if (panel === "settings") return actions.onPoint(e);
        if (panel === "annotations") return annotations.onPoint(e.pos);
        return tools.onPoint(e.pos, e.locationId);
      },
      onHoverPoint: (e) => {
        const { actions, tools, panel } = bindings.current;
        if (panel === "settings") actions.onHover(e);
        else if (panel === "structure") tools.onHover(e?.pos ?? null);
      },
      onDragStart: ({ pos, locationId }) => {
        const { editor, tools, currentMap } = bindings.current;
        if (!editor || bindings.current.panel === "settings") return false;
        if (bindings.current.panel === "annotations") return bindings.current.annotations.onDrag("start", pos);
        if (tools.onDrag("start", pos)) return true;
        if (tools.tool !== "select" || !locationId) return false;
        const loc = editor.doc.locations.find((l) => l.id === locationId && l.placement?.mapId === currentMap.id);
        dragging.current = loc ?? null;
        return !!loc;
      },
      onDragMove: ({ pos }) => {
        const { editor, panel, tools, annotations } = bindings.current;
        if (editor && panel !== "settings") (panel === "annotations" ? annotations : tools).onDrag("move", pos);
      },
      onDragEnd: (e) => dragFinish(true, e),
      onDragCancel: (e) => dragFinish(false, e),
    };
  }, []);

  // ── 舞台生命周期 ──
  const latestData = useRef(stageData);
  latestData.current = stageData;
  const latestCallbacks = useRef(callbacks);
  latestCallbacks.current = callbacks;
  const ready = stageData !== null;
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !ready) return;
    let alive = true;
    setStatus("loading");
    void (async () => {
      try {
        const phaser = await loadPhaser();
        const { createAtlasStage } = await import("../phaser-atlas/atlas-phaser-stage");
        if (!alive || !latestData.current) return;
        const stage = await createAtlasStage(phaser, host, latestData.current, latestCallbacks.current);
        if (!alive) {
          stage.destroy();
          return;
        }
        stageRef.current = stage;
        setStatus("ready");
      } catch (error) {
        if (!alive) return;
        setErrorText(error instanceof Error ? error.message : String(error));
        setStatus("error");
      }
    })();
    return () => {
      alive = false;
      stageRef.current?.destroy();
      stageRef.current = null;
    };
  }, [ready, currentMap.id, attempt]);

  useEffect(() => {
    if (stageData) stageRef.current?.update(stageData);
  }, [stageData, status]);
  useEffect(() => {
    stageRef.current?.setCallbacks(callbacks);
  }, [callbacks, status]);

  useLayoutEffect(() => {
    dragging.current = null;
    stageRef.current?.cancelGesture();
  }, [tools.tool, annotations.tool, panel, currentMap.id, !!editor]);
  const preview = panel === "settings" ? actions.preview : panel === "structure" ? tools.preview : null;
  useEffect(() => {
    stageRef.current?.setDraftPreview(editor ? preview : null);
  }, [preview, !!editor, status]);
  useLayoutEffect(() => {
    stageRef.current?.setAnnotations(theme && !synthetic && perspectiveMode === "author" ? {
      annotations: annotations.annotations, draft: annotations.draft,
      width: annotations.width, height: annotations.height, worldWidth, worldHeight, dark: theme.dark,
    } : null);
  }, [annotations.annotations, annotations.draft, annotations.width, annotations.height, worldWidth, worldHeight, theme?.dark, perspectiveMode, synthetic, status]);

  // ── 开发模式压测钩子：在真实页面里换入合成数据测帧率与内存 ──
  useEffect(() => {
    if (!isDev() || status !== "ready") return;
    const w = window as unknown as Record<string, unknown>;
    w.__phaserAtlas = {
      stage: () => stageRef.current,
      loadSynthetic: async (count: number) => {
        const { buildSyntheticAtlasModel } = await import("../phaser-atlas/synthetic-atlas");
        const syn = buildSyntheticAtlasModel(count);
        setSynthetic(syn);
        return { locations: syn.model.locations.length, routes: syn.model.routes.length, regions: syn.model.regions.length };
      },
      restore: () => setSynthetic(null),
    };
    return () => { delete w.__phaserAtlas; };
  }, [status]);

  useEffect(() => {
    if (!showHud || status !== "ready") return;
    const timer = window.setInterval(() => setStats(stageRef.current?.getStats() ?? null), 500);
    return () => window.clearInterval(timer);
  }, [showHud, status]);

  const [shortcut, setShortcut] = useState<MapCanvasTool | null>(null);
  useLayoutEffect(() => {
    if (!shortcut) return;
    setShortcut(null);
    if (!editor) return;
    switch (shortcut) {
      case "pen": case "shape": case "stamp": case "text": case "eraser": annotations.setTool(shortcut); break;
      case "measure": if (!actions.measuring) actions.toggle(); break;
      default: tools.setTool(shortcut);
    }
  }, [shortcut]);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement> | KeyboardEvent) => {
    const stage = stageRef.current;
    if (!stage) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && ["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault(); e.stopPropagation();
      if (editor) {
        const redo = e.shiftKey || e.key.toLowerCase() === "y";
        if (panel === "structure") (redo ? tools.redo : tools.undo)();
        else (redo ? editor.onRedo : editor.onUndo)?.();
      }
      return;
    }
    if (e.key === "Escape" && editor && (annotations.tool || actions.measuring)) {
      e.preventDefault(); e.stopPropagation(); stage.cancelGesture(); choosePanel("structure"); return;
    }
    if (e.key === "Escape" && editor && tools.tool !== "select") {
      e.preventDefault(); e.stopPropagation(); stage.cancelGesture(); tools.setTool("select"); return;
    }
    if (editor && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const key = resolveToolByShortcutKey(e.key);
      if (key) {
        e.preventDefault(); e.stopPropagation();
        choosePanel(key === "measure" ? "settings" : ["pen", "shape", "stamp", "text", "eraser"].includes(key) ? "annotations" : "structure");
        setShortcut(key); return;
      }
    }
    const step = 80;
    const map: Record<string, () => void> = {
      ArrowLeft: () => stage.panBy(-step, 0),
      ArrowRight: () => stage.panBy(step, 0),
      ArrowUp: () => stage.panBy(0, -step),
      ArrowDown: () => stage.panBy(0, step),
      "+": () => stage.zoomBy(1.25),
      "=": () => stage.zoomBy(1.25),
      "-": () => stage.zoomBy(0.8),
      "0": () => stage.fit(),
      Escape: () => selectLocation(null),
    };
    const fn = map[e.key];
    if (fn) {
      e.preventDefault(); e.stopPropagation();
      fn();
    }
  };

  const latestKeyHandler = useRef(onKeyDown);
  useLayoutEffect(() => { latestKeyHandler.current = onKeyDown; });
  useEffect(() => {
    // 书页内工具快捷键只在地图工作台拥有焦点时生效，不能劫持编辑框、对话或其他画布。
    const dispatch = (e: KeyboardEvent) => {
      const root = hostRef.current?.closest('[data-testid="world-atlas-shell"]') ?? hostRef.current?.parentElement;
      if (e.defaultPrevented || !root || document.querySelector('[role="dialog"]')) return;
      if (e.target instanceof Element && (e.target.closest('input,textarea,select,[contenteditable="true"],[role="separator"], [role="dialog"]') ||
        (e.target !== document.body && !root.contains(e.target)))) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape" && !bindings.current.actions.measuring && !bindings.current.annotations.tool && bindings.current.tools.tool === "select") return;
      if (resolveToolByShortcutKey(e.key) || e.key === "Escape") latestKeyHandler.current(e);
    };
    window.addEventListener("keydown", dispatch, true);
    return () => window.removeEventListener("keydown", dispatch, true);
  }, []);
  const summary = summarizeScene(model);
  const selectedLoc = selection?.kind === "location" ? model.locations.find((l) => l.id === selection.id) ?? null : null;
  const selectedNode = selectedLoc ? doc.locations.find((l) => l.id === selectedLoc.id) : undefined;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card" data-testid="phaser-atlas-view">
      <div
        ref={hostRef}
        role="application"
        aria-label={`二维世界地图（${editor ? "作者编辑" : "只读"}）：${currentMap.name}，${summary.locations} 个地点。方向键平移，加减号缩放，0 适配全图。`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPointerDown={() => hostRef.current?.focus({ preventScroll: true })}
        onDragOver={(event) => {
          if (!editor || !event.dataTransfer.types.includes(TRAY_LOCATION_DRAG_MIME)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = stageRef.current?.clientToPos(event.clientX, event.clientY) ? "move" : "none";
        }}
        onDrop={(event) => {
          if (!editor || !event.dataTransfer.types.includes(TRAY_LOCATION_DRAG_MIME)) return;
          event.preventDefault(); event.stopPropagation();
          const pos = stageRef.current?.clientToPos(event.clientX, event.clientY);
          const id = event.dataTransfer.getData(TRAY_LOCATION_DRAG_MIME);
          if (pos && editor.doc.locations.some((loc) => loc.id === id && !loc.placement)) editor.onPlaceLocation(id, pos);
        }}
        className="relative min-h-0 flex-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&>canvas]:block"
        data-testid="phaser-atlas-host"
      />

      {status === "loading" ? (
        <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />正在加载地图…
        </div>
      ) : null}
      {status === "error" ? (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-card p-4 text-sm">
          画布加载失败：{errorText}。地图草稿仍在，可重新加载画布。
          <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>重新加载画布</Button>
        </div>
      ) : null}

      {/* 左上角：仅保留 1 条轻量地图信息胶囊（性能 HUD 仅在开关打开时紧贴下方出现） */}
      <div className="pointer-events-none absolute left-3 top-3 z-10 flex max-w-[16rem] min-w-0 flex-col items-start gap-1">
        <div className="nf-float-pill flex max-w-full items-center gap-2 overflow-hidden whitespace-nowrap rounded-lg px-2.5 py-1 text-2xs text-muted-foreground tabular-nums">
          <span className="truncate font-semibold text-foreground">{currentMap.name}</span>
          <span className="shrink-0">{summary.locations} 地点 · {summary.routes} 路线</span>
          {summary.inferred > 0 ? <span className="shrink-0 text-warning">{summary.inferred} 推断</span> : null}
          {synthetic ? <span className="shrink-0 text-destructive">压测</span> : null}
        </div>
        {showHud && stats ? (
          <div className="nf-float-pill rounded-md px-2 py-1 font-mono text-2xs tabular-nums text-muted-foreground" data-testid="phaser-atlas-hud">
            {stats.fps.toFixed(0)} 帧/秒 · 帧 {stats.frameCpuMs.toFixed(1)}ms · 缩放 {stats.zoom.toFixed(2)} · 图标 {stats.visibleIcons} · 标签 {stats.visibleLabels} · 瓦片 {stats.cachedTiles}/{stats.pendingTiles} @{stats.tileScale} · 重建 {stats.staticRebuilds}
          </div>
        ) : null}
      </div>

      {/* 底部居中悬浮工具坞：把原本压在左上角的 3 层横条解放成 Figma/tldraw 式底部胶囊 */}
      {status === "ready" && !synthetic && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 z-20 flex max-w-[calc(100%-7.5rem)] -translate-x-1/2 flex-col items-center gap-1.5">
          {editor && panel === "structure" && <div className="nf-pop-enter pointer-events-auto"><PhaserMapEditTools tools={tools} /></div>}
          {editor && panel === "annotations" && <div className="nf-pop-enter pointer-events-auto"><PhaserAtlasAnnotations tools={annotations} /></div>}
          {editor && panel === "settings" && (
            <div className="nf-float-pill nf-pop-enter pointer-events-auto flex w-fit flex-wrap items-center gap-1 rounded-xl px-1.5 py-1">
              <PhaserAtlasMapActions actions={actions} />
              {currentMap.kind === "sketch-2d" && <Button type="button" size="xs" variant="ghost" className="h-7" aria-pressed={showGrid} onClick={() => setShowGrid(!showGrid)}>网格：{showGrid ? "开" : "关"}</Button>}
            </div>
          )}
          {(!editor || panel === "settings") && (
            <div className="pointer-events-auto">
              <PhaserAtlasTerrainControls currentMap={currentMap} thematic={thematic} editor={editor} hasPendingStrokes={tools.strokeCount > 0} />
            </div>
          )}
          {editor && (
            <div aria-label="画布工具分组" role="group" className="nf-float-pill pointer-events-auto flex w-fit items-center gap-0.5 rounded-xl p-1">
              {([ ["structure", "地点与路线"], ["annotations", "标注"], ["settings", "地图设置"] ] as const).map(([key, label]) =>
                <Button key={key} type="button" size="xs" className="h-7 px-2.5" variant={panel === key ? "secondary" : "ghost"} aria-pressed={panel === key} onClick={() => choosePanel(key)}>{label}</Button>)}
              {panel !== "structure" && <>
                <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden />
                <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="撤销地图编辑" disabled={!editor.canUndo} onClick={editor.onUndo}><Undo2 className="size-3.5" /></Button>
                <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="重做地图编辑" disabled={!editor.canRedo} onClick={editor.onRedo}><Redo2 className="size-3.5" /></Button>
              </>}
            </div>
          )}
        </div>
      )}
      {status === "ready" && !synthetic && <PhaserAtlasMeasureOverlay actions={actions} worldWidth={worldWidth} getZoom={() => stageRef.current?.getStats().zoom} />}
      {terrainError && <div role="alert" className="nf-float-pill absolute bottom-3 left-14 z-20 rounded-md px-3 py-2 text-sm text-destructive">地形生成失败。地点和路线仍可查看；请切换地形版本重试。</div>}
      <div className="nf-float-pill absolute bottom-3 left-3 z-20 flex flex-col gap-0.5 rounded-xl p-1">
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="放大" onClick={() => stageRef.current?.zoomBy(1.25)}><Plus className="size-3.5" /></Button>
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="缩小" onClick={() => stageRef.current?.zoomBy(0.8)}><Minus className="size-3.5" /></Button>
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="适配全图" onClick={() => stageRef.current?.fit()}><Maximize className="size-3.5" /></Button>
      </div>

      {selectedLoc ? (
        <section
          aria-label={`地点详情：${selectedLoc.name}`}
          className={`nf-float-pill nf-pop-enter absolute ${showHud ? "top-20" : "top-12"} left-3 z-20 w-64 rounded-xl p-3 text-xs`}
          data-testid="phaser-atlas-detail"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">{selectedLoc.name}</div>
              <div className="text-muted-foreground">{LOCATION_KIND_META[selectedLoc.kind]?.label ?? selectedLoc.tierName}</div>
            </div>
            <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0" aria-label="关闭详情" onClick={() => selectLocation(null)}><X /></Button>
          </div>
          <dl className="mt-2 grid grid-cols-[4.5em_1fr] gap-x-2 gap-y-1 tabular-nums">
            {selectedLoc.disclosureState ? (<><dt className="text-muted-foreground">披露</dt><dd>{DISCLOSURE_LABEL[selectedLoc.disclosureState] ?? selectedLoc.disclosureState}</dd></>) : null}
            {selectedLoc.placementSource ? (
              <><dt className="text-muted-foreground">落位依据</dt><dd className={selectedLoc.inferred ? "text-warning" : undefined}>{SOURCE_LABEL[selectedLoc.placementSource] ?? selectedLoc.placementSource}</dd></>
            ) : null}
            <dt className="text-muted-foreground">坐标</dt><dd>{selectedLoc.u.toFixed(3)}, {selectedLoc.v.toFixed(3)}</dd>
            {selectedNode?.summary ? (<><dt className="text-muted-foreground">简介</dt><dd className="line-clamp-4">{selectedNode.summary}</dd></>) : null}
          </dl>
          {selectedLoc.childMapId && onDrillIntoMap ? (
            <Button type="button" size="sm" variant="outline" className="mt-2 h-8 w-full text-xs" onClick={() => onDrillIntoMap(selectedLoc.childMapId!)}>
              进入子地图{selectedLoc.childMapCount > 1 ? `（${selectedLoc.childMapCount}）` : ""}
            </Button>
          ) : null}
        </section>
      ) : null}


      {editor && bottomRightSlot ? <div className="absolute bottom-3 right-3">{bottomRightSlot}</div> : null}
    </div>
  );
}

export default PhaserAtlasView;
