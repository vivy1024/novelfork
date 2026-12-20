import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyBookCover,
  deleteMediaAsset,
  detectMediaFormat,
  generateMediaAssetId,
  getBookCover,
  getMediaAssetRecord,
  inspectCoverRasterImage,
  listMediaAssets,
  MAX_COVER_HISTORY_ITEMS,
  MediaAssetError,
  readMediaAssetContent,
  toToolSafeAssetReceipt,
  uploadBookCoverOriginalAsset,
  upsertMediaAssetRecord,
  validateCoverThumbnailDataUrl,
  writeMediaAssetBinary,
} from "./index.js";

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
]);
const SVG_PAYLOAD = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const tempDirs: string[] = [];
async function makeBookRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nf-media-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("media-assets store (Slice 2A)", () => {
  it("recognizes valid PNG/MP4 magic numbers and rejects SVG/HTML payloads", () => {
    expect(detectMediaFormat(VALID_PNG)).toEqual({ ext: "png", mimeType: "image/png", category: "image" });
    expect(detectMediaFormat(VALID_MP4)).toEqual({ ext: "mp4", mimeType: "video/mp4", category: "video" });
    expect(detectMediaFormat(SVG_PAYLOAD)).toBeNull();
  });

  it("writes verified binary assets, blocks SVG & kind mismatch & path traversal, and produces base64-free receipts", async () => {
    const bookRoot = await makeBookRoot();
    const assetId = generateMediaAssetId();

    await expect(writeMediaAssetBinary(bookRoot, assetId, SVG_PAYLOAD, "image")).rejects.toThrow(MediaAssetError);
    await expect(writeMediaAssetBinary(bookRoot, assetId, VALID_MP4, "image")).rejects.toThrow(MediaAssetError);
    await expect(writeMediaAssetBinary(bookRoot, "../evil", VALID_PNG, "image")).rejects.toThrow(MediaAssetError);

    const written = await writeMediaAssetBinary(bookRoot, assetId, VALID_PNG, "image");
    expect(written.fileName).toBe(`${assetId}.png`);
    expect(written.mimeType).toBe("image/png");

    const now = Date.now();
    await upsertMediaAssetRecord(bookRoot, {
      assetId,
      bookId: "book-1",
      kind: "image",
      title: "霜月城鸟瞰",
      status: "ready",
      revision: 1,
      prompt: "水墨古风边城",
      providerId: "openai_main",
      protocol: "openai-image",
      model: "gpt-image-1",
      fingerprint: "abcdef0123456789",
      boundEntityRef: { scope: "world-map-layer", entityId: "root" },
      fileName: written.fileName,
      mimeType: written.mimeType,
      byteSize: written.byteSize,
      createdAt: now,
      updatedAt: now,
    });

    const content = await readMediaAssetContent(bookRoot, assetId);
    expect(content.byteSize).toBe(VALID_PNG.byteLength);
    expect(new Uint8Array(content.bytes)).toEqual(VALID_PNG);

    const receipt = toToolSafeAssetReceipt(content.record, "book-1");
    expect(receipt.url).toBe(`/api/books/book-1/media-assets/${assetId}/content`);
    expect(JSON.stringify(receipt)).not.toContain("data:image");
    expect(JSON.stringify(receipt)).not.toContain(bookRoot);

    expect(await listMediaAssets(bookRoot, { scope: "world-map-layer", entityId: "root" })).toHaveLength(1);
    expect(await deleteMediaAsset(bookRoot, assetId)).toBe(true);
    expect(await getMediaAssetRecord(bookRoot, assetId)).toBeNull();
  });

  it("validates cover raster headers, JPEG thumbnails, bounded history, and atomic cover asset protection", async () => {
    const bookRoot = await makeBookRoot();

    // 构造带 SOF0 尺寸头的合法 JPEG 缩略图（320×480）与超尺寸缩略图（321×480）
    function makeJpegBytes(width: number, height: number, extraPadding = 0): Uint8Array {
      const buf = new Uint8Array(24 + extraPadding);
      buf.set([
        0xff, 0xd8, // SOI
        0xff, 0xc0, // SOF0
        0x00, 0x11, // length = 17
        0x08, // precision
        (height >> 8) & 0xff, height & 0xff,
        (width >> 8) & 0xff, width & 0xff,
        0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
      ], 0);
      buf[buf.length - 2] = 0xff;
      buf[buf.length - 1] = 0xd9;
      return buf;
    }

    const validThumb = `data:image/jpeg;base64,${Buffer.from(makeJpegBytes(320, 480)).toString("base64")}`;
    expect(validateCoverThumbnailDataUrl(validThumb)).toBe(validThumb);

    // 超过 320×480 拒绝
    const wideThumb = `data:image/jpeg;base64,${Buffer.from(makeJpegBytes(321, 480)).toString("base64")}`;
    expect(() => validateCoverThumbnailDataUrl(wideThumb)).toThrow(MediaAssetError);

    // 超过 180 KiB 拒绝
    const hugeThumb = `data:image/jpeg;base64,${Buffer.from(makeJpegBytes(200, 300, 185 * 1024)).toString("base64")}`;
    expect(() => validateCoverThumbnailDataUrl(hugeThumb)).toThrow(MediaAssetError);

    // 伪装 JPEG dataURL 包裹 SVG 字节拒绝
    const fakeSvgThumb = `data:image/jpeg;base64,${Buffer.from(SVG_PAYLOAD).toString("base64")}`;
    expect(() => validateCoverThumbnailDataUrl(fakeSvgThumb)).toThrow(MediaAssetError);

    // PNG 带 IHDR 尺寸解析
    const pngBytes = new Uint8Array(24);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
    const view = new DataView(pngBytes.buffer);
    view.setUint32(16, 800, false);
    view.setUint32(20, 1200, false);
    expect(inspectCoverRasterImage(pngBytes)).toEqual({ ext: "png", mimeType: "image/png", width: 800, height: 1200 });

    const uploadedFirst = await uploadBookCoverOriginalAsset({
      bookRoot,
      bookId: "book-1",
      contentType: "image/png",
      bytes: pngBytes,
    });
    const uploadedSecond = await uploadBookCoverOriginalAsset({
      bookRoot,
      bookId: "book-1",
      contentType: "image/jpeg",
      bytes: makeJpegBytes(600, 900),
    });

    // 应用首版并验证 book.json 从未被创建或塞入缩略图
    const v1 = await applyBookCover({
      bookRoot,
      bookId: "book-1",
      body: {
        assetId: uploadedFirst.assetId,
        thumbnail: validThumb,
        showText: true,
        author: "苏晚",
        crop: { x: 0, y: 0, width: 800, height: 1200 },
        expectedId: null,
      },
    });
    await expect(readFile(join(bookRoot, "book.json"), "utf8")).rejects.toThrow();

    // 当前生效资产禁止删除
    await expect(deleteMediaAsset(bookRoot, uploadedFirst.assetId)).rejects.toMatchObject({ code: "ASSET_IN_USE" });

    // 应用第二版后，第一版退入历史，仍禁止删除；且继续推进超过 MAX_COVER_HISTORY_ITEMS 后，滑出窗口的孤儿资产可正常清理
    let expectedId: string | null = v1.current.id;
    for (let i = 0; i < MAX_COVER_HISTORY_ITEMS; i += 1) {
      const next = await applyBookCover({
        bookRoot,
        bookId: "book-1",
        body: {
          assetId: uploadedSecond.assetId,
          thumbnail: validThumb,
          showText: false,
          author: `作者-${i}`,
          crop: { x: 10, y: 10, width: 400, height: 600 },
          expectedId,
        },
      });
      expectedId = next.current.id;
      if (i === 0) {
        // 仍在有界历史内的首版资产禁止删除
        await expect(deleteMediaAsset(bookRoot, uploadedFirst.assetId)).rejects.toMatchObject({ code: "ASSET_IN_USE" });
      }
    }

    const withHistory = await getBookCover(bookRoot, { includeHistory: true });
    expect("history" in withHistory && withHistory.history).toHaveLength(MAX_COVER_HISTORY_ITEMS);
    // 滑出 MAX_COVER_HISTORY_ITEMS 窗口且不再被引用的旧资产现可安全删除
    expect(await deleteMediaAsset(bookRoot, uploadedFirst.assetId)).toBe(true);
    // 当前及保留历史引用的资产仍受保护
    await expect(deleteMediaAsset(bookRoot, uploadedSecond.assetId)).rejects.toMatchObject({ code: "ASSET_IN_USE" });
  });
});
