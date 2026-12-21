/**
 * 把主题语义令牌（CSS 变量，可能是 oklch / color-mix）解析成 Phaser 能用的 #rrggbb。
 * 只在挂载与主题切换时调用一次；颜色来源仍是 DESIGN.md 生成的令牌，不在这里写死色值。
 */

import { mixHex } from "./static-layer-cache";

export interface AtlasTheme {
  readonly key: string;
  readonly dark: boolean;
  readonly background: string;
  readonly card: string;
  readonly foreground: string;
  readonly muted: string;
  readonly primary: string;
  readonly border: string;
  readonly destructive: string;
  readonly warning: string;
  readonly success: string;
  readonly info: string;
  readonly charts: readonly string[];
  /** 把任意 CSS 颜色（含 var(--x)）解析为 #rrggbb；失败回落 fallback。 */
  readonly resolve: (raw: string | undefined, fallback?: string) => string;
}

const TOKENS = ["background", "card", "foreground", "muted-foreground", "primary", "border", "destructive", "warning", "success", "info"] as const;
const CHART_TOKENS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6", "chart-7", "chart-8"] as const;

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

/** 用 1×1 画布把任意 CSS 颜色字符串规整为 #rrggbb。 */
function createColorNormalizer(): (css: string) => string | null {
  const canvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
  if (canvas) {
    canvas.width = 1;
    canvas.height = 1;
  }
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas?.getContext("2d", { willReadFrequently: true }) ?? null;
  } catch {
    ctx = null;
  }
  return (css: string) => {
    const text = css.trim();
    if (!text) return null;
    if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase();
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000000";
    ctx.fillStyle = text;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return toHex(d[0]!, d[1]!, d[2]!);
  };
}

export function resolveAtlasTheme(el: HTMLElement): AtlasTheme {
  const computed = getComputedStyle(el);
  const normalize = createColorNormalizer();
  const readVar = (name: string, fallback: string) => {
    const raw = computed.getPropertyValue(`--${name}`);
    return (raw && normalize(raw)) || fallback;
  };
  const values: Record<string, string> = {};
  for (const t of TOKENS) values[t] = readVar(t, t === "background" || t === "card" ? "#f7f3ea" : "#3a3a3a");
  const charts = CHART_TOKENS.map((t) => readVar(t, "#6b7280"));
  const memo = new Map<string, string>();
  const resolve = (raw: string | undefined, fallback?: string): string => {
    const fb = fallback ?? values.primary!;
    if (!raw) return fb;
    const cached = memo.get(raw);
    if (cached) return cached;
    let out: string | null = null;
    const m = /^var\(--([a-z0-9-]+)\)$/i.exec(raw.trim());
    if (m) out = readVar(m[1]!, fb);
    else if (raw.includes("var(")) {
      // color-mix 等复合表达式：交给浏览器在元素上解析。
      const probe = document.createElement("span");
      probe.style.color = raw;
      el.appendChild(probe);
      out = normalize(getComputedStyle(probe).color);
      probe.remove();
    } else out = normalize(raw);
    const final = out ?? fb;
    memo.set(raw, final);
    return final;
  };
  const background = values.background!;
  const lum = (() => {
    const n = Number.parseInt(background.slice(1), 16);
    return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114;
  })();
  return {
    key: [...Object.values(values), ...charts].join(","),
    dark: lum < 110,
    background,
    card: values.card!,
    foreground: values.foreground!,
    muted: values["muted-foreground"]!,
    primary: values.primary!,
    border: values.border!,
    destructive: values.destructive!,
    warning: values.warning!,
    success: values.success!,
    info: values.info!,
    charts,
    resolve,
  };
}

export function hexToNumber(hex: string): number {
  return Number.parseInt(hex.replace("#", ""), 16) || 0;
}

/** 地形配色从主题推导：海取 info 与底色混合，陆地由卡片色向 chart-8（赭石）过渡。 */
export function terrainPaletteFromTheme(theme: AtlasTheme): { sea: string; landLow: string; landHigh: string; coast: string; river: string } {
  return {
    sea: mixHex(theme.background, theme.info, theme.dark ? 0.32 : 0.22),
    landLow: mixHex(theme.card, theme.success, theme.dark ? 0.16 : 0.12),
    landHigh: mixHex(theme.card, theme.charts[7] ?? theme.muted, theme.dark ? 0.55 : 0.45),
    coast: mixHex(theme.foreground, theme.info, 0.4),
    river: mixHex(theme.background, theme.info, 0.55),
  };
}
