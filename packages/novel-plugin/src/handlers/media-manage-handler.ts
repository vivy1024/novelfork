import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { z, ZodError } from "zod";

import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import {
  computeMediaFingerprint,
  generateMediaAssetId,
  getMediaAssetRecord,
  listMediaAssets,
  MEDIA_ASSET_ID_PATTERN,
  MEDIA_ASSET_KINDS,
  MediaAssetEntityRefSchema,
  toToolSafeAssetReceipt,
  upsertMediaAssetRecord,
  type MediaAssetKind,
  type MediaAssetRecord,
  type ToolSafeMediaAssetReceipt,
} from "../engine/media-assets/index.js";
import { MediaJobManager } from "../engine/media-jobs/index.js";
import {
  listPublicMediaProviders,
  MEDIA_CAPABILITIES,
  type MediaProvidersStore,
} from "../engine/media-providers/index.js";
import { consumeCartographyPlanToken } from "./world-map-write-handler.js";

const BASE64_OR_DATA_URI_PATTERN = /(data:[a-z]+\/[a-z0-9.+-]+;base64,|[A-Za-z0-9+/]{512,}={0,2})/u;

function containsForbiddenBase64(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return value.length >= 256 && BASE64_OR_DATA_URI_PATTERN.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsForbiddenBase64(item, depth + 1));
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) => containsForbiddenBase64(v, depth + 1));
  }
  return false;
}

const MediaGenerateInputSchema = z.object({
  action: z.literal("generate"),
  kind: z.enum(MEDIA_ASSET_KINDS).default("image"),
  capability: z.enum(MEDIA_CAPABILITIES).default("text-to-image"),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(8_000),
  negativePrompt: z.string().trim().max(3_000).optional(),
  style: z.string().trim().max(400).optional(),
  providerId: z.string().trim().max(120).optional(),
  size: z.string().trim().max(40).optional(),
  aspectRatio: z.string().trim().max(24).optional(),
  quality: z.string().trim().max(40).optional(),
  seed: z.number().int().min(0).max(2_147_483_647).optional(),
  referenceAssetId: z.string().trim().regex(MEDIA_ASSET_ID_PATTERN).optional(),
  boundEntityRef: MediaAssetEntityRefSchema.optional(),
  planToken: z.string().trim().max(120).optional(),
  waitForCompletion: z.boolean().default(true),
}).strict();

const MediaBindEntityInputSchema = z.object({
  action: z.literal("bind_entity"),
  assetId: z.string().trim().regex(MEDIA_ASSET_ID_PATTERN),
  boundEntityRef: MediaAssetEntityRefSchema,
}).strict();

export interface MediaManageDeps {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly storage: StorageDatabase;
  readonly providersStore?: MediaProvidersStore;
  readonly jobManager?: MediaJobManager;
  /** 单轮会话标识（用于单轮指纹防重：同参幂等返回，异参拒收二次计费）。 */
  readonly turnKey?: string;
}

export type MediaManageResult =
  | {
      readonly ok: true;
      readonly renderer: "media.asset";
      readonly summary: string;
      readonly data: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly renderer: "media.asset";
      readonly error: string;
      readonly summary: string;
      readonly data?: Record<string, unknown>;
    };

interface TurnGenerationRecord {
  readonly fingerprint: string;
  readonly assetId: string;
  readonly jobId: string;
  readonly recordedAt: number;
}

const TURN_DEDUP_TTL_MS = 10 * 60 * 1000;
const turnDedupMap = new Map<string, TurnGenerationRecord>();

function pruneTurnDedup(now = Date.now()): void {
  for (const [key, rec] of turnDedupMap.entries()) {
    if (now - rec.recordedAt > TURN_DEDUP_TTL_MS) turnDedupMap.delete(key);
  }
}

export function clearMediaManageTurnDedupForTest(): void {
  turnDedupMap.clear();
}

export async function handleMediaManage(
  rawInput: Readonly<Record<string, unknown>>,
  deps: MediaManageDeps,
): Promise<MediaManageResult> {
  if (containsForbiddenBase64(rawInput)) {
    return {
      ok: false,
      renderer: "media.asset",
      error: "base64-payload-rejected",
      summary: "参数白名单拒绝携带 base64/data URI 载荷，请使用已登记的 referenceAssetId 引用已有图片。",
    };
  }

  const action = typeof rawInput.action === "string" ? rawInput.action.trim().toLowerCase() : "";

  if (action === "list_providers") {
    const providers = await listPublicMediaProviders({
      storage: deps.storage,
      ...(deps.providersStore ? { store: deps.providersStore } : {}),
    });
    const enabled = providers.filter((p) => p.enabled);
    return {
      ok: true,
      renderer: "media.asset",
      summary: enabled.length > 0
        ? `已配置 ${enabled.length} 个可用多模态媒体 Provider：${enabled.map((p) => `${p.name}(${p.protocol}: ${p.capabilities.join("/")})`).join("、")}。`
        : "当前尚未配置可用的多模态媒体 Provider，请作者在「设置 → 小说 → 多模态生图/视频」中配置并测试连接。",
      data: { action, providers },
    };
  }

  if (action === "list_assets") {
    const kind = typeof rawInput.kind === "string" ? (rawInput.kind.trim() as MediaAssetKind) : undefined;
    const scope = typeof rawInput.scope === "string"
      ? (rawInput.scope.trim() as "workflow-step" | "world-map-layer" | "character" | "location" | "scene" | "chapter" | "free")
      : undefined;
    const entityId = typeof rawInput.entityId === "string" && rawInput.entityId.trim() ? rawInput.entityId.trim() : undefined;
    const assets = await listMediaAssets(deps.bookRoot, {
      ...(kind ? { kind } : {}),
      ...(scope ? { scope } : {}),
      ...(entityId ? { entityId } : {}),
    });
    const receipts: ToolSafeMediaAssetReceipt[] = assets.map((a) => toToolSafeAssetReceipt(a, deps.bookId));
    return {
      ok: true,
      renderer: "media.asset",
      summary: `本书媒体资产库共匹配 ${receipts.length} 项资产。`,
      data: { action, assets: receipts },
    };
  }

  if (action === "bind_entity") {
    let parsed: z.infer<typeof MediaBindEntityInputSchema>;
    try {
      parsed = MediaBindEntityInputSchema.parse({
        action: "bind_entity",
        assetId: rawInput.assetId,
        boundEntityRef: rawInput.boundEntityRef,
      });
    } catch (error) {
      const msg = error instanceof ZodError ? error.issues[0]?.message ?? "参数不合法" : String(error);
      return { ok: false, renderer: "media.asset", error: "invalid-bind-input", summary: `绑定媒体资产参数无效：${msg}` };
    }
    const existing = await getMediaAssetRecord(deps.bookRoot, parsed.assetId).catch(() => null);
    if (!existing || existing.bookId !== deps.bookId) {
      return {
        ok: false,
        renderer: "media.asset",
        error: "asset-not-found",
        summary: `找不到本书的媒体资产「${parsed.assetId}」。`,
      };
    }
    const updated: MediaAssetRecord = await upsertMediaAssetRecord(deps.bookRoot, {
      ...existing,
      boundEntityRef: parsed.boundEntityRef,
      updatedAt: Date.now(),
    });
    // 若绑定到角色经纬条目，顺带将安全 assetId 写入经纬 fields.portraitAssetId（不存 base64）
    if (parsed.boundEntityRef.scope === "character") {
      try {
        const repo = createStoryJingweiEntryRepository(deps.storage);
        const entry = await repo.getById(deps.bookId, parsed.boundEntityRef.entityId);
        if (entry) {
          const nextFields = { ...(entry.fields ?? {}), portraitAssetId: updated.assetId };
          await repo.update(deps.bookId, entry.id, { fields: nextFields });
        }
      } catch {
        // 经纬同步失败不回滚资产绑定
      }
    }
    const receipt = toToolSafeAssetReceipt(updated, deps.bookId);
    return {
      ok: true,
      renderer: "media.asset",
      summary: `已将媒体资产「${updated.title}」（${updated.assetId}）绑定到 ${parsed.boundEntityRef.scope}:${parsed.boundEntityRef.entityId}。`,
      data: { action, asset: receipt },
    };
  }

  if (action === "generate") {
    let parsed: z.infer<typeof MediaGenerateInputSchema>;
    try {
      parsed = MediaGenerateInputSchema.parse({
        action: "generate",
        ...(rawInput.kind !== undefined ? { kind: rawInput.kind } : {}),
        ...(rawInput.capability !== undefined ? { capability: rawInput.capability } : {}),
        title: rawInput.title,
        prompt: rawInput.prompt,
        ...(rawInput.negativePrompt !== undefined ? { negativePrompt: rawInput.negativePrompt } : {}),
        ...(rawInput.style !== undefined ? { style: rawInput.style } : {}),
        ...(rawInput.providerId !== undefined ? { providerId: rawInput.providerId } : {}),
        ...(rawInput.size !== undefined ? { size: rawInput.size } : {}),
        ...(rawInput.aspectRatio !== undefined ? { aspectRatio: rawInput.aspectRatio } : {}),
        ...(rawInput.quality !== undefined ? { quality: rawInput.quality } : {}),
        ...(rawInput.seed !== undefined ? { seed: rawInput.seed } : {}),
        ...(rawInput.referenceAssetId !== undefined ? { referenceAssetId: rawInput.referenceAssetId } : {}),
        ...(rawInput.boundEntityRef !== undefined ? { boundEntityRef: rawInput.boundEntityRef } : {}),
        ...(rawInput.planToken !== undefined ? { planToken: rawInput.planToken } : {}),
        ...(rawInput.waitForCompletion !== undefined ? { waitForCompletion: rawInput.waitForCompletion } : {}),
      });
    } catch (error) {
      const msg = error instanceof ZodError ? error.issues[0]?.message ?? "参数校验失败" : String(error);
      return { ok: false, renderer: "media.asset", error: "invalid-generate-input", summary: `生成媒体参数不合法：${msg}` };
    }

    // 若携带 planToken（对话制图）或绑定 world-map-layer，必须通过服务端一次性 planToken 校验
    let effectivePrompt = parsed.prompt;
    let effectiveStyle = parsed.style;
    let effectiveBoundRef = parsed.boundEntityRef;
    let cartographyMeta: Record<string, unknown> | undefined;

    if (parsed.planToken || parsed.boundEntityRef?.scope === "world-map-layer") {
      if (!parsed.planToken) {
        return {
          ok: false,
          renderer: "media.asset",
          error: "plan-token-required",
          summary: "生成世界地图底图必须先调用 jingwei.write(action=\"map\", mapAction=\"propose_cartography_plan\") 签发 15 分钟一次性 planToken，再携带该令牌调用 media.manage(action=\"generate\")。",
        };
      }
      const consumed = consumeCartographyPlanToken(parsed.planToken, deps.bookId);
      if (!consumed.ok) {
        return {
          ok: false,
          renderer: "media.asset",
          error: consumed.code,
          summary: consumed.reason,
        };
      }
      effectivePrompt = consumed.plan.prompt;
      effectiveStyle = consumed.plan.style;
      effectiveBoundRef = { scope: "world-map-layer", entityId: consumed.plan.scopeLocationId };
      cartographyMeta = {
        scopeLocationId: consumed.plan.scopeLocationId,
        includeLocationIds: consumed.plan.includeLocationIds,
        expectedNames: consumed.plan.expectedNames,
      };
    }

    // 单轮指纹防重（同参幂等返回，异参拒收防重复计费）
    const fingerprint = computeMediaFingerprint({
      bookId: deps.bookId,
      kind: parsed.kind,
      providerId: parsed.providerId ?? "auto",
      model: "",
      prompt: effectivePrompt,
      extra: {
        capability: parsed.capability,
        size: parsed.size,
        aspectRatio: parsed.aspectRatio,
        referenceAssetId: parsed.referenceAssetId,
        boundEntityRef: effectiveBoundRef,
      },
    });
    if (deps.turnKey) {
      pruneTurnDedup();
      const prev = turnDedupMap.get(deps.turnKey);
      if (prev) {
        if (prev.fingerprint === fingerprint) {
          const existing = await getMediaAssetRecord(deps.bookRoot, prev.assetId).catch(() => null);
          if (existing) {
            return {
              ok: true,
              renderer: "media.asset",
              summary: `本轮已生成同参媒体资产「${existing.title}」（幂等复用，未重复计费）。`,
              data: {
                action,
                dedupReused: true,
                asset: toToolSafeAssetReceipt(existing, deps.bookId),
                ...(cartographyMeta ? { cartography: cartographyMeta } : {}),
              },
            };
          }
        } else {
          return {
            ok: false,
            renderer: "media.asset",
            error: "turn-duplicate-generation-blocked",
            summary: "单轮对话内仅允许发起一次媒体生成调用，避免未经作者审阅就连续重复计费；请向作者展示已生成的资产后再决定是否重绘。",
            data: { existingAssetId: prev.assetId },
          };
        }
      }
    }

    const ownsManager = !deps.jobManager;
    const manager = deps.jobManager ?? new MediaJobManager({
      storage: deps.storage,
      resolveBookRoot: () => deps.bookRoot,
      ...(deps.providersStore ? { providersStore: deps.providersStore } : {}),
    });

    try {
      const { job, asset } = await manager.submitJob({
        bookId: deps.bookId,
        kind: parsed.kind,
        capability: parsed.capability,
        title: parsed.title,
        prompt: effectivePrompt,
        ...(parsed.negativePrompt ? { negativePrompt: parsed.negativePrompt } : {}),
        ...(effectiveStyle ? { style: effectiveStyle } : {}),
        ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
        ...(parsed.size ? { size: parsed.size } : {}),
        ...(parsed.aspectRatio ? { aspectRatio: parsed.aspectRatio } : {}),
        ...(parsed.quality ? { quality: parsed.quality } : {}),
        ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
        ...(parsed.referenceAssetId ? { referenceAssetId: parsed.referenceAssetId } : {}),
        ...(effectiveBoundRef ? { boundEntityRef: effectiveBoundRef } : {}),
        sourceKind: "ai-tool",
      });

      if (deps.turnKey) {
        turnDedupMap.set(deps.turnKey, {
          fingerprint,
          assetId: asset.assetId,
          jobId: job.id,
          recordedAt: Date.now(),
        });
      }

      const finalJob = parsed.waitForCompletion ? await manager.waitForJob(job.id, 30_000) : job;
      const latestAsset = (await getMediaAssetRecord(deps.bookRoot, asset.assetId).catch(() => null)) ?? asset;
      const receipt = toToolSafeAssetReceipt(latestAsset, deps.bookId);

      if (finalJob?.status === "failed" || latestAsset.status === "failed") {
        return {
          ok: false,
          renderer: "media.asset",
          error: latestAsset.error?.code ?? "MEDIA_GENERATION_FAILED",
          summary: `媒体生成失败：${latestAsset.error?.message ?? "未知错误"}。已落盘失败记录卡片供作者点击重试。`,
          data: {
            action,
            asset: receipt,
            job: finalJob,
            ...(cartographyMeta ? { cartography: cartographyMeta } : {}),
          },
        };
      }

      const honestyNote = cartographyMeta
        ? "注意：模型无法直接看见图像像素，严禁声称「已视觉核验地名准确」，请提醒作者查看预览并决定是否调用 save_map_version 保存。"
        : "注意：模型无法直接查看生成图像像素，请请作者在卡片中预览确认。";
      return {
        ok: true,
        renderer: "media.asset",
        summary: latestAsset.status === "ready"
          ? `已生成媒体资产「${latestAsset.title}」（${latestAsset.assetId}）。${honestyNote}`
          : `已提交媒体生成任务 ${job.id}（状态：${latestAsset.status}），前端卡片将自动刷新进度。`,
        data: {
          action,
          asset: receipt,
          job: finalJob ?? job,
          visualVerificationPerformed: false,
          ...(cartographyMeta ? { cartography: cartographyMeta } : {}),
        },
      };
    } catch (error) {
      // 即使 Provider 未配置/前置校验失败，也落盘失败资产卡供前端展示与一键重试
      const now = Date.now();
      const failedAssetId = generateMediaAssetId(now);
      const errObj = error as {
        code?: string;
        message?: string;
        retryable?: boolean;
        explanation?: { whatHappened?: string; whyItMatters?: string; suggestedAction?: string };
      };
      const errorInfo = {
        code: typeof errObj.code === "string" ? errObj.code : "MEDIA_GENERATION_FAILED",
        message: typeof errObj.message === "string" ? errObj.message : String(error),
        retryable: Boolean(errObj.retryable ?? true),
        explanation: {
          whatHappened: errObj.explanation?.whatHappened ?? (typeof errObj.message === "string" ? errObj.message : "媒体生成失败"),
          whyItMatters: errObj.explanation?.whyItMatters ?? "未能产出真实媒体文件，已保留失败记录供重试。",
          suggestedAction: errObj.explanation?.suggestedAction ?? "前往「设置 → 小说 → 多模态生图/视频」核对配置后重试。",
        },
      };
      const failedRecord = await upsertMediaAssetRecord(deps.bookRoot, {
        assetId: failedAssetId,
        bookId: deps.bookId,
        kind: parsed.kind,
        title: parsed.title,
        status: "failed",
        revision: 1,
        prompt: effectivePrompt,
        ...(effectiveStyle ? { style: effectiveStyle } : {}),
        providerId: parsed.providerId ?? "unconfigured",
        protocol: "openai-image",
        model: "",
        fingerprint,
        ...(effectiveBoundRef ? { boundEntityRef: effectiveBoundRef } : {}),
        error: errorInfo,
        createdAt: now,
        updatedAt: now,
      });
      return {
        ok: false,
        renderer: "media.asset",
        error: errorInfo.code,
        summary: `媒体生成未成功（${errorInfo.code}）：${errorInfo.message}`,
        data: {
          action,
          asset: toToolSafeAssetReceipt(failedRecord, deps.bookId),
          ...(cartographyMeta ? { cartography: cartographyMeta } : {}),
        },
      };
    } finally {
      if (ownsManager) manager.dispose();
    }
  }

  return {
    ok: false,
    renderer: "media.asset",
    error: "invalid-action",
    summary: `未知的 media.manage action：${String(rawInput.action ?? "")}。支持 list_providers | list_assets | generate | bind_entity。`,
  };
}
