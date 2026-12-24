/**
 * 3D 不可用时的平面降级视图（显卡不支持 WebGL、上下文丢失或 R3F 渲染异常）。
 *
 * - 顶部常驻内联提示（非 Toast），说明数据不受影响；
 * - `star-map-3d`：SVG 正交俯视（xyz → xy），滚轮缩放 / 拖拽平移、巡航实线与跃迁虚线、
 *   距离环、航程轨迹高亮、进行中航程的已航行段与飞船当前位置、天体披露亮度迷雾；点击空白或托盘拖放落点仍按 `{ x, y, z }` + 单位保存；双击有子图的天体钻入；
 * - `planet-3d`：Canvas2D 等距圆柱底图（离线地球 / 程序化星球 / 媒体库贴图）+ SVG 经纬网、
 *   子图经纬框（悬停高亮、双击钻入）与标记；点击或托盘拖放落点仍按 `{ lat, lon }` 保存。
 *
 * 同时导出星球 / 星图两个 3D 视图共用的场景数据整理函数，保证降级前后显示的是同一份数据。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

import type { AtlasSelection } from "../atlas-view-contracts";
import { estimateVoyageProgress, splitVoyagePathAtProgress } from "../ChapterScrubber";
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

/**
 * 天体披露三态（§6.3 星图亮度迷雾）：
 * - 主角视角：hidden 不进场景；rumored 半亮 + 虚线环；revealed 全亮；
 * - 作者视角：hidden 显示为暗灰点（便于编辑）；rumored 淡灰提示；revealed 全亮。
 */
export type SpaceBodyDisclosure = "revealed" | "rumored" | "hidden";

export interface SpaceBodyAppearance {
  readonly opacity: number;
  /** 是否去色为灰（作者视角下的 hidden / rumored）。 */
  readonly muted: boolean;
  /** 是否加虚线环（传闻中）。 */
  readonly dashedRing: boolean;
}

/** 3D 与降级视图共用的披露外观映射，保证两边语义完全一致。 */
export function resolveSpaceBodyAppearance(
  disclosure: SpaceBodyDisclosure,
  perspectiveMode: "author" | "pov",
): SpaceBodyAppearance {
  if (disclosure === "revealed") return { opacity: 1, muted: false, dashedRing: false };
  if (perspectiveMode === "pov") {
    return disclosure === "rumored"
      ? { opacity: 0.48, muted: false, dashedRing: true }
      : { opacity: 0, muted: true, dashedRing: false };
  }
  return disclosure === "rumored"
    ? { opacity: 0.62, muted: true, dashedRing: true }
    : { opacity: 0.32, muted: true, dashedRing: false };
}

export interface SpaceBody {
  readonly id: string;
  readonly name: string;
  readonly kind: WorldLocationKind;
  readonly pos: PosSpace;
  readonly isVehicle: boolean;
  readonly childMapId?: string;
  readonly childMapKind?: MapNode["kind"];
  readonly disclosure: SpaceBodyDisclosure;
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
  /** 截至投影章是否正在进行（来自 projection.activeVoyages）。 */
  readonly active?: boolean;
  /** 0–1 航程进度（投影现算优先，否则按章估算）。 */
  readonly progress?: number;
  readonly progressLabel?: string;
  /** 飞船当前插值坐标。 */
  readonly vesselPos?: PosSpace;
  /** 已航行段折线（起点 … 当前位置）。 */
  readonly traveled?: readonly PosSpace[];
  /** 飞船标记不透明度：跃迁航程在中段淡出、临近终点淡入；减少动效时恒为 1。 */
  readonly vesselOpacity?: number;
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
  readonly perspectiveMode: "author" | "pov";
}

export interface BuildSpaceSceneOptions {
  /** 减少动效：跃迁航程直接落到终点，不做淡出淡入。 */
  readonly reducedMotion?: boolean;
}

function jumpVesselOpacity(progress: number): number {
  return Math.max(0.15, Math.abs(1 - 2 * progress));
}

export function buildSpaceSceneData(
  doc: WorldAtlasDocument,
  currentMap: MapNode,
  projection: WorldProjectionResult | null,
  perspectiveMode: "author" | "pov",
  options: BuildSpaceSceneOptions = {},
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
        disclosure: disclosure[loc.id]?.state ?? "revealed",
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
    .filter((edge) => edge.terrain !== "blocked" && bodyIds.has(edge.fromLocationId) && bodyIds.has(edge.toLocationId))
    .map((edge) => ({
      id: edge.id,
      fromId: edge.fromLocationId,
      toId: edge.toLocationId,
      jump: edge.terrain === "jump",
      label: edge.label,
      travelHours: edge.travelHoursByMode?.ship,
    }));

  const bodyById = new Map(bodies.map((b) => [b.id, b]));
  const asOfChapter = projection ? (projection.asOfChapter ?? projection.maxChapter) : 0;
  const activeById = new Map((projection?.activeVoyages ?? []).map((v) => [v.voyageId, v]));
  const withProgress = (track: SpaceVoyageTrack): SpaceVoyageTrack => {
    const active = activeById.get(track.id);
    if (!active) return track;
    const progress = estimateVoyageProgress(active, asOfChapter);
    const effective = track.jump && options.reducedMotion ? 1 : progress;
    const split = splitVoyagePathAtProgress(track.points, effective);
    return {
      ...track,
      active: true,
      progress,
      progressLabel: active.progressLabel,
      vesselPos: split ? { x: split.point.x, y: split.point.y, z: split.point.z } : undefined,
      traveled: split?.traveled.map((p) => ({ x: p.x, y: p.y, z: p.z })),
      vesselOpacity: track.jump && !options.reducedMotion ? jumpVesselOpacity(progress) : 1,
    };
  };
  const voyages: SpaceVoyageTrack[] = [];
  const seenVoyageIds = new Set<string>();
  for (const voyage of doc.voyages) {
    const from = bodyById.get(voyage.fromLocationId);
    const to = bodyById.get(voyage.toLocationId);
    if (!from || !to) continue;
    const via = voyage.legs.flatMap((leg) => leg.via ?? []);
    seenVoyageIds.add(voyage.id);
    voyages.push(withProgress({
      id: voyage.id,
      name: voyage.name,
      fromId: from.id,
      toId: to.id,
      points: [from.pos, ...via, to.pos],
      jump: voyage.legs.some((leg) => leg.mode === "jump"),
    }));
  }
  // 投影里有、本地草稿里没有的进行中航程：按两端天体直线补齐，保证回放可见。
  for (const active of projection?.activeVoyages ?? []) {
    if (seenVoyageIds.has(active.voyageId)) continue;
    const from = bodyById.get(active.fromLocationId);
    const to = bodyById.get(active.toLocationId);
    if (!from || !to) continue;
    voyages.push(withProgress({
      id: active.voyageId,
      name: active.name,
      fromId: from.id,
      toId: to.id,
      points: [from.pos, to.pos],
      jump: false,
    }));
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
    perspectiveMode,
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
  /** 减少动效：跃迁航程直接落终点、飞船标记不做位移过渡。 */
  readonly reducedMotion?: boolean;
}

export function FallbackSpaceView(props: FallbackSpaceViewProps) {
  const { mode, reason, bottomRightSlot } = props;
  const scene = useMemo(
    () => buildSpaceSceneData(props.doc, props.currentMap, props.projection, props.perspectiveMode, { reducedMotion: props.reducedMotion }),
    [props.doc, props.currentMap, props.projection, props.perspectiveMode, props.reducedMotion],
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

function FallbackStarMap({ scene, selection, onSelectionChange, highlightedEdgeIds, onPlaceLocation, onDrillIntoMap, placementLocationId, reducedMotion }: InnerProps) {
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
      {scene.voyages.map((voyage) => {
        const highlighted = highlightedVoyageIds.has(voyage.id) || voyage.active === true;
        return (
          <g key={voyage.id} pointerEvents="none">
            <polyline
              data-testid={`fallback-voyage-${voyage.id}`}
              points={voyage.points.map((p) => `${p.x},${-p.y}`).join(" ")}
              fill="none"
              stroke="var(--primary)"
              strokeOpacity={highlighted ? (voyage.active ? 0.45 : 0.95) : 0.35}
              strokeWidth={strokeBase * (highlightedVoyageIds.has(voyage.id) ? 2.4 : 1.2)}
              strokeDasharray={voyage.jump ? `${strokeBase * 5} ${strokeBase * 4}` : undefined}
            />
            {voyage.active && voyage.traveled && voyage.traveled.length >= 2 ? (
              <polyline
                data-testid={`fallback-voyage-traveled-${voyage.id}`}
                points={voyage.traveled.map((p) => `${p.x},${-p.y}`).join(" ")}
                fill="none"
                stroke="var(--warning)"
                strokeOpacity={0.95}
                strokeWidth={strokeBase * 2.6}
                strokeLinecap="round"
              />
            ) : null}
            {voyage.active && voyage.vesselPos ? (
              <g
                data-testid={`fallback-vessel-${voyage.id}`}
                data-progress={voyage.progress?.toFixed(3)}
                opacity={voyage.vesselOpacity ?? 1}
                style={{
                  transform: `translate(${voyage.vesselPos.x}px, ${-voyage.vesselPos.y}px)`,
                  transition: reducedMotion ? "none" : "transform var(--motion-map-place, 220ms) var(--motion-map-ease-out, ease-out), opacity var(--motion-map-fog, 260ms) ease-out",
                }}
              >
                <path
                  d={`M 0 ${-strokeBase * 7} L ${strokeBase * 5} ${strokeBase * 5} L 0 ${strokeBase * 2.5} L ${-strokeBase * 5} ${strokeBase * 5} Z`}
                  fill="var(--warning)"
                  stroke="var(--background)"
                  strokeWidth={strokeBase}
                />
                <text x={strokeBase * 8} y={-strokeBase * 6} fontSize={strokeBase * 10} fill="var(--foreground)">
                  {`${voyage.name ?? "航程"}${voyage.progressLabel ? ` · ${voyage.progressLabel}` : ""}`}
                </text>
              </g>
            ) : null}
          </g>
        );
      })}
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
        const look = resolveSpaceBodyAppearance(body.disclosure, scene.perspectiveMode);
        const fill = look.muted ? "var(--muted-foreground)" : body.kind === "capital" ? "var(--warning)" : "var(--primary)";
        return (
          <g
            key={body.id}
            data-testid={`fallback-body-${body.id}`}
            data-disclosure={body.disclosure}
            opacity={look.opacity}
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
            <circle cx={body.pos.x} cy={-body.pos.y} r={r} fill={fill} stroke={selected ? "var(--foreground)" : "none"} strokeWidth={strokeBase * 1.5} />
            {look.dashedRing ? (
              <circle
                data-testid={`fallback-body-rumor-ring-${body.id}`}
                cx={body.pos.x}
                cy={-body.pos.y}
                r={r * 2.2}
                fill="none"
                stroke={fill}
                strokeWidth={strokeBase}
                strokeDasharray={`${strokeBase * 3} ${strokeBase * 2.5}`}
              />
            ) : null}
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
