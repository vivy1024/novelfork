// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { upsertMediaProvider, type MediaProvidersStore } from "../engine/media-providers/index.js";
import { MediaJobManager, setSharedMediaJobManager } from "../engine/media-jobs/index.js";
import { createEmptyWorldMap, saveWorldMap, loadWorldMap } from "../engine/world-map/index.js";
import { handleJingweiRead } from "./jingwei-read-unified.js";
import { clearMediaManageTurnDedupForTest, handleMediaManage } from "./media-manage-handler.js";
import { clearCartographyPlanTokensForTest, handleWorldMapWrite } from "./world-map-write-handler.js";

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

function assertNoBase64Recursive(value: unknown, path = "$"): void {
  if (typeof value === "string") {
    expect(value, `base64 found at ${path}`).not.toMatch(/data:image\/[a-z]+;base64,/iu);
    expect(value, `long base64 string found at ${path}`).not.toMatch(/^[A-Za-z0-9+/]{256,}={0,2}$/u);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoBase64Recursive(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoBase64Recursive(v, `${path}.${k}`);
    }
  }
}

async function setupEnv(): Promise<{ storage: StorageDatabase; bookRoot: string; providersStore: MediaProvidersStore }> {
  const dir = await mkdtemp(join(tmpdir(), "nf-media-manage-"));
  const bookRoot = join(dir, "book-1");
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = Date.now();
  storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${now}, ${now});`);

  const map = createEmptyWorldMap();
  map.locations.push(
    { id: "loc-city", name: "霜月城", kind: "capital", x: 500, y: 400 },
    { id: "loc-hall", name: "议事大殿", kind: "landmark", x: 300, y: 200, parentLocationId: "loc-city", relativePin: { x: 0.3, y: 0.2 } },
    { id: "loc-tower", name: "观星塔", kind: "landmark", x: 700, y: 500, parentLocationId: "loc-city", relativePin: { x: 0.7, y: 0.5 } },
    { id: "loc-other", name: "北境雪原", kind: "wilderness", x: 900, y: 150 },
  );
  await saveWorldMap(bookRoot, { map });

  cleanups.push(async () => {
    clearCartographyPlanTokensForTest();
    clearMediaManageTurnDedupForTest();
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

describe("Slice 2C: cartography closed-loop + media.manage security guards", () => {
  it("runs read_scope → propose_cartography_plan → media.manage(generate) → save_map_version with zero base64 & uncertain recognitions", async () => {
    const { storage, bookRoot, providersStore } = await setupEnv();
    const baseUrl = await startImageServer();
    await upsertMediaProvider(
      {
        id: "oai_map",
        name: "Map Image Gen",
        protocol: "openai-image",
        enabled: true,
        baseUrl,
        model: "gpt-image-1",
        capabilities: ["text-to-image"],
        apiKey: "sk-map",
      },
      { store: providersStore },
    );

    // 1. read_scope marks untrusted: true
    const scopeRead = await handleJingweiRead({
      bookId: "book-1",
      bookRoot,
      scope: "spatial",
      spatialAction: "read_scope",
      scopeLocationId: "loc-city",
    });
    expect(scopeRead.ok).toBe(true);
    if (scopeRead.ok && "untrusted" in scopeRead.data) {
      expect(scopeRead.data.untrusted).toBe(true);
    }

    // 2. Unauthorized location ID in propose_cartography_plan is rejected
    const badPlan = await handleWorldMapWrite(
      {
        bookId: "book-1",
        mapAction: "propose_cartography_plan",
        scopeLocationId: "loc-city",
        includeLocationIds: ["loc-hall", "loc-other"],
        reason: "尝试越权纳入顶层地点",
      },
      { bookRoot, storage },
    );
    expect(badPlan.ok).toBe(false);
    if (!badPlan.ok) expect(badPlan.error).toBe("unauthorized-location-ids");

    // 3. Valid plan issues 15-minute one-time planToken
    const goodPlan = await handleWorldMapWrite(
      {
        bookId: "book-1",
        mapAction: "propose_cartography_plan",
        scopeLocationId: "loc-city",
        includeLocationIds: ["loc-hall", "loc-tower"],
        style: "宋代青绿山水手绘舆图",
        reason: "为霜月城子图生成初版手绘底图",
      },
      { bookRoot, storage },
    );
    expect(goodPlan.ok).toBe(true);
    const planToken = goodPlan.ok ? goodPlan.data.cartographyPlan?.planToken : undefined;
    expect(planToken).toBeTruthy();

    // 4. Forged planToken is rejected
    const forged = await handleMediaManage(
      {
        action: "generate",
        title: "伪造令牌测试",
        prompt: "map",
        planToken: "carto_forged_12345",
      },
      { bookId: "book-1", bookRoot, storage, providersStore },
    );
    expect(forged.ok).toBe(false);
    if (!forged.ok) expect(forged.error).toBe("INVALID_PLAN_TOKEN");

    // 5. Real generation succeeds, returns zero base64, and marks visualVerificationPerformed=false
    const gen = await handleMediaManage(
      {
        action: "generate",
        title: "霜月城手绘舆图",
        prompt: "ignored by plan",
        planToken,
      },
      { bookId: "book-1", bookRoot, storage, providersStore, dedupScope: "book-1:narr-1" },
    );
    expect(gen.ok).toBe(true);
    assertNoBase64Recursive(gen);
    const assetId = (gen.data?.asset as { assetId?: string })?.assetId;
    expect(assetId).toMatch(/^ma_/);
    expect(gen.data?.visualVerificationPerformed).toBe(false);

    // 6. Save map version updates layers[loc-city] and creates uncertain recognitions
    const saved = await handleWorldMapWrite(
      {
        bookId: "book-1",
        mapAction: "save_map_version",
        scopeLocationId: "loc-city",
        includeLocationIds: ["loc-hall", "loc-tower"],
        assetId,
        label: "霜月城 v1",
        base_revision: goodPlan.ok ? goodPlan.data.revision as number : 0,
        reason: "作者确认采用生成的舆图底图",
      },
      { bookRoot, storage },
    );
    expect(saved.ok).toBe(true);
    const reloaded = await loadWorldMap(bookRoot);
    const layer = reloaded.map.layers?.["loc-city"];
    expect(layer?.versions).toHaveLength(1);
    expect(layer?.activeVersionId).toBe(layer?.versions[0]?.versionId);
    expect(layer?.versions[0]?.recognitions.map((r) => r.status)).toEqual(["uncertain", "uncertain"]);
    // Relative pins stay intact
    expect(reloaded.map.locations.find((l) => l.id === "loc-hall")?.relativePin).toEqual({ x: 0.3, y: 0.2 });
  });

  it("rejects base64 inputs, enforces single-turn dedup, and persists failed asset cards when unconfigured", async () => {
    const { storage, bookRoot, providersStore } = await setupEnv();

    const base64Attempt = await handleMediaManage(
      {
        action: "generate",
        title: "非法载荷",
        prompt: `draw this: data:image/png;base64,${"A".repeat(400)}`,
      },
      { bookId: "book-1", bookRoot, storage, providersStore },
    );
    expect(base64Attempt.ok).toBe(false);
    if (!base64Attempt.ok) expect(base64Attempt.error).toBe("base64-payload-rejected");

    // Unconfigured provider still persists a failed asset card for UI retry
    const failed = await handleMediaManage(
      {
        action: "generate",
        title: "主角立绘",
        prompt: "玄衣剑客半身立绘",
        boundEntityRef: { scope: "character", entityId: "char-1" },
      },
      { bookId: "book-1", bookRoot, storage, providersStore },
    );
    expect(failed.ok).toBe(false);
    expect((failed.data?.asset as { status?: string })?.status).toBe("failed");

    // Same-turn dedup: identical args reuse, different args blocked
    const baseUrl = await startImageServer();
    await upsertMediaProvider(
      {
        id: "oai_char",
        name: "Char Gen",
        protocol: "openai-image",
        enabled: true,
        baseUrl,
        model: "gpt-image-1",
        capabilities: ["text-to-image"],
        apiKey: "sk-char",
      },
      { store: providersStore },
    );

    const first = await handleMediaManage(
      { action: "generate", title: "林舟立绘", prompt: "黑衣少年持断刀" },
      { bookId: "book-1", bookRoot, storage, providersStore, dedupScope: "book-1:narr-1" },
    );
    expect(first.ok).toBe(true);
    const firstAssetId = (first.data?.asset as { assetId?: string })?.assetId;

    // 同参数指纹：幂等复用，不重复计费
    const same = await handleMediaManage(
      { action: "generate", title: "林舟立绘", prompt: "黑衣少年持断刀" },
      { bookId: "book-1", bookRoot, storage, providersStore, dedupScope: "book-1:narr-1" },
    );
    expect(same.ok).toBe(true);
    expect(same.data?.dedupReused).toBe(true);
    expect((same.data?.asset as { assetId?: string })?.assetId).toBe(firstAssetId);

    // 不同参数：同一会话内照常放行（不再按会话一刀切拦截）
    const different = await handleMediaManage(
      { action: "generate", title: "换一张", prompt: "白衣仙子御剑" },
      { bookId: "book-1", bookRoot, storage, providersStore, dedupScope: "book-1:narr-1" },
    );
    expect(different.ok).toBe(true);
    expect(different.data?.dedupReused).toBeUndefined();
    expect((different.data?.asset as { assetId?: string })?.assetId).not.toBe(firstAssetId);

    // 仅改 seed 也算不同参数
    const reseeded = await handleMediaManage(
      { action: "generate", title: "林舟立绘", prompt: "黑衣少年持断刀", seed: 42 },
      { bookId: "book-1", bookRoot, storage, providersStore, dedupScope: "book-1:narr-1" },
    );
    expect(reseeded.ok).toBe(true);
    expect(reseeded.data?.dedupReused).toBeUndefined();
  });

  it("tool path hands jobs to the shared manager and never aborts in-flight jobs after returning", async () => {
    const { storage, bookRoot, providersStore } = await setupEnv();
    // 慢速同步 Provider：工具不等完成就返回（waitForCompletion=false），任务必须在返回后继续执行。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const srv: Server = createServer((_req, res) => {
      void gate.then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString("base64") }] }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { release(); srv.close(() => resolve()); }));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    await upsertMediaProvider(
      {
        id: "oai_slow", name: "Slow", protocol: "openai-image", enabled: true,
        baseUrl: `http://127.0.0.1:${addr.port}`, model: "gpt-image-1", capabilities: ["text-to-image"], apiKey: "sk-slow",
      },
      { store: providersStore },
    );

    const shared = new MediaJobManager({ storage, resolveBookRoot: () => bookRoot, providersStore });
    setSharedMediaJobManager(shared);
    cleanups.push(() => { setSharedMediaJobManager(null); shared.dispose(); });

    const result = await handleMediaManage(
      { action: "generate", title: "慢图", prompt: "远山", waitForCompletion: false },
      { bookId: "book-1", bookRoot, storage, providersStore },
    );
    expect(result.ok).toBe(true);
    const jobId = (result.data?.job as { id?: string })?.id;
    expect(jobId).toBeTruthy();
    // 任务属于共享管理器，工具返回后仍在执行
    expect(shared.getJob(jobId!)?.status).toBe("running");
    expect(shared.activeJobCount).toBe(1);

    release();
    const final = await shared.waitForJob(jobId!, 5_000);
    expect(final?.status).toBe("succeeded");
  });
});
