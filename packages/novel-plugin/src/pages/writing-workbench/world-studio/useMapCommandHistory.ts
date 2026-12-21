/**
 * 世界地图 2D 命令栈（返工计划 §2 & §4.1）。
 *
 * 与全量 JSON 快照栈不同，每一步记录精确的 do/undo 变换命令（上限 100 步），
 * 覆盖地点落位、拖拽移动、收回托盘、新增地点、连线增删、势力区域增删与手绘标注增删，
 * 支持 Ctrl+Z 撤销与 Ctrl+Shift+Z / Ctrl+Y 重做。
 */

import { useCallback, useRef, useState } from "react";

import type {
  FactionZone,
  LocationPlacement,
  MapVersion,
  Pos,
  Pos2D,
  WorldAtlasDocument,
  WorldLocationNode,
  WorldMapAnnotation,
  WorldRouteEdge,
} from "./world-map-client-types";

export const MAX_MAP_COMMAND_HISTORY = 100;

export interface MapCommand {
  readonly id: string;
  readonly label: string;
  readonly redo: (doc: WorldAtlasDocument) => WorldAtlasDocument;
  readonly undo: (doc: WorldAtlasDocument) => WorldAtlasDocument;
}

export interface MapCommandHistoryState {
  readonly past: readonly MapCommand[];
  readonly future: readonly MapCommand[];
  readonly maxSize: number;
}

export function createCommandHistoryState(maxSize = MAX_MAP_COMMAND_HISTORY): MapCommandHistoryState {
  return { past: [], future: [], maxSize };
}

export function pushCommandToHistory(
  state: MapCommandHistoryState,
  command: MapCommand,
): MapCommandHistoryState {
  const nextPast = [...state.past, command];
  const trimmed = nextPast.length > state.maxSize
    ? nextPast.slice(nextPast.length - state.maxSize)
    : nextPast;
  return {
    ...state,
    past: trimmed,
    future: [],
  };
}

export function undoCommandInHistory(
  state: MapCommandHistoryState,
  doc: WorldAtlasDocument,
): { readonly state: MapCommandHistoryState; readonly doc: WorldAtlasDocument; readonly command?: MapCommand } {
  if (state.past.length === 0) return { state, doc };
  const command = state.past[state.past.length - 1]!;
  const nextDoc = command.undo(doc);
  return {
    state: {
      ...state,
      past: state.past.slice(0, -1),
      future: [command, ...state.future].slice(0, state.maxSize),
    },
    doc: nextDoc,
    command,
  };
}

export function redoCommandInHistory(
  state: MapCommandHistoryState,
  doc: WorldAtlasDocument,
): { readonly state: MapCommandHistoryState; readonly doc: WorldAtlasDocument; readonly command?: MapCommand } {
  if (state.future.length === 0) return { state, doc };
  const command = state.future[0]!;
  const nextDoc = command.redo(doc);
  const nextPast = [...state.past, command];
  return {
    state: {
      ...state,
      past: nextPast.length > state.maxSize ? nextPast.slice(nextPast.length - state.maxSize) : nextPast,
      future: state.future.slice(1),
    },
    doc: nextDoc,
    command,
  };
}

let commandSeq = 1;
function nextCommandId(prefix: string): string {
  commandSeq += 1;
  return `cmd_${prefix}_${Date.now().toString(36)}_${commandSeq}`;
}

// ---------------------------------------------------------------------------
// 常用地图编辑命令构造器
// ---------------------------------------------------------------------------

export function createEarthYearCommand(previous?: number, next?: number): MapCommand {
  function apply(doc: WorldAtlasDocument, year?: number) {
    const updated = { ...doc };
    if (year == null) delete updated.futureEarthYear;
    else updated.futureEarthYear = year;
    return updated;
  }
  return {
    id: nextCommandId("earth-year"), label: "调整全书地球背景年份",
    redo: (doc) => apply(doc, next), undo: (doc) => apply(doc, previous),
  };
}

type RegisteredMap = WorldAtlasDocument["maps"][number];

/** 配准仅改变地理参照；撤销不还原其他地图字段，也不改写任何落点。 */
export function createGeoRegistrationCommand(
  { id, geoRegistration: previous }: RegisteredMap,
  registration: NonNullable<RegisteredMap["geoRegistration"]>,
): MapCommand {
  const apply = (doc: WorldAtlasDocument, value: RegisteredMap["geoRegistration"]): WorldAtlasDocument => ({
    ...doc,
    maps: doc.maps.map((node) => {
      if (node.id !== id) return node;
      const updated = { ...node };
      if (value) updated.geoRegistration = value;
      else delete updated.geoRegistration;
      return updated;
    }),
  });
  return {
    id: nextCommandId("register"), label: "调整地理配准",
    redo: (doc) => apply(doc, registration), undo: (doc) => apply(doc, previous),
  };
}
/** 落位 / 移动到指定地图坐标（同时维护 parentLocationId 与地图 representsLocationId 一致）。 */
export function createPlaceLocationCommand(params: {
  readonly locationId: string;
  readonly locationName: string;
  readonly prevPlacement: LocationPlacement | undefined;
  readonly prevParentLocationId: string | undefined;
  readonly nextPlacement: LocationPlacement | undefined;
  readonly nextParentLocationId: string | undefined;
  readonly label?: string;
}): MapCommand {
  const {
    locationId,
    locationName,
    prevPlacement,
    prevParentLocationId,
    nextPlacement,
    nextParentLocationId,
  } = params;
  const apply = (
    doc: WorldAtlasDocument,
    placement: LocationPlacement | undefined,
    parentLocationId: string | undefined,
  ): WorldAtlasDocument => ({
    ...doc,
    locations: doc.locations.map((loc) => {
      if (loc.id !== locationId) return loc;
      const updated: WorldLocationNode = { ...loc };
      if (placement) updated.placement = placement;
      else delete updated.placement;
      if (parentLocationId) updated.parentLocationId = parentLocationId;
      else delete updated.parentLocationId;
      return updated;
    }),
  });

  return {
    id: nextCommandId("place"),
    label: params.label ?? (nextPlacement ? `放置地点「${locationName}」` : `移回托盘「${locationName}」`),
    redo: (doc) => apply(doc, nextPlacement, nextParentLocationId),
    undo: (doc) => apply(doc, prevPlacement, prevParentLocationId),
  };
}

/** 同图拖拽移动地点坐标：作者亲手摆过的位置自动固定（pinned），AI 写入不再改它的坐标。 */
export function createMoveLocationCommand(params: {
  readonly locationId: string;
  readonly locationName: string;
  readonly fromPlacement: LocationPlacement;
  readonly toPos: Pos;
  /** 拖动前是否已固定（撤销时还原）。 */
  readonly fromPinned?: boolean;
}): MapCommand {
  const { locationId, locationName, fromPlacement, toPos, fromPinned } = params;
  const apply = (doc: WorldAtlasDocument, placement: LocationPlacement, pinned: boolean | undefined): WorldAtlasDocument => ({
    ...doc,
    locations: doc.locations.map((loc) => {
      if (loc.id !== locationId) return loc;
      const { pinned: _old, ...rest } = loc;
      return { ...rest, placement, ...(pinned ? { pinned: true } : {}) };
    }),
  });
  return {
    id: nextCommandId("move"),
    label: `移动地点「${locationName}」`,
    redo: (doc) => apply(doc, { mapId: fromPlacement.mapId, pos: toPos, source: "author" }, true),
    undo: (doc) => apply(doc, fromPlacement, fromPinned),
  };
}

/** 切换地点或路线的固定状态（固定后 AI 写入不改坐标/路线参数）。 */
export function createTogglePinnedCommand(params: {
  readonly target: "location" | "edge";
  readonly id: string;
  readonly name: string;
  readonly pinned: boolean;
}): MapCommand {
  const { target, id, name, pinned } = params;
  const setPinned = <T extends { readonly id: string; readonly pinned?: boolean }>(item: T, value: boolean): T => {
    if (item.id !== id) return item;
    const { pinned: _old, ...rest } = item;
    return (value ? { ...rest, pinned: true } : rest) as T;
  };
  const apply = (doc: WorldAtlasDocument, value: boolean): WorldAtlasDocument => (
    target === "location"
      ? { ...doc, locations: doc.locations.map((loc) => setPinned(loc, value)) }
      : { ...doc, edges: doc.edges.map((edge) => setPinned(edge, value)) }
  );
  return {
    id: nextCommandId("pin"),
    label: `${pinned ? "固定" : "解除固定"}${target === "location" ? "地点" : "路线"}「${name}」`,
    redo: (doc) => apply(doc, pinned),
    undo: (doc) => apply(doc, !pinned),
  };
}

/** 新增地点。 */
export function createAddLocationCommand(location: WorldLocationNode): MapCommand {
  return {
    id: nextCommandId("add_loc"),
    label: `新建地点「${location.name}」`,
    redo: (doc) => (
      doc.locations.some((item) => item.id === location.id)
        ? doc
        : { ...doc, locations: [...doc.locations, location] }
    ),
    undo: (doc) => ({
      ...doc,
      locations: doc.locations.filter((item) => item.id !== location.id),
      edges: doc.edges.filter((edge) => edge.fromLocationId !== location.id && edge.toLocationId !== location.id),
    }),
  };
}

/** 新增路线连线。 */
export function createAddEdgeCommand(edge: WorldRouteEdge): MapCommand {
  return {
    id: nextCommandId("add_edge"),
    label: `新增路线${edge.label ? `「${edge.label}」` : ""}`,
    redo: (doc) => (
      doc.edges.some((item) => item.id === edge.id)
        ? doc
        : { ...doc, edges: [...doc.edges, edge] }
    ),
    undo: (doc) => ({
      ...doc,
      edges: doc.edges.filter((item) => item.id !== edge.id),
    }),
  };
}

/** 删除路线连线。 */
export function createDeleteEdgeCommand(edge: WorldRouteEdge): MapCommand {
  return {
    id: nextCommandId("del_edge"),
    label: `删除路线${edge.label ? `「${edge.label}」` : ""}`,
    redo: (doc) => ({
      ...doc,
      edges: doc.edges.filter((item) => item.id !== edge.id),
    }),
    undo: (doc) => (
      doc.edges.some((item) => item.id === edge.id)
        ? doc
        : { ...doc, edges: [...doc.edges, edge] }
    ),
  };
}

/** 新增手绘标注（笔触/图形/图章/文字）。 */
export function createAddAnnotationCommand(mapId: string, annotation: WorldMapAnnotation, label?: string): MapCommand {
  return {
    id: nextCommandId("add_ann"),
    label: label ?? "添加手绘标注",
    redo: (doc) => {
      const list = doc.annotations[mapId] ?? [];
      if (list.some((item) => item.id === annotation.id)) return doc;
      return {
        ...doc,
        annotations: {
          ...doc.annotations,
          [mapId]: [...list, annotation],
        },
      };
    },
    undo: (doc) => {
      const list = doc.annotations[mapId] ?? [];
      return {
        ...doc,
        annotations: {
          ...doc.annotations,
          [mapId]: list.filter((item) => item.id !== annotation.id),
        },
      };
    },
  };
}

/** 删除单条手绘标注（橡皮擦）。 */
export function createRemoveAnnotationCommand(mapId: string, annotation: WorldMapAnnotation, index: number): MapCommand {
  return {
    id: nextCommandId("rm_ann"),
    label: "擦除标注",
    redo: (doc) => {
      const list = doc.annotations[mapId] ?? [];
      return {
        ...doc,
        annotations: {
          ...doc.annotations,
          [mapId]: list.filter((item) => item.id !== annotation.id),
        },
      };
    },
    undo: (doc) => {
      const list = [...(doc.annotations[mapId] ?? [])];
      if (list.some((item) => item.id === annotation.id)) return doc;
      const insertAt = Math.max(0, Math.min(index, list.length));
      list.splice(insertAt, 0, annotation);
      return {
        ...doc,
        annotations: {
          ...doc.annotations,
          [mapId]: list,
        },
      };
    },
  };
}

/** 清空当前地图全部手绘标注。 */
export function createClearAnnotationsCommand(mapId: string, prevAnnotations: readonly WorldMapAnnotation[]): MapCommand {
  return {
    id: nextCommandId("clear_ann"),
    label: `清空 ${prevAnnotations.length} 处手绘标注`,
    redo: (doc) => ({
      ...doc,
      annotations: {
        ...doc.annotations,
        [mapId]: [],
      },
    }),
    undo: (doc) => ({
      ...doc,
      annotations: {
        ...doc.annotations,
        [mapId]: [...prevAnnotations],
      },
    }),
  };
}

/** 新增势力范围多边形区域。 */
export function createAddZoneCommand(zone: FactionZone): MapCommand {
  return {
    id: nextCommandId("add_zone"),
    label: `绘制势力区域${zone.label ? `「${zone.label}」` : ""}`,
    redo: (doc) => (
      doc.zones.some((item) => item.id === zone.id)
        ? doc
        : { ...doc, zones: [...doc.zones, zone] }
    ),
    undo: (doc) => ({
      ...doc,
      zones: doc.zones.filter((item) => item.id !== zone.id),
    }),
  };
}

/** 删除势力范围多边形区域。 */
export function createDeleteZoneCommand(zone: FactionZone): MapCommand {
  return {
    id: nextCommandId("del_zone"),
    label: `删除势力区域${zone.label ? `「${zone.label}」` : ""}`,
    redo: (doc) => ({
      ...doc,
      zones: doc.zones.filter((item) => item.id !== zone.id),
    }),
    undo: (doc) => (
      doc.zones.some((item) => item.id === zone.id)
        ? doc
        : { ...doc, zones: [...doc.zones, zone] }
    ),
  };
}

/** 另存地形新版本（保留旧版本供随时切回，并可联动更新落海地点的等比放入坐标；支持 Ctrl+Z 一步撤销）。 */
export function createSaveTerrainVersionCommand(params: {
  readonly mapId: string;
  readonly prevActiveVersionId: string | undefined;
  readonly newVersion: MapVersion;
  readonly prevPositionsByLocationId?: Readonly<Record<string, Pos2D>>;
  readonly nextPositionsByLocationId?: Readonly<Record<string, Pos2D>>;
}): MapCommand {
  const {
    mapId,
    prevActiveVersionId,
    newVersion,
    prevPositionsByLocationId,
    nextPositionsByLocationId,
  } = params;
  return {
    id: nextCommandId("terrain_ver"),
    label: `新建地形版本「${newVersion.label}」`,
    redo: (doc) => ({
      ...doc,
      maps: doc.maps.map((m) =>
        m.id !== mapId
          ? m
          : {
              ...m,
              activeVersionId: newVersion.versionId,
              versions: [newVersion, ...m.versions.filter((v) => v.versionId !== newVersion.versionId)].slice(0, 60),
            }),
      locations: nextPositionsByLocationId && Object.keys(nextPositionsByLocationId).length > 0
        ? doc.locations.map((loc) => {
            const nextPos = nextPositionsByLocationId[loc.id];
            if (!nextPos || loc.placement?.mapId !== mapId) return loc;
            return { ...loc, placement: { mapId, pos: nextPos } };
          })
        : doc.locations,
    }),
    undo: (doc) => ({
      ...doc,
      maps: doc.maps.map((m) => {
        if (m.id !== mapId) return m;
        const remaining = m.versions.filter((v) => v.versionId !== newVersion.versionId);
        return {
          ...m,
          activeVersionId: prevActiveVersionId ?? remaining[0]?.versionId,
          versions: remaining,
        };
      }),
      locations: prevPositionsByLocationId && Object.keys(prevPositionsByLocationId).length > 0
        ? doc.locations.map((loc) => {
            const prevPos = prevPositionsByLocationId[loc.id];
            if (!prevPos || loc.placement?.mapId !== mapId) return loc;
            return { ...loc, placement: { mapId, pos: prevPos } };
          })
        : doc.locations,
    }),
  };
}

// ---------------------------------------------------------------------------
// React Hook
// ---------------------------------------------------------------------------

export interface UseMapCommandHistoryOptions {
  readonly maxSize?: number;
  readonly onApplyDocument: (updater: (prev: WorldAtlasDocument) => WorldAtlasDocument) => void;
}

export interface UseMapCommandHistoryReturn {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoLabel?: string;
  readonly redoLabel?: string;
  readonly pastCount: number;
  readonly futureCount: number;
  readonly execute: (command: MapCommand) => void;
  readonly undo: () => MapCommand | undefined;
  readonly redo: () => MapCommand | undefined;
  readonly clear: () => void;
}

export function useMapCommandHistory({
  maxSize = MAX_MAP_COMMAND_HISTORY,
  onApplyDocument,
}: UseMapCommandHistoryOptions): UseMapCommandHistoryReturn {
  const [history, setHistory] = useState<MapCommandHistoryState>(() => createCommandHistoryState(maxSize));
  const historyRef = useRef(history);
  historyRef.current = history;

  const execute = useCallback((command: MapCommand) => {
    onApplyDocument((prev) => command.redo(prev));
    const next = pushCommandToHistory(historyRef.current, command);
    historyRef.current = next;
    setHistory(next);
  }, [onApplyDocument]);

  const undo = useCallback((): MapCommand | undefined => {
    const current = historyRef.current;
    if (current.past.length === 0) return undefined;
    const command = current.past[current.past.length - 1]!;
    onApplyDocument((prev) => command.undo(prev));
    const next: MapCommandHistoryState = {
      ...current,
      past: current.past.slice(0, -1),
      future: [command, ...current.future].slice(0, current.maxSize),
    };
    historyRef.current = next;
    setHistory(next);
    return command;
  }, [onApplyDocument]);

  const redo = useCallback((): MapCommand | undefined => {
    const current = historyRef.current;
    if (current.future.length === 0) return undefined;
    const command = current.future[0]!;
    onApplyDocument((prev) => command.redo(prev));
    const nextPast = [...current.past, command];
    const next: MapCommandHistoryState = {
      ...current,
      past: nextPast.length > current.maxSize ? nextPast.slice(nextPast.length - current.maxSize) : nextPast,
      future: current.future.slice(1),
    };
    historyRef.current = next;
    setHistory(next);
    return command;
  }, [onApplyDocument]);

  const clear = useCallback(() => {
    const next = createCommandHistoryState(maxSize);
    historyRef.current = next;
    setHistory(next);
  }, [maxSize]);

  return {
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    undoLabel: history.past[history.past.length - 1]?.label,
    redoLabel: history.future[0]?.label,
    pastCount: history.past.length,
    futureCount: history.future.length,
    execute,
    undo,
    redo,
    clear,
  };
}
