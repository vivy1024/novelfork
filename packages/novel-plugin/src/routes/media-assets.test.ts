// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StateManager } from "@vivy1024/novelfork-core";
import { createStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";
import {
  generateMediaAssetId,
  MAX_COVER_UPLOAD_BYTES,
  upsertMediaAssetRecord,
  writeMediaAssetBinary,
  type BookCover,
} from "../engine/media-assets/index.js";
import { writeChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import { MediaJobManager } from "../engine/media-jobs/index.js";
import { createMediaAssetsRouter } from "./media-assets.js";
import type { RouterContext } from "./context.js";

const VALID_MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c,
]);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("media-assets routes (Slice 2A)", () => {
  it("serves video Range requests (206), sets nosniff header, and blocks invalid/traversal assetIds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nf-media-route-"));
    const storage = createStorageDatabase({ databasePath: join(dir, "db.sqlite") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const nowInit = Date.now();
    storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-1', '测试书', ${nowInit}, ${nowInit});`);
    const bookRoot = join(dir, "books", "book-1");
    cleanups.push(async () => {
      storage.close();
      await rm(dir, { recursive: true, force: true });
    });

    const jobManager = new MediaJobManager({
      storage,
      resolveBookRoot: () => bookRoot,
    });
    cleanups.push(() => jobManager.dispose());

    const assetId = generateMediaAssetId();
    const written = await writeMediaAssetBinary(bookRoot, assetId, VALID_MP4, "video");
    const now = Date.now();
    await upsertMediaAssetRecord(bookRoot, {
      assetId,
      bookId: "book-1",
      kind: "video",
      title: "开场动画",
      status: "ready",
      revision: 1,
      prompt: "test video",
      providerId: "wh1",
      protocol: "webhook-async",
      model: "kling",
      fingerprint: "1234567890abcdef",
      fileName: written.fileName,
      mimeType: written.mimeType,
      byteSize: written.byteSize,
      createdAt: now,
      updatedAt: now,
    });

    const ctx = { state: new StateManager(dir) } as unknown as RouterContext;
    const app = createMediaAssetsRouter(ctx, {
      storage,
      resolveBookRoot: () => bookRoot,
      jobManager,
    });

    const fullRes = await app.request(`/api/books/book-1/media-assets/${assetId}/content`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fullRes.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await fullRes.arrayBuffer())).toEqual(VALID_MP4);

    const rangeRes = await app.request(`/api/books/book-1/media-assets/${assetId}/content`, {
      headers: { Range: "bytes=4-11" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 4-11/${VALID_MP4.byteLength}`);
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(VALID_MP4.subarray(4, 12));

    const rehearsalVideo = await app.request(`/api/books/book-1/media-assets/${assetId}/content?rehearsalRevision=1`);
    expect(rehearsalVideo.status).toBe(404);
    expect(await rehearsalVideo.text()).toBe("");
    const badRes = await app.request("/api/books/book-1/media-assets/..%2F..%2Fsecret/content");
    expect(badRes.status).toBe(400);
  });

  it("未预期的 500 错误只返回通用文案，详情（含本机路径）只进日志", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nf-media-route-500-"));
    const storage = createStorageDatabase({ databasePath: join(dir, "db.sqlite") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const jobManager = new MediaJobManager({ storage, resolveBookRoot: () => dir });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(async () => {
      consoleError.mockRestore();
      jobManager.dispose();
      storage.close();
      await rm(dir, { recursive: true, force: true });
    });

    const secretPath = "D:/Users/author/.novelfork/books/book-1/story/media-assets/index.json";
    const ctx = { state: new StateManager(dir) } as unknown as RouterContext;
    const app = createMediaAssetsRouter(ctx, {
      storage,
      resolveBookRoot: () => {
        throw new Error(`EACCES: permission denied, open '${secretPath}'`);
      },
      jobManager,
    });

    const res = await app.request("/api/books/book-1/media-assets");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("EACCES");
    expect(text).not.toContain("author");
    expect(text).not.toContain("/Users/");
    const body = JSON.parse(text) as { code: string; error: string; explanation: { whatHappened: string } };
    expect(body.code).toBe("MEDIA_ASSET_ERROR");
    expect(body.error).toBe("处理媒体资产请求时发生内部错误。");
    expect(consoleError).toHaveBeenCalled();
    expect(String((consoleError.mock.calls[0]?.[1] as Error | undefined)?.message)).toContain("EACCES");
  });
});

function buildPngBytes(width = 800, height = 1200): Uint8Array {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  const view = new DataView(png.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return png;
}

function buildJpegBytes(width = 320, height = 480): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([
    0xff, 0xd8,
    0xff, 0xc0,
    0x00, 0x11,
    0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ], 0);
  return buf;
}

function buildWebpBytes(width = 600, height = 900): Uint8Array {
  const buf = new Uint8Array(30);
  // RIFF....WEBPVP8X
  buf.set([0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 0);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function buildThumbnailDataUrl(width = 320, height = 480): string {
  return `data:image/jpeg;base64,${Buffer.from(buildJpegBytes(width, height)).toString("base64")}`;
}

describe("book cover media-assets adapter routes (A2)", () => {
  async function setupMultiBookFixture() {
    const dir = await mkdtemp(join(tmpdir(), "nf-cover-routes-"));
    const storage = createStorageDatabase({ databasePath: join(dir, "db.sqlite") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
    const now = Date.now();
    storage.sqlite.exec(`
      INSERT INTO book (id, name, created_at, updated_at) VALUES
        ('book-a', '书甲', ${now}, ${now}),
        ('book-b', '书乙', ${now}, ${now});
    `);
    const resolveBookRoot = (bookId: string) => join(dir, "books", bookId);
    const jobManager = new MediaJobManager({ storage, resolveBookRoot });
    cleanups.push(async () => {
      jobManager.dispose();
      storage.close();
      await rm(dir, { recursive: true, force: true });
    });
    const ctx = { state: new StateManager(dir) } as unknown as RouterContext;
    const app = createMediaAssetsRouter(ctx, { storage, resolveBookRoot, jobManager });
    return { dir, storage, jobManager, resolveBookRoot, app };
  }

  it("POST /cover/upload 校验 Content-Type、8MiB 上限与魔数，成功后写入本书媒体资产库", async () => {
    const { app, resolveBookRoot } = await setupMultiBookFixture();

    // PNG、JPEG、WebP 原图均通过魔数校验并进入本书媒体资产库
    for (const [mimeType, payload, expectedWidth] of [
      ["image/png", buildPngBytes(800, 1200), 800],
      ["image/jpeg", buildJpegBytes(640, 960), 640],
      ["image/webp", buildWebpBytes(600, 900), 600],
    ] as const) {
      const res = await app.request("/api/books/book-a/cover/upload", {
        method: "POST",
        headers: { "Content-Type": mimeType },
        body: payload,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { assetId: string };
      expect(body.assetId).toMatch(/^ma_[a-z0-9]+_[a-f0-9]{8}$/u);

      const detailRes = await app.request(`/api/books/book-a/media-assets/${body.assetId}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        asset: { status: string; kind: string; mimeType: string; width?: number; protocol: string; boundEntityRef?: { scope: string; entityId: string } };
      };
      expect(detail.asset).toMatchObject({
        kind: "image",
        status: "ready",
        mimeType,
        width: expectedWidth,
        protocol: "author-upload",
        boundEntityRef: { scope: "free", entityId: "book-cover" },
      });

      const contentRes = await app.request(`/api/books/book-a/media-assets/${body.assetId}/content`);
      expect(contentRes.status).toBe(200);
      expect(new Uint8Array(await contentRes.arrayBuffer())).toEqual(payload);
    }

    const listRes = await app.request("/api/books/book-a/media-assets?kind=image");
    const listBody = (await listRes.json()) as { assets: unknown[] };
    expect(listBody.assets).toHaveLength(3);

    // 拒绝不允许的 Content-Type（如 SVG / JSON）
    const svgMimeRes = await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/svg+xml" },
      body: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    });
    expect(svgMimeRes.status).toBe(415);

    // 拒绝伪装为 image/png 的 SVG / 视频字节与类型混淆
    const fakePngSvg = await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: "<svg><script>alert(1)</script></svg>",
    });
    expect(fakePngSvg.status).toBe(400);

    const fakePngMp4 = await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: VALID_MP4,
    });
    expect(fakePngMp4.status).toBe(400);

    const mismatchMime = await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: buildJpegBytes(320, 480),
    });
    expect(mismatchMime.status).toBe(400);

    // 拒绝超过 8 MiB 的载荷
    const tooLargeBytes = new Uint8Array(MAX_COVER_UPLOAD_BYTES + 1);
    tooLargeBytes.set(buildPngBytes(800, 1200), 0);
    const tooLargeRes = await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: tooLargeBytes,
    });
    expect(tooLargeRes.status).toBe(413);

    // 确认失败请求均未污染媒体资产库（仍为 3 条）
    const afterList = (await (await app.request("/api/books/book-a/media-assets?kind=image")).json()) as { assets: unknown[] };
    expect(afterList.assets).toHaveLength(3);
    await expect(readFile(join(resolveBookRoot("book-a"), "book.json"), "utf8")).rejects.toThrow();
  });

  it("封面应用、GET(含/不含 history)、回退、在用资产防删与 book.json 零缩略图污染", async () => {
    const { app, resolveBookRoot } = await setupMultiBookFixture();
    const bookRootA = resolveBookRoot("book-a");
    await mkdir(bookRootA, { recursive: true });
    await writeFile(join(bookRootA, "book.json"), JSON.stringify({ name: "书甲" }), "utf8");

    // 初始无封面：不带 history 参数不返回 history 字段；带 history=1 返回空数组
    const initPlain = await app.request("/api/books/book-a/cover");
    expect(initPlain.status).toBe(200);
    expect(await initPlain.json()).toEqual({ current: null });

    const initHist = await app.request("/api/books/book-a/cover?history=1");
    expect(initHist.status).toBe(200);
    expect(await initHist.json()).toEqual({ current: null, history: [] });

    const upload1 = (await (await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: buildPngBytes(900, 1350),
    })).json()) as { assetId: string };

    const upload2 = (await (await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/webp" },
      body: buildWebpBytes(600, 900),
    })).json()) as { assetId: string };

    const thumb1 = buildThumbnailDataUrl(320, 480);
    const thumb2 = buildThumbnailDataUrl(240, 360);

    // 首次应用（expectedId: null）
    const putV1Res = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: upload1.assetId,
        thumbnail: thumb1,
        showText: true,
        author: "林深",
        crop: { x: 0, y: 0, width: 900, height: 1350 },
        expectedId: null,
      }),
    });
    expect(putV1Res.status).toBe(200);
    const { current: v1 } = (await putV1Res.json()) as { current: BookCover };
    expect(v1).toMatchObject({
      assetId: upload1.assetId,
      thumbnail: thumb1,
      showText: true,
      author: "林深",
      crop: { x: 0, y: 0, width: 900, height: 1350 },
    });
    expect(v1.id).toMatch(/^cv_[a-z0-9]+_[a-f0-9]{8}$/u);

    // 无 history 参数只返回 current
    const plainAfterV1 = (await (await app.request("/api/books/book-a/cover")).json()) as Record<string, unknown>;
    expect(plainAfterV1).toEqual({ current: v1 });
    expect("history" in plainAfterV1).toBe(false);

    // book.json 未被写入任何缩略图或封面 base64
    expect(await readFile(join(bookRootA, "book.json"), "utf8")).toBe(JSON.stringify({ name: "书甲" }));

    // 应用第二版（expectedId: v1.id）
    const putV2Res = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: upload2.assetId,
        thumbnail: thumb2,
        showText: false,
        author: "林深·改",
        crop: { x: 20, y: 30, width: 560, height: 840 },
        expectedId: v1.id,
      }),
    });
    expect(putV2Res.status).toBe(200);
    const { current: v2 } = (await putV2Res.json()) as { current: BookCover };
    expect(v2.id).not.toBe(v1.id);

    // 当前资产与历史资产均禁止删除，也禁止就地 retry 覆写
    const delCurrent = await app.request(`/api/books/book-a/media-assets/${upload2.assetId}`, { method: "DELETE" });
    expect(delCurrent.status).toBe(409);
    expect((await delCurrent.json()) as { code: string }).toMatchObject({ code: "ASSET_IN_USE" });

    const delHistory = await app.request(`/api/books/book-a/media-assets/${upload1.assetId}`, { method: "DELETE" });
    expect(delHistory.status).toBe(409);
    expect((await delHistory.json()) as { code: string }).toMatchObject({ code: "ASSET_IN_USE" });

    const retryProtected = await app.request(`/api/books/book-a/media-assets/${upload1.assetId}/retry`, { method: "POST" });
    expect(retryProtected.status).toBe(409);

    // 从历史列表中选取 v1 字段通过 PUT 回退，生成新版本 v3，且 v2 仍留在 history 中可恢复
    const histBeforeRollback = (await (await app.request("/api/books/book-a/cover?history=1")).json()) as {
      current: BookCover;
      history: BookCover[];
    };
    expect(histBeforeRollback.history.map((h) => h.id)).toEqual([v2.id, v1.id]);

    const targetFromHistory = histBeforeRollback.history[1]!;
    const rollbackRes = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: targetFromHistory.assetId,
        thumbnail: targetFromHistory.thumbnail,
        showText: targetFromHistory.showText,
        author: targetFromHistory.author,
        crop: targetFromHistory.crop,
        expectedId: v2.id,
      }),
    });
    expect(rollbackRes.status).toBe(200);
    const { current: v3 } = (await rollbackRes.json()) as { current: BookCover };
    expect(v3.id).not.toBe(v1.id);
    expect(v3.id).not.toBe(v2.id);
    expect(v3).toMatchObject({
      assetId: v1.assetId,
      thumbnail: v1.thumbnail,
      showText: true,
      author: "林深",
      crop: v1.crop,
    });

    const histAfterRollback = (await (await app.request("/api/books/book-a/cover?history=1")).json()) as {
      current: BookCover;
      history: BookCover[];
    };
    expect(histAfterRollback.current.id).toBe(v3.id);
    expect(histAfterRollback.history.map((h) => h.id)).toEqual([v3.id, v2.id, v1.id]);
  });

  it("跨书资产拒绝、未就绪或非图片资产拒绝、CAS 并发冲突与 PUT/DELETE 竞争安全", async () => {
    const { app, resolveBookRoot } = await setupMultiBookFixture();
    const thumb = buildThumbnailDataUrl(320, 480);

    // 在 book-b 上传图片资产
    const bookBAsset = (await (await app.request("/api/books/book-b/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: buildPngBytes(800, 1200),
    })).json()) as { assetId: string };

    // book-a 尝试将 book-b 的 assetId 设为封面 → 404 拒绝
    const crossBookCover = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: bookBAsset.assetId,
        thumbnail: thumb,
        showText: true,
        author: "越权者",
        crop: { x: 0, y: 0, width: 800, height: 1200 },
        expectedId: null,
      }),
    });
    expect(crossBookCover.status).toBe(404);

    // 即便索引被异常掺入 bookId='book-b' 的记录，book-a 依然按 bookId 强校验拒绝跨书引用与读取
    const forgedAssetId = generateMediaAssetId();
    const bookARoot = resolveBookRoot("book-a");
    const writtenForged = await writeMediaAssetBinary(bookARoot, forgedAssetId, buildPngBytes(400, 600), "image");
    const ts = Date.now();
    await upsertMediaAssetRecord(bookARoot, {
      assetId: forgedAssetId,
      bookId: "book-b",
      kind: "image",
      title: "掺入异书记录",
      status: "ready",
      revision: 1,
      prompt: "",
      providerId: "author-upload",
      protocol: "author-upload",
      model: "",
      fingerprint: "fedcba9876543210",
      fileName: writtenForged.fileName,
      mimeType: writtenForged.mimeType,
      byteSize: writtenForged.byteSize,
      createdAt: ts,
      updatedAt: ts,
    });
    const forgedCoverRes = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: forgedAssetId,
        thumbnail: thumb,
        showText: true,
        author: "越权者",
        crop: { x: 0, y: 0, width: 400, height: 600 },
        expectedId: null,
      }),
    });
    expect(forgedCoverRes.status).toBe(404);
    expect((await app.request(`/api/books/book-a/media-assets/${forgedAssetId}/content`)).status).toBe(404);
    expect((await app.request("/api/books/book-a/media-assets/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "参考图跨书", prompt: "test", referenceAssetId: bookBAsset.assetId }),
    })).status).toBe(404);

    // 未就绪（running）图片与就绪视频（video）均不得设为封面
    const runningImageId = generateMediaAssetId();
    await upsertMediaAssetRecord(bookARoot, {
      assetId: runningImageId,
      bookId: "book-a",
      kind: "image",
      title: "生成中封面",
      status: "running",
      revision: 1,
      prompt: "cloud",
      providerId: "openai_main",
      protocol: "openai-image",
      model: "gpt-image-1",
      fingerprint: "1111222233334444",
      createdAt: ts,
      updatedAt: ts,
    });
    const runningRes = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: runningImageId,
        thumbnail: thumb,
        showText: true,
        author: "甲",
        crop: { x: 0, y: 0, width: 400, height: 600 },
        expectedId: null,
      }),
    });
    expect(runningRes.status).toBe(400);
    expect((await runningRes.json()) as { code: string }).toMatchObject({ code: "COVER_ASSET_NOT_READY" });

    const videoAssetId = generateMediaAssetId();
    const writtenVideo = await writeMediaAssetBinary(bookARoot, videoAssetId, VALID_MP4, "video");
    await upsertMediaAssetRecord(bookARoot, {
      assetId: videoAssetId,
      bookId: "book-a",
      kind: "video",
      title: "宣传短片",
      status: "ready",
      revision: 1,
      prompt: "video",
      providerId: "wh1",
      protocol: "webhook-async",
      model: "kling",
      fingerprint: "5555666677778888",
      fileName: writtenVideo.fileName,
      mimeType: writtenVideo.mimeType,
      byteSize: writtenVideo.byteSize,
      createdAt: ts,
      updatedAt: ts,
    });
    const videoRes = await app.request("/api/books/book-a/cover", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assetId: videoAssetId,
        thumbnail: thumb,
        showText: true,
        author: "甲",
        crop: { x: 0, y: 0, width: 400, height: 600 },
        expectedId: null,
      }),
    });
    expect(videoRes.status).toBe(400);
    expect((await videoRes.json()) as { code: string }).toMatchObject({ code: "COVER_ASSET_NOT_IMAGE" });

    // 准备合法 book-a 原图测试并发 CAS
    const validAssetA = (await (await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: buildPngBytes(800, 1200),
    })).json()) as { assetId: string };

    const raceAttempts = await Promise.all(
      ["并发作者1", "并发作者2", "并发作者3", "并发作者4"].map((author) =>
        app.request("/api/books/book-a/cover", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            assetId: validAssetA.assetId,
            thumbnail: thumb,
            showText: true,
            author,
            crop: { x: 0, y: 0, width: 800, height: 1200 },
            expectedId: null,
          }),
        }),
      ),
    );
    expect(raceAttempts.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);

    const afterRace = (await (await app.request("/api/books/book-a/cover?history=1")).json()) as {
      current: BookCover;
      history: BookCover[];
    };
    expect(afterRace.history).toHaveLength(1);

    // 并发 PUT /cover 与 DELETE 同一候选资产：绝不产生悬空封面引用
    const raceCandidate = (await (await app.request("/api/books/book-a/cover/upload", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: buildPngBytes(800, 1200),
    })).json()) as { assetId: string };

    const [putRes, delRes] = await Promise.all([
      app.request("/api/books/book-a/cover", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assetId: raceCandidate.assetId,
          thumbnail: thumb,
          showText: false,
          author: "竞争写",
          crop: { x: 0, y: 0, width: 800, height: 1200 },
          expectedId: afterRace.current.id,
        }),
      }),
      app.request(`/api/books/book-a/media-assets/${raceCandidate.assetId}`, { method: "DELETE" }),
    ]);

    if (putRes.status === 200) {
      // PUT 先落锁成功 → DELETE 必须因在用被 409 拦截，原图仍可读
      expect(delRes.status).toBe(409);
      expect((await app.request(`/api/books/book-a/media-assets/${raceCandidate.assetId}/content`)).status).toBe(200);
    } else {
      // DELETE 先落锁成功 → PUT 必须因资产不存在被 404 拦截，生效封面保持上一版
      expect(delRes.status).toBe(200);
      expect(putRes.status).toBe(404);
      const latest = (await (await app.request("/api/books/book-a/cover")).json()) as { current: BookCover };
      expect(latest.current.id).toBe(afterRace.current.id);
    }
  });

  it("GET /cover 仅从只读章节索引汇总真实字数与去重卷章数，缺索引省略且不影响媒体资产接口", async () => {
    const { app, resolveBookRoot } = await setupMultiBookFixture();
    const bookRootA = resolveBookRoot("book-a");
    const bookRootB = resolveBookRoot("book-b");

    // 缺 chapters/index.json 时省略 progress
    const emptyCover = (await (await app.request("/api/books/book-a/cover")).json()) as Record<string, unknown>;
    expect("progress" in emptyCover).toBe(false);

    // 多卷目录去重：2 个卷目录、12 章，不落任何章节正文 .md 文件以证明绝不读正文
    await writeChapterIndex(
      bookRootA,
      Array.from({ length: 12 }, (_, idx) => {
        const num = idx + 1;
        const vol = num <= 6 ? "卷01" : "卷02";
        return {
          number: num,
          title: `第${num}章`,
          fileName: `${vol}/${String(num).padStart(4, "0")}_第${num}章.md`,
          // 创作统计同时计入未标记的旧章节与扫描登记的未入库草稿。
          ...(num === 12 ? { diskRegistrationOnly: true as const } : {}),
          wordCount: 3000,
          updatedAt: "2026-12-01T00:00:00.000Z",
        };
      }),
    );

    const coverWithVolumes = (await (await app.request("/api/books/book-a/cover")).json()) as {
      current: BookCover | null;
      progress?: Record<string, unknown>;
    };
    expect(coverWithVolumes.progress).toEqual({
      wordCount: 36_000,
      volume: "2 卷 · 12 章",
    });
    expect("chapterNumber" in (coverWithVolumes.progress ?? {})).toBe(false);
    expect("chapterTitle" in (coverWithVolumes.progress ?? {})).toBe(false);

    // 扁平无卷目录章节：展示“共 N 章”
    await writeChapterIndex(
      bookRootB,
      Array.from({ length: 5 }, (_, idx) => {
        const num = idx + 1;
        return {
          number: num,
          title: `篇${num}`,
          fileName: `${String(num).padStart(4, "0")}_篇${num}.md`,
          wordCount: 2500,
          updatedAt: "2026-12-01T00:00:00.000Z",
        };
      }),
    );
    const coverFlat = (await (await app.request("/api/books/book-b/cover?history=1")).json()) as {
      current: BookCover | null;
      history: BookCover[];
      progress?: Record<string, unknown>;
    };
    expect(coverFlat).toEqual({
      current: null,
      history: [],
      progress: {
        wordCount: 12_500,
        volume: "共 5 章",
      },
    });

    // 损坏的 chapters/index.json 在 readOnly 模式下既不改名留底，也不阻塞封面加载，仅省略 progress
    const corruptBookRoot = resolveBookRoot("book-corrupt");
    await mkdir(join(corruptBookRoot, "chapters"), { recursive: true });
    await writeFile(join(corruptBookRoot, "chapters", "index.json"), "{not-valid-json", "utf8");
    const corruptCover = await app.request("/api/books/book-corrupt/cover");
    expect(corruptCover.status).toBe(200);
    expect(await corruptCover.json()).toEqual({ current: null });
    expect(await readFile(join(corruptBookRoot, "chapters", "index.json"), "utf8")).toBe("{not-valid-json");
  });
});
