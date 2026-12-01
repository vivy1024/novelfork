import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";
import { z, ZodError } from "zod";

import {
  deleteMediaAsset,
  getMediaAssetRecord,
  listMediaAssets,
  MEDIA_ASSET_KINDS,
  MediaAssetEntityRefSchema,
  MediaAssetError,
  readMediaAssetContent,
  toToolSafeAssetReceipt,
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
  referenceAssetId: z.string().trim().max(120).optional(),
  boundEntityRef: MediaAssetEntityRefSchema.optional(),
}).strict();

function sendError(c: { json: (body: unknown, status?: number) => Response }, error: unknown): Response {
  if (error instanceof MediaAssetError) {
    const status = error.code === "ASSET_NOT_FOUND" ? 404 : 400;
    return c.json({ error: error.message, code: error.code, explanation: error.explanation }, status);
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
        assets: assets.map((record) => ({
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
      if (!record) {
        throw new MediaAssetError("ASSET_NOT_FOUND", `找不到媒体资产：${assetId}`, {
          whatHappened: `本书媒体库中不存在资产「${assetId}」。`,
          whyItMatters: "资产可能已被删除。",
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
      const { record, bytes, byteSize } = await readMediaAssetContent(resolveBookRoot(bookId), assetId);
      const mimeType = record.mimeType || "application/octet-stream";
      const baseHeaders: Record<string, string> = {
        "Content-Type": mimeType,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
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
      return sendError(c, error);
    }
  });

  app.post("/api/books/:bookId/media-assets/:assetId/retry", async (c) => {
    try {
      const bookId = c.req.param("bookId");
      const assetId = c.req.param("assetId");
      assertSafeBook(bookId);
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
      if (existing?.jobId) {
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
