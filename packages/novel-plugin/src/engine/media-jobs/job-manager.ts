import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  computeMediaFingerprint,
  generateMediaAssetId,
  getMediaAssetRecord,
  loadMediaAssetsIndex,
  MEDIA_ASSETS_BLOBS_REL,
  MediaAssetError as AssetStoreError,
  readMediaAssetContent,
  removeMediaAssetBlob,
  updateMediaAssetRecordIf,
  upsertMediaAssetRecord,
  writeMediaAssetBinary,
  type MediaAssetEntityRef,
  type MediaAssetErrorInfo,
  type MediaAssetKind,
  type MediaAssetRecord,
  type MediaProviderProtocol,
} from "../media-assets/index.js";
import {
  getDecryptedMediaProviderById,
  getMediaGenerationAdapter,
  MediaProviderError,
  resolveMediaProviderForCapability,
  type DecryptedMediaProviderConfig,
  type MediaCapability,
  type MediaProvidersStore,
} from "../media-providers/index.js";

export type MediaJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type MediaJobSourceKind = "ui-action" | "ai-tool" | "workflow-runner";

export interface MediaJobRecord {
  readonly id: string;
  readonly bookId: string;
  readonly assetId: string;
  readonly providerId: string;
  readonly protocol: MediaProviderProtocol;
  readonly capability: MediaCapability;
  readonly status: MediaJobStatus;
  readonly progressPct: number;
  readonly stageLabel?: string;
  readonly externalJobId?: string;
  readonly fingerprint: string;
  readonly request: StoredMediaJobRequest;
  readonly error?: MediaAssetErrorInfo;
  readonly sourceKind: MediaJobSourceKind;
  readonly sourceRunId?: string;
  readonly sourceStepId?: string;
  readonly actorUserId?: string;
  readonly attempt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt?: number;
}

export interface StoredMediaJobRequest {
  readonly kind: MediaAssetKind;
  readonly title: string;
  readonly prompt: string;
  readonly distilledPrompt?: string;
  readonly negativePrompt?: string;
  readonly style?: string;
  readonly size?: string;
  readonly aspectRatio?: string;
  readonly quality?: string;
  readonly seed?: number;
  readonly referenceAssetId?: string;
  readonly boundEntityRef?: MediaAssetEntityRef;
  readonly extraParams?: Readonly<Record<string, unknown>>;
}

export interface SubmitMediaJobInput {
  readonly bookId: string;
  readonly kind: MediaAssetKind;
  readonly capability: MediaCapability;
  readonly title: string;
  readonly prompt: string;
  readonly distilledPrompt?: string;
  readonly negativePrompt?: string;
  readonly style?: string;
  readonly providerId?: string;
  readonly size?: string;
  readonly aspectRatio?: string;
  readonly quality?: string;
  readonly seed?: number;
  readonly referenceAssetId?: string;
  readonly boundEntityRef?: MediaAssetEntityRef;
  readonly extraParams?: Readonly<Record<string, unknown>>;
  readonly sourceKind?: MediaJobSourceKind;
  readonly sourceRunId?: string;
  readonly sourceStepId?: string;
  readonly actorUserId?: string;
  /** 可选：显式指定复用的 assetId 与 revision（重试场景）。 */
  readonly existingAssetId?: string;
  readonly revision?: number;
  readonly attempt?: number;
}

export interface MediaJobSettledEvent {
  readonly job: MediaJobRecord;
  readonly asset: MediaAssetRecord | null;
}

export type MediaJobSettledListener = (event: MediaJobSettledEvent) => void | Promise<void>;

export interface MediaJobManagerOptions {
  readonly storage?: StorageDatabase;
  readonly resolveBookRoot: (bookId: string) => string;
  readonly providersStore?: MediaProvidersStore;
  readonly minPollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  /** 单次提交（含同步 Provider 出图）的超时，默认 180 秒。超时记为可重试失败。 */
  readonly submitTimeoutMs?: number;
  /** 单次轮询请求的超时，默认 60 秒。 */
  readonly pollRequestTimeoutMs?: number;
  /** 异步任务整体轮询时长上限，默认 30 分钟。超时记为可重试失败。 */
  readonly maxPollDurationMs?: number;
  /** 上游建议的轮询间隔（pollAfterMs）上限，默认 60 秒，防止上游给出离谱的等待时间。 */
  readonly maxPollIntervalMs?: number;
  readonly onJobSettled?: MediaJobSettledListener;
}

export const DEFAULT_MEDIA_SUBMIT_TIMEOUT_MS = 180_000;
export const DEFAULT_MEDIA_POLL_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_MEDIA_MAX_POLL_DURATION_MS = 30 * 60_000;
export const DEFAULT_MEDIA_MAX_POLL_INTERVAL_MS = 60_000;

/** 中断原因：只有作者取消是「静默结束」，其余中断都必须落一个可重试失败状态。 */
type MediaJobAbortReason = "cancel" | "dispose";

interface MediaJobDbRow {
  id: string;
  book_id: string;
  asset_id: string;
  provider_id: string;
  protocol: string;
  capability: string;
  status: string;
  progress_pct: number;
  stage_label: string | null;
  external_job_id: string | null;
  fingerprint: string;
  request_json: string;
  error_json: string | null;
  source_kind: string;
  source_run_id: string | null;
  source_step_id: string | null;
  actor_user_id: string | null;
  attempt: number;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export function ensureMediaJobsSchema(storage: StorageDatabase): void {
  storage.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS "media_jobs" (
      "id"              TEXT PRIMARY KEY NOT NULL,
      "book_id"         TEXT NOT NULL,
      "asset_id"        TEXT NOT NULL,
      "provider_id"     TEXT NOT NULL,
      "protocol"        TEXT NOT NULL,
      "capability"      TEXT NOT NULL,
      "status"          TEXT NOT NULL DEFAULT 'queued',
      "progress_pct"    INTEGER NOT NULL DEFAULT 0,
      "stage_label"     TEXT,
      "external_job_id" TEXT,
      "fingerprint"     TEXT NOT NULL,
      "request_json"    TEXT NOT NULL DEFAULT '{}',
      "error_json"      TEXT,
      "source_kind"     TEXT NOT NULL DEFAULT 'ui-action',
      "source_run_id"   TEXT,
      "source_step_id"  TEXT,
      "actor_user_id"   TEXT,
      "attempt"         INTEGER NOT NULL DEFAULT 1,
      "created_at"      INTEGER NOT NULL,
      "updated_at"      INTEGER NOT NULL,
      "finished_at"     INTEGER
    );
    -- 与迁移 0044 口径一致：不对 book 表建外键（旧书经认领接入时不一定有 book 行；
    -- 删书时 purgeBookScopedStorage 按 book_id 统一清理本表）。
    CREATE INDEX IF NOT EXISTS "idx_media_jobs_book_created"
      ON "media_jobs"("book_id", "created_at" DESC);
    CREATE INDEX IF NOT EXISTS "idx_media_jobs_source_step"
      ON "media_jobs"("source_run_id", "source_step_id");
    CREATE INDEX IF NOT EXISTS "idx_media_jobs_status_updated"
      ON "media_jobs"("status", "updated_at");
  `);
}

function generateMediaJobId(now = Date.now()): string {
  return `mj_${Math.max(1, Math.trunc(now)).toString(36)}_${randomBytes(4).toString("hex")}`;
}

function rowToJob(row: MediaJobDbRow): MediaJobRecord {
  let request: StoredMediaJobRequest = { kind: "image", title: "", prompt: "" };
  try {
    request = JSON.parse(row.request_json) as StoredMediaJobRequest;
  } catch {
    // keep fallback
  }
  let error: MediaAssetErrorInfo | undefined;
  if (row.error_json) {
    try {
      error = JSON.parse(row.error_json) as MediaAssetErrorInfo;
    } catch {
      error = undefined;
    }
  }
  return {
    id: row.id,
    bookId: row.book_id,
    assetId: row.asset_id,
    providerId: row.provider_id,
    protocol: row.protocol as MediaProviderProtocol,
    capability: row.capability as MediaCapability,
    status: row.status as MediaJobStatus,
    progressPct: row.progress_pct,
    ...(row.stage_label ? { stageLabel: row.stage_label } : {}),
    ...(row.external_job_id ? { externalJobId: row.external_job_id } : {}),
    fingerprint: row.fingerprint,
    request,
    ...(error ? { error } : {}),
    sourceKind: row.source_kind as MediaJobSourceKind,
    ...(row.source_run_id ? { sourceRunId: row.source_run_id } : {}),
    ...(row.source_step_id ? { sourceStepId: row.source_step_id } : {}),
    ...(row.actor_user_id ? { actorUserId: row.actor_user_id } : {}),
    attempt: row.attempt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
  };
}

function normalizeJobError(error: unknown): MediaAssetErrorInfo {
  if (error instanceof MediaProviderError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      explanation: error.explanation,
    };
  }
  if (error instanceof AssetStoreError) {
    return {
      code: error.code,
      message: error.message,
      retryable: false,
      explanation: error.explanation,
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  return {
    code: "MEDIA_GENERATION_FAILED",
    message: msg.slice(0, 900) || "媒体生成失败",
    retryable: true,
    explanation: {
      whatHappened: `执行多模态生成任务时出现异常：${msg.slice(0, 300) || "未知错误"}。`,
      whyItMatters: "本次未产出可用成品，已保留失败记录供核查与重试。",
      suggestedAction: "检查网络连接与多模态 Provider 配置后点击重试。",
    },
  };
}

/** 资产当前是否仍归属该任务（重试会把资产的 jobId 换成新任务，旧任务结束时不得再覆盖它）。 */
function assetBelongsToJob(asset: MediaAssetRecord, job: Pick<MediaJobRecord, "id">): boolean {
  return !asset.jobId || asset.jobId === job.id;
}

class MediaJobTimeoutError extends MediaProviderError {}

function submitTimeoutError(timeoutMs: number): MediaJobTimeoutError {
  return new MediaJobTimeoutError("MEDIA_SUBMIT_TIMEOUT", `提交媒体生成请求超过 ${Math.round(timeoutMs / 1000)} 秒仍未返回。`, true, {
    whatHappened: `媒体 Provider 在 ${Math.round(timeoutMs / 1000)} 秒内没有返回结果，本次请求已中止。`,
    whyItMatters: "避免任务卡片无限停在「运行中」。上游可能仍在处理并已计费，请先到 Provider 侧确认。",
    suggestedAction: "确认 Provider 服务状态后点击重试；同步出图较慢时可在设置中调大提交超时。",
  });
}

function pollTimeoutError(maxPollDurationMs: number): MediaAssetErrorInfo {
  return {
    code: "MEDIA_JOB_TIMEOUT",
    message: `等待异步媒体生成超过 ${Math.round(maxPollDurationMs / 60_000)} 分钟仍未完成。`,
    retryable: true,
    explanation: {
      whatHappened: "超过整体等待时长上限后，远端任务仍未返回完成状态。",
      whyItMatters: "避免后台无限轮询占用资源，任务卡片也不会永久停在「运行中」。",
      suggestedAction: "确认远端 ComfyUI / Webhook 服务正常后点击重试。",
    },
  };
}

function interruptedError(): MediaAssetErrorInfo {
  return {
    code: "MEDIA_JOB_INTERRUPTED",
    message: "媒体生成任务在执行中被服务端中断（任务管理器已释放），已标记为可重试失败。",
    retryable: true,
    explanation: {
      whatHappened: "服务端关闭或释放了正在执行该任务的任务管理器，生成请求被中途中止。",
      whyItMatters: "避免任务卡片永久卡在「运行中」；上游可能已计费，请先确认 Provider 侧是否已产出。",
      suggestedAction: "点击资产卡片或工作流节点上的「重试」重新发起生成。",
    },
  };
}

/** 对一次上游调用加超时：超时时中止该调用并抛 MediaJobTimeoutError；外部 signal 中止时照常传递。 */
async function withCallTimeout<T>(
  timeoutMs: number,
  outer: AbortSignal,
  makeError: () => Error,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(outer.reason);
  if (outer.aborted) ctrl.abort(outer.reason);
  else outer.addEventListener("abort", onOuterAbort, { once: true });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort("timeout");
      reject(makeError());
    }, Math.max(10, timeoutMs));
  });
  try {
    return await Promise.race([call(ctrl.signal), timeout]);
  } catch (error) {
    if (timedOut && !outer.aborted) throw makeError();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    outer.removeEventListener("abort", onOuterAbort);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class MediaJobManager {
  private readonly options: MediaJobManagerOptions;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private readonly listeners = new Set<MediaJobSettledListener>();
  private schemaEnsured = false;

  constructor(options: MediaJobManagerOptions) {
    this.options = options;
    if (options.onJobSettled) {
      this.listeners.add(options.onJobSettled);
    }
  }

  private db(): StorageDatabase {
    const storage = this.options.storage ?? getStorageDatabase();
    if (!this.schemaEnsured) {
      ensureMediaJobsSchema(storage);
      this.schemaEnsured = true;
    }
    return storage;
  }

  onSettled(listener: MediaJobSettledListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async emitSettled(job: MediaJobRecord, asset: MediaAssetRecord | null): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener({ job, asset });
      } catch {
        // 监听方自行处理异常，不阻断其他订阅方
      }
    }
  }

  getJob(jobId: string): MediaJobRecord | null {
    const row = this.db().sqlite
      .prepare(`SELECT * FROM "media_jobs" WHERE "id" = ?`)
      .get(jobId) as MediaJobDbRow | undefined;
    return row ? rowToJob(row) : null;
  }

  /**
   * 取已结束任务的结算事件（任务 + 仍归属它的资产），供工作流驱动器在重启 / 暂停恢复后回收成品。
   * 任务未结束或不存在时返回 null；资产已删除或已转交给新任务时 asset 为 null。
   */
  async getSettledEvent(jobId: string): Promise<MediaJobSettledEvent | null> {
    const job = this.getJob(jobId);
    if (!job || job.status === "queued" || job.status === "running") return null;
    const asset = await getMediaAssetRecord(this.options.resolveBookRoot(job.bookId), job.assetId).catch(() => null);
    return { job, asset: asset && assetBelongsToJob(asset, job) ? asset : null };
  }

  listJobs(
    bookId: string,
    filter?: {
      readonly status?: MediaJobStatus;
      readonly sourceRunId?: string;
      readonly sourceStepId?: string;
      readonly limit?: number;
    },
  ): MediaJobRecord[] {
    const clauses: string[] = [`"book_id" = ?`];
    const params: unknown[] = [bookId];
    if (filter?.status) {
      clauses.push(`"status" = ?`);
      params.push(filter.status);
    }
    if (filter?.sourceRunId) {
      clauses.push(`"source_run_id" = ?`);
      params.push(filter.sourceRunId);
    }
    if (filter?.sourceStepId) {
      clauses.push(`"source_step_id" = ?`);
      params.push(filter.sourceStepId);
    }
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    const rows = this.db().sqlite
      .prepare(`SELECT * FROM "media_jobs" WHERE ${clauses.join(" AND ")} ORDER BY "created_at" DESC LIMIT ?`)
      .all(...params, limit) as MediaJobDbRow[];
    return rows.map(rowToJob);
  }

  async submitJob(input: SubmitMediaJobInput): Promise<{ readonly job: MediaJobRecord; readonly asset: MediaAssetRecord }> {
    const provider = await resolveMediaProviderForCapability(input.capability, {
      providerId: input.providerId,
      storage: this.db(),
      store: this.options.providersStore,
    });
    const now = Date.now();
    const assetId = input.existingAssetId ?? generateMediaAssetId(now);
    const jobId = generateMediaJobId(now);
    const revision = Math.max(1, input.revision ?? 1);
    const attempt = Math.max(1, input.attempt ?? 1);
    const fingerprint = computeMediaFingerprint({
      bookId: input.bookId,
      kind: input.kind,
      providerId: provider.id,
      model: provider.model,
      prompt: input.prompt,
      extra: {
        capability: input.capability,
        size: input.size ?? provider.defaultSize,
        aspectRatio: input.aspectRatio,
        seed: input.seed,
        referenceAssetId: input.referenceAssetId,
        ...(input.extraParams ?? {}),
      },
    });
    const storedRequest: StoredMediaJobRequest = {
      kind: input.kind,
      title: input.title.trim() || "媒体资产",
      prompt: input.prompt,
      ...(input.distilledPrompt ? { distilledPrompt: input.distilledPrompt } : {}),
      ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
      ...(input.style ? { style: input.style } : {}),
      ...(input.size ? { size: input.size } : {}),
      ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
      ...(input.quality ? { quality: input.quality } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.referenceAssetId ? { referenceAssetId: input.referenceAssetId } : {}),
      ...(input.boundEntityRef ? { boundEntityRef: input.boundEntityRef } : {}),
      ...(input.extraParams ? { extraParams: input.extraParams } : {}),
    };

    const bookRoot = this.options.resolveBookRoot(input.bookId);
    const initialAsset: MediaAssetRecord = {
      assetId,
      bookId: input.bookId,
      kind: input.kind,
      title: storedRequest.title,
      status: "queued",
      revision,
      prompt: input.prompt,
      ...(input.distilledPrompt ? { distilledPrompt: input.distilledPrompt } : {}),
      ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
      ...(input.style ? { style: input.style } : {}),
      providerId: provider.id,
      protocol: provider.protocol,
      model: provider.model,
      fingerprint,
      ...(input.boundEntityRef ? { boundEntityRef: input.boundEntityRef } : {}),
      jobId,
      createdAt: now,
      updatedAt: now,
    };
    // 先写任务行再写资产索引：任务行写入失败（约束/磁盘）时不会留下永远 queued 的孤儿资产；
    // 资产索引写失败则把刚写的任务行标为可重试失败，不留下永远 queued 的孤儿任务。
    const insertJobRow = () => {
      this.db().sqlite
        .prepare(`
          INSERT INTO "media_jobs" (
            "id", "book_id", "asset_id", "provider_id", "protocol", "capability",
            "status", "progress_pct", "stage_label", "external_job_id", "fingerprint",
            "request_json", "error_json", "source_kind", "source_run_id", "source_step_id",
            "actor_user_id", "attempt", "created_at", "updated_at", "finished_at"
          ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)
        `)
        .run(
          jobId,
          input.bookId,
          assetId,
          provider.id,
          provider.protocol,
          input.capability,
          "已排队",
          fingerprint,
          JSON.stringify(storedRequest),
          input.sourceKind ?? "ui-action",
          input.sourceRunId ?? null,
          input.sourceStepId ?? null,
          input.actorUserId ?? null,
          attempt,
          now,
          now,
        );
    };

    if (input.existingAssetId) {
      // 重试类提交（复用既有资产）：在途检查与任务行插入必须放在同一个 IMMEDIATE 事务里。
      // 双击/并发重试时，后到的事务要么在 BEGIN IMMEDIATE 处等到前者 COMMIT、读到新任务行被拒，
      // 要么先抢到写锁完成插入——无论哪种交错，同一资产同时最多只放行一个付费任务。
      // 注意事务体内严禁 await（本段全是同步 SQLite 调用，毫秒级持锁）。
      const sqlite = this.db().sqlite;
      sqlite.exec("BEGIN IMMEDIATE");
      let committed = false;
      try {
        const inFlight = sqlite
          .prepare(`SELECT "id" FROM "media_jobs" WHERE "book_id" = ? AND "asset_id" = ? AND "status" IN ('queued', 'running') LIMIT 1`)
          .get(input.bookId, assetId) as { id: string } | undefined;
        if (inFlight) {
          throw new AssetStoreError("MEDIA_JOB_IN_PROGRESS", `媒体资产 ${assetId} 仍有进行中的生成任务 ${inFlight.id}，暂不能重试。`, {
            whatHappened: `该资产的上一个生成任务（${inFlight.id}）还在排队或运行。`,
            whyItMatters: "此时重试会再发起一次付费生成，旧任务结束时还会覆盖新结果。",
            suggestedAction: "等当前任务结束后再重试；不想等可以先取消当前任务。",
          });
        }
        insertJobRow();
        sqlite.exec("COMMIT");
        committed = true;
      } finally {
        if (!committed) {
          try {
            sqlite.exec("ROLLBACK");
          } catch {
            // 连接上并无活动事务时忽略
          }
        }
      }
    } else {
      insertJobRow();
    }

    let asset: MediaAssetRecord;
    try {
      asset = await upsertMediaAssetRecord(bookRoot, initialAsset);
    } catch (error) {
      const info = normalizeJobError(error);
      this.db().sqlite
        .prepare(`
          UPDATE "media_jobs"
          SET "status" = 'failed', "stage_label" = '生成失败', "error_json" = ?, "updated_at" = ?, "finished_at" = ?
          WHERE "id" = ? AND "status" IN ('queued', 'running')
        `)
        .run(JSON.stringify(info), Date.now(), Date.now(), jobId);
      throw error;
    }

    const job = this.getJob(jobId)!;
    this.launchExecution(job, provider, false);
    return { job, asset };
  }

  async retryAsset(
    bookId: string,
    assetId: string,
    options: { readonly actorUserId?: string; readonly providerId?: string } = {},
  ): Promise<{ readonly job: MediaJobRecord; readonly asset: MediaAssetRecord }> {
    const bookRoot = this.options.resolveBookRoot(bookId);
    const existing = await getMediaAssetRecord(bookRoot, assetId);
    if (!existing) {
      throw new AssetStoreError("ASSET_NOT_FOUND", `找不到待重试的媒体资产：${assetId}`, {
        whatHappened: `资产「${assetId}」不存在。`,
        whyItMatters: "无法基于不存在的资产发起重试。",
        suggestedAction: "刷新资产列表后重新发起生成。",
      });
    }
    // 该资产仍有排队/运行中的任务时拒绝重试：否则同一资产会并发两个付费任务（重复计费），
    // 而且旧任务结束时会覆盖新任务的结果。
    const inFlight = this.db().sqlite
      .prepare(`SELECT "id" FROM "media_jobs" WHERE "book_id" = ? AND "asset_id" = ? AND "status" IN ('queued', 'running') LIMIT 1`)
      .get(bookId, assetId) as { id: string } | undefined;
    if (inFlight) {
      throw new AssetStoreError("MEDIA_JOB_IN_PROGRESS", `媒体资产 ${assetId} 仍有进行中的生成任务 ${inFlight.id}，暂不能重试。`, {
        whatHappened: `资产「${existing.title}」的上一个生成任务（${inFlight.id}）还在排队或运行。`,
        whyItMatters: "此时重试会再发起一次付费生成，旧任务结束时还会覆盖新结果。",
        suggestedAction: "等当前任务结束后再重试；不想等可以先取消当前任务。",
      });
    }
    const prevJob = existing.jobId ? this.getJob(existing.jobId) : null;
    const capability: MediaCapability = prevJob?.capability
      ?? (existing.kind === "video" ? "image-to-video" : "text-to-image");
    return this.submitJob({
      bookId,
      kind: existing.kind,
      capability,
      title: existing.title,
      prompt: existing.prompt,
      ...(existing.distilledPrompt ? { distilledPrompt: existing.distilledPrompt } : {}),
      ...(existing.negativePrompt ? { negativePrompt: existing.negativePrompt } : {}),
      ...(existing.style ? { style: existing.style } : {}),
      providerId: options.providerId ?? existing.providerId,
      ...(prevJob?.request.size ? { size: prevJob.request.size } : {}),
      ...(prevJob?.request.aspectRatio ? { aspectRatio: prevJob.request.aspectRatio } : {}),
      ...(prevJob?.request.quality ? { quality: prevJob.request.quality } : {}),
      ...(prevJob?.request.referenceAssetId ? { referenceAssetId: prevJob.request.referenceAssetId } : {}),
      ...(existing.boundEntityRef ? { boundEntityRef: existing.boundEntityRef } : {}),
      ...(prevJob?.request.extraParams ? { extraParams: prevJob.request.extraParams } : {}),
      sourceKind: prevJob?.sourceKind ?? "ui-action",
      ...(prevJob?.sourceRunId ? { sourceRunId: prevJob.sourceRunId } : {}),
      ...(prevJob?.sourceStepId ? { sourceStepId: prevJob.sourceStepId } : {}),
      ...(options.actorUserId ? { actorUserId: options.actorUserId } : {}),
      existingAssetId: existing.assetId,
      revision: existing.revision + 1,
      attempt: (prevJob?.attempt ?? 1) + 1,
    });
  }

  async waitForJob(jobId: string, timeoutMs = 15_000): Promise<MediaJobRecord | null> {
    const running = this.activePromises.get(jobId);
    if (running) {
      await Promise.race([
        running,
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(10, timeoutMs))),
      ]);
    }
    return this.getJob(jobId);
  }

  async cancelJob(jobId: string): Promise<MediaJobRecord | null> {
    const current = this.getJob(jobId);
    if (!current) return null;
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") {
      return current;
    }

    // 先做条件状态转移再中断执行：与 markSucceeded 的条件转移互斥，谁先落库谁生效，
    // 取消成功后在途结果一律丢弃，不会再把资产改回 ready。
    const now = Date.now();
    const transitioned = this.db().sqlite
      .prepare(`
        UPDATE "media_jobs"
        SET "status" = 'cancelled', "stage_label" = '已取消', "updated_at" = ?, "finished_at" = ?
        WHERE "id" = ? AND "status" IN ('queued', 'running')
      `)
      .run(now, now, jobId);
    if (Number(transitioned.changes) !== 1) {
      return this.getJob(jobId);
    }

    const controller = this.activeControllers.get(jobId);
    if (controller) {
      controller.abort("cancel" satisfies MediaJobAbortReason);
      this.activeControllers.delete(jobId);
    }

    if (current.externalJobId) {
      const provider = await getDecryptedMediaProviderById(current.providerId, {
        storage: this.db(),
        store: this.options.providersStore,
      }).catch(() => null);
      if (provider) {
        const adapter = getMediaGenerationAdapter(provider.protocol);
        if (adapter.cancel) {
          const cancelCtrl = new AbortController();
          const timer = setTimeout(() => cancelCtrl.abort(), 5_000);
          await adapter.cancel(provider, current.externalJobId, cancelCtrl.signal).catch(() => {});
          clearTimeout(timer);
        }
      }
    }

    const updatedJob = this.getJob(jobId)!;
    const bookRoot = this.options.resolveBookRoot(current.bookId);
    const updatedAsset = await updateMediaAssetRecordIf(bookRoot, current.assetId, (existingAsset) =>
      assetBelongsToJob(existingAsset, current) && (existingAsset.status === "queued" || existingAsset.status === "running")
        ? { ...existingAsset, status: "cancelled", updatedAt: Date.now() }
        : null,
    ).catch(() => null);
    await this.emitSettled(updatedJob, updatedAsset);
    return updatedJob;
  }

  async cancelJobsByWorkflowRun(runId: string, stepId?: string): Promise<number> {
    const clauses = [`"source_run_id" = ?`, `"status" IN ('queued', 'running')`];
    const params: unknown[] = [runId];
    if (stepId) {
      clauses.push(`"source_step_id" = ?`);
      params.push(stepId);
    }
    const rows = this.db().sqlite
      .prepare(`SELECT "id" FROM "media_jobs" WHERE ${clauses.join(" AND ")}`)
      .all(...params) as Array<{ id: string }>;
    let count = 0;
    for (const row of rows) {
      const res = await this.cancelJob(row.id);
      if (res?.status === "cancelled") count += 1;
    }
    return count;
  }

  /**
   * 进程重启恢复：
   * - 已有 external_job_id 且适配器支持 poll 的任务继续轮询；
   * - 尚未拿到外部任务 ID 或同步调用中途断电的任务标为可重试失败，绝不永久停在 running；
   * - 扫描「job 已 succeeded 但对应 asset 未 ready」的历史断电残留：磁盘上已有完整二进制的
   *   补收进索引；二进制缺失但有外部任务号且可轮询的重排继续收成品；两者皆无的如实标记
   *   成品丢失（不静默重复计费重新生成），供作者知情后重试。
   */
  async recoverPendingJobs(): Promise<{
    readonly resumed: number;
    readonly markedFailed: number;
    readonly salvaged: number;
    readonly requeued: number;
    readonly lost: number;
  }> {
    const rows = this.db().sqlite
      .prepare(`SELECT * FROM "media_jobs" WHERE "status" IN ('queued', 'running')`)
      .all() as MediaJobDbRow[];
    let resumed = 0;
    let markedFailed = 0;

    for (const row of rows) {
      const job = rowToJob(row);
      if (this.activePromises.has(job.id)) continue;

      const provider = await getDecryptedMediaProviderById(job.providerId, {
        storage: this.db(),
        store: this.options.providersStore,
      }).catch(() => null);

      if (provider && job.externalJobId) {
        const adapter = getMediaGenerationAdapter(provider.protocol);
        if (adapter.poll) {
          this.launchExecution(job, provider, true);
          resumed += 1;
          continue;
        }
      }

      const interruptedError: MediaAssetErrorInfo = {
        code: "MEDIA_JOB_INTERRUPTED",
        message: "服务重启时该媒体生成任务尚未返回外部任务号，已自动标记为可重试失败。",
        retryable: true,
        explanation: {
          whatHappened: "应用重启中断了正在进行的媒体生成请求。",
          whyItMatters: "避免任务卡片永久卡在「运行中」状态。",
          suggestedAction: "点击资产卡片或工作流节点上的「重试」重新发起生成。",
        },
      };
      await this.markFailed(job, interruptedError);
      markedFailed += 1;
    }

    // ── 残留扫描：job 已 succeeded 但资产未 ready ──
    // 新顺序下「succeeded ⇒ 资产 ready」是不变量，这里的命中只可能来自旧版本遗留数据或未知缺陷。
    // 按书分组，每本书只读一次资产索引与 blobs 目录。
    const succeededRows = this.db().sqlite
      .prepare(`SELECT * FROM "media_jobs" WHERE "status" = 'succeeded' ORDER BY "created_at" DESC LIMIT 2000`)
      .all() as MediaJobDbRow[];
    const byBook = new Map<string, MediaJobRecord[]>();
    for (const row of succeededRows) {
      const job = rowToJob(row);
      const list = byBook.get(job.bookId) ?? [];
      list.push(job);
      byBook.set(job.bookId, list);
    }

    let salvaged = 0;
    let requeued = 0;
    let lost = 0;
    for (const [bookId, jobs] of byBook) {
      const bookRoot = this.options.resolveBookRoot(bookId);
      const index = await loadMediaAssetsIndex(bookRoot).catch(() => null);
      if (!index) continue;
      const blobsDir = join(bookRoot, MEDIA_ASSETS_BLOBS_REL);
      let blobFiles: string[] | null = null;
      const listBlobs = async (): Promise<string[]> => {
        if (!blobFiles) {
          blobFiles = await readdir(blobsDir).catch(() => []);
        }
        return blobFiles;
      };

      for (const job of jobs) {
        const asset = index.assets.find((item) => item.assetId === job.assetId);
        if (!asset) continue; // 资产已被作者删除：不是残留，尊重删除
        if (!assetBelongsToJob(asset, job)) continue; // 已转交给更新的任务：归属新任务，不算残留
        if (asset.status === "ready" && asset.fileName) continue; // 口径一致，正常

        const lostError: MediaAssetErrorInfo = {
          code: "MEDIA_RESULT_LOST",
          message: "该任务的生成成品在落盘前因进程中断丢失，未能保存到媒体库。",
          retryable: true,
          explanation: {
            whatHappened: "任务在上游生成完成后、写入本地文件的过程中进程被中断，成品字节没有保存下来。",
            whyItMatters: "避免资产卡片一直停在未就绪状态；上游可能已计费，可先到 Provider 侧确认是否已有产出。",
            suggestedAction: "确认上游状态后点击重试重新生成；重试会重新发起一次付费生成。",
          },
        };

        // 路径一（补收）：blobs 目录里已有该资产完整二进制（断电发生在索引写之前）。
        const blobName = (await listBlobs()).find((name) => name.startsWith(`${job.assetId}.`));
        if (blobName) {
          try {
            const bytes = new Uint8Array(await readFile(join(blobsDir, blobName)));
            // 复用同一套魔数/大小/类型校验重写落盘，顺带修正扩展名并拿到准确 mime/byteSize。
            const rewritten = await writeMediaAssetBinary(bookRoot, job.assetId, bytes, job.request.kind);
            const repaired = await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
              assetBelongsToJob(current, job)
                ? {
                    ...current,
                    status: "ready",
                    fileName: rewritten.fileName,
                    mimeType: rewritten.mimeType,
                    byteSize: rewritten.byteSize,
                    error: undefined,
                    updatedAt: Date.now(),
                  }
                : null,
            );
            if (repaired) {
              salvaged += 1;
              if (blobName !== rewritten.fileName) await removeMediaAssetBlob(bookRoot, blobName);
              continue;
            }
          } catch {
            // 内容残缺或格式不符：落入后续重排/丢失路径
          }
        }

        // 路径二（重排）：还有外部任务号且适配器可轮询，重新排队继续收成品，不重复提交计费。
        const provider = await getDecryptedMediaProviderById(job.providerId, {
          storage: this.db(),
          store: this.options.providersStore,
        }).catch(() => null);
        if (provider && job.externalJobId) {
          const adapter = getMediaGenerationAdapter(provider.protocol);
          if (adapter.poll && !this.activePromises.has(job.id)) {
            const requeueNow = Date.now();
            const moved = this.db().sqlite
              .prepare(`
                UPDATE "media_jobs"
                SET "status" = 'queued', "progress_pct" = 20, "stage_label" = '恢复后继续收取成品',
                    "updated_at" = ?, "finished_at" = NULL
                WHERE "id" = ? AND "status" = 'succeeded'
              `)
              .run(requeueNow, job.id);
            if (Number(moved.changes) === 1) {
              const requeuedJob = this.getJob(job.id);
              if (requeuedJob) {
                await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
                  assetBelongsToJob(current, job) && current.status !== "ready"
                    ? { ...current, status: "running", updatedAt: Date.now() }
                    : null,
                ).catch(() => null);
                this.launchExecution(requeuedJob, provider, true);
                requeued += 1;
                continue;
              }
            }
          }
        }

        // 路径三：成品字节既不在盘上也无法再向上游收取——如实标记成品丢失，绝不静默重复计费。
        const markedNow = Date.now();
        this.db().sqlite
          .prepare(`
            UPDATE "media_jobs"
            SET "status" = 'failed', "stage_label" = '成品丢失', "error_json" = ?,
                "updated_at" = ?, "finished_at" = ?
            WHERE "id" = ? AND "status" = 'succeeded'
          `)
          .run(JSON.stringify(lostError), markedNow, markedNow, job.id);
        await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
          assetBelongsToJob(current, job) && current.status !== "ready"
            ? { ...current, status: "failed", error: lostError, updatedAt: markedNow }
            : null,
        ).catch(() => null);
        lost += 1;
      }
    }

    return { resumed, markedFailed, salvaged, requeued, lost };
  }

  /** 当前仍在本进程内执行的任务数（含提交中与轮询中）。 */
  get activeJobCount(): number {
    return this.activePromises.size;
  }

  /**
   * 释放管理器：中断全部在途任务，并把它们标为可重试失败（MEDIA_JOB_INTERRUPTED），
   * 绝不留下永久 running 的任务。只应在进程关闭或测试清理时调用；
   * 短生命周期的调用方不要自建管理器后 dispose，应使用共享管理器（getSharedMediaJobManager）。
   */
  dispose(): void {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort("dispose" satisfies MediaJobAbortReason);
    }
    this.activeControllers.clear();
  }

  private launchExecution(job: MediaJobRecord, provider: DecryptedMediaProviderConfig, resumePollOnly: boolean): void {
    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    const promise = this.runJobLoop(job, provider, resumePollOnly, controller.signal)
      .catch((error: unknown) => {
        // 收尾写库本身失败（如存储已关闭）只记日志，不抛成未处理的 rejection。
        console.error(`[media-jobs] 任务 ${job.id} 收尾失败`, error);
      })
      .finally(() => {
        this.activeControllers.delete(job.id);
        this.activePromises.delete(job.id);
      });
    this.activePromises.set(job.id, promise);
  }

  /**
   * 执行被中断后的收尾：作者取消时状态已由 cancelJob 写好，直接结束；
   * 其他中断（管理器释放等）一律记为可重试失败，不让任务停在 running。
   */
  private async settleAborted(jobId: string, signal: AbortSignal): Promise<void> {
    if (signal.reason === ("cancel" satisfies MediaJobAbortReason)) return;
    const latest = this.getJob(jobId);
    if (!latest || (latest.status !== "queued" && latest.status !== "running")) return;
    await this.markFailed(latest, interruptedError());
  }

  private updateJobProgress(
    jobId: string,
    patch: {
      readonly status?: MediaJobStatus;
      readonly progressPct?: number;
      readonly stageLabel?: string;
      readonly externalJobId?: string;
    },
  ): void {
    const now = Date.now();
    const sets: string[] = [`"updated_at" = ?`];
    const params: unknown[] = [now];
    if (patch.status) {
      sets.push(`"status" = ?`);
      params.push(patch.status);
    }
    if (patch.progressPct !== undefined) {
      sets.push(`"progress_pct" = ?`);
      params.push(Math.max(0, Math.min(100, Math.round(patch.progressPct))));
    }
    if (patch.stageLabel !== undefined) {
      sets.push(`"stage_label" = ?`);
      params.push(patch.stageLabel);
    }
    if (patch.externalJobId !== undefined) {
      sets.push(`"external_job_id" = ?`);
      params.push(patch.externalJobId);
    }
    params.push(jobId);
    this.db().sqlite
      .prepare(`UPDATE "media_jobs" SET ${sets.join(", ")} WHERE "id" = ? AND "status" IN ('queued', 'running')`)
      .run(...params);
  }

  /** 条件状态转移：只有仍处于 queued/running 的任务才能进入终态。返回是否由本次调用完成了转移。 */
  private transitionToTerminal(
    jobId: string,
    status: "succeeded" | "failed" | "cancelled",
    patch: { readonly stageLabel: string; readonly error?: MediaAssetErrorInfo },
  ): boolean {
    const now = Date.now();
    const res = this.db().sqlite
      .prepare(`
        UPDATE "media_jobs"
        SET "status" = ?, "stage_label" = ?, "error_json" = ?,
            "progress_pct" = CASE WHEN ? = 'succeeded' THEN 100 ELSE "progress_pct" END,
            "updated_at" = ?, "finished_at" = ?
        WHERE "id" = ? AND "status" IN ('queued', 'running')
      `)
      .run(status, patch.stageLabel, patch.error ? JSON.stringify(patch.error) : null, status, now, now, jobId);
    return Number(res.changes) === 1;
  }

  /**
   * 成功落盘。顺序铁律：必须先完成二进制下载校验、写入本地媒体文件、把 media_assets
   * 索引置为 ready，最后一步才把 media_jobs.status 置为 succeeded——
   * 「succeeded」是「成品已可用」的对外承诺，绝不允许出现 job 已成功但资产未就绪的口径。
   * 任务已被取消、资产已被删除或已转交给新任务时，丢弃本次结果并回滚已落盘内容，
   * 绝不把资产重新插回或覆盖新任务。
   */
  private async markSucceeded(
    job: MediaJobRecord,
    bytes: Uint8Array,
    revisedPrompt?: string,
  ): Promise<void> {
    const bookRoot = this.options.resolveBookRoot(job.bookId);
    const owner = await getMediaAssetRecord(bookRoot, job.assetId).catch(() => null);
    if (!owner || !assetBelongsToJob(owner, job)) {
      // 资产已删除或已交给新任务：结果无处安放，按取消结束，不写任何文件。
      if (this.transitionToTerminal(job.id, "cancelled", { stageLabel: "资产已删除或已被新任务替换，结果已丢弃" })) {
        const updated = this.getJob(job.id);
        if (updated) await this.emitSettled(updated, null);
      }
      return;
    }

    // 第一步：魔数校验 + 原子写二进制。校验/写盘失败时任务直接记为可重试失败（尚未置 succeeded）。
    let written: { readonly fileName: string; readonly mimeType: string; readonly byteSize: number };
    try {
      written = await writeMediaAssetBinary(bookRoot, job.assetId, bytes, job.request.kind);
    } catch (error) {
      await this.markFailed(job, normalizeJobError(error));
      return;
    }

    // 第二步：资产索引置 ready。资产在写盘期间被删除/转交（updater 拒绝）时丢弃结果；
    // 索引写本身抛错时删掉刚写的文件并把任务记为失败。
    let savedAsset: MediaAssetRecord | null;
    try {
      savedAsset = await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
        assetBelongsToJob(current, job)
          ? {
              ...current,
              status: "ready",
              fileName: written.fileName,
              mimeType: written.mimeType,
              byteSize: written.byteSize,
              ...(revisedPrompt ? { distilledPrompt: revisedPrompt } : {}),
              error: undefined,
              updatedAt: Date.now(),
            }
          : null,
      );
    } catch (error) {
      await removeMediaAssetBlob(bookRoot, written.fileName);
      await this.markFailed(job, normalizeJobError(error));
      return;
    }
    if (!savedAsset) {
      await removeMediaAssetBlob(bookRoot, written.fileName);
      if (this.transitionToTerminal(job.id, "cancelled", { stageLabel: "资产已删除或已被新任务替换，结果已丢弃" })) {
        const updated = this.getJob(job.id);
        if (updated) await this.emitSettled(updated, null);
      }
      return;
    }

    // 第三步：资产已就绪，最后才把任务置为 succeeded。
    // 若落盘期间作者取消了任务（条件转移失败），回滚资产的就绪状态并删除二进制，兑现取消语义。
    if (!this.transitionToTerminal(job.id, "succeeded", { stageLabel: "已完成" })) {
      await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
        assetBelongsToJob(current, job) && current.status === "ready" && current.fileName === written.fileName
          ? {
              ...current,
              status: "cancelled",
              fileName: undefined,
              mimeType: undefined,
              byteSize: undefined,
              updatedAt: Date.now(),
            }
          : null,
      ).catch(() => null);
      await removeMediaAssetBlob(bookRoot, written.fileName);
      return;
    }

    const updatedJob = this.getJob(job.id);
    if (updatedJob && updatedJob.status === "succeeded") {
      await this.emitSettled(updatedJob, savedAsset);
    }
  }

  private async markFailed(job: MediaJobRecord, error: MediaAssetErrorInfo): Promise<void> {
    if (!this.transitionToTerminal(job.id, "failed", { stageLabel: "生成失败", error })) {
      return; // 已进入终态（取消 / 成功），不再覆盖
    }
    const bookRoot = this.options.resolveBookRoot(job.bookId);
    // 资产已转交给新任务（重试）时不覆盖新任务的资产状态。
    const savedAsset = await updateMediaAssetRecordIf(bookRoot, job.assetId, (current) =>
      assetBelongsToJob(current, job) ? { ...current, status: "failed", error, updatedAt: Date.now() } : null,
    ).catch(() => null);

    const updatedJob = this.getJob(job.id);
    if (updatedJob && updatedJob.status === "failed") {
      await this.emitSettled(updatedJob, savedAsset);
    }
  }

  private async runJobLoop(
    initialJob: MediaJobRecord,
    provider: DecryptedMediaProviderConfig,
    resumePollOnly: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const adapter = getMediaGenerationAdapter(provider.protocol);
    const bookRoot = this.options.resolveBookRoot(initialJob.bookId);
    const submitTimeoutMs = this.options.submitTimeoutMs ?? DEFAULT_MEDIA_SUBMIT_TIMEOUT_MS;
    const pollRequestTimeoutMs = this.options.pollRequestTimeoutMs ?? DEFAULT_MEDIA_POLL_REQUEST_TIMEOUT_MS;
    const maxPollDurationMs = this.options.maxPollDurationMs ?? DEFAULT_MEDIA_MAX_POLL_DURATION_MS;
    const maxPollIntervalMs = Math.max(10, this.options.maxPollIntervalMs ?? DEFAULT_MEDIA_MAX_POLL_INTERVAL_MS);
    // 上游建议的轮询间隔一律夹到 [10ms, maxPollIntervalMs]；测试可用 minPollIntervalMs 固定间隔。
    const clampInterval = (ms: number | undefined): number =>
      Math.min(maxPollIntervalMs, Math.max(10, this.options.minPollIntervalMs ?? ms ?? 1_500));

    try {
      if (signal.aborted) return await this.settleAborted(initialJob.id, signal);
      this.updateJobProgress(initialJob.id, {
        status: "running",
        progressPct: resumePollOnly ? Math.max(15, initialJob.progressPct) : 10,
        stageLabel: resumePollOnly ? "恢复轮询上游进度" : "正在提交生成请求",
      });
      await updateMediaAssetRecordIf(bookRoot, initialJob.assetId, (current) =>
        current.status === "queued" && assetBelongsToJob(current, initialJob)
          ? { ...current, status: "running", updatedAt: Date.now() }
          : null,
      ).catch(() => null);

      let externalJobId = initialJob.externalJobId;
      let pollAfterMs = clampInterval(undefined);

      if (!resumePollOnly) {
        let referenceImageBytes: Uint8Array | undefined;
        let referenceImageMime: string | undefined;
        if (initialJob.request.referenceAssetId) {
          const refContent = await readMediaAssetContent(bookRoot, initialJob.request.referenceAssetId);
          referenceImageBytes = new Uint8Array(refContent.bytes);
          referenceImageMime = refContent.record.mimeType;
        }

        const receipt = await withCallTimeout(
          submitTimeoutMs,
          signal,
          () => submitTimeoutError(submitTimeoutMs),
          (callSignal) => adapter.submit(
            provider,
            {
              jobId: initialJob.id,
              capability: initialJob.capability,
              prompt: initialJob.request.prompt,
              ...(initialJob.request.negativePrompt ? { negativePrompt: initialJob.request.negativePrompt } : {}),
              ...(initialJob.request.size ? { size: initialJob.request.size } : {}),
              ...(initialJob.request.aspectRatio ? { aspectRatio: initialJob.request.aspectRatio } : {}),
              ...(initialJob.request.quality ? { quality: initialJob.request.quality } : {}),
              ...(initialJob.request.seed !== undefined ? { seed: initialJob.request.seed } : {}),
              ...(referenceImageBytes ? { referenceImageBytes, referenceImageMime } : {}),
              ...(initialJob.request.extraParams ? { extraParams: initialJob.request.extraParams } : {}),
            },
            callSignal,
          ),
        );

        if (signal.aborted) return await this.settleAborted(initialJob.id, signal);
        if (receipt.mode === "sync") {
          await this.markSucceeded(initialJob, receipt.bytes, receipt.revisedPrompt);
          return;
        }

        externalJobId = receipt.externalJobId;
        pollAfterMs = clampInterval(receipt.pollAfterMs);
        this.updateJobProgress(initialJob.id, {
          progressPct: 20,
          stageLabel: "上游排队/渲染中",
          externalJobId,
        });
      }

      if (!externalJobId || !adapter.poll) {
        throw new MediaProviderError("MEDIA_POLL_UNSUPPORTED", "该适配器声明异步执行但未实现轮询方法。", false, {
          whatHappened: `协议 ${provider.protocol} 返回异步回执但缺少 poll 实现。`,
          whyItMatters: "无法获取最终生成的媒体文件。",
          suggestedAction: "联系维护者或更换协议类型。",
        });
      }

      // 整体轮询时长从任务创建算起（重启恢复的任务也不会无限续命）；次数上限只作兜底。
      const pollDeadline = initialJob.createdAt + maxPollDurationMs;
      const maxAttempts = this.options.maxPollAttempts ?? 10_000;
      const poll = adapter.poll;
      const pollJobId = externalJobId;
      for (let i = 0; i < maxAttempts; i += 1) {
        if (signal.aborted) return await this.settleAborted(initialJob.id, signal);
        const latest = this.getJob(initialJob.id);
        if (!latest || latest.status !== "running") return;
        const remaining = pollDeadline - Date.now();
        if (remaining <= 0) break;

        await sleepAbortable(Math.min(pollAfterMs, Math.max(10, remaining)), signal);
        if (signal.aborted) return await this.settleAborted(initialJob.id, signal);

        const pollRes = await withCallTimeout(
          pollRequestTimeoutMs,
          signal,
          () => new MediaJobTimeoutError("MEDIA_POLL_TIMEOUT", "轮询上游任务状态超时。", true, {
            whatHappened: `查询远端任务 ${pollJobId} 的状态在 ${Math.round(pollRequestTimeoutMs / 1000)} 秒内没有响应。`,
            whyItMatters: "单次轮询卡死会让任务永久停在「运行中」。",
            suggestedAction: "确认远端服务正常后点击重试。",
          }),
          (callSignal) => poll(provider, pollJobId, callSignal),
        );
        if (signal.aborted) return await this.settleAborted(initialJob.id, signal);

        if (pollRes.state === "succeeded") {
          await this.markSucceeded(latest, pollRes.bytes);
          return;
        }
        if (pollRes.state === "failed") {
          await this.markFailed(latest, {
            code: pollRes.code,
            message: pollRes.message,
            retryable: pollRes.retryable,
            explanation: {
              whatHappened: pollRes.message,
              whyItMatters: "远端异步生成任务未能产出可用文件。",
              suggestedAction: pollRes.retryable ? "点击重试重新发起生成。" : "检查提示词与 Provider 配置后再试。",
            },
          });
          return;
        }
        pollAfterMs = clampInterval(pollRes.pollAfterMs);
        this.updateJobProgress(initialJob.id, {
          progressPct: pollRes.progressPct ?? Math.min(95, 25 + i * 3),
          stageLabel: pollRes.stage ?? "渲染处理中",
        });
      }

      const timeoutJob = this.getJob(initialJob.id) ?? initialJob;
      await this.markFailed(timeoutJob, pollTimeoutError(maxPollDurationMs));
    } catch (error) {
      if (signal.aborted) return await this.settleAborted(initialJob.id, signal);
      const latest = this.getJob(initialJob.id);
      if (!latest || latest.status === "cancelled") return;
      await this.markFailed(latest, normalizeJobError(error));
    }
  }
}

// ─── 进程级共享管理器 ────────────────────────────────────────────────────────
//
// 产品 Runtime（domain.ts）创建唯一的 MediaJobManager 并在这里登记；领域工具（media_manage）
// 等拿不到路由层实例的调用方经 getSharedMediaJobManager() 复用同一实例，保证工具发起的任务
// 与路由 / 工作流共享取消、重启恢复与 settled 回流，也不会被短生命周期管理器中断。

let sharedMediaJobManager: MediaJobManager | null = null;

export function setSharedMediaJobManager(manager: MediaJobManager | null): void {
  sharedMediaJobManager = manager;
}

export function getSharedMediaJobManager(): MediaJobManager | null {
  return sharedMediaJobManager;
}
