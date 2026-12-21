/**
 * 标签网格避让（确定性纯函数，无 WebGL / DOM 依赖）。
 *
 * 与压测小样同思路：按优先级排序后在屏幕像素网格（默认 12px 一格）占位，
 * 被高优先级标签占据的候选自动隐藏，确保相同输入得到完全一致的布局结果。
 */

import type { AtlasSceneLabel, AtlasTier } from "./atlas-scene-model";

export interface LabelLayoutOptions {
  /** 画布宽（CSS 像素）。 */
  readonly width: number;
  /** 画布高（CSS 像素）。 */
  readonly height: number;
  /** 归一化坐标到屏幕像素的投影函数。 */
  readonly project: (u: number, v: number) => { readonly x: number; readonly y: number };
  /** 网格单元边长（像素），默认 12。 */
  readonly cellSize?: number;
  /** 单屏最多显示的标签数量，默认 400。 */
  readonly maxLabels?: number;
  /** 各级标签字号（像素），索引 0..3 = 都城/城/镇/村。 */
  readonly fontSizeByTier?: readonly [number, number, number, number];
  /** 标签相对锚点的垂直偏移（像素，负值表示在图标上方）。 */
  readonly offsetY?: number;
}

export interface PlacedAtlasLabel {
  readonly id: string;
  readonly text: string;
  readonly tier: AtlasTier;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
}

export interface LabelLayoutResult {
  readonly placed: readonly PlacedAtlasLabel[];
  readonly hiddenCount: number;
}

const DEFAULT_FONT_SIZES: readonly [number, number, number, number] = [20, 16, 14, 13];

function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    // 粗略区分全角/CJK 字符与半角 ASCII 字符
    width += ch.charCodeAt(0) > 0x7f ? fontSize : fontSize * 0.58;
  }
  return Math.max(fontSize, Math.ceil(width));
}

function compareLabels(a: AtlasSceneLabel, b: AtlasSceneLabel): number {
  const aForce = a.selected || a.hovered ? 0 : 1;
  const bForce = b.selected || b.hovered ? 0 : 1;
  if (aForce !== bForce) return aForce - bForce;
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.id.localeCompare(b.id);
}

/** 对候选标签执行确定性网格避让布局。 */
export function layoutAtlasLabels(
  labels: readonly AtlasSceneLabel[],
  options: LabelLayoutOptions,
): LabelLayoutResult {
  const cellSize = Math.max(4, options.cellSize ?? 12);
  const maxLabels = Math.max(0, options.maxLabels ?? 400);
  const fontSizes = options.fontSizeByTier ?? DEFAULT_FONT_SIZES;
  const offsetY = options.offsetY ?? -14;
  const cols = Math.max(1, Math.ceil(options.width / cellSize));
  const rows = Math.max(1, Math.ceil(options.height / cellSize));
  const occ = new Uint8Array(cols * rows);

  const sorted = [...labels].sort(compareLabels);
  const placed: PlacedAtlasLabel[] = [];
  let hiddenCount = 0;

  for (const label of sorted) {
    if (placed.length >= maxLabels) {
      hiddenCount++;
      continue;
    }

    const pos = options.project(label.u, label.v);
    const fontSize = fontSizes[label.tier];
    const w = estimateTextWidth(label.text, fontSize) + 4;
    const h = Math.ceil(fontSize * 1.25);
    const left = pos.x - w / 2;
    const right = pos.x + w / 2;
    const top = pos.y + offsetY - h;
    const bottom = pos.y + offsetY;

    // 屏幕外跳过
    if (right < 0 || left > options.width || bottom < 0 || top > options.height) {
      hiddenCount++;
      continue;
    }

    const c0 = Math.max(0, Math.floor(left / cellSize));
    const c1 = Math.min(cols - 1, Math.floor(right / cellSize));
    const r0 = Math.max(0, Math.floor(top / cellSize));
    const r1 = Math.min(rows - 1, Math.floor(bottom / cellSize));

    let blocked = false;
    for (let r = r0; r <= r1 && !blocked; r++) {
      const rowOffset = r * cols;
      for (let c = c0; c <= c1; c++) {
        if (occ[rowOffset + c] === 1) {
          blocked = true;
          break;
        }
      }
    }

    if (blocked) {
      hiddenCount++;
      continue;
    }

    for (let r = r0; r <= r1; r++) {
      const rowOffset = r * cols;
      for (let c = c0; c <= c1; c++) {
        occ[rowOffset + c] = 1;
      }
    }

    placed.push({
      id: label.id,
      text: label.text,
      tier: label.tier,
      x: pos.x,
      y: pos.y + offsetY,
      width: w,
      height: h,
      fontSize,
    });
  }

  return { placed, hiddenCount };
}
