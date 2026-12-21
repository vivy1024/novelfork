// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Compression, FileSource, PMTiles, TileType } from "pmtiles";
import { describe, expect, it } from "vitest";
import manifest from "./world-xian.json";

const content = new Uint8Array(readFileSync(new URL(manifest.file, import.meta.url)));
const archive = new PMTiles(new FileSource(new File([content], manifest.file)));

describe("西安市区离线包", () => {
  it("随包清单、字节数、来源、署名与内嵌元数据一致", async () => {
    const { bytes, sha256, ...metadata } = manifest;
    expect(content.length).toBe(bytes);
    expect(bytes).toBeLessThanOrEqual(3 * 1024 * 1024);
    expect(createHash("sha256").update(content).digest("hex")).toBe(sha256);
    expect(await archive.getMetadata()).toEqual(metadata);
    expect(metadata.attribution).toContain("© OpenStreetMap contributors");
    expect(metadata.licenses.osm.license).toBe("ODbL-1.0");
    for (const item of Object.values(metadata.sources)) {
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(item.url).toMatch(/^https:\/\/(naturalearth\.s3\.amazonaws\.com|download\.geofabrik\.de)\/.+\.zip$/);
      expect(metadata.licenses).toHaveProperty(item.license);
    }
  });

  it("用本地 FileSource 分段读取全球、样区和街道，样区外无街道瓦片", async () => {
    const { minzoom, maxzoom, city } = manifest;
    expect(await archive.getHeader()).toMatchObject({
      specVersion: 3, tileType: TileType.Mvt, tileCompression: Compression.Gzip,
      minZoom: minzoom, maxZoom: maxzoom, centerZoom: city.zoom,
      centerLon: city.center[0], centerLat: city.center[1],
    });
    for (const [z, x, y] of [[0, 0, 0], [7, 102, 51], [12, 3287, 1632], [14, 13150, 6530]]) {
      const tile = await archive.getZxy(z, x, y);
      expect(tile?.data.byteLength).toBeGreaterThan(0);
    }
    expect(await archive.getZxy(14, 0, 0)).toBeUndefined();
  });
});
