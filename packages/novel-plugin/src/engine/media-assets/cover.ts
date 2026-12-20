import { createHash, randomBytes } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { normalizeChapterRelativePath, readChapterIndex } from "../writing-resource/chapter-layout.js";
import {
  computeMediaFingerprint,
  generateMediaAssetId,
  loadBookCoverDocument,
  loadMediaAssetsIndex,
  MEDIA_ASSETS_ROOT_REL,
  MediaAssetError,
  removeMediaAssetBlob,
  resolveBlobPathChecked,
  resolveBookCoverPathChecked,
  upsertMediaAssetRecord,
  withMediaAssetsWrite,
  writeMediaAssetBinary,
} from "./store.js";
import {
  ALLOWED_COVER_UPLOAD_MIME_TYPES,
  BookCoverSchema,
  BookCoverStoreDocumentSchema,
  MAX_COVER_HISTORY_ITEMS,
  MAX_COVER_THUMBNAIL_BYTES,
  MAX_COVER_THUMBNAIL_HEIGHT,
  MAX_COVER_THUMBNAIL_WIDTH,
  MAX_COVER_UPLOAD_BYTES,
  PutBookCoverInputSchema,
  type AllowedCoverUploadMimeType,
  type BookCover,
  type BookCoverProgressSummary,
  type BookCoverStoreDocument,
  type MediaAssetRecord,
} from "./types.js";

export const BOOK_COVER_ENTITY_REF = {
  scope: "free",
  entityId: "book-cover",
} as const;

export interface InspectedCoverRasterImage {
  readonly ext: "png" | "jpg" | "webp";
  readonly mimeType: AllowedCoverUploadMimeType;
  readonly width?: number;
  readonly height?: number;
}

export function generateBookCoverId(now = Date.now()): string {
  const ts = Math.max(1, Math.trunc(now)).toString(36);
  const rand = randomBytes(4).toString("hex");
  return `cv_${ts}_${rand}`;
}

export function isAllowedCoverUploadMimeType(value: string): value is AllowedCoverUploadMimeType {
  return (ALLOWED_COVER_UPLOAD_MIME_TYPES as readonly string[]).includes(value);
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) + bytes[offset + 1]!;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + (bytes[offset + 1]! << 8) + (bytes[offset + 2]! << 16);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0)
    + (bytes[offset + 1]! << 16)
    + (bytes[offset + 2]! << 8)
    + bytes[offset + 3]!
  );
}

function parseJpegDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | "corrupt" | null {
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (offset + 2 > bytes.byteLength) break;
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 7) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) {
        return "corrupt";
      }
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | "corrupt" | null {
  if (bytes.byteLength < 25) return null;
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X" && bytes.byteLength >= 30) {
    const width = 1 + readUint24LE(bytes, 24);
    const height = 1 + readUint24LE(bytes, 27);
    if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) return "corrupt";
    return { width, height };
  }
  if (chunk === "VP8 " && bytes.byteLength >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
    const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
    if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) return "corrupt";
    return { width, height };
  }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) return "corrupt";
    return { width, height };
  }
  return null;
}

/**
 * 强校验书封原图文件头魔数（仅允许 PNG / JPEG / WebP 光栅图片，拒绝 SVG / HTML / GIF / 音视频）。
 */
export function inspectCoverRasterImage(bytes: Uint8Array): InspectedCoverRasterImage | null {
  if (bytes.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    if (
      bytes.byteLength >= 24
      && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
    ) {
      const width = readUint32BE(bytes, 16);
      const height = readUint32BE(bytes, 20);
      if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) return null;
      return { ext: "png", mimeType: "image/png", width, height };
    }
    return { ext: "png", mimeType: "image/png" };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const dims = parseJpegDimensions(bytes);
    if (dims === "corrupt") return null;
    return {
      ext: "jpg",
      mimeType: "image/jpeg",
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }

  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const dims = parseWebpDimensions(bytes);
    if (dims === "corrupt") return null;
    return {
      ext: "webp",
      mimeType: "image/webp",
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }

  return null;
}

const JPEG_DATA_URL_PATTERN = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/u;

/**
 * 校验书封缩略图：必须是前端 Canvas 裁切生成的 JPEG dataURL，最大 180 KiB，尺寸不超过 320×480。
 */
export function validateCoverThumbnailDataUrl(rawThumbnail: string): string {
  const trimmed = rawThumbnail.trim();
  if (!trimmed) {
    throw new MediaAssetError("INVALID_COVER_THUMBNAIL", "封面缩略图不能为空。", {
      whatHappened: "提交的封面 thumbnail 字段为空。",
      whyItMatters: "书架列表依赖轻量缩略图快速渲染封面画面，不能保存空缩略图。",
      suggestedAction: "在封面编辑器中重新生成裁切预览后再保存。",
    });
  }

  const utf8Bytes = Buffer.byteLength(trimmed, "utf8");
  if (utf8Bytes > MAX_COVER_THUMBNAIL_BYTES) {
    throw new MediaAssetError(
      "COVER_THUMBNAIL_TOO_LARGE",
      `封面缩略图超出 180 KiB 上限（当前 ${(utf8Bytes / 1024).toFixed(1)} KiB）。`,
      {
        whatHappened: `提交的缩略图大小为 ${(utf8Bytes / 1024).toFixed(1)} KiB，超过 180 KiB 上限。`,
        whyItMatters: "过大的 dataURL 缩略图会拖慢书架首屏加载与历史记录读取。",
        suggestedAction: "请使用最大 320×480 的压缩 JPEG 缩略图重新提交。",
      },
    );
  }

  const match = JPEG_DATA_URL_PATTERN.exec(trimmed);
  const base64Payload = match?.[1] ?? "";
  if (!match || base64Payload.length < 4 || base64Payload.length % 4 !== 0) {
    throw new MediaAssetError(
      "INVALID_COVER_THUMBNAIL",
      "封面缩略图必须是合法的 data:image/jpeg;base64 数据地址。",
      {
        whatHappened: "thumbnail 不是合法的 JPEG base64 dataURL 格式。",
        whyItMatters: "拒绝 SVG、HTML、外链或非 JPEG 载荷进入封面缩略图，防止跨站脚本与渲染异常。",
        suggestedAction: "使用封面编辑器裁切生成的 JPEG 缩略图重新保存。",
      },
    );
  }

  const decoded = new Uint8Array(Buffer.from(base64Payload, "base64"));
  if (decoded.byteLength < 4 || decoded[0] !== 0xff || decoded[1] !== 0xd8 || decoded[2] !== 0xff) {
    throw new MediaAssetError(
      "INVALID_COVER_THUMBNAIL",
      "封面缩略图二进制内容未通过 JPEG 魔数校验。",
      {
        whatHappened: "thumbnail 解码后的字节流不是有效的 JPEG 图像。",
        whyItMatters: "防止将伪装成 JPEG dataURL 的脚本或损坏数据存入封面记录。",
        suggestedAction: "重新裁切原图生成有效的 JPEG 缩略图后再试。",
      },
    );
  }

  const dims = parseJpegDimensions(decoded);
  if (dims === "corrupt") {
    throw new MediaAssetError("INVALID_COVER_THUMBNAIL", "封面缩略图 JPEG 尺寸头损坏。", {
      whatHappened: "缩略图中的 JPEG 帧尺寸字段非法。",
      whyItMatters: "损坏的缩略图会导致书架封面空白。",
      suggestedAction: "重新裁切封面生成缩略图后保存。",
    });
  }
  if (dims && (dims.width > MAX_COVER_THUMBNAIL_WIDTH || dims.height > MAX_COVER_THUMBNAIL_HEIGHT)) {
    throw new MediaAssetError(
      "INVALID_COVER_THUMBNAIL",
      `封面缩略图像素尺寸超出上限（${dims.width}×${dims.height}，最大允许 ${MAX_COVER_THUMBNAIL_WIDTH}×${MAX_COVER_THUMBNAIL_HEIGHT}）。`,
      {
        whatHappened: `提交的缩略图尺寸为 ${dims.width}×${dims.height}，超过了 ${MAX_COVER_THUMBNAIL_WIDTH}×${MAX_COVER_THUMBNAIL_HEIGHT} 的规范上限。`,
        whyItMatters: "缩略图仅用于书架与历史列表预览，不能直接塞入高分辨率大图。",
        suggestedAction: "在前端按最大 320×480（2:3）缩放裁切后再保存。",
      },
    );
  }

  return trimmed;
}

export async function uploadBookCoverOriginalAsset(input: {
  readonly bookRoot: string;
  readonly bookId: string;
  readonly contentType: string | undefined;
  readonly bytes: Uint8Array;
  readonly now?: number;
}): Promise<{ readonly assetId: string; readonly asset: MediaAssetRecord }> {
  const declaredMime = (input.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isAllowedCoverUploadMimeType(declaredMime)) {
    throw new MediaAssetError(
      "UNSUPPORTED_COVER_CONTENT_TYPE",
      "不支持的封面原图 Content-Type（仅支持 image/png、image/jpeg、image/webp）。",
      {
        whatHappened: `请求头 Content-Type 为「${input.contentType || "未提供"}」，不在允许列表内。`,
        whyItMatters: "封面原图上传仅接受 PNG、JPEG 或 WebP 光栅图原始字节流。",
        suggestedAction: "使用 image/png、image/jpeg 或 image/webp 格式的图片重新上传。",
      },
    );
  }

  if (input.bytes.byteLength === 0) {
    throw new MediaAssetError("EMPTY_COVER_UPLOAD", "上传的封面图片内容为空。", {
      whatHappened: "请求体字节长度为 0。",
      whyItMatters: "空文件无法作为封面原图存入本书媒体库。",
      suggestedAction: "选择有效的 PNG、JPEG 或 WebP 图片文件重新上传。",
    });
  }

  if (input.bytes.byteLength > MAX_COVER_UPLOAD_BYTES) {
    throw new MediaAssetError(
      "COVER_IMAGE_TOO_LARGE",
      `封面原图体积不能超过 8 MiB（当前 ${(input.bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB）。`,
      {
        whatHappened: `上传的封面图片大小为 ${(input.bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB，超出 8 MiB 上限。`,
        whyItMatters: "限制原图单文件大小可保障作品备份导出与编辑器加载流畅。",
        suggestedAction: "将图片压缩至 8 MiB 以内后重新上传。",
      },
    );
  }

  const detected = inspectCoverRasterImage(input.bytes);
  if (!detected) {
    throw new MediaAssetError(
      "UNSUPPORTED_MEDIA_FORMAT",
      "封面图片未通过文件头魔数校验（仅允许 PNG、JPEG 或 WebP 光栅图片）。",
      {
        whatHappened: "上传的二进制内容不是有效的 PNG、JPEG 或 WebP 图像（已拦截 SVG、脚本、GIF 或非图像载荷）。",
        whyItMatters: "通过文件头魔数校验阻断伪造后缀或伪造 Content-Type 的不安全文件进入资产库。",
        suggestedAction: "确认图片为真实的 PNG、JPG 或 WebP 文件后重试。",
      },
    );
  }

  if (detected.mimeType !== declaredMime) {
    throw new MediaAssetError(
      "COVER_CONTENT_TYPE_MISMATCH",
      `声明的 Content-Type（${declaredMime}）与图片实际魔数格式（${detected.mimeType}）不一致。`,
      {
        whatHappened: `请求声明为 ${declaredMime}，但文件头实际检测为 ${detected.mimeType}。`,
        whyItMatters: "要求声明类型与二进制魔数一致，防止类型混淆。",
        suggestedAction: `按文件真实格式（${detected.mimeType}）重新上传。`,
      },
    );
  }

  const now = input.now ?? Date.now();
  const assetId = generateMediaAssetId(now);
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const written = await writeMediaAssetBinary(input.bookRoot, assetId, input.bytes, "image");
  try {
    const asset = await upsertMediaAssetRecord(input.bookRoot, {
      assetId,
      bookId: input.bookId,
      kind: "image",
      title: "本地上传封面原图",
      status: "ready",
      revision: 1,
      prompt: "",
      providerId: "author-upload",
      protocol: "author-upload",
      model: "",
      fingerprint: computeMediaFingerprint({
        bookId: input.bookId,
        kind: "image",
        providerId: "author-upload",
        model: "",
        prompt: "",
        extra: { source: "cover-upload", sha256 },
      }),
      boundEntityRef: BOOK_COVER_ENTITY_REF,
      fileName: written.fileName,
      mimeType: written.mimeType,
      byteSize: written.byteSize,
      ...(detected.width !== undefined && detected.height !== undefined
        ? { width: detected.width, height: detected.height }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
    return { assetId, asset };
  } catch (error) {
    await removeMediaAssetBlob(input.bookRoot, written.fileName).catch(() => {});
    throw error;
  }
}

/**
 * 基于只读章节索引汇总本书真实字数与卷章结构；缺索引或无已登记章节时返回 undefined（绝不读正文或猜测最近章）。
 */
export async function readBookCoverProgress(bookRoot: string): Promise<BookCoverProgressSummary | undefined> {
  let entries;
  try {
    entries = await readChapterIndex(bookRoot, { readOnly: true });
  } catch {
    return undefined;
  }
  if (entries.length === 0) return undefined;

  let wordCount = 0;
  const volumeDirs = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.wordCount === "number" && Number.isFinite(entry.wordCount) && entry.wordCount > 0) {
      wordCount += Math.trunc(entry.wordCount);
    }
    const normalized = normalizeChapterRelativePath(entry.fileName);
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length > 1) {
      volumeDirs.add(segments[0]!);
    }
  }

  const volume = volumeDirs.size > 0
    ? `${volumeDirs.size} 卷 · ${entries.length} 章`
    : `共 ${entries.length} 章`;
  return { wordCount, volume };
}

export async function getBookCover(
  bookRoot: string,
  options?: { readonly includeHistory?: boolean },
): Promise<
  | { readonly current: BookCover | null; readonly progress?: BookCoverProgressSummary }
  | { readonly current: BookCover | null; readonly history: readonly BookCover[]; readonly progress?: BookCoverProgressSummary }
> {
  const [doc, progress] = await Promise.all([
    loadBookCoverDocument(bookRoot),
    readBookCoverProgress(bookRoot),
  ]);
  if (options?.includeHistory) {
    return {
      current: doc.current,
      history: doc.history,
      ...(progress ? { progress } : {}),
    };
  }
  return {
    current: doc.current,
    ...(progress ? { progress } : {}),
  };
}

async function assertBlobIsReadyRasterImage(bookRoot: string, fileName: string, assetId: string): Promise<void> {
  const blobPath = resolveBlobPathChecked(bookRoot, fileName);
  let fh;
  try {
    fh = await open(blobPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new MediaAssetError("ASSET_NOT_FOUND", `封面引用的媒体资产文件不存在：${assetId}`, {
        whatHappened: `资产「${assetId}」的图像文件在磁盘上不存在。`,
        whyItMatters: "不能将缺失原图文件的资产设为生效封面。",
        suggestedAction: "重新上传原图或选择其他已就绪的候选图片。",
      });
    }
    throw error;
  }
  try {
    const st = await fh.stat();
    if (st.size < 12) {
      throw new MediaAssetError("COVER_ASSET_NOT_IMAGE", `封面引用的资产不是有效图片：${assetId}`, {
        whatHappened: `资产「${assetId}」的原图文件体积异常，无法识别为图片。`,
        whyItMatters: "封面必须绑定有效的 PNG、JPEG 或 WebP 光栅图像资产。",
        suggestedAction: "重新上传或重新生成封面候选图片。",
      });
    }
    const headLen = Math.min(st.size, 64);
    const head = new Uint8Array(headLen);
    const { bytesRead } = await fh.read(head, 0, headLen, 0);
    // PNG / WebP 前 30 字节即可识别魔数；JPEG 只需前 3 字节 FF D8 FF（避免只读 64 字节时把截断的 SOF 判为损坏）
    const slice = head.subarray(0, bytesRead);
    const isPng =
      slice.byteLength >= 8
      && slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47
      && slice[4] === 0x0d && slice[5] === 0x0a && slice[6] === 0x1a && slice[7] === 0x0a;
    const isJpeg = slice.byteLength >= 3 && slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff;
    const isWebp =
      slice.byteLength >= 12
      && slice[0] === 0x52 && slice[1] === 0x49 && slice[2] === 0x46 && slice[3] === 0x46
      && slice[8] === 0x57 && slice[9] === 0x45 && slice[10] === 0x42 && slice[11] === 0x50;
    if (!isPng && !isJpeg && !isWebp) {
      throw new MediaAssetError("COVER_ASSET_NOT_IMAGE", `封面引用的资产不是受支持的光栅图片：${assetId}`, {
        whatHappened: `资产「${assetId}」的二进制文件不是有效的 PNG、JPEG 或 WebP 图像。`,
        whyItMatters: "封面仅允许引用通过魔数校验的光栅图片资产。",
        suggestedAction: "请选择本书媒体库中已就绪的图片资产。",
      });
    }
  } finally {
    await fh.close();
  }
}

/**
 * 按书原子校验 CAS（expectedId）并应用新封面（含回退选用历史版本），维护有界可恢复历史链。
 * 缩略图与封面记录独立存于 story/media-assets/cover.json，绝不写入 book.json。
 */
export async function applyBookCover(input: {
  readonly bookRoot: string;
  readonly bookId: string;
  readonly body: unknown;
  readonly now?: number;
}): Promise<{ readonly current: BookCover }> {
  const parsed = PutBookCoverInputSchema.parse(input.body);
  const thumbnail = validateCoverThumbnailDataUrl(parsed.thumbnail);

  return withMediaAssetsWrite(input.bookRoot, async () => {
    const doc = await loadBookCoverDocument(input.bookRoot);
    const currentId = doc.current?.id ?? null;
    if (parsed.expectedId !== currentId) {
      throw new MediaAssetError(
        "COVER_VERSION_CONFLICT",
        "本书封面已在其他窗口或请求中更新，请刷新后重试。",
        {
          whatHappened: `提交的 expectedId（${parsed.expectedId ?? "null"}）与当前生效版本（${currentId ?? "null"}）不一致。`,
          whyItMatters: "按书原子比较并交换（CAS）可防止并发编辑或过期页面静默覆盖最新封面。",
          suggestedAction: "重新载入最新封面状态后再确认应用。",
        },
        { currentId },
      );
    }

    const idx = await loadMediaAssetsIndex(input.bookRoot);
    const asset = idx.assets.find((item) => item.assetId === parsed.assetId);
    if (!asset || asset.bookId !== input.bookId) {
      throw new MediaAssetError("ASSET_NOT_FOUND", `在本书媒体库中找不到图片资产：${parsed.assetId}`, {
        whatHappened: `资产「${parsed.assetId}」不存在于本书媒体库（或不属于本书）。`,
        whyItMatters: "封面只能引用本书媒体资产库内登记的资产，严禁跨书引用。",
        suggestedAction: "请先在本书上传原图或生成候选封面，再点击应用。",
      });
    }
    if (asset.kind !== "image") {
      throw new MediaAssetError("COVER_ASSET_NOT_IMAGE", `封面只能引用图片资产（实际为 ${asset.kind}）。`, {
        whatHappened: `资产「${parsed.assetId}」的类型为 ${asset.kind}，不是图片（image）。`,
        whyItMatters: "音视频与分镜资产不能直接作为书籍封面使用。",
        suggestedAction: "请选择本书媒体库中类型为 image 的图片资产。",
      });
    }
    if (asset.status !== "ready" || !asset.fileName) {
      throw new MediaAssetError("COVER_ASSET_NOT_READY", `引用的封面图片尚未就绪（当前状态：${asset.status}）。`, {
        whatHappened: `资产「${parsed.assetId}」当前状态为 ${asset.status}，尚未完成落盘。`,
        whyItMatters: "只有生成成功或上传完成的就绪（ready）图片才能设为生效封面。",
        suggestedAction: "等待图片生成完成，或换选其他已就绪的图片后再应用。",
      });
    }

    await assertBlobIsReadyRasterImage(input.bookRoot, asset.fileName, asset.assetId);

    const now = input.now ?? Date.now();
    const nextCover: BookCover = BookCoverSchema.parse({
      id: generateBookCoverId(now),
      assetId: parsed.assetId,
      thumbnail,
      showText: parsed.showText,
      author: parsed.author,
      crop: parsed.crop,
    });

    const baseHistory = doc.current && !doc.history.some((item) => item.id === doc.current!.id)
      ? [doc.current, ...doc.history]
      : doc.history;
    const nextHistory = [
      nextCover,
      ...baseHistory.filter((item) => item.id !== nextCover.id),
    ].slice(0, MAX_COVER_HISTORY_ITEMS);

    const nextDoc: BookCoverStoreDocument = BookCoverStoreDocumentSchema.parse({
      schemaVersion: 1,
      updatedAt: now,
      current: nextCover,
      history: nextHistory,
    });

    await mkdir(join(input.bookRoot, MEDIA_ASSETS_ROOT_REL), { recursive: true });
    await writeFileAtomic(resolveBookCoverPathChecked(input.bookRoot), `${JSON.stringify(nextDoc, null, 2)}\n`);
    return { current: nextCover };
  });
}
