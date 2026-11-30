import type { MediaProviderProtocol } from "../media-assets/types.js";
import { comfyuiAdapter } from "./comfyui-adapter.js";
import { geminiImageAdapter } from "./gemini-image-adapter.js";
import { openaiImageAdapter } from "./openai-image-adapter.js";
import { MediaProviderError, type MediaGenerationAdapter } from "./types.js";
import { webhookAsyncAdapter } from "./webhook-async-adapter.js";

const ADAPTERS: Readonly<Record<MediaProviderProtocol, MediaGenerationAdapter>> = {
  "openai-image": openaiImageAdapter,
  "gemini-image": geminiImageAdapter,
  comfyui: comfyuiAdapter,
  "webhook-async": webhookAsyncAdapter,
};

export function getMediaGenerationAdapter(protocol: MediaProviderProtocol): MediaGenerationAdapter {
  const adapter = ADAPTERS[protocol];
  if (!adapter) {
    throw new MediaProviderError("UNSUPPORTED_MEDIA_PROTOCOL", `不支持的媒体协议：${String(protocol)}`, false, {
      whatHappened: `协议「${String(protocol)}」没有注册对应的真实适配器。`,
      whyItMatters: "仅支持 openai-image / gemini-image / comfyui / webhook-async 四种已实装协议。",
      suggestedAction: "在设置页中选择支持的协议类型。",
    });
  }
  return adapter;
}

export function listMediaGenerationAdapters(): readonly MediaGenerationAdapter[] {
  return Object.values(ADAPTERS);
}
