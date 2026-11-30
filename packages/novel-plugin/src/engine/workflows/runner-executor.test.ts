// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { MediaJobManager } from "../media-jobs/index.js";
import { upsertMediaProvider, type MediaProvidersStore } from "../media-providers/index.js";
import { writeChapterIndex } from "../writing-resource/chapter-layout.js";
import { CHAPTER_VISUAL_STORYBOARD_RECIPE } from "./novel-workflows.js";
import { createWorkflowRunnerExecutor } from "./runner-executor.js";
import { approveWorkflowStep, getWorkflowRunDetail, rejectWorkflowStep } from "./run-service.js";
import { getWorkflowRun, tryClaimWorkflowStep } from "./run-store.js";
import { WorkflowServerDriver } from "./server-driver.js";
import { checkWorkflowGraph } from "./workflow-graph.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const cleanups: Array<() => Promise<void> | void> = [];

function createMemoryProvidersStore(): MediaProvidersStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => { map.set(k, v); },
  };
}

async function setupEnv(): Promise<{ storage: StorageDatabase; bookRoot: string; providersStore: MediaProvidersStore }> {
  const dir = await mkdtemp(join(tmpdir(), "nf-runner-exec-"));
  const bookRoot = join(dir, "book-1");
  await mkdir(join(bookRoot, "chapters", "卷01"), { recursive: true });
  await writeFile(
    join(bookRoot, "chapters", "卷01", "ch01.md"),
    "雪夜城楼上，林舟握紧断刀，望向苍茫雾海。\n\n「今晚谁也别想过关。」他低声道。",
    "utf8",
  );
  await writeChapterIndex(bookRoot, [
    { number: 1, title: "雪夜孤城", fileName: "卷01/ch01.md", wordCount: 42 },
  ]);

  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = Date.now();
  storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${now}, ${now});`);

  cleanups.push(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { storage, bookRoot, providersStore: createMemoryProvidersStore() };
}

async function startImageServer(): Promise<string> {
  const srv: Server = createServer((req, res) => {
    if (req.url === "/v1/images/generations" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  return `http://127.0.0.1:${addr.port}/v1`;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Slice 2B: chapter-visual-storyboard multimodal workflow + runnerExecutor", () => {
  it("validates chapter-visual-storyboard graph cleanly including author gate reject edge to runner", () => {
    expect(checkWorkflowGraph(CHAPTER_VISUAL_STORYBOARD_RECIPE)).toEqual([]);
  });

  it("prevents duplicate runner execution via DB atomic claim lease", async () => {
    const { storage } = await setupEnv();
    const first = tryClaimWorkflowStep(storage, { runId: "r1", stepId: "s1", attempt: 1, ownerId: "d1" });
    const second = tryClaimWorkflowStep(storage, { runId: "r1", stepId: "s1", attempt: 1, ownerId: "d2" });
    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(false);
  });

  it("executes chapter-visual-storyboard end-to-end: context → distill → gate reject → re-distill → image → keep static → done", async () => {
    const { storage, bookRoot, providersStore } = await setupEnv();
    const imageBaseUrl = await startImageServer();
    await upsertMediaProvider(
      {
        id: "oai_img",
        name: "Local Image",
        protocol: "openai-image",
        enabled: true,
        baseUrl: imageBaseUrl,
        model: "gpt-image-1",
        capabilities: ["text-to-image"],
        apiKey: "sk-local",
      },
      { store: providersStore },
    );

    const mediaJobManager = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
      providersStore,
      minPollIntervalMs: 15,
    });
    cleanups.push(() => mediaJobManager.dispose());

    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => bookRoot,
      runnerExecutor: createWorkflowRunnerExecutor({
        storage: () => storage,
        mediaJobManager,
      }),
    });
    mediaJobManager.onSettled(async (ev) => {
      await driver.onMediaJobSettled(ev);
    });

    const started = await driver.startAndDrive({
      bookId: "book-1",
      recipeId: "chapter-visual-storyboard",
      chapterNumber: 1,
      narratorId: "narr-1",
    });
    expect(started.started).toBe(true);
    const runId = started.report!.runId;

    // 1. Auto-executed runner-context + runner-distill, paused at gate-storyboard-review
    let run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("awaiting_approval");
    expect(run.state.currentStepId).toBe("gate-storyboard-review");

    // 2. Reject at gate → resets to runner-distill → re-runs distill → returns to gate-storyboard-review
    const rejected = rejectWorkflowStep({
      storage,
      runId,
      stepId: "gate-storyboard-review",
      expectedRevision: run.state.revision,
      note: "请强化风雪冷色调与远景压迫感",
    });
    expect(rejected.ok).toBe(true);
    await driver.driveRun(runId);

    run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("awaiting_approval");
    expect(run.state.currentStepId).toBe("gate-storyboard-review");
    const detailAfterReject = getWorkflowRunDetail(storage, runId)!;
    const distillCand = detailAfterReject.candidates.filter((c) => c.stepId === "runner-distill").at(-1);
    expect(JSON.stringify(distillCand?.payload)).toContain("请强化风雪冷色调");

    // 3. Approve gate with outcome "确认生图" → dispatches async media job → onSettled advances to gate-image-review
    const approved = approveWorkflowStep({
      storage,
      runId,
      stepId: "gate-storyboard-review",
      expectedRevision: run.state.revision,
      outcome: "确认生图",
    });
    expect(approved.ok).toBe(true);
    const driveImage = await driver.driveRun(runId);
    expect(driveImage.actions.some((a) => a.type === "runner_async_dispatched")).toBe(true);

    // Wait for async image job to settle and trigger onMediaJobSettled
    const jobs = mediaJobManager.listJobs("book-1", { sourceRunId: runId });
    expect(jobs).toHaveLength(1);
    await mediaJobManager.waitForJob(jobs[0]!.id, 5_000);
    await new Promise((r) => setTimeout(r, 80));

    run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("awaiting_approval");
    expect(run.state.currentStepId).toBe("gate-image-review");

    // Verify image candidate contains safe URL and NO base64
    const detailAfterImage = getWorkflowRunDetail(storage, runId)!;
    const imgCand = detailAfterImage.candidates.find((c) => c.stepId === "runner-storyboard-image");
    expect(JSON.stringify(imgCand?.payload)).toContain("/api/books/book-1/media-assets/");
    expect(JSON.stringify(imgCand?.payload)).not.toContain("data:image");

    // 4. Approve gate-image-review with "仅保留静图" → skips video → manifest archive → done
    const finishApprove = approveWorkflowStep({
      storage,
      runId,
      stepId: "gate-image-review",
      expectedRevision: run.state.revision,
      outcome: "仅保留静图",
    });
    expect(finishApprove.ok).toBe(true);
    await driver.driveRun(runId);

    run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("done");
    expect(run.state.steps.find((s) => s.stepId === "runner-image-to-video")?.status).toBe("bypassed");
  });

  it("blocks with clear three-part explanation when user picks video branch without a configured video provider", async () => {
    const { storage, bookRoot, providersStore } = await setupEnv();
    const imageBaseUrl = await startImageServer();
    await upsertMediaProvider(
      {
        id: "oai_img_only",
        name: "Image Only",
        protocol: "openai-image",
        enabled: true,
        baseUrl: imageBaseUrl,
        model: "gpt-image-1",
        capabilities: ["text-to-image"],
        apiKey: "sk-local",
      },
      { store: providersStore },
    );

    const mediaJobManager = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
      providersStore,
      minPollIntervalMs: 15,
    });
    cleanups.push(() => mediaJobManager.dispose());
    const driver = new WorkflowServerDriver({
      storage: () => storage,
      resolveBookRoot: () => bookRoot,
      runnerExecutor: createWorkflowRunnerExecutor({ storage: () => storage, mediaJobManager }),
    });
    mediaJobManager.onSettled(async (ev) => { await driver.onMediaJobSettled(ev); });

    const started = await driver.startAndDrive({
      bookId: "book-1",
      recipeId: "chapter-visual-storyboard",
      chapterNumber: 1,
      narratorId: "narr-video-test",
    });
    const runId = started.report!.runId;
    let run = getWorkflowRun(storage, runId)!;
    approveWorkflowStep({ storage, runId, stepId: "gate-storyboard-review", expectedRevision: run.state.revision, outcome: "确认生图" });
    await driver.driveRun(runId);
    const jobs = mediaJobManager.listJobs("book-1", { sourceRunId: runId });
    await mediaJobManager.waitForJob(jobs[0]!.id, 5_000);
    await new Promise((r) => setTimeout(r, 80));

    run = getWorkflowRun(storage, runId)!;
    approveWorkflowStep({ storage, runId, stepId: "gate-image-review", expectedRevision: run.state.revision, outcome: "生成动态视频" });
    await driver.driveRun(runId);

    run = getWorkflowRun(storage, runId)!;
    expect(run.state.status).toBe("blocked");
    const videoStep = run.state.steps.find((s) => s.stepId === "runner-image-to-video");
    expect(videoStep?.status).toBe("failed");
    expect(videoStep?.note?.what).toContain("视频");
    expect(videoStep?.note?.action).toContain("多模态生图/视频");
  });
});
