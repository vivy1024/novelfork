import { isHttpEndpoint } from "../net-guard.js";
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

function buildGeminiAuthHeaders(config: DecryptedMediaProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers["x-goog-api-key"] = config.apiKey;
  return headers;
}

function classifyGeminiFailure(status: number, bodyText: string, providerName: string): MediaProviderError {
  const snippet = bodyText.trim().slice(0, 320);
  if (status === 401 || status === 403) {
    return new MediaProviderError("MEDIA_PROVIDER_AUTH_FAILED", `Gemini 媒体服务「${providerName}」鉴权失败（HTTP ${status}）。`, false, {
      whatHappened: `调用 ${providerName} 时返回 HTTP ${status}${snippet ? `：${snippet}` : ""}。`,
      whyItMatters: "API Key 无效、受限或未开通图像生成权限。",
      suggestedAction: "前往「全局设置 → 小说 → 多模态生图/视频」检查 Gemini API Key 与接口地址。",
    });
  }
  const retryable = status === 429 || status >= 500 || status === 408;
  return new MediaProviderError(`MEDIA_PROVIDER_HTTP_${status}`, `Gemini 媒体服务「${providerName}」返回 HTTP ${status}：${snippet || "无详情"}`, retryable, {
    whatHappened: `${providerName} 返回 HTTP ${status} 错误。`,
    whyItMatters: retryable ? "上游 Gemini 接口暂时限流或不可用。" : "模型名、apiStyle（generateContent / imagen）或提示词参数不被接受。",
    suggestedAction: retryable ? "稍后点击重试。" : "检查模型名与接口风格设置（Imagen 模型选 imagen，Gemini 原生生图模型选 generateContent）。",
  });
}

function resolveApiStyle(config: DecryptedMediaProviderConfig): "generateContent" | "imagen" {
  if (config.apiStyle) return config.apiStyle;
  return /^imagen/iu.test(config.model.trim()) ? "imagen" : "generateContent";
}

export const geminiImageAdapter: MediaGenerationAdapter = {
  protocol: "gemini-image",
  capabilities: ["text-to-image", "image-to-image"],

  async probe(config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<MediaProbeResult> {
    const started = Date.now();
    const base = normalizeBaseUrl(config.baseUrl);
    const model = config.model.trim();
    const url = model ? `${base}/models/${encodeURIComponent(model)}` : `${base}/models`;
    assertValidEndpoint(url);
    try {
      const res = await fetch(url, { method: "GET", headers: buildGeminiAuthHeaders(config), signal });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return {
          ok: false,
          detail: `HTTP ${res.status}: ${text.trim().slice(0, 200) || res.statusText}`,
          latencyMs,
        };
      }
      return {
        ok: true,
        detail: model ? `Gemini 端点连接成功，模型「${model}」可访问。` : "Gemini 端点连接成功。",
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
    const base = normalizeBaseUrl(config.baseUrl);
    const model = config.model.trim() || "gemini-2.5-flash-image";
    const style = resolveApiStyle(config);
    const headers = buildGeminiAuthHeaders(config);

    if (style === "imagen") {
      const url = `${base}/models/${encodeURIComponent(model)}:predict`;
      assertValidEndpoint(url);
      const parameters: Record<string, unknown> = { sampleCount: 1 };
      if (req.aspectRatio) parameters.aspectRatio = req.aspectRatio;
      const body = {
        instances: [{ prompt: req.prompt }],
        parameters,
      };
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw classifyGeminiFailure(res.status, text, config.name);
      }
      const json = (await res.json().catch(() => null)) as {
        predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
      } | null;
      const pred = json?.predictions?.[0];
      if (!pred?.bytesBase64Encoded) {
        throw new MediaProviderError("MEDIA_EMPTY_RESPONSE", "Gemini Imagen 未返回图像字节。", true, {
          whatHappened: "Imagen predict 响应中缺少 predictions[0].bytesBase64Encoded。",
          whyItMatters: "请求可能触发内容过滤或模型版本不支持该参数。",
          suggestedAction: "调整提示词或检查模型名后重试。",
        });
      }
      return {
        mode: "sync",
        bytes: new Uint8Array(Buffer.from(pred.bytesBase64Encoded, "base64")),
        mimeType: pred.mimeType || "image/png",
      };
    }

    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    assertValidEndpoint(url);
    const parts: Array<Record<string, unknown>> = [];
    if (req.referenceImageBytes) {
      parts.push({
        inlineData: {
          mimeType: req.referenceImageMime || "image/png",
          data: Buffer.from(req.referenceImageBytes).toString("base64"),
        },
      });
    }
    parts.push({ text: req.prompt });
    const generationConfig: Record<string, unknown> = {
      responseModalities: ["IMAGE", "TEXT"],
    };
    if (req.aspectRatio) {
      generationConfig.imageConfig = { aspectRatio: req.aspectRatio };
    }
    const body = {
      contents: [{ role: "user", parts }],
      generationConfig,
    };
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw classifyGeminiFailure(res.status, text, config.name);
    }
    const json = (await res.json().catch(() => null)) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string };
            inline_data?: { data?: string; mime_type?: string };
            text?: string;
          }>;
        };
      }>;
    } | null;
    const responseParts = json?.candidates?.[0]?.content?.parts ?? [];
    for (const part of responseParts) {
      const inline = part.inlineData ?? part.inline_data;
      if (inline?.data) {
        const mimeType = ("mimeType" in inline ? inline.mimeType : undefined)
          ?? ("mime_type" in inline ? inline.mime_type : undefined)
          ?? "image/png";
        return {
          mode: "sync",
          bytes: new Uint8Array(Buffer.from(inline.data, "base64")),
          mimeType,
        };
      }
    }
    const textHint = responseParts.map((p) => p.text).filter(Boolean).join(" ").slice(0, 200);
    throw new MediaProviderError(
      "MEDIA_EMPTY_RESPONSE",
      `Gemini generateContent 未返回 inlineData 图像${textHint ? `（模型返回文本：${textHint}）` : ""}。`,
      true,
      {
        whatHappened: "Gemini 模型响应里没有内嵌图片数据。",
        whyItMatters: "可能所填模型不是图像生成模型，或提示词被安全策略拦截仅返回了文本。",
        suggestedAction: "确认模型为支持图像输出的 Gemini 模型（或切换 apiStyle 为 imagen）后重试。",
      },
    );
  },
};
