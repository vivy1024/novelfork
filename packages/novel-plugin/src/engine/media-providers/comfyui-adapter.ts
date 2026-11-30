import { isHttpEndpoint } from "../net-guard.js";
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
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", `非法 ComfyUI 地址：${url}`, false, {
      whatHappened: `ComfyUI 地址「${url}」不满足 http(s) 协议白名单。`,
      whyItMatters: "仅允许访问 http:// 或 https:// 端点。",
      suggestedAction: "请填写类似 http://127.0.0.1:8188 的 ComfyUI 服务地址。",
    });
  }
}

function parseSizeDimensions(size?: string): { width: number; height: number } {
  const match = size?.match(/^(\d{2,4})x(\d{2,4})$/iu);
  if (match) {
    return {
      width: Math.max(64, Math.min(4096, Number(match[1]))),
      height: Math.max(64, Math.min(4096, Number(match[2]))),
    };
  }
  return { width: 1024, height: 1024 };
}

function replacePlaceholders(
  value: unknown,
  tokens: Readonly<Record<string, string | number>>,
): unknown {
  if (typeof value === "string") {
    for (const [placeholder, replacement] of Object.entries(tokens)) {
      if (value === placeholder) return replacement;
    }
    let out = value;
    for (const [placeholder, replacement] of Object.entries(tokens)) {
      out = out.replaceAll(placeholder, String(replacement));
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePlaceholders(item, tokens));
  }
  if (value && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = replacePlaceholders(v, tokens);
    }
    return next;
  }
  return value;
}

function buildHeaders(config: DecryptedMediaProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  return headers;
}

interface ComfyHistoryOutputFile {
  readonly filename?: string;
  readonly subfolder?: string;
  readonly type?: string;
}

interface ComfyHistoryNodeOutput {
  readonly images?: readonly ComfyHistoryOutputFile[];
  readonly gifs?: readonly ComfyHistoryOutputFile[];
  readonly videos?: readonly ComfyHistoryOutputFile[];
}

interface ComfyHistoryEntry {
  readonly status?: {
    readonly status_str?: string;
    readonly completed?: boolean;
    readonly messages?: ReadonlyArray<readonly [string, unknown]>;
  };
  readonly outputs?: Readonly<Record<string, ComfyHistoryNodeOutput>>;
}

function pickFirstOutputFile(entry: ComfyHistoryEntry): ComfyHistoryOutputFile | null {
  const outputs = entry.outputs;
  if (!outputs) return null;
  for (const nodeOut of Object.values(outputs)) {
    const candidate = nodeOut.videos?.[0] ?? nodeOut.gifs?.[0] ?? nodeOut.images?.[0];
    if (candidate?.filename) return candidate;
  }
  return null;
}

export const comfyuiAdapter: MediaGenerationAdapter = {
  protocol: "comfyui",
  capabilities: ["text-to-image", "image-to-image", "image-to-video", "text-to-video"],

  async probe(config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<MediaProbeResult> {
    const started = Date.now();
    const url = `${normalizeBaseUrl(config.baseUrl)}/system_stats`;
    assertValidEndpoint(url);
    try {
      const res = await fetch(url, { method: "GET", headers: buildHeaders(config), signal });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return {
          ok: false,
          detail: `ComfyUI 返回 HTTP ${res.status}: ${text.trim().slice(0, 200) || res.statusText}`,
          latencyMs,
        };
      }
      const json = (await res.json().catch(() => null)) as {
        system?: { comfyui_version?: string; os?: string };
        devices?: Array<{ name?: string }>;
      } | null;
      const version = json?.system?.comfyui_version ? ` v${json.system.comfyui_version}` : "";
      const gpu = json?.devices?.[0]?.name ? `（${json.devices[0].name}）` : "";
      const hasTemplate = Boolean(config.comfyWorkflowTemplate?.trim());
      return {
        ok: true,
        detail: `ComfyUI${version}${gpu} 连接正常${hasTemplate ? "，已载入 API 工作流模板。" : "（尚未导入 API 格式工作流模板，生成前请先导入）。"}`,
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
    if (!config.comfyWorkflowTemplate?.trim()) {
      throw new MediaProviderError("COMFYUI_WORKFLOW_REQUIRED", "ComfyUI Provider 尚未配置 API 格式工作流模板。", false, {
        whatHappened: `ComfyUI 服务「${config.name}」缺少 workflow JSON 模板。`,
        whyItMatters: "ComfyUI 是节点图执行器，必须知道具体的采样器、模型与输出节点编排才能提交 /prompt。",
        suggestedAction: "在 ComfyUI 中开启 Dev Mode，使用「Save (API Format)」导出 JSON 并粘贴到设置页（支持 {{PROMPT}}、{{NEGATIVE_PROMPT}}、{{SEED}}、{{WIDTH}}、{{HEIGHT}}、{{INPUT_IMAGE}} 占位符）。",
      });
    }
    let templateObj: unknown;
    try {
      templateObj = JSON.parse(config.comfyWorkflowTemplate);
    } catch {
      throw new MediaProviderError("INVALID_COMFY_WORKFLOW", "ComfyUI 工作流模板 JSON 解析失败。", false, {
        whatHappened: "保存的 ComfyUI 工作流模板不是有效 JSON。",
        whyItMatters: "无法构造 /prompt 提交体。",
        suggestedAction: "重新导入有效的 ComfyUI API 格式 JSON。",
      });
    }

    let uploadedImageName = "";
    if (req.referenceImageBytes) {
      const uploadUrl = `${base}/upload/image`;
      assertValidEndpoint(uploadUrl);
      const form = new FormData();
      const mime = req.referenceImageMime || "image/png";
      const ext = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
      form.append("image", new Blob([new Uint8Array(req.referenceImageBytes)], { type: mime }), `nf_${req.jobId}.${ext}`);
      form.append("overwrite", "true");
      const uploadRes = await fetch(uploadUrl, {
        method: "POST",
        headers: buildHeaders(config),
        body: form,
        signal,
      });
      if (!uploadRes.ok) {
        const text = await uploadRes.text().catch(() => "");
        throw new MediaProviderError("COMFYUI_UPLOAD_FAILED", `ComfyUI 上传参考图失败（HTTP ${uploadRes.status}）：${text.slice(0, 200)}`, uploadRes.status >= 500, {
          whatHappened: `向 ComfyUI /upload/image 上传参考图失败（HTTP ${uploadRes.status}）。`,
          whyItMatters: "图生图 / 图生视频依赖上传的输入图像文件。",
          suggestedAction: "检查 ComfyUI 服务运行状态与磁盘写入权限后重试。",
        });
      }
      const uploadJson = (await uploadRes.json().catch(() => null)) as { name?: string } | null;
      uploadedImageName = uploadJson?.name?.trim() || `nf_${req.jobId}.${ext}`;
    }

    const { width, height } = parseSizeDimensions(req.size || config.defaultSize);
    const seed = typeof req.seed === "number" && Number.isFinite(req.seed)
      ? Math.trunc(req.seed)
      : Math.floor(Math.random() * 2_147_483_647);
    const promptGraph = replacePlaceholders(templateObj, {
      "{{PROMPT}}": req.prompt,
      "{{NEGATIVE_PROMPT}}": req.negativePrompt ?? "",
      "{{SEED}}": seed,
      "{{WIDTH}}": width,
      "{{HEIGHT}}": height,
      "{{INPUT_IMAGE}}": uploadedImageName,
      "{{MODEL}}": config.model,
    });

    const promptUrl = `${base}/prompt`;
    assertValidEndpoint(promptUrl);
    const res = await fetch(promptUrl, {
      method: "POST",
      headers: { ...buildHeaders(config), "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: promptGraph, client_id: `novelfork_${req.jobId}` }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MediaProviderError(
        `COMFYUI_PROMPT_HTTP_${res.status}`,
        `ComfyUI 提交任务失败（HTTP ${res.status}）：${text.trim().slice(0, 240)}`,
        res.status >= 500,
        {
          whatHappened: `向 ComfyUI /prompt 提交工作流失败（HTTP ${res.status}）。`,
          whyItMatters: "工作流节点缺失插件、模型文件不存在或占位符替换后类型不合法。",
          suggestedAction: "在 ComfyUI 控制台查看具体节点报错，修正 API 模板后重试。",
        },
      );
    }
    const json = (await res.json().catch(() => null)) as { prompt_id?: string; node_errors?: Record<string, unknown> } | null;
    if (!json?.prompt_id) {
      throw new MediaProviderError("COMFYUI_MISSING_PROMPT_ID", "ComfyUI /prompt 响应缺少 prompt_id。", false, {
        whatHappened: "ComfyUI 未返回任务标识 prompt_id。",
        whyItMatters: "可能存在节点校验错误（node_errors）。",
        suggestedAction: "检查 ComfyUI 工作流模板中的节点参数与模型名。",
      });
    }
    return {
      mode: "async",
      externalJobId: json.prompt_id,
      pollAfterMs: 1_500,
      meta: { seed, width, height },
    };
  },

  async poll(
    config: DecryptedMediaProviderConfig,
    externalJobId: string,
    signal: AbortSignal,
  ): Promise<MediaPollResult> {
    const base = normalizeBaseUrl(config.baseUrl);
    const historyUrl = `${base}/history/${encodeURIComponent(externalJobId)}`;
    assertValidEndpoint(historyUrl);
    const res = await fetch(historyUrl, { method: "GET", headers: buildHeaders(config), signal });
    if (!res.ok) {
      if (res.status >= 500) {
        return { state: "running", stage: "等待 ComfyUI 响应", pollAfterMs: 2_500 };
      }
      const text = await res.text().catch(() => "");
      return {
        state: "failed",
        code: `COMFYUI_HISTORY_HTTP_${res.status}`,
        message: `查询 ComfyUI 任务历史失败（HTTP ${res.status}）：${text.slice(0, 200)}`,
        retryable: false,
      };
    }
    const historyMap = (await res.json().catch(() => null)) as Record<string, ComfyHistoryEntry> | null;
    const entry = historyMap?.[externalJobId];
    if (!entry) {
      return { state: "running", progressPct: 25, stage: "ComfyUI 队列执行中", pollAfterMs: 1_500 };
    }
    if (entry.status?.status_str === "error") {
      return {
        state: "failed",
        code: "COMFYUI_EXECUTION_ERROR",
        message: "ComfyUI 工作流执行失败，请检查 ComfyUI 服务端日志。",
        retryable: true,
      };
    }
    const outputFile = pickFirstOutputFile(entry);
    if (!outputFile?.filename) {
      if (entry.status?.completed) {
        return {
          state: "failed",
          code: "COMFYUI_NO_OUTPUT",
          message: "ComfyUI 工作流已完成，但未产生任何图片或视频输出文件。",
          retryable: false,
        };
      }
      return { state: "running", progressPct: 60, stage: "ComfyUI 渲染输出中", pollAfterMs: 1_500 };
    }
    const params = new URLSearchParams({
      filename: outputFile.filename,
      subfolder: outputFile.subfolder ?? "",
      type: outputFile.type ?? "output",
    });
    const viewUrl = `${base}/view?${params.toString()}`;
    assertValidEndpoint(viewUrl);
    const fileRes = await fetch(viewUrl, { method: "GET", headers: buildHeaders(config), signal });
    if (!fileRes.ok) {
      return {
        state: "failed",
        code: `COMFYUI_VIEW_HTTP_${fileRes.status}`,
        message: `拉取 ComfyUI 输出文件「${outputFile.filename}」失败（HTTP ${fileRes.status}）。`,
        retryable: fileRes.status >= 500,
      };
    }
    const bytes = new Uint8Array(await fileRes.arrayBuffer());
    const mimeType = fileRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
    return {
      state: "succeeded",
      bytes,
      mimeType,
      meta: { filename: outputFile.filename },
    };
  },

  async cancel(
    config: DecryptedMediaProviderConfig,
    externalJobId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const base = normalizeBaseUrl(config.baseUrl);
    const interruptUrl = `${base}/interrupt`;
    assertValidEndpoint(interruptUrl);
    await fetch(interruptUrl, {
      method: "POST",
      headers: { ...buildHeaders(config), "Content-Type": "application/json" },
      body: JSON.stringify({ prompt_id: externalJobId }),
      signal,
    }).catch(() => {});
  },
};
