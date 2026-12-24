/**
 * B1 世界地图两版交互原型主工作台 —— 《沪上 2077：潮汐信使》。
 *
 * 严格遵循设计边界：
 * - 仅由独立验收页 `packages/studio/atlas-lab.html` 挂载，不替换正式工作台，不改正式导航；
 * - 复用正式产品组件：`PhaserAtlasView`、`OfflineEarthView`（MapLibre + PMTiles）、`WorldPlaybackView`（Phaser 2D 回放画布）、
 *   `WorldRehearsalView`（Phaser `RehearsalStage` 纸纹舞台 + 双分支试演）、`WorldMapTree`、`WorldAtlasInspector`、
 *   `ChapterScrubber`、`AtlasResizeHandle`、`PlacementTray`、`MapCreateWizard`；
 * - 明确标注隔离演示样书数据（`demo-shanghai-2077`），不冒充真实作品记忆库；
 * - 支持一键热切两版布局（「全幅世界＋按需浮层」vs「地图＋可固定证据栏」）与四状态（「浏览 / 编辑 / 按章回放 / 角色试演」），
 *   内置实时可量化画布测量器与样书稿纸原句往返闭环。
 */

import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Earth,
  Eye,
  Gauge,
  Layers,
  Loader2,
  Map as MapIcon,
  Moon,
  PanelLeftOpen,
  PencilRuler,
  Play,
  RotateCcw,
  Save,
  Sun,
  Theater,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { useStyleTheme } from "@/hooks/use-style-theme";
import { useTheme } from "@/hooks/use-theme";
import { isStyleThemeId, STYLE_THEMES, type StyleThemeId } from "@/styles/style-themes";
import {
  ATLAS_INSPECTOR_MAX_WIDTH,
  ATLAS_INSPECTOR_MIN_WIDTH,
  ATLAS_TREE_MAX_WIDTH,
  ATLAS_TREE_MIN_WIDTH,
  ATLAS_TREE_WIDTH,
} from "./atlas-layout";
import { AtlasResizeHandle } from "./AtlasResizeHandle";
import { AtlasViewBoundary } from "./AtlasViewMenu";
import { ChapterScrubber } from "./ChapterScrubber";
import { MapCreateWizard } from "./MapCreateWizard";
import { MAP_MOTION_CSS_VARS, MAP_MOTION_REDUCED_CSS_VARS } from "./map-motion";
import { PlacementTray } from "./PlacementTray";
import {
  DEMO_SHANGHAI_BADGE_TEXT,
  DEMO_SHANGHAI_BOOK_ID,
  DEMO_SHANGHAI_BOOK_TITLE,
} from "./shanghai-2077-demo-data";
import {
  Shanghai2077EvidencePanel,
  Shanghai2077ManuscriptModal,
  Shanghai2077MetricsHud,
  type PrototypeLayoutVariant,
  type PrototypeStageState,
  type QuantifiableCanvasMetrics,
} from "./Shanghai2077LabPanels";
import { createEarthYearCommand, createGeoRegistrationCommand } from "./useMapCommandHistory";
import { useWorldAtlasController } from "./useWorldAtlasController";
import { PhaserAtlasView } from "./views/PhaserAtlasView";
import { WorldAtlasInspector } from "./WorldAtlasInspector";
import { WorldMapTree } from "./WorldMapTree";
import { WorldMapVersionsDrawer } from "./WorldMapVersionsDrawer";
import { type Pos } from "./world-map-client-types";

const LazyEarthView = lazy(() => import("./views/OfflineEarthView"));
const LazyPlanet3DView = lazy(() => import("./space/Planet3DView").then(({ Planet3DView }) => ({ default: Planet3DView })));
const LazyStarMap3DView = lazy(() => import("./space/StarMap3DView").then(({ StarMap3DView }) => ({ default: StarMap3DView })));
const LazyPlaybackView = lazy(() => import("./views/WorldPlaybackView"));
const LazyRehearsalView = lazy(() => import("./views/WorldRehearsalView"));

export interface Shanghai2077AtlasLabProps {
  readonly onResetDemoSandbox?: () => void;
  readonly initialLayout?: PrototypeLayoutVariant;
  readonly initialState?: PrototypeStageState;
  readonly initialHudOpen?: boolean;
}

function readSearchConfig(): {
  layout?: PrototypeLayoutVariant;
  state?: PrototypeStageState;
  earth?: boolean;
  hud?: boolean;
  theme?: StyleThemeId;
  mode?: "light" | "dark";
} {
  if (typeof window === "undefined") return {};
  const sp = new URLSearchParams(window.location.search);
  const rawLayout = sp.get("layout");
  const rawState = sp.get("state");
  const rawTheme = sp.get("theme");
  const rawMode = sp.get("mode");
  return {
    layout: rawLayout === "docked" || rawLayout === "floating" ? rawLayout : undefined,
    state:
      rawState === "browse" || rawState === "edit" || rawState === "playback" || rawState === "rehearsal"
        ? rawState
        : undefined,
    earth: sp.get("earth") === "1",
    hud: sp.get("hud") === "1",
    theme: isStyleThemeId(rawTheme) ? rawTheme : undefined,
    mode: rawMode === "dark" || rawMode === "light" ? rawMode : undefined,
  };
}

const STAGE_ITEMS: ReadonlyArray<{
  readonly key: PrototypeStageState;
  readonly label: string;
  readonly icon: typeof MapIcon;
  readonly hint: string;
}> = [
  { key: "browse", label: "浏览", icon: MapIcon, hint: "清爽全幅浏览 · 三视角 · 1步直达离线地球" },
  { key: "edit", label: "编辑", icon: PencilRuler, hint: "绘图工具栏 · 待放置托盘 · 检查器与命令撤销" },
  { key: "playback", label: "按章回放", icon: Play, hint: "Phaser 批绘画布 · 跨城轨迹与断桥推演" },
  { key: "rehearsal", label: "角色试演", icon: Theater, hint: "Phaser 纸纹舞台 · 双分支隔离与误信验证" },
];

const DEFAULT_DOCK_WIDTH = 312;

export function Shanghai2077AtlasLab({
  onResetDemoSandbox,
  initialLayout,
  initialState,
  initialHudOpen,
}: Shanghai2077AtlasLabProps) {
  const urlCfg = useMemo(readSearchConfig, []);
  const { styleTheme, setStyleTheme } = useStyleTheme();
  const { resolvedTheme, setTheme, toggleTheme } = useTheme();

  useEffect(() => {
    if (urlCfg.theme) setStyleTheme(urlCfg.theme);
    if (urlCfg.mode) setTheme(urlCfg.mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ctrl = useWorldAtlasController(DEMO_SHANGHAI_BOOK_ID);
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

  const [layoutVariant, setLayoutVariant] = useState<PrototypeLayoutVariant>(
    initialLayout ?? urlCfg.layout ?? "floating",
  );
  const [stageState, setStageState] = useState<PrototypeStageState>(
    initialState ?? urlCfg.state ?? "browse",
  );
  const [earthActive, setEarthActive] = useState<boolean>(Boolean(urlCfg.earth));
  const [canvasAttempt, setCanvasAttempt] = useState(0);
  const is2DMap = isPlane2D || currentMap.kind === "terrain-2d";
  const showingMapTools = !earthActive && (stageState === "browse" || stageState === "edit") && is2DMap;
  const earthCamera = useRef<{ mapId: string; center: [number, number]; zoom: number } | null>(null);
  const [hudOpen, setHudOpen] = useState<boolean>(initialHudOpen ?? Boolean(urlCfg.hud));

  // 版式甲（floating）按需浮层开合
  const [floatingTreeOpen, setFloatingTreeOpen] = useState(false);
  const [floatingEvidenceOpen, setFloatingEvidenceOpen] = useState(false);

  // 版式乙（docked）左侧目录展开与右侧证据栏固定/拖宽状态
  const [dockedTreeOpen, setDockedTreeOpen] = useState(false);
  const [dockedTreeWidth, setDockedTreeWidth] = useState(ATLAS_TREE_WIDTH);
  const [dragDockedTreeW, setDragDockedTreeW] = useState<number | null>(null);

  const [evidencePinned, setEvidencePinned] = useState(true);
  const [desktopEvidenceOpen, setDesktopEvidenceOpen] = useState(true);
  const [mobileEvidenceOpen, setMobileEvidenceOpen] = useState(false);
  const [dockedEvidenceWidth, setDockedEvidenceWidth] = useState(DEFAULT_DOCK_WIDTH);
  const [dragDockedEvidenceW, setDragDockedEvidenceW] = useState<number | null>(null);

  // 隔离样书稿纸阅读器往返状态（完全保留原地图视口、选中项与试演进度）
  const [manuscriptTarget, setManuscriptTarget] = useState<{
    readonly chapterNumber: number;
    readonly quote?: string;
  } | null>(null);

  const [lastSwitchMs, setLastSwitchMs] = useState(0);
  const switchStartRef = useRef<number | null>(null);

  const markSwitchStart = useCallback(() => {
    switchStartRef.current = typeof performance !== "undefined" ? performance.now() : 0;
  }, []);

  useEffect(() => {
    if (switchStartRef.current === null) return;
    const start = switchStartRef.current;
    switchStartRef.current = null;
    const raf = requestAnimationFrame(() => {
      const elapsed = Math.max(0.2, (typeof performance !== "undefined" ? performance.now() : start) - start);
      setLastSwitchMs(elapsed);
    });
    return () => cancelAnimationFrame(raf);
  }, [layoutVariant, stageState, earthActive, manuscriptTarget]);

  // 实时可量化画布测量器
  const workspaceRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState<QuantifiableCanvasMetrics>({
    viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1440,
    viewportHeight: typeof window !== "undefined" ? window.innerHeight : 900,
    workspaceWidth: 1440,
    workspaceHeight: 840,
    canvasWidth: 1200,
    canvasHeight: 780,
    workspaceCoveragePct: 78,
    viewportCoveragePct: 72,
    lastSwitchMs: 0,
  });

  // 临时抽屉不改写宽屏开合与拖宽偏好。
  const narrow = metrics.viewportWidth < 960;
  const dockedEvidenceOpen = narrow ? mobileEvidenceOpen : desktopEvidenceOpen;
  const setDockedEvidenceOpen = narrow ? setMobileEvidenceOpen : setDesktopEvidenceOpen;
  const measureCanvas = useCallback(() => {
    const ws = workspaceRef.current;
    const cv = canvasHostRef.current;
    if (!ws || !cv) return;
    const wsRect = ws.getBoundingClientRect();
    const cvRect = cv.getBoundingClientRect();
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : wsRect.width;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : wsRect.height;
    const wsArea = Math.max(1, wsRect.width * wsRect.height);
    const vpArea = Math.max(1, vw * vh);
    const cvArea = Math.max(0, cvRect.width * cvRect.height);
    setMetrics((prev) => ({
      viewportWidth: Math.round(vw),
      viewportHeight: Math.round(vh),
      workspaceWidth: Math.round(wsRect.width),
      workspaceHeight: Math.round(wsRect.height),
      canvasWidth: Math.round(cvRect.width),
      canvasHeight: Math.round(cvRect.height),
      workspaceCoveragePct: wsRect.width > 0 ? Math.min(100, (cvArea / wsArea) * 100) : prev.workspaceCoveragePct,
      viewportCoveragePct: vw > 0 ? Math.min(100, (cvArea / vpArea) * 100) : prev.viewportCoveragePct,
      lastSwitchMs: prev.lastSwitchMs,
    }));
  }, []);

  useEffect(() => {
    setMetrics((prev) => ({ ...prev, lastSwitchMs }));
  }, [lastSwitchMs]);

  useEffect(() => {
    measureCanvas();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureCanvas());
    if (workspaceRef.current) observer.observe(workspaceRef.current);
    if (canvasHostRef.current) observer.observe(canvasHostRef.current);
    window.addEventListener("resize", measureCanvas);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measureCanvas);
    };
  }, [
    measureCanvas,
    ctrl.loading,
    layoutVariant,
    stageState,
    earthActive,
    hudOpen,
    dockedTreeOpen,
    dockedTreeWidth,
    dragDockedTreeW,
    evidencePinned,
    dockedEvidenceOpen,
    dockedEvidenceWidth,
    dragDockedEvidenceW,
  ]);

  // 同步初始 URL 请求的角色试演状态
  const initialStateAppliedRef = useRef(false);
  useEffect(() => {
    if (ctrl.loading || initialStateAppliedRef.current) return;
    initialStateAppliedRef.current = true;
    if ((initialState ?? urlCfg.state) === "rehearsal") {
      ctrl.changePerspectiveMode("pov");
      ctrl.changePovCharacter("陆沉");
      ctrl.setAsOfChapter(4);
      void ctrl.refreshProjection(4, { perspectiveMode: "pov", povCharacter: "陆沉" });
      ctrl.setSelection({ kind: "location", id: "loc-hongqiao" });
    }
  }, [ctrl, initialState, urlCfg.state]);

  // 切换四状态处理：自动满足前置条件，保证 1 步可达
  const switchStageState = useCallback(
    (next: PrototypeStageState) => {
      markSwitchStart();
      if (narrow) {
        setDockedTreeOpen(false);
        setFloatingTreeOpen(false);
        setMobileEvidenceOpen(false);
        setFloatingEvidenceOpen(false);
      }
      setStageState(next);
      if (next !== "browse") {
        setEarthActive(false);
      }
      if (next === "edit") {
        if (perspectiveMode !== "author") {
          ctrl.changePerspectiveMode("author");
        }
        if (narrow) return;
        if (layoutVariant === "floating") {
          setFloatingEvidenceOpen(true);
        } else {
          setDockedEvidenceOpen(true);
        }
      } else if (next === "playback") {
        if (asOfChapter === undefined) {
          ctrl.setAsOfChapter(4);
          void ctrl.refreshProjection(4);
        }
      } else if (next === "rehearsal") {
        const targetChapter = asOfChapter ?? 4;
        const targetPov = ctrl.povCharacter.trim() || "陆沉";
        if (perspectiveMode !== "pov" || !ctrl.povCharacter.trim() || !asOfChapter) {
          ctrl.changePerspectiveMode("pov");
          ctrl.changePovCharacter(targetPov);
          ctrl.setAsOfChapter(targetChapter);
          void ctrl.refreshProjection(targetChapter, {
            perspectiveMode: "pov",
            povCharacter: targetPov,
          });
        }
        const selectedLocId = ctrl.selection?.kind === "location" ? ctrl.selection.id : undefined;
        if (!selectedLocId || !doc.locations.some((l) => l.id === selectedLocId)) {
          ctrl.setSelection({ kind: "location", id: "loc-hongqiao" });
        }
      }
    },
    [asOfChapter, ctrl, doc.locations, layoutVariant, markSwitchStart, narrow, perspectiveMode, setDockedEvidenceOpen],
  );

  // 1 步直达离线地球开关
  const handleToggleEarth = useCallback(() => {
    markSwitchStart();
    if (earthActive) {
      setEarthActive(false);
      return;
    }
    if (perspectiveMode !== "author") {
      ctrl.changePerspectiveMode("author");
    }
    setStageState("browse");
    setEarthActive(true);
  }, [ctrl, earthActive, markSwitchStart, perspectiveMode]);

  // 一键应用典型叙事场景预设
  const handleApplyScenarioPreset = useCallback(
    (preset: "misbelief-ch4" | "corrected-ch5" | "rehearsal-ch4") => {
      markSwitchStart();
      setEarthActive(false);
      if (preset === "misbelief-ch4") {
        setStageState("browse");
        ctrl.changePerspectiveMode("pov");
        ctrl.changePovCharacter("陆沉");
        ctrl.setAsOfChapter(4);
        void ctrl.refreshProjection(4, { perspectiveMode: "pov", povCharacter: "陆沉" });
        ctrl.setSelection({ kind: "location", id: "loc-hangzhou-bay-bridge" });
      } else if (preset === "corrected-ch5") {
        setStageState("browse");
        ctrl.changePerspectiveMode("pov");
        ctrl.changePovCharacter("陆沉");
        ctrl.setAsOfChapter(5);
        void ctrl.refreshProjection(5, { perspectiveMode: "pov", povCharacter: "陆沉" });
        ctrl.setSelection({ kind: "location", id: "loc-hangzhou-bay-bridge" });
      } else {
        setStageState("rehearsal");
        setMobileEvidenceOpen(false);
        setFloatingEvidenceOpen(false);
        ctrl.changePerspectiveMode("pov");
        ctrl.changePovCharacter("陆沉");
        ctrl.setAsOfChapter(4);
        void ctrl.refreshProjection(4, { perspectiveMode: "pov", povCharacter: "陆沉" });
        ctrl.setSelection({ kind: "location", id: "loc-hongqiao" });
      }
    },
    [ctrl, markSwitchStart],
  );

  const handleOpenChapterQuote = useCallback(
    (chapterNumber: number, quote?: string) => {
      markSwitchStart();
      setManuscriptTarget({ chapterNumber, quote });
    },
    [markSwitchStart],
  );

  const handleChapterChange = useCallback(
    (chapter: number | null | undefined) => {
      ctrl.setAsOfChapter(chapter);
      void ctrl.refreshProjection(chapter);
    },
    [ctrl],
  );

  const handleResetDemo = useCallback(() => {
    earthCamera.current = null;
    onResetDemoSandbox?.();
    void ctrl.loadAtlas();
  }, [ctrl, onResetDemoSandbox]);

  const readOnly = perspectiveMode !== "author";
  const canvasMode = readOnly ? "pov" : "author";
  const selectedLocationId = ctrl.selection?.kind === "location" ? ctrl.selection.id : undefined;
  const rehearsalStartId = selectedLocationId && doc.locations.some((l) => l.id === selectedLocationId)
    ? selectedLocationId
    : "loc-hongqiao";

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

  const defaultCenterPos = useMemo<Pos>(() => ({ u: 0.5, v: 0.5 }), []);
  const cssMotionVars = (motion.reduced ? MAP_MOTION_REDUCED_CSS_VARS : MAP_MOTION_CSS_VARS) as React.CSSProperties;

  const dockedTreeId = useId();
  const dockedEvidenceId = useId();
  const effectiveDockedTreeW = dragDockedTreeW ?? dockedTreeWidth;
  const dockLimit = Math.max(ATLAS_INSPECTOR_MIN_WIDTH, Math.min(ATLAS_INSPECTOR_MAX_WIDTH, Math.floor(metrics.viewportWidth * 0.26)));
  const effectiveDockedEvidenceW = narrow ? Math.min(metrics.viewportWidth - 24, DEFAULT_DOCK_WIDTH) : Math.min(dockLimit, dragDockedEvidenceW ?? dockedEvidenceWidth);

  const handleCanvasSelectionChange = useCallback(
    (next: typeof ctrl.selection) => {
      ctrl.setSelection(next);
      if (next?.kind === "location") {
        ctrl.setInspectorTab("location");
        if (layoutVariant === "floating") {
          setFloatingEvidenceOpen(true);
        } else if (narrow || !evidencePinned || !dockedEvidenceOpen) {
          setDockedEvidenceOpen(true);
        }
      } else if (next?.kind === "edge") {
        ctrl.setInspectorTab("route");
      }
    },
    [ctrl, evidencePinned, layoutVariant, narrow, dockedEvidenceOpen, setDockedEvidenceOpen],
  );

  const renderCoreCanvas = () => {
    if (ctrl.loading) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在载入《沪上 2077》隔离演示世界…
        </div>
      );
    }

    if (earthActive && currentMap.frame.kind !== "space") {
      return (
        <AtlasViewBoundary
          key={`earth:${currentMap.id}`}
          onExit={() => setEarthActive(false)}
        >
          <Suspense
            fallback={
              <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在启动离线地球矢量引擎…
              </div>
            }
          >
            <LazyEarthView
              bookId={DEMO_SHANGHAI_BOOK_ID}
              initialCamera={earthCamera.current?.mapId === currentMap.id ? earthCamera.current : undefined}
              onCameraChange={(camera) => { earthCamera.current = { mapId: currentMap.id, ...camera }; }}
              currentMap={currentMap}
              doc={doc}
              projection={projection}
              onExit={() => setEarthActive(false)}
              onYearChange={(year) => history.execute(createEarthYearCommand(draft.futureEarthYear, year))}
              onSelectLocation={(locId) => {
                ctrl.setSelection({ kind: "location", id: locId });
                if (layoutVariant === "floating") setFloatingEvidenceOpen(true);
                else setDockedEvidenceOpen(true);
              }}
              onRegister={(registration) => history.execute(createGeoRegistrationCommand(currentMap, registration))}
            />
          </Suspense>
        </AtlasViewBoundary>
      );
    }

    if (stageState === "playback" && projection) {
      return (
        <AtlasViewBoundary
          key={`playback:${currentMap.id}:${perspectiveMode}:${ctrl.povCharacter}`}
          onExit={() => switchStageState("browse")}
        >
          <Suspense
            fallback={
              <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在挂载 Phaser 回放画布…
              </div>
            }
          >
            <LazyPlaybackView
              currentMap={currentMap}
              projection={projection}
              selectedLocationId={selectedLocationId}
              onSelectLocation={(locId) => {
                ctrl.setSelection({ kind: "location", id: locId });
                if (layoutVariant === "floating") setFloatingEvidenceOpen(true);
              }}
              onExit={() => switchStageState("browse")}
            />
          </Suspense>
        </AtlasViewBoundary>
      );
    }

    if (stageState === "rehearsal") {
      const povChar = ctrl.povCharacter.trim() || "陆沉";
      const ch = asOfChapter ?? 4;
      return (
        <AtlasViewBoundary
          key={`rehearsal:${povChar}:${ch}:${rehearsalStartId}`}
          onExit={() => switchStageState("browse")}
        >
          <Suspense
            fallback={
              <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                正在挂载 Phaser 角色试演舞台…
              </div>
            }
          >
            <LazyRehearsalView
              bookId={DEMO_SHANGHAI_BOOK_ID}
              povCharacter={povChar}
              asOfChapter={ch}
              locationId={rehearsalStartId}
              onExit={() => switchStageState("browse")}
            />
          </Suspense>
        </AtlasViewBoundary>
      );
    }

    if (readOnly && !projection) {
      return (
        <div
          className="flex flex-1 items-center justify-center bg-muted/20 text-xs text-muted-foreground"
          aria-busy={ctrl.projectionStatus === "loading"}
        >
          正在裁剪当前角色与章节认知切片…
        </div>
      );
    }

    if (is2DMap) {
      const showEditChrome = stageState === "edit" && !readOnly;
      const traySlot = showEditChrome ? (
        <PlacementTray
          trayLocations={trayLocations}
          currentMap={currentMap}
          canDropOnCurrentMap
          onPlaceAtCenter={(locId) => ctrl.placeLocationOnCurrentMap(locId, defaultCenterPos)}
          onSelectLocation={(locId) => {
            ctrl.setSelection({ kind: "location", id: locId });
            ctrl.setInspectorTab("location");
          }}
          onDismissLocation={(locId) => {
            ctrl.applyDocumentMutation((prev) => ({
              ...prev,
              locations: prev.locations.filter((item) => item.id !== locId),
            }));
          }}
        />
      ) : null;

      const onUndo = () => {
        const cmd = history.undo();
        if (cmd) ctrl.showNotice(`已撤销：${cmd.label}`);
      };
      const onRedo = () => {
        const cmd = history.redo();
        if (cmd) ctrl.showNotice(`已重做：${cmd.label}`);
      };
      const canvas = (
        <PhaserAtlasView
          bookId={DEMO_SHANGHAI_BOOK_ID}
          doc={doc}
          currentMap={currentMap}
          projection={projection}
          perspectiveMode={canvasMode}
          asOfChapter={asOfChapter}
          selection={ctrl.selection}
          onSelectionChange={handleCanvasSelectionChange}
          highlightedEdgeIds={highlightedEdgeIds}
          motion={motion}
          onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
          mapActions={{
            onMeasureBetweenLocations: ctrl.handleMeasureBetweenLocations,
            onSetMeasureState: ctrl.setMeasureState,
            measureState: ctrl.measureState,
            ...(showEditChrome ? {
              onUploadBasemapFile: ctrl.handleUploadBasemapFile,
              uploadingBasemap: ctrl.uploadingBasemap,
              onOpenVersionsDrawer: () => ctrl.setVersionsOpen(true),
            } : {}),
          }}
          editing={showEditChrome ? {
            doc: draft,
            onPlaceLocation: ctrl.placeLocationOnCurrentMap,
            onExecuteCommand: history.execute,
            onSaveTerrainParams: ctrl.saveTerrainParams,
            onActivateVersion: (version) => ctrl.handleActivateVersion(currentMap.id, version),
            canUndo: history.canUndo,
            canRedo: history.canRedo,
            onUndo,
            onRedo,
          } : undefined}
          bottomRightSlot={traySlot}
        />
      );
      return (
        <AtlasViewBoundary key={`${currentMap.id}:${canvasAttempt}`} onRetry={() => setCanvasAttempt((n) => n + 1)}>
          {canvas}
        </AtlasViewBoundary>
      );
    }

    const SpaceView = currentMap.kind === "planet-3d" ? LazyPlanet3DView : LazyStarMap3DView;
    return (
      <AtlasViewBoundary key={`${currentMap.id}:${canvasAttempt}`} onRetry={() => setCanvasAttempt((n) => n + 1)}>
        <Suspense fallback={<div role="status" className="m-auto text-xs text-muted-foreground">正在加载三维地图…</div>}>
          <SpaceView
            bookId={DEMO_SHANGHAI_BOOK_ID}
            doc={doc}
            currentMap={currentMap}
            projection={projection}
            perspectiveMode={canvasMode}
            selection={ctrl.selection}
            onSelectionChange={handleCanvasSelectionChange}
            highlightedEdgeIds={highlightedEdgeIds}
            motion={motion}
            onPlaceLocation={(id, placement) => {
              if (stageState === "edit" && !readOnly) ctrl.placeLocationFromSpace(id, placement);
            }}
            onDrillIntoMap={(targetId) => ctrl.navigateToMap(targetId, "drill")}
          />
        </Suspense>
      </AtlasViewBoundary>
    );
  };

  // 四状态 + 离线地球 + 返回稿纸 共用控件条
  const renderStageControls = (compactOverlay: boolean) => (
    <div
      className={`flex flex-wrap items-center gap-1.5 ${
        compactOverlay
          ? "rounded-xl border border-border bg-card/90 p-1 shadow-md backdrop-blur-md"
          : ""
      }`}
    >
      <div role="tablist" aria-label="世界地图四状态切换" className="flex items-center gap-0.5 rounded-lg bg-muted/45 p-0.5">
        {STAGE_ITEMS.map(({ key, label, icon: Icon, hint }) => {
          const active = stageState === key && !(key === "browse" && earthActive);
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              title={hint}
              data-testid={`lab-stage-${key}`}
              onClick={() => {
                if (key === "browse" && earthActive) {
                  setEarthActive(false);
                } else {
                  switchStageState(key);
                }
              }}
              className={`inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-xs transition-colors duration-150 ease-out motion-reduce:transition-none ${
                active
                  ? "bg-primary text-primary-foreground font-medium"
                  : "text-muted-foreground hover:bg-background/80 hover:text-foreground"
              }`}
            >
              <Icon className="size-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      <Button
        type="button"
        variant={earthActive ? "secondary" : "outline"}
        size="sm"
        onClick={handleToggleEarth}
        data-testid="lab-direct-earth-btn"
        title="1 步直达离线地球（现代/历史/平行/未来 2077 底图，配准与资源按需展开）"
        className={`h-8 gap-1.5 text-xs motion-reduce:transition-none ${
          earthActive ? "ring-1 ring-primary/50 text-primary" : ""
        }`}
      >
        <Earth className="size-3.5" />
        <span>离线地球</span>
      </Button>

      {stageState === "edit" && !readOnly ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={ctrl.saving}
          onClick={() => void ctrl.handleSave()}
          data-testid="lab-save-demo-btn"
          className={`h-8 gap-1 text-xs motion-reduce:transition-none ${ctrl.dirty ? "border-primary text-primary" : ""}`}
        >
          <Save className="size-3.5" />
          {ctrl.dirty ? "保存沙盒 *" : "已保存沙盒"}
        </Button>
      ) : null}

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => handleOpenChapterQuote(asOfChapter ?? 4)}
        data-testid="lab-return-manuscript-btn"
        title="返回本书演示稿纸查看当前章正文（保留原地图视口与状态）"
        className="h-8 gap-1.5 text-xs motion-reduce:transition-none"
      >
        <BookOpen className="size-3.5" />
        <span className="hidden sm:inline">返回稿纸</span>
      </Button>
    </div>
  );

  // 面包屑与同位置叠层导航组
  const renderNavigationGroup = () => (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {currentMap.parentMapId ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => ctrl.navigateToMap(currentMap.parentMapId!, "back")}
          data-testid="lab-breadcrumb-back"
          className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground motion-reduce:transition-none"
        >
          <ArrowLeft className="size-3.5" />
          上层
        </Button>
      ) : null}

      <nav aria-label="地图层级面包屑" className="flex min-w-0 items-center gap-1 text-xs">
        {breadcrumbs.map((node, index) => {
          const isCurrent = node.id === currentMap.id;
          return (
            <span key={node.id} className="flex min-w-0 items-center gap-1">
              {index > 0 ? <ChevronRight className="size-3 shrink-0 text-muted-foreground" /> : null}
              {isCurrent ? (
                <span className="truncate font-semibold text-foreground" aria-current="page">
                  {node.name}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => ctrl.navigateToMap(node.id, "back")}
                  className="min-h-8 truncate rounded px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {node.name}
                </button>
              )}
            </span>
          );
        })}
      </nav>

      {stackTabs.length > 1 ? (
        <div role="tablist" aria-label="叠层切换" className="flex items-center gap-1 rounded-md bg-muted/50 p-0.5">
          {stackTabs.map((tabMap) => {
            const active = tabMap.id === currentMap.id;
            return (
              <button
                key={tabMap.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => ctrl.navigateToMap(tabMap.id, "stack")}
                className={`h-7 rounded px-2 text-2xs transition-colors motion-reduce:transition-none ${
                  active ? "bg-background font-medium text-primary shadow-2xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {tabMap.stack?.label ?? tabMap.name}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );

  const chapterControls = (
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
  );
  const scrubber = layoutVariant === "floating" || metrics.viewportWidth < 1280 ? (
    <details className="max-h-[38dvh] shrink-0 overflow-y-auto bg-card text-xs">
      <summary className="cursor-pointer px-3 py-2 font-medium tabular-nums">视角与时间轴 · {asOfChapter ? `第 ${asOfChapter} 章` : "全书规划"}</summary>
      {chapterControls}
    </details>
  ) : chapterControls;
  return (
    <div
      className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground"
      style={cssMotionVars}
      data-testid="shanghai-2077-atlas-lab"
      data-layout-variant={layoutVariant}
      data-stage-state={stageState}
      data-earth-active={earthActive ? "true" : "false"}
      data-coverage-pct={metrics.workspaceCoveragePct.toFixed(1)}
    >
      {/* 实验原型对比顶条（仅存在于独立验收页 atlas-lab.html，明确披露演示身份、两版切换、书房主题与可量化画布徽标） */}
      <header
        aria-label="B1 世界地图原型对比实验栏"
        data-testid="atlas-lab-experiment-bar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/55 px-3 py-1.5 text-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            data-testid="demo-disclosure-badge"
            className="inline-flex items-center gap-1 rounded-md bg-warning/15 px-2 py-1 text-2xs font-medium text-warning ring-1 ring-warning/35"
          >
            <AlertTriangle className="size-3 shrink-0" />
            <span>{DEMO_SHANGHAI_BADGE_TEXT}</span>
          </span>

          <span className="hidden truncate font-medium text-foreground lg:inline">
            {DEMO_SHANGHAI_BOOK_TITLE}
          </span>

          {/* 两版布局核心切换器 */}
          <div
            role="group"
            aria-label="两版地图交互布局对比"
            className="flex items-center gap-0.5 rounded-lg bg-background/85 p-0.5 ring-1 ring-border"
          >
            <button
              type="button"
              aria-pressed={layoutVariant === "floating"}
              data-testid="layout-switch-floating"
              onClick={() => {
                markSwitchStart();
                setLayoutVariant("floating");
                setFloatingTreeOpen(false);
                setFloatingEvidenceOpen(false);
              }}
              className={`h-8 rounded-md px-2.5 text-xs transition-colors motion-reduce:transition-none ${
                layoutVariant === "floating"
                  ? "bg-primary/15 font-semibold text-primary ring-1 ring-primary/40"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              甲 · 全幅看地图<span className="hidden sm:inline">，点选看原句</span>
            </button>
            <button
              type="button"
              aria-pressed={layoutVariant === "docked"}
              data-testid="layout-switch-docked"
              onClick={() => {
                markSwitchStart();
                setLayoutVariant("docked");
                setDockedTreeOpen(false);
                setEvidencePinned(true);
                setDesktopEvidenceOpen(true);
                setMobileEvidenceOpen(false);
              }}
              className={`h-8 rounded-md px-2.5 text-xs transition-colors motion-reduce:transition-none ${
                layoutVariant === "docked"
                  ? "bg-primary/15 font-semibold text-primary ring-1 ring-primary/40"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              乙 · {narrow ? "地图与证据" : "分栏对证据"}<span className="hidden lg:inline">，原句常驻</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
          {/* 常驻可量化画布实测徽标 */}
          <button
            type="button"
            aria-expanded={hudOpen}
            onClick={() => setHudOpen((prev) => !prev)}
            data-testid="atlas-lab-coverage-badge"
            title="展开或收起可量化画布实测详情与操作步骤导览"
            className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-2xs font-medium transition-colors motion-reduce:transition-none ${
              metrics.workspaceCoveragePct >= 60
                ? "border-primary/35 bg-primary/10 text-primary hover:bg-primary/15"
                : "border-border bg-background text-foreground hover:bg-muted"
            }`}
          >
            <Gauge className="size-3.5 shrink-0" />
            <span>画布占比 {metrics.workspaceCoveragePct.toFixed(1)}%</span>
            <span className="hidden text-muted-foreground sm:inline">
              （{metrics.canvasWidth}×{metrics.canvasHeight} · 目标≥60%）
            </span>
          </button>

          {/* 五套书房主题选择 */}
          <select
            aria-label="书房主题切换"
            data-testid="lab-style-theme-select"
            value={styleTheme}
            onChange={(e) => {
              const val = e.currentTarget.value;
              if (isStyleThemeId(val)) setStyleTheme(val);
            }}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            {STYLE_THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            aria-label={resolvedTheme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
            title={resolvedTheme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
            data-testid="lab-color-mode-toggle"
            className="motion-reduce:transition-none"
          >
            {resolvedTheme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={handleResetDemo}
            aria-label="重置演示样书沙盒数据"
            title="重置《沪上 2077》内存演示数据到初始状态"
            data-testid="lab-reset-sandbox-btn"
            className="motion-reduce:transition-none"
          >
            <RotateCcw className="size-3.5" />
          </Button>
        </div>
      </header>

      {/* 主工作区容器（用于计算有效地图画布面积占比） */}
      <div
        ref={workspaceRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        data-testid="atlas-lab-workspace"
      >
        {/* 按需展开的可量化画布实测与操作步骤面板 */}
        {hudOpen ? (
          <Shanghai2077MetricsHud
            layoutVariant={layoutVariant}
            stageState={stageState}
            earthActive={earthActive}
            metrics={metrics}
            onClose={() => setHudOpen(false)}
          />
        ) : null}
        {layoutVariant === "floating" ? (
          /* =====================================================================
           * 版式甲：全幅世界 ＋ 按需浮层（Full-Bleed World + On-Demand Overlays）
           * 地图占满 100% 工作区，面包屑、四状态、时间轴与目录/证据全部轻量化按需浮出
           * ===================================================================== */
          <div className={`relative min-h-0 flex-1 overflow-hidden ${showingMapTools ? "grid grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_minmax(0,1fr)] max-lg:grid-cols-1 max-lg:grid-rows-[auto_auto_minmax(0,1fr)]" : "flex"}`}>
            {/* Phaser 工具使用画布左上角，实验控件另占顶部一行，窄屏自动换行。 */}
            <div
              ref={canvasHostRef}
              className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${showingMapTools ? "col-span-full row-start-2 max-lg:row-start-3" : ""}`}
              data-testid="atlas-lab-canvas-host"
            >
              {renderCoreCanvas()}
            </div>

            {/* 左上悬浮：目录呼出 + 层级面包屑胶囊（回放/试演/地球有自有返回条时自动退让） */}
            {!earthActive && stageState !== "playback" && stageState !== "rehearsal" ? (
              <div
                className={`pointer-events-auto z-20 flex max-w-[min(38vw,520px)] max-lg:max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-full bg-card/90 px-2 py-1 shadow-md backdrop-blur-md ${showingMapTools ? "col-start-1 row-start-1 m-1 w-fit" : "absolute top-3 left-3"}`}
                data-testid="floating-top-left-hud"
              >
                <Button
                  type="button"
                  variant={floatingTreeOpen ? "secondary" : "ghost"}
                  size="icon"
                  onClick={() => { setFloatingEvidenceOpen(false); setFloatingTreeOpen((prev) => !prev); }}
                  aria-label="按需展开或收起地图目录浮层"
                  aria-expanded={floatingTreeOpen}
                  data-testid="floating-tree-toggle"
                  className="motion-reduce:transition-none"
                >
                  <Layers className="size-4 text-primary" />
                </Button>
                {renderNavigationGroup()}
              </div>
            ) : null}

            {/* 右上悬浮：四状态切换 + 1步离线地球 + 证据浮卡开关 + 返回稿纸 */}
            <div
              className={`pointer-events-auto z-20 flex flex-wrap items-center justify-end gap-1.5 ${
                showingMapTools ? "col-start-2 row-start-1 p-1 max-lg:col-start-1 max-lg:row-start-2" : earthActive ? "absolute right-3 bottom-12" : "absolute right-3 top-3 max-lg:left-3 max-lg:mt-12"
              }`}
              data-testid="floating-top-right-hud"
            >
              {!earthActive && renderStageControls(true)}
              <Button
                type="button"
                variant={floatingEvidenceOpen ? "default" : "outline"}
                size="sm"
                onClick={() => { setFloatingTreeOpen(false); setFloatingEvidenceOpen((prev) => !prev); }}
                aria-expanded={floatingEvidenceOpen}
                data-testid="floating-evidence-toggle"
                className="h-9 gap-1.5 rounded-xl bg-card/90 text-xs text-foreground shadow-md backdrop-blur-md hover:bg-muted motion-reduce:transition-none"
              >
                <Eye className="size-3.5 text-primary" />
                <span>{stageState === "edit" ? "属性检查器" : "认知与原句"}</span>
              </Button>
            </div>

            {/* 左侧按需目录浮层 */}
            {floatingTreeOpen ? (
              <div
                className="pointer-events-auto absolute top-16 bottom-20 left-3 z-30 flex overflow-hidden rounded-xl border border-border bg-card/95 shadow-xl backdrop-blur-md"
                data-testid="floating-tree-overlay"
              >
                <WorldMapTree
                  width={224}
                  doc={doc}
                  activeMapId={currentMap.id}
                  onSelectMap={(id) => {
                    ctrl.navigateToMap(id, "none");
                    setFloatingTreeOpen(false);
                  }}
                  onOpenCreateWizard={(preset) => {
                    ctrl.setWizardPreset(preset ?? { mode: "child", parentMapId: currentMap.id });
                    ctrl.setWizardError(null);
                    ctrl.setWizardOpen(true);
                  }}
                  onCollapse={() => setFloatingTreeOpen(false)}
                  projection={projection}
                  perspectiveMode={canvasMode}
                />
              </div>
            ) : null}

            {/* 右侧按需浮卡：编辑态显示完整检查器，其余态显示精炼三视角证据卡 */}
            {floatingEvidenceOpen ? (
              <div
                className="pointer-events-auto absolute top-16 right-3 bottom-20 z-20 flex max-h-[calc(100%-9rem)]"
                data-testid="floating-evidence-overlay"
              >
                {stageState === "edit" && !readOnly ? (
                  <div className="flex h-full overflow-hidden rounded-xl border border-border bg-card/95 shadow-xl backdrop-blur-md">
                    <WorldAtlasInspector
                      width={312}
                      bookId={DEMO_SHANGHAI_BOOK_ID}
                      asOfChapter={asOfChapter}
                      projection={projection}
                      readOnly={readOnly}
                      onOpenChapter={handleOpenChapterQuote}
                      doc={doc}
                      currentMap={currentMap}
                      activeTab={ctrl.inspectorTab}
                      onTabChange={ctrl.setInspectorTab}
                      selection={ctrl.selection}
                      onSelectionChange={ctrl.setSelection}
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
                      onOpenRebuildDrawer={() => ctrl.setRebuildOpen(true)}
                      onOpenVersionsDrawer={() => ctrl.setVersionsOpen(true)}
                      onDeleteCurrentMap={ctrl.handleDeleteCurrentMap}
                      deletingMap={ctrl.deletingMap}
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
                      onCollapse={() => setFloatingEvidenceOpen(false)}
                    />
                  </div>
                ) : (
                  <Shanghai2077EvidencePanel
                    floating
                    pinned={false}
                    doc={doc}
                    currentMap={currentMap}
                    projection={projection}
                    asOfChapter={asOfChapter}
                    perspectiveMode={perspectiveMode}
                    povCharacter={ctrl.povCharacter}
                    selectedLocationId={selectedLocationId}
                    onSelectLocation={(locId) => ctrl.setSelection({ kind: "location", id: locId })}
                    onJumpToChapterQuote={handleOpenChapterQuote}
                    onApplyScenarioPreset={handleApplyScenarioPreset}
                    onOpenOfflineEarth={() => {
                      setFloatingEvidenceOpen(false);
                      if (!earthActive) handleToggleEarth();
                    }}
                    onClose={() => setFloatingEvidenceOpen(false)}
                  />
                )}
              </div>
            ) : null}

            {/* 底部中央悬浮：三视角与章节时间轴胶囊（试演态隐藏以免遮挡对话选项） */}
            {stageState !== "rehearsal" ? (
              <div
                className={`pointer-events-auto absolute inset-x-3 z-20 mx-auto w-fit max-w-[min(56rem,calc(100%-2rem))] overflow-hidden rounded-2xl bg-card/95 shadow-md backdrop-blur-md ${earthActive ? "bottom-12 max-sm:right-auto max-sm:ml-10" : "bottom-3"}`}
                data-testid="floating-bottom-scrubber"
              >
                {scrubber}
              </div>
            ) : null}
          </div>
        ) : (
          /* =====================================================================
           * 版式乙：地图 ＋ 可固定证据栏（Atlas + Pinnable Evidence Dock）
           * 单行紧凑控制带 + 左侧窄轨/可拖目录 + 高占比画布 + 右侧可固定/可拖宽三视角证据对照栏
           * ===================================================================== */
          <>
            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary px-3 py-1.5"
              data-testid="docked-top-toolbar"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                {!dockedTreeOpen ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => { setMobileEvidenceOpen(false); setDockedTreeOpen(true); }}
                    aria-label="展开地图目录"
                    aria-controls={dockedTreeId}
                    aria-expanded={false}
                    data-testid="docked-tree-expand-btn"
                    className="motion-reduce:transition-none"
                  >
                    <PanelLeftOpen className="size-4" />
                  </Button>
                ) : null}
                {earthActive && narrow ? <span className="truncate text-xs font-medium">{currentMap.name}</span> : renderNavigationGroup()}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {!(earthActive && narrow) && renderStageControls(false)}
                {(narrow || !evidencePinned || !dockedEvidenceOpen) ? (
                  <Button
                    type="button"
                    variant={dockedEvidenceOpen ? "secondary" : "outline"}
                    size="sm"
                    onClick={() => { if (narrow) setDockedTreeOpen(false); setDockedEvidenceOpen((prev) => !prev); }}
                    aria-expanded={dockedEvidenceOpen}
                    data-testid="docked-evidence-reopen-btn"
                    className="h-8 gap-1 text-xs motion-reduce:transition-none"
                  >
                    <Eye className="size-3.5 text-primary" />
                    {narrow && asOfChapter ? `第 ${asOfChapter} 章 · 证据` : "证据栏"}
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="relative flex min-h-0 flex-1 overflow-hidden">
              {dockedTreeOpen ? (
                <div className={narrow ? "absolute inset-y-0 left-0 z-30 flex bg-card shadow-lg" : "contents"}>
                  <WorldMapTree
                    id={dockedTreeId}
                    width={effectiveDockedTreeW}
                    doc={doc}
                    activeMapId={currentMap.id}
                    onSelectMap={(id) => ctrl.navigateToMap(id, "none")}
                    onOpenCreateWizard={(preset) => {
                      ctrl.setWizardPreset(preset ?? { mode: "child", parentMapId: currentMap.id });
                      ctrl.setWizardError(null);
                      ctrl.setWizardOpen(true);
                    }}
                    onCollapse={() => setDockedTreeOpen(false)}
                    projection={projection}
                    perspectiveMode={canvasMode}
                  />
                  {!narrow && <AtlasResizeHandle
                    side="left"
                    label="调整原型地图目录宽度"
                    controlsId={dockedTreeId}
                    width={effectiveDockedTreeW}
                    minWidth={ATLAS_TREE_MIN_WIDTH}
                    maxWidth={ATLAS_TREE_MAX_WIDTH}
                    defaultWidth={ATLAS_TREE_WIDTH}
                    onPreviewWidth={setDragDockedTreeW}
                    onCommitWidth={setDockedTreeWidth}
                    testId="docked-tree-resize-handle"
                  />}
                  </div>
              ) : null}

              <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <div
                  ref={canvasHostRef}
                  className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                  data-testid="atlas-lab-canvas-host"
                >
                  {renderCoreCanvas()}
                </div>

                {stageState !== "rehearsal" ? scrubber : null}
              </main>

              {/* 右侧证据栏：支持 Pinned（并排自由拖宽）与 Unpinned（右侧浮层） */}
              {dockedEvidenceOpen && evidencePinned ? (
                <div className={narrow ? "absolute inset-y-0 right-0 z-30 flex bg-card shadow-lg" : "contents"}>
                  {!narrow && <AtlasResizeHandle
                    side="right"
                    label="调整可固定证据栏宽度"
                    controlsId={dockedEvidenceId}
                    width={effectiveDockedEvidenceW}
                    minWidth={ATLAS_INSPECTOR_MIN_WIDTH}
                    maxWidth={dockLimit}
                    defaultWidth={DEFAULT_DOCK_WIDTH}
                    onPreviewWidth={setDragDockedEvidenceW}
                    onCommitWidth={setDockedEvidenceWidth}
                    testId="docked-evidence-resize-handle"
                  />}
                  {stageState === "edit" && !readOnly ? (
                    <WorldAtlasInspector
                      id={dockedEvidenceId}
                      width={effectiveDockedEvidenceW}
                      bookId={DEMO_SHANGHAI_BOOK_ID}
                      asOfChapter={asOfChapter}
                      projection={projection}
                      readOnly={readOnly}
                      onOpenChapter={handleOpenChapterQuote}
                      doc={doc}
                      currentMap={currentMap}
                      activeTab={ctrl.inspectorTab}
                      onTabChange={ctrl.setInspectorTab}
                      selection={ctrl.selection}
                      onSelectionChange={ctrl.setSelection}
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
                      onOpenRebuildDrawer={() => ctrl.setRebuildOpen(true)}
                      onOpenVersionsDrawer={() => ctrl.setVersionsOpen(true)}
                      onDeleteCurrentMap={ctrl.handleDeleteCurrentMap}
                      deletingMap={ctrl.deletingMap}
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
                      onCollapse={() => setDockedEvidenceOpen(false)}
                    />
                  ) : (
                    <Shanghai2077EvidencePanel
                      id={dockedEvidenceId}
                      width={effectiveDockedEvidenceW}
                      pinned
                      onTogglePin={narrow ? undefined : () => setEvidencePinned(false)}
                      onClose={() => setDockedEvidenceOpen(false)}
                      doc={doc}
                      currentMap={currentMap}
                      projection={projection}
                      asOfChapter={asOfChapter}
                      perspectiveMode={perspectiveMode}
                      povCharacter={ctrl.povCharacter}
                      selectedLocationId={selectedLocationId}
                      onSelectLocation={(locId) => ctrl.setSelection({ kind: "location", id: locId })}
                      onJumpToChapterQuote={handleOpenChapterQuote}
                      onApplyScenarioPreset={handleApplyScenarioPreset}
                      onOpenOfflineEarth={() => {
                        if (narrow) setMobileEvidenceOpen(false);
                        if (!earthActive) handleToggleEarth();
                      }}
                    />
                  )}
                </div>
              ) : null}

              {dockedEvidenceOpen && !evidencePinned ? (
                <div className="pointer-events-auto absolute top-3 right-3 bottom-16 z-20 flex">
                  <Shanghai2077EvidencePanel
                    floating
                    pinned={false}
                    onTogglePin={narrow ? undefined : () => setEvidencePinned(true)}
                    onClose={() => setDockedEvidenceOpen(false)}
                    doc={doc}
                    currentMap={currentMap}
                    projection={projection}
                    asOfChapter={asOfChapter}
                    perspectiveMode={perspectiveMode}
                    povCharacter={ctrl.povCharacter}
                    selectedLocationId={selectedLocationId}
                    onSelectLocation={(locId) => ctrl.setSelection({ kind: "location", id: locId })}
                    onJumpToChapterQuote={handleOpenChapterQuote}
                    onApplyScenarioPreset={handleApplyScenarioPreset}
                    onOpenOfflineEarth={() => {
                      if (!earthActive) handleToggleEarth();
                    }}
                  />
                </div>
              ) : null}
            </div>
          </>
        )}

        {/* 隔离样书稿纸原句回看覆层（不卸载底层地图，返回时 0 损耗时恢复） */}
        {manuscriptTarget ? (
          <Shanghai2077ManuscriptModal
            chapterNumber={manuscriptTarget.chapterNumber}
            highlightQuote={manuscriptTarget.quote}
            onSelectChapter={(ch) => setManuscriptTarget({ chapterNumber: ch })}
            onBackToAtlas={() => {
              markSwitchStart();
              setManuscriptTarget(null);
            }}
          />
        ) : null}
      </div>

      {stageState === "edit" && !readOnly && ctrl.versionsOpen ? (
        <WorldMapVersionsDrawer
          open
          onOpenChange={ctrl.setVersionsOpen}
          bookId={DEMO_SHANGHAI_BOOK_ID}
          scopeKey={currentMap.id}
          scopeName={currentMap.name}
          scopeLocations={doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id)}
          layer={{ activeVersionId: currentMap.activeVersionId, versions: currentMap.versions }}
          onActivateVersion={ctrl.handleActivateVersion}
          onUpdateRecognition={ctrl.handleUpdateRecognition}
          onAddGeneratedVersion={ctrl.handleAddGeneratedVersion}
        />
      ) : null}
      {!readOnly ? (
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
      ) : null}
    </div>
  );
}
