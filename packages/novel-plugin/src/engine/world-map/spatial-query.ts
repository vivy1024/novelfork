/**
 * 确定性空间查询引擎（阶段 3A）。
 *
 * 全部函数都是纯确定性计算：同一输入同一输出，不依赖 LLM、不依赖时间、不依赖随机数，
 * 供写前校验、长篇记忆自愈与写作注入直接复现复测。
 */

import {
  FACTION_STANCE_LABELS,
  TERRAIN_LABELS,
  TRAVEL_MODE_LABELS,
  type TravelMode,
  type WorldLocationNode,
  type WorldMapDocument,
  type WorldRouteEdge,
} from "./types.js";

// ---------------------------------------------------------------------------
// 地点包含树（parentLocationId）
// ---------------------------------------------------------------------------

/** 从直接父节点向上到根节点的祖先链（不含自身）；防环，任何环节点只出现一次。 */
export function getLocationAncestors(map: WorldMapDocument, locationId: string): WorldLocationNode[] {
  const byId = new Map(map.locations.map((loc) => [loc.id, loc]));
  const ancestors: WorldLocationNode[] = [];
  const seen = new Set<string>([locationId]);
  let cursor = byId.get(locationId)?.parentLocationId;
  while (cursor !== undefined) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    ancestors.push(node);
    cursor = node.parentLocationId;
  }
  return ancestors;
}

/** 所有后代节点（子/孙/……），按文档顺序输出；防环。 */
export function getLocationDescendants(map: WorldMapDocument, locationId: string): WorldLocationNode[] {
  const childrenByParent = new Map<string, WorldLocationNode[]>();
  for (const loc of map.locations) {
    if (!loc.parentLocationId) continue;
    const list = childrenByParent.get(loc.parentLocationId) ?? [];
    list.push(loc);
    childrenByParent.set(loc.parentLocationId, list);
  }
  const descendants: WorldLocationNode[] = [];
  const seen = new Set<string>([locationId]);
  const queue = [...(childrenByParent.get(locationId) ?? [])];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    descendants.push(node);
    queue.push(...(childrenByParent.get(node.id) ?? []));
  }
  return descendants;
}

/** childId 是否位于 ancestorId 之内（含二者相同）；沿包含树向上查找。 */
export function isLocationInside(map: WorldMapDocument, childId: string, ancestorId: string): boolean {
  if (childId === ancestorId) return true;
  return getLocationAncestors(map, childId).some((node) => node.id === ancestorId);
}

// ---------------------------------------------------------------------------
// 地球模式 Haversine 球面大圆测距
// ---------------------------------------------------------------------------

/** Haversine 球面大圆距离（km，R=6371，保留 1 位小数）。 */
export function haversineDistanceKm(
  a: { readonly lat: number; readonly lng: number },
  b: { readonly lat: number; readonly lng: number },
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.round(km * 10) / 10;
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

/**
 * 把任意路段距离统一换算成 scale.unit 单位，量纲规则：
 * - unit 省略或与 scale.unit 相同 → 原生单位直通，不做任何换算；
 * - km ↔ li 按 1 km = 2 li 互转；
 * - day_walk 定义为标准步行 8 小时：当 scale.unit 为 km/li 时按 scale.travelSpeeds.walk × 8 折算
 *   （例如 walk=5km/h 时 1 day_walk = 40km = 80li）；
 * - scale.unit 为 day_walk 时，速度表单位是「day_walk/小时」，km/li 距离先按标准步行
 *   5 km/h × 8h = 40 km = 80 li = 1 day_walk 折算，保证任何单位组合下量纲自洽。
 */
const STANDARD_WALK_KMH = 5;
const LI_PER_KM = 2;

function normalizeDistance(distance: number, unit: string | undefined, scale: WorldMapDocument["scale"]): number {
  if (unit === undefined || unit === scale.unit) return distance;
  if (scale.unit === "km") {
    if (unit === "li") return distance / LI_PER_KM;
    // day_walk → km：按本书步行速度折算一日行程
    return distance * scale.travelSpeeds.walk * 8;
  }
  if (scale.unit === "li") {
    if (unit === "km") return distance * LI_PER_KM;
    // day_walk → li：先按本书步行速度折算公里数再转里
    return distance * scale.travelSpeeds.walk * 8 * LI_PER_KM;
  }
  // scale.unit === "day_walk"：km/li 按标准步行基准折算一日行程
  const dayWalkKm = STANDARD_WALK_KMH * 8;
  if (unit === "li") return (distance / LI_PER_KM) / dayWalkKm;
  return distance / dayWalkKm;
}

/**
 * 地形对基础速度的系数：官道最快、山路与水路自然减速、空路接近直线。
 * portal 不走这套折算（由 PORTAL_HOURS 直接给定）。
 * blocked 系数为 0：封锁路线默认不可通行；只有显式 allowBlocked 时才按
 * BLOCKED_OVERRIDE_SPEED_FACTOR 的惩罚速度参与寻路。
 */
const TERRAIN_SPEED_FACTORS: Readonly<Record<string, number>> = {
  road: 1.0,
  mountain: 0.55,
  sea: 0.8,
  air: 1.0,
  secret: 0.7,
  blocked: 0,
};

/** 传送阵的固定耗时（小时）：瞬移代价。显式 travelHoursByMode 可覆盖。 */
export const PORTAL_TRAVEL_HOURS = 0.1;

/**
 * allowBlocked=true 时封锁边的惩罚速度系数（相对基础出行速度）：
 * 25% 即「硬闯封锁」比正常慢 4 倍，既能真正寻出路径，又显著差于开放路线。
 * 显式 travelHoursByMode[mode] 始终优先于该系数。
 */
export const BLOCKED_OVERRIDE_SPEED_FACTOR = 0.25;

function edgeVisibleAt(edge: WorldRouteEdge, asOfChapter: number | undefined): boolean {
  if (asOfChapter === undefined) return true;
  if (edge.validFromChapter !== undefined && asOfChapter < edge.validFromChapter) return false;
  if (edge.validUntilChapter !== undefined && asOfChapter > edge.validUntilChapter) return false;
  return true;
}

function edgeBlocked(edge: WorldRouteEdge): boolean {
  return edge.terrain === "blocked";
}

/**
 * 包含树的隐式「层级进出」虚拟边：距离极短、任何出行方式耗时 0.05 小时。
 * 角色在「青云宗 › 炼丹房」要去「黑风城」时，即使炼丹房没有显式路线，
 * 也能沿「炼丹房 → 青云宗 → 黑风城」自动寻路。
 */
const HIERARCHY_EDGE_DISTANCE = 0.01;
const HIERARCHY_EDGE_HOURS = 0.05;

/**
 * 收集地图上全部（父 ↔ 子）层级虚拟边，双向。
 * 只在父子两端都存在时生成；显式边已直连的同端点对照样保留虚拟边——
 * 虚拟边耗时极短，Dijkstra 择优时不会扭曲真实路线的权重语义以外的行为，
 * 且层级出入本就几乎零成本。
 */
export function collectHierarchyEdges(map: WorldMapDocument): WorldRouteEdge[] {
  const locationIds = new Set(map.locations.map((loc) => loc.id));
  const edges: WorldRouteEdge[] = [];
  for (const loc of map.locations) {
    const parentId = loc.parentLocationId;
    if (!parentId || parentId === loc.id || !locationIds.has(parentId)) continue;
    edges.push({
      id: `__hierarchy__:${parentId}:${loc.id}`,
      fromLocationId: parentId,
      toLocationId: loc.id,
      bidirectional: true,
      distance: HIERARCHY_EDGE_DISTANCE,
      travelHoursByMode: { walk: HIERARCHY_EDGE_HOURS, ride: HIERARCHY_EDGE_HOURS, flight: HIERARCHY_EDGE_HOURS, boat: HIERARCHY_EDGE_HOURS },
      terrain: "road",
    });
  }
  return edges;
}

/**
 * 某出行方式走某条边的耗时（小时）。
 * 优先级：显式 travelHoursByMode[mode] > portal 固定耗时 > distance/scale.travelSpeeds[mode] × 地形系数。
 * scale.unit 为 day_walk 时速度表单位是「day_walk/小时」，同样适用本折算。
 * allowBlocked=true 时封锁边按 BLOCKED_OVERRIDE_SPEED_FACTOR 惩罚速度折算有限耗时
 * （显式耗时仍优先）；默认 false 时封锁边不可通行，返回 +Infinity（仅引擎内部使用，绝不进入 JSON 输出）。
 */
export function travelHoursForEdge(
  map: WorldMapDocument,
  edge: WorldRouteEdge,
  mode: TravelMode,
  options: { readonly allowBlocked?: boolean } = {},
): number {
  const explicit = edge.travelHoursByMode?.[mode];
  if (typeof explicit === "number" && explicit > 0) return explicit;
  if (edge.terrain === "portal") return PORTAL_TRAVEL_HOURS;
  const blocked = edgeBlocked(edge);
  if (blocked && !options.allowBlocked) return Number.POSITIVE_INFINITY;
  const distance = normalizeDistance(edge.distance, edge.distanceUnit, map.scale);
  const terrainFactor = blocked
    ? BLOCKED_OVERRIDE_SPEED_FACTOR
    : TERRAIN_SPEED_FACTORS[edge.terrain] ?? 1;
  const speed = map.scale.travelSpeeds[mode] * terrainFactor;
  if (speed <= 0) return Number.POSITIVE_INFINITY;
  return distance / speed;
}

function formatDuration(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "无法通行";
  if (hours < 1 / 60) return "顷刻";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
  if (hours < 24) {
    const whole = Math.floor(hours);
    const rest = Math.round((hours - whole) * 60);
    return rest > 0 ? `${whole} 小时 ${rest} 分钟` : `${whole} 小时`;
  }
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours - days * 24);
  return rest > 0 ? `${days} 天 ${rest} 小时` : `${days} 天`;
}

export interface ShortestPathLeg {
  readonly edgeId: string;
  readonly from: string;
  readonly to: string;
  readonly terrain: string;
  readonly distance: number;
  readonly hours: number;
  readonly hazardLevel?: number;
}

export interface ShortestPathResult {
  readonly reachable: boolean;
  readonly totalDistance: number;
  /** 可达时为总耗时（小时）；不可达时为 null（绝不输出 Infinity，保证 JSON 可序列化）。 */
  readonly totalHours: number | null;
  readonly formattedDuration: string;
  readonly path: ReadonlyArray<{ readonly locationId: string; readonly name: string }>;
  readonly legs: readonly ShortestPathLeg[];
  /** 途经的封锁/危险备注（不可达时说明原因）。 */
  readonly blockedNotes: readonly string[];
}

export interface FindShortestPathInput {
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly mode?: TravelMode;
  readonly asOfChapter?: number;
  /** 显式允许走封锁路线（默认 false）。 */
  readonly allowBlocked?: boolean;
}

/**
 * Dijkstra 最短路径。确定性细节：
 * - 邻接表按 edge.id 排序展开，距离相同按节点 id 字典序打破平局，保证结果稳定可复现；
 * - blocked 路线默认不可通行；allowBlocked=true 时按惩罚速度参与寻路，途经的封锁边记入 blockedNotes；
 * - 默认模式下不可达时，内部试跑 allowBlocked 寻路：仅当放行后可达，才把该路径实际途经的
 *   封锁边列为原因——绝不罗列全图无关封锁边；
 * - asOfChapter 之外的边不存在；不可达时 totalHours 为 null（不输出 Infinity）。
 */
export function findShortestPath(
  map: WorldMapDocument,
  input: FindShortestPathInput,
): ShortestPathResult {
  const mode: TravelMode = input.mode ?? "walk";
  const locationById = new Map(map.locations.map((loc) => [loc.id, loc]));
  const fromName = locationById.get(input.fromLocationId)?.name ?? input.fromLocationId;
  const toName = locationById.get(input.toLocationId)?.name ?? input.toLocationId;

  const fail = (notes: readonly string[]): ShortestPathResult => ({
    reachable: false,
    totalDistance: 0,
    totalHours: null,
    formattedDuration: "无法通行",
    path: [],
    legs: [],
    blockedNotes: notes,
  });

  if (!locationById.has(input.fromLocationId)) {
    return fail([`起点地点「${fromName}」不在世界地图上。`]);
  }
  if (!locationById.has(input.toLocationId)) {
    return fail([`终点地点「${toName}」不在世界地图上。`]);
  }
  if (input.fromLocationId === input.toLocationId) {
    return {
      reachable: true,
      totalDistance: 0,
      totalHours: 0,
      formattedDuration: "0 小时",
      path: [{ locationId: input.fromLocationId, name: fromName }],
      legs: [],
      blockedNotes: [],
    };
  }

  interface AdjacentArc {
    readonly edge: WorldRouteEdge;
    readonly neighborId: string;
    readonly hours: number;
  }

  const adjacency = new Map<string, AdjacentArc[]>();
  // 显式路线 + 包含树层级虚拟边：没有 parentLocationId 的旧地图 collectHierarchyEdges 返回空，行为零变化。
  for (const edge of [...map.edges, ...collectHierarchyEdges(map)]) {
    if (!edgeVisibleAt(edge, input.asOfChapter)) continue;
    if (edgeBlocked(edge) && !input.allowBlocked) {
      // 封锁边默认不参与寻路；是否真的阻断通路要等 Dijkstra 结论后用放行重跑判定，这里不提前下结论。
      continue;
    }
    const hours = travelHoursForEdge(map, edge, mode, { allowBlocked: input.allowBlocked === true });
    const arcs: Array<[string, string]> = [[edge.fromLocationId, edge.toLocationId]];
    if (edge.bidirectional) arcs.push([edge.toLocationId, edge.fromLocationId]);
    for (const [from, to] of arcs) {
      const list = adjacency.get(from) ?? [];
      list.push({ edge, neighborId: to, hours });
      adjacency.set(from, list);
    }
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => a.edge.id.localeCompare(b.edge.id) || a.neighborId.localeCompare(b.neighborId));
  }

  const dist = new Map<string, number>([[input.fromLocationId, 0]]);
  const prev = new Map<string, { nodeId: string; edge: WorldRouteEdge; hours: number }>();
  // 简易二叉堆替代：(节点, 距离) 按距离排序的小顶数组，规模 2000 节点内足够且完全确定。
  const queue: Array<{ nodeId: string; cost: number }> = [{ nodeId: input.fromLocationId, cost: 0 }];
  const settled = new Set<string>();

  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost || a.nodeId.localeCompare(b.nodeId));
    const current = queue.shift()!;
    if (settled.has(current.nodeId)) continue;
    settled.add(current.nodeId);
    if (current.nodeId === input.toLocationId) break;
    for (const arc of adjacency.get(current.nodeId) ?? []) {
      if (settled.has(arc.neighborId)) continue;
      const nextCost = current.cost + arc.hours;
      const known = dist.get(arc.neighborId);
      if (known === undefined || nextCost < known - 1e-12) {
        dist.set(arc.neighborId, nextCost);
        prev.set(arc.neighborId, { nodeId: current.nodeId, edge: arc.edge, hours: arc.hours });
        queue.push({ nodeId: arc.neighborId, cost: nextCost });
      }
    }
  }

  const totalHours = dist.get(input.toLocationId);
  if (totalHours === undefined) {
    // 不可达归因：默认模式下试跑一次放行封锁的寻路——只有放行后可达，
    // 才把该路径上实际途经的封锁边列为原因；与全图无关的封锁边绝不罗列。
    const notes: string[] = [];
    if (!input.allowBlocked) {
      const forced = findShortestPath(map, { ...input, allowBlocked: true });
      if (forced.reachable) {
        notes.push(`「${fromName}」与「${toName}」之间在当前地图上无可通行路线（可通行方向均被封锁）。`);
        notes.push(...forced.blockedNotes);
      }
    }
    if (notes.length === 0) {
      notes.push(`「${fromName}」与「${toName}」之间在当前地图上没有通路。`);
    }
    return fail(notes);
  }

  // 回溯
  const legList: ShortestPathLeg[] = [];
  const nodePath: string[] = [];
  let cursor = input.toLocationId;
  const traversedBlocked: string[] = [];
  while (cursor !== input.fromLocationId) {
    const step = prev.get(cursor);
    if (!step) break;
    nodePath.unshift(cursor);
    const edge = step.edge;
    const distance = normalizeDistance(edge.distance, edge.distanceUnit, map.scale);
    legList.unshift({
      edgeId: edge.id,
      from: step.nodeId,
      to: cursor,
      terrain: edge.terrain,
      distance,
      hours: step.hours,
      ...(edge.hazardLevel !== undefined ? { hazardLevel: edge.hazardLevel } : {}),
    });
    if (edgeBlocked(edge)) {
      traversedBlocked.unshift(
        `途经封锁路线「${edge.label ?? edge.id}」${edge.blockedReason ? `（${edge.blockedReason}）` : ""}。`,
      );
    }
    cursor = step.nodeId;
  }
  nodePath.unshift(input.fromLocationId);

  const totalDistance = legList.reduce((sum, leg) => sum + leg.distance, 0);
  return {
    reachable: true,
    totalDistance,
    totalHours,
    formattedDuration: formatDuration(totalHours),
    path: nodePath.map((id) => ({ locationId: id, name: locationById.get(id)?.name ?? id })),
    legs: legList,
    blockedNotes: traversedBlocked,
  };
}

// ---------------------------------------------------------------------------
// 区域与势力上下文
// ---------------------------------------------------------------------------

export interface ReachableRingEntry {
  readonly locationId: string;
  readonly name: string;
  readonly hours: number;
  readonly hops: number;
}

export interface LocationContextResult {
  readonly location: {
    readonly id: string;
    readonly name: string;
    readonly kind: string;
    readonly summary?: string;
  };
  readonly region: { readonly id: string; readonly name: string } | null;
  readonly parentRegion: { readonly id: string; readonly name: string } | null;
  readonly controllingFaction: {
    readonly id: string;
    readonly name: string;
    readonly color: string;
    readonly isCapital: boolean;
  } | null;
  readonly adjacentLocations: ReadonlyArray<{
    readonly locationId: string;
    readonly name: string;
    readonly terrain: string;
    /** 步行耗时（小时）；封锁路线为 null（不输出 Infinity，保证 JSON 可序列化）。 */
    readonly hours: number | null;
    readonly blocked: boolean;
  }>;
  /** 本地点势力的外交态势（敌对/同盟/交战等）。 */
  readonly factionRelations: ReadonlyArray<{
    readonly targetFactionId: string;
    readonly targetFactionName: string;
    readonly stance: string;
    readonly stanceLabel: string;
  }>;
  /** 1 跳/2 跳可达圈（按耗时排序）。 */
  readonly reachability: {
    readonly oneHop: readonly ReachableRingEntry[];
    readonly twoHop: readonly ReachableRingEntry[];
  };
}

/**
 * 某地点的区域/势力/邻接全景。邻接与可达圈按步行（walk）基准、无视封锁（只标注），
 * 因为这里回答的是「地图结构上的邻居是谁」，不是「现在走不走得通」。
 */
export function queryRegionAndFactionContext(
  map: WorldMapDocument,
  locationId: string,
): LocationContextResult | null {
  const location = map.locations.find((loc) => loc.id === locationId);
  if (!location) return null;

  const region = location.regionId ? map.regions.find((r) => r.id === location.regionId) ?? null : null;
  const parentRegion = region?.parentRegionId
    ? map.regions.find((r) => r.id === region.parentRegionId) ?? null
    : null;

  // 控制势力：优先地点显式 factionId，其次势力 controlledLocationIds 收录
  const factionById = new Map(map.factions.map((f) => [f.id, f]));
  let controlling = location.factionId ? factionById.get(location.factionId) ?? null : null;
  if (!controlling) {
    controlling = map.factions.find((f) => f.controlledLocationIds.includes(locationId)) ?? null;
  }

  const adjacency = new Map<string, Array<{ edge: WorldRouteEdge; neighborId: string }>>();
  for (const edge of map.edges) {
    const pairs: Array<[string, string]> = [[edge.fromLocationId, edge.toLocationId]];
    if (edge.bidirectional) pairs.push([edge.toLocationId, edge.fromLocationId]);
    for (const [from, to] of pairs) {
      const list = adjacency.get(from) ?? [];
      list.push({ edge, neighborId: to });
      adjacency.set(from, list);
    }
  }

  const locationName = (id: string) => map.locations.find((loc) => loc.id === id)?.name ?? id;

  const adjacentLocations = (adjacency.get(locationId) ?? []).map(({ edge, neighborId }) => ({
    locationId: neighborId,
    name: locationName(neighborId),
    terrain: edge.terrain,
    hours: edgeBlocked(edge) ? null : travelHoursForEdge(map, edge, "walk"),
    blocked: edgeBlocked(edge),
  }));

  // 1 跳/2 跳可达圈（忽略封锁边）
  const oneHopMap = new Map<string, ReachableRingEntry>();
  for (const adj of adjacentLocations) {
    if (adj.blocked || adj.hours === null || !Number.isFinite(adj.hours)) continue;
    const existing = oneHopMap.get(adj.locationId);
    if (!existing || adj.hours < existing.hours) {
      oneHopMap.set(adj.locationId, { locationId: adj.locationId, name: adj.name, hours: adj.hours, hops: 1 });
    }
  }
  const twoHopMap = new Map<string, ReachableRingEntry>();
  for (const first of oneHopMap.values()) {
    for (const secondAdj of adjacency.get(first.locationId) ?? []) {
      if (secondAdj.neighborId === locationId || oneHopMap.has(secondAdj.neighborId)) continue;
      if (edgeBlocked(secondAdj.edge)) continue;
      const hours = travelHoursForEdge(map, secondAdj.edge, "walk");
      if (!Number.isFinite(hours)) continue;
      const total = first.hours + hours;
      const existing = twoHopMap.get(secondAdj.neighborId);
      if (!existing || total < existing.hours) {
        twoHopMap.set(secondAdj.neighborId, {
          locationId: secondAdj.neighborId,
          name: locationName(secondAdj.neighborId),
          hours: total,
          hops: 2,
        });
      }
    }
  }
  const byHours = (a: ReachableRingEntry, b: ReachableRingEntry) => a.hours - b.hours || a.locationId.localeCompare(b.locationId);

  const factionRelations = (controlling?.relations ?? []).map((relation) => {
    const target = factionById.get(relation.targetFactionId);
    return {
      targetFactionId: relation.targetFactionId,
      targetFactionName: target?.name ?? relation.targetFactionId,
      stance: relation.stance,
      stanceLabel: FACTION_STANCE_LABELS[relation.stance],
    };
  });

  return {
    location: {
      id: location.id,
      name: location.name,
      kind: location.kind,
      ...(location.summary ? { summary: location.summary } : {}),
    },
    region: region ? { id: region.id, name: region.name } : null,
    parentRegion: parentRegion ? { id: parentRegion.id, name: parentRegion.name } : null,
    controllingFaction: controlling
      ? {
        id: controlling.id,
        name: controlling.name,
        color: controlling.color,
        isCapital: controlling.capitalLocationId === locationId,
      }
      : null,
    adjacentLocations,
    factionRelations,
    reachability: {
      oneHop: [...oneHopMap.values()].sort(byHours),
      twoHop: [...twoHopMap.values()].sort(byHours),
    },
  };
}

// ---------------------------------------------------------------------------
// 空间连续性检测
// ---------------------------------------------------------------------------

export type SpatialIssueKind =
  | "unreachable-travel"
  | "impossible-travel-speed"
  | "hostile-territory-entry";

export interface SpatialContinuityIssue {
  readonly kind: SpatialIssueKind;
  readonly characterName: string;
  readonly fromChapter: number;
  readonly toChapter: number;
  readonly fromLocationId: string;
  readonly fromLocationName: string;
  readonly toLocationId: string;
  readonly toLocationName: string;
  /** 发生了什么的紧凑描述（三段式解释由上层组装）。 */
  readonly detail: string;
  readonly shortestPathHours?: number;
  readonly storyDeltaHours?: number;
  readonly suggestedMinHours?: number;
}

export interface SpatialContinuityReport {
  readonly issues: readonly SpatialContinuityIssue[];
  readonly checkedCharacters: readonly string[];
  readonly checkedPairs: number;
}

/** 敌对硬关系：进入 war / rival 势力控制区需要提醒。 */
const HOSTILE_STANCES: ReadonlySet<string> = new Set(["war", "rival"]);

/**
 * 按章号排序检查角色相邻锚点：
 * - 不可达 → unreachable-travel（硬矛盾）
 * - 提供 storyTimeHours 时：最短耗时 > 剧情时间差 × multiplier → impossible-travel-speed（瞬移矛盾）
 * - 进入敌对交战势力控制区 → hostile-territory-entry（软提醒）
 *
 * 可选增强输入（均缺省时行为与旧版完全一致）：
 * - chapterStoryDays：章号 → 故事日（来自 story-time.ts）。锚点未手填 storyTimeHours 而
 *   两章都有故事日时，按 (toDay - fromDay) × 24 折算剧情时间差；同章或同日给 12 小时宽松窗口。
 * - simultaneousChapters：形如 "min:max" 的章对集合，表示两章「与此同时」，时间差为 0 小时
 *   （同刻分身必报瞬移）。
 * - characterFactions：角色名 → 所属势力 factionId。判定敌对领地进入时优先用角色本人归属
 *   与目标地势力比较（角色回家绝不误报），缺省回退出发地势力逻辑。
 */
export function detectSpatialContinuityIssues(
  map: WorldMapDocument,
  input: {
    readonly characterName?: string;
    /** 合理速度放大系数：剧情时间 × 该系数 < 最短耗时即判瞬移。默认 1.5。 */
    readonly maxReasonableSpeedMultiplier?: number;
    /** 每个角色最多检查的锚点对数（防爆）。 */
    readonly maxPairsPerCharacter?: number;
    /** 判定时使用的出行方式（默认 walk，因这是最保守的最短耗时上界以外的基础档）。 */
    readonly mode?: TravelMode;
    /** 章号 → 故事日（story-time 推算结果）。 */
    readonly chapterStoryDays?: ReadonlyMap<number, number>;
    /** 「与此同时」章对集合（"min:max" 形式）。 */
    readonly simultaneousChapters?: ReadonlySet<string>;
    /** 角色名 → 所属势力 factionId（来自 narrative_relation 隶属类关系）。 */
    readonly characterFactions?: ReadonlyMap<string, string>;
  } = {},
): SpatialContinuityReport {
  const multiplier = input.maxReasonableSpeedMultiplier ?? 1.5;
  const maxPairs = input.maxPairsPerCharacter ?? 200;
  const mode: TravelMode = input.mode ?? "flight"; // 默认按最快出行方式给最短耗时：连飞都赶不及才是真的瞬移

  const locationById = new Map(map.locations.map((loc) => [loc.id, loc]));
  const controlFactionOf = (locationId: string) => {
    const loc = locationById.get(locationId);
    if (!loc) return null;
    if (loc.factionId) return map.factions.find((f) => f.id === loc.factionId) ?? null;
    return map.factions.find((f) => f.controlledLocationIds.includes(locationId)) ?? null;
  };

  const pinsByCharacter = new Map<string, typeof map.characterPins>();
  for (const pin of map.characterPins) {
    if (input.characterName && pin.characterName !== input.characterName) continue;
    const list = pinsByCharacter.get(pin.characterName) ?? [];
    list.push(pin);
    pinsByCharacter.set(pin.characterName, list);
  }

  const issues: SpatialContinuityIssue[] = [];
  let checkedPairs = 0;

  for (const [characterName, pins] of pinsByCharacter) {
    const sorted = [...pins].sort((a, b) => a.chapterNumber - b.chapterNumber || a.id.localeCompare(b.id));
    for (let i = 1; i < sorted.length && checkedPairs < maxPairs; i += 1) {
      const prev = sorted[i - 1]!;
      const next = sorted[i]!;
      if (prev.locationId === next.locationId) continue;
      checkedPairs += 1;

      const fromName = locationById.get(prev.locationId)?.name ?? prev.locationId;
      const toName = locationById.get(next.locationId)?.name ?? next.locationId;

      const path = findShortestPath(map, {
        fromLocationId: prev.locationId,
        toLocationId: next.locationId,
        mode,
        asOfChapter: next.chapterNumber,
      });

      const hasBothTimes = typeof prev.storyTimeHours === "number" && typeof next.storyTimeHours === "number";
      let deltaHours = hasBothTimes ? next.storyTimeHours! - prev.storyTimeHours! : undefined;

      // 故事日时间轴推导：锚点未手填 storyTimeHours 时按 story-time 推算的章故事日折算。
      // 「与此同时」章对时间差为 0（同刻分身必报）；同章/同日给 12 小时宽松窗口。
      if (deltaHours === undefined) {
        const lo = Math.min(prev.chapterNumber, next.chapterNumber);
        const hi = Math.max(prev.chapterNumber, next.chapterNumber);
        if (input.simultaneousChapters?.has(`${lo}:${hi}`)) {
          deltaHours = 0;
        } else {
          const fromDay = input.chapterStoryDays?.get(prev.chapterNumber);
          const toDay = input.chapterStoryDays?.get(next.chapterNumber);
          if (typeof fromDay === "number" && typeof toDay === "number") {
            deltaHours = (toDay - fromDay) * 24;
            if (deltaHours <= 0) deltaHours = 12;
          }
        }
      }

      if (!path.reachable) {
        // 再试一次允许封锁：能通则降级为「唯一通路被封锁」说明，仍判不可达但备注更准
        issues.push({
          kind: "unreachable-travel",
          characterName,
          fromChapter: prev.chapterNumber,
          toChapter: next.chapterNumber,
          fromLocationId: prev.locationId,
          fromLocationName: fromName,
          toLocationId: next.locationId,
          toLocationName: toName,
          detail: `第 ${prev.chapterNumber} 章在「${fromName}」，第 ${next.chapterNumber} 章却在「${toName}」，两地之间没有可通行路线。${path.blockedNotes.join(" ")}`,
        });
      } else if (deltaHours !== undefined && deltaHours >= 0 && path.totalHours !== null) {
        const limit = deltaHours * multiplier;
        if (path.totalHours > limit) {
          issues.push({
            kind: "impossible-travel-speed",
            characterName,
            fromChapter: prev.chapterNumber,
            toChapter: next.chapterNumber,
            fromLocationId: prev.locationId,
            fromLocationName: fromName,
            toLocationId: next.locationId,
            toLocationName: toName,
            detail: `「${characterName}」第 ${prev.chapterNumber} 章在「${fromName}」，第 ${next.chapterNumber} 章出现在「${toName}」；剧情时间只过了约 ${formatDuration(Math.max(deltaHours, 0))}，但按最快出行方式（${TRAVEL_MODE_LABELS[mode]}）最短也要 ${formatDuration(path.totalHours)}。`,
            shortestPathHours: path.totalHours,
            storyDeltaHours: deltaHours,
            suggestedMinHours: path.totalHours,
          });
        }
      }

      // 敌对控制区进入（仅目标地点；起点敌对不算新问题）。
      // 角色势力归属已知时优先按角色本人归属判定：回家/同盟/中立进入绝不误报；
      // 归属未知时回退出发地势力逻辑。注意：出发地势力只是角色上一章所在地点的统治者，
      // 并不等于角色本人的势力归属；缺乏角色显式势力归属时，不能断言「角色所属势力与对方交战」——
      // 只能就双边明确的交战事实给出措辞准确的软提醒，且起点无势力归属（荒野/中立地）时不再制造误报噪声。
      {
        const toFaction = controlFactionOf(next.locationId);
        if (toFaction) {
          const characterFactionId = input.characterFactions?.get(characterName);
          if (characterFactionId !== undefined && characterFactionId !== toFaction.id) {
            // 角色有明确势力归属且与目标地不同：按双边外交关系判定，只有确实交战/敌对才提醒。
            const characterFaction = map.factions.find((faction) => faction.id === characterFactionId);
            if (characterFaction) {
              const hostile = (toFaction.relations ?? []).find((r) => r.targetFactionId === characterFaction.id && HOSTILE_STANCES.has(r.stance))
                ?? (characterFaction.relations ?? []).find((r) => r.targetFactionId === toFaction.id && HOSTILE_STANCES.has(r.stance));
              if (hostile) {
                issues.push({
                  kind: "hostile-territory-entry",
                  characterName,
                  fromChapter: prev.chapterNumber,
                  toChapter: next.chapterNumber,
                  fromLocationId: prev.locationId,
                  fromLocationName: fromName,
                  toLocationId: next.locationId,
                  toLocationName: toName,
                  detail: `「${characterName}」（属「${characterFaction.name}」）第 ${next.chapterNumber} 章进入「${toName}」——该地由「${toFaction.name}」控制，与「${characterFaction.name}」处于「${FACTION_STANCE_LABELS[hostile.stance]}」状态${hostile.note ? `（${hostile.note}）` : ""}；若剧情未交代（潜入/俘虏/谈判），读者会困惑。`,
                });
              }
            }
          } else if (characterFactionId === undefined) {
            const fromFaction = controlFactionOf(prev.locationId);
            const hostileRelation = fromFaction && fromFaction.id !== toFaction.id
              ? (toFaction.relations ?? []).find((r) => r.targetFactionId === fromFaction.id && HOSTILE_STANCES.has(r.stance))
                ?? (fromFaction.relations ?? []).find((r) => r.targetFactionId === toFaction.id && HOSTILE_STANCES.has(r.stance))
              : undefined;
            if (hostileRelation && fromFaction) {
              issues.push({
                kind: "hostile-territory-entry",
                characterName,
                fromChapter: prev.chapterNumber,
                toChapter: next.chapterNumber,
                fromLocationId: prev.locationId,
                fromLocationName: fromName,
                toLocationId: next.locationId,
                toLocationName: toName,
                detail: `「${characterName}」第 ${next.chapterNumber} 章进入「${toName}」——该地由「${toFaction.name}」控制，与出发地势力「${fromFaction.name}」处于「${FACTION_STANCE_LABELS[hostileRelation.stance]}」状态${hostileRelation.note ? `（${hostileRelation.note}）` : ""}；若角色与该势力并无归属或剧情未交代（潜入/俘虏/谈判），读者会困惑。`,
              });
            }
          }
          // characterFactionId === toFaction.id：角色回自己势力的地盘，绝不误报。
        }
      }
    }
  }

  // 确定性排序：章号 → 角色 → 类型
  const kindOrder: Record<SpatialIssueKind, number> = {
    "unreachable-travel": 0,
    "impossible-travel-speed": 1,
    "hostile-territory-entry": 2,
  };
  issues.sort((a, b) =>
    a.toChapter - b.toChapter
    || a.characterName.localeCompare(b.characterName)
    || kindOrder[a.kind] - kindOrder[b.kind],
  );

  return {
    issues,
    checkedCharacters: [...pinsByCharacter.keys()].sort(),
    checkedPairs,
  };
}

// ---------------------------------------------------------------------------
// 章节空间简报（Markdown 注入）
// ---------------------------------------------------------------------------

/**
 * 紧凑 Markdown 空间上下文摘要：给写作/大纲注入用。
 * 每个涉及地点输出：所在区域、控制势力与外交态势、周边 1 跳可达（按耗时排序，最多 6 个）。
 */
export function buildSpatialBriefForChapter(
  map: WorldMapDocument,
  input: {
    readonly locationIds: readonly string[];
    readonly characterNames?: readonly string[];
    readonly asOfChapter?: number;
    readonly mode?: TravelMode;
  },
): string {
  const mode: TravelMode = input.mode ?? "walk";
  const lines: string[] = [];
  const uniqueLocationIds = [...new Set(input.locationIds)].filter((id) => map.locations.some((loc) => loc.id === id));
  if (uniqueLocationIds.length === 0) return "";

  lines.push("## 空间上下文");

  for (const locationId of uniqueLocationIds) {
    const context = queryRegionAndFactionContext(map, locationId);
    if (!context) continue;
    const pieces: string[] = [];
    pieces.push(`### ${context.location.name}`);
    const regionText = context.parentRegion
      ? `${context.parentRegion.name} › ${context.region?.name ?? ""}`
      : context.region?.name;
    if (regionText) pieces.push(`- 所在区域：${regionText}`);
    if (context.controllingFaction) {
      const relations = context.factionRelations
        .filter((r) => r.stance !== "neutral")
        .map((r) => `${r.stanceLabel}「${r.targetFactionName}」`);
      pieces.push(
        `- 控制势力：${context.controllingFaction.name}${context.controllingFaction.isCapital ? "（都城所在）" : ""}${relations.length > 0 ? `；对外态势：${relations.join("、")}` : ""}`,
      );
    }
    if (context.location.summary) pieces.push(`- 地点简介：${context.location.summary}`);

    // 邻接耗时（asOfChapter 可见性 + 步行基准）；封锁边 hours 为 null，排序按不可达置于末尾。
    const neighbors: Array<{ name: string; hours: number | null; blocked: boolean; terrain: string }> = [];
    for (const adj of context.adjacentLocations) {
      const edge = map.edges.find((e) =>
        (e.fromLocationId === locationId && e.toLocationId === adj.locationId)
        || (e.bidirectional && e.toLocationId === locationId && e.fromLocationId === adj.locationId),
      );
      if (edge && !edgeVisibleAt(edge, input.asOfChapter)) continue;
      neighbors.push({ name: adj.name, hours: adj.hours, blocked: adj.blocked, terrain: adj.terrain });
    }
    const hoursRank = (value: number | null) => value ?? Number.MAX_SAFE_INTEGER;
    neighbors.sort((a, b) => hoursRank(a.hours) - hoursRank(b.hours) || a.name.localeCompare(b.name));
    const openNeighbors = neighbors.filter((n) => !n.blocked).slice(0, 6);
    const blockedNeighbors = neighbors.filter((n) => n.blocked).slice(0, 3);
    if (openNeighbors.length > 0) {
      pieces.push(
        `- 周边可达：${openNeighbors.map((n) => `${n.name}（${TERRAIN_LABELS[n.terrain as keyof typeof TERRAIN_LABELS] ?? n.terrain}，${formatDuration(n.hours)}）`).join("、")}`,
      );
    }
    if (blockedNeighbors.length > 0) {
      pieces.push(`- 已封锁方向：${blockedNeighbors.map((n) => n.name).join("、")}`);
    }

    // 当前在场的角色锚点（截至本章）：先从全图锚点中取每名角色 asOfChapter 以内最新的一枚
    // 作为其当前位置，再判断是否就在本地——角色曾在本地留下旧锚点但后来又出现在别处时，
    // 他不在场，绝不能用历史锚点误报「在场」。
    if (input.characterNames && input.characterNames.length > 0 && input.asOfChapter !== undefined) {
      const latest = new Map<string, (typeof map.characterPins)[number]>();
      for (const pin of map.characterPins) {
        if (!input.characterNames.includes(pin.characterName)) continue;
        if (pin.chapterNumber > input.asOfChapter) continue;
        const existing = latest.get(pin.characterName);
        if (!existing || pin.chapterNumber > existing.chapterNumber
          || (pin.chapterNumber === existing.chapterNumber && pin.id.localeCompare(existing.id) > 0)) {
          latest.set(pin.characterName, pin);
        }
      }
      // 在场判定走包含树继承：人钉在「炼丹房」（子的），查询「青云宗」（父的）同样在场；
      // 反向不继承（人在青云宗广场不等于在炼丹房内）。无 parentLocationId 时退化为精确匹配，零变化。
      const names = [...latest.entries()]
        .filter(([, pin]) => isLocationInside(map, pin.locationId, locationId))
        .map(([name]) => name)
        .sort();
      if (names.length > 0) pieces.push(`- 在场角色：${names.join("、")}`);
    }

    lines.push(...pieces);
  }

  // 涉及多个地点时补一条两两耗时提示（最多 3 对）
  if (uniqueLocationIds.length > 1) {
    const pairLines: string[] = [];
    for (let i = 0; i < uniqueLocationIds.length && pairLines.length < 3; i += 1) {
      for (let j = i + 1; j < uniqueLocationIds.length && pairLines.length < 3; j += 1) {
        const result = findShortestPath(map, {
          fromLocationId: uniqueLocationIds[i]!,
          toLocationId: uniqueLocationIds[j]!,
          mode,
          asOfChapter: input.asOfChapter,
        });
        const fromName = map.locations.find((loc) => loc.id === uniqueLocationIds[i])?.name ?? uniqueLocationIds[i];
        const toName = map.locations.find((loc) => loc.id === uniqueLocationIds[j])?.name ?? uniqueLocationIds[j];
        pairLines.push(
          result.reachable
            ? `- ${fromName} ↔ ${toName}：${formatDuration(result.totalHours)}（${TRAVEL_MODE_LABELS[mode]}）`
            : `- ${fromName} ↔ ${toName}：当前无可通行路线`,
        );
      }
    }
    if (pairLines.length > 0) {
      lines.push("", "### 地点间行程", ...pairLines);
    }
  }

  return lines.join("\n");
}

// 供外部格式化耗时（测试与路由复用）
export { formatDuration as formatTravelDuration };
