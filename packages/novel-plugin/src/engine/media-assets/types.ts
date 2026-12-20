import { z } from "zod";

export const MEDIA_PROVIDER_PROTOCOLS = ["openai-image", "gemini-image", "comfyui", "webhook-async", "author-upload"] as const;
export type MediaProviderProtocol = (typeof MEDIA_PROVIDER_PROTOCOLS)[number];

export const MEDIA_ASSET_KINDS = ["image", "video", "audio", "storyboard-frame"] as const;
export type MediaAssetKind = (typeof MEDIA_ASSET_KINDS)[number];

export const MEDIA_ASSET_STATUSES = ["queued", "running", "ready", "failed", "cancelled"] as const;
export type MediaAssetStatus = (typeof MEDIA_ASSET_STATUSES)[number];

export const MEDIA_ASSET_ID_PATTERN = /^ma_[a-z0-9]+_[a-f0-9]{8}$/u;
export const BOOK_COVER_ID_PATTERN = /^cv_[a-z0-9]+_[a-f0-9]{8}$/u;

export const ALLOWED_COVER_UPLOAD_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type AllowedCoverUploadMimeType = (typeof ALLOWED_COVER_UPLOAD_MIME_TYPES)[number];

export const MAX_COVER_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_COVER_THUMBNAIL_BYTES = 180 * 1024;
export const MAX_COVER_THUMBNAIL_WIDTH = 320;
export const MAX_COVER_THUMBNAIL_HEIGHT = 480;
export const MAX_COVER_HISTORY_ITEMS = 20;

export const MediaAssetEntityRefSchema = z.object({
  scope: z.enum(["workflow-step", "world-map-layer", "character", "location", "scene", "chapter", "free"]),
  entityId: z.string().trim().min(1).max(160),
  subId: z.string().trim().min(1).max(160).optional(),
}).strict();

export type MediaAssetEntityRef = z.infer<typeof MediaAssetEntityRefSchema>;

export const MediaAssetErrorInfoSchema = z.object({
  code: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(1_000),
  retryable: z.boolean(),
  explanation: z.object({
    whatHappened: z.string().trim().min(1).max(600),
    whyItMatters: z.string().trim().min(1).max(600),
    suggestedAction: z.string().trim().min(1).max(600),
  }).strict(),
}).strict();

export type MediaAssetErrorInfo = z.infer<typeof MediaAssetErrorInfoSchema>;

export const MediaAssetRecordSchema = z.object({
  assetId: z.string().regex(MEDIA_ASSET_ID_PATTERN, "assetId 必须是系统生成的安全标识"),
  bookId: z.string().trim().min(1).max(200),
  kind: z.enum(MEDIA_ASSET_KINDS),
  title: z.string().trim().min(1).max(240),
  status: z.enum(MEDIA_ASSET_STATUSES),
  revision: z.number().int().min(1).default(1),
  prompt: z.string().max(12_000),
  distilledPrompt: z.string().max(12_000).optional(),
  negativePrompt: z.string().max(4_000).optional(),
  style: z.string().trim().max(400).optional(),
  providerId: z.string().trim().min(1).max(120),
  protocol: z.enum(MEDIA_PROVIDER_PROTOCOLS),
  model: z.string().trim().max(200).default(""),
  fingerprint: z.string().trim().min(8).max(128),
  boundEntityRef: MediaAssetEntityRefSchema.optional(),
  fileName: z.string().trim().regex(/^[a-zA-Z0-9._-]{4,120}$/u).optional(),
  mimeType: z.string().trim().max(120).optional(),
  byteSize: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSec: z.number().nonnegative().optional(),
  jobId: z.string().trim().max(120).optional(),
  previousAssetId: z.string().regex(MEDIA_ASSET_ID_PATTERN).optional(),
  error: MediaAssetErrorInfoSchema.optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
}).strict();

export type MediaAssetRecord = z.infer<typeof MediaAssetRecordSchema>;

export const MediaAssetsIndexSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(0).default(0),
  assets: z.array(MediaAssetRecordSchema).max(5_000).default([]),
}).strict();

export type MediaAssetsIndex = z.infer<typeof MediaAssetsIndexSchema>;

export interface ToolSafeMediaAssetReceipt {
  readonly assetId: string;
  readonly kind: MediaAssetKind;
  readonly status: MediaAssetStatus;
  readonly revision: number;
  readonly title: string;
  readonly url?: string;
  readonly mimeType?: string;
  readonly byteSize?: number;
  readonly width?: number;
  readonly height?: number;
  readonly durationSec?: number;
  readonly providerId: string;
  readonly protocol: MediaProviderProtocol;
  readonly model: string;
  readonly jobId?: string;
  readonly boundEntityRef?: MediaAssetEntityRef;
  readonly error?: MediaAssetErrorInfo;
}

export const BookCoverCropSchema = z.object({
  x: z.number().finite().min(0).max(100_000),
  y: z.number().finite().min(0).max(100_000),
  width: z.number().finite().gt(0).max(100_000),
  height: z.number().finite().gt(0).max(100_000),
}).strict();

export type BookCoverCrop = z.infer<typeof BookCoverCropSchema>;

export const BookCoverSchema = z.object({
  id: z.string().regex(BOOK_COVER_ID_PATTERN, "封面版本 id 必须是系统生成的安全标识"),
  assetId: z.string().regex(MEDIA_ASSET_ID_PATTERN, "assetId 必须是系统生成的安全标识"),
  thumbnail: z.string().min(1),
  showText: z.boolean(),
  author: z.string().max(200),
  crop: BookCoverCropSchema,
}).strict();

export type BookCover = z.infer<typeof BookCoverSchema>;
export type Cover = BookCover;

export const BookCoverStoreDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.number().int().nonnegative(),
  current: BookCoverSchema.nullable(),
  history: z.array(BookCoverSchema).max(MAX_COVER_HISTORY_ITEMS).default([]),
}).strict();

export type BookCoverStoreDocument = z.infer<typeof BookCoverStoreDocumentSchema>;

export const PutBookCoverInputSchema = z.object({
  assetId: z.string().trim().regex(MEDIA_ASSET_ID_PATTERN, "assetId 必须是系统生成的安全标识"),
  thumbnail: z.string(),
  showText: z.boolean(),
  author: z.string().trim().max(200),
  crop: BookCoverCropSchema,
  expectedId: z.string().trim().min(1).max(120).nullable(),
}).strict();

export type PutBookCoverInput = z.infer<typeof PutBookCoverInputSchema>;

export interface BookCoverProgressSummary {
  readonly wordCount: number;
  readonly volume?: string;
}
