import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  deleteMediaAsset,
  detectMediaFormat,
  generateMediaAssetId,
  getMediaAssetRecord,
  listMediaAssets,
  MediaAssetError,
  readMediaAssetContent,
  toToolSafeAssetReceipt,
  upsertMediaAssetRecord,
  writeMediaAssetBinary,
} from "./store.js";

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
});
