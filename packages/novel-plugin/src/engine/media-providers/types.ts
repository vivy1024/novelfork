import { z } from "zod";
import type { MediaProviderProtocol } from "../media-assets/types.js";

export const MEDIA_CAPABILITIES = [
  "text-to-image",
  "image-to-image",
  "image-to-video",
  "text-to-video",
] as const;
export type MediaCapability = (typeof MEDIA_CAPABILITIES)[number];

export interface PublicMediaProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly protocol: MediaProviderProtocol;
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly capabilities: readonly MediaCapability[];
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string;
  readonly defaultSize?: string;
  readonly defaultQuality?: string;
  readonly apiStyle?: "generateContent" | "imagen";
  readonly comfyWorkflowTemplate?: string;
  readonly webhookPollUrlTemplate?: string;
  readonly webhookCancelUrlTemplate?: string;
  readonly hasWebhookSecret?: boolean;
}

export interface DecryptedMediaProviderConfig extends Omit<PublicMediaProviderConfig, "hasApiKey" | "apiKeyMasked" | "hasWebhookSecret"> {
  readonly apiKey: string;
  readonly webhookSecret?: string;
}

export const MediaProviderPatchSchema = z.object({
  id: z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/u, "Provider ID 仅允许字母、数字、下划线与连字符"),
  name: z.string().trim().min(1).max(120),
  protocol: z.enum(["openai-image", "gemini-image", "comfyui", "webhook-async"]),
  enabled: z.boolean().default(true),
  baseUrl: z.string().trim().min(1).max(500),
  model: z.string().trim().max(200).default(""),
  capabilities: z.array(z.enum(MEDIA_CAPABILITIES)).min(1).max(4),
  /** 留空或以 ******** 开头表示保留原密钥；显式传 "" 可清除（仅无需密钥的本地服务如 ComfyUI）。 */
  apiKey: z.string().max(1_000).optional(),
  defaultSize: z.string().trim().max(40).optional(),
  defaultQuality: z.string().trim().max(40).optional(),
  apiStyle: z.enum(["generateContent", "imagen"]).optional(),
  comfyWorkflowTemplate: z.string().max(200_000).optional(),
  webhookPollUrlTemplate: z.string().trim().max(500).optional(),
  webhookCancelUrlTemplate: z.string().trim().max(500).optional(),
  webhookSecret: z.string().max(1_000).optional(),
}).strict();

export type MediaProviderPatch = z.infer<typeof MediaProviderPatchSchema>;

export interface MediaSubmitRequest {
  readonly jobId: string;
  readonly capability: MediaCapability;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly size?: string;
  readonly aspectRatio?: string;
  readonly quality?: string;
  readonly seed?: number;
  readonly referenceImageBytes?: Uint8Array;
  readonly referenceImageMime?: string;
  readonly extraParams?: Readonly<Record<string, unknown>>;
}

export type MediaSubmitReceipt =
  | {
      readonly mode: "sync";
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly revisedPrompt?: string;
      readonly meta?: Record<string, unknown>;
    }
  | {
      readonly mode: "async";
      readonly externalJobId: string;
      readonly pollAfterMs?: number;
      readonly meta?: Record<string, unknown>;
    };

export type MediaPollResult =
  | {
      readonly state: "pending" | "running";
      readonly progressPct?: number;
      readonly stage?: string;
      readonly pollAfterMs?: number;
    }
  | {
      readonly state: "succeeded";
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly meta?: Record<string, unknown>;
    }
  | {
      readonly state: "failed";
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface MediaProbeResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly latencyMs: number;
}

export interface MediaGenerationAdapter {
  readonly protocol: MediaProviderProtocol;
  readonly capabilities: readonly MediaCapability[];
  probe(config: DecryptedMediaProviderConfig, signal: AbortSignal): Promise<MediaProbeResult>;
  submit(config: DecryptedMediaProviderConfig, req: MediaSubmitRequest, signal: AbortSignal): Promise<MediaSubmitReceipt>;
  poll?(config: DecryptedMediaProviderConfig, externalJobId: string, signal: AbortSignal): Promise<MediaPollResult>;
  cancel?(config: DecryptedMediaProviderConfig, externalJobId: string, signal: AbortSignal): Promise<void>;
}

export class MediaProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly explanation: { readonly whatHappened: string; readonly whyItMatters: string; readonly suggestedAction: string };

  constructor(
    code: string,
    message: string,
    retryable: boolean,
    explanation: { readonly whatHappened: string; readonly whyItMatters: string; readonly suggestedAction: string },
  ) {
    super(message);
    this.name = "MediaProviderError";
    this.code = code;
    this.retryable = retryable;
    this.explanation = explanation;
  }
}
