import { createHmac } from "node:crypto";

import { isHttpEndpoint } from "../net-guard.js";
import { fetchWithManualRedirects, isSameOrigin, OutboundRedirectError } from "../outbound-fetch.js";
import {
  MediaProviderError,
  type DecryptedMediaProviderConfig,
  type MediaGenerationAdapter,
  type MediaPollResult,
  type MediaProbeResult,
  type MediaSubmitReceipt,
  type MediaSubmitRequest,
} from "./types.js";

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "");
}

function assertValidEndpoint(url: string): void {
  if (!isHttpEndpoint(url)) {
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", `非法 Webhook 地址：${url}`, false, {
      whatHappened: `Webhook 地址「${url}」不满足 http(s) 协议白名单。`,
      whyItMatters: "所有外发请求仅允许 http:// 或 https:// 协议。",
      suggestedAction: "检查「全局设置 → 小说 → 多模态生图/视频」中的 Webhook 端点与轮询模板。",
    });
  }
}

function buildWebhookHeaders(config: DecryptedMediaProviderConfig, bodyText?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  if (config.webhookSecret && bodyText !== undefined) {
    const sig = createHmac("sha256", config.webhookSecret).update(bodyText, "utf8").digest("hex");
    headers["X-NovelFork-Signature"] = `sha256=${sig}`;
  }
  return headers;
}

function resolveJobUrl(
  baseUrl: string,
  template: string | undefined,
  externalJobId: string,
  fallbackSuffix: string,
): string {
  const encoded = encodeURIComponent(externalJobId);
  if (template?.trim()) {
    return template.trim().replaceAll("{jobId}", encoded);
  }
  return `${normalizeBaseUrl(baseUrl)}${fallbackSuffix.replaceAll("{jobId}", encoded)}`;
}

/** 结果下载最多跟随的重定向次数，每跳都做协议校验。 */
const MAX_RESULT_REDIRECTS = 3;

/**
 * 下载 Webhook 产出文件。API Key 只在结果地址与 baseUrl 同源时附带（按 origin 比较，
 * 不用字符串前缀：`https://api.x.com.evil.net` 会以 `https://api.x.com` 为前缀）；
 * 重定向手动跟随，跳到其他 origin 时去掉 Authorization。
 */
async function downloadResult(url: string, config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
  assertValidEndpoint(url);
  const headers: Record<string, string> = {};
  const authorizedOrigin = normalizeBaseUrl(config.baseUrl);
  if (config.apiKey && isSameOrigin(url, authorizedOrigin)) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  let res: Response;
  try {
    res = await fetchWithManualRedirects(url, { method: "GET", headers, signal }, {
      maxRedirects: MAX_RESULT_REDIRECTS,
      authorizedOrigin,
    });
  } catch (error) {
    if (error instanceof OutboundRedirectError) {
      throw new MediaProviderError("WEBHOOK_DOWNLOAD_FAILED", `下载 Webhook 产出文件失败：${error.message}`, false, {
        whatHappened: "结果链接重定向过多或指向了非 http(s) 地址。",
        whyItMatters: "未经校验的重定向可能把请求与密钥引向非预期地址。",
        suggestedAction: "检查对端返回的 resultUrl 后点击重试。",
      });
    }
    throw error;
  }
  if (!res.ok) {
    throw new MediaProviderError("WEBHOOK_DOWNLOAD_FAILED", `下载 Webhook 产出文件失败（HTTP ${res.status}）。`, res.status >= 500, {
      whatHappened: `拉取媒体结果链接失败（HTTP ${res.status}）。`,
      whyItMatters: "结果链接可能失效或网络暂时波动。",
      suggestedAction: "点击重试重新生成。",
    });
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
  return { bytes, mimeType };
}

export const webhookAsyncAdapter: MediaGenerationAdapter = {
  protocol: "webhook-async",
  capabilities: ["text-to-image", "image-to-image", "image-to-video", "text-to-video"],

  async probe(config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<MediaProbeResult> {
    const started = Date.now();
    const url = normalizeBaseUrl(config.baseUrl);
    assertValidEndpoint(url);
    try {
      const res = await fetch(url, { method: "GET", headers: buildWebhookHeaders(config), signal });
      const latencyMs = Date.now() - started;
      if (res.ok || res.status === 405) {
        return {
          ok: true,
          detail: `Webhook 端点可达（HTTP ${res.status}）。`,
          latencyMs,
        };
      }
      const text = await res.text().catch(() => "");
      return {
        ok: false,
        detail: `HTTP ${res.status}: ${text.trim().slice(0, 200) || res.statusText}`,
        latencyMs,
      };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        latencyMs: Date.now() - started,
      };
    }
  },

  async submit(
    config: DecryptedMediaProviderConfig,
    req: MediaSubmitRequest,
    signal: AbortSignal,
  ): Promise<MediaSubmitReceipt> {
    const url = normalizeBaseUrl(config.baseUrl);
    assertValidEndpoint(url);
    const payload: Record<string, unknown> = {
      jobId: req.jobId,
      capability: req.capability,
      model: config.model || undefined,
      prompt: req.prompt,
      ...(req.negativePrompt ? { negativePrompt: req.negativePrompt } : {}),
      ...(req.size || config.defaultSize ? { size: req.size || config.defaultSize } : {}),
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.extraParams ? { extraParams: req.extraParams } : {}),
    };
    if (req.referenceImageBytes) {
      payload.referenceImageBase64 = Buffer.from(req.referenceImageBytes).toString("base64");
      payload.referenceImageMime = req.referenceImageMime || "image/png";
    }
    const bodyText = JSON.stringify(payload);
    const res = await fetch(url, {
      method: "POST",
      headers: buildWebhookHeaders(config, bodyText),
      body: bodyText,
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
      throw new MediaProviderError(
        `WEBHOOK_HTTP_${res.status}`,
        `Webhook 媒体服务「${config.name}」拒绝提交（HTTP ${res.status}）：${text.trim().slice(0, 240)}`,
        retryable,
        {
          whatHappened: `向 Webhook 端点提交任务返回 HTTP ${res.status}。`,
          whyItMatters: retryable ? "远端异步生成服务暂时繁忙或不可用。" : "鉴权头、HMAC 签名或请求载荷不符合对端约定。",
          suggestedAction: retryable ? "稍后点击重试。" : "检查 Webhook 地址、密钥与对端服务日志。",
        },
      );
    }
    const json = (await res.json().catch(() => null)) as {
      externalJobId?: string;
      jobId?: string;
      id?: string;
      status?: string;
      resultBase64?: string;
      resultUrl?: string;
      mimeType?: string;
      pollAfterMs?: number;
    } | null;

    if (json?.resultBase64) {
      return {
        mode: "sync",
        bytes: new Uint8Array(Buffer.from(json.resultBase64, "base64")),
        mimeType: json.mimeType || "image/png",
      };
    }
    if (json?.status === "succeeded" && json.resultUrl) {
      const dl = await downloadResult(json.resultUrl, config, signal);
      return { mode: "sync", bytes: dl.bytes, mimeType: json.mimeType || dl.mimeType };
    }
    const externalJobId = json?.externalJobId || json?.jobId || json?.id;
    if (!externalJobId) {
      throw new MediaProviderError("WEBHOOK_MISSING_JOB_ID", "Webhook 提交响应既未直接返回结果，也未返回 externalJobId/jobId/id。", false, {
        whatHappened: "Webhook 返回的 JSON 缺少异步任务 ID 字段。",
        whyItMatters: "无法后续轮询生成进度与下载成品。",
        suggestedAction: "确保对端返回 { externalJobId }（或直接返回 { resultBase64 / resultUrl }）。",
      });
    }
    return {
      mode: "async",
      externalJobId: String(externalJobId),
      pollAfterMs: typeof json?.pollAfterMs === "number" && json.pollAfterMs >= 500 ? json.pollAfterMs : 2_000,
    };
  },

  async poll(
    config: DecryptedMediaProviderConfig,
    externalJobId: string,
    signal: AbortSignal,
  ): Promise<MediaPollResult> {
    const pollUrl = resolveJobUrl(config.baseUrl, config.webhookPollUrlTemplate, externalJobId, "/{jobId}");
    assertValidEndpoint(pollUrl);
    const res = await fetch(pollUrl, { method: "GET", headers: buildWebhookHeaders(config), signal });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429) {
        return { state: "running", stage: "等待 Webhook 状态响应", pollAfterMs: 3_000 };
      }
      const text = await res.text().catch(() => "");
      return {
        state: "failed",
        code: `WEBHOOK_POLL_HTTP_${res.status}`,
        message: `Webhook 轮询失败（HTTP ${res.status}）：${text.slice(0, 200)}`,
        retryable: false,
      };
    }
    const json = (await res.json().catch(() => null)) as {
      status?: string;
      state?: string;
      progressPct?: number;
      stage?: string;
      resultBase64?: string;
      resultUrl?: string;
      mimeType?: string;
      error?: string;
      retryable?: boolean;
      pollAfterMs?: number;
    } | null;
    const status = (json?.status ?? json?.state ?? "running").toLowerCase();
    if (status === "succeeded" || status === "completed" || status === "done" || status === "ready") {
      if (json?.resultBase64) {
        return {
          state: "succeeded",
          bytes: new Uint8Array(Buffer.from(json.resultBase64, "base64")),
          mimeType: json.mimeType || "application/octet-stream",
        };
      }
      if (json?.resultUrl) {
        try {
          const dl = await downloadResult(json.resultUrl, config, signal);
          return { state: "succeeded", bytes: dl.bytes, mimeType: json.mimeType || dl.mimeType };
        } catch (error) {
          return {
            state: "failed",
            code: "WEBHOOK_DOWNLOAD_FAILED",
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          };
        }
      }
      return {
        state: "failed",
        code: "WEBHOOK_EMPTY_RESULT",
        message: "Webhook 任务声明已完成，但未提供 resultUrl 或 resultBase64。",
        retryable: false,
      };
    }
    if (status === "failed" || status === "error" || status === "cancelled") {
      return {
        state: "failed",
        code: "WEBHOOK_REMOTE_FAILED",
        message: json?.error || `远端任务以状态 ${status} 结束。`,
        retryable: json?.retryable ?? true,
      };
    }
    return {
      state: status === "queued" || status === "pending" ? "pending" : "running",
      ...(typeof json?.progressPct === "number" ? { progressPct: Math.max(0, Math.min(99, Math.round(json.progressPct))) } : {}),
      ...(json?.stage ? { stage: json.stage } : {}),
      pollAfterMs: typeof json?.pollAfterMs === "number" && json.pollAfterMs >= 500 ? json.pollAfterMs : 2_000,
    };
  },

  async cancel(
    config: DecryptedMediaProviderConfig,
    externalJobId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const cancelUrl = resolveJobUrl(config.baseUrl, config.webhookCancelUrlTemplate, externalJobId, "/{jobId}/cancel");
    assertValidEndpoint(cancelUrl);
    const bodyText = JSON.stringify({ externalJobId });
    await fetch(cancelUrl, {
      method: "POST",
      headers: buildWebhookHeaders(config, bodyText),
      body: bodyText,
      signal,
    }).catch(() => {});
  },
};
