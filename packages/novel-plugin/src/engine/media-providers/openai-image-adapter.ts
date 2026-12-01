import { isHttpEndpoint } from "../net-guard.js";
import { fetchWithManualRedirects, OutboundRedirectError } from "../outbound-fetch.js";
import {
  MediaProviderError,
  type DecryptedMediaProviderConfig,
  type MediaGenerationAdapter,
  type MediaProbeResult,
  type MediaSubmitReceipt,
  type MediaSubmitRequest,
} from "./types.js";

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "");
}

function assertValidEndpoint(url: string): void {
  if (!isHttpEndpoint(url)) {
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", `非法端点地址：${url}`, false, {
      whatHappened: `请求地址「${url}」不满足 http(s) 协议白名单。`,
      whyItMatters: "仅允许访问 http:// 或 https:// 媒体服务端点。",
      suggestedAction: "检查「全局设置 → 小说 → 多模态生图/视频」中的端点地址。",
    });
  }
}

function classifyHttpFailure(status: number, bodyText: string, providerName: string): MediaProviderError {
  const snippet = bodyText.trim().slice(0, 320);
  if (status === 401 || status === 403) {
    return new MediaProviderError(
      "MEDIA_PROVIDER_AUTH_FAILED",
      `媒体服务「${providerName}」鉴权失败（HTTP ${status}）。`,
      false,
      {
        whatHappened: `向 ${providerName} 发起请求时返回 HTTP ${status}${snippet ? `：${snippet}` : ""}。`,
        whyItMatters: "API Key 缺失、过期或无对应图像模型权限。",
        suggestedAction: "请前往「全局设置 → 小说 → 多模态生图/视频」核对 API Key 与模型名。",
      },
    );
  }
  if (status === 429) {
    return new MediaProviderError(
      "MEDIA_PROVIDER_RATE_LIMITED",
      `媒体服务「${providerName}」触发限流（HTTP 429）。`,
      true,
      {
        whatHappened: `${providerName} 返回限流响应（HTTP 429）。`,
        whyItMatters: "并发请求数或账户配额暂时达到上限。",
        suggestedAction: "稍后点击重试，或在设置中切换至其他已启用的生图 Provider。",
      },
    );
  }
  const retryable = status >= 500 || status === 408;
  return new MediaProviderError(
    `MEDIA_PROVIDER_HTTP_${status}`,
    `媒体服务「${providerName}」返回错误（HTTP ${status}）：${snippet || "无详情"}`,
    retryable,
    {
      whatHappened: `${providerName} 返回 HTTP ${status} 错误。`,
      whyItMatters: retryable ? "上游生图服务暂时异常或超时。" : "请求参数（模型名、尺寸或提示词）被上游接口拒绝。",
      suggestedAction: retryable ? "稍后点击重试。" : "检查模型名、尺寸参数或提示词是否符合该供应商规范。",
    },
  );
}

/** 结果下载最多跟随的重定向次数（CDN 临时链接常见 302），每跳都做协议校验。 */
const MAX_RESULT_REDIRECTS = 3;

/**
 * 下载供应商返回的临时图片链接。结果链接通常在 CDN 上，不附带 API Key；
 * 重定向手动跟随（逐跳 http(s) 校验，最多 3 次），不交给 fetch 自动跟随。
 */
async function fetchBinaryFromUrl(url: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
  assertValidEndpoint(url);
  let res: Response;
  try {
    res = await fetchWithManualRedirects(url, { method: "GET", signal }, { maxRedirects: MAX_RESULT_REDIRECTS });
  } catch (error) {
    if (error instanceof OutboundRedirectError) {
      throw new MediaProviderError("MEDIA_DOWNLOAD_FAILED", `下载生成结果失败：${error.message}`, false, {
        whatHappened: "供应商返回的图片链接重定向过多或指向了非 http(s) 地址。",
        whyItMatters: "未经校验的重定向可能把请求引向本机文件或其他非预期地址。",
        suggestedAction: "点击重试；若持续出现请检查该供应商或中转站的结果链接配置。",
      });
    }
    throw error;
  }
  if (!res.ok) {
    throw new MediaProviderError(
      "MEDIA_DOWNLOAD_FAILED",
      `下载生成结果失败（HTTP ${res.status}）。`,
      res.status >= 500,
      {
        whatHappened: `拉取供应商返回的临时图片链接失败（HTTP ${res.status}）。`,
        whyItMatters: "临时链接可能已过期或网络暂时中断。",
        suggestedAction: "点击重试重新生成。",
      },
    );
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  return { bytes: buf, mimeType };
}

export const openaiImageAdapter: MediaGenerationAdapter = {
  protocol: "openai-image",
  capabilities: ["text-to-image", "image-to-image"],

  async probe(config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<MediaProbeResult> {
    const started = Date.now();
    const url = `${normalizeBaseUrl(config.baseUrl)}/models`;
    assertValidEndpoint(url);
    const headers: Record<string, string> = {};
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    try {
      const res = await fetch(url, { method: "GET", headers, signal });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return {
          ok: false,
          detail: `HTTP ${res.status}: ${text.trim().slice(0, 200) || res.statusText}`,
          latencyMs,
        };
      }
      const json = (await res.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
      const count = Array.isArray(json?.data) ? json.data.length : 0;
      const hasTarget = config.model
        ? Boolean(json?.data?.some((m) => m.id === config.model))
        : false;
      const detail = config.model
        ? (hasTarget
          ? `连接成功，已找到模型「${config.model}」（共 ${count} 个模型）。`
          : `连接成功（共 ${count} 个模型，未在列表显式看到「${config.model}」，部分中转站会隐藏图像模型列表）。`)
        : `连接成功（返回 ${count} 个模型）。`;
      return { ok: true, detail, latencyMs };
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
    const base = normalizeBaseUrl(config.baseUrl);
    const headers: Record<string, string> = {};
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

    let res: Response;
    if (req.capability === "image-to-image" && req.referenceImageBytes) {
      const url = `${base}/images/edits`;
      assertValidEndpoint(url);
      const form = new FormData();
      if (config.model) form.append("model", config.model);
      form.append("prompt", req.prompt);
      const size = req.size || config.defaultSize;
      if (size) form.append("size", size);
      form.append("response_format", "b64_json");
      const mime = req.referenceImageMime || "image/png";
      const ext = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
      form.append("image", new Blob([new Uint8Array(req.referenceImageBytes)], { type: mime }), `reference.${ext}`);
      res = await fetch(url, { method: "POST", headers, body: form, signal });
    } else {
      const url = `${base}/images/generations`;
      assertValidEndpoint(url);
      headers["Content-Type"] = "application/json";
      const body: Record<string, unknown> = {
        model: config.model || "gpt-image-1",
        prompt: req.prompt,
        n: 1,
        response_format: "b64_json",
      };
      const size = req.size || config.defaultSize;
      if (size) body.size = size;
      const quality = req.quality || config.defaultQuality;
      if (quality) body.quality = quality;
      res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw classifyHttpFailure(res.status, text, config.name);
    }

    const payload = (await res.json().catch(() => null)) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    } | null;
    const item = payload?.data?.[0];
    if (!item) {
      throw new MediaProviderError("MEDIA_EMPTY_RESPONSE", "OpenAI 生图接口未返回图像数据。", true, {
        whatHappened: "响应 JSON 中缺少 data[0] 图像条目。",
        whyItMatters: "上游模型可能触发安全策略或返回了非标准格式。",
        suggestedAction: "调整提示词或检查模型兼容性后重试。",
      });
    }
    if (typeof item.b64_json === "string" && item.b64_json.trim()) {
      const bytes = new Uint8Array(Buffer.from(item.b64_json.trim(), "base64"));
      return {
        mode: "sync",
        bytes,
        mimeType: "image/png",
        ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {}),
      };
    }
    if (typeof item.url === "string" && item.url.trim()) {
      const downloaded = await fetchBinaryFromUrl(item.url.trim(), signal);
      return {
        mode: "sync",
        bytes: downloaded.bytes,
        mimeType: downloaded.mimeType,
        ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {}),
      };
    }
    throw new MediaProviderError("MEDIA_EMPTY_RESPONSE", "OpenAI 生图接口既未返回 b64_json 也未返回 url。", false, {
      whatHappened: "响应条目中不含可落盘的图像字节或下载链接。",
      whyItMatters: "上游接口可能与 OpenAI Images 协议不完全兼容。",
      suggestedAction: "确认该端点支持 /images/generations 标准响应格式。",
    });
  },
};
