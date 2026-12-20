/**
 * B1 沪上 2077 原型附属面板组件：
 * - 三视角证据与角色误信对照栏（支持版式甲按需浮层 & 版式乙可固定拖宽侧栏）
 * - 隔离样书稿纸原句回看覆层（验证「定位原句 ⇄ 返回地图」零丢失闭环）
 * - 可量化画布测量器与验收操作步骤面板
 */

import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Earth,
  Eye,
  Gauge,
  Pin,
  PinOff,
  Route,
  Sparkles,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { findShortestPath } from "../../../engine/world-map/spatial-query";
import {
  computeShanghai2077Projection,
  DEMO_SHANGHAI_BADGE_TEXT,
  DEMO_SHANGHAI_BOOK_TITLE,
  getShanghai2077BeliefComparison,
  SHANGHAI_2077_DEMO_CHAPTERS,
} from "./shanghai-2077-demo-data";
import {
  formatDistanceValue,
  LOCATION_KIND_META,
  type MapNode,
  type WorldAtlasDocument,
  type WorldProjectionResult,
} from "./world-map-client-types";

export type PrototypeLayoutVariant = "floating" | "docked";
export type PrototypeStageState = "browse" | "edit" | "playback" | "rehearsal";

export interface QuantifiableCanvasMetrics {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly workspaceWidth: number;
  readonly workspaceHeight: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  /** 有效地图画布占工作区面积百分比（0–100）。 */
  readonly workspaceCoveragePct: number;
  /** 有效地图画布占整屏视口面积百分比（0–100）。 */
  readonly viewportCoveragePct: number;
  readonly lastSwitchMs: number;
}

export interface EvidencePanelProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly asOfChapter: number | null | undefined;
  readonly perspectiveMode: "author" | "reader" | "pov";
  readonly povCharacter: string;
  readonly selectedLocationId?: string;
  readonly onSelectLocation: (locationId: string) => void;
  readonly onJumpToChapterQuote: (chapterNumber: number, quote: string) => void;
  readonly onApplyScenarioPreset: (preset: "misbelief-ch4" | "corrected-ch5" | "rehearsal-ch4") => void;
  readonly onOpenOfflineEarth: () => void;
  readonly pinned?: boolean;
  readonly onTogglePin?: () => void;
  readonly onClose?: () => void;
  readonly width?: number;
  readonly id?: string;
  readonly floating?: boolean;
}

export function Shanghai2077EvidencePanel({
  doc,
  currentMap,
  projection,
  asOfChapter,
  perspectiveMode,
  povCharacter,
  selectedLocationId,
  onSelectLocation,
  onJumpToChapterQuote,
  onApplyScenarioPreset,
  onOpenOfflineEarth,
  pinned = true,
  onTogglePin,
  onClose,
  width,
  id,
  floating = false,
}: EvidencePanelProps) {
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const effectiveChapter = asOfChapter ?? 6;
  const comparisons = useMemo(() => getShanghai2077BeliefComparison(effectiveChapter), [effectiveChapter]);

  // 实时用确定性寻路引擎对比「客观/读者断桥绕行」与「第4章陆沉误信陆路直达」
  const routeDiff = useMemo(() => {
    const objectiveProj = computeShanghai2077Projection(doc, {
      asOfChapter: effectiveChapter,
      perspectiveMode: "author",
    });
    const luchenProj = computeShanghai2077Projection(doc, {
      asOfChapter: effectiveChapter,
      perspectiveMode: "pov",
      povCharacter: "陆沉",
    });
    const objectiveRoute = findShortestPath(objectiveProj.map, {
      fromLocationId: "loc-hongqiao",
      toLocationId: "loc-yangshan-relay",
      asOfChapter: effectiveChapter,
      mode: "ride",
    });
    const luchenLandRoute = findShortestPath(luchenProj.map, {
      fromLocationId: "loc-hongqiao",
      toLocationId: "loc-yangshan-relay",
      asOfChapter: effectiveChapter,
      mode: "ride",
      explicitRoutesOnly: true,
    });
    return { objectiveRoute, luchenLandRoute };
  }, [doc, effectiveChapter]);

  const selectedLocation = useMemo(
    () => (selectedLocationId ? doc.locations.find((l) => l.id === selectedLocationId) : undefined),
    [doc.locations, selectedLocationId],
  );

  const selectedResidents = useMemo(
    () =>
      projection?.characterPositions
        .filter((p) => p.locationId === selectedLocationId)
        .map((p) => p.characterName) ?? [],
    [projection?.characterPositions, selectedLocationId],
  );

  const toneBadgeClass = (tone: (typeof comparisons)[number]["tone"]) => {
    switch (tone) {
      case "misbelief":
        return "bg-warning/15 text-warning ring-1 ring-warning/35";
      case "objective":
        return "bg-destructive/12 text-destructive ring-1 ring-destructive/30";
      case "reader":
        return "bg-primary/12 text-primary ring-1 ring-primary/30";
      case "corrected":
        return "bg-secondary text-secondary-foreground ring-1 ring-border";
      default:
        return "bg-muted text-muted-foreground ring-1 ring-border";
    }
  };

  return (
    <aside
      id={id}
      style={width ? { width: `${width}px` } : undefined}
      aria-label="跨城认知与原句证据栏"
      data-testid="atlas-lab-evidence-panel"
      data-floating={floating ? "true" : "false"}
      data-pinned={pinned ? "true" : "false"}
      className={
        floating
          ? "flex max-h-full w-[min(92vw,348px)] flex-col overflow-hidden rounded-xl border border-border bg-card/95 text-foreground shadow-lg backdrop-blur-md"
          : "flex h-full shrink-0 flex-col overflow-hidden border-l-2 border-primary/40 bg-card text-foreground"
      }
    >
      <div className={`flex items-center justify-between gap-2 border-b border-border px-3 py-2 ${floating ? "bg-muted/25" : "bg-primary/10"}`}>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Eye className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">{floating ? "认知与原句" : "三视角证据对照"}</span>
            <span className="shrink-0 whitespace-nowrap rounded bg-primary/12 px-1.5 py-0.5 text-2xs font-medium text-primary tabular-nums">
              第 {effectiveChapter} 章
            </span>
          </div>
          <p className="truncate text-2xs text-muted-foreground">{floating ? DEMO_SHANGHAI_BADGE_TEXT : "客观事实 · 读者已知 · 角色认知"}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onTogglePin ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onTogglePin}
              aria-label={pinned ? "取消固定证据栏（改为按需浮层）" : "固定证据栏到右侧"}
              title={pinned ? "取消固定证据栏（释放全宽地图）" : "固定证据栏到右侧"}
              data-testid="evidence-pin-toggle"
              className="motion-reduce:transition-none"
            >
              {pinned ? <Pin className="size-3.5 text-primary" /> : <PinOff className="size-3.5" />}
            </Button>
          ) : null}
          {onClose ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onClose}
              aria-label="收起证据浮层"
              title="收起证据浮层"
              data-testid="evidence-close-btn"
              className="motion-reduce:transition-none"
            >
              <X className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
        {/* 快速定位核心冲突按钮组 */}
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/35 p-2">
          <button
            type="button"
            onClick={() => onApplyScenarioPreset("misbelief-ch4")}
            aria-label="第4章陆沉误信"
            data-testid="preset-misbelief-ch4-btn"
            className={`inline-flex min-h-8 flex-1 items-center justify-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors motion-reduce:transition-none ${
              effectiveChapter === 4 && perspectiveMode === "pov" && povCharacter === "陆沉"
                ? "bg-primary text-primary-foreground"
                : "bg-background text-foreground ring-1 ring-border hover:bg-muted"
            }`}
          >
            <AlertTriangle className="size-3 shrink-0" />
            第4章误信
          </button>
          <button
            type="button"
            onClick={() => onApplyScenarioPreset("corrected-ch5")}
            aria-label="第5章断桥核实"
            data-testid="preset-corrected-ch5-btn"
            className="inline-flex min-h-8 flex-1 items-center justify-center gap-1 rounded-md bg-background px-2 text-2xs text-foreground ring-1 ring-border transition-colors motion-reduce:transition-none hover:bg-muted"
          >
            <CheckCircle2 className="size-3 shrink-0" />
            第5章核实
          </button>
          <button
            type="button"
            onClick={() => onApplyScenarioPreset("rehearsal-ch4")}
            data-testid="preset-rehearsal-ch4-btn"
            className="inline-flex min-h-8 w-full items-center justify-center gap-1 rounded-md bg-background px-2 text-2xs text-foreground ring-1 ring-border transition-colors motion-reduce:transition-none hover:bg-muted"
          >
            <Sparkles className="size-3 shrink-0 text-primary" />
            从虹桥开始角色试演
          </button>
        </div>

        {/* 当前选中地点速览 */}
        {selectedLocation ? (
          <section className="space-y-1.5 rounded-lg bg-secondary/45 p-2.5" data-testid="evidence-selected-location">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground">{selectedLocation.name}</span>
              <span className="text-2xs text-muted-foreground">
                {LOCATION_KIND_META[selectedLocation.kind]?.label ?? selectedLocation.kind}
              </span>
            </div>
            {selectedLocation.summary ? (
              <p className="leading-relaxed text-muted-foreground">{selectedLocation.summary}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 text-2xs tabular-nums text-muted-foreground">
              {(selectedLocation.legacyGeo ?? selectedLocation.geo) ? (
                <span>
                  坐标 {(selectedLocation.legacyGeo ?? selectedLocation.geo)!.lat.toFixed(2)}°N, {(selectedLocation.legacyGeo ?? selectedLocation.geo)!.lng.toFixed(2)}°E
                </span>
              ) : null}
              {selectedResidents.length > 0 ? (
                <span className="text-primary">本章在位：{selectedResidents.join("、")}</span>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 三视角认知与误信对照 */}
        <section className="space-y-2" aria-label="三视角认知对照">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-foreground">跨海旧桥 · 三视角认知对照</span>
            <button
              type="button"
              onClick={() => onSelectLocation("loc-hangzhou-bay-bridge")}
              className="min-h-8 rounded px-2 text-2xs text-primary transition-colors hover:bg-primary/10"
            >
              定位断桥
            </button>
          </div>

          <div className="space-y-2">
            {comparisons.map((item) => (
              <article
                key={item.id}
                data-testid={`belief-card-${item.id}`}
                className="space-y-1.5 rounded-lg bg-background/80 p-2.5 ring-1 ring-border/70"
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium text-foreground">{item.perspectiveLabel}</span>
                  <span className={`rounded px-1.5 py-0.5 text-2xs font-medium ${toneBadgeClass(item.tone)}`}>
                    {item.statusShort}
                  </span>
                </div>
                <p className="leading-relaxed text-muted-foreground">{item.summary}</p>
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-2xs text-muted-foreground tabular-nums">演示样书 · 第 {item.chapterNumber} 章</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onJumpToChapterQuote(item.chapterNumber, item.evidenceText)}
                    data-testid={`jump-quote-${item.id}`}
                    className="h-8 gap-1 px-2 text-2xs text-primary motion-reduce:transition-none"
                  >
                    <BookOpen className="size-3" />
                    回看第{item.chapterNumber}章原句
                  </Button>
                </div>
              </article>
            ))}
          </div>
        </section>

        {/* 跨城路线计算差异（虹桥 → 洋山） */}
        <section className="space-y-1.5 rounded-lg bg-muted/30 p-2.5 tabular-nums" data-testid="cross-city-route-diff">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <Route className="size-3.5 text-primary" />
            <span>跨城移动寻路对照（虹桥 → 洋山）</span>
          </div>
          <div className="space-y-1 text-2xs">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground">陆沉认知陆路：</span>
              <span className="font-medium text-foreground">
                {routeDiff.luchenLandRoute.reachable
                  ? `${formatDistanceValue(routeDiff.luchenLandRoute.totalDistance, "km")} · ${routeDiff.luchenLandRoute.formattedDuration}（经跨海旧桥）`
                  : "陆路已断 · 需改走外滩水路"}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground">客观实际可达：</span>
              <span className="font-medium text-foreground">
                {effectiveChapter >= 3
                  ? "陆路封闭（七号墩坍塌）· 改走外滩防波堤水路 86 km"
                  : `${formatDistanceValue(routeDiff.objectiveRoute.totalDistance, "km")} · 陆路畅通`}
              </span>
            </div>
          </div>
        </section>

        {/* 按需展开：地理配准、经纬度与地图资源维护（默认折叠不打扰浏览） */}
        <section className="rounded-lg bg-muted/25 ring-1 ring-border/60">
          <button
            type="button"
            aria-expanded={maintenanceOpen}
            onClick={() => setMaintenanceOpen((prev) => !prev)}
            data-testid="toggle-geo-maintenance"
            className="flex min-h-9 w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <span className="flex items-center gap-1.5">
              <Compass className="size-3.5" />
              配准 · 经纬度 · 离线资源维护（按需）
            </span>
            {maintenanceOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>

          {maintenanceOpen ? (
            <div className="space-y-2 border-t border-border/60 px-3 py-2.5 text-2xs tabular-nums" data-testid="geo-maintenance-drawer">
              {currentMap.geoRegistration ? (
                <div className="space-y-1 text-muted-foreground">
                  <div>投影基准：{currentMap.geoRegistration.crs} · {currentMap.geoRegistration.projection}</div>
                  <div>
                    经纬框：{currentMap.geoRegistration.west}°E – {currentMap.geoRegistration.east}°E，
                    {currentMap.geoRegistration.south}°N – {currentMap.geoRegistration.north}°N
                  </div>
                  <div>背景年份：{doc.futureEarthYear ?? 2077} 年（保留现代海岸线参考与离线细街样区）</div>
                </div>
              ) : (
                <p className="text-muted-foreground">当前子图继承父图长三角坐标框，可在离线地球视图微调配准。</p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onOpenOfflineEarth}
                className="h-8 w-full gap-1.5 text-xs motion-reduce:transition-none"
              >
                <Earth className="size-3.5" />
                在离线地球中打开配准与地图包面板
              </Button>
            </div>
          ) : null}
        </section>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// 隔离样书稿纸原句回看覆层（验证「地图 ⇄ 稿纸」零状态损耗返回体验）
// ---------------------------------------------------------------------------

export function Shanghai2077ManuscriptModal({
  chapterNumber,
  highlightQuote,
  onSelectChapter,
  onBackToAtlas,
}: {
  readonly chapterNumber: number;
  readonly highlightQuote?: string;
  readonly onSelectChapter: (chapterNumber: number) => void;
  readonly onBackToAtlas: () => void;
}) {
  const chapter = SHANGHAI_2077_DEMO_CHAPTERS.find((c) => c.chapterNumber === chapterNumber)
    ?? SHANGHAI_2077_DEMO_CHAPTERS[3]!;

  return (
    <div
      role="region"
      aria-label="隔离样书演示稿纸"
      data-testid="atlas-lab-manuscript-view"
      className="absolute inset-0 z-30 flex flex-col overflow-hidden bg-background text-foreground"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={onBackToAtlas}
            data-testid="back-to-atlas-from-manuscript"
            className="h-8 gap-1.5 text-xs motion-reduce:transition-none"
          >
            <ArrowLeft className="size-3.5" />
            返回世界地图（保留原视口与状态）
          </Button>
          <span className="text-xs font-semibold text-foreground">{DEMO_SHANGHAI_BOOK_TITLE}</span>
          <span className="rounded bg-warning/15 px-2 py-0.5 text-2xs text-warning">{DEMO_SHANGHAI_BADGE_TEXT}</span>
        </div>

        <div className="flex items-center gap-1 tabular-nums" role="tablist" aria-label="演示样书章节切换">
          {SHANGHAI_2077_DEMO_CHAPTERS.map((ch) => (
            <button
              key={ch.chapterNumber}
              type="button"
              role="tab"
              aria-selected={ch.chapterNumber === chapter.chapterNumber}
              onClick={() => onSelectChapter(ch.chapterNumber)}
              className={`h-8 rounded-md px-2.5 text-xs transition-colors motion-reduce:transition-none ${
                ch.chapterNumber === chapter.chapterNumber
                  ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              第{ch.chapterNumber}章
            </button>
          ))}
        </div>
      </header>

      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-4 overflow-y-auto px-6 py-8">
        <div className="space-y-1 border-b border-border pb-4">
          <p className="text-xs text-muted-foreground tabular-nums">
            第 {chapter.chapterNumber} 章 · 故事时间 {chapter.storyTimeLabel}
          </p>
          <h2 className="font-serif text-2xl font-semibold text-foreground">{chapter.title}</h2>
          <p className="text-xs text-muted-foreground">{chapter.summary}</p>
        </div>

        <div className="space-y-4 font-serif text-base leading-loose text-foreground">
          {chapter.paragraphs.map((para, idx) => {
            const matched = Boolean(highlightQuote && (para.includes(highlightQuote) || highlightQuote.includes(para)));
            return (
              <p
                key={idx}
                data-highlighted={matched ? "true" : "false"}
                className={
                  matched
                    ? "rounded-md border-l-4 border-primary bg-primary/10 px-4 py-2.5 text-foreground"
                    : "px-1"
                }
              >
                {para}
              </p>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 可量化画布测量面板与验收操作步骤导览
// ---------------------------------------------------------------------------

export function Shanghai2077MetricsHud({
  layoutVariant,
  stageState,
  earthActive,
  metrics,
  onClose,
}: {
  readonly layoutVariant: PrototypeLayoutVariant;
  readonly stageState: PrototypeStageState;
  readonly earthActive: boolean;
  readonly metrics: QuantifiableCanvasMetrics;
  readonly onClose: () => void;
}) {
  const meetsTarget = metrics.workspaceCoveragePct >= 60;

  return (
    <section
      aria-label="可量化画布实测与操作导览"
      data-testid="atlas-lab-metrics-panel"
      className="absolute inset-x-0 top-0 z-40 max-h-[55dvh] overflow-y-auto border-b border-border bg-card shadow-lg px-4 py-3 text-xs text-foreground"
    >
      <div className="mx-auto flex max-w-7xl flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gauge className="size-4 text-primary" />
            <span className="font-semibold">B1 可量化画布实测指标与入口操作步骤</span>
            <span className="rounded bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
              当前版式：{layoutVariant === "floating" ? "全幅世界＋按需浮层" : "地图＋可固定证据栏"} · 状态：{stageState}
              {earthActive ? "（离线地球）" : ""}
            </span>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} className="h-8 gap-1 text-xs">
            <X className="size-3.5" />
            收起量化面板
          </Button>
        </div>

        <div className="grid gap-3 md:grid-cols-4 tabular-nums">
          <div className="rounded-lg bg-muted/35 p-2.5">
            <div className="text-2xs text-muted-foreground">画布占工作区比例（含浮层下方）</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span
                data-testid="metric-workspace-coverage"
                className={`text-lg font-bold ${meetsTarget ? "text-primary" : "text-warning"}`}
              >
                {metrics.workspaceCoveragePct.toFixed(1)}%
              </span>
              <span className="text-2xs text-muted-foreground">
                目标 ≥60% {meetsTarget ? "（达标）" : "（窄屏/工具态）"}
              </span>
            </div>
          </div>

          <div className="rounded-lg bg-muted/35 p-2.5">
            <div className="text-2xs text-muted-foreground">画布像素尺寸 / 视口像素尺寸</div>
            <div className="mt-1 font-semibold" data-testid="metric-canvas-dimensions">
              {metrics.canvasWidth}×{metrics.canvasHeight} px
              <span className="ml-1.5 font-normal text-2xs text-muted-foreground">
                / 视口 {metrics.viewportWidth}×{metrics.viewportHeight}（整屏占比 {metrics.viewportCoveragePct.toFixed(1)}%）
              </span>
            </div>
          </div>

          <div className="rounded-lg bg-muted/35 p-2.5">
            <div className="text-2xs text-muted-foreground">核心路径操作步数对比</div>
            <div className="mt-1 space-y-0.5 text-2xs">
              <div>直达离线地球：<strong>1 步</strong>（旧下拉菜单 2 步）</div>
              <div>查误信跳原句再回图：<strong>1 + 1 步</strong>（零状态丢失）</div>
            </div>
          </div>

          <div className="rounded-lg bg-muted/35 p-2.5">
            <div className="text-2xs text-muted-foreground">布局 / 状态热切耗时与隔离边界</div>
            <div className="mt-1 space-y-0.5 text-2xs">
              <div data-testid="metric-switch-ms">最近切换耗时：<strong>{metrics.lastSwitchMs.toFixed(1)} ms</strong></div>
              <div>数据隔离：仅内存 `demo-shanghai-2077`，零写库</div>
            </div>
          </div>
        </div>

        <ol className="grid gap-2 rounded-lg bg-background/70 p-2.5 text-2xs text-muted-foreground md:grid-cols-4">
          <li>
            <strong className="text-foreground">1. 对比两版布局：</strong>点击顶栏「全幅世界＋按需浮层」与「地图＋可固定证据栏」，观察画布占比（不扣除悬浮控件）及证据栏拖拽/固定体验。
          </li>
          <li>
            <strong className="text-foreground">2. 浏览与离线地球：</strong>默认浏览态点「离线地球」1 步直达现代/历史/平行/未来（2077）底图；配准与街道资源默认收起，按需展开。
          </li>
          <li>
            <strong className="text-foreground">3. 按章回放与角色误信：</strong>切到「按章回放」（Phaser 批绘画布）或点「第4章陆沉误信」，对比作者/读者断桥红叉 vs 陆沉第4章误信畅通、第5章纠正。
          </li>
          <li>
            <strong className="text-foreground">4. 角色试演与回稿纸：</strong>切到「角色试演」（Phaser 纸纹舞台），让陆沉南下验证断桥受阻并切换「分支一/二」验证隔离；点「回看原句 / 返回稿纸」验证往返闭环。
          </li>
        </ol>
      </div>
    </section>
  );
}
