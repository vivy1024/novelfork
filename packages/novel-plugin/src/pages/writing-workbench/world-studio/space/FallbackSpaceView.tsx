/**
 * 3D 不可用时的平面降级视图（显卡不支持 WebGL、上下文丢失或 R3F 渲染异常）。
 *
 * - 顶部常驻内联提示（非 Toast），说明数据不受影响；
 * - `star-map-3d`：SVG 正交俯视（xyz → xy），滚轮缩放 / 拖拽平移、巡航实线与跃迁虚线、
 *   距离环、航程轨迹高亮；点击空白或托盘拖放落点仍按 `{ x, y, z }` + 单位保存；双击有子图的天体钻入；
 * - `planet-3d`：Canvas2D 等距圆柱底图（离线地球 / 程序化星球 / 媒体库贴图）+ SVG 经纬网、
 *   子图经纬框（悬停高亮、双击钻入）与标记；点击或托盘拖放落点仍按 `{ lat, lon }` 保存。
 *
 * 同时导出星球 / 星图两个 3D 视图共用的场景数据整理函数，保证降级前后显示的是同一份数据。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

import type { AtlasSelection } from "../views/Plane2DView";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import {
  type MapExplorationState,
  type MapNode,
  type PosPlanet,
  type PosSpace,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldProjectionResult,
} from "../world-map-client-types";
import {
  clampPosPlanet,
  computeSpaceDistance,
  createProceduralPlanetCanvas,
  equirectToLatLon,
  formatSpaceDistance,
  formatVoyageEstimate,
  isPosPlanet,
  isPosSpace,
  latLonBoxToBounds,
  latLonToEquirect,
  unwrapLonRange,
  type LatLonBounds,
  type SpaceUnit,
} from "./space-math";

export const WEBGL_FALLBACK_MESSAGE = "这台电脑的显卡暂不支持 3D，先用平面视图显示；数据不受影响。";

/** 离线随包地球贴图（Vite 静态资源引用，打包时随产物分发，运行时零外部请求）。 */
export const BUNDLED_EARTH_TEXTURE_URL = new URL("../../../../../assets/world-map/earth-day-2048.jpg", import.meta.url).href;

export type SpacePlacementPayload =
  | { readonly kind: "planet"; readonly pos: PosPlanet }
  | { readonly kind: "space"; readonly pos: PosSpace; readonly unit: SpaceUnit };

// ---------------------------------------------------------------------------
// 共用场景数据
// ---------------------------------------------------------------------------

export interface PlanetMarker {
  readonly id: string;
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly pos: PosPlanet;
  readonly childMapId?: string;
}

export interface PlanetChildFrame {
  readonly mapId: string;
  readonly name: string;
  readonly bounds: LatLonBounds;
}

export interface SpaceBody {
  readonly id: string;
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly pos: PosSpace;
  readonly isVehicle: boolean;
  readonly childMapId?: string;
  readonly childMapKind?: MapNode["kind"];
}

export interface SpaceRoute {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly jump: boolean;
  readonly label?: string;
  readonly travelHours?: number;
}

export interface SpaceVoyageTrack {
  readonly id: string;
  readonly name?: string;
  readonly fromId: string;
  readonly toId: string;
  readonly points: readonly PosSpace[];
  readonly jump: boolean;
}

export interface SpaceSceneData {
  readonly planetMarkers: readonly PlanetMarker[];
  readonly planetFrames: readonly PlanetChildFrame[];
  readonly bodies: readonly SpaceBody[];
  readonly routes: readonly SpaceRoute[];
  readonly voyages: readonly SpaceVoyageTrack[];
  readonly unit: SpaceUnit;
  readonly extent: number;
  /** 舰船巡航速度（单位/天）；仅当全书比例尺单位与星图单位一致且作者设置过航速时存在。 */
  readonly shipSpeedPerDay?: number;
}

export function buildSpaceSceneData(
  doc: WorldAtlasDocument,
  currentMap: MapNode,
  projection: WorldProjectionResult | null,
  perspectiveMode: "author" | "pov",
): SpaceSceneData {
  const disclosure = perspectiveMode === "pov" && projection?.disclosure.pov
    ? projection.disclosure.pov.byLocation
    : projection?.disclosure.reader ?? {};
  const explorationByChild = new Map<string, MapExplorationState>(
    (projection?.byMapId[currentMap.id]?.childMaps ?? []).map((child) => [child.childMapId, child.exploration]),
  );
  const visibleInPov = (locId: string) => perspectiveMode !== "pov" || disclosure[locId]?.state !== "hidden";
  const childMaps = doc.maps.filter((m) => m.parentMapId === currentMap.id
    && (perspectiveMode !== "pov" || explorationByChild.get(m.id) !== "hidden"));
  const childByLocation = new Map<string, MapNode>();
  for (const child of childMaps) {
    if (child.representsLocationId && !childByLocation.has(child.representsLocationId)) {
      childByLocation.set(child.representsLocationId, child);
    }
  }
  const onMap = doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id && visibleInPov(loc.id));

  const planetMarkers: PlanetMarker[] = [];
  const bodies: SpaceBody[] = [];
  for (const loc of onMap) {
    const pos = loc.placement?.pos;
    const child = childByLocation.get(loc.id);
    if (isPosPlanet(pos)) {
      planetMarkers.push({ id: loc.id, name: loc.name, kind: loc.kind, pos, childMapId: child?.id });
    } else if (isPosSpace(pos)) {
      bodies.push({
        id: loc.id,
        name: loc.name,
        kind: loc.kind,
        pos,
        isVehicle: loc.isVehicle === true,
        childMapId: child?.id,
        childMapKind: child?.kind,
      });
    }
  }

  const planetFrames: PlanetChildFrame[] = [];
  for (const child of childMaps) {
    if (child.anchorExtent?.shape === "latlon-box") {
      planetFrames.push({ mapId: child.id, name: child.name, bounds: latLonBoxToBounds(child.anchorExtent) });
    }
  }

  const bodyIds = new Set(bodies.map((b) => b.id));
  const routes: SpaceRoute[] = doc.edges
    .filter((edge) => bodyIds.has(edge.fromLocationId) && bodyIds.has(edge.toLocationId))
    .map((edge) => ({
      id: edge.id,
      fromId: edge.fromLocationId,
      toId: edge.toLocationId,
      jump: edge.terrain === "jump",
      label: edge.label,
      travelHours: edge.travelHoursByMode?.ship,
    }));

  const bodyById = new Map(bodies.map((b) => [b.id, b]));
  const voyages: SpaceVoyageTrack[] = [];
  for (const voyage of doc.voyages) {
    const from = bodyById.get(voyage.fromLocationId);
    const to = bodyById.get(voyage.toLocationId);
    if (!from || !to) continue;
    const via = voyage.legs.flatMap((leg) => leg.via ?? []);
    voyages.push({
      id: voyage.id,
      name: voyage.name,
      fromId: from.id,
      toId: to.id,
      points: [from.pos, ...via, to.pos],
      jump: voyage.legs.some((leg) => leg.mode === "jump"),
    });
  }

  const frame = currentMap.frame.kind === "space" ? currentMap.frame : null;
  const unit: SpaceUnit = frame?.unit ?? "AU";
  const ship = doc.scale.travelSpeeds.ship;
  return {
    planetMarkers,
    planetFrames,
    bodies,
    routes,
    voyages,
    unit,
    extent: frame?.extent ?? 60,
    shipSpeedPerDay: ship && doc.scale.unit === unit ? ship * 24 : undefined,
  };
}

/** 两个天体之间的测距文案（有登记航线的显式耗时优先，其次按比例尺航速；绝不虚构航速）。 */
export function describeBodyDistance(scene: SpaceSceneData, a: SpaceBody, b: SpaceBody): string {
  const { distance, unit } = computeSpaceDistance(a.pos, b.pos, scene.unit);
  const route = scene.routes.find((r) => (r.fromId === a.id && r.toId === b.id) || (r.fromId === b.id && r.toId === a.id));
  if (route?.travelHours) {
    return formatVoyageEstimate(distance, unit, { referenceDays: route.travelHours / 24, referenceDistance: distance, mode: route.jump ? "jump" : "cruise" });
  }
  if (scene.shipSpeedPerDay) return formatVoyageEstimate(distance, unit, { speedPerDay: scene.shipSpeedPerDay });
  return formatSpaceDistance(distance, unit);
}

export function readTrayDragLocationId(dataTransfer: DataTransfer | null): string | null {
  if (!dataTransfer) return null;
  const id = dataTransfer.getData(TRAY_LOCATION_DRAG_MIME);
  return id ? id : null;
}

export function hasTrayDrag(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer && Array.from(dataTransfer.types ?? []).includes(TRAY_LOCATION_DRAG_MIME));
}

// ---------------------------------------------------------------------------
// 降级视图
// ---------------------------------------------------------------------------

export interface FallbackSpaceViewProps {
  readonly mode: "star-map-3d" | "planet-3d";
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (next: AtlasSelection) => void;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly onPlaceLocation: (locationId: string, payload: SpacePlacementPayload) => void;
  readonly onDrillIntoMap: (targetMapId: string) => void;
  /** 已解析好的贴图地址（媒体库授权 URL / 离线地球）；procedural 不需要。 */
  readonly textureUrl?: string | null;
  /** 当前待落点的地点（托盘「落点模式」）：点击空白处即放置它。 */
  readonly placementLocationId?: string | null;
  /** 降级原因（仅用于 title 提示，不替换常驻文案）。 */
  readonly reason?: string;
  readonly bottomRightSlot?: ReactNode;
}

export function FallbackSpaceView(props: FallbackSpaceViewProps) {
  const { mode, reason, bottomRightSlot } = props;
  const scene = useMemo(
    () => buildSpaceSceneData(props.doc, props.currentMap, props.projection, props.perspectiveMode),
    [props.doc, props.currentMap, props.projection, props.perspectiveMode],
  );
  return (
    <div className="relative flex h-full min-h-0 w-full flex-col bg-background" data-testid="fallback-space-view" data-mode={mode}>
      <div
        role="status"
        data-testid="webgl-fallback-banner"
        title={reason}
        className="m-3 mb-0 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
      >
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span>{WEBGL_FALLBACK_MESSAGE}</span>
      </div>
      <div className="relative min-h-0 flex-1">
        {mode === "star-map-3d" ? <FallbackStarMap {...props} scene={scene} /> : <FallbackPlanet {...props} scene={scene} />}
        {bottomRightSlot ? (
          <div className="pointer-events-none absolute bottom-3 right-3 z-10 flex flex-col items-end gap-2">{bottomRightSlot}</div>
        ) : null}
      </div>
    </div>
  );
}

type InnerProps = FallbackSpaceViewProps & { readonly scene: SpaceSceneData };

// ---- 星图俯视 ----------------------------------------------------------------

function computeFallbackInitialHalf(scene: SpaceSceneData): number {
  let maxCoord = 0;
  for (const body of scene.bodies) {
    maxCoord = Math.max(maxCoord, Math.abs(body.pos.x), Math.abs(body.pos.y));
  }
  if (maxCoord > 0) {
    return Math.max(2, maxCoord * 1.45);
  }
  return Math.max(1, scene.extent) * 1.1;
}

function FallbackStarMap({ scene, selection, onSelectionChange, highlightedEdgeIds, onPlaceLocation, onDrillIntoMap, placementLocationId }: InnerProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const initialHalf = useMemo(() => computeFallbackInitialHalf(scene), [scene]);
  const [view, setView] = useState({ cx: 0, cy: 0, half: initialHalf });
  const dragRef = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null);

  useEffect(() => setView({ cx: 0, cy: 0, half: initialHalf }), [initialHalf]);

  const selectedBody = selection?.kind === "location" ? scene.bodies.find((b) => b.id === selection.id) : undefined;
  const bodyById = useMemo(() => new Map(scene.bodies.map((b) => [b.id, b])), [scene.bodies]);

  const clientToData = useCallback((clientX: number, clientY: number) => {
    const svg = svgRef.current;
    const rect = svg?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: view.cx, y: view.cy };
    const scale = (view.half * 2) / Math.min(rect.width, rect.height);
    return {
      x: view.cx + (clientX - rect.left - rect.width / 2) * scale,
      y: view.cy - (clientY - rect.top - rect.height / 2) * scale,
    };
  }, [view]);

  const place = (locationId: string, clientX: number, clientY: number) => {
    const p = clientToData(clientX, clientY);
    const round = (v: number) => Math.round(v * 1e4) / 1e4 + 0;
    onPlaceLocation(locationId, { kind: "space", pos: { x: round(p.x), y: round(p.y), z: 0 }, unit: scene.unit });
  };

  const half = view.half;
  const strokeBase = half / 300;
  const highlightedVoyageIds = new Set(
    scene.voyages.filter((v) => selectedBody && (v.fromId === selectedBody.id || v.toId === selectedBody.id)).map((v) => v.id),
  );

  return (
    <svg
      ref={svgRef}
      role="img"
      aria-label="星图平面俯视（降级视图）"
      data-testid="fallback-star-map"
      className="size-full cursor-grab touch-none select-none bg-card"
      viewBox={`${view.cx - half} ${-view.cy - half} ${half * 2} ${half * 2}`}
      preserveAspectRatio="xMidYMid meet"
      onWheel={(event) => {
        const factor = event.deltaY > 0 ? 1.15 : 1 / 1.15;
        setView((v) => ({ ...v, half: Math.min(initialHalf * 20, Math.max(initialHalf / 200, v.half * factor)) }));
      }}
      onPointerDown={(event) => {
        dragRef.current = { x: event.clientX, y: event.clientY, cx: view.cx, cy: view.cy, moved: false };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        const rect = svgRef.current?.getBoundingClientRect();
        if (!drag || !rect || rect.width === 0) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        const scale = (half * 2) / Math.min(rect.width, rect.height);
        setView((v) => ({ ...v, cx: drag.cx - dx * scale, cy: drag.cy + dy * scale }));
      }}
      onPointerUp={() => {
        setTimeout(() => { dragRef.current = null; }, 0);
      }}
      onClick={(event) => {
        if (dragRef.current?.moved) return;
        if (event.target !== event.currentTarget && (event.target as Element).getAttribute("data-space-bg") !== "1") return;
        if (placementLocationId) place(placementLocationId, event.clientX, event.clientY);
        else onSelectionChange(null);
      }}
      onDragOver={(event) => {
        if (hasTrayDrag(event.dataTransfer)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={(event) => {
        const id = readTrayDragLocationId(event.dataTransfer);
        if (!id) return;
        event.preventDefault();
        place(id, event.clientX, event.clientY);
      }}
    >
      <rect data-space-bg="1" x={view.cx - half * 4} y={-view.cy - half * 4} width={half * 8} height={half * 8} fill="transparent" />
      {selectedBody ? [1, 5, 10].map((r) => (
        <g key={r} pointerEvents="none" data-testid={`fallback-distance-ring-${r}`}>
          <circle cx={selectedBody.pos.x} cy={-selectedBody.pos.y} r={r} fill="none" stroke="var(--muted-foreground)" strokeOpacity={0.45} strokeWidth={strokeBase} strokeDasharray={`${strokeBase * 4} ${strokeBase * 3}`} />
          <text x={selectedBody.pos.x + r} y={-selectedBody.pos.y} fontSize={strokeBase * 10} fill="var(--muted-foreground)">{`${r} ${scene.unit === "ly" ? "光年" : scene.unit}`}</text>
        </g>
      )) : null}
      {scene.voyages.map((voyage) => (
        <polyline
          key={voyage.id}
          data-testid={`fallback-voyage-${voyage.id}`}
          points={voyage.points.map((p) => `${p.x},${-p.y}`).join(" ")}
          fill="none"
          stroke="var(--primary)"
          strokeOpacity={highlightedVoyageIds.has(voyage.id) ? 0.95 : 0.35}
          strokeWidth={strokeBase * (highlightedVoyageIds.has(voyage.id) ? 2.4 : 1.2)}
          pointerEvents="none"
        />
      ))}
      {scene.routes.map((route) => {
        const a = bodyById.get(route.fromId);
        const b = bodyById.get(route.toId);
        if (!a || !b) return null;
        const active = highlightedEdgeIds?.has(route.id) || (selection?.kind === "edge" && selection.id === route.id);
        return (
          <line
            key={route.id}
            data-testid={`fallback-route-${route.id}`}
            data-jump={route.jump ? "1" : "0"}
            x1={a.pos.x}
            y1={-a.pos.y}
            x2={b.pos.x}
            y2={-b.pos.y}
            stroke={active ? "var(--primary)" : "var(--muted-foreground)"}
            strokeOpacity={active ? 1 : 0.6}
            strokeWidth={strokeBase * (active ? 2.5 : 1.4)}
            strokeDasharray={route.jump ? `${strokeBase * 6} ${strokeBase * 4}` : undefined}
            className="cursor-pointer"
            onClick={(event) => {
              event.stopPropagation();
              onSelectionChange({ kind: "edge", id: route.id });
            }}
          />
        );
      })}
      {scene.bodies.map((body) => {
        const selected = selectedBody?.id === body.id;
        const r = strokeBase * (body.kind === "capital" ? 7 : 5);
        return (
          <g
            key={body.id}
            data-testid={`fallback-body-${body.id}`}
            className="cursor-pointer"
            onClick={(event) => {
              event.stopPropagation();
              onSelectionChange({ kind: "location", id: body.id });
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (body.childMapId) onDrillIntoMap(body.childMapId);
            }}
          >
            <circle cx={body.pos.x} cy={-body.pos.y} r={r} fill={body.kind === "capital" ? "var(--warning)" : "var(--primary)"} stroke={selected ? "var(--foreground)" : "none"} strokeWidth={strokeBase * 1.5} />
            {body.childMapId ? <circle cx={body.pos.x} cy={-body.pos.y} r={r * 1.8} fill="none" stroke="var(--primary)" strokeOpacity={0.5} strokeWidth={strokeBase} /> : null}
            <text x={body.pos.x + r * 1.6} y={-body.pos.y + r * 0.6} fontSize={strokeBase * 12} fill="var(--foreground)">{body.name}</text>
            {body.pos.z !== 0 ? (
              <text x={body.pos.x + r * 1.6} y={-body.pos.y + r * 3} fontSize={strokeBase * 9} fill="var(--muted-foreground)">{`z ${body.pos.z > 0 ? "+" : ""}${body.pos.z}`}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

// ---- 星球等距圆柱 --------------------------------------------------------------

const EQ_W = 360;
const EQ_H = 180;

function FallbackPlanet({ currentMap, scene, selection, onSelectionChange, onPlaceLocation, onDrillIntoMap, placementLocationId, textureUrl }: InnerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoveredFrameId, setHoveredFrameId] = useState<string | null>(null);
  const planetFrame = currentMap.frame.kind === "planet" ? currentMap.frame : null;
  const textureKind = planetFrame?.textureKind ?? "procedural";
  const seed = planetFrame?.textureSeed ?? 1;
  const imageUrl = textureKind === "bundled-earth" ? BUNDLED_EARTH_TEXTURE_URL : textureKind === "asset" ? textureUrl ?? null : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let cancelled = false;
    if (imageUrl) {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (!cancelled) ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      };
      img.src = imageUrl;
    } else {
      const generated = createProceduralPlanetCanvas(seed, 512, 256);
      if (generated) ctx.drawImage(generated, 0, 0, canvas.width, canvas.height);
    }
    return () => {
      cancelled = true;
    };
  }, [imageUrl, seed]);

  const clientToLatLon = (clientX: number, clientY: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { lat: 0, lon: 0 };
    return equirectToLatLon(((clientX - rect.left) / rect.width) * EQ_W, ((clientY - rect.top) / rect.height) * EQ_H, EQ_W, EQ_H);
  };
  const place = (locationId: string, clientX: number, clientY: number) => {
    const { lat, lon } = clientToLatLon(clientX, clientY);
    onPlaceLocation(locationId, { kind: "planet", pos: clampPosPlanet(lat, lon) });
  };

  const graticule: ReactNode[] = [];
  for (let lon = -150; lon <= 150; lon += 30) {
    const x = latLonToEquirect(0, lon, EQ_W, EQ_H).x;
    graticule.push(<line key={`lon${lon}`} x1={x} y1={0} x2={x} y2={EQ_H} />);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const y = latLonToEquirect(lat, 0, EQ_W, EQ_H).y;
    graticule.push(<line key={`lat${lat}`} x1={0} y1={y} x2={EQ_W} y2={y} />);
  }

  return (
    <div className="flex size-full items-center justify-center p-3">
      <div className="relative aspect-[2/1] max-h-full w-full max-w-full overflow-hidden rounded-lg border border-border bg-muted" data-testid="fallback-planet">
        <canvas ref={canvasRef} width={1024} height={512} className="absolute inset-0 size-full" aria-hidden="true" />
        <svg
          ref={svgRef}
          role="img"
          aria-label="星球等距圆柱平面图（降级视图）"
          viewBox={`0 0 ${EQ_W} ${EQ_H}`}
          preserveAspectRatio="none"
          className="absolute inset-0 size-full"
          onClick={(event) => {
            if (event.target !== event.currentTarget && (event.target as Element).getAttribute("data-space-bg") !== "1") return;
            if (placementLocationId) place(placementLocationId, event.clientX, event.clientY);
            else onSelectionChange(null);
          }}
          onDragOver={(event) => {
            if (hasTrayDrag(event.dataTransfer)) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            }
          }}
          onDrop={(event) => {
            const id = readTrayDragLocationId(event.dataTransfer);
            if (!id) return;
            event.preventDefault();
            place(id, event.clientX, event.clientY);
          }}
        >
          <rect data-space-bg="1" x={0} y={0} width={EQ_W} height={EQ_H} fill="transparent" />
          <g stroke="var(--background)" strokeOpacity={0.35} strokeWidth={0.3} pointerEvents="none">{graticule}</g>
          {scene.planetFrames.map((frame) => {
            const [west, east] = unwrapLonRange(frame.bounds);
            const hovered = hoveredFrameId === frame.mapId;
            const y1 = latLonToEquirect(frame.bounds.maxLat, 0, EQ_W, EQ_H).y;
            const y2 = latLonToEquirect(frame.bounds.minLat, 0, EQ_W, EQ_H).y;
            const parts: Array<[number, number]> = east <= 180 ? [[west, east]] : [[west, 180], [-180, east - 360]];
            return (
              <g
                key={frame.mapId}
                data-testid={`fallback-planet-frame-${frame.mapId}`}
                className="cursor-pointer"
                onPointerEnter={() => setHoveredFrameId(frame.mapId)}
                onPointerLeave={() => setHoveredFrameId((id) => (id === frame.mapId ? null : id))}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  onDrillIntoMap(frame.mapId);
                }}
              >
                {parts.map(([a, b], idx) => {
                  const x1 = ((a + 180) / 360) * EQ_W;
                  const x2 = ((b + 180) / 360) * EQ_W;
                  return (
                    <rect key={idx} x={x1} y={y1} width={Math.max(0.5, x2 - x1)} height={Math.max(0.5, y2 - y1)}
                      fill="var(--primary)" fillOpacity={hovered ? 0.22 : 0.08}
                      stroke="var(--primary)" strokeOpacity={hovered ? 1 : 0.7} strokeWidth={hovered ? 0.8 : 0.5} />
                  );
                })}
                <text x={((west + 180) / 360) * EQ_W + 1.5} y={y1 + 5} fontSize={4.2} fill="var(--foreground)">{frame.name}</text>
              </g>
            );
          })}
          {scene.planetMarkers.map((marker) => {
            const { x, y } = latLonToEquirect(marker.pos.lat, marker.pos.lon, EQ_W, EQ_H);
            const selected = selection?.kind === "location" && selection.id === marker.id;
            return (
              <g
                key={marker.id}
                data-testid={`fallback-planet-marker-${marker.id}`}
                className="cursor-pointer"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectionChange({ kind: "location", id: marker.id });
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (marker.childMapId) onDrillIntoMap(marker.childMapId);
                }}
              >
                <circle cx={x} cy={y} r={selected ? 2.4 : 1.8} fill={marker.kind === "capital" ? "var(--warning)" : "var(--primary)"} stroke="var(--background)" strokeWidth={0.5} />
                <text x={x + 2.8} y={y + 1.4} fontSize={4} fill="var(--foreground)" stroke="var(--background)" strokeWidth={0.25} paintOrder="stroke">{marker.name}</text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3D 视图共用的轻量界面件：镜头飞行遮罩（含「跳过动画」）与浮层工具按钮
// ---------------------------------------------------------------------------

export function SpaceFlightOverlay({
  phase,
  fadeMs,
  onSkip,
}: {
  readonly phase: "idle" | "flying" | "fading" | "done";
  readonly fadeMs: number;
  readonly onSkip: () => void;
}) {
  const active = phase === "flying" || phase === "fading";
  if (!active) return null;
  return (
    <>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-20 bg-background"
        style={{
          opacity: phase === "fading" ? 1 : 0,
          transition: `opacity ${fadeMs}ms ease-out`,
        }}
      />
      <button
        type="button"
        onClick={onSkip}
        data-testid="space-flight-skip"
        className="absolute bottom-4 left-1/2 z-30 h-8 -translate-x-1/2 rounded-md border border-border bg-card/95 px-3 text-xs text-foreground shadow-sm hover:bg-muted"
      >
        跳过动画
      </button>
    </>
  );
}

export function SpaceToolButton({
  active = false,
  onClick,
  children,
  label,
  testId,
}: {
  readonly active?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly label: string;
  readonly testId?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={label}
      title={label}
      data-testid={testId}
      onClick={onClick}
      className={`flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-2 text-xs transition-colors duration-150 ease-out ${
        active ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
