// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StateManager } from "@vivy1024/novelfork-core";
import { createStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";
import {
  generateMediaAssetId,
  upsertMediaAssetRecord,
  writeMediaAssetBinary,
} from "../engine/media-assets/index.js";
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
