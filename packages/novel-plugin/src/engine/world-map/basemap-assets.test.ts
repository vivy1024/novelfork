import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  deleteWorldMapBasemapAsset,
  readWorldMapBasemapAsset,
  saveWorldMapBasemapAsset,
} from "./basemap-assets.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("basemap-assets 自定义底图安全存取", () => {
  it("通过合法 PNG 魔数并能读写删除；拒绝 SVG、伪造图片、超体积与路径穿越", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nf-basemap-"));
    tempDirs.push(dir);

    // 构造合法 PNG 头 + IHDR（width=1200, height=800）
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const dv = new DataView(png.buffer);
    dv.setUint32(16, 1200, false);
    dv.setUint32(20, 800, false);

    const saved = await saveWorldMapBasemapAsset(dir, { bytes: png });
    expect(saved.fileName.endsWith(".png")).toBe(true);
    expect(saved.width).toBe(1200);
    expect(saved.height).toBe(800);

    const loaded = await readWorldMapBasemapAsset(dir, saved.fileName);
    expect(loaded.mimeType).toBe("image/png");
    expect(loaded.bytes.byteLength).toBe(32);

    expect(await deleteWorldMapBasemapAsset(dir, saved.fileName)).toBe(true);

    // 拒绝 SVG XSS
    const svg = new TextEncoder().encode("<svg onload='alert(1)'></svg>");
    await expect(saveWorldMapBasemapAsset(dir, { bytes: svg })).rejects.toThrow(/不支持的底图格式/);

    // 拒绝超 8 MiB
    const huge = new Uint8Array(8 * 1024 * 1024 + 16);
    huge.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    await expect(saveWorldMapBasemapAsset(dir, { bytes: huge })).rejects.toThrow(/8 MiB/);

    // 拒绝路径穿越
    await expect(readWorldMapBasemapAsset(dir, "../world-map.json")).rejects.toThrow(/不合法/);
    await expect(readWorldMapBasemapAsset(dir, "evil.svg")).rejects.toThrow(/不合法/);
  });
});
