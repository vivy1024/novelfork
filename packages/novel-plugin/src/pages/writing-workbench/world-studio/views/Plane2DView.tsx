/**
 * 2D 平面图画布（`picture-2d` 与 `sketch-2d`，返工计划 §4.1 & §4.5 & §5）。
 *
 * 组合 React Flow 节点/连线、`Plane2DSurfaceLayer`、`Plane2DOverlays`、`MapDrawingToolbar`
 * 与 `usePlane2DInteractions`，保持单文件简洁（< 450 行）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyNodeChanges,
  ReactFlow,
  useReactFlow,
  ViewportPortal,
  type NodeChange,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Grid3X3, ImagePlus, Layers, Upload } from "lucide-react";

import { useAuthorizedMediaUrl } from "@/hooks/use-api";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MapDrawingToolbar, type MapCanvasTool } from "../MapDrawingToolbar";
import { buildViewportTransitionOptions, type MapMotionProfile } from "../map-motion";
import { createClearAnnotationsCommand, type MapCommand } from "../useMapCommandHistory";
import {
  formatDistanceValue,
  getPlane2DCanvasSize,
  isPos2D,
  LOCATION_KIND_META,
  pos2DToCanvas,
  resolveFactionColor,
  resolveMapBasemapImageUrl,
  TERRAIN_META,
  type MapExplorationState,
  type MapNode,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldProjectionResult,
} from "../world-map-client-types";
import {
  worldMapEdgeTypes,
  worldMapNodeTypes,
  type WorldLocationFlowNode,
  type WorldRouteFlowEdge,
} from "../WorldMapNodes";
import { Plane2DOverlays, type MeasureOverlayState } from "./Plane2DOverlays";
import { canvasHighlightClass, type CanvasHighlightMap } from "../../canvas-kit";
import { Plane2DSurfaceLayer, type Plane2DCharacterTrack } from "./Plane2DSurfaceLayer";
import { usePlane2DInteractions } from "./usePlane2DInteractions";

export type AtlasSelection =
  | { readonly kind: "location"; readonly id: string }
  | { readonly kind: "edge"; readonly id: string }
  | null;

export interface Plane2DViewProps {
  readonly bookId: string;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly activeTool: MapCanvasTool;
  readonly onToolChange: (tool: MapCanvasTool) => void;
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (next: AtlasSelection) => void;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly justPlacedLocationId?: string | null;
  /** 合并更新/本章变化高亮（新增/修改/删除/聚焦，canvas-kit 口径）。 */
  readonly changeHighlights?: CanvasHighlightMap;
  readonly motion: MapMotionProfile;
  readonly transitionMode: "none" | "drill" | "back" | "stack";
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoLabel?: string;
  readonly redoLabel?: string;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onExecuteCommand: (command: MapCommand) => void;
  readonly onDropTrayLocation: (locationId: string, pos: Pos2D) => void;
  readonly onDrillIntoMap: (targetMapId: string) => void;
  readonly onMeasureBetweenLocations: (fromId: string, toId: string) => Promise<void>;
  readonly measureState: MeasureOverlayState | null;
  readonly onSetMeasureState: (state: MeasureOverlayState | null) => void;
  readonly onUploadBasemapFile: (file: File) => Promise<void>;
  readonly onOpenVersionsDrawer: () => void;
  readonly uploadingBasemap?: boolean;
  readonly bottomRightSlot?: React.ReactNode;
  /** 仅浏览态下隐藏顶中绘图/底图编辑条并锁定节点拖拽，默认 false 保持正式工作台原样。 */
  readonly hideEditingChrome?: boolean;
}

function thematicColorForRatio(t: number): string {
  const clamped = Math.min(1, Math.max(0, t));
  if (clamped < 0.33) return "var(--chart-6)";
  if (clamped < 0.66) return "var(--chart-4)";
  return "var(--chart-7)";
}

export function Plane2DView({
  bookId,
  doc,
  currentMap,
  projection,
  perspectiveMode,
  activeTool,
  onToolChange,
  selection,
  onSelectionChange,
  highlightedEdgeIds,
  justPlacedLocationId,
  changeHighlights,
  motion,
  transitionMode,
  canUndo,
  canRedo,
  undoLabel,
  redoLabel,
  onUndo,
  onRedo,
  onExecuteCommand,
  onDropTrayLocation,
  onDrillIntoMap,
  onMeasureBetweenLocations,
  measureState,
  onSetMeasureState,
  onUploadBasemapFile,
  onOpenVersionsDrawer,
  uploadingBasemap = false,
  bottomRightSlot,
  hideEditingChrome = false,
}: Plane2DViewProps) {
  const colorMode = useColorScheme();
  const reactFlow = useReactFlow();
  const { width: canvasW, height: canvasH } = useMemo(() => getPlane2DCanvasSize(currentMap), [currentMap]);
  const [zoom, setZoom] = useState(1);
  const [showSketchGrid, setShowSketchGrid] = useState(true);
  const [hoveredLocationId, setHoveredLocationId] = useState<string | null>(null);
  const [thematicAttrKey, setThematicAttrKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setThematicAttrKey(null);
    const opts = buildViewportTransitionOptions(
      motion,
      transitionMode === "drill" ? "drill" : transitionMode === "back" ? "back" : "fit",
    );
    if (typeof reactFlow.fitView === "function") {
      try {
        void reactFlow.fitView({ padding: 0.14, ...opts });
      } catch {
        // 测试环境中 mock reactFlow 可能未实现 fitView
      }
    }
  }, [currentMap.id, motion, reactFlow, transitionMode]);

  const basemapMeta = useMemo(() => resolveMapBasemapImageUrl(bookId, currentMap, doc), [bookId, currentMap, doc]);
  // 底图唯一数据源是文档里的版本表（激活版本优先）；媒体资产端点需要鉴权加载。
  const authorizedBasemapUrl = useAuthorizedMediaUrl(basemapMeta.url ?? null);

  const mapLocations = useMemo(
    () => doc.locations.filter((loc) => loc.placement?.mapId === currentMap.id && isPos2D(loc.placement.pos)),
    [currentMap.id, doc.locations],
  );
  const mapLocationIds = useMemo(() => new Set(mapLocations.map((loc) => loc.id)), [mapLocations]);
  const mapEdges = useMemo(
    () => doc.edges.filter((edge) => mapLocationIds.has(edge.fromLocationId) && mapLocationIds.has(edge.toLocationId)),
    [doc.edges, mapLocationIds],
  );
  const mapZones = useMemo(() => doc.zones.filter((zone) => zone.mapId === currentMap.id), [currentMap.id, doc.zones]);
  const mapAnnotations = useMemo(() => doc.annotations[currentMap.id] ?? [], [currentMap.id, doc.annotations]);

  const interactions = usePlane2DInteractions({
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
  });

  const disclosureByLocationId = useMemo(
    () => (perspectiveMode === "pov" && projection?.disclosure.pov
      ? projection.disclosure.pov.byLocation
      : projection?.disclosure.reader ?? {}),
    [perspectiveMode, projection],
  );

  const childMapLookup = useMemo(() => {
    const byLocId = new Map<string, { primary: MapNode; count: number; exploration?: MapExplorationState }>();
    const projectedChildren = projection?.byMapId[currentMap.id]?.childMaps ?? [];
    const explorationByChildId = new Map(projectedChildren.map((c) => [c.childMapId, c.exploration]));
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

  /** 角色轨迹（阶段 5）：只取落在本图、截至投影章的二维锚点，按章排序。 */
  const characterTrackLines = useMemo(() => {
    const lines: Plane2DCharacterTrack[] = [];
    if (!projection) return lines;
    const limit = projection.asOfChapter ?? projection.maxChapter;
    for (const [characterName, track] of Object.entries(projection.characterTracks)) {
      const points = track
        .filter((item) => mapLocationIds.has(item.locationId) && item.mapId === currentMap.id && isPos2D(item.pos) && item.chapterNumber <= limit)
        .sort((a, b) => a.chapterNumber - b.chapterNumber);
      const last = points.at(-1);
      if (!last) continue;
      lines.push({
        characterName,
        points: points.map((item) => ({ pos: item.pos as Pos2D, chapterNumber: item.chapterNumber })),
        staleSinceChapter: last.staleSinceChapter,
      });
    }
    return lines;
  }, [currentMap.id, mapLocationIds, projection]);

  const residentsByLocationId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const pos of projection?.characterPositions ?? []) {
      // 失效以后的去向未知，只显示历史轨迹，不再挂「当前在场」头像。
      if (pos.staleSinceChapter !== undefined) continue;
      const list = map.get(pos.locationId) ?? [];
      if (!list.includes(pos.characterName)) list.push(pos.characterName);
      map.set(pos.locationId, list);
    }
    return map;
  }, [projection]);

  const numericAttrKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const loc of mapLocations) {
      if (!loc.attributes) continue;
      for (const [k, v] of Object.entries(loc.attributes)) {
        if (typeof v === "number" && Number.isFinite(v)) keys.add(k);
      }
    }
    return [...keys];
  }, [mapLocations]);

  const thematicRange = useMemo(() => {
    if (!thematicAttrKey) return null;
    const values = mapLocations
      .map((l) => l.attributes?.[thematicAttrKey])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (values.length === 0) return null;
    return { min: Math.min(...values), max: Math.max(...values) };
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

  const factionById = useMemo(() => new Map(doc.factions.map((f) => [f.id, f])), [doc.factions]);

  const computedNodes = useMemo<WorldLocationFlowNode[]>(() => {
    return mapLocations
      .filter((loc) => perspectiveMode !== "pov" || disclosureByLocationId[loc.id]?.state !== "hidden")
      .map((loc) => {
        const pos = loc.placement!.pos as Pos2D;
        const { x, y } = pos2DToCanvas(pos, canvasW, canvasH);
        const faction = loc.factionId ? factionById.get(loc.factionId) : undefined;
        const childInfo = childMapLookup.get(loc.id);
        const showChildFrame = Boolean(childInfo && (perspectiveMode !== "pov" || childInfo.exploration !== "hidden"));

        let thematicColor: string | undefined;
        let thematicBadge: string | undefined;
        if (thematicAttrKey && thematicRange && typeof loc.attributes?.[thematicAttrKey] === "number") {
          const val = loc.attributes[thematicAttrKey]!;
          const span = thematicRange.max - thematicRange.min;
          thematicColor = thematicColorForRatio(span > 0 ? (val - thematicRange.min) / span : 0.5);
          thematicBadge = `${thematicAttrKey}: ${val}`;
        }

        const highlightClass = canvasHighlightClass(changeHighlights?.get(loc.id));
        return {
          id: loc.id,
          type: "location",
          position: { x, y },
          selected: selection?.kind === "location" && selection.id === loc.id,
          draggable: perspectiveMode === "author" && !hideEditingChrome && activeTool === "select",
          data: {
            name: loc.name,
            kind: loc.kind,
            kindLabel: LOCATION_KIND_META[loc.kind]?.label ?? "地点",
            ...(faction ? { factionColor: resolveFactionColor(faction), factionName: faction.name } : {}),
            isCapital: faction?.capitalLocationId === loc.id,
            isVehicle: loc.isVehicle,
            ...(showChildFrame && childInfo
              ? { childMapId: childInfo.primary.id, childMapCount: childInfo.count, childExploration: childInfo.exploration }
              : {}),
            ...(thematicColor ? { thematicColor, thematicBadge } : {}),
            residents: residentsByLocationId.get(loc.id) ?? [],
            dimmed: Boolean(spotlightSet && !spotlightSet.has(loc.id)),
            spotlight: Boolean(spotlightSet && spotlightSet.has(loc.id) && focusLocationId !== loc.id),
            justPlaced: justPlacedLocationId === loc.id,
            pinned: Boolean(loc.pinned),
            ...(highlightClass ? { highlightClass } : {}),
            disclosure: disclosureByLocationId[loc.id]?.state,
            needsReview: loc.provenance?.status === "needs-review",
            reducedMotion: motion.reduced,
          },
        };
      });
  }, [
    activeTool,
    canvasH,
    canvasW,
    childMapLookup,
    disclosureByLocationId,
    factionById,
    focusLocationId,
    changeHighlights,
    hideEditingChrome,
    justPlacedLocationId,
    mapLocations,
    motion.reduced,
    perspectiveMode,
    residentsByLocationId,
    selection,
    spotlightSet,
    thematicAttrKey,
    thematicRange,
  ]);

  // 拖拽只临时覆盖本轮计算出的节点；切章时不等 effect 执行才移除上一轮的头像。
  const [drag, setDrag] = useState({ source: computedNodes, nodes: computedNodes });
  const flowNodes = drag.source === computedNodes ? drag.nodes : computedNodes;

  const flowEdges = useMemo<WorldRouteFlowEdge[]>(() => {
    const visibleIds = new Set(computedNodes.map((n) => n.id));
    return mapEdges
      .filter((edge) => visibleIds.has(edge.fromLocationId) && visibleIds.has(edge.toLocationId))
      .map((edge) => {
        const isSelected = selection?.kind === "edge" && selection.id === edge.id;
        const isHighlighted = Boolean(highlightedEdgeIds?.has(edge.id));
        const connectedToFocus = Boolean(
          focusLocationId && (edge.fromLocationId === focusLocationId || edge.toLocationId === focusLocationId),
        );
        const edgeHighlightClass = canvasHighlightClass(changeHighlights?.get(edge.id));
        return {
          id: edge.id,
          type: "route",
          ...(edgeHighlightClass ? { className: edgeHighlightClass } : {}),
          source: edge.fromLocationId,
          target: edge.toLocationId,
          selected: isSelected,
          data: {
            terrain: edge.terrain,
            terrainLabel: TERRAIN_META[edge.terrain]?.label ?? edge.terrain,
            distanceLabel: formatDistanceValue(edge.distance, edge.distanceUnit ?? doc.scale.unit),
            label: edge.label,
            bidirectional: edge.bidirectional,
            highlighted: isHighlighted || connectedToFocus,
            selectedEdge: isSelected,
            dimmed: Boolean(focusLocationId && !connectedToFocus && !isHighlighted && !isSelected),
            reducedMotion: motion.reduced,
          },
        };
      });
  }, [changeHighlights, computedNodes, doc.scale.unit, focusLocationId, highlightedEdgeIds, mapEdges, motion.reduced, selection]);

  const handleNodesChange = useCallback((changes: NodeChange<WorldLocationFlowNode>[]) => {
    setDrag((prev) => ({
      source: computedNodes,
      nodes: applyNodeChanges(changes, prev.source === computedNodes ? prev.nodes : computedNodes),
    }));
  }, [computedNodes]);

  const handleNodeDoubleClick = useCallback((_event: unknown, node: WorldLocationFlowNode) => {
    const childInfo = childMapLookup.get(node.id);
    if (childInfo) onDrillIntoMap(childInfo.primary.id);
  }, [childMapLookup, onDrillIntoMap]);

  const fadeStyle = useMemo<React.CSSProperties>(() => {
    if (transitionMode === "stack" && motion.stackSwitchMs > 0) {
      return { animation: `nf-map-stack-enter ${motion.stackSwitchMs}ms ${motion.easeOut}` };
    }
    if ((transitionMode === "drill" || transitionMode === "back") && motion.drillFadeMs > 0) {
      const ms = transitionMode === "back" ? motion.backFadeMs : motion.drillFadeMs;
      return { animation: `nf-map-fade-enter ${ms}ms ${motion.easeOut}` };
    }
    return {};
  }, [motion.backFadeMs, motion.drillFadeMs, motion.easeOut, motion.stackSwitchMs, transitionMode]);

  return (
    <div
      key={currentMap.id}
      className="relative flex min-h-0 flex-1 overflow-hidden bg-muted/25"
      style={fadeStyle}
      onDragOver={perspectiveMode === "author" ? interactions.handleDragOver : undefined}
      onDrop={perspectiveMode === "author" ? interactions.handleDrop : undefined}
      data-testid="plane-2d-view"
      data-map-id={currentMap.id}
      data-map-kind={currentMap.kind}
      data-reduced-motion={motion.reduced ? "true" : "false"}
    >
      <style>{`
        @keyframes nf-map-fade-enter { from { opacity: 0; } to { opacity: 1; } }
        @keyframes nf-map-stack-enter { from { opacity: 0; transform: translateY(${motion.stackOffsetPx}px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes nf-map-place-pop-kf { 0% { opacity: 0; transform: translate(-50%, -50%) scale(0.9); } 100% { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
        .nf-map-place-pop { animation: nf-map-place-pop-kf var(--motion-map-place, 220ms) cubic-bezier(0.22, 1, 0.36, 1); }
        .react-flow__viewport-portal { z-index: 0; }
        .react-flow__edges { z-index: 1; }
        .react-flow__edgelabel-renderer { z-index: 2; }
        .react-flow__nodes { z-index: 3; }
        @media (prefers-reduced-motion: reduce) { .nf-map-place-pop { animation: none !important; } }
      `}</style>

      {/* 顶中悬浮绘图/编辑工具栏 */}
      {perspectiveMode === "author" && !hideEditingChrome && <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex flex-col items-center gap-1.5">
        <MapDrawingToolbar
          activeTool={activeTool}
          onToolChange={onToolChange}
          color={interactions.drawColor}
          onColorChange={interactions.setDrawColor}
          strokeSize={interactions.strokeSize}
          onStrokeSizeChange={interactions.setStrokeSize}
          shapeType={interactions.shapeType}
          onShapeTypeChange={interactions.setShapeType}
          stampKind={interactions.stampKind}
          onStampKindChange={interactions.setStampKind}
          stampScale={interactions.stampScale}
          onStampScaleChange={interactions.setStampScale}
          textStyle={interactions.textStyle}
          onTextStyleChange={interactions.setTextStyle}
          canUndo={canUndo}
          canRedo={canRedo}
          undoLabel={undoLabel}
          redoLabel={redoLabel}
          onUndo={onUndo}
          onRedo={onRedo}
          annotationCount={mapAnnotations.length}
          onClearAnnotations={() => {
            if (mapAnnotations.length > 0) {
              onExecuteCommand(createClearAnnotationsCommand(currentMap.id, mapAnnotations));
            }
          }}
        />

        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          {currentMap.kind === "sketch-2d" ? (
            <Button
              type="button"
              size="xs"
              variant={showSketchGrid ? "secondary" : "outline"}
              className="h-7 gap-1 bg-card/90 text-2xs"
              onClick={() => setShowSketchGrid((prev) => !prev)}
              data-testid="sketch-grid-toggle"
            >
              <Grid3X3 className="size-3" />
              {showSketchGrid ? "网格：开" : "网格：关"}
            </Button>
          ) : null}

          {currentMap.kind === "picture-2d" ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = "";
                  if (file) void onUploadBasemapFile(file);
                }}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={uploadingBasemap}
                className="h-7 gap-1 bg-card/90 text-2xs"
                onClick={() => fileInputRef.current?.click()}
                data-testid="picture-upload-btn"
              >
                <Upload className="size-3" />
                {uploadingBasemap ? "上传中…" : "上传图片底图"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 gap-1 bg-card/90 text-2xs"
                onClick={onOpenVersionsDrawer}
                data-testid="picture-versions-btn"
              >
                <Layers className="size-3" />
                底图版本与地名核验（{currentMap.versions.length}）
              </Button>
            </>
          ) : null}

          {activeTool === "route" ? (
            <span className="rounded-md border border-border bg-card/95 px-2 py-1 text-2xs text-foreground">
              {interactions.routeStartId ? "已选起点，请点击第二个地点连线" : "路线模式：依次点击两个地点连线"}
            </span>
          ) : null}

          {activeTool === "zone" ? (
            <div className="flex items-center gap-1.5 rounded-md border border-border bg-card/95 px-2 py-1 text-2xs">
              <span className="text-muted-foreground tabular-nums">
                区域顶点：{interactions.zoneDraftPoints.length}（需 ≥3 点）
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={interactions.zoneDraftPoints.length < 3 || doc.factions.length === 0}
                onClick={interactions.handleFinishZone}
                className="h-6 px-2 text-2xs"
              >
                闭合区域
              </Button>
              {interactions.zoneDraftPoints.length > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => interactions.setZoneDraftPoints([])}
                  className="h-6 px-1.5 text-2xs"
                >
                  取消
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {currentMap.kind === "picture-2d" && !authorizedBasemapUrl ? (
          <div
            className="pointer-events-auto mx-3 flex w-fit max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card/94 px-3 py-1.5 text-xs shadow-xs backdrop-blur-sm"
            data-testid="picture-empty-guide"
          >
            <ImagePlus className="size-4 shrink-0 text-primary" />
            <span className="text-muted-foreground">尚未绑定底图图片，可上传或请 AI 绘制本层舆图</span>
            <Button type="button" size="xs" className="shrink-0" onClick={onOpenVersionsDrawer}>
              请 AI 画这张图
            </Button>
          </div>
        ) : null}
      </div>}

      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={worldMapNodeTypes}
        edgeTypes={worldMapEdgeTypes}
        onNodesChange={handleNodesChange}
        onNodeDragStart={interactions.handleNodeDragStart}
        onNodeDragStop={interactions.handleNodeDragStop}
        onNodeClick={interactions.handleNodeClick}
        onNodeDoubleClick={handleNodeDoubleClick}
        onNodeMouseEnter={(_e, node) => setHoveredLocationId(node.id)}
        onNodeMouseLeave={() => setHoveredLocationId(null)}
        onEdgeClick={(_e, edge) => onSelectionChange({ kind: "edge", id: edge.id })}
        onConnect={interactions.handleConnect}
        onPaneClick={interactions.handlePaneClick}
        onMove={(_e, vp: Viewport) => setZoom(vp.zoom)}
        panOnDrag={activeTool === "select" || activeTool === "pan"}
        zoomOnDoubleClick={false}
        minZoom={0.2}
        maxZoom={5}
        fitView
        proOptions={{ hideAttribution: true }}
      >
        <ViewportPortal>
          <Plane2DSurfaceLayer
            currentMap={currentMap}
            canvasW={canvasW}
            canvasH={canvasH}
            colorMode={colorMode}
            basemapImageUrl={authorizedBasemapUrl}
            showSketchGrid={showSketchGrid}
            mapZones={mapZones}
            zoneDraftPoints={interactions.zoneDraftPoints}
            factionById={factionById}
            mapAnnotations={mapAnnotations}
            activeStrokePoints={interactions.activeStrokePoints}
            activeShapeDraft={interactions.activeShapeDraft}
            drawColor={interactions.drawColor}
            strokeSize={interactions.strokeSize}
            shapeType={interactions.shapeType}
            perspectiveMode={perspectiveMode}
            mapLocations={mapLocations}
            disclosureByLocationId={disclosureByLocationId}
            reducedMotion={motion.reduced}
            characterTracks={characterTrackLines}
            trackTransitionMs={motion.placeSpringMs}
          />
        </ViewportPortal>
      </ReactFlow>

      {interactions.isPointerDrawTool ? (
        <div
          className={`absolute inset-0 z-10 ${activeTool === "eraser" ? "cursor-cell" : "cursor-crosshair"}`}
          onPointerDown={interactions.handleDrawPointerDown}
          onPointerMove={interactions.handleDrawPointerMove}
          onPointerUp={interactions.handleDrawPointerUp}
          data-testid="plane-2d-draw-capture"
        />
      ) : null}

      {interactions.textDraft ? (
        <div
          className="pointer-events-auto absolute left-1/2 top-24 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border border-border bg-card p-2 shadow-md"
          data-testid="plane-2d-text-input-bar"
        >
          <Input
            autoFocus
            aria-label="舆图文字标注内容"
            value={interactions.textDraft.value}
            onChange={(e) => interactions.setTextDraft(interactions.textDraft ? { ...interactions.textDraft, value: e.currentTarget.value } : null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") interactions.handleCommitText();
              if (e.key === "Escape") interactions.setTextDraft(null);
            }}
            placeholder="输入标注文字，回车落印"
            className="h-8 w-52 text-xs"
          />
          <Button type="button" size="xs" onClick={interactions.handleCommitText}>落印</Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => interactions.setTextDraft(null)}>取消</Button>
        </div>
      ) : null}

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
        onClearMeasure={() => {
          interactions.clearMeasureStart();
          onSetMeasureState(null);
        }}
      />

      {bottomRightSlot ? (
        <div className="pointer-events-none absolute bottom-3 right-3 z-20 flex max-w-[min(236px,calc(100%-1.5rem))] flex-col items-end gap-2">
          {bottomRightSlot}
        </div>
      ) : null}
    </div>
  );
}
