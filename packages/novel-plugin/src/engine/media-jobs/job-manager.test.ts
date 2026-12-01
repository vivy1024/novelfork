// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { deleteMediaAsset, getMediaAssetRecord, upsertMediaAssetRecord } from "../media-assets/index.js";
import { upsertMediaProvider, type MediaProvidersStore } from "../media-providers/index.js";
import { MediaJobManager, type MediaJobSettledEvent } from "./job-manager.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const cleanupFns: Array<() => Promise<void> | void> = [];

function createMemoryProvidersStore(): MediaProvidersStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => { map.set(k, v); },
  };
}

async function createTempEnv(): Promise<{ storage: StorageDatabase; bookRoot: string }> {
  const dir = await mkdtemp(join(tmpdir(), "nf-media-jobs-"));
  const dbPath = join(dir, "test.db");
  const storage = createStorageDatabase({ databasePath: dbPath });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = Date.now();
  storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${now}, ${now});`);
  const bookRoot = join(dir, "book-1");
  cleanupFns.push(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { storage, bookRoot };
}

async function startServer(
  handler: (req: { method: string; url: string }) => Promise<{ status?: number; body: string | Buffer; headers?: Record<string, string> }>,
): Promise<string> {
  const srv: Server = createServer((req, res) => {
    void handler({ method: req.method ?? "GET", url: req.url ?? "/" }).then((out) => {
      res.writeHead(out.status ?? 200, out.headers ?? { "Content-Type": "application/json" });
      res.end(out.body);
    });
  });
  cleanupFns.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

describe("MediaJobManager (Slice 2A)", () => {
  it("runs async webhook job to completion, writes asset binary, increments revision on retry, and invokes onJobSettled", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    let polls = 0;
    const baseUrl = await startServer(async (req) => {
      if (req.url === "/jobs" && req.method === "POST") {
        return { body: JSON.stringify({ externalJobId: "ext-1" }) };
      }
      if (req.url === "/jobs/ext-1") {
        polls += 1;
        if (polls === 1) return { body: JSON.stringify({ status: "running", progressPct: 50, stage: "采样中" }) };
        return { body: JSON.stringify({ status: "succeeded", resultBase64: VALID_PNG.toString("base64"), mimeType: "image/png" }) };
      }
      return { status: 404, body: "not found" };
    });

    await upsertMediaProvider(
      {
        id: "wh1",
        name: "Async Webhook",
        protocol: "webhook-async",
        enabled: true,
        baseUrl: `${baseUrl}/jobs`,
        model: "m1",
        capabilities: ["text-to-image"],
        webhookPollUrlTemplate: `${baseUrl}/jobs/{jobId}`,
      },
      { store: providersStore },
    );

    const settled: MediaJobSettledEvent[] = [];
    const manager = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
      providersStore,
      minPollIntervalMs: 15,
      onJobSettled: (ev) => { settled.push(ev); },
    });
    cleanupFns.push(() => manager.dispose());

    const { job, asset } = await manager.submitJob({
      bookId: "book-1",
      kind: "image",
      capability: "text-to-image",
      title: "主城门",
      prompt: "雪夜孤城",
      sourceKind: "workflow-runner",
      sourceRunId: "run-1",
      sourceStepId: "step-1",
    });

    const finalJob = await manager.waitForJob(job.id, 5_000);
    expect(finalJob?.status).toBe("succeeded");
    expect(finalJob?.progressPct).toBe(100);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.asset?.status).toBe("ready");

    const stored = await getMediaAssetRecord(bookRoot, asset.assetId);
    expect(stored?.status).toBe("ready");
    expect(stored?.byteSize).toBe(VALID_PNG.byteLength);

    // Retry increments revision on the same assetId
    const retried = await manager.retryAsset("book-1", asset.assetId);
    expect(retried.asset.assetId).toBe(asset.assetId);
    expect(retried.asset.revision).toBe(2);
    const finalRetry = await manager.waitForJob(retried.job.id, 5_000);
    expect(finalRetry?.status).toBe("succeeded");
  });

  it("cancels running jobs immediately and recovers pending jobs cleanly after restart", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    let remoteCancelled = false;
    let pollReady = false;

    const baseUrl = await startServer(async (req) => {
      if (req.url === "/jobs" && req.method === "POST") {
        return { body: JSON.stringify({ externalJobId: "ext-slow" }) };
      }
      if (req.url === "/jobs/ext-slow") {
        if (pollReady) {
          return { body: JSON.stringify({ status: "succeeded", resultBase64: VALID_PNG.toString("base64") }) };
        }
        return { body: JSON.stringify({ status: "running", progressPct: 30 }) };
      }
      if (req.url === "/jobs/ext-slow/cancel") {
        remoteCancelled = true;
        return { body: JSON.stringify({ ok: true }) };
      }
      return { status: 404, body: "not found" };
    });

    await upsertMediaProvider(
      {
        id: "wh_slow",
        name: "Slow Webhook",
        protocol: "webhook-async",
        enabled: true,
        baseUrl: `${baseUrl}/jobs`,
        model: "m1",
        capabilities: ["text-to-image"],
        webhookPollUrlTemplate: `${baseUrl}/jobs/{jobId}`,
        webhookCancelUrlTemplate: `${baseUrl}/jobs/{jobId}/cancel`,
      },
      { store: providersStore },
    );

    const manager1 = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
      providersStore,
      minPollIntervalMs: 50,
    });
    const { job: j1 } = await manager1.submitJob({
      bookId: "book-1",
      kind: "image",
      capability: "text-to-image",
      title: "待取消图",
      prompt: "test",
      sourceRunId: "run-cancel",
      sourceStepId: "s1",
    });
    await new Promise((r) => setTimeout(r, 80));
    const cancelledCount = await manager1.cancelJobsByWorkflowRun("run-cancel");
    expect(cancelledCount).toBe(1);
    expect(manager1.getJob(j1.id)?.status).toBe("cancelled");
    expect(remoteCancelled).toBe(true);
    manager1.dispose();

    // Simulate two jobs left running across process restart: one with external_job_id (resumed), one without (marked failed)
    const now = Date.now();
    storage.sqlite.prepare(`
      INSERT INTO "media_jobs" (
        "id","book_id","asset_id","provider_id","protocol","capability","status","progress_pct",
        "external_job_id","fingerprint","request_json","source_kind","attempt","created_at","updated_at"
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      "mj_resume_1", "book-1", "ma_abc123_00112233", "wh_slow", "webhook-async", "text-to-image",
      "running", 40, "ext-slow", "fp12345678", JSON.stringify({ kind: "image", title: "恢复图", prompt: "p" }),
      "ui-action", 1, now, now,
    );
    storage.sqlite.prepare(`
      INSERT INTO "media_jobs" (
        "id","book_id","asset_id","provider_id","protocol","capability","status","progress_pct",
        "external_job_id","fingerprint","request_json","source_kind","attempt","created_at","updated_at"
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      "mj_orphan_2", "book-1", "ma_abc123_44556677", "wh_slow", "webhook-async", "text-to-image",
      "running", 10, null, "fp87654321", JSON.stringify({ kind: "image", title: "中断图", prompt: "p" }),
      "ui-action", 1, now, now,
    );

    // 两个任务对应的资产索引项（真实流程里 submitJob 会写；资产不存在会被视为已删除而丢弃结果）
    for (const [assetId, jobId] of [["ma_abc123_00112233", "mj_resume_1"], ["ma_abc123_44556677", "mj_orphan_2"]] as const) {
      await upsertMediaAssetRecord(bookRoot, {
        assetId, bookId: "book-1", kind: "image", title: "恢复图", status: "running", revision: 1, prompt: "p",
        providerId: "wh_slow", protocol: "webhook-async", model: "m1", fingerprint: "fp12345678", jobId,
        createdAt: now, updatedAt: now,
      });
    }

    pollReady = true;
    const manager2 = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
      providersStore,
      minPollIntervalMs: 15,
    });
    cleanupFns.push(() => manager2.dispose());

    const rec = await manager2.recoverPendingJobs();
    expect(rec).toEqual({ resumed: 1, markedFailed: 1 });
    expect(manager2.getJob("mj_orphan_2")?.status).toBe("failed");
    expect(manager2.getJob("mj_orphan_2")?.error?.retryable).toBe(true);

    const resumedFinal = await manager2.waitForJob("mj_resume_1", 5_000);
    expect(resumedFinal?.status).toBe("succeeded");
  });
});

/** 可控的 webhook-async 上游：submit 立即回外部任务号，poll 结果由测试决定。 */
async function startControllableWebhook(): Promise<{
  baseUrl: string;
  setPoll: (body: Record<string, unknown>) => void;
  submits: () => number;
  setSubmitHang: (hang: boolean) => void;
}> {
  let pollBody: Record<string, unknown> = { status: "running", progressPct: 30 };
  let submitCount = 0;
  let hang = false;
  const baseUrl = await startServer(async (req) => {
    if (req.url === "/jobs" && req.method === "POST") {
      submitCount += 1;
      if (hang) await new Promise((r) => setTimeout(r, 2_000));
      return { body: JSON.stringify({ externalJobId: `ext-${submitCount}` }) };
    }
    if (req.url?.startsWith("/jobs/ext-")) return { body: JSON.stringify(pollBody) };
    return { status: 404, body: "not found" };
  });
  return {
    baseUrl,
    setPoll: (body) => { pollBody = body; },
    submits: () => submitCount,
    setSubmitHang: (h) => { hang = h; },
  };
}

async function registerWebhook(providersStore: MediaProvidersStore, baseUrl: string, id = "wh_ctl"): Promise<void> {
  await upsertMediaProvider(
    {
      id,
      name: "Controllable Webhook",
      protocol: "webhook-async",
      enabled: true,
      baseUrl: `${baseUrl}/jobs`,
      model: "m1",
      capabilities: ["text-to-image"],
      webhookPollUrlTemplate: `${baseUrl}/jobs/{jobId}`,
    },
    { store: providersStore },
  );
}

const SUCCEEDED_POLL = { status: "succeeded", resultBase64: VALID_PNG.toString("base64"), mimeType: "image/png" };

describe("MediaJobManager 正确性加固", () => {
  it("dispose 中断在途任务时标为可重试失败，不留永久 running", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20 });

    const { job, asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    await new Promise((r) => setTimeout(r, 80));
    expect(manager.getJob(job.id)?.status).toBe("running");

    manager.dispose();
    const final = await manager.waitForJob(job.id, 2_000);
    expect(final?.status).toBe("failed");
    expect(final?.error?.code).toBe("MEDIA_JOB_INTERRUPTED");
    expect(final?.error?.retryable).toBe(true);
    expect((await getMediaAssetRecord(bookRoot, asset.assetId))?.status).toBe("failed");
  });

  it("作者取消的任务保持 cancelled，之后到达的成功结果被丢弃", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20 });
    cleanupFns.push(() => manager.dispose());

    const { job, asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    await new Promise((r) => setTimeout(r, 60));
    await manager.cancelJob(job.id);
    upstream.setPoll(SUCCEEDED_POLL);
    await new Promise((r) => setTimeout(r, 120));

    expect(manager.getJob(job.id)?.status).toBe("cancelled");
    const stored = await getMediaAssetRecord(bookRoot, asset.assetId);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.fileName).toBeUndefined();
  });

  it("资产在落盘前被删除时，成功结果不会把资产重新插回索引", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20 });
    cleanupFns.push(() => manager.dispose());

    const { job, asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    await new Promise((r) => setTimeout(r, 60));
    // 模拟删除路由在 cancelJob 之前被并发抢先：资产索引项先没了
    await deleteMediaAsset(bookRoot, asset.assetId);
    upstream.setPoll(SUCCEEDED_POLL);
    const final = await manager.waitForJob(job.id, 2_000);

    expect(final?.status).toBe("cancelled");
    expect(await getMediaAssetRecord(bookRoot, asset.assetId)).toBeNull();
  });

  it("前一个任务仍在运行时拒绝重试（MEDIA_JOB_IN_PROGRESS），不重复计费", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20 });
    cleanupFns.push(() => manager.dispose());

    const { asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    await new Promise((r) => setTimeout(r, 40));
    await expect(manager.retryAsset("book-1", asset.assetId)).rejects.toMatchObject({ code: "MEDIA_JOB_IN_PROGRESS" });
    expect(upstream.submits()).toBe(1);
  });

  it("旧任务结束时不覆盖已转交给新任务的资产", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20 });
    cleanupFns.push(() => manager.dispose());

    const { job: oldJob, asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    await new Promise((r) => setTimeout(r, 40));
    // 资产已被新任务接管（例如另一进程发起的重试），旧任务随后失败
    const current = (await getMediaAssetRecord(bookRoot, asset.assetId))!;
    await upsertMediaAssetRecord(bookRoot, { ...current, jobId: "mj_newer_00000000", status: "running", revision: 2 });
    upstream.setPoll({ status: "failed", error: "上游炸了" });
    const final = await manager.waitForJob(oldJob.id, 2_000);

    expect(final?.status).toBe("failed");
    const stored = await getMediaAssetRecord(bookRoot, asset.assetId);
    expect(stored?.jobId).toBe("mj_newer_00000000");
    expect(stored?.status).toBe("running");
    expect(stored?.error).toBeUndefined();
  });

  it("单次提交超时记为可重试失败（MEDIA_SUBMIT_TIMEOUT）", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    upstream.setSubmitHang(true);
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, submitTimeoutMs: 100 });
    cleanupFns.push(() => manager.dispose());

    const { job } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    const final = await manager.waitForJob(job.id, 3_000);
    expect(final?.status).toBe("failed");
    expect(final?.error?.code).toBe("MEDIA_SUBMIT_TIMEOUT");
    expect(final?.error?.retryable).toBe(true);
  });

  it("整体轮询超过时长上限时记为可重试失败（MEDIA_JOB_TIMEOUT）", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    const manager = new MediaJobManager({
      storage, resolveBookRoot: () => bookRoot, providersStore, minPollIntervalMs: 20, maxPollDurationMs: 150,
    });
    cleanupFns.push(() => manager.dispose());

    const { job, asset } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    const final = await manager.waitForJob(job.id, 3_000);
    expect(final?.status).toBe("failed");
    expect(final?.error?.code).toBe("MEDIA_JOB_TIMEOUT");
    expect(final?.error?.retryable).toBe(true);
    expect((await getMediaAssetRecord(bookRoot, asset.assetId))?.status).toBe("failed");
  });

  it("上游给出离谱的 pollAfterMs 时按 maxPollIntervalMs 夹住", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    let polls = 0;
    const baseUrl = await startServer(async (req) => {
      if (req.url === "/jobs" && req.method === "POST") {
        return { body: JSON.stringify({ externalJobId: "ext-slowpoll", pollAfterMs: 3_600_000 }) };
      }
      if (req.url === "/jobs/ext-slowpoll") {
        polls += 1;
        return { body: JSON.stringify(polls >= 2 ? SUCCEEDED_POLL : { status: "running", pollAfterMs: 3_600_000 }) };
      }
      return { status: 404, body: "not found" };
    });
    await registerWebhook(providersStore, baseUrl);
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore, maxPollIntervalMs: 30 });
    cleanupFns.push(() => manager.dispose());

    const { job } = await manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" });
    const final = await manager.waitForJob(job.id, 3_000);
    expect(final?.status).toBe("succeeded");
    expect(polls).toBe(2);
  });

  it("资产索引写入失败时任务行标为失败，不留下永远 queued 的孤儿任务", async () => {
    const { storage, bookRoot } = await createTempEnv();
    const providersStore = createMemoryProvidersStore();
    const upstream = await startControllableWebhook();
    await registerWebhook(providersStore, upstream.baseUrl);
    // 书根指向一个普通文件：资产索引目录无法创建
    const blocker = join(bookRoot, "..", "not-a-dir");
    await import("node:fs/promises").then((fs) => fs.writeFile(blocker, "x"));
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => blocker, providersStore, minPollIntervalMs: 20 });
    cleanupFns.push(() => manager.dispose());

    await expect(manager.submitJob({ bookId: "book-1", kind: "image", capability: "text-to-image", title: "图", prompt: "p" })).rejects.toBeTruthy();
    const jobs = manager.listJobs("book-1");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("failed");
    expect(upstream.submits()).toBe(0);
  });

  it("运行时建表与迁移 0044 一致：media_jobs 不带指向 book 的外键", async () => {
    const { storage } = await createTempEnv();
    const fks = storage.sqlite.prepare(`PRAGMA foreign_key_list("media_jobs")`).all();
    expect(fks).toEqual([]);
    // 没有 book 行的旧书也能写任务
    const manager = new MediaJobManager({ storage, resolveBookRoot: () => "unused" });
    const now = Date.now();
    storage.sqlite.prepare(`
      INSERT INTO "media_jobs" ("id","book_id","asset_id","provider_id","protocol","capability","fingerprint","created_at","updated_at")
      VALUES ('mj_x', 'book-without-row', 'ma_abc_00000000', 'p', 'openai-image', 'text-to-image', 'fp', ?, ?)
    `).run(now, now);
    expect(manager.getJob("mj_x")?.bookId).toBe("book-without-row");
  });
});
