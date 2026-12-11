import type { MediaProviderProtocol } from "../media-assets/types.js";
import { comfyuiAdapter } from "./comfyui-adapter.js";
import { geminiImageAdapter } from "./gemini-image-adapter.js";
import { openaiImageAdapter } from "./openai-image-adapter.js";
import { MediaProviderError, type MediaGenerationAdapter } from "./types.js";
import { webhookAsyncAdapter } from "./webhook-async-adapter.js";

// 注意：author-upload（作者本地上传的资产）不是生成协议，没有也不应有生成适配器，
// 故映射为可选——命中缺失时 getMediaGenerationAdapter 抛 UNSUPPORTED_MEDIA_PROTOCOL。
const ADAPTERS: Partial<Readonly<Record<MediaProviderProtocol, MediaGenerationAdapter>>> = {
  "openai-image": openaiImageAdapter,
  "gemini-image": geminiImageAdapter,
  comfyui: comfyuiAdapter,
  "webhook-async": webhookAsyncAdapter,
};

export function getMediaGenerationAdapter(protocol: MediaProviderProtocol): MediaGenerationAdapter {
  const adapter = ADAPTERS[protocol];
  if (!adapter) {
    throw new MediaProviderError("UNSUPPORTED_MEDIA_PROTOCOL", `协议 ${String(protocol)} 不支持生成调用。`, false, {
      whatHappened: `协议「${String(protocol)}」没有注册对应的真实生成适配器。`,
      whyItMatters: "仅支持 openai-image / gemini-image / comfyui / webhook-async 四种已实装生成协议；author-upload 是作者本地上传资产的来源标记，不能用于发起生成。",
      suggestedAction: "在设置页中选择支持的生成协议类型。",
    });
  }
  return adapter;
}

export function listMediaGenerationAdapters(): readonly MediaGenerationAdapter[] {
  return Object.values(ADAPTERS).filter((adapter): adapter is MediaGenerationAdapter => Boolean(adapter));
}
