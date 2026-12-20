import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";
import { z, ZodError } from "zod";

import {
  applyBookCover,
  assertMediaAssetNotReferencedByCover,
  deleteMediaAsset,
  getBookCover,
  getMediaAssetRecord,
  listMediaAssets,
  MAX_COVER_UPLOAD_BYTES,
  MEDIA_ASSET_ID_PATTERN,
  MEDIA_ASSET_KINDS,
  MediaAssetEntityRefSchema,
  MediaAssetError,
  readMediaAssetContent,
  toToolSafeAssetReceipt,
  uploadBookCoverOriginalAsset,
  type MediaAssetKind,
  type MediaAssetStatus,
} from "../engine/media-assets/index.js";
import { MediaJobManager, type MediaJobStatus } from "../engine/media-jobs/index.js";
import { MEDIA_CAPABILITIES, MediaProviderError } from "../engine/media-providers/index.js";
import type { RouterContext } from "./context.js";

export interface CreateMediaAssetsRouterOptions {
  readonly storage?: StorageDatabase;
  readonly resolveBookRoot?: (bookId: string) => string;
  readonly jobManager: MediaJobManager;
}

const GenerateMediaRequestSchema = z.object({
  kind: z.enum(MEDIA_ASSET_KINDS).default("image"),
  capability: z.enum(MEDIA_CAPABILITIES).default("text-to-image"),
  title: z.string().trim().min(1).max(240),
  prompt: z.string().trim().min(1).max(12_000),
  distilledPrompt: z.string().max(12_000).optional(),
  negativePrompt: z.string().max(4_000).optional(),
  style: z.string().trim().max(400).optional(),
  providerId: z.string().trim().max(120).optional(),
  size: z.string().trim().max(40).optional(),
  aspectRatio: z.string().trim().max(24).optional(),
  quality: z.string().trim().max(40).optional(),
  seed: z.number().int().min(0).max(2_147_483_647).optional(),
  referenceAssetId: z.string().trim().regex(MEDIA_ASSET_ID_PATTERN, "无效的参考图 assetId").optional(),
  boundEntityRef: MediaAssetEntityRefSchema.optional(),
}).strict();

function mediaErrorStatus(code: string): 400 | 404 | 409 | 413 | 415 | 422 {
  if (code === "ASSET_NOT_FOUND") return 404;
  if (code === "COVER_VERSION_CONFLICT" || code === "ASSET_IN_USE") return 409;
  if (code === "COVER_IMAGE_TOO_LARGE" || code === "MEDIA_TOO_LARGE") return 413;
  if (code === "UNSUPPORTED_COVER_CONTENT_TYPE") return 415;
  if (code === "COVER_STATE_CORRUPTED") return 422;
  return 400;
}

function sendError(c: { json: (body: unknown, status?: number) => Response }, error: unknown): Response {
  if (error instanceof MediaAssetError) {
    const status = mediaErrorStatus(error.code);
    return c.json(
      {
        error: error.message,
        code: error.code,
        ...(error.details ?? {}),
        explanation: error.explanation,
      },
      status,
    );
  }
  if (error instanceof MediaProviderError) {
    return c.json(
      { error: error.message, code: error.code, retryable: error.retryable, explanation: error.explanation },
      400,
    );
  }
  if (error instanceof ZodError) {
    const first = error.issues[0];
    const message = first ? `${first.path.join(".") || "参数"}: ${first.message}` : "媒体请求参数不合法";
    return c.json(
      {
        error: message,
        code: "INVALID_MEDIA_REQUEST",
        explanation: {
          whatHappened: `提交的媒体请求参数不合法：${message}`,
          whyItMatters: "服务端拒绝非白名单字段或超长输入，防止恶意载荷与无效计费。",
          suggestedAction: "修正请求参数后重试。",
        },
      },
      400,
    );
  }
  // 未分类异常（文件系统、数据库等）的 message 可能带本机绝对路径或内部细节：详情只进服务端日志，
  // 响应只给通用文案。
  console.error("[media-assets] 未预期的错误", error);
  return c.json(
    {
      error: "处理媒体资产请求时发生内部错误。",
      code: "MEDIA_ASSET_ERROR",
      explanation: {
        whatHappened: "处理媒体资产请求时发生了内部错误，当前操作未能完成。",
        whyItMatters: "错误详情已记录在服务端日志中，不在界面上显示，以免泄露本机路径等内部信息。",
        suggestedAction: "刷新后重试；若反复出现，请查看服务端日志中的 [media-assets] 记录。",
      },
    },
    500,
  );
}

function parseSingleByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const rawStart = match[1]!;
  const rawEnd = match[2]!;
  if (!rawStart && !rawEnd) return "invalid";
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd ? Math.min(totalSize - 1, Number.parseInt(rawEnd, 10)) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return "invalid";
  }
  return { start, end };
}

export function createMediaAssetsRouter(
  ctx: RouterContext,
  options: CreateMediaAssetsRouterOptions,
): Hono {
  const app = new Hono();
  const resolveBookRoot = options.resolveBookRoot ?? ((bookId: string) => ctx.state.bookDir(bookId));
  const { jobManager } = options;

  function assertSafeBook(bookId: string): void {
    if (!isSafeBookId(bookId)) {
      throw new MediaAssetError("INVALID_BOOK_ID", `非法的书籍 ID：${bookId}`, {
        whatHappened: `书籍 ID「${bookId}」包含非法字符。`,
        whyItMatters: "防止越界访问其他目录。",
        suggestedAction: "从作品列表重新进入本书。",
      });
    }
  }

  app.get("/api/books/:bookId/media-assets", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const kind = c.req.query("kind") as MediaAssetKind | undefined;
      const scope = c.req.query("scope") as
        | "workflow-step"
        | "world-map-layer"
        | "character"
        | "location"
        | "scene"
        | "chapter"
        | "free"
        | undefined;
      const entityId = c.req.query("entityId") || undefined;
      const status = c.req.query("status") as MediaAssetStatus | undefined;
      const assets = await listMediaAssets(resolveBookRoot(bookId), {
        ...(kind ? { kind } : {}),
        ...(scope ? { scope } : {}),
        ...(entityId ? { entityId } : {}),
        ...(status ? { status } : {}),
      });
      return c.json({
        assets: assets
          .filter((record) => record.bookId === bookId)
          .map((record) => ({
            ...record,
            receipt: toToolSafeAssetReceipt(record, bookId),
          })),
      });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.post("/api/books/:bookId/media-assets/generate", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const body = await c.req.json().catch(() => null);
      const parsed = GenerateMediaRequestSchema.parse(body);
      if (parsed.referenceAssetId) {
        const refRecord = await getMediaAssetRecord(resolveBookRoot(bookId), parsed.referenceAssetId);
        if (!refRecord || refRecord.bookId !== bookId) {
          throw new MediaAssetError("ASSET_NOT_FOUND", `在本书媒体库中找不到参考资产：${parsed.referenceAssetId}`, {
            whatHappened: `参考资产「${parsed.referenceAssetId}」不存在于本书媒体库（或不属于本书）。`,
            whyItMatters: "生图参考只能引用本书媒体库内的资产，禁止跨书读取原图。",
            suggestedAction: "请从本书媒体库重新选择已就绪的图片作为参考。",
          });
        }
        if (refRecord.status !== "ready" || !refRecord.fileName) {
          throw new MediaAssetError("COVER_ASSET_NOT_READY", `参考资产尚未就绪：${parsed.referenceAssetId}`, {
            whatHappened: `参考资产「${parsed.referenceAssetId}」当前状态为 ${refRecord.status}。`,
            whyItMatters: "未就绪的资产还没有可用的图像字节流。",
            suggestedAction: "等待该资产就绪或改选其他已就绪的图片后再发起生成。",
          });
        }
      }
      const user = c.get("user" as never) as { sub?: string } | undefined;
      const { job, asset } = await jobManager.submitJob({
        bookId,
        kind: parsed.kind,
        capability: parsed.capability,
        title: parsed.title,
        prompt: parsed.prompt,
        ...(parsed.distilledPrompt ? { distilledPrompt: parsed.distilledPrompt } : {}),
        ...(parsed.negativePrompt ? { negativePrompt: parsed.negativePrompt } : {}),
        ...(parsed.style ? { style: parsed.style } : {}),
        ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
        ...(parsed.size ? { size: parsed.size } : {}),
        ...(parsed.aspectRatio ? { aspectRatio: parsed.aspectRatio } : {}),
        ...(parsed.quality ? { quality: parsed.quality } : {}),
        ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
        ...(parsed.referenceAssetId ? { referenceAssetId: parsed.referenceAssetId } : {}),
        ...(parsed.boundEntityRef ? { boundEntityRef: parsed.boundEntityRef } : {}),
        sourceKind: "ui-action",
        ...(user?.sub ? { actorUserId: user.sub } : {}),
      });
      return c.json(
        {
          job,
          asset,
          receipt: toToolSafeAssetReceipt(asset, bookId),
        },
        202,
      );
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.get("/api/books/:bookId/media-assets/:assetId", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const assetId = c.req.param("assetId");
      assertSafeBook(bookId);
      const record = await getMediaAssetRecord(resolveBookRoot(bookId), assetId);
      if (!record || record.bookId !== bookId) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到媒体资产：${assetId}`, {
          whatHappened: `本书媒体库中不存在资产「${assetId}」。`,
          whyItMatters: "资产可能已被删除，或该资产不属于本书。",
          suggestedAction: "刷新页面重新加载媒体列表。",
        });
      }
      const job = record.jobId ? jobManager.getJob(record.jobId) : null;
      return c.json({
        asset: record,
        receipt: toToolSafeAssetReceipt(record, bookId),
        ...(job ? { job } : {}),
      });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.get("/api/books/:bookId/media-assets/:assetId/content", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const assetId = c.req.param("assetId");
      assertSafeBook(bookId);
      const requestedRevision = c.req.query("rehearsalRevision");
      const { record, bytes, byteSize } = await readMediaAssetContent(resolveBookRoot(bookId), assetId);
      if (record.bookId !== bookId) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到媒体资产：${assetId}`, {
          whatHappened: `本书媒体库中不存在资产「${assetId}」。`,
          whyItMatters: "不允许跨书读取其他作品的媒体二进制内容。",
          suggestedAction: "请确认从当前作品的媒体资产库获取链接。",
        });
      }
      if (requestedRevision !== undefined && (record.status !== "ready"
        || record.kind !== "image" || String(record.revision) !== requestedRevision)) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      }
      const mimeType = record.mimeType || "application/octet-stream";
      const baseHeaders: Record<string, string> = {
        "Content-Type": mimeType,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "Cache-Control": requestedRevision === undefined ? "private, max-age=3600" : "no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      };

      const rangeHeader = c.req.header("range");
      if (rangeHeader && byteSize > 0) {
        const parsed = parseSingleByteRange(rangeHeader, byteSize);
        if (parsed === "invalid") {
          return new Response(null, {
            status: 416,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes */${byteSize}`,
            },
          });
        }
        const chunk = bytes.subarray(parsed.start, parsed.end + 1);
        return new Response(new Uint8Array(chunk), {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${parsed.start}-${parsed.end}/${byteSize}`,
            "Content-Length": String(chunk.byteLength),
          },
        });
      }

      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": String(byteSize),
        },
      });
    } catch (error) {
      if (c.req.query("rehearsalRevision") !== undefined) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      }
      return sendError(c, error);
    }
  });

  app.post("/api/books/:bookId/media-assets/:assetId/retry", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const assetId = c.req.param("assetId");
      assertSafeBook(bookId);
      const bookRoot = resolveBookRoot(bookId);
      const existing = await getMediaAssetRecord(bookRoot, assetId);
      if (!existing || existing.bookId !== bookId) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到待重试的媒体资产：${assetId}`, {
          whatHappened: `本书媒体库中不存在资产「${assetId}」。`,
          whyItMatters: "只能对本书已存在的资产发起重试。",
          suggestedAction: "刷新资产列表后重新操作。",
        });
      }
      await assertMediaAssetNotReferencedByCover(bookRoot, assetId);
      const body = (await c.req.json().catch(() => ({}))) as { providerId?: string } | null;
      const user = c.get("user" as never) as { sub?: string } | undefined;
      const { job, asset } = await jobManager.retryAsset(bookId, assetId, {
        ...(user?.sub ? { actorUserId: user.sub } : {}),
        ...(typeof body?.providerId === "string" && body.providerId.trim() ? { providerId: body.providerId.trim() } : {}),
      });
      return c.json({ job, asset, receipt: toToolSafeAssetReceipt(asset, bookId) }, 202);
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.delete("/api/books/:bookId/media-assets/:assetId", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const assetId = c.req.param("assetId");
      assertSafeBook(bookId);
      const bookRoot = resolveBookRoot(bookId);
      const existing = await getMediaAssetRecord(bookRoot, assetId);
      if (!existing || existing.bookId !== bookId) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到待删除的媒体资产：${assetId}`, {
          whatHappened: `资产「${assetId}」不存在于本书媒体库。`,
          whyItMatters: "可能已被删除或不属于本书。",
          suggestedAction: "刷新列表。",
        });
      }
      await assertMediaAssetNotReferencedByCover(bookRoot, assetId);
      if (existing.jobId) {
        await jobManager.cancelJob(existing.jobId).catch(() => {});
      }
      const deleted = await deleteMediaAsset(bookRoot, assetId);
      if (!deleted) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到待删除的媒体资产：${assetId}`, {
          whatHappened: `资产「${assetId}」不存在。`,
          whyItMatters: "可能已被删除。",
          suggestedAction: "刷新列表。",
        });
      }
      return c.json({ ok: true });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.post("/api/books/:bookId/cover/upload", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const declaredLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_COVER_UPLOAD_BYTES) {
        throw new MediaAssetError(
          "COVER_IMAGE_TOO_LARGE",
          `封面原图体积不能超过 8 MiB（声明大小 ${(declaredLength / (1024 * 1024)).toFixed(2)} MiB）。`,
          {
            whatHappened: `请求声明的封面图片大小为 ${(declaredLength / (1024 * 1024)).toFixed(2)} MiB，超出 8 MiB 上限。`,
            whyItMatters: "单张封面原图超过 8 MiB 会拖慢编辑器预览与项目备份。",
            suggestedAction: "将图片压缩至 8 MiB 以内后重新上传。",
          },
        );
      }
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const { assetId } = await uploadBookCoverOriginalAsset({
        bookRoot: resolveBookRoot(bookId),
        bookId,
        contentType: c.req.header("content-type"),
        bytes,
      });
      return c.json({ assetId });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.get("/api/books/:bookId/cover", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const historyParam = c.req.query("history");
      const includeHistory = historyParam === "1" || historyParam === "true";
      const response = await getBookCover(resolveBookRoot(bookId), { includeHistory });
      return c.json(response);
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.put("/api/books/:bookId/cover", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const rawText = await c.req.text();
      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new MediaAssetError("INVALID_MEDIA_REQUEST", "请求体必须是合法的 JSON 对象。", {
          whatHappened: "提交的封面请求体无法解析为 JSON。",
          whyItMatters: "封面更新需要对参数与 expectedId 执行严格校验。",
          suggestedAction: "检查请求体 JSON 格式后重试。",
        });
      }
      const saved = await applyBookCover({
        bookRoot: resolveBookRoot(bookId),
        bookId,
        body,
      });
      return c.json(saved);
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.get("/api/books/:bookId/media-jobs", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      assertSafeBook(bookId);
      const status = c.req.query("status") as MediaJobStatus | undefined;
      const sourceRunId = c.req.query("sourceRunId") || undefined;
      const sourceStepId = c.req.query("sourceStepId") || undefined;
      const jobs = jobManager.listJobs(bookId, {
        ...(status ? { status } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
        ...(sourceStepId ? { sourceStepId } : {}),
      });
      return c.json({ jobs });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.get("/api/books/:bookId/media-jobs/:jobId", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const jobId = c.req.param("jobId");
      assertSafeBook(bookId);
      const job = jobManager.getJob(jobId);
      if (!job || job.bookId !== bookId) {
        return c.json(
          {
            error: `找不到媒体任务：${jobId}`,
            code: "MEDIA_JOB_NOT_FOUND",
            explanation: {
              whatHappened: `本书下不存在任务「${jobId}」。`,
              whyItMatters: "任务 ID 可能无效或属于其他作品。",
              suggestedAction: "从任务列表重新选择。",
            },
          },
          404,
        );
      }
      const asset = await getMediaAssetRecord(resolveBookRoot(bookId), job.assetId).catch(() => null);
      return c.json({
        job,
        ...(asset ? { asset, receipt: toToolSafeAssetReceipt(asset, bookId) } : {}),
      });
    } catch (error) {
      return sendError(c, error);
    }
  });

  app.post("/api/books/:bookId/media-jobs/:jobId/cancel", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const jobId = c.req.param("jobId");
      assertSafeBook(bookId);
      const existing = jobManager.getJob(jobId);
      if (!existing || existing.bookId !== bookId) {
        return c.json(
          {
            error: `找不到待取消的媒体任务：${jobId}`,
            code: "MEDIA_JOB_NOT_FOUND",
            explanation: {
              whatHappened: `本书下不存在任务「${jobId}」。`,
              whyItMatters: "无法取消不属于本书的任务。",
              suggestedAction: "刷新界面核对状态。",
            },
          },
          404,
        );
      }
      const job = await jobManager.cancelJob(jobId);
      return c.json({ ok: true, job });
    } catch (error) {
      return sendError(c, error);
    }
  });

  // 触发一次存储可用性检查无副作用，保留 options.storage 类型使用
  void (options.storage ?? getStorageDatabase);

  return app;
}
