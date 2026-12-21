/**
 * 确定性空间查询引擎（v2，分层地图树）。
 *
 * 全部函数都是纯确定性计算：同一输入同一输出，不依赖 LLM、不依赖时间、不依赖随机数，
 * 供写前校验、长篇记忆自愈与写作注入直接复现复测。
 *
 * v2 坐标与距离规则（返工计划 §3.6）：
 * - 距离只在三种情况下算：同一张图内、沿登记路线/航线、在公共祖先图上做直线估算；
 *   从不拿两张图的坐标直接相减；
 * - 跨层（钻入）沿用 0.05h 层级虚拟边；跨叠层走 passage 通道或 0.1h 虚拟边（sealed 秘境不给）；
 * - 直线估算（extentKm 欧氏 / 星球大圆 / 星图 AU·ly 换 km）只出 info 级提示，绝不硬拦；
 * - 跃迁（jump）必须显式耗时；航程耗时优先显式登记，其次 scale.travelSpeeds.ship，
 *   航速未设则航程检查整体跳过，绝不虚构默认数字。
 */

import { futureEarthNotice } from "./geo-registration.js";
import {
  FACTION_STANCE_LABELS,
  getChildMaps,
  getLocationsOnMap,
  getMapNodeById,
  getStackSiblingMaps,
  TERRAIN_LABELS,
  TRAVEL_MODE_LABELS,
  type CharacterLocationPin,
  type MapNode,
  type Pos,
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

/**
 * 地点的面包屑路径（根 → … → 自身），供写前摘要与注入展示「关中 › 樊川区 › 樊川四高」。
 * 名称来源是地点包含树（不是地图树）；地图树层级与包含树按 v2 落点一致性约束天然同构。
 */
export function buildLocationBreadcrumb(map: WorldMapDocument, locationId: string): readonly string[] {
  const location = map.locations.find((loc) => loc.id === locationId);
  if (!location) return [];
  const ancestors = getLocationAncestors(map, locationId);
  return [...ancestors.reverse().map((node) => node.name), location.name];
}

// ---------------------------------------------------------------------------
// 距离量纲换算
// ---------------------------------------------------------------------------

/** Haversine 球面大圆距离（km，半径可变；星球图按 frame.radiusKm）。 */
export function greatCircleDistanceKm(
  a: { readonly lat: number; readonly lon: number },
  b: { readonly lat: number; readonly lon: number },
  radiusKm: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  const km = radiusKm * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.round(km * 10) / 10;
}

export const KM_PER_AU = 1.496e8;
export const KM_PER_LY = 9.4607e12;
const LI_PER_KM = 2;
const STANDARD_WALK_KMH = 5;

/**
 * 把任意路段距离统一换算成 scale.unit 单位，量纲规则：
 * - unit 省略或与 scale.unit 相同 → 原生单位直通，不做任何换算；
 * - km ↔ li 按 1 km = 2 li 互转；AU = 1.496×10⁸ km；ly = 9.4607×10¹² km；
 * - day_walk 定义为标准步行 8 小时：scale.unit 为 km/li 时按 scale.travelSpeeds.walk × 8 折算；
 *   scale.unit 为 day_walk 时按标准步行 5 km/h × 8h = 40 km = 1 day_walk 折算；
 *   scale.unit 为 AU/ly 时 day_walk 同样按标准 40 km 折算（行星尺度的步行单位进星图本就只是登记兼容）。
 */
function normalizeDistance(distance: number, unit: string | undefined, scale: WorldMapDocument["scale"]): number {
  if (unit === undefined || unit === scale.unit) return distance;

  // 源单位 → km
  let sourceKm: number;
  if (unit === "km") sourceKm = distance;
  else if (unit === "li") sourceKm = distance / LI_PER_KM;
  else if (unit === "AU") sourceKm = distance * KM_PER_AU;
  else if (unit === "ly") sourceKm = distance * KM_PER_LY;
  else {
    // day_walk → km：scale.unit 是 km/li 时按本书步行速度折算，其余按标准步行。
    const walkKmH = scale.unit === "km"
      ? scale.travelSpeeds.walk
      : scale.unit === "li"
        ? scale.travelSpeeds.walk / LI_PER_KM
        : STANDARD_WALK_KMH;
    sourceKm = distance * walkKmH * 8;
  }

  // km → 目标单位
  if (scale.unit === "km") return sourceKm;
  if (scale.unit === "li") return sourceKm * LI_PER_KM;
  if (scale.unit === "AU") return sourceKm / KM_PER_AU;
  if (scale.unit === "ly") return sourceKm / KM_PER_LY;
  // scale.unit === "day_walk"：按标准步行基准折算一日行程
  return sourceKm / (STANDARD_WALK_KMH * 8);
}

/**
 * 速度（scale.unit/小时）→ km/小时。直线估算统一在 km 量纲下计算。
 */
function speedToKmPerHour(speed: number, scale: WorldMapDocument["scale"]): number {
  if (scale.unit === "km") return speed;
  if (scale.unit === "li") return speed / LI_PER_KM;
  if (scale.unit === "AU") return speed * KM_PER_AU;
  if (scale.unit === "ly") return speed * KM_PER_LY;
  // day_walk/小时：1 day_walk 按本书步行速度折算公里数（scale.unit=day_walk 时 walk 的单位也是 day_walk/h，
  // 这种情况下 walk 速度换算会自乘失真——退回标准步行基准）。
  return speed * STANDARD_WALK_KMH * 8;
}

/**
 * 地形对基础速度的系数：官道最快、山路与水路自然减速、空路接近直线。
 * portal 不走这套折算（由 PORTAL_HOURS 直接给定）；jump 同样不走（必须显式耗时）。
 * passage（层间通道）与 route-space（星际航线）按登记距离直通（系数 1）。
 * blocked 系数为 0：封锁路线默认不可通行。
 */
const TERRAIN_SPEED_FACTORS: Readonly<Record<string, number>> = {
  road: 1.0,
  mountain: 0.55,
  sea: 0.8,
  air: 1.0,
  secret: 0.7,
  blocked: 0,
  passage: 1.0,
  "route-space": 1.0,
};

/** 传送阵的固定耗时（小时）：瞬移代价。显式 travelHoursByMode 可覆盖。 */
export const PORTAL_TRAVEL_HOURS = 0.1;

/**
 * allowBlocked=true 时封锁边的惩罚速度系数（相对基础出行速度）：
 * 25% 即「硬闯封锁」比正常慢 4 倍，既能真正寻出路径，又显著差于开放路线。
 * 显式 travelHoursByMode[mode] 始终优先于该系数。
 */
export const BLOCKED_OVERRIDE_SPEED_FACTOR = 0.25;

/** 生效窗包含首末两章；不指定截止章时保留全书制图视图。 */
export function edgeVisibleAt(edge: WorldRouteEdge, asOfChapter: number | undefined): boolean {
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

const ALL_MODE_HOURS = (hours: number) => ({
  walk: hours,
  ride: hours,
  flight: hours,
  boat: hours,
  ship: hours,
});

function stackGroups(map: WorldMapDocument): MapNode[][] {
  const groups = new Map<string, MapNode[]>();
  for (const node of map.maps) {
    if (!node.stack) continue;
    const key = JSON.stringify([node.parentMapId, node.representsLocationId]);
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  return [...groups.values()];
}

/** 登记过通道的两端不补虚拟边，即使通道尚未启用、已截止或只能单行。 */
function undirectedPair(a: string, b: string): string {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

/** 未登记进出路线的父子地点，默认可沿包含树双向通行。 */
export function collectHierarchyEdges(map: WorldMapDocument): WorldRouteEdge[] {
  if (!map.locations.some((loc) => loc.parentLocationId)) return [];
  const locationIds = new Set(map.locations.map((loc) => loc.id));
  const registered = new Set(map.edges.map((edge) => undirectedPair(edge.fromLocationId, edge.toLocationId)));
  // 叠层只从地表（或距地表最近的开放层）连接父地点，否则两段父子边就能绕过层间限制。
  const noImplicitEntry = new Set<string>();
  const occupied = new Set(map.locations.map((loc) => loc.placement?.mapId));
  for (const siblings of stackGroups(map)) {
    const entry = siblings.filter((node) => !node.stack!.sealed && occupied.has(node.id))
      .sort((a, b) => Math.abs(a.stack!.order) - Math.abs(b.stack!.order) || a.id.localeCompare(b.id))[0];
    for (const node of siblings) if (node !== entry) noImplicitEntry.add(node.id);
  }
  const edges: WorldRouteEdge[] = [];
  for (const loc of map.locations) {
    const parentId = loc.parentLocationId;
    if (!parentId || parentId === loc.id || !locationIds.has(parentId)) continue;
    if (registered.has(undirectedPair(parentId, loc.id))) continue;
    if (loc.placement && noImplicitEntry.has(loc.placement.mapId)) continue;
    edges.push({
      id: `__hierarchy__:${parentId}:${loc.id}`,
      fromLocationId: parentId,
      toLocationId: loc.id,
      bidirectional: true,
      distance: HIERARCHY_EDGE_DISTANCE,
      travelHoursByMode: ALL_MODE_HOURS(HIERARCHY_EDGE_HOURS),
      terrain: "road",
    });
  }
  return edges;
}

/**
 * 跨叠层固定耗时（小时，§3.6）：两层之间没登记 passage 通道时的虚拟边代价。
 */
export const STACK_LAYER_VIRTUAL_HOURS = 0.1;
/** 单一层内地点数超过该值时不织虚拟边网（防爆：N² 边数会拖垮 Dijkstra 的确定性重排）。 */
const STACK_VIRTUAL_MESH_LIMIT = 60;

/**
 * 收集叠层虚拟边（§3.4/§3.6）：
 * 同一代表地点的相邻两张叠层图（按 stack.order 相邻）之间，若没有登记通道，
 * 寻路允许以 0.1h 在层间穿行；任一层 `sealed: true`（秘境封锁）则不给这条边，
 * 进入必须走登记的 passage 通道。虚拟边织在两层各自的落点地点两两之间（双向），
 * 层内落点数超过 STACK_VIRTUAL_MESH_LIMIT 时整层跳过，防止 O(N²) 边网。
 */
export function collectStackLayerVirtualEdges(map: WorldMapDocument): WorldRouteEdge[] {
  const groups = stackGroups(map).filter((siblings) => siblings.length > 1);
  if (!groups.length) return [];
  const mapByLocation = new Map(map.locations.map((loc) => [loc.id, loc.placement?.mapId]));
  const registered = new Set<string>();
  for (const edge of map.edges) {
    const from = mapByLocation.get(edge.fromLocationId);
    const to = mapByLocation.get(edge.toLocationId);
    if (from && to && from !== to) registered.add(undirectedPair(from, to));
  }

  const edges: WorldRouteEdge[] = [];
  for (const siblings of groups) {
    const sorted = [...siblings].sort((a, b) => (a.stack!.order - b.stack!.order) || a.id.localeCompare(b.id));
    for (let i = 1; i < sorted.length; i += 1) {
      const lower = sorted[i - 1]!;
      const upper = sorted[i]!;
      if (lower.stack?.sealed || upper.stack?.sealed || registered.has(undirectedPair(lower.id, upper.id))) continue;
      const lowerLocations = getLocationsOnMap(map, lower.id);
      const upperLocations = getLocationsOnMap(map, upper.id);
      if (lowerLocations.length === 0 || upperLocations.length === 0) continue;
      if (lowerLocations.length > STACK_VIRTUAL_MESH_LIMIT || upperLocations.length > STACK_VIRTUAL_MESH_LIMIT) continue;
      for (const a of lowerLocations) {
        for (const b of upperLocations) {
          edges.push({
            id: `__stack__:${lower.id}:${upper.id}:${a.id}:${b.id}`,
            fromLocationId: a.id,
            toLocationId: b.id,
            bidirectional: true,
            distance: HIERARCHY_EDGE_DISTANCE,
            travelHoursByMode: ALL_MODE_HOURS(STACK_LAYER_VIRTUAL_HOURS),
            terrain: "passage",
          });
        }
      }
    }
  }
  return edges;
}

/**
 * 某出行方式走某条边的耗时（小时）。
 * 优先级：显式 travelHoursByMode[mode] > portal 固定耗时 > distance/scale.travelSpeeds[mode] × 地形系数。
 * jump（跃迁）没有默认速度：必须显式耗时，未登记时不可通行（文档入口校验已拒绝，这里纵深防御）。
 * route-space（星际航线）优先显式耗时，其次按距离折算——巡航速度用 ship 档（未设置时不可用）。
 * allowBlocked=true 时封锁边按 BLOCKED_OVERRIDE_SPEED_FACTOR 惩罚速度折算有限耗时。
 */
export function travelHoursForEdge(
  map: WorldMapDocument,
  edge: WorldRouteEdge,
  mode: TravelMode,
  options: { readonly allowBlocked?: boolean } = {},
): number {
  const blocked = edgeBlocked(edge);
  if (blocked && !options.allowBlocked) return Number.POSITIVE_INFINITY;
  const explicit = edge.travelHoursByMode?.[mode];
  if (typeof explicit === "number" && explicit > 0) return explicit;
  if (edge.terrain === "portal") return PORTAL_TRAVEL_HOURS;
  if (edge.terrain === "jump") return Number.POSITIVE_INFINITY;
  const distance = normalizeDistance(edge.distance, edge.distanceUnit, map.scale);
  const terrainFactor = blocked
    ? BLOCKED_OVERRIDE_SPEED_FACTOR
    : TERRAIN_SPEED_FACTORS[edge.terrain] ?? 1;

  // 星际航线：巡航速度走 ship 档（mode 为 ship 或航线未登记分方式耗时时的唯一合理速度）。
  if (edge.terrain === "route-space") {
    const shipSpeed = map.scale.travelSpeeds.ship;
    if (!shipSpeed || shipSpeed <= 0) {
      // 未设航速：巡航不可折算（不做判断、不虚构数字）；非 ship 出行方式本就开不了飞船。
      return Number.POSITIVE_INFINITY;
    }
    if (mode !== "ship") {
      // 步行/骑行/御剑不能飞星际航线（除非登记了该方式的显式耗时——上面已优先返回）。
      return Number.POSITIVE_INFINITY;
    }
    return distance / (shipSpeed * terrainFactor);
  }

  const baseSpeed = map.scale.travelSpeeds[mode];
  if (typeof baseSpeed !== "number" || !Number.isFinite(baseSpeed) || baseSpeed <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  const speed = baseSpeed * terrainFactor;
  if (!Number.isFinite(speed) || speed <= 0) return Number.POSITIVE_INFINITY;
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

interface RouteQueryOptions {
  readonly mode?: TravelMode;
  readonly asOfChapter?: number;
  /** 受限视角不能凭地图包含关系猜测通路。 */
  readonly explicitRoutesOnly?: boolean;
}

export interface FindShortestPathInput extends RouteQueryOptions {
  readonly fromLocationId: string;
  readonly toLocationId: string;
  /** 显式允许走封锁路线（默认 false）。 */
  readonly allowBlocked?: boolean;
}

interface AdjacentArc {
  readonly edge: WorldRouteEdge;
  readonly neighborId: string;
  /** null 只用于提示已封锁的方向，不能参与可达性计算。 */
  readonly hours: number | null;
}

/** 先裁定时点和交通方式，再展开方向。地点、简报和最短路共享同一张有向图。 */
function buildRouteGraph(map: WorldMapDocument, options: RouteQueryOptions, allowBlocked = false) {
  const mode = options.mode ?? "walk";
  const locationById = new Map(map.locations.map((loc) => [loc.id, loc]));
  const adjacency = new Map<string, AdjacentArc[]>();
  const addArc = (from: string, arc: AdjacentArc) => {
    const list = adjacency.get(from) ?? [];
    list.push(arc);
    adjacency.set(from, list);
  };
  const edges = options.explicitRoutesOnly ? map.edges : [...map.edges, ...collectHierarchyEdges(map), ...collectStackLayerVirtualEdges(map)];
  for (const edge of edges) {
    if (!edgeVisibleAt(edge, options.asOfChapter)) continue;
    const { fromLocationId: from, toLocationId: to } = edge;
    if (!locationById.has(from) || !locationById.has(to)) continue;
    const hours = edgeBlocked(edge) && !allowBlocked ? null : travelHoursForEdge(map, edge, mode, { allowBlocked });
    if (hours !== null && !Number.isFinite(hours)) continue;
    addArc(from, { edge, neighborId: to, hours });
    if (edge.bidirectional) addArc(to, { edge, neighborId: from, hours });
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => a.edge.id.localeCompare(b.edge.id) || a.neighborId.localeCompare(b.neighborId));
  }
  return { locationById, adjacency };
}

type RouteGraph = ReturnType<typeof buildRouteGraph>;

// ---------------------------------------------------------------------------
// 路由图缓存（内容指纹 + 全部影响构建的输入）
// ---------------------------------------------------------------------------
//
// 构图结果只取决于文档内容与查询参数（mode / asOfChapter / explicitRoutesOnly / allowBlocked）。
// 缓存键 = 文档内容指纹 × 参数；指纹覆盖构图实际读取的每一个语义字段，
// 因此「文档修改即失效」对整体替换与原地修改（既有测试的用法）都成立，无需调用方配合。
// 指纹扫描是 O(E+L+M) 的整数哈希，远轻于构图本身（含逐边耗时折算与排序）；
// 缓存全局 LRU 封顶，绝不返回可变的共享结构（adjacency 在构建后只读使用，构建者不再触碰）。

const ROUTE_GRAPH_CACHE_CAPACITY = 32;

const routeGraphCache: Map<string, RouteGraph> = new Map();

/** 轻量整数哈希混合：指纹只区分「变了/没变」，不需要加密强度，但碰撞会导致跳过构图且结果照旧——只接受语义无碰撞域内使用。 */
function fingerprintMix(hash: number, text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash ^ text.charCodeAt(i)) >>> 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  hash = (hash ^ 0x9e3779b9) >>> 0;
  hash = Math.imul(hash, 16777619) >>> 0;
  return hash >>> 0;
}

/**
 * 构图读取的文档内容指纹。任何被构图逻辑消费的字段变化都会改变指纹：
 * - edges：端点、地形、bidirectional、距离与单位、分方式耗时、生效窗、封锁原因；
 * - locations：id、父子关系、落点图（层级虚拟边 / 叠层虚拟边依赖）；
 * - maps：stack（order/sealed）、parentMapId、representsLocationId（叠层分组）；
 * - scale：单位与全部出行速度（耗时折算）。
 */
export function routeGraphFingerprint(map: WorldMapDocument): string {
  let hash = 2166136261 >>> 0;
  for (const edge of map.edges) {
    hash = fingerprintMix(hash, `e${edge.id}${edge.fromLocationId}→${edge.toLocationId}${edge.bidirectional ? 1 : 0}${edge.terrain}${edge.distance}${edge.distanceUnit ?? ""}${edge.validFromChapter ?? ""}${edge.validUntilChapter ?? ""}${edge.blockedReason ?? ""}${edge.hazardLevel ?? ""}`);
    const hours = edge.travelHoursByMode;
    if (hours) hash = fingerprintMix(hash, `h${hours.walk ?? ""},${hours.ride ?? ""},${hours.flight ?? ""},${hours.boat ?? ""},${hours.ship ?? ""}`);
  }
  for (const loc of map.locations) {
    hash = fingerprintMix(hash, `l${loc.id}${loc.parentLocationId ?? ""}${loc.placement?.mapId ?? ""}`);
  }
  for (const node of map.maps) {
    hash = fingerprintMix(hash, `m${node.id}${node.parentMapId ?? ""}${node.representsLocationId ?? ""}${node.stack ? `s${node.stack.order}${node.stack.sealed ? 1 : 0}` : ""}`);
  }
  const scale = map.scale;
  hash = fingerprintMix(hash, `c${scale.unit}${scale.travelSpeeds.walk},${scale.travelSpeeds.ride},${scale.travelSpeeds.flight},${scale.travelSpeeds.boat},${scale.travelSpeeds.ship ?? ""}`);
  return hash.toString(36);
}

function routeGraphCacheKey(map: WorldMapDocument, options: RouteQueryOptions, allowBlocked: boolean): string {
  return JSON.stringify([
    routeGraphFingerprint(map),
    options.mode ?? "walk",
    options.asOfChapter ?? null,
    options.explicitRoutesOnly === true,
    allowBlocked,
  ]);
}

function cachedRouteGraph(map: WorldMapDocument, options: RouteQueryOptions, allowBlocked = false): RouteGraph {
  const key = routeGraphCacheKey(map, options, allowBlocked);
  const hit = routeGraphCache.get(key);
  if (hit) {
    // LRU：命中后重新置顶。
    routeGraphCache.delete(key);
    routeGraphCache.set(key, hit);
    return hit;
  }
  const graph = buildRouteGraph(map, options, allowBlocked);
  routeGraphCache.set(key, graph);
  if (routeGraphCache.size > ROUTE_GRAPH_CACHE_CAPACITY) {
    const oldest = routeGraphCache.keys().next().value;
    if (oldest !== undefined) routeGraphCache.delete(oldest);
  }
  return graph;
}

/** 测试钩子：当前缓存中的构图条目数（用于断言命中/失效，不影响行为）。 */
export function inspectRouteGraphCacheSize(): number {
  return routeGraphCache.size;
}

/** 测试钩子：清空路由图缓存。 */
export function clearRouteGraphCache(): void {
  routeGraphCache.clear();
}

// ---------------------------------------------------------------------------
// 二叉最小堆（Dijkstra 开放集）
// ---------------------------------------------------------------------------
//
// 与旧的「每轮整体 sort + shift」完全等价的确定性语义：
// 排序键 = (cost 升序, nodeId 字典序)。同一 (cost, nodeId) 二元组不会重复入队
// （同节点仅在更优代价时重新入队），因此不存在需要打破的完全平局——
// 弹出顺序与逐轮全排序逐一 shift 的顺序严格一致。

interface HeapItem {
  readonly nodeId: string;
  readonly cost: number;
}

function heapItemBefore(a: HeapItem, b: HeapItem): boolean {
  if (a.cost !== b.cost) return a.cost - b.cost < 0;
  return a.nodeId.localeCompare(b.nodeId) < 0;
}

function binaryMinHeap() {
  const items: HeapItem[] = [];
  const swap = (i: number, j: number) => {
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  };
  return {
    get size() {
      return items.length;
    },
    push(item: HeapItem) {
      items.push(item);
      let cursor = items.length - 1;
      while (cursor > 0) {
        const parent = (cursor - 1) >> 1;
        if (!heapItemBefore(items[cursor]!, items[parent]!)) break;
        swap(cursor, parent);
        cursor = parent;
      }
    },
    /** 弹出最小项；空堆返回 undefined。 */
    pop(): HeapItem | undefined {
      const first = items[0];
      if (first === undefined) return undefined;
      const last = items.pop()!;
      if (items.length > 0) {
        items[0] = last;
        let cursor = 0;
        for (;;) {
          const left = cursor * 2 + 1;
          const right = left + 1;
          let smallest = cursor;
          if (left < items.length && heapItemBefore(items[left]!, items[smallest]!)) smallest = left;
          if (right < items.length && heapItemBefore(items[right]!, items[smallest]!)) smallest = right;
          if (smallest === cursor) break;
          swap(cursor, smallest);
          cursor = smallest;
        }
      }
      return first;
    },
  };
}

/**
 * Dijkstra 最短路径。确定性细节：
 * - 邻接表按 edge.id 排序展开，距离相同按节点 id 字典序打破平局，保证结果稳定可复现；
 * - 图 = 登记路线（可跨图）+ 包含树层级虚拟边（0.05h）+ 叠层虚拟边（0.1h，sealed 除外）；
 * - blocked 路线默认不可通行；allowBlocked=true 时按惩罚速度参与寻路；
 * - 不可达时 totalHours 为 null（不输出 Infinity），归因只列实际阻断通路的封锁边。
 */
export function findShortestPath(
  map: WorldMapDocument,
  input: FindShortestPathInput,
): ShortestPathResult {
  return shortestPathOnGraph(map, input, cachedRouteGraph(map, input, input.allowBlocked));
}

function shortestPathOnGraph(
  map: WorldMapDocument,
  input: FindShortestPathInput,
  { locationById, adjacency }: RouteGraph,
): ShortestPathResult {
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

  const dist = new Map<string, number>([[input.fromLocationId, 0]]);
  const prev = new Map<string, { nodeId: string; edge: WorldRouteEdge; hours: number }>();
  // 二叉最小堆开放集：与逐轮全排序的弹出顺序严格一致（cost 升序、nodeId 字典序破平局）。
  const queue = binaryMinHeap();
  queue.push({ nodeId: input.fromLocationId, cost: 0 });
  const settled = new Set<string>();

  while (queue.size > 0) {
    const current = queue.pop()!;
    if (settled.has(current.nodeId)) continue;
    settled.add(current.nodeId);
    if (current.nodeId === input.toLocationId) break;
    for (const arc of adjacency.get(current.nodeId) ?? []) {
      if (arc.hours === null || settled.has(arc.neighborId)) continue;
      const nextCost = current.cost + arc.hours;
      if (!Number.isFinite(nextCost)) continue;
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
// 直线估算（§3.6：只出 info 级提示，绝不硬拦）
// ---------------------------------------------------------------------------

/** 某张图上两点的直线距离（km）；图没有可用的实际尺寸时返回 null。 */
export function straightLineDistanceKmOnMap(mapNode: MapNode, a: Pos, b: Pos): number | null {
  if (mapNode.frame.kind === "2d") {
    if (!("u" in a) || !("u" in b)) return null;
    const extent = mapNode.frame.extentKm;
    if (!extent) return null;
    const du = (a.u - b.u) * extent.w;
    const dv = (a.v - b.v) * extent.h;
    return Math.round(Math.hypot(du, dv) * 10) / 10;
  }
  if (mapNode.frame.kind === "planet") {
    if (!("lat" in a) || !("lat" in b)) return null;
    return greatCircleDistanceKm(
      { lat: a.lat, lon: a.lon },
      { lat: b.lat, lon: b.lon },
      mapNode.frame.radiusKm,
    );
  }
  // space：3D 欧氏距离，按图的 unit 换成 km。
  if (!("x" in a) || !("x" in b)) return null;
  const inUnit = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const km = mapNode.frame.unit === "AU" ? inUnit * KM_PER_AU : inUnit * KM_PER_LY;
  return Math.round(km * 10) / 10;
}

/** 地点在某张图上的有效落点坐标（placement.mapId 匹配且坐标族匹配）。 */
function posOfLocationOnMap(map: WorldMapDocument, locationId: string, mapId: string): Pos | null {
  const loc = map.locations.find((candidate) => candidate.id === locationId);
  if (!loc?.placement || loc.placement.mapId !== mapId) return null;
  return loc.placement.pos;
}

/** 沿地点包含树上行，找到第一个直接落在 targetMapId 上的祖先（含自身），返回其坐标。 */
function derivePosOnAncestorMap(
  map: WorldMapDocument,
  locationId: string,
  targetMapId: string,
): Pos | null {
  const byId = new Map(map.locations.map((loc) => [loc.id, loc]));
  const seen = new Set<string>();
  let cursor: string | undefined = locationId;
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    const pos = posOfLocationOnMap(map, cursor, targetMapId);
    if (pos) return pos;
    cursor = byId.get(cursor)?.parentLocationId;
  }
  return null;
}

/** 两张图的最近公共祖先图 id（含两图自身；地图树沿 parentMapId 上行）。 */
export function findNearestCommonAncestorMap(
  map: WorldMapDocument,
  mapIdA: string,
  mapIdB: string,
): string | null {
  const byId = new Map(map.maps.map((node) => [node.id, node]));
  const ancestorsOfA = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined = mapIdA;
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    ancestorsOfA.add(cursor);
    cursor = byId.get(cursor)?.parentMapId;
  }
  const seenB = new Set<string>();
  let cursorB: string | undefined = mapIdB;
  while (cursorB !== undefined && !seenB.has(cursorB)) {
    seenB.add(cursorB);
    if (ancestorsOfA.has(cursorB)) return cursorB;
    cursorB = byId.get(cursorB)?.parentMapId;
  }
  return null;
}

export interface StraightLineEstimate {
  /** 直线距离（km）。 */
  readonly distanceKm: number;
  /** 按本次出行方式折算的耗时（小时）；ship 航速未设置等情况下为 null。 */
  readonly hours: number | null;
  /** 估算发生的图。 */
  readonly mapId: string;
  readonly basis: "same-map" | "common-ancestor-map";
  /** 是否星图尺度（决定耗时按 ship 档折算、且与航程检查联动）。 */
  readonly isSpace: boolean;
}

/**
 * 两地之间的直线估算（§3.6）：
 * 1. 两地落在同一张图且图有可用尺寸（2D extentKm / 星球半径 / 星图单位）→ 同图估算；
 * 2. 否则往上找最近公共祖先图，用两者在祖先图上的（沿包含树推导的）落点做估算；
 * 3. 都不可得 → null（无可估算的空间关系）。
 *
 * 耗时折算：星图距离按 ship 档（未设航速 → hours 为 null）；2D/星球按本次出行方式。
 * 该估算只用于 info 级提示，绝不作为可达性硬判据。
 */
export function estimateStraightLineTravel(
  map: WorldMapDocument,
  input: {
    readonly fromLocationId: string;
    readonly toLocationId: string;
    readonly mode?: TravelMode;
  },
): StraightLineEstimate | null {
  const mode: TravelMode = input.mode ?? "walk";
  const fromLoc = map.locations.find((loc) => loc.id === input.fromLocationId);
  const toLoc = map.locations.find((loc) => loc.id === input.toLocationId);
  if (!fromLoc || !toLoc) return null;
  const fromMapId = fromLoc.placement?.mapId;
  const toMapId = toLoc.placement?.mapId;
  if (!fromMapId || !toMapId) return null;

  const hoursFor = (mapNode: MapNode, distanceKm: number): number | null => {
    if (mapNode.frame.kind === "space") {
      const shipSpeed = map.scale.travelSpeeds.ship;
      if (!shipSpeed || shipSpeed <= 0) return null;
      const kmH = speedToKmPerHour(shipSpeed, map.scale);
      return kmH > 0 ? distanceKm / kmH : null;
    }
    const speed = map.scale.travelSpeeds[mode];
    if (typeof speed !== "number" || !Number.isFinite(speed) || speed <= 0) return null;
    const kmH = speedToKmPerHour(speed, map.scale);
    return kmH > 0 ? distanceKm / kmH : null;
  };

  // 1. 同图估算
  if (fromMapId === toMapId) {
    const mapNode = getMapNodeById(map, fromMapId);
    const posA = posOfLocationOnMap(map, input.fromLocationId, fromMapId);
    const posB = posOfLocationOnMap(map, input.toLocationId, fromMapId);
    if (mapNode && posA && posB) {
      const distanceKm = straightLineDistanceKmOnMap(mapNode, posA, posB);
      if (distanceKm !== null && distanceKm >= 0) {
        return {
          distanceKm,
          hours: hoursFor(mapNode, distanceKm),
          mapId: fromMapId,
          basis: "same-map",
          isSpace: mapNode.frame.kind === "space",
        };
      }
    }
    return null;
  }

  // 2. 最近公共祖先图估算
  const ancestorMapId = findNearestCommonAncestorMap(map, fromMapId, toMapId);
  if (!ancestorMapId) return null;
  const ancestorNode = getMapNodeById(map, ancestorMapId);
  if (!ancestorNode) return null;
  const posA = derivePosOnAncestorMap(map, input.fromLocationId, ancestorMapId);
  const posB = derivePosOnAncestorMap(map, input.toLocationId, ancestorMapId);
  if (!posA || !posB) return null;
  const distanceKm = straightLineDistanceKmOnMap(ancestorNode, posA, posB);
  if (distanceKm === null) return null;
  return {
    distanceKm,
    hours: hoursFor(ancestorNode, distanceKm),
    mapId: ancestorMapId,
    basis: "common-ancestor-map",
    isSpace: ancestorNode.frame.kind === "space",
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
    /** 指定出行方式耗时（小时，默认步行）；封锁路线为 null。 */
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

/** 邻接只列指定章与交通方式下的出发方向；封锁方向仅标注，不计入一、二跳可达圈。 */
export function queryRegionAndFactionContext(
  map: WorldMapDocument,
  locationId: string,
  options: RouteQueryOptions = {},
): LocationContextResult | null {
  return locationContextOnGraph(map, locationId, cachedRouteGraph(map, options));
}

function locationContextOnGraph(
  map: WorldMapDocument,
  locationId: string,
  { locationById, adjacency }: RouteGraph,
): LocationContextResult | null {
  const location = locationById.get(locationId);
  if (!location) return null;

  const region = location.regionId ? map.regions.find((r) => r.id === location.regionId) ?? null : null;
  const parentRegion = region?.parentRegionId
    ? map.regions.find((r) => r.id === region.parentRegionId) ?? null
    : null;

  const factionById = new Map(map.factions.map((f) => [f.id, f]));
  let controlling = location.factionId ? factionById.get(location.factionId) ?? null : null;
  if (!controlling) {
    controlling = map.factions.find((f) => f.controlledLocationIds.includes(locationId)) ?? null;
  }

  const locationName = (id: string) => locationById.get(id)?.name ?? id;
  const adjacentLocations = (adjacency.get(locationId) ?? []).map(({ edge, neighborId, hours }) => ({
    locationId: neighborId,
    name: locationName(neighborId),
    terrain: edge.terrain,
    hours,
    blocked: edgeBlocked(edge),
  }));

  const oneHopMap = new Map<string, ReachableRingEntry>();
  for (const adj of adjacentLocations) {
    if (adj.hours === null) continue;
    const existing = oneHopMap.get(adj.locationId);
    if (!existing || adj.hours < existing.hours) {
      oneHopMap.set(adj.locationId, { locationId: adj.locationId, name: adj.name, hours: adj.hours, hops: 1 });
    }
  }
  const twoHopMap = new Map<string, ReachableRingEntry>();
  for (const first of oneHopMap.values()) {
    for (const secondAdj of adjacency.get(first.locationId) ?? []) {
      if (secondAdj.neighborId === locationId || oneHopMap.has(secondAdj.neighborId)) continue;
      if (secondAdj.hours === null) continue;
      const total = first.hours + secondAdj.hours;
      if (!Number.isFinite(total)) continue;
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
  | "hostile-territory-entry"
  | "spatial-voyage-mismatch";

export type SpatialIssueSeverity = "warning" | "info";

export interface SpatialContinuityIssue {
  readonly kind: SpatialIssueKind;
  /**
   * 结论分档（§6.2）：只按登记路线/航程算出的耗时报 warning；
   * 只能靠直线估算的一律降为 info，detail 里写明「这是直线估算，登记路线后会更准」。
   */
  readonly severity: SpatialIssueSeverity;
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
  /**
   * 报告级提示（非问题）：例如「航速未设置，航程检查已跳过」——
   * 每次体检最多提示一次，绝不按对刷噪声。
   */
  readonly notes: readonly string[];
}

/** 敌对硬关系：进入 war / rival 势力控制区需要提醒。 */
const HOSTILE_STANCES: ReadonlySet<string> = new Set(["war", "rival"]);

/**
 * 两地之间是否构成「跨星体/星际」移动：任一端落在星图（space）上，
 * 或两地的最近公共祖先图是星图。星球表面之间的移动（两地分属不同 planet 图）
 * 其公共祖先图通常是星图，同样命中。
 */
function isSpaceScaleMovement(map: WorldMapDocument, fromLocationId: string, toLocationId: string): boolean {
  const fromLoc = map.locations.find((loc) => loc.id === fromLocationId);
  const toLoc = map.locations.find((loc) => loc.id === toLocationId);
  const fromMapId = fromLoc?.placement?.mapId;
  const toMapId = toLoc?.placement?.mapId;
  if (!fromMapId || !toMapId) return false;
  const fromMapNode = getMapNodeById(map, fromMapId);
  const toMapNode = getMapNodeById(map, toMapId);
  if (fromMapNode?.frame.kind === "space" || toMapNode?.frame.kind === "space") return true;
  if (fromMapId === toMapId) return false;
  const ancestorId = findNearestCommonAncestorMap(map, fromMapId, toMapId);
  if (!ancestorId) return false;
  return getMapNodeById(map, ancestorId)?.frame.kind === "space";
}

/**
 * 登记航线（route-space/jump）覆盖两地时的显式耗时下限（小时）：
 * 沿登记边寻出的最短耗时；无可达航线或未登记耗时返回 null。
 */
function registeredSpaceRouteHours(
  map: WorldMapDocument,
  fromLocationId: string,
  toLocationId: string,
  asOfChapter: number | undefined,
): number | null {
  const path = findShortestPath(map, {
    fromLocationId,
    toLocationId,
    mode: "ship",
    ...(asOfChapter !== undefined ? { asOfChapter } : {}),
  });
  if (!path.reachable || path.totalHours === null) return null;
  // 只有路径确实经过星际航线/跃迁边才算「航程登记」；纯层级/叠层虚拟边兜底的不算。
  const usesSpaceLeg = path.legs.some((leg) => leg.terrain === "route-space" || leg.terrain === "jump");
  return usesSpaceLeg ? path.totalHours : null;
}

/** 已投影的锚点逐章唯一；直接查询原图时同章也只取手标优先的一个落点。 */
function pinsByCharacterAt(
  map: WorldMapDocument,
  asOfChapter: number | undefined,
  names?: ReadonlySet<string>,
) {
  const byCharacter = new Map<string, Map<number, CharacterLocationPin>>();
  for (const pin of map.characterPins) {
    if (asOfChapter !== undefined && pin.chapterNumber > asOfChapter) continue;
    if (names && !names.has(pin.characterName)) continue;
    const chapters = byCharacter.get(pin.characterName) ?? new Map<number, CharacterLocationPin>();
    const current = chapters.get(pin.chapterNumber);
    if (!current || (pin.source === "author" && current.source !== "author")) chapters.set(pin.chapterNumber, pin);
    byCharacter.set(pin.characterName, chapters);
  }
  return byCharacter;
}

/** 只用来区分「未登记路线」与「有路线但当前不能走」，不据此判定可达或给出耗时。 */
function indexRouteNetworks(map: WorldMapDocument) {
  const parent = new Map<string, string>();
  const root = (id: string) => {
    while (parent.has(id)) {
      const next = parent.get(id)!;
      parent.set(id, parent.get(next) ?? next);
      id = next;
    }
    return id;
  };
  const join = (a: string, b: string) => {
    const from = root(a);
    const to = root(b);
    if (from !== to) parent.set(from, to);
  };
  for (const edge of map.edges) join(edge.fromLocationId, edge.toLocationId);
  for (const loc of map.locations) if (loc.parentLocationId) join(loc.id, loc.parentLocationId);
  return (a: string, b: string) => root(a) === root(b);
}

/**
 * 按章号排序检查角色相邻锚点：
 * - 不可达 → unreachable-travel（硬矛盾）；无登记路线且能直线估算时降级为 info 级估算提示，不硬拦；
 * - 提供 storyTimeHours / 故事日推导时：最短耗时 > 剧情时间差 × multiplier → impossible-travel-speed；
 * - 进入敌对交战势力控制区 → hostile-territory-entry（软提醒）；
 * - 跨星体移动（§6.2 航程专项）：无对应航程或时间差不足 → spatial-voyage-mismatch；
 *   航速未设且航线无显式耗时则跳过判断，报告级提示一次「航速未设置，航程检查已跳过」。
 */
export function detectSpatialContinuityIssues(
  map: WorldMapDocument,
  input: {
    readonly characterName?: string;
    /** 仅检查截止章内的锚点；沿途道路是否开放以每次到达章为准。 */
    readonly asOfChapter?: number;
    /** 作者体检按每次移动的到达章重放道路事件，不能用今天的断桥解释昨天的通行。 */
    readonly routesAt?: (chapter: number) => WorldMapDocument;
    /** 合理速度放大系数：剧情时间 × 该系数 < 最短耗时即判瞬移。默认 1.5。 */
    readonly maxReasonableSpeedMultiplier?: number;
    /** 每个角色最多检查的锚点对数（防爆）。 */
    readonly maxPairsPerCharacter?: number;
    /** 判定时使用的出行方式（默认 flight，因这是最保守的最短耗时上界以外的基础档）。 */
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
  const mode: TravelMode = input.mode ?? "flight";

  const locationById = new Map(map.locations.map((loc) => [loc.id, loc]));
  const controlFactionOf = (locationId: string) => {
    const loc = locationById.get(locationId);
    if (!loc) return null;
    if (loc.factionId) return map.factions.find((f) => f.id === loc.factionId) ?? null;
    return map.factions.find((f) => f.controlledLocationIds.includes(locationId)) ?? null;
  };

  const pinsByCharacter = pinsByCharacterAt(map, input.asOfChapter, input.characterName ? new Set([input.characterName]) : undefined);
  const sameNetwork = indexRouteNetworks(map);
  // 一次体检内复用静态路网。只要存在起止窗口或按章事件，仍按每次到达章重建。
  const fixedNetwork = !input.routesAt && !map.edges.some((edge) =>
    edge.validFromChapter !== undefined || edge.validUntilChapter !== undefined);
  let graph: RouteGraph | undefined;

  const issues: SpatialContinuityIssue[] = [];
  const notes: string[] = [];
  let checkedPairs = 0;
  let shipSpeedSkipNoted = false;

  const noteShipSpeedSkipped = () => {
    if (shipSpeedSkipNoted) return;
    shipSpeedSkipNoted = true;
    notes.push("航速未设置（scale.travelSpeeds.ship），且相关航线未登记显式耗时，航程检查已跳过；设置巡航速度或为航线登记耗时后自动生效。");
  };

  for (const [characterName, pins] of pinsByCharacter) {
    const sorted = [...pins.values()].sort((a, b) => a.chapterNumber - b.chapterNumber);
    for (let i = 1; i < sorted.length && checkedPairs < maxPairs; i += 1) {
      const prev = sorted[i - 1]!;
      const next = sorted[i]!;
      if (prev.locationId === next.locationId) continue;
      checkedPairs += 1;

      const fromName = locationById.get(prev.locationId)?.name ?? prev.locationId;
      const toName = locationById.get(next.locationId)?.name ?? next.locationId;

      const atArrival = input.routesAt?.(next.chapterNumber) ?? map;
      const query = { fromLocationId: prev.locationId, toLocationId: next.locationId, mode, asOfChapter: next.chapterNumber };
      const path = fixedNetwork
        ? shortestPathOnGraph(map, query, graph ??= cachedRouteGraph(map, query))
        : findShortestPath(atArrival, query);

      const hasBothTimes = typeof prev.storyTimeHours === "number" && typeof next.storyTimeHours === "number";
      let deltaHours = hasBothTimes ? next.storyTimeHours! - prev.storyTimeHours! : undefined;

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
        // 只在缺少路线资料时估算。不能用图上直线绕过封锁、单行或交通方式限制。
        const estimate = sameNetwork(prev.locationId, next.locationId) ? null : estimateStraightLineTravel(map, {
          fromLocationId: prev.locationId,
          toLocationId: next.locationId,
          mode,
        });
        if (estimate && estimate.hours !== null && deltaHours !== undefined && deltaHours >= 0) {
          const limit = deltaHours * multiplier;
          if (estimate.hours > limit) {
            issues.push({
              kind: "impossible-travel-speed",
              severity: "info",
              characterName,
              fromChapter: prev.chapterNumber,
              toChapter: next.chapterNumber,
              fromLocationId: prev.locationId,
              fromLocationName: fromName,
              toLocationId: next.locationId,
              toLocationName: toName,
              detail: `「${characterName}」第 ${prev.chapterNumber} 章在「${fromName}」，第 ${next.chapterNumber} 章出现在「${toName}」；剧情时间只过了约 ${formatDuration(Math.max(deltaHours, 0))}，直线估算也要 ${formatDuration(estimate.hours)}。注意：这是直线估算（两地间没有登记路线），登记路线后会更准。`,
              shortestPathHours: estimate.hours,
              storyDeltaHours: deltaHours,
              suggestedMinHours: estimate.hours,
            });
          }
          // 估算时间充足 / 无法折算耗时：不报任何硬矛盾。
        } else {
          issues.push({
            kind: "unreachable-travel",
            severity: "warning",
            characterName,
            fromChapter: prev.chapterNumber,
            toChapter: next.chapterNumber,
            fromLocationId: prev.locationId,
            fromLocationName: fromName,
            toLocationId: next.locationId,
            toLocationName: toName,
            detail: `第 ${prev.chapterNumber} 章在「${fromName}」，第 ${next.chapterNumber} 章却在「${toName}」，两地之间没有可通行路线。${path.blockedNotes.join(" ")}`,
          });
        }
      } else if (deltaHours !== undefined && deltaHours >= 0 && path.totalHours !== null) {
        const limit = deltaHours * multiplier;
        if (path.totalHours > limit) {
          issues.push({
            kind: "impossible-travel-speed",
            severity: "warning",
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

      // ---- 航程专项（§6.2）：跨星体移动必须有航程支撑 -------------------
      if (isSpaceScaleMovement(map, prev.locationId, next.locationId)) {
        const voyages = map.voyages.filter((voyage) =>
          voyage.passengers.includes(characterName)
          && voyage.departChapter <= next.chapterNumber
          && (voyage.arriveChapter === undefined || voyage.arriveChapter >= prev.chapterNumber)
          && (isLocationInside(map, prev.locationId, voyage.fromLocationId) || voyage.fromLocationId === prev.locationId)
          && (isLocationInside(map, next.locationId, voyage.toLocationId) || voyage.toLocationId === next.locationId),
        );
        if (voyages.length === 0) {
          // 没有对应航程：估算所需耗时（登记航线显式耗时 > ship 直线估算）。
          const registeredHours = registeredSpaceRouteHours(atArrival, prev.locationId, next.locationId, next.chapterNumber);
          let requiredHours = registeredHours;
          let basisText = registeredHours !== null ? "来源：登记航线" : "";
          if (requiredHours === null) {
            const estimate = estimateStraightLineTravel(map, {
              fromLocationId: prev.locationId,
              toLocationId: next.locationId,
              mode: "ship",
            });
            if (estimate?.isSpace) {
              requiredHours = estimate.hours;
              basisText = "来源：星图直线估算";
            }
            if (requiredHours === null && estimate && !estimate.isSpace) {
              requiredHours = estimate.hours;
              basisText = "来源：直线估算";
            }
          }
          if (requiredHours === null) {
            noteShipSpeedSkipped();
          } else if (deltaHours !== undefined && deltaHours >= 0 && requiredHours / multiplier > deltaHours) {
            // 剧情时间差 < 航程耗时 ÷ multiplier（§6.2 原文口径）。
            const severity: SpatialIssueSeverity = basisText.includes("估算") ? "info" : "warning";
            issues.push({
              kind: "spatial-voyage-mismatch",
              severity,
              characterName,
              fromChapter: prev.chapterNumber,
              toChapter: next.chapterNumber,
              fromLocationId: prev.locationId,
              fromLocationName: fromName,
              toLocationId: next.locationId,
              toLocationName: toName,
              detail: `「${characterName}」第 ${prev.chapterNumber} 章还在「${fromName}」，第 ${next.chapterNumber} 章已在「${toName}」，故事时间只过了约 ${formatDuration(Math.max(deltaHours, 0))}；本书登记的这段航程约 ${formatDuration(requiredHours)}（${basisText}）。要么补一段航程，要么把时间改长。${severity === "info" ? "注意：这是直线估算，登记航线或航程后会更准。" : ""}`,
              shortestPathHours: requiredHours,
              storyDeltaHours: deltaHours,
              suggestedMinHours: requiredHours,
            });
          }
        } else {
          // 有对应航程：航程登记的耗时是「必须耗时」约束。
          const voyage = voyages[0]!;
          const requiredHours = voyage.durationHours;
          if (requiredHours !== undefined && deltaHours !== undefined && deltaHours >= 0 && requiredHours / multiplier > deltaHours) {
            issues.push({
              kind: "spatial-voyage-mismatch",
              severity: "warning",
              characterName,
              fromChapter: prev.chapterNumber,
              toChapter: next.chapterNumber,
              fromLocationId: prev.locationId,
              fromLocationName: fromName,
              toLocationId: next.locationId,
              toLocationName: toName,
              detail: `「${characterName}」乘「${voyage.name ?? voyage.id}」从「${fromName}」到「${toName}」，航程登记耗时 ${formatDuration(requiredHours)}，但第 ${prev.chapterNumber} → ${next.chapterNumber} 章的剧情时间只过了约 ${formatDuration(Math.max(deltaHours, 0))}；要么把航程耗时改短，要么把章节时间拉长。`,
              shortestPathHours: requiredHours,
              storyDeltaHours: deltaHours,
              suggestedMinHours: requiredHours,
            });
          }
        }
      }

      // 敌对控制区进入（仅目标地点；起点敌对不算新问题）。
      {
        const toFaction = controlFactionOf(next.locationId);
        if (toFaction) {
          const characterFactionId = input.characterFactions?.get(characterName);
          if (characterFactionId !== undefined && characterFactionId !== toFaction.id) {
            const characterFaction = map.factions.find((faction) => faction.id === characterFactionId);
            if (characterFaction) {
              const hostile = (toFaction.relations ?? []).find((r) => r.targetFactionId === characterFaction.id && HOSTILE_STANCES.has(r.stance))
                ?? (characterFaction.relations ?? []).find((r) => r.targetFactionId === toFaction.id && HOSTILE_STANCES.has(r.stance));
              if (hostile) {
                issues.push({
                  kind: "hostile-territory-entry",
                  severity: "warning",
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
                severity: "warning",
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
        }
      }
    }
  }

  const kindOrder: Record<SpatialIssueKind, number> = {
    "unreachable-travel": 0,
    "impossible-travel-speed": 1,
    "hostile-territory-entry": 2,
    "spatial-voyage-mismatch": 3,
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
    notes,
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

  const graph = cachedRouteGraph(map, input);
  const latestPins: CharacterLocationPin[] = [];
  if (input.characterNames?.length && input.asOfChapter !== undefined) {
    const byCharacter = pinsByCharacterAt(map, input.asOfChapter, new Set(input.characterNames));
    for (const chapters of byCharacter.values()) {
      latestPins.push([...chapters.values()].reduce((a, b) => a.chapterNumber > b.chapterNumber ? a : b));
    }
  }
  lines.push("## 空间上下文");
  if (map.futureEarthYear) lines.push(`- ${futureEarthNotice(map.futureEarthYear)}`);

  for (const locationId of uniqueLocationIds) {
    const context = locationContextOnGraph(map, locationId, graph);
    if (!context) continue;
    const pieces: string[] = [];
    pieces.push(`### ${context.location.name}`);
    const regionText = context.parentRegion
      ? `${context.parentRegion.name} › ${context.region?.name ?? ""}`
      : context.region?.name;
    if (regionText) pieces.push(`- 所在区域：${regionText}`);
    const breadcrumb = buildLocationBreadcrumb(map, locationId);
    if (breadcrumb.length > 1) {
      pieces.push(`- 空间层级：${breadcrumb.join(" › ")}`);
    }
    if (context.controllingFaction) {
      const relations = context.factionRelations
        .filter((r) => r.stance !== "neutral")
        .map((r) => `${r.stanceLabel}「${r.targetFactionName}」`);
      pieces.push(
        `- 控制势力：${context.controllingFaction.name}${context.controllingFaction.isCapital ? "（都城所在）" : ""}${relations.length > 0 ? `；对外态势：${relations.join("、")}` : ""}`,
      );
    }
    if (context.location.summary) pieces.push(`- 地点简介：${context.location.summary}`);

    // 平行路线保留最快可用的一条；有路可走时不能把整个方向写成封锁。
    const neighbors = new Map<string, LocationContextResult["adjacentLocations"][number]>();
    for (const adj of context.adjacentLocations) {
      const best = neighbors.get(adj.locationId);
      if (!best || (adj.hours !== null && (best.hours === null || adj.hours < best.hours))) {
        neighbors.set(adj.locationId, adj);
      }
    }
    const openNeighbors = context.reachability.oneHop.slice(0, 6).map((n) => neighbors.get(n.locationId)!);
    const blockedNeighbors = [...neighbors.values()].filter((n) => n.blocked).slice(0, 3);
    if (openNeighbors.length > 0) {
      pieces.push(
        `- 周边可达：${openNeighbors.map((n) => `${n.name}（${TERRAIN_LABELS[n.terrain as keyof typeof TERRAIN_LABELS] ?? n.terrain}，${formatDuration(n.hours)}）`).join("、")}`,
      );
    }
    if (blockedNeighbors.length > 0) {
      pieces.push(`- 已封锁方向：${blockedNeighbors.map((n) => n.name).join("、")}`);
    }

    const names = latestPins
      .filter((pin) => isLocationInside(map, pin.locationId, locationId))
      .map((pin) => pin.characterName)
      .sort();
    if (names.length > 0) pieces.push(`- 在场角色：${names.join("、")}`);

    lines.push(...pieces);
  }

  if (uniqueLocationIds.length > 1) {
    const pairLines: string[] = [];
    for (let i = 0; i < uniqueLocationIds.length && pairLines.length < 3; i += 1) {
      for (let j = i + 1; j < uniqueLocationIds.length && pairLines.length < 3; j += 1) {
        const fromLocationId = uniqueLocationIds[i]!;
        const toLocationId = uniqueLocationIds[j]!;
        const result = shortestPathOnGraph(map, { fromLocationId, toLocationId, mode, asOfChapter: input.asOfChapter }, graph);
        const fromName = graph.locationById.get(fromLocationId)!.name;
        const toName = graph.locationById.get(toLocationId)!.name;
        pairLines.push(
          result.reachable
            ? `- ${fromName} → ${toName}：${formatDuration(result.totalHours)}（${TRAVEL_MODE_LABELS[mode]}）`
            : `- ${fromName} → ${toName}：当前无可通行路线`,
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

// 供引擎内部与测试复用的树查询 re-export（types.js 是权威定义处）。
export { getChildMaps, getLocationsOnMap, getMapNodeById, getStackSiblingMaps };
