/**
 * 尺度阶梯与 2D/3D 维度切换的纯逻辑（WorldMapScaleSwitcher 的数据源）。
 *
 * 分层世界地图里「2D 还是 3D」不是一张图的显示开关，而是由尺度决定的图种：
 * 星系 / 恒星系 → 3D 星图，星球 → 3D 星球，大陆及以下 → 2D 平面 / 地形图。
 * 所以「切到 3D」= 走到本书最近的一张 3D 尺度地图；本书还没有时，给出补建入口
 *（比根图更大的尺度走「在顶层上方补一层」，更小的尺度走「新建子图」），预选好目标尺度。
 */

import type { MapCreateWizardPreset } from "./MapCreateWizard";
import {
  ALLOWED_KINDS_BY_SCALE,
  buildMapBreadcrumbPath,
  SCALE_TIERS,
  type MapKind,
  type MapNode,
  type MapScaleTier,
  type WorldAtlasDocument,
} from "./world-map-client-types";

export type MapDimension = "2d" | "3d";

export type MapNavigateDirection = "drill" | "back" | "none";

export type ScaleLadderAction =
  | { readonly type: "current"; readonly mapId: string }
  | { readonly type: "navigate"; readonly mapId: string; readonly direction: MapNavigateDirection }
  | { readonly type: "create"; readonly preset: MapCreateWizardPreset & { readonly scaleTier: MapScaleTier } };

export interface ScaleLadderStep {
  readonly tier: MapScaleTier;
  readonly dimension: MapDimension;
  /** 本书该尺度现有的地图张数（不含归档）。 */
  readonly mapCount: number;
  /** 点这一级会去的地图（current / navigate 时有值）。 */
  readonly targetMap?: MapNode;
  readonly action: ScaleLadderAction;
}

export interface DimensionTarget {
  readonly dimension: MapDimension;
  readonly targetMap?: MapNode;
  readonly action: ScaleLadderAction;
}

const THREE_D_KINDS: ReadonlySet<MapKind> = new Set(["planet-3d", "star-map-3d"]);

/** 补建 3D 层时默认的尺度：星球最常用（玄幻大陆之上的「这颗星球」），星系/恒星系可在向导里再改。 */
export const DEFAULT_3D_CREATE_TIER: MapScaleTier = "planet";
/** 从 3D 层补建 2D 层时默认的尺度。 */
export const DEFAULT_2D_CREATE_TIER: MapScaleTier = "continent";

export function mapKindDimension(kind: MapKind): MapDimension {
  return THREE_D_KINDS.has(kind) ? "3d" : "2d";
}

/** 尺度的「天然维度」：按该尺度推荐图种（ALLOWED_KINDS_BY_SCALE 首项）判定。 */
export function scaleTierDimension(tier: MapScaleTier): MapDimension {
  const recommended = ALLOWED_KINDS_BY_SCALE[tier][0];
  return recommended && THREE_D_KINDS.has(recommended) ? "3d" : "2d";
}

/** 尺度序号：0 = 最大（星系），越大越细。 */
export function scaleTierIndex(tier: MapScaleTier): number {
  return SCALE_TIERS.indexOf(tier);
}

function directionBetween(from: MapScaleTier, to: MapScaleTier): MapNavigateDirection {
  const a = scaleTierIndex(from);
  const b = scaleTierIndex(to);
  if (b > a) return "drill";
  if (b < a) return "back";
  return "none";
}

/** 当前图的所有后代，按层序（近的在前）排列；防环。 */
function descendantsBreadthFirst(doc: WorldAtlasDocument, mapId: string): MapNode[] {
  const childrenByParent = new Map<string, MapNode[]>();
  for (const m of doc.maps) {
    if (!m.parentMapId) continue;
    const list = childrenByParent.get(m.parentMapId) ?? [];
    list.push(m);
    childrenByParent.set(m.parentMapId, list);
  }
  const out: MapNode[] = [];
  const seen = new Set<string>([mapId]);
  const queue = [...(childrenByParent.get(mapId) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    out.push(next);
    queue.push(...(childrenByParent.get(next.id) ?? []));
  }
  return out;
}

/**
 * 按「离当前图最近」挑一张满足条件的图：先祖先链（近的在前），再后代（层序），最后全书任意一张。
 * `preferDescendants` 为真时先找后代再找祖先（从 3D 往 2D 走通常是钻入）。
 */
function findNearestMap(
  doc: WorldAtlasDocument,
  current: MapNode,
  predicate: (map: MapNode) => boolean,
  preferDescendants = false,
): MapNode | undefined {
  const ancestors = buildMapBreadcrumbPath(doc, current.id).slice(0, -1).reverse();
  const descendants = descendantsBreadthFirst(doc, current.id);
  const ordered = preferDescendants ? [...descendants, ...ancestors] : [...ancestors, ...descendants];
  return ordered.find(predicate) ?? doc.maps.find((m) => m.id !== current.id && predicate(m));
}

function rootMapOf(doc: WorldAtlasDocument): MapNode | undefined {
  return doc.maps.find((m) => m.id === doc.rootMapId) ?? doc.maps.find((m) => !m.parentMapId);
}

/**
 * 本书缺某个尺度时的补建入口：比根图更大 → 顶层补上层；否则挂到路径上最深的、比它大的那张图下面。
 */
function createActionForTier(doc: WorldAtlasDocument, current: MapNode, tier: MapScaleTier): ScaleLadderAction {
  const root = rootMapOf(doc);
  const tierIdx = scaleTierIndex(tier);
  if (root && tierIdx < scaleTierIndex(root.scaleTier)) {
    return { type: "create", preset: { mode: "wrap-root", scaleTier: tier } };
  }
  const path = buildMapBreadcrumbPath(doc, current.id);
  const parent = [...path].reverse().find((m) => scaleTierIndex(m.scaleTier) < tierIdx) ?? current;
  return { type: "create", preset: { mode: "child", parentMapId: parent.id, scaleTier: tier } };
}

/** 七级尺度阶梯：每级告诉切换条「点了去哪张图」或「怎么补建」。 */
export function buildScaleLadder(doc: WorldAtlasDocument, current: MapNode): ScaleLadderStep[] {
  return SCALE_TIERS.map((tier) => {
    const dimension = scaleTierDimension(tier);
    const mapCount = doc.maps.filter((m) => m.scaleTier === tier).length;
    if (current.scaleTier === tier) {
      return { tier, dimension, mapCount, targetMap: current, action: { type: "current", mapId: current.id } };
    }
    const target = findNearestMap(doc, current, (m) => m.scaleTier === tier, scaleTierIndex(tier) > scaleTierIndex(current.scaleTier));
    if (target) {
      return {
        tier,
        dimension,
        mapCount,
        targetMap: target,
        action: { type: "navigate", mapId: target.id, direction: directionBetween(current.scaleTier, tier) },
      };
    }
    return { tier, dimension, mapCount, action: createActionForTier(doc, current, tier) };
  });
}

/** 2D / 3D 维度切换：去最近的另一维度地图；本书还没有时给补建入口。 */
export function resolveDimensionTarget(doc: WorldAtlasDocument, current: MapNode, dimension: MapDimension): DimensionTarget {
  if (mapKindDimension(current.kind) === dimension) {
    return { dimension, targetMap: current, action: { type: "current", mapId: current.id } };
  }
  const target = findNearestMap(
    doc,
    current,
    (m) => mapKindDimension(m.kind) === dimension,
    // 3D → 2D 通常是往下钻（星球 → 大陆），2D → 3D 通常是往上走（区域 → 星球）
    dimension === "2d",
  );
  if (target) {
    return {
      dimension,
      targetMap: target,
      action: { type: "navigate", mapId: target.id, direction: directionBetween(current.scaleTier, target.scaleTier) },
    };
  }
  const tier = dimension === "3d" ? DEFAULT_3D_CREATE_TIER : DEFAULT_2D_CREATE_TIER;
  return { dimension, action: createActionForTier(doc, current, tier) };
}
