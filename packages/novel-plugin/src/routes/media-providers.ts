import { Hono } from "hono";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";
import { ZodError } from "zod";

import {
  deleteMediaProvider,
  getDecryptedMediaProviderById,
  getMediaGenerationAdapter,
  listPublicMediaProviders,
  MediaProviderError,
  upsertMediaProvider,
  type MediaProvidersStore,
} from "../engine/media-providers/index.js";

export interface CreateMediaProvidersRouterOptions {
  readonly storage?: StorageDatabase;
  readonly store?: MediaProvidersStore;
}

function errorResponse(c: { json: (body: unknown, status?: number) => Response }, error: unknown): Response {
  if (error instanceof MediaProviderError) {
    return c.json(
      {
        error: error.message,
        code: error.code,
        retryable: error.retryable,
        explanation: error.explanation,
      },
      400,
    );
  }
  if (error instanceof ZodError) {
    const first = error.issues[0];
    const message = first ? `${first.path.join(".") || "字段"}: ${first.message}` : "媒体 Provider 参数校验失败";
    return c.json(
      {
        error: message,
        code: "INVALID_MEDIA_PROVIDER_INPUT",
        explanation: {
          whatHappened: `提交的媒体 Provider 配置未通过校验：${message}。`,
          whyItMatters: "配置格式不合法会导致生图或生视频任务调用失败。",
          suggestedAction: "根据字段提示修正表单后重新保存。",
        },
      },
      400,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return c.json(
    {
      error: message,
      code: "MEDIA_PROVIDER_ERROR",
      explanation: {
        whatHappened: `处理媒体 Provider 请求失败：${message}`,
        whyItMatters: "当前操作未生效。",
        suggestedAction: "检查配置参数与网络连接后重试。",
      },
    },
    400,
  );
}

/**
 * 全局多模态媒体 Provider 配置路由。
 * 写操作（PUT / POST / DELETE）由产品层的 ADMIN_ONLY_WRITE_PATHS 统一拦截，仅管理员可写；
 * GET 仅返回脱敏后的公开字段（不含明文 API Key 与 Webhook Secret）。
 */
export function createMediaProvidersRouter(options: CreateMediaProvidersRouterOptions = {}): Hono {
  const app = new Hono();
  const resolveOpts = () => ({
    storage: options.storage ?? getStorageDatabase(),
    ...(options.store ? { store: options.store } : {}),
  });

  app.get("/api/media-providers", async (c) => {
    const providers = await listPublicMediaProviders(resolveOpts());
    return c.json({ providers });
  });

  app.put("/api/media-providers", async (c) => {
    try {
      const body = await c.req.json().catch(() => null);
      const saved = await upsertMediaProvider(body, resolveOpts());
      const providers = await listPublicMediaProviders(resolveOpts());
      return c.json({ provider: saved, providers });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.delete("/api/media-providers/:providerId", async (c) => {
    const providerId = c.req.param("providerId");
    const removed = await deleteMediaProvider(providerId, resolveOpts());
    if (!removed) {
      return c.json(
        {
          error: `未找到媒体 Provider：${providerId}`,
          code: "MEDIA_PROVIDER_NOT_FOUND",
          explanation: {
            whatHappened: `尝试删除不存在的媒体 Provider「${providerId}」。`,
            whyItMatters: "可能已在其他窗口删除。",
            suggestedAction: "刷新设置页查看最新列表。",
          },
        },
        404,
      );
    }
    const providers = await listPublicMediaProviders(resolveOpts());
    return c.json({ ok: true, providers });
  });

  app.post("/api/media-providers/:providerId/test", async (c) => {
    const providerId = c.req.param("providerId");
    const config = await getDecryptedMediaProviderById(providerId, resolveOpts());
    if (!config) {
      return c.json(
        {
          ok: false,
          detail: `未找到媒体 Provider：${providerId}`,
          latencyMs: 0,
          code: "MEDIA_PROVIDER_NOT_FOUND",
          explanation: {
            whatHappened: `尚未保存 ID 为「${providerId}」的媒体 Provider。`,
            whyItMatters: "连接探测需要读取已保存（并加密落库）的完整配置。",
            suggestedAction: "请先保存该 Provider 配置，再点击「测试连接」。",
          },
        },
        404,
      );
    }
    try {
      const adapter = getMediaGenerationAdapter(config.protocol);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const result = await adapter.probe(config, controller.signal);
        return c.json(result, result.ok ? 200 : 400);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}
