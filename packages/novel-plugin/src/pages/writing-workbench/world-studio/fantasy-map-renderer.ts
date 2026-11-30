/**
 * 高品质架空大陆 Canvas 渲染器（学习并复用 Azgaar Fantasy Map Generator 渲染管线 + d3-contour）。
 *
 * 彻底替代早期 140×74 格子 fillRect 马赛克，实现：
 * 1. 逐像素连续高度场 + 西北 315° 斜射光 Directional Hillshading（真实地形起伏立体浮雕）；
 * 2. d3-contour 提取光滑矢量海岸线、多层近海浅滩带（Coastal Bands）与陆地等高线；
 * 3. Azgaar 风格海岸波纹短线（Coastal Waves）与柔和羊皮纸/宣纸纤维噪点肌理；
 * 4. 渐宽二次贝塞尔河流（源头细、入海宽、带浅岸高光）；
 * 5. 古舆图矢量群山与松林符号（带背阴面阴影线条，非简单 `/\` 折线）；
 * 6. 仅限陆地柔边融合的势力 Voronoi 疆域着色 + 国境虚线；
 * 7. 四角古卷框线、经典八向罗盘玫瑰与右下比例尺条。
 */

import { contours } from "d3-contour";

import {
  type FactionTerritorySeed,
  type FantasyTerrainField,
} from "../../../engine/world-map/fantasy-terrain";
import type { WorldMapVisualStyle } from "./world-map-client-types";

export interface FantasyPalette {
  readonly deepSea: readonly [number, number, number];
  readonly midSea: readonly [number, number, number];
  readonly shallowSea: readonly [number, number, number];
  readonly beach: readonly [number, number, number];
  readonly lowland: readonly [number, number, number];
  readonly forest: readonly [number, number, number];
  readonly highland: readonly [number, number, number];
  readonly mountain: readonly [number, number, number];
  readonly snow: readonly [number, number, number];
  readonly coastStroke: string;
  readonly coastalBandStroke: string;
  readonly waveStroke: string;
  readonly contourStroke: string;
  readonly riverStroke: string;
  readonly riverHighlight: string;
  readonly hillShadeStrength: number;
  readonly mountainStroke: string;
  readonly mountainShade: string;
  readonly treeStroke: string;
  readonly treeFill: string;
  readonly frameStroke: string;
  readonly compassStroke: string;
  readonly compassFill: string;
  readonly gridStroke: string;
  readonly grainAlpha: number;
}

export function getFantasyPalette(style: WorldMapVisualStyle, colorMode: "light" | "dark"): FantasyPalette {
  if (style === "parchment") {
    return colorMode === "dark"
      ? {
          deepSea: [24, 28, 32],
          midSea: [32, 37, 42],
          shallowSea: [46, 52, 56],
          beach: [76, 65, 48],
          lowland: [68, 59, 44],
          forest: [53, 61, 45],
          highland: [82, 68, 49],
          mountain: [98, 84, 65],
          snow: [148, 138, 122],
          coastStroke: "rgba(222, 195, 146, 0.72)",
          coastalBandStroke: "rgba(182, 160, 122, 0.16)",
          waveStroke: "rgba(196, 178, 142, 0.18)",
          contourStroke: "rgba(218, 190, 142, 0.12)",
          riverStroke: "rgba(118, 168, 196, 0.72)",
          riverHighlight: "rgba(192, 224, 240, 0.25)",
          hillShadeStrength: 0.34,
          mountainStroke: "rgba(224, 200, 158, 0.58)",
          mountainShade: "rgba(18, 14, 10, 0.36)",
          treeStroke: "rgba(146, 172, 126, 0.42)",
          treeFill: "rgba(42, 54, 36, 0.42)",
          frameStroke: "rgba(214, 184, 132, 0.42)",
          compassStroke: "rgba(222, 194, 142, 0.62)",
          compassFill: "rgba(222, 194, 142, 0.22)",
          gridStroke: "rgba(214, 184, 132, 0.09)",
          grainAlpha: 14,
        }
      : {
          deepSea: [189, 202, 198],
          midSea: [204, 213, 206],
          shallowSea: [222, 224, 211],
          beach: [241, 228, 198],
          lowland: [236, 223, 191],
          forest: [208, 212, 176],
          highland: [220, 201, 163],
          mountain: [193, 171, 136],
          snow: [238, 233, 222],
          coastStroke: "rgba(92, 64, 36, 0.78)",
          coastalBandStroke: "rgba(104, 84, 58, 0.18)",
          waveStroke: "rgba(112, 92, 68, 0.22)",
          contourStroke: "rgba(122, 90, 52, 0.14)",
          riverStroke: "rgba(68, 120, 148, 0.78)",
          riverHighlight: "rgba(255, 250, 238, 0.45)",
          hillShadeStrength: 0.26,
          mountainStroke: "rgba(96, 68, 40, 0.62)",
          mountainShade: "rgba(86, 58, 32, 0.24)",
          treeStroke: "rgba(74, 98, 62, 0.52)",
          treeFill: "rgba(154, 170, 126, 0.45)",
          frameStroke: "rgba(116, 84, 48, 0.45)",
          compassStroke: "rgba(102, 72, 40, 0.68)",
          compassFill: "rgba(120, 86, 48, 0.22)",
          gridStroke: "rgba(116, 84, 48, 0.1)",
          grainAlpha: 10,
        };
  }

  if (style === "ink") {
    return colorMode === "dark"
      ? {
          deepSea: [17, 20, 24],
          midSea: [22, 26, 32],
          shallowSea: [32, 37, 45],
          beach: [52, 57, 66],
          lowland: [44, 49, 57],
          forest: [39, 50, 48],
          highland: [58, 63, 73],
          mountain: [76, 82, 94],
          snow: [128, 136, 148],
          coastStroke: "rgba(218, 226, 236, 0.62)",
          coastalBandStroke: "rgba(196, 208, 224, 0.13)",
          waveStroke: "rgba(190, 204, 220, 0.16)",
          contourStroke: "rgba(216, 224, 236, 0.11)",
          riverStroke: "rgba(148, 186, 212, 0.62)",
          riverHighlight: "rgba(226, 238, 248, 0.2)",
          hillShadeStrength: 0.36,
          mountainStroke: "rgba(224, 230, 240, 0.55)",
          mountainShade: "rgba(10, 12, 16, 0.42)",
          treeStroke: "rgba(148, 176, 164, 0.42)",
          treeFill: "rgba(32, 44, 42, 0.42)",
          frameStroke: "rgba(203, 213, 225, 0.32)",
          compassStroke: "rgba(216, 224, 236, 0.56)",
          compassFill: "rgba(203, 213, 225, 0.18)",
          gridStroke: "rgba(203, 213, 225, 0.07)",
          grainAlpha: 11,
        }
      : {
          deepSea: [220, 225, 228],
          midSea: [229, 233, 236],
          shallowSea: [238, 241, 243],
          beach: [248, 248, 246],
          lowland: [243, 244, 240],
          forest: [224, 232, 225],
          highland: [224, 226, 224],
          mountain: [194, 198, 202],
          snow: [246, 248, 250],
          coastStroke: "rgba(38, 46, 56, 0.72)",
          coastalBandStroke: "rgba(56, 68, 82, 0.14)",
          waveStroke: "rgba(72, 86, 100, 0.18)",
          contourStroke: "rgba(56, 68, 82, 0.12)",
          riverStroke: "rgba(86, 124, 148, 0.68)",
          riverHighlight: "rgba(255, 255, 255, 0.5)",
          hillShadeStrength: 0.28,
          mountainStroke: "rgba(42, 50, 62, 0.58)",
          mountainShade: "rgba(36, 44, 54, 0.2)",
          treeStroke: "rgba(62, 88, 76, 0.48)",
          treeFill: "rgba(182, 198, 188, 0.42)",
          frameStroke: "rgba(48, 58, 70, 0.38)",
          compassStroke: "rgba(42, 52, 64, 0.62)",
          compassFill: "rgba(60, 72, 86, 0.18)",
          gridStroke: "rgba(48, 58, 70, 0.07)",
          grainAlpha: 8,
        };
  }

  // modern 现代地理舆图（自然海洋蓝 + 柔和自然地貌色）
  return colorMode === "dark"
    ? {
        deepSea: [14, 30, 52],
        midSea: [19, 42, 70],
        shallowSea: [28, 60, 94],
        beach: [62, 76, 66],
        lowland: [46, 69, 57],
        forest: [35, 62, 50],
        highland: [74, 78, 60],
        mountain: [96, 94, 86],
        snow: [164, 174, 186],
        coastStroke: "rgba(148, 197, 232, 0.55)",
        coastalBandStroke: "rgba(125, 186, 228, 0.14)",
        waveStroke: "rgba(148, 198, 236, 0.16)",
        contourStroke: "rgba(203, 213, 225, 0.1)",
        riverStroke: "rgba(96, 178, 228, 0.72)",
        riverHighlight: "rgba(186, 230, 253, 0.24)",
        hillShadeStrength: 0.34,
        mountainStroke: "rgba(206, 214, 224, 0.48)",
        mountainShade: "rgba(10, 18, 28, 0.38)",
        treeStroke: "rgba(110, 176, 138, 0.36)",
        treeFill: "rgba(28, 56, 42, 0.42)",
        frameStroke: "rgba(148, 163, 184, 0.28)",
        compassStroke: "rgba(186, 210, 236, 0.55)",
        compassFill: "rgba(148, 188, 226, 0.18)",
        gridStroke: "rgba(148, 163, 184, 0.09)",
        grainAlpha: 7,
      }
    : {
        deepSea: [164, 202, 226],
        midSea: [184, 216, 236],
        shallowSea: [206, 230, 244],
        beach: [238, 234, 212],
        lowland: [219, 231, 203],
        forest: [189, 212, 174],
        highland: [216, 206, 174],
        mountain: [188, 176, 156],
        snow: [242, 245, 248],
        coastStroke: "rgba(62, 102, 132, 0.72)",
        coastalBandStroke: "rgba(74, 128, 168, 0.18)",
        waveStroke: "rgba(82, 134, 172, 0.2)",
        contourStroke: "rgba(92, 102, 84, 0.13)",
        riverStroke: "rgba(56, 132, 184, 0.78)",
        riverHighlight: "rgba(255, 255, 255, 0.48)",
        hillShadeStrength: 0.26,
        mountainStroke: "rgba(92, 82, 68, 0.54)",
        mountainShade: "rgba(76, 68, 56, 0.2)",
        treeStroke: "rgba(66, 114, 72, 0.46)",
        treeFill: "rgba(136, 176, 126, 0.42)",
        frameStroke: "rgba(71, 85, 105, 0.32)",
        compassStroke: "rgba(51, 65, 85, 0.62)",
        compassFill: "rgba(71, 85, 105, 0.18)",
        gridStroke: "rgba(71, 85, 105, 0.08)",
        grainAlpha: 5,
      };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function lerpRgb(
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const k = Math.max(0, Math.min(1, t));
  return [
    c1[0] + (c2[0] - c1[0]) * k,
    c1[1] + (c2[1] - c1[1]) * k,
    c1[2] + (c2[2] - c1[2]) * k,
  ];
}

function parseHexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = parseInt(clean[0]! + clean[0]!, 16);
    const g = parseInt(clean[1]! + clean[1]!, 16);
    const b = parseInt(clean[2]! + clean[2]!, 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
  } else if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
  }
  return null;
}

/** 双线性采样高度场或湿度场（消除像素块锯齿的核心）。 */
function sampleBilinear(
  arr: Float32Array,
  cols: number,
  rows: number,
  nx: number,
  ny: number,
): number {
  const gx = Math.max(0, Math.min(cols - 1.0001, nx * (cols - 1)));
  const gy = Math.max(0, Math.min(rows - 1.0001, ny * (rows - 1)));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(cols - 1, x0 + 1);
  const y1 = Math.min(rows - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const v00 = arr[y0 * cols + x0]!;
  const v10 = arr[y0 * cols + x1]!;
  const v01 = arr[y1 * cols + x0]!;
  const v11 = arr[y1 * cols + x1]!;
  return lerp(lerp(v00, v10, fx), lerp(v01, v11, fx), fy);
}

/** 轻量确定性像素哈希，用于微妙宣纸/羊皮纸颗粒与森林散点。 */
function pixelNoise(x: number, y: number, seed: number): number {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

/** 绘制 `d3-contour` 生成的 GeoJSON MultiPolygon 到 Canvas。 */
function traceMultiPolygon(
  ctx: CanvasRenderingContext2D,
  coordinates: number[][][][],
  scaleX: number,
  scaleY: number,
) {
  ctx.beginPath();
  for (const polygon of coordinates) {
    for (const ring of polygon) {
      if (ring.length < 3) continue;
      for (let i = 0; i < ring.length; i += 1) {
        const pt = ring[i]!;
        const px = pt[0]! * scaleX;
        const py = pt[1]! * scaleY;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    }
  }
}

/** 绘制古舆图风八向罗盘玫瑰（参考 Azgaar / Wonderdraft 构图）。 */
export function drawCompassRose(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  strokeColor: string,
  fillColor: string,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = strokeColor;
  ctx.fillStyle = fillColor;
  ctx.lineWidth = 1.15;

  // 外双圆环 + 刻度
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.84, 0, Math.PI * 2);
  ctx.stroke();

  for (let i = 0; i < 16; i += 1) {
    const a = (i * Math.PI) / 8;
    const inner = i % 4 === 0 ? radius * 0.72 : radius * 0.84;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
    ctx.lineTo(Math.cos(a) * radius, Math.sin(a) * radius);
    ctx.stroke();
  }

  // 次四向短芒（NE / SE / SW / NW）
  for (let i = 0; i < 4; i += 1) {
    const a = Math.PI / 4 + (i * Math.PI) / 2;
    const tip = radius * 0.68;
    const base = radius * 0.16;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(a - 0.35) * base, Math.sin(a - 0.35) * base);
    ctx.lineTo(Math.cos(a) * tip, Math.sin(a) * tip);
    ctx.lineTo(Math.cos(a + 0.35) * base, Math.sin(a + 0.35) * base);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // 主四向星芒（N / E / S / W，半明半暗经典立体画法）
  for (let i = 0; i < 4; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 2;
    const tip = i === 0 ? radius * 1.12 : radius * 0.96;
    const side = radius * 0.2;
    // 左半（实填）
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(a - Math.PI / 4) * side, Math.sin(a - Math.PI / 4) * side);
    ctx.lineTo(Math.cos(a) * tip, Math.sin(a) * tip);
    ctx.closePath();
    ctx.fillStyle = strokeColor;
    ctx.fill();
    // 右半（描边）
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(a + Math.PI / 4) * side, Math.sin(a + Math.PI / 4) * side);
    ctx.lineTo(Math.cos(a) * tip, Math.sin(a) * tip);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    ctx.stroke();
  }

  // 中心圆点与北字
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.08, 0, Math.PI * 2);
  ctx.fillStyle = strokeColor;
  ctx.fill();

  ctx.font = `700 ${Math.round(radius * 0.34)}px "Noto Serif SC", Georgia, serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.fillStyle = strokeColor;
  ctx.fillText("N", 0, -radius * 1.18);
  ctx.restore();
}

/** 绘制古舆图双线装饰边框（四角回纹感细框）。 */
export function drawCartographicFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  strokeColor: string,
) {
  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(10, 10, width - 20, height - 20);
  ctx.lineWidth = 0.75;
  ctx.strokeRect(16, 16, width - 32, height - 32);

  // 经纬刻度短线沿边框内侧分布
  const tickStep = 100;
  ctx.lineWidth = 0.8;
  for (let x = tickStep; x < width - 20; x += tickStep) {
    ctx.beginPath();
    ctx.moveTo(x, 10);
    ctx.lineTo(x, 16);
    ctx.moveTo(x, height - 10);
    ctx.lineTo(x, height - 16);
    ctx.stroke();
  }
  for (let y = tickStep; y < height - 20; y += tickStep) {
    ctx.beginPath();
    ctx.moveTo(10, y);
    ctx.lineTo(16, y);
    ctx.moveTo(width - 10, y);
    ctx.lineTo(width - 16, y);
    ctx.stroke();
  }
  ctx.restore();
}

/** 绘制手绘立体山峰符号（含山脊明暗面，替代原始两笔折线）。 */
function drawCartographicMountain(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  strokeColor: string,
  shadeColor: string,
) {
  const halfW = size * 0.92;
  const h = size * 0.76;
  ctx.save();
  ctx.translate(x, y);

  // 东侧背阴面阴影填充
  ctx.beginPath();
  ctx.moveTo(0, -h);
  ctx.lineTo(halfW, 0);
  ctx.quadraticCurveTo(halfW * 0.35, h * 0.08, 0, h * 0.02);
  ctx.quadraticCurveTo(halfW * 0.14, -h * 0.48, 0, -h);
  ctx.closePath();
  ctx.fillStyle = shadeColor;
  ctx.fill();

  // 背阴面排线（传统铜版画排线感）
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 0.7;
  for (let i = 1; i <= 3; i += 1) {
    const t = i / 4;
    ctx.beginPath();
    ctx.moveTo(halfW * t * 0.18, -h * (1 - t * 0.82));
    ctx.lineTo(halfW * (0.28 + t * 0.58), -h * (0.72 - t * 0.7));
    ctx.stroke();
  }

  // 主山轮廓 + 山脊线
  ctx.lineWidth = 1.15;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(-halfW, 0);
  ctx.quadraticCurveTo(-halfW * 0.38, -h * 0.38, 0, -h);
  ctx.quadraticCurveTo(halfW * 0.38, -h * 0.36, halfW, 0);
  ctx.stroke();

  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.moveTo(0, -h);
  ctx.quadraticCurveTo(halfW * 0.1, -h * 0.48, -halfW * 0.06, -h * 0.06);
  ctx.stroke();
  ctx.restore();
}

/** 绘制古舆图小松林符号。 */
function drawCartographicTree(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  fillColor: string,
  strokeColor: string,
) {
  const s = 6.5 * scale;
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = fillColor;
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  ctx.moveTo(0, -s * 1.45);
  ctx.lineTo(-s * 0.7, -s * 0.35);
  ctx.lineTo(-s * 0.36, -s * 0.35);
  ctx.lineTo(-s * 0.85, s * 0.45);
  ctx.lineTo(s * 0.85, s * 0.45);
  ctx.lineTo(s * 0.36, -s * 0.35);
  ctx.lineTo(s * 0.7, -s * 0.35);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(0, s * 0.45);
  ctx.lineTo(0, s * 0.85);
  ctx.stroke();
  ctx.restore();
}

/** Chaikin 折线角点切分平滑，把 8 邻域格子河流变成自然蜿蜒河道。 */
function smoothPolyline(
  pts: readonly (readonly [number, number])[],
  iterations = 2,
): [number, number][] {
  let current: [number, number][] = pts.map(([x, y]) => [x, y]);
  for (let iter = 0; iter < iterations; iter += 1) {
    if (current.length < 3) break;
    const next: [number, number][] = [current[0]!];
    for (let i = 0; i < current.length - 1; i += 1) {
      const [x0, y0] = current[i]!;
      const [x1, y1] = current[i + 1]!;
      next.push([x0 * 0.75 + x1 * 0.25, y0 * 0.75 + y1 * 0.25]);
      next.push([x0 * 0.25 + x1 * 0.75, y0 * 0.25 + y1 * 0.75]);
    }
    next.push(current[current.length - 1]!);
    current = next;
  }
  return current;
}

/**
 * 将程序化架空大陆高质量渲染到指定 Canvas 上（可同时用于画布显示与 2× PNG 导出）。
 */
export function renderFantasyMapToCanvas(options: {
  readonly canvas: HTMLCanvasElement;
  readonly field: FantasyTerrainField;
  readonly style: WorldMapVisualStyle;
  readonly colorMode: "light" | "dark";
  readonly factionSeeds: readonly FactionTerritorySeed[];
  readonly showFactionTerritories: boolean;
  readonly renderWidth?: number;
  readonly renderHeight?: number;
}) {
  const {
    canvas,
    field,
    style,
    colorMode,
    factionSeeds,
    showFactionTerritories,
  } = options;
  const width = options.renderWidth ?? 1200;
  const height = options.renderHeight ?? 600;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const palette = getFantasyPalette(style, colorMode);
  const seaLevel = field.seaLevel;

  // 1. 逐像素连续地形着色 + 西北 315° 斜射光 Hillshading + 势力领地陆地柔和叠加
  //    先渲染到 600×300 ImageData（双线性采样高程与湿度，丝滑无格块），再平滑拉伸到 1200×600
  const texW = Math.min(640, width);
  const texH = Math.min(320, height);
  const offscreen = document.createElement("canvas");
  offscreen.width = texW;
  offscreen.height = texH;
  const offCtx = offscreen.getContext("2d");
  if (!offCtx) return;

  const img = offCtx.createImageData(texW, texH);
  const data = img.data;

  // 预解析势力 RGB（像素级连续加权距离，零锯齿有机国境线）
  const activeFactionSeeds = showFactionTerritories
    ? factionSeeds
        .map((s) => ({ ...s, rgb: parseHexToRgb(s.color) }))
        .filter((s): s is FactionTerritorySeed & { readonly rgb: [number, number, number] } => s.rgb !== null)
    : [];
  const maxTerritoryRadius = 0.26;

  // 高度采样缓存用于计算像素级法线（Hillshading）
  const sampledH = new Float32Array(texW * texH);
  for (let py = 0; py < texH; py += 1) {
    const ny = (py + 0.5) / texH;
    for (let px = 0; px < texW; px += 1) {
      const nx = (px + 0.5) / texW;
      sampledH[py * texW + px] = sampleBilinear(field.elevations, field.cols, field.rows, nx, ny);
    }
  }

  for (let py = 0; py < texH; py += 1) {
    const ny = (py + 0.5) / texH;
    for (let px = 0; px < texW; px += 1) {
      const nx = (px + 0.5) / texW;
      const idx = py * texW + px;
      const h = sampledH[idx]!;
      const m = sampleBilinear(field.moisture, field.cols, field.rows, nx, ny);

      let rgb: [number, number, number];
      if (h < seaLevel) {
        // 海洋深度渐层
        const depth = (seaLevel - h) / Math.max(0.08, seaLevel);
        if (depth < 0.22) {
          rgb = lerpRgb(palette.shallowSea, palette.midSea, depth / 0.22);
        } else {
          rgb = lerpRgb(palette.midSea, palette.deepSea, (depth - 0.22) / 0.78);
        }
      } else {
        // 陆地连续海拔 + 湿度生态过渡
        const alt = (h - seaLevel) / Math.max(0.15, 1 - seaLevel);
        if (alt < 0.06) {
          rgb = lerpRgb(palette.beach, palette.lowland, alt / 0.06);
        } else if (alt < 0.42) {
          const base = lerpRgb(palette.lowland, palette.highland, (alt - 0.06) / 0.36);
          const forestWeight = Math.max(0, Math.min(1, (m - 0.44) * 2.6)) * (1 - Math.abs(alt - 0.22) * 2.5);
          rgb = lerpRgb(base, palette.forest, Math.max(0, forestWeight * 0.85));
        } else if (alt < 0.72) {
          rgb = lerpRgb(palette.highland, palette.mountain, (alt - 0.42) / 0.3);
        } else {
          rgb = lerpRgb(palette.mountain, palette.snow, (alt - 0.72) / 0.28);
        }

        // 西北 315° 斜射光 Directional Hillshading
        const left = sampledH[py * texW + Math.max(0, px - 1)]!;
        const right = sampledH[py * texW + Math.min(texW - 1, px + 1)]!;
        const up = sampledH[Math.max(0, py - 1) * texW + px]!;
        const down = sampledH[Math.min(texH - 1, py + 1) * texW + px]!;
        const dzdx = (right - left) * 24;
        const dzdy = (down - up) * 24;
        // 光源方向 (-0.707, -0.707, 0.7)
        const shade = (-dzdx * 0.72 - dzdy * 0.72) * palette.hillShadeStrength;
        const factor = Math.max(0.72, Math.min(1.22, 1 + shade));
        rgb = [rgb[0] * factor, rgb[1] * factor, rgb[2] * factor];

        // 势力疆域陆地柔和染色（像素级连续距离 + 自然地形微扰，零锯齿、不溢海、带柔边衰减）
        if (activeFactionSeeds.length > 0) {
          let bestIdx = -1;
          let bestDist = maxTerritoryRadius;
          let secondDist = maxTerritoryRadius;
          // 轻微用高度与湿度微扰边界，让国界自然依山川弯折
          const jitter = (h - seaLevel) * 0.04 + (m - 0.5) * 0.03;
          for (let si = 0; si < activeFactionSeeds.length; si += 1) {
            const s = activeFactionSeeds[si]!;
            const d = Math.hypot((nx - s.nx) * 1.15, ny - s.ny) + jitter * ((si % 2 === 0 ? 1 : -1) * 0.5);
            if (d < bestDist) {
              secondDist = bestDist;
              bestDist = d;
              bestIdx = si;
            } else if (d < secondDist) {
              secondDist = d;
            }
          }
          if (bestIdx >= 0) {
            const facRgb = activeFactionSeeds[bestIdx]!.rgb;
            const edgeFade = Math.max(0, Math.min(1, (maxTerritoryRadius - bestDist) / 0.065));
            const borderGap = secondDist - bestDist;
            const baseMix = (colorMode === "dark" ? 0.22 : 0.16) * edgeFade;
            // 邻国交界处轻微加深形成柔和国境带
            const borderBoost = borderGap < 0.012 && secondDist < maxTerritoryRadius ? 0.16 * edgeFade : 0;
            rgb = lerpRgb(rgb, facRgb, Math.min(0.42, baseMix + borderBoost));
          }
        }
      }

      // 细腻纸张/宣纸颗粒噪点
      const grain = (pixelNoise(px, py, field.seed) - 0.5) * palette.grainAlpha;
      const p4 = idx * 4;
      data[p4] = Math.max(0, Math.min(255, Math.round(rgb[0] + grain)));
      data[p4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] + grain)));
      data[p4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] + grain)));
      data[p4 + 3] = 255;
    }
  }
  offCtx.putImageData(img, 0, 0);

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(offscreen, 0, 0, width, height);

  // 2. 经纬辅助暗线
  ctx.strokeStyle = palette.gridStroke;
  ctx.lineWidth = 0.8;
  for (let i = 1; i < 12; i += 1) {
    const x = (i / 12) * width;
    ctx.beginPath();
    ctx.moveTo(x, 16);
    ctx.lineTo(x, height - 16);
    ctx.stroke();
  }
  for (let i = 1; i < 6; i += 1) {
    const y = (i / 6) * height;
    ctx.beginPath();
    ctx.moveTo(16, y);
    ctx.lineTo(width - 16, y);
    ctx.stroke();
  }

  // 3. 使用 d3-contour 提取光滑海岸线、三层近海浅滩带（Azgaar Coastal Bands）与陆地等高线
  const scaleX = width / field.cols;
  const scaleY = height / field.rows;
  const contourGen = contours().size([field.cols, field.rows]).smooth(true);
  const elevValues = Array.from(field.elevations);

  // 近海浅滩带（由远到近三条柔和海岸涟漪）
  const bandThresholds = [seaLevel - 0.085, seaLevel - 0.048, seaLevel - 0.02];
  bandThresholds.forEach((thr, idx) => {
    if (thr <= 0.05) return;
    const band = contourGen.contour(elevValues, thr);
    if (band.coordinates.length === 0) return;
    traceMultiPolygon(ctx, band.coordinates, scaleX, scaleY);
    ctx.strokeStyle = palette.coastalBandStroke;
    ctx.lineWidth = idx === 2 ? 1.15 : 0.8;
    ctx.setLineDash(idx === 0 ? [5, 5] : []);
    ctx.stroke();
  });
  ctx.setLineDash([]);

  // 陆地等高线（中海拔与高海拔两条细腻等高线）
  for (const altOffset of [0.14, 0.25]) {
    const thr = seaLevel + altOffset;
    if (thr >= 0.92) continue;
    const poly = contourGen.contour(elevValues, thr);
    if (poly.coordinates.length === 0) continue;
    traceMultiPolygon(ctx, poly.coordinates, scaleX, scaleY);
    ctx.strokeStyle = palette.contourStroke;
    ctx.lineWidth = 0.85;
    ctx.stroke();
  }

  // 主海岸线（双重描边：外层暗影柔晕 + 锐利古墨/海蓝海岸线）
  const coastContour = contourGen.contour(elevValues, seaLevel);
  if (coastContour.coordinates.length > 0) {
    traceMultiPolygon(ctx, coastContour.coordinates, scaleX, scaleY);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.strokeStyle = palette.coastalBandStroke;
    ctx.lineWidth = 4.2;
    ctx.stroke();
    ctx.strokeStyle = palette.coastStroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // 4. Azgaar 风格海岸波纹短线（仅在近岸海域均匀点缀）
  ctx.strokeStyle = palette.waveStroke;
  ctx.lineWidth = 0.9;
  ctx.lineCap = "round";
  const waveRowStep = 14;
  for (let wy = 28; wy < height - 28; wy += waveRowStep) {
    const ny = wy / height;
    for (let wx = 28; wx < width - 44; wx += 34) {
      const jitterX = (pixelNoise(wx, wy, field.seed + 19) - 0.5) * 18;
      const x = wx + jitterX;
      const nx = x / width;
      const h = sampleBilinear(field.elevations, field.cols, field.rows, nx, ny);
      const isNearShore = h < seaLevel - 0.015 && h > seaLevel - 0.11;
      const isOpenWave = h < seaLevel - 0.16 && pixelNoise(wx, wy, field.seed + 71) > 0.82;
      if (!isNearShore && !isOpenWave) continue;
      const len = isNearShore ? 14 + pixelNoise(wx, wy, field.seed + 31) * 14 : 16;
      ctx.beginPath();
      ctx.moveTo(x, wy);
      ctx.quadraticCurveTo(x + len * 0.25, wy - 1.6, x + len * 0.5, wy);
      ctx.quadraticCurveTo(x + len * 0.75, wy + 1.6, x + len, wy);
      ctx.stroke();
    }
  }

  // 5. 光滑渐宽河流（Chaikin 切分平滑 + 源头细入海宽，彻底消除锯齿折线）
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const river of field.rivers) {
    if (river.length < 3) continue;
    const rawPts = river.map(([nx, ny]) => [nx * width, ny * height] as const);
    const pts = smoothPolyline(rawPts, 2);
    // 先铺柔和岸边高光
    ctx.beginPath();
    ctx.moveTo(pts[0]![0], pts[0]![1]);
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(pts[i]![0], pts[i]![1]);
    }
    ctx.strokeStyle = palette.riverHighlight;
    ctx.lineWidth = 4.4;
    ctx.stroke();

    // 分段渐宽光滑主河道
    ctx.strokeStyle = palette.riverStroke;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const t = i / Math.max(1, pts.length - 2);
      ctx.lineWidth = 0.9 + t * 2.2;
      ctx.beginPath();
      ctx.moveTo(pts[i]![0], pts[i]![1]);
      ctx.lineTo(pts[i + 1]![0], pts[i + 1]![1]);
      ctx.stroke();
    }
  }

  // 6. 林海点缀符号（仅在湿润中低海拔区域稀疏排布，避免杂乱）
  for (let r = 3; r < field.rows - 3; r += 3) {
    for (let c = 3; c < field.cols - 3; c += 3) {
      const nx = (c + 0.5) / field.cols;
      const ny = (r + 0.5) / field.rows;
      const h = field.elevations[r * field.cols + c]!;
      const m = field.moisture[r * field.cols + c]!;
      if (h < seaLevel + 0.045 || h > seaLevel + 0.16 || m < 0.56) continue;
      const rnd = pixelNoise(c, r, field.seed + 409);
      if (rnd < 0.55) continue;
      const tx = nx * width + (pixelNoise(c, r, field.seed + 419) - 0.5) * 14;
      const ty = ny * height + (pixelNoise(c, r, field.seed + 431) - 0.5) * 10;
      drawCartographicTree(ctx, tx, ty, 0.72 + (rnd - 0.55) * 0.7, palette.treeFill, palette.treeStroke);
    }
  }

  // 7. 古舆图立体连绵山脉符号（高地脊线成群排布 + 主峰突出，避免大陆显得光秃）
  const mountainSites: Array<{ readonly x: number; readonly y: number; readonly size: number }> = [];
  for (const peak of field.mountainPeaks) {
    mountainSites.push({
      x: peak.nx * width,
      y: peak.ny * height,
      size: 15 + (peak.elevation - seaLevel) * 22,
    });
  }
  for (let r = 3; r < field.rows - 3; r += 3) {
    for (let c = 3; c < field.cols - 3; c += 3) {
      const h = field.elevations[r * field.cols + c]!;
      if (h < seaLevel + 0.165) continue;
      const rnd = pixelNoise(c, r, field.seed + 523);
      if (rnd < 0.42) continue;
      const mx = ((c + 0.5) / field.cols) * width + (pixelNoise(c, r, field.seed + 541) - 0.5) * 14;
      const my = ((r + 0.5) / field.rows) * height + (pixelNoise(c, r, field.seed + 547) - 0.5) * 10;
      if (mountainSites.some((s) => Math.hypot(s.x - mx, s.y - my) < 22)) continue;
      mountainSites.push({
        x: mx,
        y: my,
        size: 10 + (h - seaLevel - 0.14) * 26,
      });
    }
  }
  // 按 y 从北到南排序绘制，实现前后自然遮挡立体感
  mountainSites.sort((a, b) => a.y - b.y);
  for (const m of mountainSites) {
    drawCartographicMountain(
      ctx,
      m.x - m.size * 0.72,
      m.y + m.size * 0.14,
      m.size * 0.58,
      palette.mountainStroke,
      palette.mountainShade,
    );
    drawCartographicMountain(ctx, m.x, m.y, m.size, palette.mountainStroke, palette.mountainShade);
  }

  // 8. 四周柔和暗角（增加古卷/羊皮卷沉浸感）
  const vignette = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    Math.min(width, height) * 0.36,
    width * 0.5,
    height * 0.5,
    Math.hypot(width, height) * 0.56,
  );
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(
    1,
    style === "parchment"
      ? colorMode === "dark"
        ? "rgba(8, 6, 4, 0.42)"
        : "rgba(92, 62, 28, 0.18)"
      : colorMode === "dark"
        ? "rgba(4, 8, 16, 0.34)"
        : "rgba(30, 41, 59, 0.08)",
  );
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);

  // 9. 古舆图双线框 + 左下罗盘玫瑰
  drawCartographicFrame(ctx, width, height, palette.frameStroke);
  drawCompassRose(ctx, 64, height - 66, 28, palette.compassStroke, palette.compassFill);

  ctx.restore();
}
