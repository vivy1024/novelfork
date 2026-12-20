/**
 * 2D 地图 SVG 导出：直接由地图数据生成独立 SVG，不截取 DOM。
 *
 * 画幅与前端 `getPlane2DCanvasSize` 同口径（基准宽 1600，高 = 宽 / aspect，aspect 夹在 0.4–4），
 * 因此地点的 0–1 坐标与标注（手绘 / 图形 / 图章 / 文字）的画布像素坐标都能原样落位。
 *
 * 输出内容：标题、势力范围多边形、路线（按地形区分线型，单向带箭头）、地点（圆点 + 名称）、
 * 标注层、图例。导出的是独立文件，不能引用主题令牌，所以这里固定一套浅色配色。
 *
 * 不导出：底图图片（需鉴权取图、体积大）、terrain-2d 的程序化地形栅格、角色轨迹与迷雾。
 * 只支持 2D 图种；星球 / 星图返回带三段式说明的失败。
 *
 * 纯函数：无副作用、无 Node 专有导入，前端与服务端共用。
 */

import type { CanvasExplanation } from "../canvas-collab/types.js";
import { edgeVisibleAt } from "./spatial-query.js";
import {
  MAP_KIND_LABELS,
  TERRAIN_LABELS,
  type FactionTerritory,
  type FactionZone,
  type MapFrame,
  type MapNode,
  type MapStampKind,
  type Pos2D,
  type WorldAtlasDocument,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapAnnotation,
  type WorldMapShapeAnnotation,
  type WorldMapStampAnnotation,
  type WorldMapStrokeAnnotation,
  type WorldMapTextAnnotation,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "./types.js";

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

/** 24×24 视框的矢量图章几何（前端把 map-drawing-kit 的图章库传进来；引擎层不依赖前端）。 */
export interface MapSvgStampGlyph {
  readonly strokes: readonly string[];
  readonly fills?: readonly string[];
  readonly defaultColor?: string;
}

export interface RenderWorldMapSvgOptions {
  /** 截止章：路线与势力范围按章节有效区间过滤；缺省 = 全书规划（全部显示）。 */
  readonly asOfChapter?: number;
  /** 标题，缺省用图名。 */
  readonly title?: string;
  /** 是否绘制图例，默认 true。 */
  readonly includeLegend?: boolean;
  /** 只导出这些地点（读者 / 主角视角下的可见集）；缺省导出本图全部已落位地点。 */
  readonly visibleLocationIds?: Iterable<string>;
  /** 矢量图章几何；缺失的图章种类以菱形占位并计入 approximated。 */
  readonly stampGlyphs?: Partial<Record<MapStampKind, MapSvgStampGlyph>>;
}

export interface MapSvgExportStats {
  readonly locations: number;
  readonly routes: number;
  readonly zones: number;
  readonly annotations: {
    readonly rendered: number;
    /** 以简化画法输出的标注（例如缺图章几何时的占位菱形）。 */
    readonly approximated: number;
    /** 无法识别而跳过的标注。 */
    readonly skipped: number;
  };
}

export type RenderWorldMapSvgResult =
  | {
    readonly ok: true;
    readonly svg: string;
    readonly width: number;
    readonly height: number;
    readonly stats: MapSvgExportStats;
  }
  | {
    readonly ok: false;
    readonly reason: "map-not-found" | "unsupported-map-kind";
    readonly error: string;
    readonly explanation: CanvasExplanation;
  };

// ---------------------------------------------------------------------------
// 画幅（与前端 getPlane2DCanvasSize 同口径）
// ---------------------------------------------------------------------------

export const MAP_SVG_BASE_WIDTH = 1600;

export function plane2DExportCanvasSize(frame: MapFrame): { readonly width: number; readonly height: number } {
  const aspect = frame.kind === "2d" && frame.aspect > 0 ? frame.aspect : 2;
  const clamped = Math.min(4, Math.max(0.4, aspect));
  return { width: MAP_SVG_BASE_WIDTH, height: Math.round(MAP_SVG_BASE_WIDTH / clamped) };
}

const SUPPORTED_KINDS: ReadonlySet<MapNode["kind"]> = new Set(["picture-2d", "sketch-2d", "terrain-2d"]);

// ---------------------------------------------------------------------------
// 固定浅色配色（独立文件不能引用主题令牌）
// ---------------------------------------------------------------------------

const PAPER = "#fbf8f1";
const MAP_SURFACE = "#fffdf8";
const INK = "#2c2218";
const INK_MUTED = "#6b5f52";
const HALO = "#fffdf8";
const GRID = "#e7e0d2";

const LOCATION_KIND_LABELS: Readonly<Record<WorldLocationKind, string>> = {
  capital: "都城",
  city: "城池",
  sect: "宗门/组织",
  dungeon: "秘境/险地",
  wilderness: "荒野",
  landmark: "地标",
  port: "港口/渡口",
  custom: "自定义地点",
};

const LOCATION_KIND_COLORS: Readonly<Record<WorldLocationKind, string>> = {
  capital: "#b45309",
  city: "#2563eb",
  sect: "#7c3aed",
  dungeon: "#be123c",
  wilderness: "#15803d",
  landmark: "#4f46e5",
  port: "#0891b2",
  custom: "#64748b",
};

const LOCATION_KIND_RADIUS: Readonly<Record<WorldLocationKind, number>> = {
  capital: 10,
  city: 8,
  sect: 7,
  port: 7,
  dungeon: 6.5,
  landmark: 6.5,
  wilderness: 6,
  custom: 6,
};

const TERRAIN_COLORS: Readonly<Record<WorldRouteTerrain, string>> = {
  road: "#6b7280",
  mountain: "#92400e",
  sea: "#0369a1",
  air: "#0d9488",
  portal: "#2563eb",
  secret: "#7c3aed",
  blocked: "#dc2626",
  passage: "#b45309",
  "route-space": "#9333ea",
  jump: "#c2410c",
};

/** 与画布 WorldRouteEdgeView 的线型一致。 */
const TERRAIN_DASH: Readonly<Partial<Record<WorldRouteTerrain, string>>> = {
  blocked: "6 4",
  portal: "4 5",
  jump: "4 5",
  sea: "7 5",
  passage: "7 5",
  secret: "2 4",
  mountain: "4 3",
};

const SERIF = `"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", serif`;
const SANS = `"PingFang SC", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC", sans-serif`;

const HEADER_H = 76;
const LEGEND_ROW_H = 28;
const LEGEND_PAD_Y = 20;
const SIDE_PAD = 32;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

// XML 1.0 不允许的控制字符与非字符一律剔除，避免生成无法解析的文件。
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu;

/** 文本与属性值统一转义（同时适用于元素内容和双引号属性）。 */
export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function num(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

const SAFE_COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/+-]+\)|[a-z]{3,24})$/iu;

/** 只放行可在独立 SVG 中解析的颜色；`var(--x)` 等主题引用回退为给定颜色。 */
export function safeSvgColor(raw: string | undefined, fallback: string): string {
  const value = raw?.trim();
  return value && SAFE_COLOR.test(value) ? value : fallback;
}

function hashHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  return hash % 360;
}

/** 与前端 resolveFactionColor 同口径：作者色优先，否则按 id 散列色相。 */
function factionColor(faction: Pick<FactionTerritory, "id" | "color"> | undefined, fallbackSeed: string): string {
  const hashed = `hsl(${hashHue(faction?.id ?? fallbackSeed)} 58% 42%)`;
  return safeSvgColor(faction?.color, hashed);
}

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
}

function isPos2D(pos: unknown): pos is Pos2D {
  return Boolean(pos && typeof pos === "object" && "u" in pos && "v" in pos);
}

/** 近似文本宽度：CJK 记 1 个字号，其余记 0.58 个字号（独立文件无法测量字体）。 */
function estimateTextWidth(text: string, fontSize: number, letterSpacing = 0): number {
  const chars = Array.from(text);
  let width = 0;
  for (const ch of chars) width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u.test(ch) ? fontSize : fontSize * 0.58;
  return width + Math.max(0, chars.length - 1) * letterSpacing;
}

function zoneActiveAt(zone: FactionZone, chapter: number | undefined): boolean {
  if (chapter === undefined) return true;
  if (zone.validFromChapter !== undefined && chapter < zone.validFromChapter) return false;
  if (zone.validUntilChapter !== undefined && chapter > zone.validUntilChapter) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 标注层
// ---------------------------------------------------------------------------

interface AnnotationCounter {
  rendered: number;
  approximated: number;
  skipped: number;
}

function renderStroke(item: WorldMapStrokeAnnotation): string {
  const points = item.points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (points.length < 2) return "";
  const d = points.map((p, index) => `${index === 0 ? "M" : "L"}${num(p[0])} ${num(p[1])}`).join(" ");
  const opacity = item.tool === "highlighter" ? item.opacity * 0.42 : item.opacity;
  return `<path d="${d}" fill="none" stroke="${escapeXml(safeSvgColor(item.color, INK))}" stroke-width="${num(item.size * 0.7)}" stroke-linecap="round" stroke-linejoin="round" opacity="${Math.round(opacity * 100) / 100}"/>`;
}

function renderShape(item: WorldMapShapeAnnotation): string {
  const stroke = escapeXml(safeSvgColor(item.color, INK));
  const fill = item.fillColor?.trim() ? escapeXml(safeSvgColor(item.fillColor, "none")) : "none";
  const common = `stroke="${stroke}" stroke-width="${num(item.strokeWidth)}" stroke-linecap="round" stroke-linejoin="round" opacity="${Math.round(item.opacity * 100) / 100}"`;
  const fillAttr = fill === "none" ? `fill="none"` : `fill="${fill}" fill-opacity="0.18"`;
  const x1 = item.x;
  const y1 = item.y;
  const x2 = item.x + item.width;
  const y2 = item.y + item.height;
  switch (item.shapeType) {
    case "rect":
      return `<rect x="${num(Math.min(x1, x2))}" y="${num(Math.min(y1, y2))}" width="${num(Math.abs(item.width))}" height="${num(Math.abs(item.height))}" ${fillAttr} ${common}/>`;
    case "ellipse":
      return `<ellipse cx="${num((x1 + x2) / 2)}" cy="${num((y1 + y2) / 2)}" rx="${num(Math.max(2, Math.abs(item.width) / 2))}" ry="${num(Math.max(2, Math.abs(item.height) / 2))}" ${fillAttr} ${common}/>`;
    case "line":
      return `<line x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}" fill="none" ${common}/>`;
    case "arrow": {
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(12, item.strokeWidth * 5);
      const a1 = angle - Math.PI / 6;
      const a2 = angle + Math.PI / 6;
      const headPath = `M${num(x2 - Math.cos(a1) * head)} ${num(y2 - Math.sin(a1) * head)} L${num(x2)} ${num(y2)} L${num(x2 - Math.cos(a2) * head)} ${num(y2 - Math.sin(a2) * head)}`;
      return `<g fill="none" ${common}><line x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}"/><path d="${headPath}"/></g>`;
    }
    case "polygon": {
      if (item.points && item.points.length >= 3) {
        const pts = item.points.map((p) => `${num(p[0])},${num(p[1])}`).join(" ");
        return `<polygon points="${pts}" ${fillAttr} ${common}/>`;
      }
      return `<rect x="${num(Math.min(x1, x2))}" y="${num(Math.min(y1, y2))}" width="${num(Math.abs(item.width))}" height="${num(Math.abs(item.height))}" ${fillAttr} ${common}/>`;
    }
    default:
      return "";
  }
}

function renderStamp(item: WorldMapStampAnnotation, glyphs: RenderWorldMapSvgOptions["stampGlyphs"], counter: AnnotationCounter): string {
  const glyph = glyphs?.[item.stampKind];
  const color = escapeXml(safeSvgColor(item.color ?? glyph?.defaultColor, INK));
  const baseSize = 36 * item.scale;
  const opacity = Math.round(item.opacity * 100) / 100;
  const parts: string[] = [];
  if (glyph) {
    const scale = baseSize / 24;
    parts.push(`<g transform="scale(${Math.round(scale * 1000) / 1000}) translate(-12 -12)">`);
    for (const d of glyph.fills ?? []) parts.push(`<path d="${escapeXml(d)}" fill="${color}" fill-opacity="0.24" stroke="none"/>`);
    for (const d of glyph.strokes) parts.push(`<path d="${escapeXml(d)}" fill="none" stroke="${color}" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push("</g>");
  } else {
    counter.approximated += 1;
    const r = baseSize * 0.32;
    parts.push(`<path d="M0 ${num(-r)} L${num(r)} 0 L0 ${num(r)} L${num(-r)} 0 Z" fill="${color}" fill-opacity="0.24" stroke="${color}" stroke-width="1.6"/>`);
  }
  if (item.label) {
    const fontSize = Math.round(12 * Math.max(0.85, Math.min(1.4, item.scale)));
    parts.push(`<text class="nf-serif nf-halo" x="0" y="${num(baseSize * 0.52 + 3 + fontSize * 0.85)}" font-size="${fontSize}" font-weight="600" text-anchor="middle" fill="${INK}">${escapeXml(item.label)}</text>`);
  }
  const rotate = item.rotation ? ` rotate(${num(item.rotation)})` : "";
  return `<g transform="translate(${num(item.x)} ${num(item.y)})${rotate}" opacity="${opacity}">${parts.join("")}</g>`;
}

function renderText(item: WorldMapTextAnnotation): string {
  const fontClass = item.style === "sans" ? "nf-sans" : "nf-serif";
  const weight = item.style === "banner" ? 700 : 600;
  const color = escapeXml(safeSvgColor(item.color, INK));
  const parts: string[] = [];
  if (item.style === "banner") {
    const width = estimateTextWidth(item.text, item.fontSize, item.letterSpacing);
    const padX = 16;
    const padY = 8;
    parts.push(`<rect x="${num(item.x - width / 2 - padX)}" y="${num(item.y - item.fontSize / 2 - padY)}" width="${num(width + padX * 2)}" height="${num(item.fontSize + padY * 2)}" rx="4" fill="#f8f1e0" fill-opacity="0.9" stroke="${color}" stroke-width="1.4"/>`);
  }
  const italic = item.italic ? ` font-style="italic"` : "";
  parts.push(`<text class="${fontClass} nf-halo" x="${num(item.x)}" y="${num(item.y)}" font-size="${num(item.fontSize)}" font-weight="${weight}"${italic} letter-spacing="${num(item.letterSpacing)}" text-anchor="middle" dominant-baseline="central" fill="${color}">${escapeXml(item.text)}</text>`);
  return `<g opacity="${Math.round(item.opacity * 100) / 100}">${parts.join("")}</g>`;
}

function renderAnnotations(items: readonly WorldMapAnnotation[], glyphs: RenderWorldMapSvgOptions["stampGlyphs"], counter: AnnotationCounter): string {
  const out: string[] = [];
  for (const item of items) {
    let markup = "";
    switch ((item as { kind?: unknown }).kind) {
      case "stroke": markup = renderStroke(item as WorldMapStrokeAnnotation); break;
      case "shape": markup = renderShape(item as WorldMapShapeAnnotation); break;
      case "stamp": markup = renderStamp(item as WorldMapStampAnnotation, glyphs, counter); break;
      case "text": markup = renderText(item as WorldMapTextAnnotation); break;
      default: markup = "";
    }
    if (markup) {
      counter.rendered += 1;
      out.push(markup);
    } else {
      counter.skipped += 1;
    }
  }
  return out.join("");
}

// ---------------------------------------------------------------------------
// 图例
// ---------------------------------------------------------------------------

interface LegendItem {
  readonly swatch: (x: number, y: number) => string;
  readonly label: string;
}

interface LegendSection {
  readonly title: string;
  readonly items: readonly LegendItem[];
}

function layoutLegend(sections: readonly LegendSection[], width: number, top: number): { markup: string; height: number } {
  const maxX = width - SIDE_PAD;
  const out: string[] = [];
  let y = top + LEGEND_PAD_Y;
  for (const section of sections) {
    if (section.items.length === 0) continue;
    let x = SIDE_PAD;
    out.push(`<text class="nf-sans" x="${x}" y="${num(y + 5)}" font-size="13" font-weight="600" fill="${INK_MUTED}">${escapeXml(section.title)}</text>`);
    x += estimateTextWidth(section.title, 13) + 16;
    const rowStart = x;
    for (const item of section.items) {
      const itemWidth = 26 + estimateTextWidth(item.label, 13) + 20;
      if (x + itemWidth > maxX && x > rowStart) {
        x = rowStart;
        y += LEGEND_ROW_H;
      }
      out.push(item.swatch(x, y));
      out.push(`<text class="nf-sans" x="${num(x + 26)}" y="${num(y + 5)}" font-size="13" fill="${INK}">${escapeXml(item.label)}</text>`);
      x += itemWidth;
    }
    y += LEGEND_ROW_H;
  }
  const used = y - top - LEGEND_ROW_H + LEGEND_PAD_Y;
  return { markup: out.join(""), height: out.length === 0 ? 0 : Math.max(LEGEND_ROW_H, used + 8) };
}

// ---------------------------------------------------------------------------
// 主函数
// ---------------------------------------------------------------------------

export function renderWorldMapSvg(
  doc: WorldAtlasDocument,
  mapId: string,
  options: RenderWorldMapSvgOptions = {},
): RenderWorldMapSvgResult {
  const mapNode = doc.maps.find((map) => map.id === mapId);
  if (!mapNode) {
    return {
      ok: false,
      reason: "map-not-found",
      error: `地图「${mapId}」不存在。`,
      explanation: {
        whatHappened: `要导出的地图「${mapId}」不在当前图册里。`,
        whyItMatters: "地图可能刚被重建、删除或移入回收站，继续导出会得到与画布不一致的文件。",
        suggestedAction: "刷新地图面板后重新选择要导出的图。",
      },
    };
  }
  if (!SUPPORTED_KINDS.has(mapNode.kind) || mapNode.frame.kind !== "2d") {
    return {
      ok: false,
      reason: "unsupported-map-kind",
      error: `「${mapNode.name}」是${MAP_KIND_LABELS[mapNode.kind]}，SVG 导出只支持平面图。`,
      explanation: {
        whatHappened: `「${mapNode.name}」是${MAP_KIND_LABELS[mapNode.kind]}，SVG 导出只支持平面图（图片地图、白纸平面图、地形图）。`,
        whyItMatters: "星球与星图的坐标是经纬度或三维坐标，直接压平成平面会扭曲距离和相对位置，导出的图会误导读者。",
        suggestedAction: "切换到该图下的平面子图再导出；需要立体效果时可在画布中自行截图保存。",
      },
    };
  }

  const { width, height } = plane2DExportCanvasSize(mapNode.frame);
  const chapter = options.asOfChapter;
  const visibleFilter = options.visibleLocationIds ? new Set(options.visibleLocationIds) : null;

  // ---- 地点 ----
  const placed = doc.locations.filter((loc): loc is WorldLocationNode & { placement: { mapId: string; pos: Pos2D } } =>
    loc.placement?.mapId === mapId && isPos2D(loc.placement.pos) && (!visibleFilter || visibleFilter.has(loc.id)));
  const pointOf = new Map(placed.map((loc) => [loc.id, {
    x: clampUnit(loc.placement.pos.u) * width,
    y: clampUnit(loc.placement.pos.v) * height,
    r: LOCATION_KIND_RADIUS[loc.kind] ?? 6,
  }]));
  const factionById = new Map(doc.factions.map((faction) => [faction.id, faction]));
  const capitalIds = new Set(doc.factions.map((faction) => faction.capitalLocationId).filter((id): id is string => Boolean(id)));

  // ---- 路线（两端都在本图且按章有效） ----
  const routes = doc.edges.filter((edge) => pointOf.has(edge.fromLocationId) && pointOf.has(edge.toLocationId)
    && edge.fromLocationId !== edge.toLocationId && edgeVisibleAt(edge, chapter));

  // ---- 势力范围 ----
  const zones = doc.zones.filter((zone) => zone.mapId === mapId && zone.points.length >= 3 && zoneActiveAt(zone, chapter));

  const usedArrowTerrains = new Set<WorldRouteTerrain>();
  const routeMarkup = routes.map((edge: WorldRouteEdge) => {
    const from = pointOf.get(edge.fromLocationId)!;
    const to = pointOf.get(edge.toLocationId)!;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    // 单向路线的箭头不能被终点圆点盖住：终点内缩到圆点边缘外。
    const inset = edge.bidirectional ? 0 : Math.min(length / 2, to.r + 3);
    const x2 = to.x - (dx / length) * inset;
    const y2 = to.y - (dy / length) * inset;
    const color = TERRAIN_COLORS[edge.terrain] ?? INK_MUTED;
    const dash = TERRAIN_DASH[edge.terrain];
    if (!edge.bidirectional) usedArrowTerrains.add(edge.terrain);
    const parts = [`<line data-route-id="${escapeXml(edge.id)}" x1="${num(from.x)}" y1="${num(from.y)}" x2="${num(x2)}" y2="${num(y2)}" stroke="${color}" stroke-width="${edge.terrain === "road" ? 2 : 1.8}" stroke-linecap="round"${dash ? ` stroke-dasharray="${dash}"` : ""}${edge.bidirectional ? "" : ` marker-end="url(#nf-arrow-${edge.terrain})"`} opacity="0.9"/>`];
    const label = [edge.label?.trim(), edge.terrain === "blocked" ? "不通" : ""].filter(Boolean).join(" · ");
    if (label && length >= 120) {
      parts.push(`<text class="nf-sans nf-halo" x="${num((from.x + to.x) / 2)}" y="${num((from.y + to.y) / 2 - 6)}" font-size="11" text-anchor="middle" fill="${color}">${escapeXml(label)}</text>`);
    }
    return parts.join("");
  }).join("");

  const zoneMarkup = zones.map((zone) => {
    const faction = factionById.get(zone.factionId);
    const color = escapeXml(zone.color?.trim() ? safeSvgColor(zone.color, factionColor(faction, zone.factionId)) : factionColor(faction, zone.factionId));
    const pts = zone.points.map((p) => `${num(clampUnit(p.u) * width)},${num(clampUnit(p.v) * height)}`).join(" ");
    const label = zone.label?.trim() || faction?.name;
    // 势力名放在多边形上沿内侧：放质心容易压住首府等地点名。
    const xs = zone.points.map((p) => clampUnit(p.u) * width);
    const ys = zone.points.map((p) => clampUnit(p.v) * height);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = Math.min(...ys) + Math.min(32, (Math.max(...ys) - Math.min(...ys)) / 2);
    return `<g data-zone-id="${escapeXml(zone.id)}"><polygon points="${pts}" fill="${color}" fill-opacity="0.12" stroke="${color}" stroke-width="2" stroke-dasharray="6 4" stroke-linejoin="round"/>${
      label ? `<text class="nf-serif nf-halo" x="${num(cx)}" y="${num(cy)}" font-size="18" font-weight="600" letter-spacing="4" text-anchor="middle" dominant-baseline="central" fill="${color}" opacity="0.85">${escapeXml(label)}</text>` : ""}</g>`;
  }).join("");

  // 大地点后画，名称压在小地点上面。
  const ordered = [...placed].sort((a, b) => (LOCATION_KIND_RADIUS[a.kind] ?? 6) - (LOCATION_KIND_RADIUS[b.kind] ?? 6));
  const locationMarkup = ordered.map((loc) => {
    const { x, y, r } = pointOf.get(loc.id)!;
    const faction = loc.factionId ? factionById.get(loc.factionId) : undefined;
    const fill = LOCATION_KIND_COLORS[loc.kind] ?? LOCATION_KIND_COLORS.custom;
    const isMajor = loc.kind === "capital" || capitalIds.has(loc.id);
    const ring = isMajor
      ? `<circle cx="${num(x)}" cy="${num(y)}" r="${num(r + 4)}" fill="none" stroke="${escapeXml(faction ? factionColor(faction, loc.id) : fill)}" stroke-width="1.4" stroke-dasharray="3 2"/>`
      : "";
    const fontSize = isMajor ? 15 : 13;
    return `<g data-location-id="${escapeXml(loc.id)}">${ring}<circle cx="${num(x)}" cy="${num(y)}" r="${num(r)}" fill="${fill}" stroke="${MAP_SURFACE}" stroke-width="2"/><text class="nf-serif nf-halo" x="${num(x)}" y="${num(y + r + 6 + fontSize * 0.8)}" font-size="${fontSize}" font-weight="${isMajor ? 600 : 500}" text-anchor="middle" fill="${INK}">${escapeXml(loc.name)}</text></g>`;
  }).join("");

  const counter: AnnotationCounter = { rendered: 0, approximated: 0, skipped: 0 };
  const annotationMarkup = renderAnnotations(doc.annotations[mapId] ?? [], options.stampGlyphs, counter);

  const arrowDefs = [...usedArrowTerrains].map((terrain) =>
    `<marker id="nf-arrow-${terrain}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="${TERRAIN_COLORS[terrain]}"/></marker>`).join("");

  // ---- 图例 ----
  const kindsPresent = [...new Set(placed.map((loc) => loc.kind))];
  const terrainsPresent = [...new Set(routes.map((edge) => edge.terrain))];
  const factionsPresent = [...new Set(zones.map((zone) => zone.factionId))];
  const legendSections: LegendSection[] = options.includeLegend === false ? [] : [
    {
      title: "地点",
      items: kindsPresent.map((kind) => ({
        label: LOCATION_KIND_LABELS[kind],
        swatch: (x, y) => `<circle cx="${num(x + 9)}" cy="${num(y)}" r="${Math.min(8, LOCATION_KIND_RADIUS[kind])}" fill="${LOCATION_KIND_COLORS[kind]}"/>`,
      })),
    },
    {
      title: "路线",
      items: terrainsPresent.map((terrain) => {
        const dash = TERRAIN_DASH[terrain];
        return {
          label: TERRAIN_LABELS[terrain],
          swatch: (x: number, y: number) => `<line x1="${num(x)}" y1="${num(y)}" x2="${num(x + 20)}" y2="${num(y)}" stroke="${TERRAIN_COLORS[terrain]}" stroke-width="2.2" stroke-linecap="round"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`,
        };
      }),
    },
    {
      title: "势力",
      items: factionsPresent.map((factionId) => {
        const faction = factionById.get(factionId);
        const color = escapeXml(factionColor(faction, factionId));
        return {
          label: faction?.name ?? factionId,
          swatch: (x: number, y: number) => `<rect x="${num(x)}" y="${num(y - 7)}" width="20" height="14" rx="2" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="1.5" stroke-dasharray="4 3"/>`,
        };
      }),
    },
  ];
  const legend = layoutLegend(legendSections, width, HEADER_H + height);
  const totalHeight = HEADER_H + height + legend.height;

  // ---- 标题 ----
  const title = options.title?.trim() || mapNode.name;
  const extent = mapNode.frame.extentKm ? `${num(mapNode.frame.extentKm.w)} × ${num(mapNode.frame.extentKm.h)} 公里` : "";
  const subtitle = [
    MAP_KIND_LABELS[mapNode.kind],
    chapter !== undefined ? `截至第 ${chapter} 章` : "全书规划",
    `地点 ${placed.length}`,
    `路线 ${routes.length}`,
    extent,
  ].filter(Boolean).join(" · ");

  const background = mapNode.kind === "sketch-2d"
    ? `<rect width="${width}" height="${height}" fill="url(#nf-grid)"/>`
    : "";
  const emptyNote = placed.length === 0 && counter.rendered === 0 && zones.length === 0
    ? `<text class="nf-sans" x="${num(width / 2)}" y="${num(height / 2)}" font-size="18" text-anchor="middle" fill="${INK_MUTED}">本图暂无已落位的地点</text>`
    : "";

  const svg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}" role="img" aria-labelledby="nf-title nf-desc">`,
    `<title id="nf-title">${escapeXml(title)}</title>`,
    `<desc id="nf-desc">${escapeXml(subtitle)}</desc>`,
    `<style>.nf-serif{font-family:${SERIF}}.nf-sans{font-family:${SANS}}.nf-halo{paint-order:stroke;stroke:${HALO};stroke-width:3px;stroke-linejoin:round}</style>`,
    `<defs><pattern id="nf-grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M 40 0 L 0 0 0 40" fill="none" stroke="${GRID}" stroke-width="1"/></pattern>${arrowDefs}</defs>`,
    `<rect width="${width}" height="${totalHeight}" fill="${PAPER}"/>`,
    `<g id="nf-header"><text class="nf-serif" x="${SIDE_PAD}" y="40" font-size="26" font-weight="600" letter-spacing="2" fill="${INK}">${escapeXml(title)}</text><text class="nf-sans" x="${SIDE_PAD}" y="62" font-size="13" fill="${INK_MUTED}">${escapeXml(subtitle)}</text></g>`,
    `<g id="nf-map" transform="translate(0 ${HEADER_H})">`,
    `<rect width="${width}" height="${height}" fill="${MAP_SURFACE}" stroke="${GRID}" stroke-width="1"/>`,
    background,
    `<g id="nf-zones">${zoneMarkup}</g>`,
    `<g id="nf-annotations">${annotationMarkup}</g>`,
    `<g id="nf-routes">${routeMarkup}</g>`,
    `<g id="nf-locations">${locationMarkup}</g>`,
    emptyNote,
    `</g>`,
    legend.markup ? `<g id="nf-legend">${legend.markup}</g>` : "",
    `</svg>`,
  ].filter(Boolean).join("\n");

  return {
    ok: true,
    svg,
    width,
    height: totalHeight,
    stats: {
      locations: placed.length,
      routes: routes.length,
      zones: zones.length,
      annotations: { ...counter },
    },
  };
}
