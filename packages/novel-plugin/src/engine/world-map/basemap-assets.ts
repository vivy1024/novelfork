/**
 * 自定义世界地图底图二进制资源安全存取（Phase B）。
 *
 * - 存储路径：`<bookRoot>/story/world-map-assets/<fileName>`
 * - 仅允许经过文件头魔数验证的安全光栅图片（PNG / JPEG / WebP），拒绝 SVG 与任意脚本文件防 XSS；
 * - 单文件上限 8 MiB；文件名由系统生成，读取/删除一律经过严格白名单防止路径穿越。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { WorldMapError } from "./store.js";

export const WORLD_MAP_ASSETS_RELATIVE_DIR = join("story", "world-map-assets");
export const MAX_BASEMAP_ASSET_BYTES = 8 * 1024 * 1024;

const SAFE_ASSET_NAME_PATTERN = /^[a-zA-Z0-9._-]+\.(?:png|jpg|webp)$/u;

export interface DetectedBasemapImage {
  readonly ext: "png" | "jpg" | "webp";
  readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
  readonly width?: number;
  readonly height?: number;
}

/** 校验图片文件头魔数并尽量解析 PNG/WebP 尺寸（不信任前端声明的 Content-Type 或后缀）。 */
export function detectSafeBasemapImage(bytes: Uint8Array): DetectedBasemapImage | null {
  if (bytes.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    let width: number | undefined;
    let height: number | undefined;
    if (bytes.byteLength >= 24 && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const w = view.getUint32(16, false);
      const h = view.getUint32(20, false);
      if (w > 0 && w <= 16_000 && h > 0 && h <= 16_000) {
        width = w;
        height = h;
      }
    }
    return { ext: "png", mimeType: "image/png", ...(width && height ? { width, height } : {}) };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg" };
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: "webp", mimeType: "image/webp" };
  }

  return null;
}

export function isSafeBasemapAssetName(fileName: string): boolean {
  const trimmed = fileName.trim();
  return SAFE_ASSET_NAME_PATTERN.test(trimmed) && !trimmed.includes("..");
}

export function mimeTypeForBasemapAssetName(fileName: string): string {
  if (fileName.endsWith(".png")) return "image/png";
  if (fileName.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

export interface SavedBasemapAsset {
  readonly fileName: string;
  readonly mimeType: string;
  readonly size: number;
  readonly width?: number;
  readonly height?: number;
}

export async function saveWorldMapBasemapAsset(
  bookRoot: string,
  input: { readonly bytes: Uint8Array },
): Promise<SavedBasemapAsset> {
  if (input.bytes.byteLength === 0) {
    throw new WorldMapError("上传的底图文件为空。", "WORLD_MAP_INVALID_INPUT");
  }
  if (input.bytes.byteLength > MAX_BASEMAP_ASSET_BYTES) {
    throw new WorldMapError("自定义底图体积不能超过 8 MiB。", "WORLD_MAP_PAYLOAD_TOO_LARGE");
  }
  const detected = detectSafeBasemapImage(input.bytes);
  if (!detected) {
    throw new WorldMapError(
      "不支持的底图格式：仅允许 PNG、JPEG 或 WebP 光栅图片。",
      "WORLD_MAP_INVALID_INPUT",
      {
        what: "上传的文件不是有效的 PNG / JPEG / WebP 图片。",
        why: "为防止脚本注入与渲染异常，底图只接受经过文件头校验的安全光栅图片。",
        next: "将地图导出为 PNG、JPG 或 WebP 后重新上传。",
      },
    );
  }
  const dir = join(bookRoot, WORLD_MAP_ASSETS_RELATIVE_DIR);
  await mkdir(dir, { recursive: true });
  const stamp = Date.now().toString(36);
  const rand = randomUUID().slice(0, 8);
  const fileName = `basemap-${stamp}-${rand}.${detected.ext}`;
  const targetPath = join(dir, fileName);
  const tmpPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmpPath, input.bytes);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  return {
    fileName,
    mimeType: detected.mimeType,
    size: input.bytes.byteLength,
    ...(detected.width && detected.height ? { width: detected.width, height: detected.height } : {}),
  };
}

export async function readWorldMapBasemapAsset(
  bookRoot: string,
  fileName: string,
): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
  const clean = fileName.trim();
  if (!isSafeBasemapAssetName(clean)) {
    throw new WorldMapError("底图文件名不合法。", "WORLD_MAP_INVALID_INPUT");
  }
  const fullPath = join(bookRoot, WORLD_MAP_ASSETS_RELATIVE_DIR, clean);
  const bytes = await readFile(fullPath).catch(() => null);
  if (!bytes) {
    throw new WorldMapError(`找不到底图文件：${clean}`, "WORLD_MAP_NOT_FOUND");
  }
  return {
    bytes,
    mimeType: mimeTypeForBasemapAssetName(clean),
  };
}

export async function deleteWorldMapBasemapAsset(bookRoot: string, fileName: string): Promise<boolean> {
  const clean = fileName.trim();
  if (!isSafeBasemapAssetName(clean)) {
    throw new WorldMapError("底图文件名不合法。", "WORLD_MAP_INVALID_INPUT");
  }
  const fullPath = join(bookRoot, WORLD_MAP_ASSETS_RELATIVE_DIR, clean);
  try {
    await unlink(fullPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
