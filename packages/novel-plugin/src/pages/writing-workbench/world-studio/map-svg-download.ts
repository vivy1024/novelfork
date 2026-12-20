/**
 * 2D 地图 SVG 下载助手：由地图数据生成独立 SVG（不截 DOM），以 Blob + a[download] 触发下载。
 *
 * 图章几何取自画布同一套矢量图章库，保证导出与画布图章外形一致。
 * 失败（星球 / 星图、图不存在）原样返回带三段式说明的结果，由宿主以行内提示展示。
 */

import {
  renderWorldMapSvg,
  type MapSvgExportStats,
  type RenderWorldMapSvgOptions,
} from "../../../engine/world-map/map-svg-export";
import type { CanvasExplanation } from "../../../engine/canvas-collab/types";
import { MAP_STAMP_BY_KIND } from "./map-drawing-kit";
import type { WorldAtlasDocument } from "./world-map-client-types";

export type DownloadWorldMapSvgResult =
  | { readonly ok: true; readonly fileName: string; readonly stats: MapSvgExportStats }
  | { readonly ok: false; readonly error: string; readonly explanation: CanvasExplanation };

const DEFAULT_FILE_STEM = "世界地图";

/**
 * 文件名清洗：去掉路径分隔符、Windows 保留字符与控制字符，折叠空白，
 * 去掉首尾的点与空格，避开 Windows 保留设备名，限长 80 字，统一补 `.svg` 后缀。
 */
export function sanitizeSvgFileName(raw: string | undefined): string {
  let stem = (raw ?? "")
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F<>:"/\\|?*]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/\.svg$/iu, "")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/iu.test(stem)) stem = `${stem}_`;
  const chars = Array.from(stem);
  if (chars.length > 80) stem = chars.slice(0, 80).join("").trim();
  return `${stem || DEFAULT_FILE_STEM}.svg`;
}

export function buildWorldMapSvg(
  doc: WorldAtlasDocument,
  mapId: string,
  options: Omit<RenderWorldMapSvgOptions, "stampGlyphs"> = {},
) {
  return renderWorldMapSvg(doc, mapId, { ...options, stampGlyphs: MAP_STAMP_BY_KIND });
}

export function downloadWorldMapSvg(
  doc: WorldAtlasDocument,
  mapId: string,
  fileName?: string,
  options: Omit<RenderWorldMapSvgOptions, "stampGlyphs"> = {},
): DownloadWorldMapSvgResult {
  const result = buildWorldMapSvg(doc, mapId, options);
  if (!result.ok) return { ok: false, error: result.error, explanation: result.explanation };

  const mapName = doc.maps.find((map) => map.id === mapId)?.name;
  const name = sanitizeSvgFileName(fileName ?? (mapName ? `${mapName}${options.asOfChapter ? `-第${options.asOfChapter}章` : ""}` : undefined));
  const blob = new Blob([result.svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // 部分浏览器在 click 后异步读取 Blob，延后释放。
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return { ok: true, fileName: name, stats: result.stats };
}
