/**
 * 世界地图底图与 51mazi 风格手绘标注渲染层。
 *
 * 挂载在 React Flow `<ViewportPortal>` 内、位于地点地标与路径连线之下，与画布共享同一世界坐标系
 * （默认 2000×1000），平移缩放零偏移、零抖动：
 * - earth：Natural Earth 1:50m 官方高精度矢量海岸线 + 177+ 国际陆地国界 + d3-geo 经纬网
 *   + 长江/黄河参考水系 + 势力柔和疆域圆晕 + 古舆图装饰框与罗盘玫瑰；
 * - fantasy：逐像素 Hillshading 浮雕 + d3-contour 光滑海岸线/三层浅滩带/等高线 + Azgaar 海岸波纹
 *   + 渐宽贝塞尔河流 + 古舆图立体群山与松林符号 + 仅限陆地的 Voronoi 势力疆域；
 * - custom-image：用户上传的高清自绘/AI 地图（含 Azgaar 导出的图），支持两点定标尺；
 * - free：极简抽象空间网格（副本/星图/位面）；
 * - 上层叠加：51mazi 级手绘标注 Canvas（`perfect-freehand` 压感画笔 + `roughjs` 几何图形
 *   + 14 种矢量舆图图章 + 舆图字距排印文字 + 选中框），供画布预览与 2× 高清 PNG 导出直接复用。
 */

import { memo, useEffect, useMemo, useRef } from "react";
import { useAuthorizedMediaUrl } from "@/hooks/use-api";

import {
  EARTH_REFERENCE_RIVERS,
  geoToCanvas,
} from "../../../engine/world-map/earth-data";
import {
  generateFantasyField,
  type FactionTerritorySeed,
} from "../../../engine/world-map/fantasy-terrain";
import { getEarthAtlasLayers, type EarthAtlasResolution } from "./earth-atlas-renderer";
import { EarthTileLayer } from "./EarthTileLayer";
import {
  drawCartographicFrame,
  drawCompassRose,
  renderFantasyMapToCanvas,
} from "./fantasy-map-renderer";
import {
  drawAnnotationsToCanvas,
  getAnnotationBounds,
} from "./map-drawing-kit";
import {
  resolveFactionColor,
  type WorldMapAnnotation,
  type WorldMapBasemap,
  type WorldMapDocument,
  type WorldMapVisualStyle,
} from "./world-map-client-types";

export interface ScaleCalibrationPoint {
  readonly x: number;
  readonly y: number;
}

export interface WorldMapBasemapLayerProps {
  readonly bookId: string;
  readonly basemap: WorldMapBasemap;
  readonly map: WorldMapDocument;
  readonly colorMode: "light" | "dark";
  /** 正在子图钻取时显示柔和半透明底纹，不喧宾夺主。 */
  readonly insideSubmap?: boolean;
  /** 两点定标尺已选点（世界坐标）。 */
  readonly calibrationPoints?: readonly ScaleCalibrationPoint[];
  /** 角色跨章轨迹折线（世界坐标点序列）。 */
  readonly activeTrackPoints?: readonly { readonly x: number; readonly y: number; readonly chapterNumber: number }[];
  /** 当前正在绘制中的临时标注（随指针实时刷新，不污染已落盘列表）。 */
  readonly draftAnnotation?: WorldMapAnnotation | null;
  /** 当前选中的手绘标注 ID（显示虚线外框便于定位与删除）。 */
  readonly selectedAnnotationId?: string | null;
  /** 当前画布缩放倍率（Slice 1D：驱动地球 110m/50m LOD 与在线瓦片 z 层级）。 */
  readonly viewportZoom?: number;
  /** 在线瓦片加载失败降级提示回调。 */
  readonly onTileFallbackNotice?: (message: string) => void;
}

export interface EarthStyleColors {
  readonly oceanBg: string;
  readonly oceanRadial: string;
  readonly graticuleStroke: string;
  readonly landFill: string;
  readonly landStroke: string;
  readonly borderStroke: string;
  readonly coastGlow: string;
  readonly riverStroke: string;
  readonly frameStroke: string;
  readonly compassStroke: string;
  readonly compassFill: string;
  readonly labelColor: string;
}

export function getEarthStyleColors(
  style: WorldMapVisualStyle,
  colorMode: "light" | "dark",
): EarthStyleColors {
  if (style === "parchment") {
    return colorMode === "dark"
      ? {
          oceanBg: "#1b2024",
          oceanRadial: "rgba(54, 62, 68, 0.45)",
          graticuleStroke: "rgba(218, 192, 144, 0.12)",
          landFill: "#463b2c",
          landStroke: "rgba(224, 196, 146, 0.65)",
          borderStroke: "rgba(218, 190, 140, 0.28)",
          coastGlow: "rgba(196, 174, 132, 0.14)",
          riverStroke: "rgba(116, 168, 196, 0.68)",
          frameStroke: "rgba(214, 184, 132, 0.4)",
          compassStroke: "rgba(222, 194, 142, 0.62)",
          compassFill: "rgba(222, 194, 142, 0.2)",
          labelColor: "rgba(226, 204, 164, 0.56)",
        }
      : {
          oceanBg: "#cad6d2",
          oceanRadial: "rgba(232, 236, 224, 0.55)",
          graticuleStroke: "rgba(116, 86, 48, 0.13)",
          landFill: "#efe4ca",
          landStroke: "rgba(104, 74, 42, 0.7)",
          borderStroke: "rgba(128, 96, 56, 0.34)",
          coastGlow: "rgba(136, 118, 86, 0.15)",
          riverStroke: "rgba(68, 122, 150, 0.72)",
          frameStroke: "rgba(116, 84, 48, 0.44)",
          compassStroke: "rgba(102, 72, 40, 0.66)",
          compassFill: "rgba(120, 86, 48, 0.2)",
          labelColor: "rgba(96, 68, 38, 0.6)",
        };
  }
  if (style === "ink") {
    return colorMode === "dark"
      ? {
          oceanBg: "#13171c",
          oceanRadial: "rgba(38, 46, 58, 0.45)",
          graticuleStroke: "rgba(203, 213, 225, 0.08)",
          landFill: "#2a3038",
          landStroke: "rgba(218, 226, 236, 0.54)",
          borderStroke: "rgba(203, 213, 225, 0.22)",
          coastGlow: "rgba(203, 213, 225, 0.1)",
          riverStroke: "rgba(148, 188, 214, 0.58)",
          frameStroke: "rgba(203, 213, 225, 0.3)",
          compassStroke: "rgba(216, 224, 236, 0.55)",
          compassFill: "rgba(203, 213, 225, 0.16)",
          labelColor: "rgba(203, 213, 225, 0.48)",
        }
      : {
          oceanBg: "#e3e7ea",
          oceanRadial: "rgba(246, 248, 249, 0.6)",
          graticuleStroke: "rgba(51, 65, 85, 0.09)",
          landFill: "#f7f7f4",
          landStroke: "rgba(42, 52, 64, 0.62)",
          borderStroke: "rgba(71, 85, 105, 0.28)",
          coastGlow: "rgba(71, 85, 105, 0.12)",
          riverStroke: "rgba(84, 126, 152, 0.65)",
          frameStroke: "rgba(48, 58, 70, 0.36)",
          compassStroke: "rgba(42, 52, 64, 0.6)",
          compassFill: "rgba(60, 72, 86, 0.16)",
          labelColor: "rgba(51, 65, 85, 0.54)",
        };
  }
  // modern 现代地理舆图
  return colorMode === "dark"
    ? {
        oceanBg: "#0d1f36",
        oceanRadial: "rgba(24, 58, 94, 0.52)",
        graticuleStroke: "rgba(148, 197, 255, 0.11)",
        landFill: "#243b3f",
        landStroke: "rgba(142, 202, 236, 0.62)",
        borderStroke: "rgba(148, 197, 235, 0.25)",
        coastGlow: "rgba(56, 189, 248, 0.12)",
        riverStroke: "rgba(72, 182, 238, 0.72)",
        frameStroke: "rgba(148, 163, 184, 0.28)",
        compassStroke: "rgba(186, 210, 236, 0.54)",
        compassFill: "rgba(148, 188, 226, 0.18)",
        labelColor: "rgba(166, 208, 244, 0.5)",
      }
    : {
        oceanBg: "#b9d7ea",
        oceanRadial: "rgba(222, 240, 250, 0.6)",
        graticuleStroke: "rgba(30, 82, 130, 0.11)",
        landFill: "#ebe8d8",
        landStroke: "rgba(58, 104, 138, 0.68)",
        borderStroke: "rgba(100, 116, 139, 0.34)",
        coastGlow: "rgba(56, 138, 188, 0.14)",
        riverStroke: "rgba(38, 128, 182, 0.72)",
        frameStroke: "rgba(71, 85, 105, 0.32)",
        compassStroke: "rgba(51, 65, 85, 0.62)",
        compassFill: "rgba(71, 85, 105, 0.18)",
        labelColor: "rgba(36, 74, 108, 0.56)",
      };
}

function hexOrCssToRgba(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/u.test(trimmed)) {
    const r = Number.parseInt(trimmed.slice(1, 3), 16);
    const g = Number.parseInt(trimmed.slice(3, 5), 16);
    const b = Number.parseInt(trimmed.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return trimmed;
}

/** 真实地球高精度 Canvas 渲染器（Natural Earth 1:50m + 177+ 国界 + 浅海晕边 + 经纬网 + 罗盘）。 */
const EarthAtlasCanvas = memo(function EarthAtlasCanvas({
  width,
  height,
  style,
  colorMode,
  resolution,
}: {
  readonly width: number;
  readonly height: number;
  readonly style: WorldMapVisualStyle;
  readonly colorMode: "light" | "dark";
  readonly resolution: EarthAtlasResolution;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const colors = useMemo(() => getEarthStyleColors(style, colorMode), [style, colorMode]);
  const atlas = useMemo(() => getEarthAtlasLayers(width, height, resolution), [width, height, resolution]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // 使用 1:1 世界像素分辨率（默认 2000×1000），局部放大至 2x 仍非常清晰
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    atlas.drawToCanvas(
      ctx,
      colors,
      EARTH_REFERENCE_RIVERS.map((r) => r.points),
    );

    // 柔和七大洲大字水印标注（丝毫不抢前景地点文字）
    ctx.save();
    ctx.font = `600 24px "Noto Serif SC", "Songti SC", Georgia, serif`;
    ctx.fillStyle = colors.labelColor;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const labels: readonly { readonly text: string; readonly lat: number; readonly lng: number }[] = [
      { text: "亚 洲", lat: 42, lng: 98 },
      { text: "欧 洲", lat: 52, lng: 20 },
      { text: "非 洲", lat: 4, lng: 21 },
      { text: "北 美 洲", lat: 46, lng: -102 },
      { text: "南 美 洲", lat: -16, lng: -60 },
      { text: "大 洋 洲", lat: -25, lng: 134 },
      { text: "太 平 洋", lat: 10, lng: -152 },
      { text: "大 西 洋", lat: 22, lng: -40 },
      { text: "印 度 洋", lat: -16, lng: 78 },
    ];
    for (const lb of labels) {
      const pt = geoToCanvas({ lat: lb.lat, lng: lb.lng }, width, height);
      ctx.fillText(lb.text, pt.x, pt.y);
    }
    ctx.restore();

    drawCartographicFrame(ctx, width, height, colors.frameStroke);
    drawCompassRose(ctx, 88, height - 92, 38, colors.compassStroke, colors.compassFill);
  }, [atlas, colors, width, height]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{ width, height }}
      className="block rounded-lg"
      data-testid="earth-atlas-canvas"
    />
  );
});

/** 架空大陆高品质程序化 Canvas 渲染器（逐像素浮雕 + d3-contour + 海岸波纹 + 古舆图山林）。 */
const FantasyTerrainCanvas = memo(function FantasyTerrainCanvas({
  basemap,
  colorMode,
  factionSeeds,
}: {
  readonly basemap: WorldMapBasemap;
  readonly colorMode: "light" | "dark";
  readonly factionSeeds: readonly FactionTerritorySeed[];
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const field = useMemo(
    () =>
      generateFantasyField({
        seed: basemap.fantasySeed,
        preset: basemap.fantasyPreset,
        seaLevel: basemap.seaLevel,
        cols: 160,
        rows: 84,
      }),
    [basemap.fantasySeed, basemap.fantasyPreset, basemap.seaLevel],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    renderFantasyMapToCanvas({
      canvas,
      field,
      style: basemap.style,
      colorMode,
      factionSeeds,
      showFactionTerritories: basemap.showFactionTerritories,
      renderWidth: 1600,
      renderHeight: 800,
    });
  }, [field, basemap.style, colorMode, factionSeeds, basemap.showFactionTerritories]);

  return (
    <canvas
      ref={canvasRef}
      width={1600}
      height={800}
      style={{ width: basemap.worldWidth, height: basemap.worldHeight, imageRendering: "auto" }}
      className="block rounded-lg"
      data-testid="fantasy-terrain-canvas"
    />
  );
});

/** 51mazi 风格手绘/图形/图章/文字叠加层（独立 Canvas，重绘不触发底图重算）。 */
const MapAnnotationsCanvas = memo(function MapAnnotationsCanvas({
  width,
  height,
  annotations,
  draftAnnotation,
  selectedAnnotationId,
  colorMode,
}: {
  readonly width: number;
  readonly height: number;
  readonly annotations: readonly WorldMapAnnotation[];
  readonly draftAnnotation?: WorldMapAnnotation | null;
  readonly selectedAnnotationId?: string | null;
  readonly colorMode: "light" | "dark";
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.clearRect(0, 0, width, height);

    const list = draftAnnotation ? [...annotations, draftAnnotation] : annotations;
    if (list.length > 0) {
      drawAnnotationsToCanvas(ctx, canvas, list, colorMode === "dark");
    }

    if (selectedAnnotationId) {
      const target = annotations.find((item) => item.id === selectedAnnotationId);
      if (target) {
        const b = getAnnotationBounds(target);
        ctx.save();
        ctx.strokeStyle = "#3b82f6";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(b.x, b.y, b.width, b.height);
        ctx.restore();
      }
    }
  }, [width, height, annotations, draftAnnotation, selectedAnnotationId, colorMode]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      style={{ width, height }}
      className="pointer-events-none absolute inset-0"
      data-testid="map-annotations-canvas"
    />
  );
});

export const WorldMapBasemapLayer = memo(function WorldMapBasemapLayer({
  bookId,
  basemap,
  map,
  colorMode,
  insideSubmap = false,
  calibrationPoints = [],
  activeTrackPoints = [],
  draftAnnotation = null,
  selectedAnnotationId = null,
  viewportZoom = 1,
  onTileFallbackNotice,
}: WorldMapBasemapLayerProps) {
  const width = basemap.worldWidth;
  const height = basemap.worldHeight;
  const earthResolution: EarthAtlasResolution = viewportZoom < 0.75 ? "110m" : "50m";
  // v2：annotations 是 Record<scopeKey, list>；本层渲染顶层画布，取根图键（桥按期）。
  const annotations = map.annotations?.[map.rootMapId || "map-root"] ?? [];

  const factionSeeds = useMemo<readonly FactionTerritorySeed[]>(() => {
    const colorByFaction = new Map(map.factions.map((fac) => [fac.id, resolveFactionColor(fac)]));
    const seeds: FactionTerritorySeed[] = [];
    for (const loc of map.locations) {
      if (loc.parentLocationId || !loc.factionId) continue;
      const color = colorByFaction.get(loc.factionId);
      if (!color) continue;
      seeds.push({
        factionId: loc.factionId,
        color,
        nx: Math.max(0, Math.min(1, (typeof loc.x === "number" ? loc.x : 0) / width)),
        ny: Math.max(0, Math.min(1, (typeof loc.y === "number" ? loc.y : 0) / height)),
      });
    }
    return seeds;
  }, [map.factions, map.locations, width, height]);

  const earthFactionHalos = useMemo(() => {
    if (basemap.mode !== "earth" || !basemap.showFactionTerritories) return [];
    const colorByFaction = new Map(map.factions.map((fac) => [fac.id, resolveFactionColor(fac)]));
    return map.locations
      .filter((loc) => !loc.parentLocationId && loc.factionId && colorByFaction.has(loc.factionId))
      .map((loc) => ({
        id: loc.id,
        x: typeof loc.x === "number" ? loc.x : 0,
        y: typeof loc.y === "number" ? loc.y : 0,
        color: colorByFaction.get(loc.factionId!)!,
      }));
  }, [basemap.mode, basemap.showFactionTerritories, map.factions, map.locations]);

  const rawCustomImageUrl = basemap.mode === "custom-image"
    ? basemap.customImageAssetId
      ? `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(basemap.customImageAssetId)}/content`
      : basemap.customImageFile
        ? `/api/books/${encodeURIComponent(bookId)}/world-map/basemap-assets/${encodeURIComponent(basemap.customImageFile)}`
        : null
    : null;
  const customImageUrl = useAuthorizedMediaUrl(rawCustomImageUrl);

  const hasContent =
    basemap.mode !== "free"
    || annotations.length > 0
    || Boolean(draftAnnotation)
    || calibrationPoints.length > 0
    || activeTrackPoints.length >= 2;
  if (!hasContent) return null;

  return (
    <div
      className="pointer-events-none select-none"
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        opacity: insideSubmap ? 0.24 : 1,
        transition: "opacity 180ms ease-out",
      }}
      data-testid="world-map-basemap-layer"
      data-basemap-mode={basemap.mode}
    >
      {basemap.mode === "earth" ? (
        <>
          <EarthAtlasCanvas
            width={width}
            height={height}
            style={basemap.style}
            colorMode={colorMode}
            resolution={earthResolution}
          />
          {basemap.earthTiles?.enabled && basemap.earthTiles.urlTemplate ? (
            <EarthTileLayer
              width={width}
              height={height}
              urlTemplate={basemap.earthTiles.urlTemplate}
              maxZoom={basemap.earthTiles.maxZoom ?? 12}
              zoom={viewportZoom}
              onFallbackNotice={onTileFallbackNotice}
            />
          ) : null}
        </>
      ) : null}

      {basemap.mode === "fantasy" ? (
        <FantasyTerrainCanvas
          basemap={basemap}
          colorMode={colorMode}
          factionSeeds={factionSeeds}
        />
      ) : null}

      {basemap.mode === "custom-image" && customImageUrl ? (
        <img
          src={customImageUrl}
          alt="自定义世界底图"
          width={width}
          height={height}
          className="h-full w-full rounded-lg object-contain shadow-sm"
          draggable={false}
          data-testid="custom-basemap-image"
        />
      ) : null}

      {basemap.mode === "custom-image" && !customImageUrl ? (
        <div className="flex h-full w-full items-center justify-center rounded-lg border-2 border-dashed border-border/50 bg-muted/15 text-sm text-muted-foreground">
          尚未上传自定义底图——请在右侧「底图工坊」上传 PNG / JPEG / WebP（也支持直接导入 Azgaar 导出的奇幻地图）
        </div>
      ) : null}

      {/* 地球势力柔和晕圈（仅在地球模式且开启势力染色时绘制） */}
      {earthFactionHalos.length > 0 ? (
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="pointer-events-none absolute inset-0"
        >
          {earthFactionHalos.map((halo) => (
            <circle
              key={`halo-${halo.id}`}
              cx={halo.x}
              cy={halo.y}
              r={54}
              fill={hexOrCssToRgba(halo.color, 0.14)}
              stroke={hexOrCssToRgba(halo.color, 0.42)}
              strokeWidth={1.1}
              strokeDasharray="4 4"
            />
          ))}
        </svg>
      ) : null}

      {/* 51mazi 级自由绘制 / 几何图形 / 矢量图章 / 舆图文字层 */}
      <MapAnnotationsCanvas
        width={width}
        height={height}
        annotations={annotations}
        draftAnnotation={draftAnnotation}
        selectedAnnotationId={selectedAnnotationId}
        colorMode={colorMode}
      />

      {/* 角色跨章轨迹折线 + 两点定标尺连线 */}
      {activeTrackPoints.length >= 2 || calibrationPoints.length > 0 ? (
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="pointer-events-none absolute inset-0"
        >
          {activeTrackPoints.length >= 2 ? (
            <g data-testid="character-track-overlay">
              <polyline
                points={activeTrackPoints.map((pt) => `${pt.x},${pt.y}`).join(" ")}
                fill="none"
                stroke="#f59e0b"
                strokeWidth={3.2}
                strokeDasharray="8 6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {activeTrackPoints.map((pt, idx) => (
                <g key={`track-${idx}`}>
                  <circle cx={pt.x} cy={pt.y} r={9} fill="#f59e0b" stroke="#ffffff" strokeWidth={2} />
                  <text
                    x={pt.x}
                    y={pt.y + 3.5}
                    textAnchor="middle"
                    fontSize={9.5}
                    fontWeight={700}
                    fill="#ffffff"
                  >
                    {pt.chapterNumber}
                  </text>
                </g>
              ))}
            </g>
          ) : null}

          {calibrationPoints.length > 0 ? (
            <g data-testid="scale-calibration-overlay">
              {calibrationPoints.length === 2 ? (
                <line
                  x1={calibrationPoints[0]!.x}
                  y1={calibrationPoints[0]!.y}
                  x2={calibrationPoints[1]!.x}
                  y2={calibrationPoints[1]!.y}
                  stroke="#ef4444"
                  strokeWidth={2.4}
                  strokeDasharray="6 4"
                />
              ) : null}
              {calibrationPoints.map((pt, idx) => (
                <g key={`cal-${idx}`}>
                  <circle cx={pt.x} cy={pt.y} r={7} fill="#ef4444" stroke="#ffffff" strokeWidth={2} />
                  <text
                    x={pt.x + 11}
                    y={pt.y + 4}
                    fontSize={12}
                    fontWeight={600}
                    fill="#ef4444"
                  >
                    {idx === 0 ? "起点 A" : "终点 B"}
                  </text>
                </g>
              ))}
            </g>
          ) : null}
        </svg>
      ) : null}
    </div>
  );
});
