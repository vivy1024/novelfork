/**
 * 书封编辑器 API 客户端：封装本书封面读取/上传/保存/回退，并复用现有媒体资产与任务接口。
 */
import { ApiRequestError, buildApiUrl, fetchJson } from "@/lib/api-client";
import { appendApiQuery, buildBookApiPath, MEDIA_PROVIDERS_API_PATH } from "../backend-contract/api-paths";
import { clearRuntimeAuthentication, getRuntimeToken } from "../runtime/auth";
import type { PublicMediaProviderConfig } from "../runtime-admin/media-providers";
import type { AllowedCoverUploadMime, CoverCrop } from "./book-cover-crop";

export const BOOK_COVER_ENTITY_SCOPE = "free" as const;
export const BOOK_COVER_ENTITY_ID = "book-cover" as const;

export interface BookCoverVersion {
  readonly id: string;
  readonly assetId: string;
  readonly thumbnail: string;
  readonly showText: boolean;
  readonly author: string;
  readonly crop: CoverCrop;
}

export interface BookCoverHistoryResponse {
  readonly current: BookCoverVersion | null;
  readonly history: readonly BookCoverVersion[];
}

export interface PutBookCoverPayload {
  readonly assetId: string;
  readonly thumbnail: string;
  readonly showText: boolean;
  readonly author: string;
  readonly crop: CoverCrop;
  readonly expectedId: string | null;
}

export interface BookMediaAssetEntityRef {
  readonly scope: string;
  readonly entityId: string;
  readonly subId?: string;
}

export interface BookMediaAssetError {
  readonly code?: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly explanation?: {
    readonly whatHappened?: string;
    readonly whyItMatters?: string;
    readonly suggestedAction?: string;
  };
}

export interface BookMediaAssetItem {
  readonly assetId: string;
  readonly bookId?: string;
  readonly kind: string;
  readonly title: string;
  readonly status: "queued" | "running" | "ready" | "failed" | "cancelled" | string;
  readonly revision: number;
  readonly prompt?: string;
  readonly style?: string;
  readonly providerId?: string;
  readonly protocol?: string;
  readonly model?: string;
  readonly mimeType?: string;
  readonly byteSize?: number;
  readonly width?: number;
  readonly height?: number;
  readonly jobId?: string;
  readonly boundEntityRef?: BookMediaAssetEntityRef;
  readonly error?: BookMediaAssetError;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly receipt?: {
    readonly url?: string;
    readonly status?: string;
    readonly revision?: number;
    readonly error?: BookMediaAssetError;
  };
}

export interface BookMediaJobItem {
  readonly id: string;
  readonly bookId?: string;
  readonly assetId: string;
  readonly providerId?: string;
  readonly capability?: string;
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | string;
  readonly progressPct?: number;
  readonly stageLabel?: string;
  readonly request?: {
    readonly title?: string;
    readonly prompt?: string;
    readonly style?: string;
    readonly referenceAssetId?: string;
    readonly boundEntityRef?: BookMediaAssetEntityRef;
  };
  readonly error?: BookMediaAssetError;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface GenerateCoverCandidateInput {
  readonly title: string;
  readonly prompt: string;
  readonly style?: string;
  readonly providerId?: string;
  readonly referenceAssetId?: string;
  readonly subId?: string;
}

export function buildMediaAssetContentUrl(bookId: string, assetId: string): string {
  return buildBookApiPath(bookId, "media-assets", assetId, "content");
}

export function isBookCoverCandidateAsset(item: {
  readonly boundEntityRef?: BookMediaAssetEntityRef;
}): boolean {
  return item.boundEntityRef?.entityId === BOOK_COVER_ENTITY_ID;
}

export function isCoverVersionConflictError(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    if (error.status === 409 || error.status === 412) return true;
    const combined = `${error.code ?? ""} ${error.message}`;
    return /CONFLICT|EXPECTED_ID|VERSION_MISMATCH|STALE|并发|版本不一致|已被更新|已被修改/iu.test(combined);
  }
  if (error instanceof Error) {
    return /409|CONFLICT|EXPECTED_ID|版本不一致|已被更新/iu.test(error.message);
  }
  return false;
}

function formatErrorBody(payload: unknown, fallback: string): { message: string; code?: string } {
  if (!payload || typeof payload !== "object") return { message: fallback };
  const record = payload as {
    readonly error?: unknown;
    readonly code?: unknown;
    readonly explanation?: unknown;
  };
  const code = typeof record.code === "string" && record.code.trim() ? record.code.trim() : undefined;
  let explText = "";
  if (typeof record.explanation === "string") {
    explText = record.explanation.trim();
  } else if (record.explanation && typeof record.explanation === "object") {
    const expl = record.explanation as { whatHappened?: unknown; suggestedAction?: unknown };
    explText = [expl.whatHappened, expl.suggestedAction]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .map((part) => part.trim())
      .join(" ");
  }
  if (typeof record.error === "string" && record.error.trim()) {
    const errTitle = record.error.trim();
    return { message: explText ? `${errTitle}：${explText}` : errTitle, code };
  }
  if (explText) {
    return { message: explText, code };
  }
  return { message: fallback, code };
}

function parseCoverVersion(raw: unknown): BookCoverVersion | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id.trim()) return null;
  if (typeof rec.assetId !== "string" || !rec.assetId.trim()) return null;
  const cropRec = rec.crop && typeof rec.crop === "object" ? (rec.crop as Record<string, unknown>) : null;
  const x = typeof cropRec?.x === "number" && Number.isFinite(cropRec.x) ? cropRec.x : 0;
  const y = typeof cropRec?.y === "number" && Number.isFinite(cropRec.y) ? cropRec.y : 0;
  const width = typeof cropRec?.width === "number" && Number.isFinite(cropRec.width) ? cropRec.width : 0;
  const height = typeof cropRec?.height === "number" && Number.isFinite(cropRec.height) ? cropRec.height : 0;
  return {
    id: rec.id,
    assetId: rec.assetId,
    thumbnail: typeof rec.thumbnail === "string" ? rec.thumbnail : "",
    showText: typeof rec.showText === "boolean" ? rec.showText : true,
    author: typeof rec.author === "string" ? rec.author : "",
    crop: { x, y, width, height },
  };
}

export async function getBookCoverWithHistory(
  bookId: string,
  signal?: AbortSignal,
): Promise<BookCoverHistoryResponse> {
  const raw = await fetchJson<{ readonly current?: unknown; readonly history?: unknown }>(
    appendApiQuery(buildBookApiPath(bookId, "cover"), "history=1"),
    signal ? { signal } : {},
  );
  const current = parseCoverVersion(raw?.current ?? null);
  const history = Array.isArray(raw?.history)
    ? raw.history.map(parseCoverVersion).filter((item): item is BookCoverVersion => item !== null)
    : [];
  return { current, history };
}

/**
 * 本地原图直传：POST /api/books/:bookId/cover/upload
 * 原始二进制图片作为请求体，Content-Type 为 image/png | image/jpeg | image/webp。
 */
export async function uploadBookCoverOriginal(
  bookId: string,
  file: Blob,
  mimeType: AllowedCoverUploadMime,
  signal?: AbortSignal,
): Promise<{ readonly assetId: string }> {
  const url = buildApiUrl(buildBookApiPath(bookId, "cover", "upload"));
  if (!url) {
    throw new Error("无效的上传接口地址");
  }
  const headers = new Headers({
    "Content-Type": mimeType,
  });
  const token = getRuntimeToken();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: file,
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) {
    clearRuntimeAuthentication("unauthorized");
  }
  if (!res.ok) {
    let parsedBody: unknown = null;
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      parsedBody = await res.json().catch(() => null);
    }
    const { message, code } = formatErrorBody(parsedBody, `${res.status} ${res.statusText}`.trim() || "上传封面原图失败");
    throw new ApiRequestError(message, { code, status: res.status });
  }
  const data = (await res.json()) as { readonly assetId?: unknown };
  if (typeof data?.assetId !== "string" || !data.assetId.trim()) {
    throw new Error("服务端未返回有效的媒体资产 ID");
  }
  return { assetId: data.assetId };
}

export async function putBookCover(
  bookId: string,
  payload: PutBookCoverPayload,
): Promise<{ readonly current: BookCoverVersion }> {
  const res = await fetchJson<{ readonly current?: unknown }>(
    buildBookApiPath(bookId, "cover"),
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const current = parseCoverVersion(res?.current ?? null);
  if (!current) {
    throw new Error("服务端未返回已应用的封面版本");
  }
  return { current };
}

export async function listBookImageAssets(
  bookId: string,
  signal?: AbortSignal,
): Promise<readonly BookMediaAssetItem[]> {
  const res = await fetchJson<{ readonly assets?: readonly BookMediaAssetItem[] }>(
    appendApiQuery(buildBookApiPath(bookId, "media-assets"), "kind=image"),
    signal ? { signal } : {},
  );
  const items = Array.isArray(res?.assets) ? res.assets : [];
  // 客户端防御性校验归属：若携带了 bookId 且与当前书籍不一致则丢弃
  return items.filter((item) => !item.bookId || item.bookId === bookId);
}

export async function listBookMediaJobs(
  bookId: string,
  signal?: AbortSignal,
): Promise<readonly BookMediaJobItem[]> {
  try {
    const res = await fetchJson<{ readonly jobs?: readonly BookMediaJobItem[] }>(
      buildBookApiPath(bookId, "media-jobs"),
      signal ? { signal } : {},
    );
    const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
    return jobs.filter((job) => !job.bookId || job.bookId === bookId);
  } catch {
    return [];
  }
}

export async function listMediaProvidersSafe(
  signal?: AbortSignal,
): Promise<{ readonly loaded: boolean; readonly providers: readonly PublicMediaProviderConfig[] }> {
  try {
    const res = await fetchJson<{ readonly providers?: readonly PublicMediaProviderConfig[] }>(
      MEDIA_PROVIDERS_API_PATH,
      signal ? { signal } : {},
    );
    return {
      loaded: true,
      providers: Array.isArray(res?.providers) ? res.providers : [],
    };
  } catch {
    return { loaded: false, providers: [] };
  }
}

export async function submitCoverCandidateGeneration(
  bookId: string,
  input: GenerateCoverCandidateInput,
): Promise<{
  readonly asset?: BookMediaAssetItem;
  readonly receipt?: BookMediaAssetItem["receipt"] & { readonly assetId?: string; readonly title?: string };
  readonly job?: BookMediaJobItem;
}> {
  const capability = input.referenceAssetId ? "image-to-image" : "text-to-image";
  return await fetchJson(
    buildBookApiPath(bookId, "media-assets", "generate"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "image",
        capability,
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        ...(input.style?.trim() ? { style: input.style.trim() } : {}),
        ...(input.providerId?.trim() ? { providerId: input.providerId.trim() } : {}),
        aspectRatio: "2:3",
        ...(input.referenceAssetId?.trim() ? { referenceAssetId: input.referenceAssetId.trim() } : {}),
        boundEntityRef: {
          scope: BOOK_COVER_ENTITY_SCOPE,
          entityId: BOOK_COVER_ENTITY_ID,
          ...(input.subId ? { subId: input.subId } : {}),
        },
      }),
    },
  );
}

export async function getBookMediaAssetDetail(
  bookId: string,
  assetId: string,
  signal?: AbortSignal,
): Promise<{
  readonly asset?: BookMediaAssetItem;
  readonly receipt?: BookMediaAssetItem["receipt"] & { readonly assetId?: string; readonly status?: string; readonly revision?: number };
  readonly job?: BookMediaJobItem;
}> {
  return await fetchJson(
    buildBookApiPath(bookId, "media-assets", assetId),
    signal ? { signal } : {},
  );
}

export async function retryBookCoverCandidate(
  bookId: string,
  assetId: string,
  providerId?: string,
): Promise<{
  readonly asset?: BookMediaAssetItem;
  readonly receipt?: BookMediaAssetItem["receipt"] & { readonly assetId?: string; readonly status?: string; readonly revision?: number };
  readonly job?: BookMediaJobItem;
}> {
  return await fetchJson(
    buildBookApiPath(bookId, "media-assets", assetId, "retry"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(providerId?.trim() ? { providerId: providerId.trim() } : {}),
    },
  );
}

export async function cancelBookMediaJob(
  bookId: string,
  jobId: string,
): Promise<{ readonly ok: boolean; readonly job?: BookMediaJobItem }> {
  return await fetchJson(
    buildBookApiPath(bookId, "media-jobs", jobId, "cancel"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    },
  );
}
