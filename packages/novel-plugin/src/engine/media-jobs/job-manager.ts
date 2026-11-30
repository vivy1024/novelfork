import { randomBytes } from "node:crypto";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  computeMediaFingerprint,
  generateMediaAssetId,
  getMediaAssetRecord,
  MediaAssetError as AssetStoreError,
  readMediaAssetContent,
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
  readonly onJobSettled?: MediaJobSettledListener;
}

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
    const asset = await upsertMediaAssetRecord(bookRoot, initialAsset);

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

    const controller = this.activeControllers.get(jobId);
    if (controller) {
      controller.abort();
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

    const now = Date.now();
    this.db().sqlite
      .prepare(`
        UPDATE "media_jobs"
        SET "status" = 'cancelled', "stage_label" = '已取消', "updated_at" = ?, "finished_at" = ?
        WHERE "id" = ? AND "status" IN ('queued', 'running')
      `)
      .run(now, now, jobId);

    const updatedJob = this.getJob(jobId)!;
    const bookRoot = this.options.resolveBookRoot(current.bookId);
    let updatedAsset: MediaAssetRecord | null = null;
    const existingAsset = await getMediaAssetRecord(bookRoot, current.assetId).catch(() => null);
    if (existingAsset && (existingAsset.status === "queued" || existingAsset.status === "running")) {
      updatedAsset = await upsertMediaAssetRecord(bookRoot, {
        ...existingAsset,
        status: "cancelled",
        updatedAt: now,
      }).catch(() => null);
    }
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
   * - 尚未拿到外部任务 ID 或同步调用中途断电的任务标为可重试失败，绝不永久停在 running。
   */
  async recoverPendingJobs(): Promise<{ readonly resumed: number; readonly markedFailed: number }> {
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

    return { resumed, markedFailed };
  }

  dispose(): void {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    this.activeControllers.clear();
  }

  private launchExecution(job: MediaJobRecord, provider: DecryptedMediaProviderConfig, resumePollOnly: boolean): void {
    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    const promise = this.runJobLoop(job, provider, resumePollOnly, controller.signal)
      .finally(() => {
        this.activeControllers.delete(job.id);
        this.activePromises.delete(job.id);
      });
    this.activePromises.set(job.id, promise);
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

  private async markSucceeded(
    job: MediaJobRecord,
    bytes: Uint8Array,
    revisedPrompt?: string,
  ): Promise<void> {
    const bookRoot = this.options.resolveBookRoot(job.bookId);
    const written = await writeMediaAssetBinary(bookRoot, job.assetId, bytes, job.request.kind);
    const now = Date.now();
    const existing = await getMediaAssetRecord(bookRoot, job.assetId);
    const nextAsset: MediaAssetRecord = {
      ...(existing ?? {
        assetId: job.assetId,
        bookId: job.bookId,
        kind: job.request.kind,
        title: job.request.title,
        revision: 1,
        prompt: job.request.prompt,
        providerId: job.providerId,
        protocol: job.protocol,
        model: "",
        fingerprint: job.fingerprint,
        createdAt: job.createdAt,
      }),
      status: "ready",
      fileName: written.fileName,
      mimeType: written.mimeType,
      byteSize: written.byteSize,
      ...(revisedPrompt ? { distilledPrompt: revisedPrompt } : {}),
      error: undefined,
      updatedAt: now,
    };
    const savedAsset = await upsertMediaAssetRecord(bookRoot, nextAsset);
    this.db().sqlite
      .prepare(`
        UPDATE "media_jobs"
        SET "status" = 'succeeded', "progress_pct" = 100, "stage_label" = '已完成',
            "error_json" = NULL, "updated_at" = ?, "finished_at" = ?
        WHERE "id" = ? AND "status" IN ('queued', 'running')
      `)
      .run(now, now, job.id);

    const updatedJob = this.getJob(job.id);
    if (updatedJob && updatedJob.status === "succeeded") {
      await this.emitSettled(updatedJob, savedAsset);
    }
  }

  private async markFailed(job: MediaJobRecord, error: MediaAssetErrorInfo): Promise<void> {
    const now = Date.now();
    this.db().sqlite
      .prepare(`
        UPDATE "media_jobs"
        SET "status" = 'failed', "stage_label" = '生成失败', "error_json" = ?,
            "updated_at" = ?, "finished_at" = ?
        WHERE "id" = ? AND "status" IN ('queued', 'running')
      `)
      .run(JSON.stringify(error), now, now, job.id);

    const bookRoot = this.options.resolveBookRoot(job.bookId);
    let savedAsset: MediaAssetRecord | null = null;
    const existing = await getMediaAssetRecord(bookRoot, job.assetId).catch(() => null);
    if (existing) {
      savedAsset = await upsertMediaAssetRecord(bookRoot, {
        ...existing,
        status: "failed",
        error,
        updatedAt: now,
      }).catch(() => null);
    }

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

    try {
      if (signal.aborted) return;
      this.updateJobProgress(initialJob.id, {
        status: "running",
        progressPct: resumePollOnly ? Math.max(15, initialJob.progressPct) : 10,
        stageLabel: resumePollOnly ? "恢复轮询上游进度" : "正在提交生成请求",
      });
      const existingAsset = await getMediaAssetRecord(bookRoot, initialJob.assetId).catch(() => null);
      if (existingAsset && existingAsset.status === "queued") {
        await upsertMediaAssetRecord(bookRoot, {
          ...existingAsset,
          status: "running",
          updatedAt: Date.now(),
        }).catch(() => {});
      }

      let externalJobId = initialJob.externalJobId;
      let pollAfterMs = this.options.minPollIntervalMs ?? 1_500;

      if (!resumePollOnly) {
        let referenceImageBytes: Uint8Array | undefined;
        let referenceImageMime: string | undefined;
        if (initialJob.request.referenceAssetId) {
          const refContent = await readMediaAssetContent(bookRoot, initialJob.request.referenceAssetId);
          referenceImageBytes = new Uint8Array(refContent.bytes);
          referenceImageMime = refContent.record.mimeType;
        }

        const receipt = await adapter.submit(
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
          signal,
        );

        if (signal.aborted) return;
        if (receipt.mode === "sync") {
          await this.markSucceeded(initialJob, receipt.bytes, receipt.revisedPrompt);
          return;
        }

        externalJobId = receipt.externalJobId;
        pollAfterMs = this.options.minPollIntervalMs ?? receipt.pollAfterMs ?? 1_500;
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

      const maxAttempts = this.options.maxPollAttempts ?? 180;
      for (let i = 0; i < maxAttempts; i += 1) {
        if (signal.aborted) return;
        const latest = this.getJob(initialJob.id);
        if (!latest || latest.status === "cancelled") return;

        await sleepAbortable(Math.max(10, this.options.minPollIntervalMs ?? pollAfterMs), signal);
        if (signal.aborted) return;

        const pollRes = await adapter.poll(provider, externalJobId, signal);
        if (signal.aborted) return;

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
        pollAfterMs = pollRes.pollAfterMs ?? 1_500;
        this.updateJobProgress(initialJob.id, {
          progressPct: pollRes.progressPct ?? Math.min(95, 25 + i * 3),
          stageLabel: pollRes.stage ?? "渲染处理中",
        });
      }

      const timeoutJob = this.getJob(initialJob.id) ?? initialJob;
      await this.markFailed(timeoutJob, {
        code: "MEDIA_JOB_TIMEOUT",
        message: "等待异步媒体生成超时。",
        retryable: true,
        explanation: {
          whatHappened: "超过最大轮询次数后，远端任务仍未返回完成状态。",
          whyItMatters: "避免后台无限轮询占用资源。",
          suggestedAction: "确认远端 ComfyUI / Webhook 服务正常后点击重试。",
        },
      });
    } catch (error) {
      if (signal.aborted) return;
      const latest = this.getJob(initialJob.id);
      if (!latest || latest.status === "cancelled") return;
      await this.markFailed(latest, normalizeJobError(error));
    }
  }
}
