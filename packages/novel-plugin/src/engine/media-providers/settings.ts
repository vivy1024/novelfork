import {
  createKvRepository,
  getStorageDatabase,
  type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { isHttpEndpoint } from "../net-guard.js";
import { decryptSecret, encryptSecret } from "../secret-box.js";
import {
  MediaProviderError,
  MediaProviderPatchSchema,
  type DecryptedMediaProviderConfig,
  type MediaCapability,
  type MediaProviderPatch,
  type PublicMediaProviderConfig,
} from "./types.js";

export const MEDIA_PROVIDERS_KV_KEY = "settings:media-providers";
export const MEDIA_SECRET_MASK = "********";

interface StoredMediaProviderRow {
  readonly id: string;
  readonly name: string;
  readonly protocol: DecryptedMediaProviderConfig["protocol"];
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly capabilities: readonly MediaCapability[];
  readonly apiKey?: unknown;
  readonly defaultSize?: string;
  readonly defaultQuality?: string;
  readonly apiStyle?: "generateContent" | "imagen";
  readonly comfyWorkflowTemplate?: string;
  readonly webhookPollUrlTemplate?: string;
  readonly webhookCancelUrlTemplate?: string;
  readonly webhookSecret?: unknown;
}

export interface MediaProvidersStore {
  get(key: string): Promise<string | null | undefined> | string | null | undefined;
  set(key: string, value: string): Promise<void> | void;
}

function defaultStore(storage?: StorageDatabase): MediaProvidersStore {
  const repo = createKvRepository(storage ?? getStorageDatabase());
  return {
    get: (key) => repo.get(key),
    set: (key, value) => repo.set(key, value),
  };
}

function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 4) return MEDIA_SECRET_MASK;
  return `${MEDIA_SECRET_MASK}${trimmed.slice(-4)}`;
}

async function readStoredRows(store: MediaProvidersStore): Promise<StoredMediaProviderRow[]> {
  const raw = await store.get(MEDIA_PROVIDERS_KV_KEY);
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredMediaProviderRow[]) : [];
  } catch {
    return [];
  }
}

async function decryptRow(row: StoredMediaProviderRow): Promise<DecryptedMediaProviderConfig | null> {
  if (!row || typeof row.id !== "string" || typeof row.baseUrl !== "string") return null;
  if (!isHttpEndpoint(row.baseUrl)) return null;
  const apiKey = row.apiKey === undefined ? "" : (await decryptSecret(row.apiKey).catch(() => "")).trim();
  const webhookSecret = row.webhookSecret === undefined
    ? undefined
    : ((await decryptSecret(row.webhookSecret).catch(() => "")).trim() || undefined);
  return {
    id: row.id,
    name: row.name || row.id,
    protocol: row.protocol,
    enabled: Boolean(row.enabled),
    baseUrl: row.baseUrl.trim().replace(/\/+$/u, ""),
    model: typeof row.model === "string" ? row.model.trim() : "",
    capabilities: Array.isArray(row.capabilities) && row.capabilities.length > 0 ? row.capabilities : ["text-to-image"],
    apiKey,
    ...(row.defaultSize ? { defaultSize: row.defaultSize } : {}),
    ...(row.defaultQuality ? { defaultQuality: row.defaultQuality } : {}),
    ...(row.apiStyle ? { apiStyle: row.apiStyle } : {}),
    ...(row.comfyWorkflowTemplate ? { comfyWorkflowTemplate: row.comfyWorkflowTemplate } : {}),
    ...(row.webhookPollUrlTemplate ? { webhookPollUrlTemplate: row.webhookPollUrlTemplate } : {}),
    ...(row.webhookCancelUrlTemplate ? { webhookCancelUrlTemplate: row.webhookCancelUrlTemplate } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
  };
}

export function toPublicMediaProviderConfig(config: DecryptedMediaProviderConfig): PublicMediaProviderConfig {
  return {
    id: config.id,
    name: config.name,
    protocol: config.protocol,
    enabled: config.enabled,
    baseUrl: config.baseUrl,
    model: config.model,
    capabilities: config.capabilities,
    hasApiKey: config.apiKey.length > 0,
    apiKeyMasked: maskSecret(config.apiKey),
    ...(config.defaultSize ? { defaultSize: config.defaultSize } : {}),
    ...(config.defaultQuality ? { defaultQuality: config.defaultQuality } : {}),
    ...(config.apiStyle ? { apiStyle: config.apiStyle } : {}),
    ...(config.comfyWorkflowTemplate ? { comfyWorkflowTemplate: config.comfyWorkflowTemplate } : {}),
    ...(config.webhookPollUrlTemplate ? { webhookPollUrlTemplate: config.webhookPollUrlTemplate } : {}),
    ...(config.webhookCancelUrlTemplate ? { webhookCancelUrlTemplate: config.webhookCancelUrlTemplate } : {}),
    hasWebhookSecret: Boolean(config.webhookSecret),
  };
}

export async function listDecryptedMediaProviders(
  options: { readonly storage?: StorageDatabase; readonly store?: MediaProvidersStore } = {},
): Promise<DecryptedMediaProviderConfig[]> {
  const store = options.store ?? defaultStore(options.storage);
  const rows = await readStoredRows(store);
  const out: DecryptedMediaProviderConfig[] = [];
  for (const row of rows) {
    const dec = await decryptRow(row);
    if (dec) out.push(dec);
  }
  return out;
}

export async function listPublicMediaProviders(
  options: { readonly storage?: StorageDatabase; readonly store?: MediaProvidersStore } = {},
): Promise<PublicMediaProviderConfig[]> {
  const list = await listDecryptedMediaProviders(options);
  return list.map(toPublicMediaProviderConfig);
}

export async function getDecryptedMediaProviderById(
  providerId: string,
  options: { readonly storage?: StorageDatabase; readonly store?: MediaProvidersStore } = {},
): Promise<DecryptedMediaProviderConfig | null> {
  const list = await listDecryptedMediaProviders(options);
  return list.find((item) => item.id === providerId) ?? null;
}

export async function resolveMediaProviderForCapability(
  capability: MediaCapability,
  options: {
    readonly providerId?: string;
    readonly storage?: StorageDatabase;
    readonly store?: MediaProvidersStore;
  } = {},
): Promise<DecryptedMediaProviderConfig> {
  const list = await listDecryptedMediaProviders(options);
  const enabled = list.filter((item) => item.enabled);
  if (options.providerId?.trim()) {
    const target = enabled.find((item) => item.id === options.providerId!.trim());
    if (!target) {
      throw new MediaProviderError(
        "MEDIA_PROVIDER_NOT_FOUND",
        `未找到已启用的媒体 Provider「${options.providerId}」。`,
        false,
        {
          whatHappened: `指定的媒体服务「${options.providerId}」不存在或已禁用。`,
          whyItMatters: "系统不会使用假图或未配置的端点替代真实生图/生视频服务。",
          suggestedAction: "请前往「全局设置 → 小说 → 多模态生图/视频」启用或重新选择已配置的 Provider。",
        },
      );
    }
    if (!target.capabilities.includes(capability)) {
      throw new MediaProviderError(
        "MEDIA_CAPABILITY_UNSUPPORTED",
        `媒体 Provider「${target.name}」未声明支持 ${capability} 能力。`,
        false,
        {
          whatHappened: `所选服务「${target.name}」（协议 ${target.protocol}）不支持「${capability}」。`,
          whyItMatters: "图像与视频接口协议不同，强行调用必然失败。",
          suggestedAction: "请在「全局设置 → 小说 → 多模态生图/视频」中配置支持该能力的 ComfyUI 或异步 Webhook 端点，或在工作流中切换到仅保留静图分支。",
        },
      );
    }
    return target;
  }

  const matched = enabled.find((item) => item.capabilities.includes(capability));
  if (!matched) {
    const isVideo = capability === "image-to-video" || capability === "text-to-video";
    throw new MediaProviderError(
      "MEDIA_PROVIDER_UNCONFIGURED",
      `尚未配置支持 ${capability} 的多模态媒体 Provider。`,
      false,
      {
        whatHappened: isVideo
          ? "当前没有已启用的视频生成端点（ComfyUI 视频流或异步 Webhook）。"
          : "当前没有已启用的生图服务端点（OpenAI / Gemini / ComfyUI / Webhook）。",
        whyItMatters: "NovelFork 坚持真实生成、不使用假占位图冒充结果。",
        suggestedAction: "请前往「全局设置 → 小说 → 多模态生图/视频」配置并测试至少一个可用端点后重试。",
      },
    );
  }
  return matched;
}

/**
 * Webhook 轮询/取消请求实际发往的 origin：设了模板取模板（{jobId} 占位符替换后解析），
 * 否则回落到 baseUrl（与 webhook-async-adapter 的 resolveJobUrl 口径一致）。无法解析时返回 null。
 */
function effectiveTemplateOrigin(template: string | undefined, baseUrl: string): string | null {
  const target = template?.trim() ? template.trim().replaceAll("{jobId}", "sample") : baseUrl;
  try {
    return new URL(target).origin;
  } catch {
    return null;
  }
}

export async function upsertMediaProvider(
  patchInput: unknown,
  options: { readonly storage?: StorageDatabase; readonly store?: MediaProvidersStore } = {},
): Promise<PublicMediaProviderConfig> {
  const parsed: MediaProviderPatch = MediaProviderPatchSchema.parse(patchInput);
  if (!isHttpEndpoint(parsed.baseUrl)) {
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", "端点地址仅允许 http:// 或 https:// 协议。", false, {
      whatHappened: `提交的端点地址「${parsed.baseUrl}」不是合法的 http(s) URL。`,
      whyItMatters: "协议白名单防止借助 file:// 或 data:// 读取本机敏感文件。",
      suggestedAction: "填写以 http:// 或 https:// 开头的服务地址（如 http://127.0.0.1:8188 或 https://api.openai.com/v1）。",
    });
  }
  if (parsed.webhookPollUrlTemplate && !isHttpEndpoint(parsed.webhookPollUrlTemplate.replaceAll("{jobId}", "sample"))) {
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", "Webhook 轮询地址仅允许 http(s) 协议。", false, {
      whatHappened: "Webhook pollUrl 模板不是合法的 http(s) URL。",
      whyItMatters: "所有外发请求均须满足协议白名单。",
      suggestedAction: "填写合法的 http(s) 轮询地址模板（可包含 {jobId} 占位符）。",
    });
  }
  if (parsed.webhookCancelUrlTemplate && !isHttpEndpoint(parsed.webhookCancelUrlTemplate.replaceAll("{jobId}", "sample"))) {
    throw new MediaProviderError("INVALID_MEDIA_ENDPOINT", "Webhook 取消地址仅允许 http(s) 协议。", false, {
      whatHappened: "Webhook cancelUrl 模板不是合法的 http(s) URL。",
      whyItMatters: "所有外发请求均须满足协议白名单。",
      suggestedAction: "填写合法的 http(s) 取消地址模板。",
    });
  }
  if (parsed.protocol === "comfyui" && parsed.comfyWorkflowTemplate?.trim()) {
    try {
      const wf = JSON.parse(parsed.comfyWorkflowTemplate);
      if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
        throw new Error("必须为 JSON 对象");
      }
    } catch {
      throw new MediaProviderError("INVALID_COMFY_WORKFLOW", "ComfyUI 工作流模板不是合法的 API 格式 JSON 对象。", false, {
        whatHappened: "填写的 ComfyUI workflowTemplate 无法解析为 JSON 对象。",
        whyItMatters: "ComfyUI /prompt 接口需要节点编号映射的 API JSON 格式。",
        suggestedAction: "在 ComfyUI 中开启 Dev Mode 后使用「Save (API Format)」导出 JSON 并粘贴进来。",
      });
    }
  }

  const store = options.store ?? defaultStore(options.storage);
  const existingRows = await readStoredRows(store);
  const previousRow = existingRows.find((r) => r.id === parsed.id);

  const normalizedBaseUrl = parsed.baseUrl.trim().replace(/\/+$/u, "");
  // 密钥会随请求发往 baseUrl 与 Webhook 轮询/取消模板；任一目标换绑（baseUrl 变化，或模板换到
  // 其他 origin）都清空已存密钥，要求重新输入，防止把旧密钥带到新地址。
  const endpointChanged = Boolean(
    previousRow
      && (previousRow.baseUrl.trim().replace(/\/+$/u, "") !== normalizedBaseUrl
        || effectiveTemplateOrigin(previousRow.webhookPollUrlTemplate, previousRow.baseUrl)
          !== effectiveTemplateOrigin(parsed.webhookPollUrlTemplate, normalizedBaseUrl)
        || effectiveTemplateOrigin(previousRow.webhookCancelUrlTemplate, previousRow.baseUrl)
          !== effectiveTemplateOrigin(parsed.webhookCancelUrlTemplate, normalizedBaseUrl)),
  );

  let nextApiKeyCipher: unknown = endpointChanged ? undefined : previousRow?.apiKey;
  if (parsed.apiKey !== undefined) {
    const trimmed = parsed.apiKey.trim();
    if (!trimmed) {
      nextApiKeyCipher = undefined;
    } else if (!trimmed.startsWith(MEDIA_SECRET_MASK)) {
      nextApiKeyCipher = await encryptSecret(trimmed);
    }
  }

  let nextWebhookSecretCipher: unknown = endpointChanged ? undefined : previousRow?.webhookSecret;
  if (parsed.webhookSecret !== undefined) {
    const trimmed = parsed.webhookSecret.trim();
    if (!trimmed) {
      nextWebhookSecretCipher = undefined;
    } else if (!trimmed.startsWith(MEDIA_SECRET_MASK)) {
      nextWebhookSecretCipher = await encryptSecret(trimmed);
    }
  }

  const nextRow: StoredMediaProviderRow = {
    id: parsed.id,
    name: parsed.name,
    protocol: parsed.protocol,
    enabled: parsed.enabled,
    baseUrl: normalizedBaseUrl,
    model: parsed.model.trim(),
    capabilities: parsed.capabilities,
    ...(nextApiKeyCipher !== undefined ? { apiKey: nextApiKeyCipher } : {}),
    ...(parsed.defaultSize ? { defaultSize: parsed.defaultSize } : {}),
    ...(parsed.defaultQuality ? { defaultQuality: parsed.defaultQuality } : {}),
    ...(parsed.apiStyle ? { apiStyle: parsed.apiStyle } : {}),
    ...(parsed.comfyWorkflowTemplate !== undefined ? { comfyWorkflowTemplate: parsed.comfyWorkflowTemplate } : {}),
    ...(parsed.webhookPollUrlTemplate ? { webhookPollUrlTemplate: parsed.webhookPollUrlTemplate } : {}),
    ...(parsed.webhookCancelUrlTemplate ? { webhookCancelUrlTemplate: parsed.webhookCancelUrlTemplate } : {}),
    ...(nextWebhookSecretCipher !== undefined ? { webhookSecret: nextWebhookSecretCipher } : {}),
  };

  const updatedRows = previousRow
    ? existingRows.map((r) => (r.id === parsed.id ? nextRow : r))
    : [...existingRows, nextRow];
  await store.set(MEDIA_PROVIDERS_KV_KEY, JSON.stringify(updatedRows));

  const decrypted = await decryptRow(nextRow);
  if (!decrypted) {
    throw new MediaProviderError("MEDIA_PROVIDER_SAVE_FAILED", "保存媒体 Provider 后校验失败。", false, {
      whatHappened: "新写入的配置无法正常解密回读。",
      whyItMatters: "可能本机密钥文件异常。",
      suggestedAction: "检查 NOVELFORK_HOME 写入权限后重试。",
    });
  }
  return toPublicMediaProviderConfig(decrypted);
}

export async function deleteMediaProvider(
  providerId: string,
  options: { readonly storage?: StorageDatabase; readonly store?: MediaProvidersStore } = {},
): Promise<boolean> {
  const store = options.store ?? defaultStore(options.storage);
  const existingRows = await readStoredRows(store);
  const filtered = existingRows.filter((r) => r.id !== providerId);
  if (filtered.length === existingRows.length) return false;
  await store.set(MEDIA_PROVIDERS_KV_KEY, JSON.stringify(filtered));
  return true;
}
