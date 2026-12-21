// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { bytesToHeader, Compression, PMTiles, tileIdToZxy, TileType, zxyToTileId, type Source } from "pmtiles";
import { describe, expect, it } from "vitest";
import { streetTileCount, type StreetBounds } from "./street-contract.js";
import { planStreetExtract } from "./street-extract.js";
import { MAX_STREET_RANGE, StreetError } from "./street-source.js";

const xian = new Uint8Array(readFileSync(new URL("./offline-data/world-xian.pmtiles", import.meta.url)));
const city: StreetBounds = [108.84, 34.18, 109.04, 34.34];
const world: StreetBounds = [-180, -85.051128, 180, 85.051128];
const signal = new AbortController().signal;

function memory(bytes: Uint8Array) {
  const calls: [number, number][] = [];
  const source: Source = {
    getKey: () => "memory",
    async getBytes(offset, length, abort) {
      abort?.throwIfAborted();
      if (offset < 0 || offset >= bytes.length || length <= 0 || length > MAX_STREET_RANGE) throw new Error("越界读取");
      calls.push([offset, length]);
      return { data: bytes.slice(offset, offset + length).buffer };
    },
  };
  return { source, calls };
}

async function collect(chunks: AsyncIterable<Uint8Array>) {
  const parts = [];
  for await (const part of chunks) parts.push(part);
  return new Uint8Array(Buffer.concat(parts));
}
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// 小型独立夹具：按 v3 字段顺序直接给出四列数值，不调用生产侧目录编码器。
function directory(values: number[]) {
  const bytes: number[] = [];
  for (let value of values) {
    while (value > 127) {
      bytes.push(128 + value % 128);
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  }
  return new Uint8Array(gzipSync(Uint8Array.from(bytes)));
}

function fixture(root: Uint8Array, data: Uint8Array, leaves = new Uint8Array(), dataLength = data.length, leafLength = leaves.length) {
  const header = new Uint8Array(127), view = new DataView(header.buffer);
  header.set(new TextEncoder().encode("PMTiles\x03"));
  const meta = new Uint8Array(gzipSync(JSON.stringify({ vector_layers: [] })));
  const metaStart = header.length + root.length, leafStart = metaStart + meta.length;
  [127, root.length, metaStart, meta.length, leafStart, leafLength, leafStart + leafLength, dataLength]
    .forEach((n, i) => view.setBigUint64(8 + 8 * i, BigInt(n), true));
  header.set([1, Compression.Gzip, Compression.None, TileType.Mvt, 7, 7], 96);
  const bytes = new Uint8Array(Buffer.concat([header, root, meta, leaves, data]));
  return { ...memory(bytes), leafStart, dataStart: leafStart + leafLength };
}

const first = (4 ** 7 - 1) / 3;
const repeated = (n: number, value: number) => Array<number>(n).fill(value);

describe("Protomaps 区域裁包", () => {
  it("裁切内置真实 MVT：保留压缩、图层、署名和选区内原瓦片，排除低级别和范围外瓦片", async () => {
    const { source, calls } = memory(xian);
    const bounds: StreetBounds = [108.91, 34.22, 108.97, 34.3];
    const plan = await planStreetExtract(source, bounds, 14, signal);
    const tileStart = bytesToHeader(xian.buffer).tileDataOffset;
    expect(calls.every(([offset, length]) => offset + length <= tileStart)).toBe(true);
    const output = await collect(plan.chunks(0));
    expect(output.byteLength).toBe(plan.bytes);
    const pm = new PMTiles(memory(output).source);
    const original = new PMTiles(memory(xian).source);
    const header = await pm.getHeader();
    expect(header).toMatchObject({ specVersion: 3, tileType: TileType.Mvt, tileCompression: Compression.Gzip,
      minZoom: 7, maxZoom: 14, minLon: bounds[0], minLat: bounds[1], maxLon: bounds[2], maxLat: bounds[3] });
    expect(await pm.getMetadata()).toEqual(await original.getMetadata());
    expect(calls.filter(([offset]) => offset >= tileStart).length).toBeLessThan(header.numTileContents);
    for (const [z, x, y] of [[7, 102, 51], [12, 3287, 1632], [14, 13150, 6530]]) {
      const tile = await original.getZxy(z, x, y);
      expect(tile?.data.byteLength).toBeGreaterThan(0);
      expect((await pm.getZxy(z, x, y))?.data).toEqual(tile!.data);
    }
    expect(await original.getZxy(6, 51, 25)).toBeDefined();
    expect(await pm.getZxy(6, 51, 25)).toBeUndefined();
    expect(await original.getZxy(14, 13153, 6530)).toBeDefined();
    expect(await pm.getZxy(14, 13153, 6530)).toBeUndefined();
  });

  it("重建计划的 SHA-256 一致；从头、索引中间、瓦片中间、末尾续传都不回读旧块", async () => {
    const { source, calls } = memory(xian);
    const initial = await planStreetExtract(source, city, 14, signal);
    calls.length = 0;
    const all = await collect(initial.chunks(0));
    const { tileDataOffset, tileDataLength } = bytesToHeader(all.buffer);
    expect(calls).toHaveLength(1);
    const [[start]] = calls;
    const retry = await planStreetExtract(source, city, 14, signal);
    for (const pos of [0, 80, tileDataOffset, tileDataOffset + 123, all.length - 1, all.length]) {
      calls.length = 0;
      const suffix = await collect(retry.chunks(pos));
      expect(suffix.length).toBe(retry.bytes - pos);
      expect(sha(new Uint8Array(Buffer.concat([all.subarray(0, pos), suffix])))).toBe(sha(all));
      const skipped = Math.max(0, pos - tileDataOffset);
      expect(calls).toEqual(pos === all.length ? [] : [[start + skipped, tileDataLength! - skipped]]);
    }
    await expect(collect(retry.chunks(all.length + 1))).rejects.toThrow(StreetError);
  });

  it("只拼读南半球对应的两个连续叶目录；8192 张瓦片一次取回并生成可回读的二级索引", async () => {
    const n = 4096;
    const leaves = Array.from({ length: 4 }, (_, i) => directory([n, first + n * i, ...repeated(n - 1, 1),
      ...repeated(n, 1), ...repeated(n, 1), n * i + 1, ...repeated(n - 1, 0)]));
    const root = directory([4, first, n, n, n, 0, 0, 0, 0, ...leaves.map((leaf) => leaf.length), 1, 0, 0, 0]);
    const data = Uint8Array.from({ length: 4 * n }, (_, i) => i % 251);
    const { source, calls, leafStart, dataStart } = fixture(root, data, new Uint8Array(Buffer.concat(leaves)));
    const plan = await planStreetExtract(source, [-180, -85.051128, 180, 0], 7, signal);
    expect(calls.filter(([offset]) => offset >= leafStart)).toEqual([[leafStart + leaves[0].length, leaves[1].length + leaves[2].length]]);
    calls.length = 0;
    const output = await collect(plan.chunks(0));
    expect(calls).toEqual([[dataStart + n, 2 * n]]);
    const pm = new PMTiles(memory(output).source);
    const header = await pm.getHeader();
    expect(header.leafDirectoryLength).toBeGreaterThan(0);
    expect(header.rootDirectoryOffset + header.rootDirectoryLength).toBeLessThanOrEqual(16 * 1024);
    expect(header.numTileContents).toBe(8192);
    for (const x of [7, 106]) {
      const tile = await pm.getZxy(7, x, 88);
      expect(new Uint8Array(tile!.data)[0]).toBe(data[zxyToTileId(7, x, 88) - first]);
    }
    expect(await pm.getZxy(7, 7, 12)).toBeUndefined();
  });

  it("跨选区的长重复段按 Hilbert 交集切开，输出只存一份原内容", async () => {
    const { source } = fixture(directory([1, first, 4 ** 7, 1, 1]), Uint8Array.of(42));
    const bounds: StreetBounds = [-20, -20, 20, 20];
    const plan = await planStreetExtract(source, bounds, 7, signal);
    const pm = new PMTiles(memory(await collect(plan.chunks(0))).source);
    expect(await pm.getHeader()).toMatchObject({ numAddressedTiles: streetTileCount({ bounds, maxZoom: 7 }), numTileContents: 1 });
    for (const x of [56, 64, 71]) expect(await pm.getZxy(7, x, 64)).toBeDefined();
    for (const x of [55, 72]) expect(await pm.getZxy(7, x, 64)).toBeUndefined();
  });

  it("大于 4 GiB 的源偏移可以去重并跨空隙拼读，续传只计算实际输出的字节", async () => {
    const base = 2 ** 37;
    const root = directory([4, first, 1, 1, 1, 1, 1, 1, 1, 8, 8, 8, 8, base + 11, base + 1, base + 11, base + 51]);
    const data = Uint8Array.from({ length: 58 }, (_, i) => i);
    const { source, dataStart } = fixture(root, data, new Uint8Array(), base + data.length);
    const requests: [number, number][] = [];
    const plan = await planStreetExtract({ ...source, async getBytes(offset, length, abort) {
      if (offset >= dataStart) requests.push([offset - dataStart - base, length]);
      return source.getBytes(offset >= dataStart ? offset - base : offset, length, abort);
    } }, world, 7, signal);
    const output = await collect(plan.chunks(0));
    expect(requests).toEqual([[0, 18], [50, 8]]);
    const pm = new PMTiles(memory(output).source);
    const header = await pm.getHeader();
    expect(header).toMatchObject({ numAddressedTiles: 4, numTileContents: 3, tileDataLength: 24 });
    for (const [i, offset] of [10, 0, 10, 50].entries()) {
      const tile = await pm.getZxy(...tileIdToZxy(first + i));
      expect(new Uint8Array(tile!.data)).toEqual(data.subarray(offset, offset + 8));
    }
    for (const [skip, offset] of [[7, 7], [8, 10], [9, 11], [16, 50], [19, 53]]) {
      requests.length = 0;
      const pos = header.tileDataOffset + skip;
      expect(await collect(plan.chunks(pos))).toEqual(output.subarray(pos));
      expect(requests[0][0]).toBe(offset);
    }
  });

  it("拒绝越界目录项，不请求错误的瓦片区间", async () => {
    const { source, calls, dataStart } = fixture(directory([1, first, 1, 3, 1]), new Uint8Array(2));
    await expect(planStreetExtract(source, world, 7, signal)).rejects.toThrow(StreetError);
    expect(calls.every(([offset, length]) => offset + length <= dataStart)).toBe(true);
  });

  it("百万瓦片、非法范围和错误精度在联网前拒绝；取消后不再读瓦片", async () => {
    const { source, calls } = memory(xian);
    await expect(planStreetExtract(source, world, 15, signal)).rejects.toThrow("降低精度或缩小范围");
    await expect(planStreetExtract(source, [179, -1, -179, 1], 10, signal)).rejects.toThrow(StreetError);
    for (const z of [6, 7.5, 16]) await expect(planStreetExtract(source, city, z, signal)).rejects.toThrow(StreetError);
    expect(calls).toHaveLength(0);
    const controller = new AbortController();
    const plan = await planStreetExtract(source, city, 14, controller.signal);
    calls.length = 0;
    controller.abort();
    await expect(collect(plan.chunks(0))).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
  });

  it("叶目录超 64 MiB 或输出含索引超 4 GiB，均在大块请求前失败", async () => {
    for (const [n, run] of [[5, 0], [256, 1]]) {
      const root = directory([n, first, ...repeated(n - 1, 1), ...repeated(n, run), ...repeated(n, MAX_STREET_RANGE), 1, ...repeated(n - 1, 0)]);
      const limit = n * MAX_STREET_RANGE;
      const { source, calls, leafStart } = fixture(root, new Uint8Array(), new Uint8Array(), limit, run ? 0 : limit);
      await expect(planStreetExtract(source, world, 7, signal)).rejects.toThrow("降低精度或缩小范围");
      expect(calls.every(([offset, length]) => offset + length <= leafStart)).toBe(true);
    }
  });
});
