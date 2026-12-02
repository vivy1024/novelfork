/**
 * 尺度与图种绑定（返工计划 §3.3）。
 *
 * 每张图在创建时绑定 scaleTier 与 kind，之后只读；
 * 「重建这一层」时用 migratePositions 把旧图上的落点换算到新坐标系：
 * - 2D ↔ 2D：u/v 直通；画幅比例变化时由调用方选择「等比放入(fit)」或「裁切(crop)」；
 * - 2D ↔ planet-3d：按等距圆柱互转（u ↔ −180°…180°，v ↔ 85°…−85°）；
 * - 凡涉及星图（star-map-3d）的互换：没有可信换算，全部进托盘（migrated=false）。
 *
 * 换算不出来的绝不丢弃：migrated=false 的条目由调用方（store.rebuildMapLayer）清成托盘。
 */

import {
  ALLOWED_KINDS_BY_SCALE,
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  STACK_LAYER_ALLOWED_KINDS,
  type MapKind,
  type MapScaleTier,
  type Pos,
} from "./types.js";

/** 2D 图种集合（含地形图）。 */
export const FLAT_2D_KINDS: ReadonlySet<MapKind> = new Set(["terrain-2d", "picture-2d", "sketch-2d"]);

export function isFlat2DKind(kind: MapKind): boolean {
  return FLAT_2D_KINDS.has(kind);
}

/** 坐标族：同族内才有可信换算。 */
export type PosFamily = "2d" | "planet" | "space";

export function familyOfKind(kind: MapKind): PosFamily {
  if (FLAT_2D_KINDS.has(kind)) return "2d";
  if (kind === "planet-3d") return "planet";
  return "space";
}

export function familyOfPos(pos: Pos): PosFamily {
  if ("u" in pos) return "2d";
  if ("lat" in pos) return "planet";
  return "space";
}

export interface KindAssertionResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/** 校验尺度与图种的绑定；isStackLayer=true 的叠层按叠层规则（sketch-2d / picture-2d）。 */
export function checkKindAllowed(scaleTier: MapScaleTier, kind: MapKind, isStackLayer = false): KindAssertionResult {
  const allowed = isStackLayer ? STACK_LAYER_ALLOWED_KINDS : ALLOWED_KINDS_BY_SCALE[scaleTier];
  if (allowed.includes(kind)) return { ok: true };
  const scopeText = isStackLayer ? "叠层" : `「${SCALE_TIER_LABELS[scaleTier]}」尺度`;
  return {
    ok: false,
    reason: `${scopeText}不允许使用「${MAP_KIND_LABELS[kind]}」；可选图种：${allowed.map((k) => MAP_KIND_LABELS[k]).join("、")}。`,
  };
}

/** 尺度与图种不匹配时抛错（带三段式中文说明），供建图/重建入口直接拒收。 */
export function assertKindAllowed(scaleTier: MapScaleTier, kind: MapKind, isStackLayer = false): void {
  const result = checkKindAllowed(scaleTier, kind, isStackLayer);
  if (!result.ok) {
    throw new Error(result.reason ?? "图种与尺度不匹配。");
  }
}

// ---------------------------------------------------------------------------
// 坐标迁移（重建这一层）
// ---------------------------------------------------------------------------

export interface PositionMigrationItem {
  /** 任意可携带标签（locationId 或子图 mapId），原样带回结果里。 */
  readonly refId: string;
  readonly pos: Pos;
}

export interface PositionMigrationOptions {
  /** 2D ↔ 2D 且画幅比例变化时的处理：fit = 等比放入（内容整体缩放居中），crop = 裁切（坐标直通）。默认 crop。 */
  readonly aspectMode?: "fit" | "crop";
  /** 旧图 2D 画幅宽高比（宽/高）；2D → 2D 的 fit 换算需要。 */
  readonly fromAspect?: number;
  /** 新图 2D 画幅宽高比。 */
  readonly toAspect?: number;
}

export interface PositionMigrationResult {
  readonly refId: string;
  readonly migrated: boolean;
  readonly pos?: Pos;
}

/**
 * 等距圆柱互转常量：v=0 ↔ lat=+85°（上边缘），v=1 ↔ lat=−85°（下边缘）。
 * 超出 ±85° 的两极余量是故意的：等距圆柱在两极严重变形，85° 截断与 v1 geo 的合法域一致。
 */
const PLANET_LAT_MAX = 85;

export function pos2DToPlanet(pos: { readonly u: number; readonly v: number }): { readonly lat: number; readonly lon: number } {
  return {
    lon: pos.u * 360 - 180,
    lat: PLANET_LAT_MAX - pos.v * PLANET_LAT_MAX * 2,
  };
}

export function posPlanetTo2D(pos: { readonly lat: number; readonly lon: number }): { readonly u: number; readonly v: number } {
  const u = Math.min(1, Math.max(0, (pos.lon + 180) / 360));
  const v = Math.min(1, Math.max(0, (PLANET_LAT_MAX - pos.lat) / (PLANET_LAT_MAX * 2)));
  return { u, v };
}

/**
 * 批量迁移落点坐标。规则：
 * - 同族（2D→2D、planet→planet、space→space）：直通；2D 且给了双端 aspect 且选 fit 时按等比放入重映射；
 * - 2D ↔ planet：等距圆柱互转；
 * - 其他一切组合（任何一方是 space，或坐标族与图种族不一致）：migrated=false（调用方进托盘）。
 */
export function migratePositions(
  fromKind: MapKind,
  toKind: MapKind,
  items: readonly PositionMigrationItem[],
  options: PositionMigrationOptions = {},
): PositionMigrationResult[] {
  const fromFamily = familyOfKind(fromKind);
  const toFamily = familyOfKind(toKind);

  const fitRemap = (pos: { readonly u: number; readonly v: number }): { readonly u: number; readonly v: number } => {
    const fromAspect = options.fromAspect;
    const toAspect = options.toAspect;
    if (
      options.aspectMode !== "fit"
      || typeof fromAspect !== "number" || !(fromAspect > 0)
      || typeof toAspect !== "number" || !(toAspect > 0)
      || Math.abs(fromAspect - toAspect) < 1e-9
    ) {
      return pos;
    }
    // 等比放入（letterbox）：内容保持自身宽高比缩放到完整落入新画幅并居中。
    // 目标相对更窄/更高时宽度撑满、上下留白；否则高度撑满、左右留白。
    if (toAspect < fromAspect) {
      const ratio = toAspect / fromAspect; // 内容高度占新图高度的比例
      const offsetV = (1 - ratio) / 2;
      return { u: pos.u, v: Math.min(1, Math.max(0, offsetV + pos.v * ratio)) };
    }
    const ratio = fromAspect / toAspect; // 内容宽度占新图宽度的比例
    const offsetU = (1 - ratio) / 2;
    return { u: Math.min(1, Math.max(0, offsetU + pos.u * ratio)), v: pos.v };
  };

  return items.map((item) => {
    const posFamily = familyOfPos(item.pos);

    // 坐标族与来源图种不一致：数据本身就对不上（例如星球图里混进了 u/v），不信、进托盘。
    if (posFamily !== fromFamily) {
      return { refId: item.refId, migrated: false };
    }

    if (fromFamily === "space" || toFamily === "space") {
      // 涉及星图的互换没有任何可信换算（单位/量级/视角都可能变）——一律进托盘，
      // 不做静默直通，哪怕两端都是星图。
      return { refId: item.refId, migrated: false };
    }

    if (fromFamily === toFamily) {
      if (fromFamily === "2d" && "u" in item.pos) {
        return { refId: item.refId, migrated: true, pos: fitRemap(item.pos) };
      }
      return { refId: item.refId, migrated: true, pos: item.pos };
    }

    // 2D ↔ planet：等距圆柱互转
    if (fromFamily === "2d" && toFamily === "planet" && "u" in item.pos) {
      return { refId: item.refId, migrated: true, pos: pos2DToPlanet(item.pos) };
    }
    if (fromFamily === "planet" && toFamily === "2d" && "lat" in item.pos) {
      return { refId: item.refId, migrated: true, pos: posPlanetTo2D(item.pos) };
    }

    return { refId: item.refId, migrated: false };
  });
}
