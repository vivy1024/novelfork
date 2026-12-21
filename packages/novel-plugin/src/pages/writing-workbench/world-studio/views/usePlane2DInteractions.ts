/**
 * 2D 平面图交互与绘图状态 Hook。
 *
 * 封装节点拖拽移动、拉线与点击连线、势力多边形区域绘制、就地文字标注、
 * 压感画笔 / roughjs 图形 / 橡皮擦指针处理、托盘与图章拖放及测距操作，
 * 所有文档变更均经命令栈 `onExecuteCommand` 提交。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useReactFlow, type Connection } from "@xyflow/react";

import { hitTestAnnotation } from "../map-drawing-kit";
import type { MapCanvasTool } from "../MapDrawingToolbar";
import { TRAY_LOCATION_DRAG_MIME } from "../PlacementTray";
import {
  createAddAnnotationCommand,
  createAddEdgeCommand,
  createAddLocationCommand,
  createAddZoneCommand,
  createMoveLocationCommand,
  createRemoveAnnotationCommand,
  type MapCommand,
} from "../useMapCommandHistory";
import {
  canvasToPos2D,
  isPos2D,
  resolveFactionColor,
  type FactionZone,
  type MapNode,
  type MapShapeType,
  type MapStampKind,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldLocationNode,
  type WorldMapAnnotation,
  type WorldRouteEdge,
} from "../world-map-client-types";
import type { WorldLocationFlowNode } from "../WorldMapNodes";
import type { MeasureOverlayState } from "./Plane2DOverlays";

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
}

export interface UsePlane2DInteractionsOptions {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly mapLocations: readonly WorldLocationNode[];
  readonly mapAnnotations: readonly WorldMapAnnotation[];
  readonly canvasW: number;
  readonly canvasH: number;
  readonly activeTool: MapCanvasTool;
  readonly onToolChange: (tool: MapCanvasTool) => void;
  readonly onSelectionChange: (next: { readonly kind: "location" | "edge"; readonly id: string } | null) => void;
  readonly onExecuteCommand: (command: MapCommand) => void;
  readonly onDropTrayLocation: (locationId: string, pos: Pos2D) => void;
  readonly onMeasureBetweenLocations: (fromId: string, toId: string) => Promise<void>;
  readonly onSetMeasureState: (state: MeasureOverlayState | null) => void;
}

export function usePlane2DInteractions({
  doc,
  currentMap,
  mapLocations,
  mapAnnotations,
  canvasW,
  canvasH,
  activeTool,
  onToolChange,
  onSelectionChange,
  onExecuteCommand,
  onDropTrayLocation,
  onMeasureBetweenLocations,
  onSetMeasureState,
}: UsePlane2DInteractionsOptions) {
  const reactFlow = useReactFlow();

  const [drawColor, setDrawColor] = useState("#2c2218");
  const [strokeSize, setStrokeSize] = useState(5);
  const [shapeType, setShapeType] = useState<MapShapeType>("arrow");
  const [stampKind, setStampKind] = useState<MapStampKind>("mountain");
  const [stampScale, setStampScale] = useState(1);
  const [textStyle, setTextStyle] = useState<"serif" | "sans" | "banner">("serif");

  const [routeStartId, setRouteStartId] = useState<string | null>(null);
  const [measureStart, setMeasureStart] = useState<{ readonly locationId?: string; readonly label: string; readonly pos: Pos2D } | null>(null);
  const [zoneDraftPoints, setZoneDraftPoints] = useState<Pos2D[]>([]);
  const [textDraft, setTextDraft] = useState<{ readonly x: number; readonly y: number; readonly value: string } | null>(null);
  const [activeStrokePoints, setActiveStrokePoints] = useState<[number, number][] | null>(null);
  const [activeShapeDraft, setActiveShapeDraft] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  const dragOriginPosRef = useRef<Map<string, Pos2D>>(new Map());

  useEffect(() => {
    setRouteStartId(null);
    setMeasureStart(null);
    setZoneDraftPoints([]);
    setTextDraft(null);
    setActiveStrokePoints(null);
    setActiveShapeDraft(null);
  }, [currentMap.id]);

  const computeStraightKm = useCallback((a: Pos2D, b: Pos2D): number | undefined => {
    if (currentMap.frame.kind !== "2d" || !currentMap.frame.extentKm) return undefined;
    const dx = (b.u - a.u) * currentMap.frame.extentKm.w;
    const dy = (b.v - a.v) * currentMap.frame.extentKm.h;
    return Math.hypot(dx, dy);
  }, [currentMap.frame]);

  const createEdgeBetween = useCallback((fromId: string, toId: string) => {
    if (fromId === toId) return;
    const fromLoc = mapLocations.find((l) => l.id === fromId);
    const toLoc = mapLocations.find((l) => l.id === toId);
    if (!fromLoc || !toLoc) return;
    let distance = 50;
    if (fromLoc.placement && toLoc.placement && isPos2D(fromLoc.placement.pos) && isPos2D(toLoc.placement.pos)) {
      const km = computeStraightKm(fromLoc.placement.pos, toLoc.placement.pos);
      if (km !== undefined) distance = Math.max(1, Math.round(km * 10) / 10);
    }
    const edge: WorldRouteEdge = {
      id: makeId("edge"),
      fromLocationId: fromId,
      toLocationId: toId,
      bidirectional: true,
      distance,
      terrain: "road",
      provenance: { source: "author", status: "confirmed" },
    };
    onExecuteCommand(createAddEdgeCommand(edge));
    onSelectionChange({ kind: "edge", id: edge.id });
  }, [computeStraightKm, mapLocations, onExecuteCommand, onSelectionChange]);

  const handleConnect = useCallback((conn: Connection) => {
    if (conn.source && conn.target) createEdgeBetween(conn.source, conn.target);
  }, [createEdgeBetween]);

  const handleNodeDragStart = useCallback((_event: unknown, node: WorldLocationFlowNode) => {
    const loc = mapLocations.find((l) => l.id === node.id);
    if (loc?.placement && isPos2D(loc.placement.pos)) {
      dragOriginPosRef.current.set(node.id, loc.placement.pos);
    }
  }, [mapLocations]);

  const handleNodeDragStop = useCallback((_event: unknown, node: WorldLocationFlowNode) => {
    const loc = mapLocations.find((l) => l.id === node.id);
    if (!loc) return;
    const fromPos = dragOriginPosRef.current.get(node.id)
      ?? (loc.placement && isPos2D(loc.placement.pos) ? loc.placement.pos : undefined);
    dragOriginPosRef.current.delete(node.id);
    const toPos = canvasToPos2D(node.position.x, node.position.y, canvasW, canvasH);
    if (!fromPos || (Math.abs(fromPos.u - toPos.u) < 1e-4 && Math.abs(fromPos.v - toPos.v) < 1e-4)) return;
    onExecuteCommand(createMoveLocationCommand({
      locationId: loc.id,
      locationName: loc.name,
      fromPlacement: { ...loc.placement, mapId: currentMap.id, pos: fromPos },
      toPos,
      ...(loc.pinned ? { fromPinned: true } : {}),
    }));
  }, [canvasH, canvasW, currentMap.id, mapLocations, onExecuteCommand]);

  const handleNodeClick = useCallback((_event: unknown, node: WorldLocationFlowNode) => {
    const loc = mapLocations.find((l) => l.id === node.id);
    if (!loc || !loc.placement || !isPos2D(loc.placement.pos)) return;

    if (activeTool === "route") {
      if (!routeStartId) setRouteStartId(loc.id);
      else if (routeStartId === loc.id) setRouteStartId(null);
      else {
        createEdgeBetween(routeStartId, loc.id);
        setRouteStartId(null);
      }
      return;
    }

    if (activeTool === "measure") {
      const pos = loc.placement.pos;
      if (!measureStart) {
        setMeasureStart({ locationId: loc.id, label: loc.name, pos });
        onSetMeasureState({ fromLabel: loc.name });
      } else {
        const straightKm = computeStraightKm(measureStart.pos, pos);
        const walkSpeed = doc.scale.travelSpeeds.walk || 4;
        if (measureStart.locationId && measureStart.locationId !== loc.id) {
          onSetMeasureState({
            fromLabel: measureStart.label,
            toLabel: loc.name,
            loading: true,
            ...(straightKm !== undefined ? { straightKm, straightEstimatedHours: straightKm / walkSpeed } : {}),
          });
          void onMeasureBetweenLocations(measureStart.locationId, loc.id);
        } else {
          onSetMeasureState({
            fromLabel: measureStart.label,
            toLabel: loc.name,
            ...(straightKm !== undefined ? { straightKm, straightEstimatedHours: straightKm / walkSpeed } : {}),
          });
        }
        setMeasureStart(null);
      }
      return;
    }

    onSelectionChange({ kind: "location", id: loc.id });
  }, [
    activeTool,
    computeStraightKm,
    createEdgeBetween,
    doc.scale.travelSpeeds.walk,
    mapLocations,
    measureStart,
    onMeasureBetweenLocations,
    onSelectionChange,
    onSetMeasureState,
    routeStartId,
  ]);

  const handlePaneClick = useCallback((event: React.MouseEvent) => {
    const pt = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const pos = canvasToPos2D(pt.x, pt.y, canvasW, canvasH);

    if (activeTool === "location") {
      const newLoc: WorldLocationNode = {
        id: makeId("loc"),
        name: `新地点 ${doc.locations.length + 1}`,
        kind: "custom",
        ...(currentMap.representsLocationId ? { parentLocationId: currentMap.representsLocationId } : {}),
        placement: { mapId: currentMap.id, pos, source: "author" },
        provenance: { source: "author", status: "confirmed" },
      };
      onExecuteCommand(createAddLocationCommand(newLoc));
      onSelectionChange({ kind: "location", id: newLoc.id });
      onToolChange("select");
      return;
    }

    if (activeTool === "zone") {
      setZoneDraftPoints((prev) => [...prev, pos]);
      return;
    }

    if (activeTool === "stamp") {
      const ann: WorldMapAnnotation = {
        id: makeId("stamp"),
        kind: "stamp",
        stampKind,
        x: pt.x,
        y: pt.y,
        scale: stampScale,
        rotation: 0,
        color: drawColor,
        opacity: 0.95,
      };
      onExecuteCommand(createAddAnnotationCommand(currentMap.id, ann, "落印图章"));
      return;
    }

    if (activeTool === "text") {
      setTextDraft({ x: pt.x, y: pt.y, value: "" });
      return;
    }

    if (activeTool === "measure") {
      const label = `(${(pos.u * 100).toFixed(0)}%, ${(pos.v * 100).toFixed(0)}%)`;
      if (!measureStart) {
        setMeasureStart({ label, pos });
        onSetMeasureState({ fromLabel: label });
      } else {
        const straightKm = computeStraightKm(measureStart.pos, pos);
        const walkSpeed = doc.scale.travelSpeeds.walk || 4;
        onSetMeasureState({
          fromLabel: measureStart.label,
          toLabel: label,
          ...(straightKm !== undefined ? { straightKm, straightEstimatedHours: straightKm / walkSpeed } : {}),
        });
        setMeasureStart(null);
      }
      return;
    }

    onSelectionChange(null);
  }, [
    activeTool,
    canvasH,
    canvasW,
    computeStraightKm,
    currentMap.id,
    currentMap.representsLocationId,
    doc.locations.length,
    doc.scale.travelSpeeds.walk,
    drawColor,
    measureStart,
    onExecuteCommand,
    onSelectionChange,
    onSetMeasureState,
    onToolChange,
    reactFlow,
    stampKind,
    stampScale,
  ]);

  const handleFinishZone = useCallback(() => {
    if (zoneDraftPoints.length < 3) return;
    const defaultFaction = doc.factions[0];
    if (!defaultFaction) {
      setZoneDraftPoints([]);
      return;
    }
    const zone: FactionZone = {
      id: makeId("zone"),
      factionId: defaultFaction.id,
      mapId: currentMap.id,
      label: `${defaultFaction.name}势力范围`,
      points: zoneDraftPoints,
      color: resolveFactionColor(defaultFaction),
      provenance: { source: "author", status: "confirmed" },
    };
    onExecuteCommand(createAddZoneCommand(zone));
    setZoneDraftPoints([]);
    onToolChange("select");
  }, [currentMap.id, doc.factions, onExecuteCommand, onToolChange, zoneDraftPoints]);

  const handleCommitText = useCallback(() => {
    if (!textDraft || !textDraft.value.trim()) {
      setTextDraft(null);
      return;
    }
    const ann: WorldMapAnnotation = {
      id: makeId("text"),
      kind: "text",
      x: textDraft.x,
      y: textDraft.y,
      text: textDraft.value.trim(),
      fontSize: 22,
      color: drawColor,
      style: textStyle,
      italic: false,
      letterSpacing: 3,
      opacity: 0.92,
    };
    onExecuteCommand(createAddAnnotationCommand(currentMap.id, ann, `标注文字「${ann.text}」`));
    setTextDraft(null);
  }, [currentMap.id, drawColor, onExecuteCommand, textDraft, textStyle]);

  const isPointerDrawTool = activeTool === "pen" || activeTool === "shape" || activeTool === "eraser";

  const handleDrawPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!isPointerDrawTool) return;
    event.stopPropagation();
    const pt = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    if (activeTool === "pen") setActiveStrokePoints([[pt.x, pt.y]]);
    else if (activeTool === "shape") setActiveShapeDraft({ x: pt.x, y: pt.y, w: 0, h: 0 });
    else if (activeTool === "eraser") {
      const hit = hitTestAnnotation(mapAnnotations, pt.x, pt.y, 16);
      if (hit) {
        const idx = mapAnnotations.findIndex((a) => a.id === hit.id);
        onExecuteCommand(createRemoveAnnotationCommand(currentMap.id, hit, idx));
      }
    }
  }, [activeTool, currentMap.id, isPointerDrawTool, mapAnnotations, onExecuteCommand, reactFlow]);

  const handleDrawPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!isPointerDrawTool || event.buttons === 0) return;
    const pt = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    if (activeTool === "pen" && activeStrokePoints) {
      setActiveStrokePoints((prev) => (prev ? [...prev, [pt.x, pt.y]] : prev));
    } else if (activeTool === "shape" && activeShapeDraft) {
      setActiveShapeDraft((prev) => (prev ? { ...prev, w: pt.x - prev.x, h: pt.y - prev.y } : prev));
    } else if (activeTool === "eraser") {
      const hit = hitTestAnnotation(mapAnnotations, pt.x, pt.y, 16);
      if (hit) {
        const idx = mapAnnotations.findIndex((a) => a.id === hit.id);
        onExecuteCommand(createRemoveAnnotationCommand(currentMap.id, hit, idx));
      }
    }
  }, [activeShapeDraft, activeStrokePoints, activeTool, currentMap.id, isPointerDrawTool, mapAnnotations, onExecuteCommand, reactFlow]);

  const handleDrawPointerUp = useCallback(() => {
    if (activeTool === "pen" && activeStrokePoints && activeStrokePoints.length >= 2) {
      const ann: WorldMapAnnotation = {
        id: makeId("stroke"),
        kind: "stroke",
        points: activeStrokePoints,
        color: drawColor,
        size: strokeSize,
        opacity: 0.9,
        tool: "pen",
      };
      onExecuteCommand(createAddAnnotationCommand(currentMap.id, ann, "绘制笔触"));
    }
    if (activeTool === "shape" && activeShapeDraft && (Math.abs(activeShapeDraft.w) > 4 || Math.abs(activeShapeDraft.h) > 4)) {
      const ann: WorldMapAnnotation = {
        id: makeId("shape"),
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
        seed: Math.floor(Math.random() * 100000) + 1,
      };
      onExecuteCommand(createAddAnnotationCommand(currentMap.id, ann, "绘制图形"));
    }
    setActiveStrokePoints(null);
    setActiveShapeDraft(null);
  }, [activeShapeDraft, activeStrokePoints, activeTool, currentMap.id, drawColor, onExecuteCommand, shapeType, strokeSize]);

  const handleDragOver = useCallback((event: React.DragEvent) => {
    if (
      event.dataTransfer.types.includes(TRAY_LOCATION_DRAG_MIME)
      || event.dataTransfer.types.includes("application/x-novelfork-map-stamp")
    ) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
  }, []);

  const handleDrop = useCallback((event: React.DragEvent) => {
    const locationId = event.dataTransfer.getData(TRAY_LOCATION_DRAG_MIME);
    const droppedStamp = event.dataTransfer.getData("application/x-novelfork-map-stamp") as MapStampKind | "";
    if (!locationId && !droppedStamp) return;
    event.preventDefault();
    const pt = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    if (locationId) {
      onDropTrayLocation(locationId, canvasToPos2D(pt.x, pt.y, canvasW, canvasH));
    } else if (droppedStamp) {
      const ann: WorldMapAnnotation = {
        id: makeId("stamp"),
        kind: "stamp",
        stampKind: droppedStamp,
        x: pt.x,
        y: pt.y,
        scale: stampScale,
        rotation: 0,
        color: drawColor,
        opacity: 0.95,
      };
      onExecuteCommand(createAddAnnotationCommand(currentMap.id, ann, "拖入图章"));
    }
  }, [canvasH, canvasW, currentMap.id, drawColor, onDropTrayLocation, onExecuteCommand, reactFlow, stampScale]);

  return {
    drawColor,
    setDrawColor,
    strokeSize,
    setStrokeSize,
    shapeType,
    setShapeType,
    stampKind,
    setStampKind,
    stampScale,
    setStampScale,
    textStyle,
    setTextStyle,
    routeStartId,
    zoneDraftPoints,
    setZoneDraftPoints,
    textDraft,
    setTextDraft,
    activeStrokePoints,
    activeShapeDraft,
    isPointerDrawTool,
    clearMeasureStart: () => setMeasureStart(null),
    handleConnect,
    handleNodeDragStart,
    handleNodeDragStop,
    handleNodeClick,
    handlePaneClick,
    handleFinishZone,
    handleCommitText,
    handleDrawPointerDown,
    handleDrawPointerMove,
    handleDrawPointerUp,
    handleDragOver,
    handleDrop,
  };
}
