/**
 * 2D 程序化地形图画布（`terrain-2d`，返工计划 §4.2 & §5）。
 *
 * 组合顶部地形控制浮条、可缩放/平移/笔刷修整的交互画布、`TerrainLayer` 与 `Plane2DOverlays`；
 * 全部色彩源自当前主题语义令牌，自动适配亮/暗双模式，不提供画风切换。
 */

import {
  useCallback, useEffect, useMemo, useRef, useState,
  type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent,
} from "react";
import {
  ArrowDownToLine, ArrowUpFromLine, GitBranchPlus, Hand, Lock, MapPinPlus, RotateCcw, Ruler, Save, Undo2, ZoomIn, ZoomOut,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  generateTerrainBundle,
  normalizeTerrainParams,
  TERRAIN_TEMPLATE_LABELS,
  type TerrainGenerationParams,
  type TerrainHeightPatch,
} from "../../../../engine/world-map/terrain";
import type { MapMotionProfile } from "../map-motion";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import {
  canvasToPos2D,
  clampUnit,
  isPos2D,
  pos2DToCanvas,
  resolveFactionColor,
  type MapExplorationState,
  type MapNode,
  type MapVersion,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldProjectionResult,
  type WorldRouteTerrain,
} from "../world-map-client-types";
import { LOCATION_KIND_ACCENT, ROUTE_TERRAIN_STROKE } from "../WorldMapNodes";
import { Plane2DOverlays, type MeasureOverlayState } from "./Plane2DOverlays";
import type { AtlasSelection } from "./Plane2DView";
import {
  computeTerrainPlacedLabels,
  TerrainLayer,
  type TerrainBrushPreview,
  type TerrainLayerLocation,
  type TerrainLayerRoute,
  type TerrainLayerZone,
} from "./TerrainLayer";
import { TerrainNewVersionDrawer } from "./TerrainNewVersionDrawer";

export type TerrainInteractionMode = "pan" | "raise" | "lower" | "measure";
export type TerrainBrushSizeKey = "sm" | "md" | "lg";

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5;
const BRUSH_RADII: Readonly<Record<TerrainBrushSizeKey, { readonly label: string; readonly radius: number; readonly delta: number }>> = {
  sm: { label: "小", radius: 0.045, delta: 12 },
  md: { label: "中", radius: 0.085, delta: 16 },
  lg: { label: "大", radius: 0.145, delta: 22 },
};
const DASHED_TERRAINS: ReadonlySet<WorldRouteTerrain> = new Set(["sea", "air", "portal", "secret", "blocked", "passage", "jump"]);

export interface TerrainSaveVersionOptions {
  readonly label?: string;
  readonly relocatedPositions?: Readonly<Record<string, Pos2D>>;
}

export interface TerrainViewProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (next: AtlasSelection) => void;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly motion: MapMotionProfile;
  /** 托盘拖放回调（对齐 Plane2DViewProps；若同时传入 onPlaceLocationAt 则优先调 onPlaceLocationAt 避免双写）。 */
  readonly onDropTrayLocation?: (locationId: string, pos: Pos2D) => void;
  readonly onDrillIntoMap: (targetMapId: string) => void;
  readonly onMeasureBetweenLocations?: (fromId: string, toId: string) => Promise<void>;
  readonly measureState?: MeasureOverlayState | null;
  readonly onSetMeasureState?: (state: MeasureOverlayState | null) => void;
  readonly bottomRightSlot?: React.ReactNode;
  /** 另存种子/模板/海平面/笔刷补丁为新的 MapVersion 并切换为激活版本（保留旧版本供切回）。 */
  readonly onSaveTerrainParams: (params: TerrainGenerationParams, options?: TerrainSaveVersionOptions) => void;
  /** 切换回已保存的历史地形版本（可选）。 */
  readonly onActivateVersion?: (version: MapVersion) => void;
  /** 托盘拖放或点击放置地点到归一化 0..1 坐标。 */
  readonly onPlaceLocationAt: (locationId: string, pos: Pos2D) => void;
  /** 拖拽调整已放置地点坐标（可选）。 */
  readonly onUpdateLocationPos?: (locationId: string, pos: Pos2D) => void;
}

function readInitialTerrainParams(mapNode: MapNode): TerrainGenerationParams {
  const activeVersion = (mapNode.activeVersionId ? mapNode.versions.find((v) => v.versionId === mapNode.activeVersionId) : undefined) ?? mapNode.versions[0];
  const base = normalizeTerrainParams(activeVersion?.generationParams ?? null);
  if (mapNode.frame.kind === "2d" && mapNode.frame.aspect > 0 && !activeVersion?.generationParams) {
    const aspect = Math.min(3, Math.max(0.6, mapNode.frame.aspect));
    return normalizeTerrainParams({ ...base, height: Math.round(base.width / aspect) });
  }
  return base;
}

const thematicColorForRatio = (t: number) => {
  const clamped = Math.min(1, Math.max(0, t));
  return clamped < 0.33 ? "var(--chart-6)" : clamped < 0.66 ? "var(--chart-4)" : "var(--chart-7)";
};
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(z.toFixed(3))));

export function TerrainView({
  doc,
  currentMap,
  projection,
  perspectiveMode,
  selection,
  onSelectionChange,
  highlightedEdgeIds,
  motion,
  onDropTrayLocation,
  onDrillIntoMap,
  onMeasureBetweenLocations,
  measureState = null,
  onSetMeasureState,
  bottomRightSlot,
  onSaveTerrainParams,
  onActivateVersion,
  onPlaceLocationAt,
  onUpdateLocationPos,
}: TerrainViewProps) {
  const [params, setParams] = useState<TerrainGenerationParams>(() => readInitialTerrainParams(currentMap));
  const [dirty, setDirty] = useState(false);
  const [versionDrawerOpen, setVersionDrawerOpen] = useState(false);
  const [mode, setMode] = useState<TerrainInteractionMode>("pan");
  const [brushSize, setBrushSize] = useState<TerrainBrushSizeKey>("md");
  const [pendingPlaceId, setPendingPlaceId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [hoveredLocationId, setHoveredLocationId] = useState<string | null>(null);
  const [brushPreview, setBrushPreview] = useState<TerrainBrushPreview | null>(null);
  const [draggingLoc, setDraggingLoc] = useState<{ readonly id: string; readonly pos: Pos2D } | null>(null);
  const [thematicAttrKey, setThematicAttrKey] = useState<string | null>(null);
  const [measureStartId, setMeasureStartId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragOpRef = useRef<
    | { readonly kind: "pan"; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number }
    | { readonly kind: "brush"; readonly lastU: number; readonly lastV: number }
    | { readonly kind: "location"; readonly id: string; readonly startX: number; readonly startY: number; readonly moved: boolean }
    | null
  >(null);

  const activeVersion = useMemo(
    () => (currentMap.activeVersionId ? currentMap.versions.find((v) => v.versionId === currentMap.activeVersionId) : undefined) ?? currentMap.versions[0],
    [currentMap.activeVersionId, currentMap.versions],
  );
  const activeVersionKey = `${currentMap.id}:${activeVersion?.versionId ?? ""}`;
  useEffect(() => {
    setParams(readInitialTerrainParams(currentMap));
    setDirty(false);
    setVersionDrawerOpen(false);
    setThematicAttrKey(null);
    setMeasureStartId(null);
    setPendingPlaceId(null);
    setPan({ x: 0, y: 0 });
    setZoom(1);
  }, [activeVersionKey, currentMap]);

  const bundle = useMemo(() => generateTerrainBundle(params), [params]);
  const canvasW = bundle.params.width;
  const canvasH = bundle.params.height;

  const updateParams = useCallback((updater: (prev: TerrainGenerationParams) => TerrainGenerationParams) => {
    setParams((prev) => normalizeTerrainParams(updater(prev)));
    setDirty(true);
  }, []);

  const clientToCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return { x: canvasW / 2, y: canvasH / 2 };
      return {
        x: (clientX - rect.left - rect.width / 2 - pan.x) / zoom + canvasW / 2,
        y: (clientY - rect.top - rect.height / 2 - pan.y) / zoom + canvasH / 2,
      };
    },
    [canvasH, canvasW, pan.x, pan.y, zoom],
  );

  const mapLocations = useMemo(() => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id && isPos2D(loc.placement.pos)), [currentMap.id, doc.locations]);
  const unplacedLocations = useMemo(
    () => doc.locations.filter((loc) => !loc.placement && (!currentMap.representsLocationId || loc.parentLocationId === currentMap.representsLocationId)),
    [currentMap.representsLocationId, doc.locations],
  );
  const mapLocationIds = useMemo(() => new Set(mapLocations.map((loc) => loc.id)), [mapLocations]);
  const mapEdges = useMemo(() => doc.edges.filter((e) => mapLocationIds.has(e.fromLocationId) && mapLocationIds.has(e.toLocationId)), [doc.edges, mapLocationIds]);
  const mapZones = useMemo(() => doc.zones.filter((zone) => zone.mapId === currentMap.id), [currentMap.id, doc.zones]);
  const factionById = useMemo(() => new Map(doc.factions.map((f) => [f.id, f])), [doc.factions]);
  const disclosureByLocationId = useMemo(
    () => (perspectiveMode === "pov" && projection?.disclosure.pov ? projection.disclosure.pov.byLocation : projection?.disclosure.reader ?? {}),
    [perspectiveMode, projection],
  );

  const childMapLookup = useMemo(() => {
    const byLocId = new Map<string, { primary: MapNode; count: number; exploration?: MapExplorationState }>();
    const explorationByChildId = new Map((projection?.byMapId[currentMap.id]?.childMaps ?? []).map((c) => [c.childMapId, c.exploration]));
    const grouped = new Map<string, MapNode[]>();
    for (const m of doc.maps) {
      if (m.parentMapId !== currentMap.id || !m.representsLocationId) continue;
      const list = grouped.get(m.representsLocationId) ?? [];
      list.push(m);
      grouped.set(m.representsLocationId, list);
    }
    for (const [locId, list] of grouped) {
      const sorted = [...list].sort((a, b) => (a.stack?.order ?? 0) - (b.stack?.order ?? 0));
      const primary = sorted.find((m) => (m.stack?.order ?? 0) === 0) ?? sorted[0]!;
      byLocId.set(locId, { primary, count: sorted.length, exploration: explorationByChildId.get(primary.id) });
    }
    return byLocId;
  }, [currentMap.id, doc.maps, projection]);

  const numericAttrKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const loc of mapLocations) {
      for (const [k, v] of Object.entries(loc.attributes ?? {})) {
        if (typeof v === "number" && Number.isFinite(v)) keys.add(k);
      }
    }
    return [...keys];
  }, [mapLocations]);

  const thematicRange = useMemo(() => {
    if (!thematicAttrKey) return null;
    const values = mapLocations.map((l) => l.attributes?.[thematicAttrKey]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return values.length > 0 ? { min: Math.min(...values), max: Math.max(...values) } : null;
  }, [mapLocations, thematicAttrKey]);

  const focusLocationId = hoveredLocationId ?? (selection?.kind === "location" ? selection.id : null);
  const spotlightSet = useMemo(() => {
    if (!focusLocationId) return null;
    const ids = new Set<string>([focusLocationId]);
    for (const edge of mapEdges) {
      if (edge.fromLocationId === focusLocationId) ids.add(edge.toLocationId);
      if (edge.toLocationId === focusLocationId) ids.add(edge.fromLocationId);
    }
    return ids;
  }, [focusLocationId, mapEdges]);

  const visibleLocations = useMemo(
    () => mapLocations.filter((loc) => perspectiveMode !== "pov" || disclosureByLocationId[loc.id]?.state !== "hidden"),
    [disclosureByLocationId, mapLocations, perspectiveMode],
  );

  const locationPosMap = useMemo(() => {
    const map = new Map<string, { readonly x: number; readonly y: number }>();
    for (const loc of visibleLocations) {
      const pos = draggingLoc?.id === loc.id ? draggingLoc.pos : (loc.placement!.pos as Pos2D);
      map.set(loc.id, pos2DToCanvas(pos, canvasW, canvasH));
    }
    return map;
  }, [canvasH, canvasW, draggingLoc, visibleLocations]);

  const layerLocations = useMemo<TerrainLayerLocation[]>(
    () =>
      visibleLocations.map((loc) => {
        const pt = locationPosMap.get(loc.id)!;
        const faction = loc.factionId ? factionById.get(loc.factionId) : undefined;
        const childInfo = childMapLookup.get(loc.id);
        const showChild = Boolean(childInfo && (perspectiveMode !== "pov" || childInfo.exploration !== "hidden"));
        let color = faction ? resolveFactionColor(faction) : (LOCATION_KIND_ACCENT[loc.kind] ?? LOCATION_KIND_ACCENT.custom);
        if (thematicAttrKey && thematicRange && typeof loc.attributes?.[thematicAttrKey] === "number") {
          const span = thematicRange.max - thematicRange.min;
          color = thematicColorForRatio(span > 0 ? (loc.attributes[thematicAttrKey]! - thematicRange.min) / span : 0.5);
        }
        return {
          id: loc.id,
          name: loc.name,
          x: pt.x,
          y: pt.y,
          color,
          ...(showChild && childInfo ? { childMapId: childInfo.primary.id, childMapCount: childInfo.count } : {}),
          selected: selection?.kind === "location" && selection.id === loc.id,
          dimmed: Boolean(spotlightSet && !spotlightSet.has(loc.id)),
          isCapital: faction?.capitalLocationId === loc.id || loc.kind === "capital",
        };
      }),
    [childMapLookup, factionById, locationPosMap, perspectiveMode, selection, spotlightSet, thematicAttrKey, thematicRange, visibleLocations],
  );

  const layerRoutes = useMemo<TerrainLayerRoute[]>(() => {
    const list: TerrainLayerRoute[] = [];
    for (const edge of mapEdges) {
      const from = locationPosMap.get(edge.fromLocationId);
      const to = locationPosMap.get(edge.toLocationId);
      if (!from || !to) continue;
      const isSelected = selection?.kind === "edge" && selection.id === edge.id;
      const isHighlighted = Boolean(highlightedEdgeIds?.has(edge.id));
      const connected = Boolean(focusLocationId && (edge.fromLocationId === focusLocationId || edge.toLocationId === focusLocationId));
      list.push({
        id: edge.id,
        x1: from.x,
        y1: from.y,
        x2: to.x,
        y2: to.y,
        stroke: ROUTE_TERRAIN_STROKE[edge.terrain] ?? ROUTE_TERRAIN_STROKE.road,
        dashed: DASHED_TERRAINS.has(edge.terrain),
        selected: isSelected,
        highlighted: isHighlighted || connected,
        dimmed: Boolean(focusLocationId && !connected && !isHighlighted && !isSelected),
      });
    }
    return list;
  }, [focusLocationId, highlightedEdgeIds, locationPosMap, mapEdges, selection]);

  const layerZones = useMemo<TerrainLayerZone[]>(
    () =>
      mapZones.map((zone) => {
        const faction = factionById.get(zone.factionId);
        const color = zone.color ?? (faction ? resolveFactionColor(faction) : "var(--primary)");
        const points = zone.points.map((pt) => {
          const c = pos2DToCanvas(pt, canvasW, canvasH);
          return `${c.x.toFixed(1)},${c.y.toFixed(1)}`;
        }).join(" ");
        return { id: zone.id, points, color };
      }),
    [canvasH, canvasW, factionById, mapZones],
  );

  const placedLabels = useMemo(
    () => computeTerrainPlacedLabels(doc, visibleLocations, locationPosMap, canvasW, canvasH, zoom),
    [canvasH, canvasW, doc, locationPosMap, visibleLocations, zoom],
  );

  const applyBrushAt = useCallback(
    (clientX: number, clientY: number, brushMode: "raise" | "lower") => {
      const pt = clientToCanvas(clientX, clientY);
      const u = clampUnit(pt.x / canvasW);
      const v = clampUnit(pt.y / canvasH);
      const cfg = BRUSH_RADII[brushSize];
      const patch: TerrainHeightPatch = { u: Number(u.toFixed(4)), v: Number(v.toFixed(4)), radius: cfg.radius, delta: brushMode === "raise" ? cfg.delta : -cfg.delta };
      updateParams((prev) => ({ ...prev, patches: [...prev.patches, patch] }));
      return { u, v };
    },
    [brushSize, canvasH, canvasW, clientToCanvas, updateParams],
  );

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
    const rect = stageRef.current?.getBoundingClientRect();
    setZoom((prev) => {
      const next = clampZoom(prev * factor);
      if (rect && next !== prev) {
        const dx = event.clientX - rect.left - rect.width / 2;
        const dy = event.clientY - rect.top - rect.height / 2;
        const ratio = next / prev;
        setPan((p) => ({ x: dx - (dx - p.x) * ratio, y: dy - (dy - p.y) * ratio }));
      }
      return next;
    });
  }, []);

  const handleStagePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      if (pendingPlaceId) {
        const pt = clientToCanvas(event.clientX, event.clientY);
        onPlaceLocationAt(pendingPlaceId, canvasToPos2D(pt.x, pt.y, canvasW, canvasH));
        setPendingPlaceId(null);
        return;
      }
      if (mode === "raise" || mode === "lower") {
        const { u, v } = applyBrushAt(event.clientX, event.clientY, mode);
        dragOpRef.current = { kind: "brush", lastU: u, lastV: v };
        return;
      }
      dragOpRef.current = { kind: "pan", startX: event.clientX, startY: event.clientY, originX: pan.x, originY: pan.y };
    },
    [applyBrushAt, canvasH, canvasW, clientToCanvas, mode, onPlaceLocationAt, pan.x, pan.y, pendingPlaceId],
  );

  const handleStagePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (mode === "raise" || mode === "lower") {
        const pt = clientToCanvas(event.clientX, event.clientY);
        setBrushPreview({ x: pt.x, y: pt.y, r: BRUSH_RADII[brushSize].radius * Math.min(canvasW, canvasH), mode });
      } else if (brushPreview) {
        setBrushPreview(null);
      }
      const op = dragOpRef.current;
      if (!op) return;
      if (op.kind === "pan") {
        setPan({ x: op.originX + (event.clientX - op.startX), y: op.originY + (event.clientY - op.startY) });
      } else if (op.kind === "brush" && (mode === "raise" || mode === "lower")) {
        const pt = clientToCanvas(event.clientX, event.clientY);
        const u = clampUnit(pt.x / canvasW);
        const v = clampUnit(pt.y / canvasH);
        if (Math.hypot(u - op.lastU, v - op.lastV) >= BRUSH_RADII[brushSize].radius * 0.5) {
          const applied = applyBrushAt(event.clientX, event.clientY, mode);
          dragOpRef.current = { kind: "brush", lastU: applied.u, lastV: applied.v };
        }
      } else if (op.kind === "location" && (Math.hypot(event.clientX - op.startX, event.clientY - op.startY) >= 4 || op.moved)) {
        const pt = clientToCanvas(event.clientX, event.clientY);
        setDraggingLoc({ id: op.id, pos: canvasToPos2D(pt.x, pt.y, canvasW, canvasH) });
        dragOpRef.current = { ...op, moved: true };
      }
    },
    [applyBrushAt, brushPreview, brushSize, canvasH, canvasW, clientToCanvas, mode],
  );

  const handleStagePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const op = dragOpRef.current;
      dragOpRef.current = null;
      if (!op) return;
      if (op.kind === "pan") {
        if (Math.hypot(event.clientX - op.startX, event.clientY - op.startY) < 4) onSelectionChange(null);
      } else if (op.kind === "location") {
        if (op.moved && draggingLoc && onUpdateLocationPos) {
          onUpdateLocationPos(op.id, draggingLoc.pos);
        } else if (!op.moved) {
          if (mode === "measure" && onMeasureBetweenLocations) {
            const clicked = visibleLocations.find((l) => l.id === op.id);
            if (!measureStartId) {
              setMeasureStartId(op.id);
              onSetMeasureState?.({ fromLabel: clicked?.name ?? op.id });
            } else if (measureStartId !== op.id) {
              const startId = measureStartId;
              setMeasureStartId(null);
              void onMeasureBetweenLocations(startId, op.id);
            }
          } else {
            onSelectionChange({ kind: "location", id: op.id });
          }
        }
        setDraggingLoc(null);
      }
    },
    [draggingLoc, measureStartId, mode, onMeasureBetweenLocations, onSelectionChange, onSetMeasureState, onUpdateLocationPos, visibleLocations],
  );

  const handleLocationPointerDown = useCallback(
    (locationId: string, event: ReactPointerEvent<SVGGElement>) => {
      if (mode === "raise" || mode === "lower") return;
      dragOpRef.current = { kind: "location", id: locationId, startX: event.clientX, startY: event.clientY, moved: false };
    },
    [mode],
  );

  const handleLocationDoubleClick = useCallback(
    (locationId: string) => {
      const childInfo = childMapLookup.get(locationId);
      if (childInfo) onDrillIntoMap(childInfo.primary.id);
    },
    [childMapLookup, onDrillIntoMap],
  );

  const handleDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (Array.from(event.dataTransfer.types ?? []).includes(TRAY_LOCATION_DRAG_MIME)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
  }, []);

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      const locationId = event.dataTransfer.getData(TRAY_LOCATION_DRAG_MIME);
      if (!locationId) return;
      event.preventDefault();
      const pt = clientToCanvas(event.clientX, event.clientY);
      (onPlaceLocationAt ?? onDropTrayLocation)?.(locationId, canvasToPos2D(pt.x, pt.y, canvasW, canvasH));
    },
    [canvasH, canvasW, clientToCanvas, onDropTrayLocation, onPlaceLocationAt],
  );

  const isBrushMode = mode === "raise" || mode === "lower";
  const stageCursor = pendingPlaceId || isBrushMode ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing";

  return (
    <div
      className="relative flex min-h-0 flex-1 overflow-hidden bg-muted/25"
      data-testid="terrain-view"
      data-map-id={currentMap.id}
      data-map-kind={currentMap.kind}
      data-zoom={zoom.toFixed(2)}
      data-reduced-motion={motion.reduced ? "true" : "false"}
      onDragOver={perspectiveMode === "author" ? handleDragOver : undefined}
      onDrop={perspectiveMode === "author" ? handleDrop : undefined}
    >
      {/* 顶部轻量浮条（当前版本模板与种子只读锁定；改地形走「另存为新地形版本…」抽屉） */}
      <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex flex-col items-center gap-1 px-2">
        <div
          className="pointer-events-auto flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card/95 px-2.5 py-1 text-xs shadow-sm backdrop-blur-md"
          data-testid="terrain-toolbar"
        >
          <div
            className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-2xs text-foreground"
            data-testid="terrain-readonly-version"
          >
            <Lock className="size-3 shrink-0 text-muted-foreground" />
            <span className="max-w-36 truncate font-medium">{activeVersion?.label ?? "初版地形"}</span>
            <span className="text-muted-foreground tabular-nums">
              {TERRAIN_TEMPLATE_LABELS[params.template]} · 种子 #{params.seed} · 海平面 {params.seaLevel}
            </span>
          </div>

          {perspectiveMode === "author" && <>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setVersionDrawerOpen(true)}
            data-testid="terrain-open-version-drawer-btn"
          >
            <GitBranchPlus className="size-3" />
            另存为新地形版本…
          </Button>

          <div className="flex items-center gap-1 border-l border-border/70 pl-2" role="group" aria-label="地形修整模式">
            <Button type="button" size="xs" variant={mode === "pan" ? "secondary" : "ghost"} onClick={() => { setMode("pan"); setPendingPlaceId(null); }} data-testid="terrain-mode-pan"><Hand className="size-3" />浏览</Button>
            <Button type="button" size="xs" variant={mode === "raise" ? "secondary" : "ghost"} onClick={() => { setMode("raise"); setPendingPlaceId(null); }} data-testid="terrain-mode-raise"><ArrowUpFromLine className="size-3" />抬高</Button>
            <Button type="button" size="xs" variant={mode === "lower" ? "secondary" : "ghost"} onClick={() => { setMode("lower"); setPendingPlaceId(null); }} data-testid="terrain-mode-lower"><ArrowDownToLine className="size-3" />压低</Button>
            {onMeasureBetweenLocations ? (
              <Button type="button" size="xs" variant={mode === "measure" ? "secondary" : "ghost"} onClick={() => { setMode((m) => (m === "measure" ? "pan" : "measure")); setMeasureStartId(null); }} data-testid="terrain-mode-measure"><Ruler className="size-3" />测距</Button>
            ) : null}
          </div>

          {isBrushMode ? (
            <div className="flex items-center gap-1 border-l border-border/70 pl-2" data-testid="terrain-brush-controls">
              {(["sm", "md", "lg"] as const).map((k) => (
                <Button key={k} type="button" size="xs" variant={brushSize === k ? "secondary" : "ghost"} onClick={() => setBrushSize(k)} data-testid={`terrain-brush-${k}`}>{BRUSH_RADII[k].label}</Button>
              ))}
              <Button type="button" size="icon-xs" variant="ghost" disabled={params.patches.length === 0} onClick={() => updateParams((p) => ({ ...p, patches: p.patches.slice(0, -1) }))} aria-label="撤销上一笔补丁" title="撤销上一笔补丁" data-testid="terrain-undo-patch-btn"><Undo2 className="size-3.5" /></Button>
              <Button type="button" size="icon-xs" variant="ghost" disabled={params.patches.length === 0} onClick={() => updateParams((p) => ({ ...p, patches: [] }))} aria-label="重置笔刷补丁" title="重置笔刷补丁" data-testid="terrain-reset-patches-btn"><RotateCcw className="size-3.5" /></Button>
              <span className="text-2xs text-muted-foreground tabular-nums" data-testid="terrain-patch-count">{params.patches.length} 笔</span>
            </div>
          ) : null}

          {unplacedLocations.length > 0 ? (
            <Button type="button" size="xs" variant={pendingPlaceId ? "secondary" : "outline"} onClick={() => setPendingPlaceId((id) => (id ? null : unplacedLocations[0]!.id))} data-testid="terrain-quick-place-btn">
              <MapPinPlus className="size-3" />
              {pendingPlaceId ? "点击画布落点…" : `落点 (${unplacedLocations.length})`}
            </Button>
          ) : null}

          </>}
          <div className="flex items-center gap-1 border-l border-border/70 pl-2">
            <Button type="button" size="icon-xs" variant="ghost" onClick={() => setZoom((z) => clampZoom(z / 1.25))} aria-label="缩小" data-testid="terrain-zoom-out-btn"><ZoomOut className="size-3.5" /></Button>
            <span className="w-10 text-center text-2xs text-muted-foreground tabular-nums" data-testid="terrain-zoom-label">{Math.round(zoom * 100)}%</span>
            <Button type="button" size="icon-xs" variant="ghost" onClick={() => setZoom((z) => clampZoom(z * 1.25))} aria-label="放大" data-testid="terrain-zoom-in-btn"><ZoomIn className="size-3.5" /></Button>
          </div>

          {perspectiveMode === "author" && (dirty || currentMap.versions.length === 0) ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => {
                onSaveTerrainParams(params, {
                  label: currentMap.versions.length === 0
                    ? `${TERRAIN_TEMPLATE_LABELS[params.template]} 初版（#${params.seed}）`
                    : `笔刷修整 v${currentMap.versions.length + 1}（${params.patches.length} 笔）`,
                });
                setDirty(false);
              }}
              data-testid="terrain-save-params-btn"
              data-dirty={dirty ? "true" : "false"}
            >
              <Save className="size-3" />
              {currentMap.versions.length === 0 ? "保存初始地形版本" : "存为修整新版本"}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 交互地形画布 */}
      <div
        ref={stageRef}
        className={`relative flex flex-1 items-center justify-center overflow-hidden ${stageCursor}`}
        onWheel={handleWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerLeave={() => {
          setBrushPreview(null);
          if (dragOpRef.current?.kind === "pan" || dragOpRef.current?.kind === "brush") dragOpRef.current = null;
        }}
        data-testid="terrain-canvas-stage"
      >
        <div
          className="origin-center rounded-md border border-border bg-card shadow-xs"
          style={{ width: `${canvasW}px`, height: `${canvasH}px`, transform: `translate3d(${pan.x.toFixed(1)}px, ${pan.y.toFixed(1)}px, 0) scale(${zoom})` }}
        >
          <TerrainLayer
            bundle={bundle}
            width={canvasW}
            height={canvasH}
            zoom={zoom}
            motion={motion}
            locations={layerLocations}
            routes={layerRoutes}
            zones={layerZones}
            labels={placedLabels}
            brushPreview={brushPreview}
            onLocationPointerDown={handleLocationPointerDown}
            onLocationEnter={setHoveredLocationId}
            onLocationLeave={() => setHoveredLocationId(null)}
            onLocationDoubleClick={handleLocationDoubleClick}
            onChildFrameDoubleClick={onDrillIntoMap}
            onRouteClick={(routeId) => onSelectionChange({ kind: "edge", id: routeId })}
          />
        </div>
      </div>

      <Plane2DOverlays
        doc={doc}
        currentMap={currentMap}
        mapLocations={mapLocations}
        mapEdges={mapEdges}
        canvasWidth={canvasW}
        zoom={zoom}
        numericAttrKeys={numericAttrKeys}
        thematicAttrKey={thematicAttrKey}
        onThematicAttrKeyChange={setThematicAttrKey}
        thematicRange={thematicRange}
        measureState={measureState}
        onClearMeasure={() => { setMeasureStartId(null); onSetMeasureState?.(null); }}
      />

      {bottomRightSlot ? (
        <div className="pointer-events-none absolute bottom-3 right-3 z-20 flex max-w-[min(236px,calc(100%-1.5rem))] flex-col items-end gap-2">
          {bottomRightSlot}
        </div>
      ) : null}

      <TerrainNewVersionDrawer
        open={versionDrawerOpen}
        onOpenChange={setVersionDrawerOpen}
        doc={doc}
        currentMap={currentMap}
        currentParams={params}
        currentBundle={bundle}
        onActivateVersion={onActivateVersion}
        onConfirmNewVersion={({ params: nextParams, label, relocatedPositions }) => {
          setParams(nextParams);
          setDirty(false);
          onSaveTerrainParams(nextParams, {
            ...(label ? { label } : {}),
            ...(relocatedPositions ? { relocatedPositions } : {}),
          });
        }}
      />
    </div>
  );
}
