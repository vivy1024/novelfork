import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import {
  BookCoverStoreDocumentSchema,
  MEDIA_ASSET_ID_PATTERN,
  MediaAssetsIndexSchema,
  MediaAssetRecordSchema,
  type BookCoverStoreDocument,
  type MediaAssetEntityRef,
  type MediaAssetKind,
  type MediaAssetRecord,
  type MediaAssetsIndex,
  type ToolSafeMediaAssetReceipt,
} from "./types.js";

export const MEDIA_ASSETS_ROOT_REL = join("story", "media-assets");
export const MEDIA_ASSETS_INDEX_REL = join(MEDIA_ASSETS_ROOT_REL, "index.json");
export const MEDIA_ASSETS_BLOBS_REL = join(MEDIA_ASSETS_ROOT_REL, "blobs");
export const BOOK_COVER_REL = join(MEDIA_ASSETS_ROOT_REL, "cover.json");

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 120 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 30 * 1024 * 1024;

export interface DetectedMediaFormat {
  readonly ext: string;
  readonly mimeType: string;
  readonly category: "image" | "video" | "audio";
}

export class MediaAssetError extends Error {
  readonly code: string;
  readonly explanation: { readonly whatHappened: string; readonly whyItMatters: string; readonly suggestedAction: string };
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: string,
    message: string,
    explanation: { readonly whatHappened: string; readonly whyItMatters: string; readonly suggestedAction: string },
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "MediaAssetError";
    this.code = code;
    this.explanation = explanation;
    if (details) this.details = details;
  }
}

/**
 * 魔数强校验二进制媒体格式（拒收 SVG / HTML / 脚本等不安全载荷）。
 */
export function detectMediaFormat(bytes: Uint8Array): DetectedMediaFormat | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { ext: "png", mimeType: "image/png", category: "image" };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg", category: "image" };
  }
  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: "webp", mimeType: "image/webp", category: "image" };
  }
  // WAV: RIFF .... WAVE
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    return { ext: "wav", mimeType: "audio/wav", category: "audio" };
  }
  // WebM / Matroska EBML: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { ext: "webm", mimeType: "video/webm", category: "video" };
  }
  // ISO BMFF (MP4 / M4A): bytes[4..7] == 'ftyp'
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (brand === "M4A " || brand === "M4B ") {
      return { ext: "m4a", mimeType: "audio/mp4", category: "audio" };
    }
    return { ext: "mp4", mimeType: "video/mp4", category: "video" };
  }
  // OGG: OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { ext: "ogg", mimeType: "audio/ogg", category: "audio" };
  }
  // MP3: ID3 or frame sync FF FB / FF F3 / FF F2
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
    || (bytes[0] === 0xff && (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))
  ) {
    return { ext: "mp3", mimeType: "audio/mpeg", category: "audio" };
  }
  return null;
}

export function generateMediaAssetId(now = Date.now()): string {
  const ts = Math.max(1, Math.trunc(now)).toString(36);
  const rand = randomBytes(4).toString("hex");
  return `ma_${ts}_${rand}`;
}

export function computeMediaFingerprint(input: {
  readonly bookId: string;
  readonly kind: MediaAssetKind;
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly extra?: Record<string, unknown>;
}): string {
  const canonical = JSON.stringify({
    bookId: input.bookId,
    kind: input.kind,
    providerId: input.providerId,
    model: input.model,
    prompt: input.prompt.trim(),
    extra: input.extra ?? {},
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

const bookQueues = new Map<string, Promise<void>>();

export async function withMediaAssetsWrite<T>(bookRoot: string, task: () => Promise<T>): Promise<T> {
  const abs = resolve(bookRoot);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const previous = bookQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.then(() => gate);
  bookQueues.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (bookQueues.get(key) === tail) bookQueues.delete(key);
  }
}

export function assertSafeAssetId(assetId: string): void {
  if (!MEDIA_ASSET_ID_PATTERN.test(assetId)) {
    throw new MediaAssetError("INVALID_ASSET_ID", `无效的媒体资产 ID：${assetId}`, {
      whatHappened: `资产标识「${assetId}」不符合安全格式规范。`,
      whyItMatters: "只允许读取由系统生成并登记在册的资产 ID，防止路径穿越访问书库外的任意文件。",
      suggestedAction: "请使用媒体库或工具返回的合法 assetId。",
    });
  }
}

export function resolveBlobPathChecked(bookRoot: string, fileName: string): string {
  if (!/^[a-zA-Z0-9._-]{4,120}$/u.test(fileName) || fileName.includes("..")) {
    throw new MediaAssetError("INVALID_ASSET_FILENAME", "非法的资产文件名。", {
      whatHappened: "资产文件名包含不允许的字符或路径片段。",
      whyItMatters: "所有媒体文件必须严格限制在 story/media-assets/blobs/ 目录内。",
      suggestedAction: "重新生成或重新导入该媒体资产。",
    });
  }
  const blobsDir = resolve(bookRoot, MEDIA_ASSETS_BLOBS_REL);
  const target = resolve(blobsDir, fileName);
  const prefix = blobsDir.endsWith(sep) ? blobsDir : `${blobsDir}${sep}`;
  if (!target.startsWith(prefix)) {
    throw new MediaAssetError("PATH_TRAVERSAL_BLOCKED", "资产路径越界，已拒绝访问。", {
      whatHappened: "解析后的文件路径超出了本书媒体资产目录。",
      whyItMatters: "防止路径穿越读取或覆盖本书之外的文件。",
      suggestedAction: "检查资产索引是否被手工篡改。",
    });
  }
  return target;
}

export function resolveBookCoverPathChecked(bookRoot: string): string {
  const mediaDir = resolve(bookRoot, MEDIA_ASSETS_ROOT_REL);
  const target = resolve(mediaDir, "cover.json");
  const prefix = mediaDir.endsWith(sep) ? mediaDir : `${mediaDir}${sep}`;
  if (!target.startsWith(prefix)) {
    throw new MediaAssetError("PATH_TRAVERSAL_BLOCKED", "封面状态路径越界，已拒绝访问。", {
      whatHappened: "解析后的封面记录路径超出了本书媒体资产目录。",
      whyItMatters: "防止路径穿越读取或覆盖本书之外的文件。",
      suggestedAction: "从作品列表重新进入本书后再试。",
    });
  }
  return target;
}

export async function loadBookCoverDocument(bookRoot: string): Promise<BookCoverStoreDocument> {
  const path = resolveBookCoverPathChecked(bookRoot);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemaVersion: 1, updatedAt: 0, current: null, history: [] };
    }
    throw error;
  }
  try {
    return BookCoverStoreDocumentSchema.parse(JSON.parse(raw));
  } catch {
    throw new MediaAssetError("COVER_STATE_CORRUPTED", "本书封面记录无法解析，已拒绝覆盖或清理关联资产。", {
      whatHappened: "story/media-assets/cover.json 结构损坏或已被非预期修改。",
      whyItMatters: "继续写入或删除资产可能破坏历史封面引用，导致已生效封面丢失。",
      suggestedAction: "备份并检查 story/media-assets/cover.json 后重试。",
    });
  }
}

export async function assertMediaAssetNotReferencedByCover(bookRoot: string, assetId: string): Promise<void> {
  const doc = await loadBookCoverDocument(bookRoot);
  const usedByCurrent = doc.current?.assetId === assetId;
  const usedByHistory = doc.history.some((entry) => entry.assetId === assetId);
  if (!usedByCurrent && !usedByHistory) return;
  throw new MediaAssetError(
    "ASSET_IN_USE",
    usedByCurrent
      ? `媒体资产「${assetId}」正在作为本书当前封面使用，不能删除或就地覆写。`
      : `媒体资产「${assetId}」被本书历史封面版本引用，不能删除或就地覆写。`,
    {
      whatHappened: usedByCurrent
        ? `资产「${assetId}」正被本书当前生效的封面引用。`
        : `资产「${assetId}」仍保存在本书封面历史版本链中，用于随时回退恢复。`,
      whyItMatters: "删除或原地重生成该资产会导致当前封面或历史封面回退失效。",
      suggestedAction: "如需更换画面，请上传或新生成一张候选图片并应用为新封面。",
    },
  );
}

export async function loadMediaAssetsIndex(bookRoot: string): Promise<MediaAssetsIndex> {
  const path = join(bookRoot, MEDIA_ASSETS_INDEX_REL);
  try {
    const raw = await readFile(path, "utf8");
    return MediaAssetsIndexSchema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemaVersion: 1, revision: 0, assets: [] };
    }
    throw error;
  }
}

async function saveMediaAssetsIndexLocked(bookRoot: string, index: MediaAssetsIndex): Promise<MediaAssetsIndex> {
  const next: MediaAssetsIndex = {
    schemaVersion: 1,
    revision: index.revision + 1,
    assets: index.assets,
  };
  await mkdir(join(bookRoot, MEDIA_ASSETS_ROOT_REL), { recursive: true });
  await writeFileAtomic(join(bookRoot, MEDIA_ASSETS_INDEX_REL), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export async function upsertMediaAssetRecord(bookRoot: string, record: MediaAssetRecord): Promise<MediaAssetRecord> {
  const valid = MediaAssetRecordSchema.parse(record);
  return withMediaAssetsWrite(bookRoot, async () => {
    const idx = await loadMediaAssetsIndex(bookRoot);
    const exists = idx.assets.some((a) => a.assetId === valid.assetId);
    const assets = exists
      ? idx.assets.map((a) => (a.assetId === valid.assetId ? valid : a))
      : [valid, ...idx.assets];
    await saveMediaAssetsIndexLocked(bookRoot, { ...idx, assets });
    return valid;
  });
}

/**
 * 在写锁内读取 → 按 updater 计算新记录 → 写回，整个过程原子。
 * 资产不存在或 updater 返回 null 时不写入并返回 null（用于「只有资产仍归属某任务时才更新」，
 * 避免旧任务覆盖新任务的资产，或把已删除的资产重新插回索引）。
 */
export async function updateMediaAssetRecordIf(
  bookRoot: string,
  assetId: string,
  updater: (current: MediaAssetRecord) => MediaAssetRecord | null,
): Promise<MediaAssetRecord | null> {
  assertSafeAssetId(assetId);
  return withMediaAssetsWrite(bookRoot, async () => {
    const idx = await loadMediaAssetsIndex(bookRoot);
    const current = idx.assets.find((a) => a.assetId === assetId);
    if (!current) return null;
    const next = updater(current);
    if (!next) return null;
    const valid = MediaAssetRecordSchema.parse(next);
    await saveMediaAssetsIndexLocked(bookRoot, {
      ...idx,
      assets: idx.assets.map((a) => (a.assetId === assetId ? valid : a)),
    });
    return valid;
  });
}

/** 删除某个已写入但无处登记的资产二进制（例如落盘时资产已被并发删除）。文件名同样走越界校验。 */
export async function removeMediaAssetBlob(bookRoot: string, fileName: string): Promise<void> {
  const filePath = resolveBlobPathChecked(bookRoot, fileName);
  await unlink(filePath).catch(() => {});
}

export async function writeMediaAssetBinary(
  bookRoot: string,
  assetId: string,
  bytes: Uint8Array,
  expectedKind?: MediaAssetKind,
): Promise<{ readonly fileName: string; readonly mimeType: string; readonly byteSize: number; readonly format: DetectedMediaFormat }> {
  assertSafeAssetId(assetId);
  const detected = detectMediaFormat(bytes);
  if (!detected) {
    throw new MediaAssetError("UNSUPPORTED_MEDIA_FORMAT", "媒体二进制内容未通过魔数校验（仅支持 PNG/JPEG/WebP、MP4/WebM、MP3/WAV/OGG/M4A）。", {
      whatHappened: "接收到的媒体字节流无法识别为受安全白名单允许的图片、视频或音频格式。",
      whyItMatters: "拒绝 SVG、HTML 或未知二进制载荷落盘，防止跨站脚本与损坏资产污染书库。",
      suggestedAction: "检查媒体 Provider 的返回格式设置，确保输出标准光栅图或音视频。",
    });
  }
  const maxBytes = detected.category === "image"
    ? MAX_IMAGE_BYTES
    : detected.category === "video"
      ? MAX_VIDEO_BYTES
      : MAX_AUDIO_BYTES;
  if (bytes.byteLength > maxBytes) {
    throw new MediaAssetError("MEDIA_TOO_LARGE", `媒体文件体积超出上限（${bytes.byteLength} > ${maxBytes} 字节）。`, {
      whatHappened: `生成的${detected.category}文件大小为 ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MiB，超过单文件安全上限。`,
      whyItMatters: "过大的二进制文件会拖慢作品备份与浏览器加载。",
      suggestedAction: "降低生成分辨率或时长后重试。",
    });
  }
  if (expectedKind) {
    const expectedCategory = expectedKind === "storyboard-frame" ? "image" : expectedKind;
    if (expectedCategory !== detected.category) {
      throw new MediaAssetError("MEDIA_KIND_MISMATCH", `期望 ${expectedCategory}，但实际收到 ${detected.category}（${detected.mimeType}）。`, {
        whatHappened: `目标资产类别是 ${expectedCategory}，但供应商实际返回了 ${detected.mimeType}。`,
        whyItMatters: "类型不匹配会导致画布预览和地图底图加载失败。",
        suggestedAction: "核对 Provider 模型或 ComfyUI 工作流的输出节点类型。",
      });
    }
  }

  const fileName = `${assetId}.${detected.ext}`;
  const target = resolveBlobPathChecked(bookRoot, fileName);
  await mkdir(join(bookRoot, MEDIA_ASSETS_BLOBS_REL), { recursive: true });
  const tempPath = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await open(tempPath, "w");
  try {
    await fh.writeFile(bytes);
    await fh.sync().catch(() => {});
  } finally {
    await fh.close();
  }
  await rename(tempPath, target);
  return { fileName, mimeType: detected.mimeType, byteSize: bytes.byteLength, format: detected };
}

export async function getMediaAssetRecord(bookRoot: string, assetId: string): Promise<MediaAssetRecord | null> {
  assertSafeAssetId(assetId);
  const idx = await loadMediaAssetsIndex(bookRoot);
  return idx.assets.find((a) => a.assetId === assetId) ?? null;
}

export async function listMediaAssets(
  bookRoot: string,
  filter?: {
    readonly kind?: MediaAssetKind;
    readonly scope?: MediaAssetEntityRef["scope"];
    readonly entityId?: string;
    readonly status?: MediaAssetRecord["status"];
  },
): Promise<readonly MediaAssetRecord[]> {
  const idx = await loadMediaAssetsIndex(bookRoot);
  return idx.assets.filter((item) => {
    if (filter?.kind && item.kind !== filter.kind) return false;
    if (filter?.status && item.status !== filter.status) return false;
    if (filter?.scope && item.boundEntityRef?.scope !== filter.scope) return false;
    if (filter?.entityId && item.boundEntityRef?.entityId !== filter.entityId) return false;
    return true;
  });
}

export async function readMediaAssetContent(
  bookRoot: string,
  assetId: string,
): Promise<{ readonly record: MediaAssetRecord; readonly filePath: string; readonly byteSize: number; readonly bytes: Buffer }> {
  assertSafeAssetId(assetId);
  const record = await getMediaAssetRecord(bookRoot, assetId);
  if (!record || !record.fileName) {
    throw new MediaAssetError("ASSET_NOT_FOUND", `找不到媒体资产或资产尚未就绪：${assetId}`, {
      whatHappened: `资产「${assetId}」不存在或还未落盘二进制文件。`,
      whyItMatters: "可能该生成任务仍在运行、已失败或已被删除。",
      suggestedAction: "刷新资产列表确认状态，失败资产可点击重试。",
    });
  }
  const filePath = resolveBlobPathChecked(bookRoot, record.fileName);
  const st = await stat(filePath);
  const bytes = await readFile(filePath);
  return { record, filePath, byteSize: st.size, bytes };
}

export async function deleteMediaAsset(bookRoot: string, assetId: string): Promise<boolean> {
  assertSafeAssetId(assetId);
  return withMediaAssetsWrite(bookRoot, async () => {
    await assertMediaAssetNotReferencedByCover(bookRoot, assetId);
    const idx = await loadMediaAssetsIndex(bookRoot);
    const target = idx.assets.find((a) => a.assetId === assetId);
    if (!target) return false;
    if (target.fileName) {
      const filePath = resolveBlobPathChecked(bookRoot, target.fileName);
      await unlink(filePath).catch(() => {});
    }
    await saveMediaAssetsIndexLocked(bookRoot, {
      ...idx,
      assets: idx.assets.filter((a) => a.assetId !== assetId),
    });
    return true;
  });
}

export function mediaAssetContentUrl(bookId: string, assetId: string): string {
  return `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(assetId)}/content`;
}

/**
 * 供 AI 工具与工作流候选安全返回：只包含受控资产引用与安全 URL，严禁包含 base64 或本机绝对路径。
 */
export function toToolSafeAssetReceipt(record: MediaAssetRecord, bookId: string): ToolSafeMediaAssetReceipt {
  return {
    assetId: record.assetId,
    kind: record.kind,
    status: record.status,
    revision: record.revision,
    title: record.title,
    ...(record.status === "ready" && record.fileName ? { url: mediaAssetContentUrl(bookId, record.assetId) } : {}),
    ...(record.mimeType ? { mimeType: record.mimeType } : {}),
    ...(record.byteSize !== undefined ? { byteSize: record.byteSize } : {}),
    ...(record.width !== undefined ? { width: record.width } : {}),
    ...(record.height !== undefined ? { height: record.height } : {}),
    ...(record.durationSec !== undefined ? { durationSec: record.durationSec } : {}),
    providerId: record.providerId,
    protocol: record.protocol,
    model: record.model,
    ...(record.jobId ? { jobId: record.jobId } : {}),
    ...(record.boundEntityRef ? { boundEntityRef: record.boundEntityRef } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}
