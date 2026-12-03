/**
 * 2D 地形图 SVG 渲染层（`terrain-2d`，返工计划 §4.2 图层顺序）。
 *
 * 自下而上：海洋底色 → 陆地轮廓 → 高程晕渲 → 河流 → 山丘/森林铜版画符号 → 势力范围
 * → 路线 → 地点标记与子图框 → 三级地名（LOD）。
 *
 * 所有颜色只取主题语义令牌（`var(--…)` 与 `color-mix(in oklch, var(--…) …)`），
 * 亮/暗与五套书房主题自动联动；不提供画风切换。
 */

import { memo, useId, useMemo, type PointerEvent as ReactPointerEvent } from "react";

import type {
  GeneratedTerrainBundle,
  TerrainLabelInput,
  TerrainPlacedLabel,
  TerrainReliefIcon,
} from "../../../../engine/world-map/terrain";
import { placeTerrainLabels } from "../../../../engine/world-map/terrain";
import {
  buildEngravedForestPaths,
  buildEngravedHillPaths,
  buildEngravedMountainPaths,
  type EngravedStampPaths,
} from "../map-drawing-kit";
import type { MapMotionProfile } from "../map-motion";
import type { WorldAtlasDocument, WorldLocationNode } from "../world-map-client-types";

export interface TerrainLayerLocation {
  readonly id: string;
  readonly name: string;
  /** 画布像素坐标 */
  readonly x: number;
  readonly y: number;
  /** 标记主色（语义令牌或势力色）。 */
  readonly color: string;
  readonly childMapId?: string;
  readonly childMapCount?: number;
  readonly selected: boolean;
  readonly dimmed: boolean;
  readonly isCapital?: boolean;
}

export interface TerrainLayerRoute {
  readonly id: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stroke: string;
  readonly dashed: boolean;
  readonly selected: boolean;
  readonly highlighted: boolean;
  readonly dimmed: boolean;
}

export interface TerrainLayerZone {
  readonly id: string;
  /** SVG polygon points（画布像素）。 */
  readonly points: string;
  readonly color: string;
}

export interface TerrainBrushPreview {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly mode: "raise" | "lower";
}

export interface TerrainLayerProps {
  readonly bundle: GeneratedTerrainBundle;
  readonly width: number;
  readonly height: number;
  readonly zoom: number;
  readonly motion: MapMotionProfile;
  readonly locations: readonly TerrainLayerLocation[];
  readonly routes: readonly TerrainLayerRoute[];
  readonly zones: readonly TerrainLayerZone[];
  readonly labels: readonly TerrainPlacedLabel[];
  readonly brushPreview?: TerrainBrushPreview | null;
  readonly onLocationPointerDown?: (locationId: string, event: ReactPointerEvent<SVGGElement>) => void;
  readonly onLocationEnter?: (locationId: string) => void;
  readonly onLocationLeave?: () => void;
  readonly onLocationDoubleClick?: (locationId: string) => void;
  readonly onChildFrameDoubleClick?: (childMapId: string) => void;
  readonly onRouteClick?: (routeId: string) => void;
}

// ---------------------------------------------------------------------------
// 语义色阶（全部引用主题令牌，不出现字面色值）
// ---------------------------------------------------------------------------

const OCEAN_BASE = "color-mix(in oklch, var(--info) 14%, var(--background))";
const OCEAN_BANDS = [
  "color-mix(in oklch, var(--info) 30%, var(--background))",
  "color-mix(in oklch, var(--info) 21%, var(--background))",
] as const;
const LAND_BASE = "color-mix(in oklch, var(--chart-1) 14%, var(--card))";
const LAND_BAND_STOPS = [0, 0.15, 0.32, 0.5, 0.7, 0.86] as const;
const LAND_BANDS = [
  "color-mix(in oklch, var(--chart-1) 18%, var(--card))",
  "color-mix(in oklch, var(--chart-1) 28%, var(--card))",
  "color-mix(in oklch, var(--chart-4) 24%, var(--card))",
  "color-mix(in oklch, var(--chart-8) 32%, var(--card))",
  "color-mix(in oklch, var(--chart-8) 46%, var(--card))",
  "color-mix(in oklch, var(--muted-foreground) 16%, var(--card))",
] as const;
const RIVER_FILL = "color-mix(in oklch, var(--info) 62%, var(--background))";
const INK = "var(--foreground)";
const INK_SOFT = "var(--muted-foreground)";
const HALO = "var(--background)";

export const TERRAIN_ELEVATION_LEGEND: readonly { readonly label: string; readonly color: string }[] = [
  { label: "深海", color: OCEAN_BANDS[0] },
  { label: "浅海", color: OCEAN_BANDS[1] },
  { label: "平原", color: LAND_BANDS[0] },
  { label: "丘陵", color: LAND_BANDS[2] },
  { label: "高山", color: LAND_BANDS[4] },
  { label: "雪峰", color: LAND_BANDS[5] },
];

function landBandIndex(height: number, seaLevel: number): number {
  const t = (height - seaLevel) / Math.max(1, 100 - seaLevel);
  let idx = 0;
  for (let i = 0; i < LAND_BAND_STOPS.length; i += 1) {
    if (t >= LAND_BAND_STOPS[i]!) idx = i;
  }
  return idx;
}

function polygonToPath(polygon: readonly (readonly [number, number])[]): string {
  if (polygon.length < 3) return "";
  const [first, ...rest] = polygon;
  return `M${first![0].toFixed(1)} ${first![1].toFixed(1)}${rest.map((p) => `L${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("")}Z`;
}

/** 按高程分带合并 Voronoi 单元多边形：每带一条 path，避免上千个 DOM 节点。 */
export function buildElevationBandPaths(bundle: GeneratedTerrainBundle): {
  readonly ocean: readonly string[];
  readonly land: readonly string[];
} {
  const seaLevel = bundle.params.seaLevel;
  const ocean: string[][] = OCEAN_BANDS.map(() => []);
  const land: string[][] = LAND_BANDS.map(() => []);
  for (const cell of bundle.heightmap.cells) {
    const d = polygonToPath(cell.polygon);
    if (!d) continue;
    if (cell.height < seaLevel) {
      ocean[cell.height / Math.max(1, seaLevel) < 0.5 ? 0 : 1]!.push(d);
    } else {
      land[landBandIndex(cell.height, seaLevel)]!.push(d);
    }
  }
  return { ocean: ocean.map((parts) => parts.join("")), land: land.map((parts) => parts.join("")) };
}

/** 三级地名 LOD：碰撞胜出且当前缩放落在 [zoomMin, zoomMax] 区间内才显示。 */
export function isTerrainLabelVisibleAtZoom(label: Pick<TerrainPlacedLabel, "visible" | "zoomMin" | "zoomMax">, zoom: number): boolean {
  return label.visible && zoom >= label.zoomMin && zoom <= label.zoomMax;
}

const CITY_TIER_KINDS = new Set<WorldLocationNode["kind"]>(["capital", "city", "sect", "port"]);

function buildRegionArcPath(x: number, y: number, spanPx: number): string {
  const half = Math.max(60, Math.min(240, spanPx * 0.55));
  const lift = Math.max(12, Math.min(44, half * 0.24));
  return `M ${(x - half).toFixed(1)} ${(y + lift * 0.35).toFixed(1)} Q ${x.toFixed(1)} ${(y - lift).toFixed(1)} ${(x + half).toFixed(1)} ${(y + lift * 0.35).toFixed(1)}`;
}

/** 收集区域/都会/小地名三级输入并调用引擎排布；区域名缺弧线时补温和二次贝塞尔弧。 */
export function computeTerrainPlacedLabels(
  doc: WorldAtlasDocument,
  visibleLocations: readonly WorldLocationNode[],
  locationPosMap: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
  canvasW: number,
  canvasH: number,
  zoom: number,
): TerrainPlacedLabel[] {
  const inputs: TerrainLabelInput[] = [];
  const regionSpanById = new Map<string, number>();

  for (const region of doc.regions) {
    const id = `region:${region.id}`;
    if (region.bounds) {
      const normalized = region.bounds.x <= 1 && region.bounds.width <= 1;
      const rx = normalized ? (region.bounds.x + region.bounds.width / 2) * canvasW : region.bounds.x + region.bounds.width / 2;
      const ry = normalized ? (region.bounds.y + region.bounds.height / 2) * canvasH : region.bounds.y + region.bounds.height / 2;
      const spanPx = normalized ? region.bounds.width * canvasW : region.bounds.width;
      regionSpanById.set(id, spanPx);
      inputs.push({ id, text: region.name, tier: "region", x: rx, y: ry, spanPx });
      continue;
    }
    const members = visibleLocations.filter((loc) => loc.regionId === region.id);
    if (members.length === 0) continue;
    let sumX = 0;
    let sumY = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const m of members) {
      const pt = locationPosMap.get(m.id);
      if (!pt) continue;
      sumX += pt.x;
      sumY += pt.y;
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
    }
    const spanPx = Math.max(140, maxX - minX + 120);
    regionSpanById.set(id, spanPx);
    inputs.push({ id, text: region.name, tier: "region", x: sumX / members.length, y: sumY / members.length, spanPx });
  }

  for (const loc of visibleLocations) {
    const pt = locationPosMap.get(loc.id);
    if (!pt) continue;
    inputs.push({ id: loc.id, text: loc.name, tier: CITY_TIER_KINDS.has(loc.kind) ? "city" : "minor", x: pt.x, y: pt.y });
  }

  return placeTerrainLabels(inputs, { zoom, width: canvasW, height: canvasH }).map((placed) =>
    placed.tier === "region" && !placed.arcSvgPath
      ? { ...placed, arcSvgPath: buildRegionArcPath(placed.x, placed.y, regionSpanById.get(placed.id) ?? 180) }
      : placed,
  );
}

function reliefPaths(icon: TerrainReliefIcon): EngravedStampPaths {
  if (icon.kind === "mountain") return buildEngravedMountainPaths(icon.x, icon.baseY, 16 * icon.scale);
  if (icon.kind === "hill") return buildEngravedHillPaths(icon.x, icon.baseY, 12 * icon.scale);
  return buildEngravedForestPaths(icon.x, icon.baseY, icon.scale);
}

const LABEL_FONT = `"Noto Serif SC", "Songti SC", serif`;

export const TerrainLayer = memo(function TerrainLayer({
  bundle,
  width,
  height,
  zoom,
  motion,
  locations,
  routes,
  zones,
  labels,
  brushPreview,
  onLocationPointerDown,
  onLocationEnter,
  onLocationLeave,
  onLocationDoubleClick,
  onChildFrameDoubleClick,
  onRouteClick,
}: TerrainLayerProps) {
  const uid = useId().replace(/:/g, "");
  const bands = useMemo(() => buildElevationBandPaths(bundle), [bundle]);
  const reliefs = useMemo(
    () => [...bundle.reliefs].sort((a, b) => a.baseY - b.baseY).map((icon) => ({ icon, paths: reliefPaths(icon) })),
    [bundle.reliefs],
  );
  const safeZoom = Math.max(0.05, zoom);
  const inv = 1 / safeZoom;
  const spotlightTransition = `opacity ${motion.spotlightMs}ms ${motion.easeOut}`;
  const lodTransition = `opacity ${motion.lodFadeMs}ms ${motion.easeOut}`;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="block select-none"
      data-testid="terrain-layer"
      role="img"
      aria-label="地形图"
    >
      <style>{`
        @keyframes nf-terrain-route-flow { to { stroke-dashoffset: -24; } }
        .nf-terrain-route-flow { animation: nf-terrain-route-flow var(--motion-map-route-flow, 1600ms) linear infinite; }
        @media (prefers-reduced-motion: reduce) { .nf-terrain-route-flow { animation: none; } }
      `}</style>

      {/* 1. 海洋底色 + 海深分带 */}
      <g data-terrain-layer="ocean">
        <rect width={width} height={height} fill={OCEAN_BASE} />
        {bands.ocean.map((d, i) => (d ? <path key={i} d={d} fill={OCEAN_BANDS[i]} stroke={OCEAN_BANDS[i]} strokeWidth={0.6} /> : null))}
      </g>

      {/* 2. 陆地轮廓 */}
      <g data-terrain-layer="coastline">
        {bundle.coastlines.map((coast) => (
          <path key={coast.id} d={coast.svgPath} fill={LAND_BASE} stroke="none" />
        ))}
      </g>

      {/* 3. 高程晕渲 */}
      <g data-terrain-layer="elevation">
        {bands.land.map((d, i) => (d ? <path key={i} d={d} fill={LAND_BANDS[i]} stroke={LAND_BANDS[i]} strokeWidth={0.6} /> : null))}
        {bundle.coastlines.map((coast) => (
          <path
            key={`${coast.id}-edge`}
            d={coast.svgPath}
            fill="none"
            stroke={INK}
            strokeOpacity={0.62}
            strokeWidth={1.2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </g>

      {/* 4. 河流 */}
      <g data-terrain-layer="rivers">
        {bundle.rivers.map((river) =>
          river.svgPath ? (
            <path key={river.id} d={river.svgPath} fill={RIVER_FILL} stroke={RIVER_FILL} strokeWidth={0.4} />
          ) : (
            <path key={river.id} d={river.centerLinePath} fill="none" stroke={RIVER_FILL} strokeWidth={1.4} strokeLinecap="round" />
          ),
        )}
      </g>

      {/* 5. 山丘与森林铜版画符号（按底边 y 排序保证前后遮挡） */}
      <g data-terrain-layer="reliefs" strokeLinecap="round" strokeLinejoin="round">
        {reliefs.map(({ icon, paths }) => (
          <g key={icon.id} data-relief-kind={icon.kind}>
            <path d={paths.light} fill="var(--card)" fillOpacity={icon.kind === "forest" ? 0.9 : 0.82} />
            <path d={paths.shade} fill={INK} fillOpacity={icon.kind === "forest" ? 0.3 : 0.22} />
            <path d={paths.hatch} fill="none" stroke={INK_SOFT} strokeWidth={0.7} />
            <path d={paths.outline} fill="none" stroke={INK} strokeOpacity={0.78} strokeWidth={1.1} />
            <path d={paths.detail} fill="none" stroke={INK} strokeOpacity={0.6} strokeWidth={0.85} />
          </g>
        ))}
      </g>

      {/* 6. 势力范围 */}
      <g data-terrain-layer="zones">
        {zones.map((zone) => (
          <polygon
            key={zone.id}
            points={zone.points}
            fill={zone.color}
            fillOpacity={0.12}
            stroke={zone.color}
            strokeWidth={1.6}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </g>

      {/* 7. 路线 */}
      <g data-terrain-layer="routes">
        {routes.map((route) => {
          const flowing = route.selected && motion.routeFlowEnabled;
          return (
            <g key={route.id} style={{ opacity: route.dimmed ? 0.28 : 1, transition: spotlightTransition }}>
              <line
                x1={route.x1}
                y1={route.y1}
                x2={route.x2}
                y2={route.y2}
                stroke="transparent"
                strokeWidth={12}
                vectorEffect="non-scaling-stroke"
                className="cursor-pointer"
                onClick={() => onRouteClick?.(route.id)}
              />
              <line
                x1={route.x1}
                y1={route.y1}
                x2={route.x2}
                y2={route.y2}
                stroke={route.stroke}
                strokeWidth={route.selected || route.highlighted ? 2.6 : 1.6}
                strokeDasharray={route.dashed || flowing ? "8 4" : undefined}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
                className={flowing ? "nf-terrain-route-flow" : undefined}
                data-testid={`terrain-route-${route.id}`}
                data-flowing={flowing ? "true" : "false"}
              />
            </g>
          );
        })}
      </g>

      {/* 8. 地点标记与子图框 */}
      <g data-terrain-layer="locations">
        {locations.map((loc) => (
          <g
            key={loc.id}
            transform={`translate(${loc.x.toFixed(1)} ${loc.y.toFixed(1)}) scale(${inv.toFixed(4)})`}
            style={{ opacity: loc.dimmed ? 0.32 : 1, transition: spotlightTransition }}
            className="cursor-pointer"
            data-testid={`terrain-location-${loc.id}`}
            data-selected={loc.selected ? "true" : "false"}
            data-dimmed={loc.dimmed ? "true" : "false"}
            onPointerDown={(e) => {
              e.stopPropagation();
              onLocationPointerDown?.(loc.id, e);
            }}
            onPointerEnter={() => onLocationEnter?.(loc.id)}
            onPointerLeave={() => onLocationLeave?.()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onLocationDoubleClick?.(loc.id);
            }}
          >
            <title>{loc.childMapId ? `${loc.name}（双击进入子图）` : loc.name}</title>
            {loc.childMapId ? (
              <rect
                x={-14}
                y={-14}
                width={28}
                height={28}
                rx={4}
                fill="var(--card)"
                fillOpacity={0.55}
                stroke={loc.color}
                strokeWidth={1.4}
                strokeDasharray="4 3"
                data-testid={`terrain-child-frame-${loc.id}`}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onChildFrameDoubleClick?.(loc.childMapId!);
                }}
              />
            ) : null}
            {loc.selected ? <circle r={11} fill="none" stroke="var(--primary)" strokeWidth={2} /> : null}
            <circle r={loc.isCapital ? 7 : 5.5} fill={loc.color} stroke={HALO} strokeWidth={2} />
            {loc.isCapital ? <circle r={2.4} fill={HALO} /> : null}
            {loc.childMapCount && loc.childMapCount > 1 ? (
              <text x={13} y={-9} fontSize={9} fill={INK_SOFT} className="tabular-nums">
                ×{loc.childMapCount}
              </text>
            ) : null}
          </g>
        ))}
      </g>

      {/* 9. 三级地名（region 弧线 textPath；city/minor 按缩放 LOD 显隐） */}
      <g data-terrain-layer="labels" pointerEvents="none" fontFamily={LABEL_FONT}>
        {labels.map((label) => {
          const shown = isTerrainLabelVisibleAtZoom(label, safeZoom);
          const commonStyle = { opacity: shown ? 1 : 0, transition: lodTransition };
          if (label.tier === "region") {
            const fontSize = 24 / Math.sqrt(safeZoom);
            const pathId = `terrain-arc-${uid}-${label.id}`;
            return (
              <g key={label.id} style={commonStyle} data-testid={`terrain-label-${label.id}`} data-tier="region" data-lod-visible={shown ? "true" : "false"}>
                {label.arcSvgPath ? (
                  <>
                    <defs>
                      <path id={pathId} d={label.arcSvgPath} />
                    </defs>
                    <text fontSize={fontSize} letterSpacing={fontSize * 0.5} fill={INK} fillOpacity={0.72} stroke={HALO} strokeWidth={3 * inv} paintOrder="stroke" fontWeight={600}>
                      <textPath href={`#${pathId}`} startOffset="50%" textAnchor="middle">
                        {label.text}
                      </textPath>
                    </text>
                  </>
                ) : (
                  <text x={label.x} y={label.y} fontSize={fontSize} letterSpacing={fontSize * 0.5} textAnchor="middle" fill={INK} fillOpacity={0.72} stroke={HALO} strokeWidth={3 * inv} paintOrder="stroke" fontWeight={600}>
                    {label.text}
                  </text>
                )}
              </g>
            );
          }
          const fontSize = (label.tier === "city" ? 14 : 11.5) * inv;
          return (
            <text
              key={label.id}
              x={label.x}
              y={label.y - 10 * inv}
              fontSize={fontSize}
              textAnchor="middle"
              fill={label.tier === "city" ? INK : INK_SOFT}
              fontWeight={label.tier === "city" ? 600 : 400}
              stroke={HALO}
              strokeWidth={3 * inv}
              paintOrder="stroke"
              style={commonStyle}
              data-testid={`terrain-label-${label.id}`}
              data-tier={label.tier}
              data-lod-visible={shown ? "true" : "false"}
            >
              {label.text}
            </text>
          );
        })}
      </g>

      {brushPreview ? (
        <circle
          cx={brushPreview.x}
          cy={brushPreview.y}
          r={brushPreview.r}
          fill={brushPreview.mode === "raise" ? "var(--chart-8)" : "var(--info)"}
          fillOpacity={0.12}
          stroke={brushPreview.mode === "raise" ? "var(--chart-8)" : "var(--info)"}
          strokeDasharray="4 3"
          vectorEffect="non-scaling-stroke"
          pointerEvents="none"
          data-testid="terrain-brush-preview"
        />
      ) : null}
    </svg>
  );
});
