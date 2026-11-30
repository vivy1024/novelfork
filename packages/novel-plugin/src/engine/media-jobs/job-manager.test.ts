// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { getMediaAssetRecord } from "../media-assets/index.js";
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
