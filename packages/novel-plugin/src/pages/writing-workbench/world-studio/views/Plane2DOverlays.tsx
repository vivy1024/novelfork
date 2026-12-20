/**
 * 2D 平面图专用覆盖元素（返工计划 §4.5）：
 * - 比例尺（仅 `frame.extentKm` 有值时显示，Azgaar 取整 5 段随缩放重算）
 * - 简版指北针
 * - 自动图例（仅列本图实际用到的地点类型、路线类型、势力颜色）+ 数值属性「按 <键> 着色」专题开关
 * - 测距结果悬浮卡（路线耗时或直线估算）
 */

import { memo } from "react";
import { Compass, Palette, Ruler, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  computeScaleBar,
  formatDistanceValue,
  formatDurationHours,
  LOCATION_KIND_META,
  resolveFactionColor,
  TERRAIN_META,
  type FactionTerritory,
  type MapNode,
  type ShortestPathResult,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "../world-map-client-types";
import { LOCATION_KIND_ACCENT, ROUTE_TERRAIN_STROKE } from "../WorldMapNodes";

export interface MeasureOverlayState {
  readonly fromLabel: string;
  readonly toLabel?: string;
  readonly loading?: boolean;
  readonly straightKm?: number;
  readonly straightEstimatedHours?: number;
  readonly routeResult?: ShortestPathResult | null;
  readonly error?: string | null;
}

export interface Plane2DOverlaysProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly mapLocations: readonly WorldLocationNode[];
  readonly mapEdges: readonly WorldRouteEdge[];
  readonly canvasWidth: number;
  readonly zoom: number;
  readonly numericAttrKeys: readonly string[];
  readonly thematicAttrKey: string | null;
  readonly onThematicAttrKeyChange: (key: string | null) => void;
  readonly thematicRange?: { readonly min: number; readonly max: number } | null;
  readonly measureState: MeasureOverlayState | null;
  readonly onClearMeasure: () => void;
}

export const Plane2DOverlays = memo(function Plane2DOverlays({
  doc,
  currentMap,
  mapLocations,
  mapEdges,
  canvasWidth,
  zoom,
  numericAttrKeys,
  thematicAttrKey,
  onThematicAttrKeyChange,
  thematicRange,
  measureState,
  onClearMeasure,
}: Plane2DOverlaysProps) {
  const extentKm = currentMap.frame.kind === "2d" ? currentMap.frame.extentKm : undefined;
  const northUp = currentMap.frame.kind === "2d" ? currentMap.frame.northUp : true;

  const scaleBar = extentKm
    ? computeScaleBar({
        extentWidthKm: extentKm.w,
        canvasWidthPx: canvasWidth,
        zoom,
      })
    : null;

  // 自动图例：只收集本图实际用到的地点类型、路线类型、势力颜色
  const usedKinds = Array.from(new Set<WorldLocationKind>(mapLocations.map((l) => l.kind)));
  const usedTerrains = Array.from(new Set<WorldRouteTerrain>(mapEdges.map((e) => e.terrain)));
  const usedFactionIds = new Set(mapLocations.map((l) => l.factionId).filter((id): id is string => Boolean(id)));
  const usedFactions: FactionTerritory[] = doc.factions.filter((f) => usedFactionIds.has(f.id));
  const showLegend = usedKinds.length > 0 || usedTerrains.length > 0 || usedFactions.length > 0 || numericAttrKeys.length > 0;

  return (
    <>
      {/* 右上角：简版指北针 */}
      <div
        className="pointer-events-none absolute right-3 top-3 z-10 flex flex-col items-center rounded-lg border border-border bg-card/90 px-2 py-1.5 shadow-xs backdrop-blur-sm"
        data-testid="map-compass"
        aria-label={northUp ? "指北针：上北下南" : "指北针：非正北朝向"}
      >
        <span className="text-2xs font-semibold leading-none text-primary">N</span>
        <Compass className={`mt-0.5 size-4 text-foreground/80 ${northUp ? "" : "rotate-45"}`} />
      </div>

      {/* 顶部中偏下：测距结果卡片 */}
      {measureState ? (
        <div
          className="pointer-events-auto absolute left-3 top-3 z-20 max-w-xs rounded-lg border border-border bg-card/96 px-3 py-2 text-xs shadow-md backdrop-blur-md"
          data-testid="map-measure-card"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Ruler className="size-3.5 text-primary" />
              <span>测距</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={onClearMeasure}
              aria-label="清除测距"
            >
              <X className="size-3" />
            </Button>
          </div>
          <div className="mt-1 text-2xs text-foreground">
            {measureState.toLabel
              ? `${measureState.fromLabel} → ${measureState.toLabel}`
              : `起点：${measureState.fromLabel}（请点击第二个地点或画布位置）`}
          </div>
          {measureState.loading ? (
            <div className="mt-1 text-2xs text-muted-foreground">正在测算最短路线…</div>
          ) : null}
          {measureState.routeResult ? (
            measureState.routeResult.reachable ? (
              <div className="mt-1 space-y-0.5 text-2xs tabular-nums">
                <div className="text-foreground">
                  沿登记路线：<strong>{formatDistanceValue(measureState.routeResult.totalDistance, doc.scale.unit)}</strong>
                  {" · "}
                  <strong>{measureState.routeResult.formattedDuration || formatDurationHours(measureState.routeResult.totalHours)}</strong>
                </div>
                <div className="text-muted-foreground">
                  途经：{measureState.routeResult.path.map((p) => p.name).join(" → ")}
                </div>
              </div>
            ) : (
              <div className="mt-1 text-2xs text-warning">两地暂无可达登记路线。</div>
            )
          ) : null}
          {measureState.straightKm !== undefined ? (
            <div className="mt-1 text-2xs text-muted-foreground tabular-nums">
              直线估算：{measureState.straightKm < 1
                ? `${Math.round(measureState.straightKm * 1000)} m`
                : `${measureState.straightKm.toFixed(1)} km`}
              {measureState.straightEstimatedHours !== undefined
                ? `（步行约 ${formatDurationHours(measureState.straightEstimatedHours)}，估算）`
                : "（估算）"}
            </div>
          ) : null}
          {measureState.error ? (
            <div className="mt-1 text-2xs text-destructive">{measureState.error}</div>
          ) : null}
        </div>
      ) : null}

      {/* 左下角：比例尺（仅 frame.extentKm 有值时显示） */}
      {scaleBar ? (
        <div
          className="pointer-events-none absolute bottom-3 left-3 z-10 rounded-lg border border-border bg-card/92 px-2.5 py-1.5 shadow-xs backdrop-blur-sm"
          data-testid="map-scale-bar"
          aria-label={`比例尺 ${scaleBar.label}`}
        >
          <div className="mb-1 flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
            <span>0</span>
            <span className="font-medium text-foreground">{scaleBar.label}</span>
          </div>
          <div
            className="flex h-1.5 overflow-hidden rounded-xs border border-foreground/70"
            style={{ width: `${scaleBar.totalPx}px` }}
          >
            {Array.from({ length: scaleBar.segments }).map((_, idx) => (
              <span
                key={idx}
                className={`flex-1 ${idx % 2 === 0 ? "bg-foreground/85" : "bg-background"}`}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* 自动图例（放于画布左下角比例尺上方，收紧宽度避免与右下待放置托盘冲突） */}
      {showLegend ? (
        <details open={typeof window === "undefined" || window.innerWidth >= 780}
          className={`pointer-events-auto absolute left-3 z-10 max-w-[180px] rounded-xl border border-border max-h-[50dvh] overflow-y-auto bg-card px-2 pb-1 text-2xs shadow-xs backdrop-blur-md ${
            scaleBar ? "bottom-16" : "bottom-3"
          }`}
          data-testid="map-auto-legend"
        >
          <summary className="min-h-8 cursor-pointer py-1.5 font-medium text-foreground">图例</summary>

          {usedKinds.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-1">
              {usedKinds.map((kind) => (
                <span key={kind} className="inline-flex items-center gap-1 text-muted-foreground">
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: LOCATION_KIND_ACCENT[kind] }}
                  />
                  {LOCATION_KIND_META[kind]?.label ?? kind}
                </span>
              ))}
            </div>
          ) : null}

          {usedTerrains.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-1 border-t border-border/60 pt-1.5">
              {usedTerrains.map((terrain) => (
                <span key={terrain} className="inline-flex items-center gap-1 text-muted-foreground">
                  <span
                    className="h-0.5 w-3 rounded-full"
                    style={{ backgroundColor: ROUTE_TERRAIN_STROKE[terrain] }}
                  />
                  {TERRAIN_META[terrain]?.label ?? terrain}
                </span>
              ))}
            </div>
          ) : null}

          {usedFactions.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-1 border-t border-border/60 pt-1.5">
              {usedFactions.map((faction) => (
                <span key={faction.id} className="inline-flex items-center gap-1 text-muted-foreground">
                  <span
                    className="size-2 rounded-xs"
                    style={{ backgroundColor: resolveFactionColor(faction) }}
                  />
                  {faction.name}
                </span>
              ))}
            </div>
          ) : null}

          {numericAttrKeys.length > 0 ? (
            <div className="mt-2 space-y-1 border-t border-border/60 pt-1.5" data-testid="map-thematic-toggle">
              <div className="flex items-center gap-1 text-2xs font-medium text-foreground">
                <Palette className="size-3 text-primary" />
                <span>按数值着色</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {numericAttrKeys.map((attrKey) => {
                  const active = thematicAttrKey === attrKey;
                  return (
                    <button
                      key={attrKey}
                      type="button"
                      onClick={() => onThematicAttrKeyChange(active ? null : attrKey)}
                      data-testid={`thematic-attr-${attrKey}`}
                      className={`rounded border px-1.5 py-0.5 text-2xs transition-colors ${
                        active
                          ? "border-primary bg-primary/15 font-medium text-primary"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      按 {attrKey} 着色
                    </button>
                  );
                })}
              </div>
              {thematicAttrKey && thematicRange ? (
                <div className="flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
                  <span>{thematicRange.min}</span>
                  <span className="mx-1.5 h-1.5 flex-1 rounded-full bg-gradient-to-r from-primary/25 via-primary/65 to-destructive/80" />
                  <span>{thematicRange.max}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </details>
      ) : null}
    </>
  );
});
