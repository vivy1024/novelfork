/**
 * 分层世界地图共用外壳（返工计划 §4.0 & §5）。
 *
 * 三栏架构：左侧地图目录树 + 中央（面包屑 / 尺度与 2D·3D 切换条 / 叠层标签 / 2D·3D 画布 / 底部章节视角栏）+ 右侧检查器，
 * 外壳被挤窄时自动收起检查器与目录树保住画布宽度；彻底移除旧四模式切换、画风切换、智能排图与在线瓦片入口。
 */

import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  Layers,
  Loader2,
  Map as MapIcon,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Save,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  ATLAS_EVIDENCE_DOCK_MIN_WIDTH,
  ATLAS_INSPECTOR_WIDTH,
  ATLAS_TREE_WIDTH,
  loadAtlasLayoutMode,
  resolveAtlasResponsiveLayout,
  saveAtlasLayoutMode,
  type AtlasLayoutMode,
  type AtlasManualOpenOverrides,
} from "./atlas-layout";
import { AtlasResizeHandle } from "./AtlasResizeHandle";
import { AtlasViewBoundary, AtlasViewMenu, type AtlasView } from "./AtlasViewMenu";
import { createEarthYearCommand, createGeoRegistrationCommand } from "./useMapCommandHistory";
import { ChapterScrubber } from "./ChapterScrubber";
import { ChapterChangesToggle } from "./ChapterChangesToggle";
import { MapLocationSearch } from "./MapLocationSearch";
import { downloadWorldMapSvg } from "./map-svg-download";
import { useChapterChanges } from "./useChapterChanges";
import { MapCreateWizard, type MapCreateWizardPreset } from "./MapCreateWizard";
import { MAP_MOTION_CSS_VARS, MAP_MOTION_REDUCED_CSS_VARS } from "./map-motion";
import { PlacementTray } from "./PlacementTray";
import { RebuildLayerDrawer } from "./RebuildLayerDrawer";
import { useWorldAtlasController } from "./useWorldAtlasController";
import { PhaserAtlasView } from "./views/PhaserAtlasView";
import { WorldAtlasInspector } from "./WorldAtlasInspector";
import { WorldMapScaleSwitcher } from "./WorldMapScaleSwitcher";
import { WorldMapTree } from "./WorldMapTree";
import { WorldMapVersionsDrawer } from "./WorldMapVersionsDrawer";
import { type Pos } from "./world-map-client-types";

const LazyEarthView = lazy(() => import("./views/OfflineEarthView"));
const LazyPlaybackView = lazy(() => import("./views/WorldPlaybackView"));
const LazyRehearsalView = lazy(() => import("./views/WorldRehearsalView"));
const LazyPlanet3DView = lazy(() =>
  import("./space/Planet3DView").then((m) => ({ default: m.Planet3DView })),
);
const LazyStarMap3DView = lazy(() =>
  import("./space/StarMap3DView").then((m) => ({ default: m.StarMap3DView })),
);

export interface WorldAtlasShellProps {
  readonly bookId: string;
  readonly onBackToWrite?: () => void;
  readonly backButtonTestId?: string;
  readonly onOpenEntry?: (entryId: string, title: string) => void;
  readonly onOpenForeshadow?: (entryId: string) => void;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly focusEntryId?: string | null;
  readonly focusEntrySeq?: number;
  readonly className?: string;
}

export function WorldAtlasShell({
  bookId,
  onBackToWrite,
  backButtonTestId,
  onOpenEntry,
  onOpenForeshadow,
  onOpenChapter,
  focusEntryId,
  focusEntrySeq,
  className,
}: WorldAtlasShellProps) {
  const ctrl = useWorldAtlasController(bookId, focusEntryId, focusEntrySeq);
  const {
    motion,
    doc: draft,
    viewDoc: doc,
    trayLocations,
    currentMap,
    breadcrumbs,
    stackTabs,
    isPlane2D,
    projection,
    perspectiveMode,
    asOfChapter,
    history,
  } = ctrl;

  const readOnly = perspectiveMode !== "author";
  const [view, setView] = useState<AtlasView>("map");
  // 3.4 本章变化：开关打开后与上一章比较，增改删与角色走位在画布上高亮。
  const [chapterChangesOn, setChapterChangesOn] = useState(false);
  const chapterChanges = useChapterChanges({
    bookId,
    asOfChapter,
    perspective: perspectiveMode === "pov" ? { mode: "pov", povCharacter: ctrl.povCharacter } : { mode: perspectiveMode },
    enabled: chapterChangesOn && typeof asOfChapter === "number" && (perspectiveMode !== "pov" || Boolean(ctrl.povCharacter.trim())),
  });
  const chapterChangesDisabledReason = typeof asOfChapter !== "number" ? "全书规划视图没有「本章」，请先选择章节"
    : perspectiveMode === "pov" && !ctrl.povCharacter.trim() ? "请先选择角色" : null;
  // AI 刚改过地图的合并高亮优先；其余时间显示本章变化。
  const canvasHighlights = ctrl.changeHighlights.size > 0 ? ctrl.changeHighlights
    : chapterChangesOn ? chapterChanges.highlights : undefined;
  const [exportError, setExportError] = useState<string | null>(null);
  const exportSvg = useCallback(() => {
    // 纯数据生成 SVG（不截 DOM）；作者视角导出原图，读者/角色视角只导出已披露的地点。
    const source = readOnly ? projection?.map : draft;
    if (!source) return;
    const result = downloadWorldMapSvg(source as typeof draft, currentMap.id, undefined, {
      ...(typeof asOfChapter === "number" ? { asOfChapter } : {}),
      ...(readOnly ? { visibleLocationIds: doc.locations.map((loc) => loc.id) } : {}),
    });
    if (result.ok) {
      setExportError(null);
      ctrl.showNotice(`已导出 ${result.fileName}`);
    } else setExportError(`${result.error} ${result.explanation.suggestedAction}`);
  }, [asOfChapter, ctrl, currentMap.id, doc.locations, draft, projection?.map, readOnly]);
  const exitView = useCallback(() => setView("map"), []);
  const identity = JSON.stringify([bookId, perspectiveMode, ctrl.povCharacter]);
  useEffect(exitView, [exitView, identity]);
  const allowEarth = !readOnly && currentMap.frame.kind !== "space";
  const selectedId = ctrl.selection?.kind === "location" ? ctrl.selection.id : undefined;
  const startId = perspectiveMode === "pov" && projection?.map.locations.some((loc) => loc.id === selectedId) ? selectedId : undefined;
  const playbackHint = !projection ? "请先选择章节" : currentMap.frame.kind !== "2d" ? "请先进入二维图"
    : !readOnly && ctrl.dirty ? "请先保存地图" : undefined;
  const rehearsalHint = perspectiveMode !== "pov" ? "请先切到角色视角" : !startId ? "请选择已知地点" : undefined;
  const activeView = (view === "earth" && !allowEarth) || (view === "rehearsal" && (perspectiveMode !== "pov" || !asOfChapter))
    || (view === "playback" && projection && playbackHint) ? "map" : view;
  const selectViewLocation = useCallback((id: string) => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      lastSelectionTriggerRef.current = document.activeElement;
    }
    ctrl.setSelection({ kind: "location", id });
    ctrl.setInspectorTab("location");
    ctrl.setInspectorOpen(true);
    setImmersiveDetailOpen(true);
  }, [ctrl.setSelection, ctrl.setInspectorTab, ctrl.setInspectorOpen]);
  // 画布沿用迷雾模式；读者与角色各自只拿服务端已裁剪的地点和披露表。
  const canvasMode = readOnly ? "pov" : "author";
  const isPlanarMap = isPlane2D || currentMap.kind === "terrain-2d";
  const [canvasAttempt, setCanvasAttempt] = useState(0);

  const highlightedEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    const activeRoute = ctrl.measureState?.routeResult ?? ctrl.routeQueryResult;
    if (activeRoute?.reachable) {
      for (const leg of activeRoute.legs) {
        if (leg.edgeId) ids.add(leg.edgeId);
      }
    }
    return ids;
  }, [ctrl.measureState?.routeResult, ctrl.routeQueryResult]);

  const currentMapLayer = useMemo(
    () => ({ activeVersionId: currentMap.activeVersionId, versions: currentMap.versions }),
    [currentMap.activeVersionId, currentMap.versions],
  );

  const currentMapLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id),
    [currentMap.id, doc.locations],
  );

  const defaultCenterPosForCurrentMap = useMemo<Pos>(() => {
    if (currentMap.kind === "planet-3d") return { lat: 34.2, lon: 108.9 };
    if (currentMap.kind === "star-map-3d") return { x: 0, y: 0, z: 0 };
    return { u: 0.5, v: 0.5 };
  }, [currentMap.kind]);

  const { setAsOfChapter, refreshProjection } = ctrl;
  const handleChapterChange = useCallback((chapter: number | null | undefined) => {
    setAsOfChapter(chapter);
    void refreshProjection(chapter);
  }, [refreshProjection, setAsOfChapter]);

  const totalSyncPending = ctrl.syncCandidates.locations.length + ctrl.syncCandidates.factions.length;
  const cssMotionVars = (motion.reduced ? MAP_MOTION_REDUCED_CSS_VARS : MAP_MOTION_CSS_VARS) as React.CSSProperties;

  // 外壳自带可拖拽目录树（默认 196px）与属性栏（默认 264px）：
  // 外壳被挤窄时只做临时限宽与临时收起，不写回按书持久偏好；拉宽或切书返回后自动按原偏好恢复。
  const treePanelId = useId();
  const inspectorPanelId = useId();
  const shellRef = useRef<HTMLDivElement>(null);
  const earthCameraRef = useRef<{ mapId: string; center: [number, number]; zoom: number } | null>(null);
  const immersiveTreeBtnRef = useRef<HTMLButtonElement>(null);
  const evidenceDrawerBtnRef = useRef<HTMLButtonElement>(null);
  const lastSelectionTriggerRef = useRef<HTMLElement | null>(null);
  const [layoutMode, setLayoutMode] = useState<AtlasLayoutMode>(() => loadAtlasLayoutMode(bookId));
  const [immersiveTreeOpen, setImmersiveTreeOpen] = useState(false);
  const [immersiveDetailOpen, setImmersiveDetailOpen] = useState(() => Boolean(focusEntryId));
  const [immersiveScrubberOpen, setImmersiveScrubberOpen] = useState(false);
  const [evidenceDrawerOpen, setEvidenceDrawerOpen] = useState(false);
  const [shellWidth, setShellWidth] = useState(0);
  const [dragTreeWidth, setDragTreeWidth] = useState<number | null>(null);
  const [dragInspectorWidth, setDragInspectorWidth] = useState<number | null>(null);
  const [manualOpenOverrides, setManualOpenOverrides] = useState<AtlasManualOpenOverrides>({});

  useLayoutEffect(() => {
    setLayoutMode(loadAtlasLayoutMode(bookId));
    setImmersiveTreeOpen(false);
    setImmersiveDetailOpen(Boolean(focusEntryId));
    setImmersiveScrubberOpen(false);
    setEvidenceDrawerOpen(false);
    earthCameraRef.current = null;
    setDragTreeWidth(null);
    setDragInspectorWidth(null);
    setManualOpenOverrides({});
  }, [bookId]);

  useEffect(() => {
    if (focusEntryId && ctrl.selection) {
      setImmersiveDetailOpen(true);
    }
  }, [focusEntryId, focusEntrySeq, ctrl.selection]);

  const shellReady = !ctrl.loading && !ctrl.loadError;
  useEffect(() => {
    const el = shellRef.current;
    if (!shellReady || !el) return;
    let lastWidth = 0;
    const apply = (width: number) => {
      if (!(width > 0)) return;
      const nextWidth = Math.round(width);
      if (lastWidth > 0 && nextWidth < lastWidth) {
        setManualOpenOverrides({});
      }
      lastWidth = nextWidth;
      setShellWidth(nextWidth);
    };
    apply(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
      if (typeof width === "number") apply(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [shellReady]);

  const effectivePrefs = useMemo(
    () => ({
      ...ctrl.sidebarPrefs,
      treeWidth: dragTreeWidth ?? ctrl.sidebarPrefs.treeWidth,
      inspectorWidth: dragInspectorWidth ?? ctrl.sidebarPrefs.inspectorWidth,
    }),
    [ctrl.sidebarPrefs, dragInspectorWidth, dragTreeWidth],
  );

  const responsiveLayout = useMemo(
    () => resolveAtlasResponsiveLayout(shellWidth, effectivePrefs, manualOpenOverrides),
    [effectivePrefs, manualOpenOverrides, shellWidth],
  );

  const handleExpandTree = useCallback(() => {
    setManualOpenOverrides((prev) => ({ ...prev, treeOpen: true }));
    ctrl.setTreeOpen(true);
  }, [ctrl]);

  const handleCollapseTree = useCallback(() => {
    setManualOpenOverrides((prev) => ({ ...prev, treeOpen: undefined }));
    ctrl.setTreeOpen(false);
  }, [ctrl]);

  const handleExpandInspector = useCallback(() => {
    setManualOpenOverrides((prev) => ({ ...prev, inspectorOpen: true }));
    ctrl.setInspectorOpen(true);
  }, [ctrl]);

  const handleCollapseInspector = useCallback(() => {
    setManualOpenOverrides((prev) => ({ ...prev, inspectorOpen: undefined }));
    ctrl.setInspectorOpen(false);
  }, [ctrl]);

  const useEvidenceDrawer = shellWidth > 0 && shellWidth < ATLAS_EVIDENCE_DOCK_MIN_WIDTH;

  const closeImmersiveTree = useCallback(() => {
    setImmersiveTreeOpen(false);
    immersiveTreeBtnRef.current?.focus({ preventScroll: true });
  }, []);

  const closeImmersiveDetail = useCallback(() => {
    setImmersiveDetailOpen(false);
    const target = lastSelectionTriggerRef.current;
    if (target && target.isConnected) {
      target.focus({ preventScroll: true });
    } else {
      shellRef.current
        ?.querySelector<HTMLElement>('[data-testid^="rf-node-"], [data-slot="earth-canvas"], [data-testid="atlas-layout-immersive"]')
        ?.focus({ preventScroll: true });
    }
  }, []);

  const closeEvidenceDrawer = useCallback(() => {
    setEvidenceDrawerOpen(false);
    evidenceDrawerBtnRef.current?.focus({ preventScroll: true });
  }, []);

  const handleLayoutModeChange = useCallback((next: AtlasLayoutMode) => {
    setLayoutMode(next);
    saveAtlasLayoutMode(bookId, next);
    if (next === "evidence") {
      setImmersiveTreeOpen(false);
      setImmersiveDetailOpen(false);
      setManualOpenOverrides((prev) => ({ ...prev, inspectorOpen: true }));
      ctrl.setInspectorOpen(true);
    } else {
      setEvidenceDrawerOpen(false);
      setImmersiveDetailOpen(ctrl.selection !== null);
    }
  }, [bookId, ctrl]);

  const { setWizardPreset, setWizardError, setWizardOpen } = ctrl;
  const openCreateWizard = useCallback((preset: MapCreateWizardPreset) => {
    setWizardPreset(preset);
    setWizardError(null);
    setWizardOpen(true);
  }, [setWizardError, setWizardOpen, setWizardPreset]);

  if (ctrl.loading) {
    return (
      <div className={`flex h-full min-h-[360px] items-center justify-center gap-2 text-xs text-muted-foreground ${className ?? ""}`}>
        <Loader2 className="size-4 animate-spin" />
        正在加载分层世界地图…
      </div>
    );
  }

  if (ctrl.loadError) {
    return (
      <div className={`flex h-full min-h-[360px] flex-col items-center justify-center gap-3 p-6 text-xs ${className ?? ""}`}>
        <p className="text-destructive">{ctrl.loadError}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void ctrl.loadAtlas()}>
          重新加载
        </Button>
      </div>
    );
  }

  const placementTraySlot = readOnly ? null : (
    <PlacementTray
      trayLocations={trayLocations}
      currentMap={currentMap}
      canDropOnCurrentMap
      onPlaceAtCenter={(locId) => ctrl.placeLocationOnCurrentMap(locId, defaultCenterPosForCurrentMap)}
      onSelectLocation={(locId) => {
        if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
          lastSelectionTriggerRef.current = document.activeElement;
        }
        ctrl.setSelection({ kind: "location", id: locId });
        ctrl.setInspectorTab("location");
        ctrl.setInspectorOpen(true);
        setImmersiveDetailOpen(true);
      }}
      onDismissLocation={(locId) => {
        ctrl.applyDocumentMutation((prev) => ({
          ...prev,
          locations: prev.locations.filter((item) => item.id !== locId),
        }));
      }}
    />
  );

  const handleSelectionChange = (next: typeof ctrl.selection) => {
    if (next && typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      lastSelectionTriggerRef.current = document.activeElement;
    }
    ctrl.setSelection(next);
    if (next?.kind === "location") {
      ctrl.setInspectorTab("location");
      setImmersiveDetailOpen(true);
    } else if (next?.kind === "edge") {
      ctrl.setInspectorTab("route");
      setImmersiveDetailOpen(true);
    } else {
      setImmersiveDetailOpen(false);
    }
  };

  const evidenceTriggerLabel = typeof asOfChapter === "number" && asOfChapter > 0
    ? `第 ${asOfChapter} 章 · 证据`
    : asOfChapter === null
      ? "全书 · 证据"
      : "证据对照";

  const perspectiveSummaryLabel = perspectiveMode === "pov"
    ? `角色视角${ctrl.povCharacter.trim() ? ` · ${ctrl.povCharacter.trim()}` : ""}`
    : perspectiveMode === "reader"
      ? "读者视角"
      : "作者视角";

  const renderInspectorPanel = (options: {
    readonly width: number;
    readonly floating?: boolean;
    readonly onCollapse: () => void;
  }) => (
    <WorldAtlasInspector
      id={inspectorPanelId}
      width={options.width}
      bookId={bookId}
      asOfChapter={asOfChapter}
      projection={projection}
      projectionStatus={ctrl.projectionStatus}
      key={perspectiveMode}
      readOnly={readOnly}
      floating={options.floating}
      observer={perspectiveMode === "pov" ? "character" : perspectiveMode}
      onOpenChapter={readOnly ? undefined : onOpenChapter}
      onOpenForeshadow={readOnly || asOfChapter !== null ? undefined : onOpenForeshadow}
      doc={doc}
      currentMap={currentMap}
      activeTab={ctrl.inspectorTab}
      onTabChange={ctrl.setInspectorTab}
      selection={ctrl.selection}
      onSelectionChange={handleSelectionChange}
      onUpdateDocument={ctrl.applyDocumentMutation}
      onAddLocationAtCenter={ctrl.addLocationAtCenter}
      onMoveLocationToTray={ctrl.moveLocationToTray}
      onDeleteEdge={ctrl.deleteEdgeById}
      onSelectMap={(id) => ctrl.navigateToMap(id, "none")}
      onDrillIntoMap={(id) => ctrl.navigateToMap(id, "drill")}
      onOpenCreateChildForLocation={(locationId) => {
        ctrl.setWizardPreset({ mode: "child", parentMapId: currentMap.id, representsLocationId: locationId });
        ctrl.setWizardError(null);
        ctrl.setWizardOpen(true);
      }}
      onOpenRebuildDrawer={() => {
        ctrl.setRebuildError(null);
        ctrl.setRebuildOpen(true);
      }}
      onOpenVersionsDrawer={() => ctrl.setVersionsOpen(true)}
      onDeleteCurrentMap={ctrl.handleDeleteCurrentMap}
      deletingMap={ctrl.deletingMap}
      onOpenEntry={readOnly ? undefined : onOpenEntry}
      onRunRouteQuery={ctrl.runRouteQuery}
      routeQueryResult={ctrl.routeQueryResult}
      routeQueryLoading={ctrl.routeQueryLoading}
      onRunContinuityCheck={ctrl.runContinuityCheck}
      continuityReport={ctrl.continuityReport}
      continuityLoading={ctrl.continuityLoading}
      historyEntries={ctrl.historyEntries}
      historyLoading={ctrl.historyLoading}
      onLoadHistory={ctrl.loadHistory}
      onRestoreHistory={ctrl.restoreHistory}
      onCollapse={options.onCollapse}
    />
  );

  return (
    <div
      ref={shellRef}
      className={`flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-background text-foreground ${className ?? ""}`}
      style={cssMotionVars}
      data-testid="world-atlas-shell"
      data-layout-mode={layoutMode}
      data-evidence-drawer={useEvidenceDrawer ? "true" : "false"}
      data-active-map-id={currentMap.id}
      data-active-map-kind={currentMap.kind}
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (ctrl.wizardOpen || ctrl.rebuildOpen || ctrl.versionsOpen) return;
        if (event.target instanceof HTMLElement) {
          const tag = event.target.tagName;
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target.isContentEditable) return;
          // 让离线地球的侧面板或弹窗优先处理自己的 Esc
          if (event.target.closest('[data-slot="earth-controls"] ~ div aside, [role="dialog"]:not([data-testid="atlas-evidence-drawer"])')) return;
        }
        if (layoutMode === "immersive" && immersiveDetailOpen && ctrl.selection !== null) {
          event.preventDefault();
          event.stopPropagation();
          closeImmersiveDetail();
          return;
        }
        if (layoutMode === "immersive" && immersiveTreeOpen) {
          event.preventDefault();
          event.stopPropagation();
          closeImmersiveTree();
          return;
        }
        if (layoutMode === "evidence" && useEvidenceDrawer && evidenceDrawerOpen) {
          event.preventDefault();
          event.stopPropagation();
          closeEvidenceDrawer();
        }
      }}
    >
      {/* 统一 40px 单行顶栏：返回 + 目录 + 面包屑 + 工作方式 + 搜索 + 同步/保存 */}
      <header className="flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border/75 bg-card/90 px-2.5">
        <div className="flex min-w-0 items-center gap-1">
          {onBackToWrite ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onBackToWrite}
                data-testid={backButtonTestId ?? "center-overlay-back"}
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-xs text-foreground hover:bg-muted/80"
              >
                <ArrowLeft className="size-3.5" strokeWidth={1.8} />
                回到稿纸
              </Button>
              <span className="mx-0.5 h-4 w-px shrink-0 bg-border/80" aria-hidden />
            </>
          ) : null}
          {layoutMode === "immersive" ? (
            <Button
              ref={immersiveTreeBtnRef}
              type="button"
              variant={immersiveTreeOpen ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setImmersiveTreeOpen((prev) => !prev)}
              aria-label="展开地图目录"
              aria-controls={treePanelId}
              aria-expanded={immersiveTreeOpen}
              title="按需展开或收起地图目录"
              data-testid="immersive-tree-toggle"
              className="h-7 shrink-0 gap-1 px-2 text-xs motion-reduce:transition-none"
            >
              <PanelLeftOpen className="size-3.5" />
              <span className="hidden sm:inline">目录</span>
            </Button>
          ) : !responsiveLayout.treeOpen ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={handleExpandTree}
              aria-label="展开地图目录"
              aria-controls={treePanelId}
              aria-expanded={false}
              title="展开地图目录"
              className="size-7 shrink-0 motion-reduce:transition-none"
            >
              <PanelLeftOpen className="size-3.5" />
            </Button>
          ) : null}

          {currentMap.parentMapId ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground motion-reduce:transition-none"
              onClick={() => ctrl.navigateToMap(currentMap.parentMapId!, "back")}
              data-testid="breadcrumb-back-btn"
              title="返回上一层 (Backspace / Esc)"
            >
              <ArrowLeft className="size-3.5" />
              <span className="hidden lg:inline">返回上层</span>
            </Button>
          ) : null}

          <nav aria-label="地图层级面包屑" className="flex min-w-0 items-center gap-0.5 text-xs" data-testid="world-map-breadcrumbs">
            {breadcrumbs.map((node, index) => {
              const isCurrent = node.id === currentMap.id;
              return (
                <span key={node.id} className="flex min-w-0 items-center gap-0.5">
                  {index > 0 ? <ChevronRight className="size-3 shrink-0 text-muted-foreground" /> : null}
                  {isCurrent ? (
                    <span className="truncate font-semibold text-foreground" aria-current="page">
                      {node.name}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => ctrl.navigateToMap(node.id, "back")}
                      data-testid={`breadcrumb-item-${node.id}`}
                      className="h-7 truncate rounded px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      {node.name}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div
            role="group"
            aria-label="地图工作方式"
            data-testid="atlas-layout-switcher"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border/80 bg-muted/50 p-0.5"
          >
            <button
              type="button"
              aria-pressed={layoutMode === "immersive"}
              data-testid="atlas-layout-immersive"
              onClick={() => handleLayoutModeChange("immersive")}
              className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded px-2 text-2xs transition-colors motion-reduce:transition-none ${
                layoutMode === "immersive"
                  ? "bg-card font-medium text-primary shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <MapIcon className="size-3 shrink-0" />
              <span>沉浸浏览</span>
            </button>
            <button
              type="button"
              aria-pressed={layoutMode === "evidence"}
              data-testid="atlas-layout-evidence"
              onClick={() => handleLayoutModeChange("evidence")}
              className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded px-2 text-2xs transition-colors motion-reduce:transition-none ${
                layoutMode === "evidence"
                  ? "bg-card font-medium text-primary shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Eye className="size-3 shrink-0" />
              <span>证据对照</span>
            </button>
          </div>

          <span className="hidden text-2xs text-muted-foreground tabular-nums 2xl:inline">
            {doc.locations.length} 地点 · {doc.edges.length} 路线 · {doc.factions.length} 势力
          </span>

          {!readOnly ? (
            <MapLocationSearch
              doc={draft}
              currentMapId={currentMap.id}
              className="w-36 lg:w-44"
              placeholder="搜索地点"
              onPick={(locationId, mapId) => {
                if (mapId && mapId !== currentMap.id) ctrl.navigateToMap(mapId, "none");
                ctrl.setSelection({ kind: "location", id: locationId });
              }}
            />
          ) : null}
          {!readOnly && ctrl.selection ? (() => {
            const sel = ctrl.selection;
            const pinned = sel.kind === "location"
              ? Boolean(draft.locations.find((l) => l.id === sel.id)?.pinned)
              : Boolean(draft.edges.find((e) => e.id === sel.id)?.pinned);
            return (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="h-7 px-2 text-2xs whitespace-nowrap"
                aria-pressed={pinned}
                title={pinned ? "解除固定后 AI 写入可调整它" : "固定后 AI 写入不改它的坐标或路线参数（拖动地点也会自动固定）"}
                onClick={() => ctrl.togglePinned(sel.kind, sel.id)}
                data-testid="world-map-toggle-pinned"
              >
                {pinned ? "解除固定" : "固定"}
              </Button>
            );
          })() : null}
          {isPlane2D ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-7 px-2 text-2xs whitespace-nowrap"
              onClick={exportSvg}
              title="按地图数据生成矢量图（不含底图图片）"
              data-testid="world-map-export-svg"
            >
              <span className="hidden xl:inline">导出 SVG</span>
              <span className="xl:hidden">SVG</span>
            </Button>
          ) : null}
          <AtlasViewMenu view={activeView} onChange={setView} allowEarth={allowEarth}
            playbackHint={playbackHint} rehearsalHint={rehearsalHint} />
          {readOnly ? <span className="text-xs text-muted-foreground">只读</span> : <>
          {ctrl.confirmSyncDirty ? (
            <div className="flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-2xs whitespace-nowrap" data-testid="world-map-sync-confirm">
              <span className="text-foreground">有未保存改动，同步将覆盖本地草稿</span>
              <Button type="button" size="xs" variant="destructive" className="h-6 px-2 text-2xs" onClick={() => void ctrl.executeSyncJingwei()}>
                放弃未保存并同步
              </Button>
              <Button type="button" size="xs" variant="ghost" className="h-6 px-1.5 text-2xs" onClick={() => ctrl.setConfirmSyncDirty(false)}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={ctrl.syncing}
              className="h-7 gap-1 px-2 text-xs whitespace-nowrap motion-reduce:transition-none"
              onClick={() => (ctrl.dirty ? ctrl.setConfirmSyncDirty(true) : void ctrl.executeSyncJingwei())}
              title={totalSyncPending > 0 ? `从经纬同步（${totalSyncPending} 项待同步）` : "从经纬同步"}
            >
              <RefreshCw className={`size-3.5 ${ctrl.syncing ? "animate-spin" : ""}`} />
              <span className="hidden xl:inline">{totalSyncPending > 0 ? `从经纬同步（${totalSyncPending}）` : "从经纬同步"}</span>
              <span className="xl:hidden">{totalSyncPending > 0 ? `同步(${totalSyncPending})` : "同步"}</span>
            </Button>
          )}

          <Button
            type="button"
            variant={ctrl.dirty ? "default" : "outline"}
            size="xs"
            disabled={ctrl.saving}
            onClick={() => void ctrl.handleSave()}
            className="h-7 gap-1 px-2.5 text-xs whitespace-nowrap motion-reduce:transition-none"
            data-testid="world-map-save-btn"
          >
            {ctrl.saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
            {ctrl.dirty ? "保存地图 *" : "保存地图"}
          </Button>
          </>}

          {layoutMode === "evidence" && useEvidenceDrawer && (!readOnly || projection) ? (
            <Button
              ref={evidenceDrawerBtnRef}
              type="button"
              variant={evidenceDrawerOpen ? "secondary" : "outline"}
              size="xs"
              onClick={() => setEvidenceDrawerOpen((prev) => !prev)}
              aria-controls={inspectorPanelId}
              aria-expanded={evidenceDrawerOpen}
              data-testid="atlas-evidence-drawer-trigger"
              className="h-7 gap-1 px-2 text-xs whitespace-nowrap motion-reduce:transition-none"
            >
              <Eye className="size-3.5 text-primary" />
              <span>{evidenceTriggerLabel}</span>
            </Button>
          ) : layoutMode === "evidence" && !responsiveLayout.inspectorOpen ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleExpandInspector}
              aria-label="展开检查器"
              aria-controls={inspectorPanelId}
              aria-expanded={false}
              title="展开检查器"
              data-testid="atlas-evidence-reopen-btn"
              className="h-7 gap-1 px-2 text-xs whitespace-nowrap motion-reduce:transition-none"
            >
              <PanelRightOpen className="size-3.5" />
              <span>{evidenceTriggerLabel}</span>
            </Button>
          ) : layoutMode === "immersive" && ctrl.selection !== null && !immersiveDetailOpen && (!readOnly || projection) ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setImmersiveDetailOpen(true)}
              data-testid="immersive-reopen-detail"
              className="h-7 gap-1 px-2 text-xs whitespace-nowrap motion-reduce:transition-none"
            >
              <PanelRightOpen className="size-3.5" />
              <span>{evidenceTriggerLabel}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {/* 尺度切换已下沉至舞台右上角悬浮胶囊，释放顶部纵向高度 */}

      {/* 叠层标签栏（仅同 parentMapId + 同 representsLocationId 存在多张叠层图时出现） */}
      {!readOnly && stackTabs.length > 1 ? (
        <div
          className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-1.5"
          role="tablist"
          aria-label="同位置叠层切换"
          data-testid="world-map-stack-tabs"
        >
          <Layers className="size-3.5 shrink-0 text-muted-foreground" />
          {stackTabs.map((tabMap) => {
            const isActive = tabMap.id === currentMap.id;
            const label = tabMap.stack?.label ?? tabMap.name;
            return (
              <button
                key={tabMap.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => ctrl.navigateToMap(tabMap.id, "stack")}
                data-testid={`stack-tab-${tabMap.id}`}
                className={`h-7 rounded-md px-2.5 text-xs transition-colors ${
                  isActive
                    ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {label}
              </button>
            );
          })}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="ml-auto h-7 gap-1 text-2xs text-muted-foreground"
            onClick={() => {
              ctrl.setWizardPreset({
                mode: "stack",
                parentMapId: currentMap.parentMapId ?? currentMap.id,
                representsLocationId: currentMap.representsLocationId,
              });
              ctrl.setWizardError(null);
              ctrl.setWizardOpen(true);
            }}
            data-testid="stack-add-btn"
          >
            <Plus className="size-3" />
            新增叠层
          </Button>
        </div>
      ) : null}

      {/* 状态提示 / 409 冲突重载栏 */}
      {(ctrl.notice || ctrl.conflictBanner) && !(readOnly && ctrl.conflictBanner) ? (
        <div
          className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-2xs ${
            ctrl.conflictBanner || ctrl.notice?.tone === "error"
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-primary/20 bg-primary/8 text-foreground"
          }`}
          role="status"
          data-testid="world-map-notice"
        >
          <span className="flex items-center gap-1.5">
            {(ctrl.conflictBanner || ctrl.notice?.tone === "error") ? <AlertTriangle className="size-3.5 shrink-0" /> : null}
            <span>{ctrl.notice?.text ?? "检测到版本冲突（409），请重新加载最新地图。"}</span>
          </span>
          {ctrl.conflictBanner ? (
            <Button type="button" size="xs" variant="outline" className="h-6 text-2xs" onClick={() => void ctrl.loadAtlas()}>
              重新加载最新地图
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* AI 改图合并提示：常驻到作者处理（撤销或知道了），不用 Toast 以免错过 */}
      {ctrl.agentChange ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-primary/20 bg-primary/8 px-3 py-1.5 text-2xs text-foreground"
          role="status"
          data-testid="world-map-agent-change"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="font-medium">{ctrl.agentChange.updatedBy === "agent" ? "AI 刚修改了地图" : "地图已恢复到较早版本"}</span>
            <span className="text-muted-foreground tabular-nums">
              新增 {ctrl.agentChange.created} · 修改 {ctrl.agentChange.changed} · 删除 {ctrl.agentChange.removed}
            </span>
            {ctrl.agentChange.label ? <span className="truncate text-muted-foreground">（{ctrl.agentChange.label}）</span> : null}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {ctrl.agentChange.undoVersionId ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-8 px-2 text-2xs"
                disabled={ctrl.undoingAgentChange}
                onClick={() => void ctrl.undoAgentChange(ctrl.agentChange!.undoVersionId!)}
                data-testid="world-map-undo-agent-change"
              >
                {ctrl.undoingAgentChange ? "撤销中…" : "撤销这次修改"}
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="ghost" className="h-8 px-2 text-2xs" onClick={ctrl.dismissAgentChange}>
              知道了
            </Button>
          </span>
        </div>
      ) : null}
      {exportError ? (
        <div className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-2xs text-destructive" role="alert">
          <span>{exportError}</span>
          <Button type="button" size="xs" variant="ghost" className="h-8 px-2 text-2xs" onClick={() => setExportError(null)}>关闭</Button>
        </div>
      ) : null}

      {/* 主舞台区域：<main key="atlas-main-stage"> 在两种工作方式下保持稳定挂载位置，切换不重建画布 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden" data-testid="world-atlas-workspace">
        {layoutMode === "evidence" && responsiveLayout.treeOpen && (!readOnly || projection) ? (
          <>
            <WorldMapTree
              id={treePanelId}
              width={responsiveLayout.treeWidth}
              doc={doc}
              activeMapId={currentMap.id}
              onSelectMap={(id) => ctrl.navigateToMap(id, "none")}
              onOpenCreateWizard={(preset) => {
                ctrl.setWizardPreset(preset ?? { mode: "child", parentMapId: currentMap.id });
                ctrl.setWizardError(null);
                ctrl.setWizardOpen(true);
              }}
              onCollapse={handleCollapseTree}
              projection={projection}
              perspectiveMode={canvasMode}
            />
            {responsiveLayout.treeMaxWidth > responsiveLayout.treeMinWidth ? (
              <AtlasResizeHandle
                side="left"
                label="调整地图目录宽度"
                controlsId={treePanelId}
                width={responsiveLayout.treeWidth}
                minWidth={responsiveLayout.treeMinWidth}
                maxWidth={responsiveLayout.treeMaxWidth}
                defaultWidth={ATLAS_TREE_WIDTH}
                onPreviewWidth={setDragTreeWidth}
                onCommitWidth={ctrl.commitTreeWidth}
                testId="atlas-tree-resize-handle"
              />
            ) : null}
          </>
        ) : null}

        {layoutMode === "immersive" && immersiveTreeOpen && (!readOnly || projection) ? (
          <div
            className="pointer-events-auto absolute top-2 left-2 bottom-12 z-30 flex max-w-[calc(100%-1rem)] overflow-hidden rounded-lg border border-border bg-card shadow-lg"
            data-testid="immersive-tree-popover"
          >
            <WorldMapTree
              id={treePanelId}
              width={220}
              doc={doc}
              activeMapId={currentMap.id}
              onSelectMap={(id) => {
                ctrl.navigateToMap(id, "none");
                closeImmersiveTree();
              }}
              onOpenCreateWizard={(preset) => {
                ctrl.setWizardPreset(preset ?? { mode: "child", parentMapId: currentMap.id });
                ctrl.setWizardError(null);
                ctrl.setWizardOpen(true);
                setImmersiveTreeOpen(false);
              }}
              onCollapse={closeImmersiveTree}
              projection={projection}
              perspectiveMode={canvasMode}
            />
          </div>
        ) : null}

        <main key="atlas-main-stage" className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="world-atlas-main-stage">
          {/* 右上角悬浮尺度与 2D/3D 切换胶囊：不再占用顶部一整条横栏 */}
          {!readOnly && activeView === "map" ? (
            <div className="pointer-events-none absolute top-3 right-3 z-20 flex max-w-[calc(100%-11.5rem)] justify-end">
              <WorldMapScaleSwitcher
                floating
                doc={doc}
                currentMap={currentMap}
                onNavigate={(mapId, direction) => ctrl.navigateToMap(mapId, direction)}
                onCreate={openCreateWizard}
              />
            </div>
          ) : null}
          {readOnly && !projection ? (
            <div className="flex-1 bg-muted/25" aria-busy={ctrl.projectionStatus === "loading"} />
          ) : activeView !== "map" ? (
            <AtlasViewBoundary key={`${identity}:${activeView}:${currentMap.id}`} onExit={exitView}>
              <Suspense fallback={
                <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm">
                  正在加载视图…<Button type="button" variant="outline" onClick={exitView}>返回地图</Button>
                </div>
              }>
                {activeView === "earth" && allowEarth ? (
                  <LazyEarthView
                    bookId={bookId}
                    initialCamera={earthCameraRef.current?.mapId === currentMap.id ? earthCameraRef.current : undefined}
                    onCameraChange={(camera) => { earthCameraRef.current = { mapId: currentMap.id, ...camera }; }}
                    currentMap={currentMap}
                    doc={doc}
                    projection={projection}
                    onExit={exitView}
                    onYearChange={(year) => history.execute(createEarthYearCommand(draft.futureEarthYear, year))}
                    onSelectLocation={selectViewLocation}
                    onRegister={(registration) => history.execute(createGeoRegistrationCommand(currentMap, registration))}
                  />
                ) : activeView === "playback" && projection ? (
                  <LazyPlaybackView currentMap={currentMap} projection={projection} selectedLocationId={selectedId}
                    onSelectLocation={selectViewLocation} onExit={exitView} />
                ) : activeView === "rehearsal" && startId && asOfChapter ? (
                  <LazyRehearsalView key={`${asOfChapter}:${startId}`} bookId={bookId} povCharacter={ctrl.povCharacter.trim()}
                    asOfChapter={asOfChapter} locationId={startId} onExit={exitView} />
                ) : (
                  <div className="flex flex-1 items-center justify-center gap-2 text-sm">
                    {ctrl.projectionStatus === "loading" ? "正在核对章节…" : "当前切片不可用，请重新选择章节和地点。"}
                    <Button type="button" variant="outline" onClick={exitView}>返回地图</Button>
                  </div>
                )}
              </Suspense>
            </AtlasViewBoundary>
          ) : isPlanarMap ? (
            <AtlasViewBoundary key={`${identity}:${currentMap.id}:${canvasAttempt}`} onRetry={() => setCanvasAttempt((n) => n + 1)}>
                <PhaserAtlasView
                  bookId={bookId}
                  doc={doc}
                  currentMap={currentMap}
                  projection={projection}
                  perspectiveMode={canvasMode}
                  asOfChapter={asOfChapter}
                  selection={ctrl.selection}
                  onSelectionChange={handleSelectionChange}
                  highlightedEdgeIds={highlightedEdgeIds}
                  changeHighlights={canvasHighlights}
                  motion={motion}
                  onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
                  mapActions={readOnly ? undefined : {
                    measureState: ctrl.measureState, onSetMeasureState: ctrl.setMeasureState,
                    onMeasureBetweenLocations: ctrl.handleMeasureBetweenLocations,
                    onOpenVersionsDrawer: () => ctrl.setVersionsOpen(true),
                    onUploadBasemapFile: ctrl.handleUploadBasemapFile, uploadingBasemap: ctrl.uploadingBasemap,
                  }}
                  editing={readOnly ? undefined : {
                    onActivateVersion: (ver) => ctrl.handleActivateVersion(currentMap.id, ver),
                    doc: draft,
                    onPlaceLocation: ctrl.placeLocationOnCurrentMap,
                    onExecuteCommand: history.execute,
                    onSaveTerrainParams: ctrl.saveTerrainParams,
                    canUndo: history.canUndo,
                    canRedo: history.canRedo,
                    onUndo: () => { const cmd = history.undo(); if (cmd) ctrl.showNotice(`已撤销：${cmd.label}`); },
                    onRedo: () => { const cmd = history.redo(); if (cmd) ctrl.showNotice(`已重做：${cmd.label}`); },
                  }}
                  bottomRightSlot={placementTraySlot}
                />
            </AtlasViewBoundary>
          ) : currentMap.kind === "planet-3d" ? (
            <Suspense
              fallback={
                <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="space-view-loading">
                  <Loader2 className="size-4 animate-spin" />
                  正在加载 3D 星球视图…
                </div>
              }
            >
              <LazyPlanet3DView
                bookId={bookId}
                doc={doc}
                currentMap={currentMap}
                projection={projection}
                perspectiveMode={canvasMode}
                selection={ctrl.selection}
                onSelectionChange={handleSelectionChange}
                highlightedEdgeIds={highlightedEdgeIds}
                motion={motion}
                onPlaceLocation={ctrl.placeLocationFromSpace}
                onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
                bottomRightSlot={placementTraySlot}
              />
            </Suspense>
          ) : (
            <Suspense
              fallback={
                <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="space-view-loading">
                  <Loader2 className="size-4 animate-spin" />
                  正在加载 3D 星图视图…
                </div>
              }
            >
              <LazyStarMap3DView
                bookId={bookId}
                doc={doc}
                currentMap={currentMap}
                projection={projection}
                perspectiveMode={canvasMode}
                selection={ctrl.selection}
                onSelectionChange={handleSelectionChange}
                highlightedEdgeIds={highlightedEdgeIds}
                motion={motion}
                onPlaceLocation={ctrl.placeLocationFromSpace}
                onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
                bottomRightSlot={placementTraySlot}
              />
            </Suspense>
          )}

          {/* 底部章节与视角控制：沉浸浏览收成单行轻量控件（按需展开），证据对照常驻完整进度条；组件保持挂载不丢状态 */}
          <div className="shrink-0" data-testid="atlas-scrubber-container">
            {layoutMode === "immersive" ? (
              <div
                className="flex min-h-9 items-center justify-between gap-2 border-t border-border bg-card/92 px-3 py-1 text-2xs tabular-nums"
                data-testid="immersive-scrubber-bar"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
                    {perspectiveSummaryLabel}
                  </span>
                  <span className="truncate text-muted-foreground">
                    {typeof asOfChapter === "number"
                      ? `第 ${asOfChapter} 章`
                      : asOfChapter === null
                        ? "全书规划"
                        : "未选截止章"}
                    {ctrl.projectionStatus === "loading" ? " · 读取中…" : ""}
                  </span>
                </div>
                <button
                  type="button"
                  aria-expanded={immersiveScrubberOpen}
                  data-testid="immersive-scrubber-toggle"
                  onClick={() => setImmersiveScrubberOpen((prev) => !prev)}
                  className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground motion-reduce:transition-none"
                >
                  <span>{immersiveScrubberOpen ? "收起时间轴" : "视角与时间轴"}</span>
                  {immersiveScrubberOpen ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
                </button>
              </div>
            ) : null}
            <div hidden={layoutMode === "immersive" && !immersiveScrubberOpen}>
              <div className="flex items-center justify-end border-t border-border/60 px-3 py-1">
                <ChapterChangesToggle
                  active={chapterChangesOn}
                  onActiveChange={setChapterChangesOn}
                  status={chapterChanges.status}
                  changes={chapterChanges.changes}
                  summary={chapterChanges.summary}
                  error={chapterChanges.error}
                  onRetry={chapterChanges.reload}
                  disabledReason={chapterChangesDisabledReason}
                  doc={doc}
                  onFocus={(id, kind) => ctrl.setSelection({ kind: kind === "route" ? "edge" : "location", id })}
                />
              </div>
              <ChapterScrubber
                key={perspectiveMode}
                perspectiveMode={perspectiveMode}
                onClearChapter={() => handleChapterChange(undefined)}
                latestWrittenChapter={readOnly ? undefined : ctrl.latestWrittenChapter}
                onPerspectiveChange={ctrl.changePerspectiveMode}
                povCharacter={ctrl.povCharacter}
                onPovCharacterChange={ctrl.changePovCharacter}
                asOfChapter={asOfChapter}
                onChapterChange={handleChapterChange}
                chapterLimit={readOnly ? undefined : ctrl.chapterLimit}
                projectionStatus={ctrl.projectionStatus}
                projection={projection}
                motion={motion}
              />
            </div>
          </div>
        </main>

        {/* 沉浸浏览：选中地点或路线才浮出详情，避开地球顶栏工具、左下缩放与底部来源署名 */}
        {layoutMode === "immersive" && immersiveDetailOpen && ctrl.selection !== null && (!readOnly || projection) ? (
          <div
            role="region"
            aria-label="选中对象详情浮层"
            data-testid="atlas-immersive-floating-card"
            className="pointer-events-auto absolute top-14 right-3 bottom-14 z-20 flex w-[min(21rem,calc(100%-4rem))] overflow-hidden rounded-lg border border-border bg-card/96 shadow-lg backdrop-blur-sm"
          >
            {renderInspectorPanel({
              width: 336,
              floating: true,
              onCollapse: closeImmersiveDetail,
            })}
          </div>
        ) : null}

        {/* 证据对照（空间足够）：右侧常驻可拖宽栏，地图实际让出宽度 */}
        {layoutMode === "evidence" && !useEvidenceDrawer && responsiveLayout.inspectorOpen && (!readOnly || projection) ? (
          <>
            {responsiveLayout.inspectorMaxWidth > responsiveLayout.inspectorMinWidth ? (
              <AtlasResizeHandle
                side="right"
                label="调整地图属性栏宽度"
                controlsId={inspectorPanelId}
                width={responsiveLayout.inspectorWidth}
                minWidth={responsiveLayout.inspectorMinWidth}
                maxWidth={responsiveLayout.inspectorMaxWidth}
                defaultWidth={ATLAS_INSPECTOR_WIDTH}
                onPreviewWidth={setDragInspectorWidth}
                onCommitWidth={ctrl.commitInspectorWidth}
                testId="atlas-inspector-resize-handle"
              />
            ) : null}
            {renderInspectorPanel({
              width: responsiveLayout.inspectorWidth,
              onCollapse: handleCollapseInspector,
            })}
          </>
        ) : null}

        {/* 证据对照（空间不足）：按容器宽度降级为右侧抽屉 */}
        {layoutMode === "evidence" && useEvidenceDrawer && evidenceDrawerOpen && (!readOnly || projection) ? (
          <>
            <button
              type="button"
              aria-label="关闭证据抽屉"
              data-testid="atlas-evidence-drawer-backdrop"
              onClick={closeEvidenceDrawer}
              className="absolute inset-0 z-20 bg-black/20"
            />
            <div
              role="dialog"
              aria-label="证据对照抽屉"
              data-testid="atlas-evidence-drawer"
              className="absolute inset-y-0 right-0 z-30 flex max-w-[calc(100%-1.5rem)] overflow-hidden border-l border-border bg-card shadow-lg"
            >
              {renderInspectorPanel({
                width: Math.min(320, Math.max(220, shellWidth - 24)),
                floating: true,
                onCollapse: closeEvidenceDrawer,
              })}
            </div>
          </>
        ) : null}
      </div>

      {!readOnly && <>
      <MapCreateWizard
        open={ctrl.wizardOpen}
        onOpenChange={ctrl.setWizardOpen}
        doc={draft}
        activeMap={currentMap}
        preset={ctrl.wizardPreset}
        wrappingRoot={ctrl.wrappingRoot}
        errorMessage={ctrl.wizardError}
        onCreateLocalMap={ctrl.handleCreateLocalMap}
        onWrapRootAbove={ctrl.handleWrapRootAbove}
      />

      <RebuildLayerDrawer
        open={ctrl.rebuildOpen}
        onOpenChange={ctrl.setRebuildOpen}
        doc={draft}
        currentMap={currentMap}
        submitting={ctrl.rebuildSubmitting}
        errorMessage={ctrl.rebuildError}
        onRebuild={ctrl.handleRebuildLayer}
        onRestoreArchived={ctrl.handleRestoreArchived}
      />

      <WorldMapVersionsDrawer
        open={ctrl.versionsOpen}
        onOpenChange={ctrl.setVersionsOpen}
        bookId={bookId}
        scopeKey={currentMap.id}
        scopeName={currentMap.name}
        scopeLocations={currentMapLocations}
        layer={currentMapLayer}
        onActivateVersion={ctrl.handleActivateVersion}
        onUpdateRecognition={ctrl.handleUpdateRecognition}
        onAddGeneratedVersion={ctrl.handleAddGeneratedVersion}
      />
      </>}
    </div>
  );
}
