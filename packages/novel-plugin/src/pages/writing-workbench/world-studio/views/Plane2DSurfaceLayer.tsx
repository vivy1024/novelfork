/**
 * 2D 平面图表面层（挂载在 React Flow `<ViewportPortal>` 内）。
 *
 * 按层序叠加：
 * 1. `picture-2d` 激活底图图片（object-contain，0–1 坐标不漂移）或 `sketch-2d` 10% 透明度网格；
 * 2. 势力范围多边形（OnlyWorlds Zone）与正在绘制的多边形草稿；
 * 3. 手绘标注 Canvas（笔触 / roughjs 图形 / 矢量图章 / 舆图文字）；
 * 4. 角色轨迹层（阶段 5：截至投影章的虚线折线 + 最新落位圆点标签，zIndex 0 不遮挡地点节点）；
 * 5. 战争迷雾开荒层（`WorldMapFogLayer`，仅主角视角激活）。
 */

import { memo, useEffect, useRef } from "react";

import { drawAnnotationsToCanvas } from "../map-drawing-kit";
import {
  pos2DToCanvas,
  resolveFactionColor,
  type DisclosureState,
  type FactionTerritory,
  type FactionZone,
  type MapNode,
  type MapShapeType,
  type Pos2D,
  type WorldLocationNode,
  type WorldMapAnnotation,
} from "../world-map-client-types";
import { WorldMapFogLayer } from "../WorldMapFogLayer";

export interface Plane2DSurfaceLayerProps {
  readonly currentMap: MapNode;
  readonly canvasW: number;
  readonly canvasH: number;
  readonly colorMode: "light" | "dark";
  readonly basemapImageUrl: string | null;
  readonly showSketchGrid: boolean;
  readonly mapZones: readonly FactionZone[];
  readonly zoneDraftPoints: readonly Pos2D[];
  readonly factionById: ReadonlyMap<string, FactionTerritory>;
  readonly mapAnnotations: readonly WorldMapAnnotation[];
  readonly activeStrokePoints: readonly [number, number][] | null;
  readonly activeShapeDraft: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | null;
  readonly drawColor: string;
  readonly strokeSize: number;
  readonly shapeType: MapShapeType;
  readonly perspectiveMode: "author" | "pov";
  readonly mapLocations: readonly WorldLocationNode[];
  readonly disclosureByLocationId: Readonly<Record<string, { readonly state: DisclosureState }>>;
  readonly reducedMotion: boolean;
  /** 角色历史轨迹（已按章排序、已过滤到本图与投影章）。 */
  readonly characterTracks?: readonly Plane2DCharacterTrack[];
  /** 最新落位过渡时长（ms）；减少动效时为 0（立即跳变）。 */
  readonly trackTransitionMs?: number;
}

export interface Plane2DCharacterTrack {
  readonly characterName: string;
  readonly staleSinceChapter?: number;
  readonly points: readonly { readonly pos: Pos2D; readonly chapterNumber: number }[];
}

const TRACK_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"] as const;

function trackColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return TRACK_COLORS[hash % TRACK_COLORS.length]!;
}

export const Plane2DSurfaceLayer = memo(function Plane2DSurfaceLayer({
  currentMap,
  canvasW,
  canvasH,
  colorMode,
  basemapImageUrl,
  showSketchGrid,
  mapZones,
  zoneDraftPoints,
  factionById,
  mapAnnotations,
  activeStrokePoints,
  activeShapeDraft,
  drawColor,
  strokeSize,
  shapeType,
  perspectiveMode,
  mapLocations,
  disclosureByLocationId,
  reducedMotion,
  characterTracks = [],
  trackTransitionMs = 220,
}: Plane2DSurfaceLayerProps) {
  const drawCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvasW, canvasH);
    const previewItems: WorldMapAnnotation[] = [...mapAnnotations];
    if (activeStrokePoints && activeStrokePoints.length >= 2) {
      previewItems.push({
        id: "__draft_stroke__",
        kind: "stroke",
        points: activeStrokePoints as [number, number][],
        color: drawColor,
        size: strokeSize,
        opacity: 0.9,
        tool: "pen",
      });
    }
    if (activeShapeDraft) {
      previewItems.push({
        id: "__draft_shape__",
        kind: "shape",
        shapeType,
        x: activeShapeDraft.x,
        y: activeShapeDraft.y,
        width: activeShapeDraft.w,
        height: activeShapeDraft.h,
        color: drawColor,
        strokeWidth: Math.max(1.5, Math.min(12, strokeSize * 0.5)),
        opacity: 0.9,
        roughness: 1.3,
        seed: 1024,
      });
    }
    drawAnnotationsToCanvas(ctx, canvas, previewItems, colorMode === "dark");
  }, [activeShapeDraft, activeStrokePoints, canvasH, canvasW, colorMode, drawColor, mapAnnotations, shapeType, strokeSize]);

  return (
    <>
      <div
        className="pointer-events-none absolute left-0 top-0 overflow-hidden rounded-md border border-border bg-card shadow-xs"
        style={{ width: `${canvasW}px`, height: `${canvasH}px`, zIndex: -1 }}
        data-testid="plane-2d-surface"
      >
        {currentMap.kind === "picture-2d" && basemapImageUrl ? (
          <img
            src={basemapImageUrl}
            alt={currentMap.name}
            className="size-full select-none object-contain"
            draggable={false}
            data-testid="plane-2d-basemap-image"
          />
        ) : null}

        {currentMap.kind === "sketch-2d" && showSketchGrid ? (
          <svg
            width={canvasW}
            height={canvasH}
            className="absolute inset-0 text-foreground opacity-10"
            data-testid="sketch-2d-grid"
            aria-hidden="true"
          >
            <defs>
              <pattern id={`sketch-grid-${currentMap.id}`} width="40" height="40" patternUnits="userSpaceOnUse">
                <path d="M 40 0 L 0 0 0 40" fill="none" stroke="currentColor" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill={`url(#sketch-grid-${currentMap.id})`} />
          </svg>
        ) : null}

        {(mapZones.length > 0 || zoneDraftPoints.length > 0) ? (
          <svg
            width={canvasW}
            height={canvasH}
            viewBox={`0 0 ${canvasW} ${canvasH}`}
            className="pointer-events-none absolute inset-0"
            data-testid="plane-2d-zones-layer"
          >
            {mapZones.map((zone) => {
              const faction = factionById.get(zone.factionId);
              const stroke = zone.color ?? (faction ? resolveFactionColor(faction) : "var(--primary)");
              const pointsStr = zone.points
                .map((pt) => {
                  const c = pos2DToCanvas(pt, canvasW, canvasH);
                  return `${c.x.toFixed(1)},${c.y.toFixed(1)}`;
                })
                .join(" ");
              return (
                <polygon
                  key={zone.id}
                  points={pointsStr}
                  fill={stroke}
                  fillOpacity={0.14}
                  stroke={stroke}
                  strokeWidth={2}
                  strokeDasharray="6 4"
                />
              );
            })}
            {zoneDraftPoints.length >= 2 ? (
              <polyline
                points={zoneDraftPoints.map((pt) => {
                  const c = pos2DToCanvas(pt, canvasW, canvasH);
                  return `${c.x.toFixed(1)},${c.y.toFixed(1)}`;
                }).join(" ")}
                fill="none"
                stroke="var(--primary)"
                strokeWidth={2}
                strokeDasharray="4 3"
              />
            ) : null}
          </svg>
        ) : null}

        <canvas
          ref={drawCanvasRef}
          width={canvasW}
          height={canvasH}
          className="pointer-events-none absolute inset-0"
          data-testid="plane-2d-annotations-canvas"
        />
      </div>

      {characterTracks.length > 0 ? (
        <svg
          width={canvasW}
          height={canvasH}
          viewBox={`0 0 ${canvasW} ${canvasH}`}
          className="pointer-events-none absolute left-0 top-0 overflow-visible"
          style={{ zIndex: 0 }}
          data-testid="plane-2d-character-tracks"
          aria-hidden="true"
        >
          {characterTracks.map((track) => {
            const color = trackColor(track.characterName);
            const canvasPts = track.points.map((pt) => pos2DToCanvas(pt.pos, canvasW, canvasH));
            const latest = canvasPts[canvasPts.length - 1]!;
            const transitionMs = reducedMotion ? 0 : trackTransitionMs;
            return (
              <g key={track.characterName} data-testid={`plane-2d-track-${track.characterName}`}>
                {canvasPts.length >= 2 ? (
                  <polyline
                    points={canvasPts.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ")}
                    fill="none"
                    stroke={color}
                    strokeOpacity={0.55}
                    strokeWidth={2}
                    strokeDasharray="5 5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : null}
                <g
                  data-testid={`plane-2d-track-head-${track.characterName}`}
                  data-transition-ms={transitionMs}
                  style={{
                    transform: `translate(${latest.x.toFixed(1)}px, ${latest.y.toFixed(1)}px)`,
                    transition: transitionMs > 0 ? `transform ${transitionMs}ms var(--motion-map-ease-out, ease-out)` : "none",
                  }}
                >
                  <circle
                    r={5}
                    fill={track.staleSinceChapter ? "var(--background)" : color}
                    fillOpacity={0.9}
                    stroke={track.staleSinceChapter ? "var(--warning)" : "var(--background)"}
                    strokeWidth={1.5}
                  />
                  <text
                    x={8}
                    y={-8}
                    className="text-2xs tabular-nums"
                    fill="var(--foreground)"
                    stroke="var(--background)"
                    strokeWidth={3}
                    paintOrder="stroke"
                  >
                    {track.characterName}{track.staleSinceChapter ? (track.staleSinceChapter === track.points.at(-1)?.chapterNumber ? "（手标待复核）" : "（上次确认）") : ""}
                  </text>
                </g>
              </g>
            );
          })}
        </svg>
      ) : null}

      <WorldMapFogLayer
        width={canvasW}
        height={canvasH}
        active={perspectiveMode === "pov"}
        locations={mapLocations}
        disclosureByLocationId={disclosureByLocationId}
        reducedMotion={reducedMotion}
      />
    </>
  );
});
