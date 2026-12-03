/**
 * 51mazi + Azgaar 风格地图矢量图章库与手绘笔触/图形/文字渲染器。
 *
 * 直接复用两个 MIT 生态核心库：
 * - `perfect-freehand`：压感平滑自由画笔（与 51mazi MapDesign 同源）；
 * - `roughjs`：手绘羊皮卷/水墨风格几何图形、疆域框线、指向箭头（与 51mazi 同源）；
 * - 14 套原创矢量舆图图章（帝都/城堡/城镇/村落/宗门/宫殿/山脉/森林/湖泊/沙漠/港口/战场/龙巢/法阵），
 *   SVG 与 Canvas 2D 共享同一套几何绘制逻辑，保证画布渲染与 2× 高清 PNG 导出像素级一致。
 */

import getStroke from "perfect-freehand";
import rough from "roughjs";

import type {
  MapShapeType,
  MapStampKind,
  WorldMapAnnotation,
  WorldMapShapeAnnotation,
  WorldMapStampAnnotation,
  WorldMapStrokeAnnotation,
  WorldMapTextAnnotation,
} from "./world-map-client-types";

// ---------------------------------------------------------------------------
// 14 套矢量图章元数据（对齐 51mazi 资源面板并补全网文高频地标）
// ---------------------------------------------------------------------------

export interface MapStampMeta {
  readonly kind: MapStampKind;
  readonly label: string;
  readonly category: "settlement" | "terrain" | "fantasy";
  readonly defaultColor: string;
  /** 24x24 viewBox 下的 SVG path 集合（用于面板缩略图、SVG 画布层与 Canvas 2D 导出）。 */
  readonly strokes: readonly string[];
  readonly fills?: readonly string[];
}

export const MAP_STAMP_LIBRARY: readonly MapStampMeta[] = [
  {
    kind: "capital",
    label: "帝都/王城",
    category: "settlement",
    defaultColor: "#b45309",
    fills: ["M4 18 L5.5 9 L9.5 13 L12 6.5 L14.5 13 L18.5 9 L20 18 Z"],
    strokes: ["M4 18 L5.5 9 L9.5 13 L12 6.5 L14.5 13 L18.5 9 L20 18 Z", "M3.5 20.5 L20.5 20.5"],
  },
  {
    kind: "castle",
    label: "城堡/关隘",
    category: "settlement",
    defaultColor: "#57534e",
    fills: ["M4 20 V9 H7 V11 H9.5 V7 H14.5 V11 H17 V9 H20 V20 Z"],
    strokes: [
      "M4 20 V9 H7 V11 H9.5 V7 H14.5 V11 H17 V9 H20 V20 Z",
      "M10 20 V15 A2 2 0 0 1 14 15 V20",
      "M12 7 V3.5 L15.5 5 L12 6.2",
    ],
  },
  {
    kind: "palace",
    label: "宫殿/皇城",
    category: "settlement",
    defaultColor: "#b91c1c",
    fills: ["M3 12 Q12 5.5 21 12 L19.5 13.5 H4.5 Z"],
    strokes: [
      "M3 12 Q12 5.5 21 12 L19.5 13.5 H4.5 Z",
      "M6 13.5 V19.5 M10 13.5 V19.5 M14 13.5 V19.5 M18 13.5 V19.5",
      "M3.5 19.5 H20.5 M7 8.5 Q12 4.5 17 8.5",
    ],
  },
  {
    kind: "city",
    label: "城镇/都会",
    category: "settlement",
    defaultColor: "#334155",
    fills: ["M4 20 V11 L8 8 L12 11 V20 Z", "M12 20 V7 L16.5 4.5 L20 7 V20 Z"],
    strokes: [
      "M4 20 V11 L8 8 L12 11 V20 Z",
      "M12 20 V7 L16.5 4.5 L20 7 V20 Z",
      "M7 15 H9 M15 11 H17 M15 15 H17",
    ],
  },
  {
    kind: "village",
    label: "村落/驿站",
    category: "settlement",
    defaultColor: "#78716c",
    fills: ["M4.5 19.5 V13 L9 9.5 L13.5 13 V19.5 Z"],
    strokes: [
      "M4.5 19.5 V13 L9 9.5 L13.5 13 V19.5 Z",
      "M14 19.5 V15 L17 12.5 L20 15 V19.5 Z",
      "M8 19.5 V16 H10 V19.5",
    ],
  },
  {
    kind: "sect",
    label: "宗门/道观",
    category: "fantasy",
    defaultColor: "#6d28d9",
    fills: ["M4 13 Q12 7.5 20 13 Z", "M6.5 9.5 Q12 5 17.5 9.5 Z"],
    strokes: [
      "M4 13 Q12 7.5 20 13 Z",
      "M6.5 9.5 Q12 5 17.5 9.5 Z",
      "M7.5 13 V19.5 M16.5 13 V19.5 M5 19.5 H19 M12 3.5 V6",
    ],
  },
  {
    kind: "mountain",
    label: "山脉/峰峦",
    category: "terrain",
    defaultColor: "#785a3a",
    fills: ["M2.5 19.5 L9.5 6.5 L14.5 15 L17.5 10.5 L22 19.5 Z"],
    strokes: [
      "M2.5 19.5 L9.5 6.5 L14.5 15 L17.5 10.5 L22 19.5",
      "M9.5 6.5 L10.5 11.5 L8 14.5",
      "M7.2 10.8 L9.5 9.5 L11.5 11",
    ],
  },
  {
    kind: "forest",
    label: "林海/古木",
    category: "terrain",
    defaultColor: "#2f6b47",
    fills: [
      "M8.5 4.5 L4.5 12 H7 L4 17 H13 L10 12 H12.5 Z",
      "M16.5 7.5 L13.5 13.5 H15.5 L13 17.5 H20 L17.5 13.5 H19.5 Z",
    ],
    strokes: [
      "M8.5 4.5 L4.5 12 H7 L4 17 H13 L10 12 H12.5 Z",
      "M8.5 17 V20.5 M16.5 17.5 V20.5",
      "M16.5 7.5 L13.5 13.5 H15.5 L13 17.5 H20 L17.5 13.5 H19.5 Z",
    ],
  },
  {
    kind: "lake",
    label: "湖泊/灵泉",
    category: "terrain",
    defaultColor: "#0369a1",
    fills: ["M4 13.5 C4 9.5 9 8 13.5 9.5 C17.5 8 20.5 10.5 20 14 C19.5 17.5 14 18.5 9.5 17.5 C5.5 17 4 15.5 4 13.5 Z"],
    strokes: [
      "M4 13.5 C4 9.5 9 8 13.5 9.5 C17.5 8 20.5 10.5 20 14 C19.5 17.5 14 18.5 9.5 17.5 C5.5 17 4 15.5 4 13.5 Z",
      "M7.5 13 Q9.5 11.8 11.5 13 T15.5 13",
      "M9 15.5 Q11 14.5 13 15.5",
    ],
  },
  {
    kind: "desert",
    label: "大漠/戈壁",
    category: "terrain",
    defaultColor: "#b45309",
    fills: ["M2.5 18 Q8 11 13.5 15 Q17.5 12.5 21.5 18 Z"],
    strokes: [
      "M2.5 18 Q8 11 13.5 15 Q17.5 12.5 21.5 18",
      "M5 18 Q10.5 15 16 18",
      "M17 7.5 A2 2 0 1 0 17.01 7.5",
    ],
  },
  {
    kind: "port",
    label: "港口/渡口",
    category: "settlement",
    defaultColor: "#0e7490",
    strokes: [
      "M12 4.5 V18.5",
      "M8.5 8.5 H15.5",
      "M6 14.5 A6 6 0 0 0 18 14.5",
      "M12 4.5 A1.5 1.5 0 1 0 12.01 4.5",
    ],
  },
  {
    kind: "battlefield",
    label: "古战场/险地",
    category: "fantasy",
    defaultColor: "#991b1b",
    strokes: [
      "M5 19 L18 6 M15.5 5.5 L18.5 8.5 M6 15.5 L8.5 18",
      "M19 19 L6 6 M8.5 5.5 L5.5 8.5 M18 15.5 L15.5 18",
    ],
  },
  {
    kind: "dragon",
    label: "禁地/兽巢",
    category: "fantasy",
    defaultColor: "#7f1d1d",
    fills: ["M5 19 Q12 6 19 19 Q15 16.5 12 19 Q9 16.5 5 19 Z"],
    strokes: [
      "M5 19 Q12 6 19 19",
      "M9 19 Q12 12.5 15 19",
      "M12 4.5 L10 8.5 L14 8.5 Z",
    ],
  },
  {
    kind: "portal",
    label: "传送阵/秘境",
    category: "fantasy",
    defaultColor: "#0891b2",
    strokes: [
      "M12 3.5 A8.5 8.5 0 1 0 12.01 3.5",
      "M12 6.5 L17 15.5 H7 Z",
      "M12 17.5 L7 8.5 H17 Z",
    ],
  },
];

export const MAP_STAMP_BY_KIND: Readonly<Record<MapStampKind, MapStampMeta>> = Object.fromEntries(
  MAP_STAMP_LIBRARY.map((item) => [item.kind, item]),
) as Record<MapStampKind, MapStampMeta>;

export const MAP_SHAPE_META: Readonly<Record<MapShapeType, { readonly label: string }>> = {
  line: { label: "手绘直线" },
  arrow: { label: "行军箭头" },
  rect: { label: "疆域方框" },
  ellipse: { label: "势力圈域" },
  polygon: { label: "自由多边形" },
};

// ---------------------------------------------------------------------------
// perfect-freehand 压感笔触转 SVG Path / Canvas Path2D
// ---------------------------------------------------------------------------

/** 将 `perfect-freehand` 输出的轮廓点转为闭合光滑二次贝塞尔 SVG 路径。 */
export function freehandPointsToSvgPath(outline: number[][]): string {
  if (outline.length === 0) return "";
  if (outline.length === 1) {
    const [x, y] = outline[0]!;
    return `M ${x.toFixed(1)} ${y.toFixed(1)} Z`;
  }
  const d: string[] = [];
  const first = outline[0]!;
  d.push(`M ${first[0]!.toFixed(1)} ${first[1]!.toFixed(1)}`);
  for (let i = 0; i < outline.length; i += 1) {
    const curr = outline[i]!;
    const next = outline[(i + 1) % outline.length]!;
    const midX = (curr[0]! + next[0]!) / 2;
    const midY = (curr[1]! + next[1]!) / 2;
    d.push(`Q ${curr[0]!.toFixed(1)} ${curr[1]!.toFixed(1)} ${midX.toFixed(1)} ${midY.toFixed(1)}`);
  }
  d.push("Z");
  return d.join(" ");
}

export function buildStrokeSvgPath(stroke: Pick<WorldMapStrokeAnnotation, "points" | "size" | "tool">): string {
  const isHighlighter = stroke.tool === "highlighter";
  const outline = getStroke(stroke.points as number[][], {
    size: stroke.size,
    thinning: isHighlighter ? 0.12 : 0.55,
    smoothing: 0.55,
    streamline: 0.5,
    easing: (t) => t,
    simulatePressure: true,
    start: { taper: isHighlighter ? 0 : stroke.size * 0.6, cap: true },
    end: { taper: isHighlighter ? 0 : stroke.size * 0.8, cap: true },
  });
  return freehandPointsToSvgPath(outline);
}

// ---------------------------------------------------------------------------
// 统一 Canvas 2D 渲染（同时供预览叠层与 2× 高清 PNG 导出使用）
// ---------------------------------------------------------------------------

function drawRoughShapeToCanvas(
  ctx: CanvasRenderingContext2D,
  shape: WorldMapShapeAnnotation,
  rc: ReturnType<typeof rough.canvas>,
) {
  ctx.save();
  ctx.globalAlpha = shape.opacity;
  const opts = {
    stroke: shape.color,
    strokeWidth: shape.strokeWidth,
    roughness: shape.roughness,
    seed: shape.seed,
    fill: shape.fillColor || undefined,
    fillStyle: "hachure" as const,
    fillWeight: Math.max(0.8, shape.strokeWidth * 0.4),
    hachureGap: 7,
  };
  const x1 = shape.x;
  const y1 = shape.y;
  const x2 = shape.x + shape.width;
  const y2 = shape.y + shape.height;

  switch (shape.shapeType) {
    case "rect": {
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      rc.rectangle(rx, ry, Math.abs(shape.width), Math.abs(shape.height), opts);
      break;
    }
    case "ellipse": {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      rc.ellipse(cx, cy, Math.max(4, Math.abs(shape.width)), Math.max(4, Math.abs(shape.height)), opts);
      break;
    }
    case "line": {
      rc.line(x1, y1, x2, y2, opts);
      break;
    }
    case "arrow": {
      rc.line(x1, y1, x2, y2, opts);
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(12, shape.strokeWidth * 5);
      const a1 = angle - Math.PI / 6;
      const a2 = angle + Math.PI / 6;
      rc.line(x2, y2, x2 - Math.cos(a1) * headLen, y2 - Math.sin(a1) * headLen, opts);
      rc.line(x2, y2, x2 - Math.cos(a2) * headLen, y2 - Math.sin(a2) * headLen, opts);
      break;
    }
    case "polygon": {
      if (shape.points && shape.points.length >= 3) {
        rc.polygon(shape.points as [number, number][], opts);
      } else {
        rc.rectangle(Math.min(x1, x2), Math.min(y1, y2), Math.abs(shape.width), Math.abs(shape.height), opts);
      }
      break;
    }
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// 铜版画地形图章（自 fantasy-map-renderer 的山峰/松林画法提炼）：
// 几何统一输出 SVG path 字符串，SVG 图层（TerrainLayer）与 Canvas 2D（Path2D）共用同一份几何。
// 所有坐标以「底边中心」为锚点，保证按 baseY 排序后近大远小、前后遮挡正确。
// ---------------------------------------------------------------------------

/** 铜版画图章 SVG 几何：受光面（遮挡背景）、背阴面、排线、轮廓与山脊/细节线。 */
export interface EngravedStampPaths {
  /** 受光面填充（用纸色/底色遮挡后方元素）。 */
  readonly light: string;
  /** 背阴面填充（低透明度墨色）。 */
  readonly shade: string;
  /** 背阴面排线（细线描边）。 */
  readonly hatch: string;
  /** 主轮廓（粗线描边）。 */
  readonly outline: string;
  /** 山脊、树干、城门等细节线（中线描边）。 */
  readonly detail: string;
}

const f1 = (n: number) => n.toFixed(1);

/** 铜版画山峰：左侧受光、右侧背阴面 + 3 道排线 + 山脊线。`size` 约为山高 1.3 倍。 */
export function buildEngravedMountainPaths(x: number, y: number, size: number): EngravedStampPaths {
  const hw = size * 0.92;
  const h = size * 0.76;
  const light = [
    `M ${f1(x - hw)} ${f1(y)}`,
    `Q ${f1(x - hw * 0.38)} ${f1(y - h * 0.38)} ${f1(x)} ${f1(y - h)}`,
    `Q ${f1(x + hw * 0.38)} ${f1(y - h * 0.36)} ${f1(x + hw)} ${f1(y)}`,
    `Q ${f1(x)} ${f1(y + h * 0.06)} ${f1(x - hw)} ${f1(y)} Z`,
  ].join(" ");
  const shade = [
    `M ${f1(x)} ${f1(y - h)}`,
    `L ${f1(x + hw)} ${f1(y)}`,
    `Q ${f1(x + hw * 0.35)} ${f1(y + h * 0.08)} ${f1(x)} ${f1(y + h * 0.02)}`,
    `Q ${f1(x + hw * 0.14)} ${f1(y - h * 0.48)} ${f1(x)} ${f1(y - h)} Z`,
  ].join(" ");
  const hatch: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const t = i / 4;
    hatch.push(
      `M ${f1(x + hw * t * 0.18)} ${f1(y - h * (1 - t * 0.82))} L ${f1(x + hw * (0.28 + t * 0.58))} ${f1(y - h * (0.72 - t * 0.7))}`,
    );
  }
  const outline = `M ${f1(x - hw)} ${f1(y)} Q ${f1(x - hw * 0.38)} ${f1(y - h * 0.38)} ${f1(x)} ${f1(y - h)} Q ${f1(x + hw * 0.38)} ${f1(y - h * 0.36)} ${f1(x + hw)} ${f1(y)}`;
  const detail = `M ${f1(x)} ${f1(y - h)} Q ${f1(x + hw * 0.1)} ${f1(y - h * 0.48)} ${f1(x - hw * 0.06)} ${f1(y - h * 0.06)}`;
  return { light, shade, hatch: hatch.join(" "), outline, detail };
}

/** 铜版画丘陵：低矮圆丘，右侧背阴 + 2 道短排线。 */
export function buildEngravedHillPaths(x: number, y: number, size: number): EngravedStampPaths {
  const hw = size * 0.9;
  const h = size * 0.36;
  const outline = `M ${f1(x - hw)} ${f1(y)} Q ${f1(x)} ${f1(y - h * 2)} ${f1(x + hw)} ${f1(y)}`;
  const light = `${outline} Q ${f1(x)} ${f1(y + h * 0.12)} ${f1(x - hw)} ${f1(y)} Z`;
  const shade = `M ${f1(x)} ${f1(y - h)} Q ${f1(x + hw * 0.55)} ${f1(y - h * 0.95)} ${f1(x + hw)} ${f1(y)} Q ${f1(x + hw * 0.4)} ${f1(y + h * 0.08)} ${f1(x + hw * 0.08)} ${f1(y)} Q ${f1(x + hw * 0.18)} ${f1(y - h * 0.5)} ${f1(x)} ${f1(y - h)} Z`;
  const hatch = [
    `M ${f1(x + hw * 0.3)} ${f1(y - h * 0.72)} L ${f1(x + hw * 0.62)} ${f1(y - h * 0.18)}`,
    `M ${f1(x + hw * 0.55)} ${f1(y - h * 0.58)} L ${f1(x + hw * 0.8)} ${f1(y - h * 0.12)}`,
  ].join(" ");
  const detail = `M ${f1(x - hw * 0.12)} ${f1(y - h * 0.9)} Q ${f1(x + hw * 0.02)} ${f1(y - h * 0.5)} ${f1(x - hw * 0.05)} ${f1(y - h * 0.1)}`;
  return { light, shade, hatch, outline, detail };
}

function engravedTreeCrown(cx: number, by: number, s: number): string {
  // 以树干底为锚点：原画法中心在 (0,0)，树干底在 +0.85s
  const oy = by - s * 0.85;
  return [
    `M ${f1(cx)} ${f1(oy - s * 1.45)}`,
    `L ${f1(cx - s * 0.7)} ${f1(oy - s * 0.35)}`,
    `L ${f1(cx - s * 0.36)} ${f1(oy - s * 0.35)}`,
    `L ${f1(cx - s * 0.85)} ${f1(oy + s * 0.45)}`,
    `L ${f1(cx + s * 0.85)} ${f1(oy + s * 0.45)}`,
    `L ${f1(cx + s * 0.36)} ${f1(oy - s * 0.35)}`,
    `L ${f1(cx + s * 0.7)} ${f1(oy - s * 0.35)} Z`,
  ].join(" ");
}

/** 铜版画林木集群：后排两株 + 前排一株小松，右半冠排线。`scale` 0.7..1.45。 */
export function buildEngravedForestPaths(x: number, y: number, scale: number): EngravedStampPaths {
  const s = 6.5 * scale;
  const trees: Array<readonly [number, number, number]> = [
    [x - s * 0.95, y - s * 0.38, s * 0.86],
    [x + s * 1.0, y - s * 0.32, s * 0.92],
    [x, y, s],
  ];
  const crowns = trees.map(([cx, by, ts]) => engravedTreeCrown(cx, by, ts)).join(" ");
  const trunks = trees
    .map(([cx, by, ts]) => `M ${f1(cx)} ${f1(by - ts * 0.4)} L ${f1(cx)} ${f1(by)}`)
    .join(" ");
  const shade = trees
    .map(([cx, by, ts]) => {
      const oy = by - ts * 0.85;
      return `M ${f1(cx)} ${f1(oy - ts * 1.45)} L ${f1(cx + ts * 0.7)} ${f1(oy - ts * 0.35)} L ${f1(cx + ts * 0.36)} ${f1(oy - ts * 0.35)} L ${f1(cx + ts * 0.85)} ${f1(oy + ts * 0.45)} L ${f1(cx)} ${f1(oy + ts * 0.45)} Z`;
    })
    .join(" ");
  const hatch = trees
    .map(([cx, by, ts]) => {
      const oy = by - ts * 0.85;
      return `M ${f1(cx + ts * 0.15)} ${f1(oy - ts * 0.05)} L ${f1(cx + ts * 0.55)} ${f1(oy + ts * 0.32)}`;
    })
    .join(" ");
  return { light: crowns, shade, hatch, outline: crowns, detail: trunks };
}

/** 铜版画城堡：双塔城墙 + 拱门 + 旗帜，右塔背阴。 */
export function buildEngravedCastlePaths(x: number, y: number, size: number): EngravedStampPaths {
  const w = size;
  const left = x - w * 0.5;
  const right = x + w * 0.5;
  const top = y - w * 0.5;
  const towerTop = y - w * 0.78;
  const outline = [
    `M ${f1(left)} ${f1(y)} V ${f1(towerTop)} H ${f1(left + w * 0.22)} V ${f1(top)}`,
    `H ${f1(right - w * 0.22)} V ${f1(towerTop)} H ${f1(right)} V ${f1(y)} Z`,
  ].join(" ");
  const shade = `M ${f1(right - w * 0.22)} ${f1(y)} V ${f1(towerTop)} H ${f1(right)} V ${f1(y)} Z`;
  const hatch = [
    `M ${f1(left + w * 0.3)} ${f1(top + w * 0.12)} H ${f1(left + w * 0.38)}`,
    `M ${f1(right - w * 0.38)} ${f1(top + w * 0.12)} H ${f1(right - w * 0.3)}`,
  ].join(" ");
  const detail = [
    `M ${f1(x - w * 0.1)} ${f1(y)} V ${f1(y - w * 0.18)} Q ${f1(x)} ${f1(y - w * 0.3)} ${f1(x + w * 0.1)} ${f1(y - w * 0.18)} V ${f1(y)}`,
    `M ${f1(x)} ${f1(top)} V ${f1(top - w * 0.32)} L ${f1(x + w * 0.16)} ${f1(top - w * 0.25)} L ${f1(x)} ${f1(top - w * 0.18)}`,
  ].join(" ");
  return { light: outline, shade, hatch, outline, detail };
}

export interface EngravedInkStyle {
  /** 墨线颜色。 */
  readonly ink: string;
  /** 受光面底色（遮挡后方元素）。 */
  readonly light: string;
  /** 背阴面透明度（相对墨色），默认 0.26。 */
  readonly shadeAlpha?: number;
  /** 线宽倍率，默认 1。 */
  readonly weight?: number;
}

function strokeEngravedPaths(ctx: CanvasRenderingContext2D, paths: EngravedStampPaths, style: EngravedInkStyle) {
  if (typeof Path2D === "undefined") return;
  const weight = style.weight ?? 1;
  const baseAlpha = ctx.globalAlpha;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.fillStyle = style.light;
  ctx.fill(new Path2D(paths.light));
  ctx.fillStyle = style.ink;
  ctx.globalAlpha = baseAlpha * (style.shadeAlpha ?? 0.26);
  ctx.fill(new Path2D(paths.shade));
  ctx.globalAlpha = baseAlpha;
  ctx.strokeStyle = style.ink;
  ctx.lineWidth = 0.7 * weight;
  ctx.stroke(new Path2D(paths.hatch));
  ctx.lineWidth = 1.15 * weight;
  ctx.stroke(new Path2D(paths.outline));
  ctx.lineWidth = 0.9 * weight;
  ctx.stroke(new Path2D(paths.detail));
  ctx.restore();
}

/** Canvas 绘制铜版画山峰（底边中心锚点）。 */
export function drawEngravedMountainStamp(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, style: EngravedInkStyle) {
  strokeEngravedPaths(ctx, buildEngravedMountainPaths(x, y, size), style);
}

/** Canvas 绘制铜版画丘陵（底边中心锚点）。 */
export function drawEngravedHillStamp(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, style: EngravedInkStyle) {
  strokeEngravedPaths(ctx, buildEngravedHillPaths(x, y, size), style);
}

/** Canvas 绘制铜版画林木集群（底边中心锚点）。 */
export function drawEngravedForestStamp(ctx: CanvasRenderingContext2D, x: number, y: number, scale: number, style: EngravedInkStyle) {
  strokeEngravedPaths(ctx, buildEngravedForestPaths(x, y, scale), { ...style, shadeAlpha: style.shadeAlpha ?? 0.32 });
}

/** Canvas 绘制铜版画城堡（底边中心锚点）。 */
export function drawEngravedCastleStamp(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, style: EngravedInkStyle) {
  strokeEngravedPaths(ctx, buildEngravedCastlePaths(x, y, size), style);
}

function drawStampToCanvas(ctx: CanvasRenderingContext2D, stamp: WorldMapStampAnnotation, isDark: boolean) {
  const meta = MAP_STAMP_BY_KIND[stamp.stampKind];
  if (!meta) return;
  const color = stamp.color || meta.defaultColor;
  const baseSize = 36 * stamp.scale;
  const scaleFactor = baseSize / 24;

  ctx.save();
  ctx.globalAlpha = stamp.opacity;
  ctx.translate(stamp.x, stamp.y);
  if (stamp.rotation) {
    ctx.rotate((stamp.rotation * Math.PI) / 180);
  }

  const engravedLight = isDark ? "rgba(15, 23, 42, 0.55)" : "rgba(255, 251, 240, 0.85)";
  if (stamp.stampKind === "mountain") {
    // 铜版画山峰：底边落在图章框下沿附近，保持与原 24 视框图章同等视觉重心
    drawEngravedMountainStamp(ctx, 0, baseSize * 0.36, baseSize * 0.62, { ink: color, light: engravedLight });
  } else if (stamp.stampKind === "forest") {
    drawEngravedForestStamp(ctx, 0, baseSize * 0.36, baseSize / 22, { ink: color, light: engravedLight });
  } else if (stamp.stampKind === "castle") {
    drawEngravedCastleStamp(ctx, 0, baseSize * 0.38, baseSize * 0.72, { ink: color, light: engravedLight });
  } else {
    drawVectorStampGlyph(ctx, meta, color, stamp.opacity, scaleFactor);
  }

  if (stamp.label) {
    ctx.font = `600 ${Math.round(12 * Math.max(0.85, Math.min(1.4, stamp.scale)))}px "Noto Serif SC", "Songti SC", serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const textY = baseSize * 0.52 + 3;
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = isDark ? "rgba(15, 23, 42, 0.85)" : "rgba(255, 251, 240, 0.9)";
    ctx.strokeText(stamp.label, 0, textY);
    ctx.fillStyle = isDark ? "#f1e8d6" : "#2c2218";
    ctx.fillText(stamp.label, 0, textY);
  }
  ctx.restore();
}

/** 24×24 视框矢量图章（非铜版画类图章的通用画法）。 */
function drawVectorStampGlyph(
  ctx: CanvasRenderingContext2D,
  meta: MapStampMeta,
  color: string,
  opacity: number,
  scaleFactor: number,
) {
  // 轻微舆图投影底晕，让图章压在复杂地形上仍然一眼清晰
  ctx.save();
  ctx.scale(scaleFactor, scaleFactor);
  ctx.translate(-12, -12);

  if (typeof Path2D !== "undefined") {
    if (meta.fills) {
      ctx.fillStyle = color;
      ctx.globalAlpha = opacity * 0.24;
      for (const pathStr of meta.fills) {
        ctx.fill(new Path2D(pathStr));
      }
    }
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.65;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const pathStr of meta.strokes) {
      ctx.stroke(new Path2D(pathStr));
    }
  }
  ctx.restore();
}

function drawTextToCanvas(ctx: CanvasRenderingContext2D, item: WorldMapTextAnnotation, isDark: boolean) {
  ctx.save();
  ctx.globalAlpha = item.opacity;
  const fontFamily = item.style === "sans"
    ? `"Geist Variable", "PingFang SC", sans-serif`
    : `"Noto Serif SC", "ZCOOL XiaoWei", "Songti SC", Georgia, serif`;
  const italic = item.italic ? "italic " : "";
  const weight = item.style === "banner" ? "700 " : "600 ";
  ctx.font = `${italic}${weight}${item.fontSize}px ${fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // 手动字距排印（大洲名/海域名的舆图高级感）
  const chars = Array.from(item.text);
  const gap = item.letterSpacing ?? 0;
  const charWidths = chars.map((ch) => ctx.measureText(ch).width);
  const totalWidth = charWidths.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * gap;

  if (item.style === "banner") {
    const padX = 16;
    const padY = 8;
    const bx = item.x - totalWidth / 2 - padX;
    const by = item.y - item.fontSize / 2 - padY;
    const bw = totalWidth + padX * 2;
    const bh = item.fontSize + padY * 2;
    ctx.fillStyle = isDark ? "rgba(28, 25, 20, 0.82)" : "rgba(248, 241, 224, 0.9)";
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 4);
    ctx.fill();
    ctx.stroke();
  }

  let cursorX = item.x - totalWidth / 2;
  ctx.lineWidth = Math.max(2.5, item.fontSize * 0.14);
  ctx.strokeStyle = isDark ? "rgba(15, 23, 42, 0.78)" : "rgba(255, 251, 240, 0.88)";
  ctx.fillStyle = item.color;

  chars.forEach((ch, idx) => {
    const cw = charWidths[idx]!;
    const cx = cursorX + cw / 2;
    ctx.strokeText(ch, cx, item.y);
    ctx.fillText(ch, cx, item.y);
    cursorX += cw + gap;
  });
  ctx.restore();
}

export function drawAnnotationsToCanvas(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  annotations: readonly WorldMapAnnotation[],
  isDark: boolean,
) {
  if (annotations.length === 0) return;
  const rc = rough.canvas(canvas);

  for (const item of annotations) {
    if (item.kind === "stroke") {
      const pathStr = buildStrokeSvgPath(item);
      if (!pathStr || typeof Path2D === "undefined") continue;
      ctx.save();
      ctx.globalAlpha = item.tool === "highlighter" ? item.opacity * 0.42 : item.opacity;
      ctx.fillStyle = item.color;
      ctx.fill(new Path2D(pathStr));
      ctx.restore();
    } else if (item.kind === "shape") {
      drawRoughShapeToCanvas(ctx, item, rc);
    } else if (item.kind === "stamp") {
      drawStampToCanvas(ctx, item, isDark);
    } else if (item.kind === "text") {
      drawTextToCanvas(ctx, item, isDark);
    }
  }
}

/** 计算标注元素的近似中心与外接框（用于橡皮擦命中、选择与拖拽）。 */
export function getAnnotationBounds(item: WorldMapAnnotation): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} {
  if (item.kind === "stroke") {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of item.points) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[1] < minY) minY = pt[1];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] > maxY) maxY = pt[1];
    }
    const pad = Math.max(8, item.size / 2);
    return {
      x: minX - pad,
      y: minY - pad,
      width: Math.max(16, maxX - minX + pad * 2),
      height: Math.max(16, maxY - minY + pad * 2),
    };
  }
  if (item.kind === "shape") {
    const x1 = Math.min(item.x, item.x + item.width);
    const y1 = Math.min(item.y, item.y + item.height);
    return {
      x: x1 - 6,
      y: y1 - 6,
      width: Math.max(18, Math.abs(item.width) + 12),
      height: Math.max(18, Math.abs(item.height) + 12),
    };
  }
  if (item.kind === "stamp") {
    const s = 38 * item.scale;
    return { x: item.x - s / 2, y: item.y - s / 2, width: s, height: s + (item.label ? 18 : 0) };
  }
  const w = Math.max(48, item.text.length * (item.fontSize * 0.95 + item.letterSpacing));
  const h = item.fontSize + 18;
  return { x: item.x - w / 2, y: item.y - h / 2, width: w, height: h };
}

/** 命中测试：从顶层向下返回点中的标注 id。 */
export function hitTestAnnotation(
  annotations: readonly WorldMapAnnotation[],
  wx: number,
  wy: number,
  radius = 12,
): WorldMapAnnotation | undefined {
  for (let i = annotations.length - 1; i >= 0; i -= 1) {
    const item = annotations[i]!;
    if (item.kind === "stroke") {
      const thresh = Math.max(radius, item.size * 0.65);
      for (const pt of item.points) {
        if (Math.hypot(pt[0] - wx, pt[1] - wy) <= thresh) return item;
      }
      continue;
    }
    const b = getAnnotationBounds(item);
    if (wx >= b.x - radius && wx <= b.x + b.width + radius && wy >= b.y - radius && wy <= b.y + b.height + radius) {
      return item;
    }
  }
  return undefined;
}
