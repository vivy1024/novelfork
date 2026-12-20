/**
 * 书封裁切几何计算、上传图像魔数/尺寸探测与 Canvas 纯画面缩略图编码。
 *
 * 契约约束：
 * - 本地上传仅允许 image/png、image/jpeg、image/webp，最大 8 MiB。
 * - crop 使用原图像素坐标 { x, y, width, height }。
 * - 缩略图由前端 Canvas 裁切生成，不叠字，JPEG dataURL，最大 320×480（2:3），最多 180 KiB。
 * - 本文件含 Canvas 调用（.getContext），严禁出现任何写死色值，满足 drawing-color-guard。
 */

export const ALLOWED_COVER_UPLOAD_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type AllowedCoverUploadMime = (typeof ALLOWED_COVER_UPLOAD_MIMES)[number];

export const MAX_COVER_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_THUMBNAIL_WIDTH = 320;
export const MAX_THUMBNAIL_HEIGHT = 480;
export const MAX_THUMBNAIL_BYTES = 180 * 1024;
export const COVER_ASPECT_WIDTH = 2;
export const COVER_ASPECT_HEIGHT = 3;

export interface CoverCrop {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DetectedUploadImage {
  readonly mimeType: AllowedCoverUploadMime;
  readonly width: number | null;
  readonly height: number | null;
}

export interface RenderedThumbnail {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
}

export function isAllowedCoverUploadMime(value: string): value is AllowedCoverUploadMime {
  return (ALLOWED_COVER_UPLOAD_MIMES as readonly string[]).includes(value);
}

function startsWithAsciiCaseInsensitive(bytes: Uint8Array, prefix: string): boolean {
  let offset = 0;
  // 跳过前导空白与 UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  while (offset < bytes.length && (bytes[offset] === 0x20 || bytes[offset] === 0x09 || bytes[offset] === 0x0a || bytes[offset] === 0x0d)) {
    offset += 1;
  }
  if (bytes.length - offset < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    const code = bytes[offset + i]!;
    const lower = code >= 0x41 && code <= 0x5a ? code + 32 : code;
    if (lower !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function isDisallowedKnownSignature(bytes: Uint8Array): boolean {
  // 拦截伪装成图片的 SVG / HTML / XML / 脚本 / GIF / PDF / ZIP
  if (
    startsWithAsciiCaseInsensitive(bytes, "<svg")
    || startsWithAsciiCaseInsensitive(bytes, "<?xml")
    || startsWithAsciiCaseInsensitive(bytes, "<!doctype")
    || startsWithAsciiCaseInsensitive(bytes, "<html")
    || startsWithAsciiCaseInsensitive(bytes, "<script")
    || startsWithAsciiCaseInsensitive(bytes, "gif87a")
    || startsWithAsciiCaseInsensitive(bytes, "gif89a")
    || startsWithAsciiCaseInsensitive(bytes, "%pdf-")
  ) {
    return true;
  }
  // ZIP / Archive: PK\x03\x04 or PK\x05\x06
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
    return true;
  }
  // BMP: BM
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }
  return false;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0)
    + (bytes[offset + 1]! << 16)
    + (bytes[offset + 2]! << 8)
    + bytes[offset + 3]!
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) + bytes[offset + 1]!;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + (bytes[offset + 1]! << 8) + (bytes[offset + 2]! << 16);
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 7) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X") {
    const width = 1 + readUint24LE(bytes, 24);
    const height = 1 + readUint24LE(bytes, 27);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
    const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * 校验本地待上传文件：检查 8 MiB 上限、识别 PNG / JPEG / WebP 魔数与尺寸，拒绝 SVG/HTML/GIF 等非允许格式。
 */
export async function validateAndInspectUploadFile(file: File): Promise<DetectedUploadImage> {
  if (file.size <= 0) {
    throw new Error("所选图片文件为空，请选择有效的 PNG、JPEG 或 WebP 图片。");
  }
  if (file.size > MAX_COVER_UPLOAD_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    throw new Error(`图片不能超过 8 MiB（当前 ${sizeMb} MiB），请压缩或裁剪后再上传。`);
  }

  // 只读取前 64 KiB 即可完成魔数校验与绝大部分 PNG/JPEG/WebP 头部尺寸读取
  const headSlice = file.slice(0, 65_536);
  const bytes = new Uint8Array(await headSlice.arrayBuffer());

  if (isDisallowedKnownSignature(bytes)) {
    throw new Error("仅支持 PNG、JPEG 或 WebP 格式图片，不接受 SVG、GIF 或网页脚本文件。");
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    let width: number | null = null;
    let height: number | null = null;
    if (bytes.length >= 24) {
      const w = readUint32BE(bytes, 16);
      const h = readUint32BE(bytes, 20);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mimeType: "image/png", width, height };
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const dims = parseJpegDimensions(bytes);
    return { mimeType: "image/jpeg", width: dims?.width ?? null, height: dims?.height ?? null };
  }

  // WebP: RIFF .... WEBP
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const dims = parseWebpDimensions(bytes);
    return { mimeType: "image/webp", width: dims?.width ?? null, height: dims?.height ?? null };
  }

  const normalizedType = file.type.trim().toLowerCase();
  if (isAllowedCoverUploadMime(normalizedType)) {
    return { mimeType: normalizedType, width: null, height: null };
  }

  throw new Error("仅支持 PNG、JPEG 或 WebP 格式图片。");
}

function normalizeImageDimensions(naturalWidth: number, naturalHeight: number): { imgW: number; imgH: number } {
  const imgW = Math.max(1, Math.floor(Number.isFinite(naturalWidth) ? naturalWidth : 1));
  const imgH = Math.max(1, Math.floor(Number.isFinite(naturalHeight) ? naturalHeight : 1));
  return { imgW, imgH };
}

/**
 * 计算原图内居中最大 2:3 裁切区域（原图像素坐标）。
 */
export function computeDefaultCoverCrop(naturalWidth: number, naturalHeight: number): CoverCrop {
  const { imgW, imgH } = normalizeImageDimensions(naturalWidth, naturalHeight);
  const maxUnit = Math.floor(Math.min(imgW / COVER_ASPECT_WIDTH, imgH / COVER_ASPECT_HEIGHT));
  if (maxUnit < 1) {
    return { x: 0, y: 0, width: imgW, height: imgH };
  }
  const width = maxUnit * COVER_ASPECT_WIDTH;
  const height = maxUnit * COVER_ASPECT_HEIGHT;
  const x = Math.floor((imgW - width) / 2);
  const y = Math.floor((imgH - height) / 2);
  return { x, y, width, height };
}

/**
 * 将任意 crop 约束在原图尺寸范围内（保持整数原图像素，越界时按 2:3 收敛）。
 */
export function clampCoverCrop(crop: CoverCrop, naturalWidth: number, naturalHeight: number): CoverCrop {
  const { imgW, imgH } = normalizeImageDimensions(naturalWidth, naturalHeight);
  const maxUnit = Math.floor(Math.min(imgW / COVER_ASPECT_WIDTH, imgH / COVER_ASPECT_HEIGHT));
  if (maxUnit < 1) {
    return { x: 0, y: 0, width: imgW, height: imgH };
  }

  let rawW = Number.isFinite(crop.width) ? Math.round(crop.width) : 0;
  let rawH = Number.isFinite(crop.height) ? Math.round(crop.height) : 0;
  if (rawW <= 0 || rawH <= 0) {
    return computeDefaultCoverCrop(imgW, imgH);
  }

  // 若传入已是合法且不越界的整数选区（如服务端历史记录回读），保留其精确像素，仅修正平移越界
  if (rawW <= imgW && rawH <= imgH) {
    const ratioDiff = Math.abs(rawW / rawH - COVER_ASPECT_WIDTH / COVER_ASPECT_HEIGHT);
    if (ratioDiff <= 0.04) {
      const x = Math.min(Math.max(0, Math.round(Number.isFinite(crop.x) ? crop.x : 0)), imgW - rawW);
      const y = Math.min(Math.max(0, Math.round(Number.isFinite(crop.y) ? crop.y : 0)), imgH - rawH);
      return { x, y, width: rawW, height: rawH };
    }
  }

  const requestedUnit = Math.round(Math.min(rawW / COVER_ASPECT_WIDTH, rawH / COVER_ASPECT_HEIGHT));
  const minUnit = Math.min(maxUnit, Math.max(1, Math.floor(maxUnit / 3)));
  const unit = Math.min(maxUnit, Math.max(minUnit, requestedUnit));
  rawW = unit * COVER_ASPECT_WIDTH;
  rawH = unit * COVER_ASPECT_HEIGHT;
  const x = Math.min(Math.max(0, Math.round(Number.isFinite(crop.x) ? crop.x : 0)), imgW - rawW);
  const y = Math.min(Math.max(0, Math.round(Number.isFinite(crop.y) ? crop.y : 0)), imgH - rawH);
  return { x, y, width: rawW, height: rawH };
}

/**
 * 计算当前裁切框相对最大 2:3 框的缩放倍率（100% ~ 300%）。
 */
export function getCoverCropZoomPercent(crop: CoverCrop, naturalWidth: number, naturalHeight: number): number {
  const maxCrop = computeDefaultCoverCrop(naturalWidth, naturalHeight);
  if (crop.width <= 0 || maxCrop.width <= 0) return 100;
  const pct = Math.round((maxCrop.width / crop.width) * 100);
  return Math.min(300, Math.max(100, pct));
}

/**
 * 围绕当前裁切中心按指定缩放百分比（100 ~ 300）调整 2:3 裁切框。
 */
export function setCoverCropZoomPercent(
  crop: CoverCrop,
  zoomPercent: number,
  naturalWidth: number,
  naturalHeight: number,
): CoverCrop {
  const { imgW, imgH } = normalizeImageDimensions(naturalWidth, naturalHeight);
  const maxUnit = Math.floor(Math.min(imgW / COVER_ASPECT_WIDTH, imgH / COVER_ASPECT_HEIGHT));
  if (maxUnit < 1) {
    return { x: 0, y: 0, width: imgW, height: imgH };
  }
  const clampedZoom = Math.min(300, Math.max(100, zoomPercent));
  const minUnit = Math.max(1, Math.floor(maxUnit / 3));
  const nextUnit = Math.min(maxUnit, Math.max(minUnit, Math.round((maxUnit * 100) / clampedZoom)));
  const width = nextUnit * COVER_ASPECT_WIDTH;
  const height = nextUnit * COVER_ASPECT_HEIGHT;

  const centerX = crop.x + crop.width / 2;
  const centerY = crop.y + crop.height / 2;
  const x = Math.min(Math.max(0, Math.round(centerX - width / 2)), imgW - width);
  const y = Math.min(Math.max(0, Math.round(centerY - height / 2)), imgH - height);
  return { x, y, width, height };
}

/**
 * 按原图像素偏移平移裁切框，不改变裁切宽高。
 */
export function panCoverCrop(
  crop: CoverCrop,
  deltaX: number,
  deltaY: number,
  naturalWidth: number,
  naturalHeight: number,
): CoverCrop {
  const safe = clampCoverCrop(crop, naturalWidth, naturalHeight);
  const { imgW, imgH } = normalizeImageDimensions(naturalWidth, naturalHeight);
  const x = Math.min(Math.max(0, Math.round(safe.x + deltaX)), Math.max(0, imgW - safe.width));
  const y = Math.min(Math.max(0, Math.round(safe.y + deltaY)), Math.max(0, imgH - safe.height));
  return { x, y, width: safe.width, height: safe.height };
}

export function cropsEqual(a: CoverCrop | null | undefined, b: CoverCrop | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * 校验一个已保存的缩略图是否为合规的 JPEG dataURL（且不超 180 KiB）。
 */
export function isValidCoverThumbnailDataUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/u.test(trimmed)) return false;
  return utf8ByteLength(trimmed) <= MAX_THUMBNAIL_BYTES;
}

/**
 * 使用前端 Canvas 将原图的 crop 选区裁切并编码为不叠字的 JPEG dataURL：
 * - 最大尺寸 320×480（严格 2:3 整数像素）
 * - dataURL UTF-8 字节长度（从而也保证解码后二进制字节数）不超过 180 KiB
 */
export function renderCoverThumbnailDataUrl(
  image: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  crop: CoverCrop,
): RenderedThumbnail {
  if (typeof document === "undefined") {
    throw new Error("当前运行环境缺少 DOM，无法生成封面缩略图。");
  }
  const safeCrop = clampCoverCrop(crop, naturalWidth, naturalHeight);
  const maxOutUnit = Math.max(
    1,
    Math.min(
      MAX_THUMBNAIL_WIDTH / COVER_ASPECT_WIDTH,
      Math.round(Math.min(safeCrop.width / COVER_ASPECT_WIDTH, safeCrop.height / COVER_ASPECT_HEIGHT)),
    ),
  );

  const paperBg =
    typeof getComputedStyle === "function"
      ? getComputedStyle(document.documentElement).getPropertyValue("--nf-paper").trim()
      : "";

  const scales = [1, 0.85, 0.7, 0.55, 0.4] as const;
  const qualities = [0.88, 0.78, 0.68, 0.56, 0.44, 0.32] as const;

  for (const scale of scales) {
    const unit = Math.max(1, Math.floor(maxOutUnit * scale));
    const outW = Math.min(MAX_THUMBNAIL_WIDTH, unit * COVER_ASPECT_WIDTH);
    const outH = Math.min(MAX_THUMBNAIL_HEIGHT, unit * COVER_ASPECT_HEIGHT);
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("当前浏览器环境不支持 Canvas 2D 裁切，无法生成封面缩略图。");
    }
    if (paperBg) {
      ctx.fillStyle = paperBg;
      ctx.fillRect(0, 0, outW, outH);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // 仅绘制原图裁切选区，不绘制任何书名或作者名叠字
    ctx.drawImage(
      image,
      safeCrop.x,
      safeCrop.y,
      safeCrop.width,
      safeCrop.height,
      0,
      0,
      outW,
      outH,
    );

    for (const quality of qualities) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (!dataUrl.startsWith("data:image/jpeg;base64,")) {
        throw new Error("浏览器未能输出 JPEG 格式的封面缩略图。");
      }
      const byteLength = utf8ByteLength(dataUrl);
      if (byteLength <= MAX_THUMBNAIL_BYTES) {
        return { dataUrl, width: outW, height: outH, byteLength };
      }
    }
  }

  throw new Error("裁切后的封面缩略图超出 180 KiB 上限，请缩小裁切范围或更换图片后再试。");
}
