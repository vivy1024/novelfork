/**
 * 移植自 Azgaar Fantasy-Map-Generator (MIT)，详见仓库根 NOTICE。
 *
 * 地名标注布局：
 * - 三级 LOD（region / city / minor）各自的缩放可见区间；
 * - 同级按 priority 降序，用 d3-quadtree 做包围盒碰撞检测：重叠先尝试候选偏移，仍重叠则隐藏低优先级；
 * - region 级沿缓弧线排布，输出可直接给 SVG `<textPath>` 复用的 arcSvgPath。
 */

import { quadtree, type Quadtree } from "d3-quadtree";
import type { TerrainLabelInput, TerrainLabelTier, TerrainPlacedLabel } from "./types.js";

export interface TerrainLabelLod {
  readonly zoomMin: number;
  readonly zoomMax: number;
}

/** 三级 LOD 可见区间（region 远景、city 中景、minor 近景）。 */
export const TERRAIN_LABEL_LOD: Readonly<Record<TerrainLabelTier, TerrainLabelLod>> = {
  region: { zoomMin: 0.25, zoomMax: 2.2 },
  city: { zoomMin: 0.55, zoomMax: 4.5 },
  minor: { zoomMin: 1.35, zoomMax: 8 },
};

export const DEFAULT_LABEL_PRIORITY: Readonly<Record<TerrainLabelTier, number>> = {
  region: 100,
  city: 60,
  minor: 30,
};

const FONT_SIZE: Readonly<Record<TerrainLabelTier, number>> = {
  region: 22,
  city: 14,
  minor: 11,
};

/** 字距放宽系数：region 名常用疏排。 */
const LETTER_SPACING: Readonly<Record<TerrainLabelTier, number>> = {
  region: 0.35,
  city: 0.05,
  minor: 0,
};

export interface TerrainLabelPlacementOptions {
  readonly zoom?: number;
  readonly width?: number;
  readonly height?: number;
}

/** 估算文本宽度：CJK 全角按 1em，ASCII 按 0.56em。 */
export function estimateTextWidth(text: string, fontSize: number, letterSpacingEm = 0): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    em += code > 0x2e80 ? 1 : 0.56;
    em += letterSpacingEm;
  }
  return Math.max(fontSize, em * fontSize);
}

/** SVG textPath 与 Phaser 字形共用的圆弧半径、矢高。 */
export function regionArcGeometry(chord: number): { radius: number; sagitta: number } {
  const half = chord / 2;
  const sagitta = chord * 0.12;
  return { radius: (half * half + sagitta * sagitta) / (2 * sagitta), sagitta };
}

/**
 * 区域名缓弧线：以锚点为中心的上凸圆弧（弦长 = 文本宽度，矢高 = 弦长 × 0.12），
 * 从左到右书写，<textPath startOffset="50%" text-anchor="middle"> 直接居中。
 */
export function buildRegionArcPath(cx: number, cy: number, chord: number): string {
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const half = chord / 2;
  const { radius, sagitta } = regionArcGeometry(chord);
  const x0 = cx - half;
  const x1 = cx + half;
  // 弧两端点比锚点低 sagitta/2，使视觉重心落在锚点上
  const yEnd = cy + sagitta / 2;
  return `M${r2(x0)},${r2(yEnd)} A${r2(radius)},${r2(radius)} 0 0 1 ${r2(x1)},${r2(yEnd)}`;
}

interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

interface TreeItem {
  readonly cx: number;
  readonly cy: number;
  readonly box: Box;
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

/** quadtree 范围查询：只访问与扩张后查询框相交的节点。 */
function collides(tree: Quadtree<TreeItem>, box: Box, maxHalfW: number, maxHalfH: number): boolean {
  let hit = false;
  // 以中心点建树，把查询框按已入树的最大半宽/半高外扩，保证不漏检
  const qx0 = box.x0 - maxHalfW;
  const qy0 = box.y0 - maxHalfH;
  const qx1 = box.x1 + maxHalfW;
  const qy1 = box.y1 + maxHalfH;
  tree.visit((node, x0, y0, x1, y1) => {
    if (hit) return true;
    if (!("length" in node)) {
      let leaf: typeof node | undefined = node;
      while (leaf) {
        if (boxesOverlap(leaf.data.box, box)) {
          hit = true;
          return true;
        }
        leaf = leaf.next;
      }
    }
    return x0 > qx1 || x1 < qx0 || y0 > qy1 || y1 < qy0;
  });
  return hit;
}

/** 碰撞时依次尝试的偏移（相对标签高度的倍数）：上、下、右、左、四角。 */
const NUDGE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0, -1.1],
  [0, 1.1],
  [0.6, 0],
  [-0.6, 0],
  [0.5, -1.1],
  [-0.5, -1.1],
  [0.5, 1.1],
  [-0.5, 1.1],
];

const TIER_ORDER: readonly TerrainLabelTier[] = ["region", "city", "minor"];

export function placeTerrainLabels(
  inputs: readonly TerrainLabelInput[],
  options?: TerrainLabelPlacementOptions,
): TerrainPlacedLabel[] {
  const zoom = options?.zoom && options.zoom > 0 ? options.zoom : 1;
  const results = new Map<string, TerrainPlacedLabel>();

  for (const tier of TIER_ORDER) {
    const lod = TERRAIN_LABEL_LOD[tier];
    const tierInputs = inputs
      .filter((item) => item.tier === tier)
      .map((item, index) => ({ item, index, priority: item.priority ?? DEFAULT_LABEL_PRIORITY[tier] }))
      // 同级按 priority 降序；同优先级保持输入顺序（稳定、确定）
      .sort((a, b) => b.priority - a.priority || a.index - b.index);

    const tree = quadtree<TreeItem>()
      .x((d) => d.cx)
      .y((d) => d.cy);
    let maxHalfW = 0;
    let maxHalfH = 0;

    for (const { item, priority } of tierInputs) {
      const fontSize = FONT_SIZE[tier];
      const textWidth = estimateTextWidth(item.text, fontSize, LETTER_SPACING[tier]);
      // region 的弦长至少覆盖文本，若给出 spanPx 则取二者较大（区域越大弧越舒展）
      const width = tier === "region" ? Math.max(textWidth, Math.min(item.spanPx ?? 0, textWidth * 1.8)) : textWidth;
      const height = tier === "region" ? fontSize * 1.25 + width * 0.12 : fontSize * 1.25;
      // 包围盒按屏幕像素检测：画布坐标下的尺寸随缩放反比
      const boxW = width / zoom;
      const boxH = height / zoom;

      let placedX = item.x;
      let placedY = item.y;
      let visible = false;
      for (const [ox, oy] of NUDGE_OFFSETS) {
        // region 级不微调位置（区域中心语义固定）
        if (tier === "region" && (ox !== 0 || oy !== 0)) break;
        const cx = item.x + ox * boxW;
        const cy = item.y + oy * boxH;
        const box: Box = { x0: cx - boxW / 2, y0: cy - boxH / 2, x1: cx + boxW / 2, y1: cy + boxH / 2 };
        if (!collides(tree, box, maxHalfW, maxHalfH)) {
          tree.add({ cx, cy, box });
          maxHalfW = Math.max(maxHalfW, boxW / 2);
          maxHalfH = Math.max(maxHalfH, boxH / 2);
          placedX = cx;
          placedY = cy;
          visible = true;
          break;
        }
      }

      const r2 = (v: number) => Math.round(v * 100) / 100;
      results.set(item.id, {
        id: item.id,
        text: item.text,
        tier,
        x: r2(placedX),
        y: r2(placedY),
        width: r2(width),
        height: r2(height),
        priority,
        zoomMin: lod.zoomMin,
        zoomMax: lod.zoomMax,
        ...(tier === "region" ? { arcSvgPath: buildRegionArcPath(placedX, placedY, width) } : {}),
        visible,
      });
    }
  }

  // 输出保持输入顺序
  return inputs.map((item) => results.get(item.id)).filter((x): x is TerrainPlacedLabel => Boolean(x));
}

/** 给定缩放下标签是否处于 LOD 可见区间（不含碰撞结果）。 */
export function isLabelInLodRange(label: Pick<TerrainPlacedLabel, "zoomMin" | "zoomMax">, zoom: number): boolean {
  return zoom >= label.zoomMin && zoom <= label.zoomMax;
}
