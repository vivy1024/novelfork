import {
  createRuntimeAdminRequest,
  encodePathSegment,
  jsonRequest,
  type RuntimeAdminClientOptions,
} from "./client";

export type MediaProviderProtocol = "openai-image" | "gemini-image" | "comfyui" | "webhook-async";
export type MediaCapability = "text-to-image" | "image-to-image" | "image-to-video" | "text-to-video";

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

export interface MediaProviderPatch {
  readonly id: string;
  readonly name: string;
  readonly protocol: MediaProviderProtocol;
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly model: string;
  readonly capabilities: readonly MediaCapability[];
  readonly apiKey?: string;
  readonly defaultSize?: string;
  readonly defaultQuality?: string;
  readonly apiStyle?: "generateContent" | "imagen";
  readonly comfyWorkflowTemplate?: string;
  readonly webhookPollUrlTemplate?: string;
  readonly webhookCancelUrlTemplate?: string;
  readonly webhookSecret?: string;
}

export interface MediaProbeResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly latencyMs: number;
}

export function createMediaProvidersClient(options: RuntimeAdminClientOptions = {}) {
  const request = createRuntimeAdminRequest(options);
  return {
    list: () => request<{ readonly providers: readonly PublicMediaProviderConfig[] }>("/api/media-providers"),
    save: (patch: MediaProviderPatch) =>
      request<{
        readonly provider: PublicMediaProviderConfig;
        readonly providers: readonly PublicMediaProviderConfig[];
      }>("/api/media-providers", jsonRequest("PUT", patch)),
    remove: (providerId: string) =>
      request<{
        readonly ok: boolean;
        readonly providers: readonly PublicMediaProviderConfig[];
      }>(`/api/media-providers/${encodePathSegment(providerId)}`, { method: "DELETE" }),
    test: (providerId: string) =>
      request<MediaProbeResult>(
        `/api/media-providers/${encodePathSegment(providerId)}/test`,
        jsonRequest("POST", {}),
      ),
    getBookAsset: (bookId: string, assetId: string) =>
      request<{ readonly receipt?: unknown; readonly job?: { readonly progressPct?: number; readonly stageLabel?: string } }>(
        `/api/books/${encodePathSegment(bookId)}/media-assets/${encodePathSegment(assetId)}`,
      ),
    retryBookAsset: (bookId: string, assetId: string) =>
      request<{ readonly receipt?: unknown }>(
        `/api/books/${encodePathSegment(bookId)}/media-assets/${encodePathSegment(assetId)}/retry`,
        jsonRequest("POST", {}),
      ),
  } as const;
}

export type MediaProvidersClient = ReturnType<typeof createMediaProvidersClient>;
