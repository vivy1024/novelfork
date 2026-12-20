import { gunzipSync, gzipSync } from "node:zlib";
import { bytesToHeader, Compression, readVarint, TileType, zxyToTileId, type Entry, type Header, type Source } from "pmtiles";
import { STREET_TILE_LIMIT, streetRegion, streetTileCount, streetTileRect, type StreetBounds } from "./street-contract.js";
import { MAX_STREET_RANGE, StreetError } from "./street-source.js";

const MiB = 1024 ** 2;
const HEADER = 127;
const ROOT_END = 16 * 1024;
const MAX_BYTES = 4096 * MiB;
const MAX_LEAVES = 64 * MiB;
const INVALID = "街道地图归档格式或索引有误，请重新检查版本。";
const TOO_LARGE = "街道地图区域过大，请降低精度或缩小范围。";

type Interval = { start: number; end: number };
type Span = { offset: number; length: number };
type Leaf = Span & Interval;

/** 对齐的四叉树方块必为一段连续的 Hilbert 编号；只在选区边缘细分。区间右端不含。 */
function hilbertRanges(bounds: StreetBounds, maxZoom: number) {
  const ranges: Interval[] = [];
  for (let z = 7; z <= maxZoom; z++) {
    const { x0, y0, x1, y1 } = streetTileRect(bounds, z);
    const base = (4 ** z - 1) / 3;
    function visit(x: number, y: number, side: number) {
      if (x > x1 || y > y1 || x + side <= x0 || y + side <= y0) return;
      if (x >= x0 && y >= y0 && x + side - 1 <= x1 && y + side - 1 <= y1) {
        const area = side * side;
        const start = base + Math.floor((zxyToTileId(z, x, y) - base) / area) * area;
        ranges.push({ start, end: start + area });
        return;
      }
      const half = side / 2;
      visit(x, y, half);
      visit(x + half, y, half);
      visit(x, y + half, half);
      visit(x + half, y + half, half);
    }
    visit(0, 0, 2 ** z);
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const range of ranges) {
    const prev = merged.at(-1);
    if (prev?.end === range.start) prev.end = range.end;
    else merged.push(range);
  }
  return merged;
}

/** 用定长列而非百万个对象保存选中行；源偏移可超过 4 GiB。 */
function columns(size: number) {
  return { ids: new Uint32Array(size), runs: new Uint32Array(size), lengths: new Uint32Array(size), offsets: new Float64Array(size) };
}
type Columns = ReturnType<typeof columns>;

function view(buffer: Buffer) {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function unpack(bytes: Uint8Array, header: Header) {
  return header.internalCompression === Compression.Gzip ? view(gunzipSync(bytes, { maxOutputLength: 4 * MiB })) : bytes;
}

/** PMTiles v3 目录为四列变长整数；叶指针 runLength=0，偏移 0 表示紧随前一行。 */
function decodeDirectory(bytes: Uint8Array, header: Header, parent?: Leaf) {
  try {
    const p = { buf: unpack(bytes, header), pos: 0 };
    const size = readVarint(p);
    if (!size || size > 131_072 || 4 * size > p.buf.length - p.pos) throw new StreetError(INVALID);
    const rows = columns(size);
    let id = 0;
    for (let i = 0; i < size; i++) {
      id += readVarint(p);
      if (id >= (parent?.end ?? 4 ** 16) || id < (parent?.start ?? 0) || (i && id <= rows.ids[i - 1])) throw new StreetError(INVALID);
      rows.ids[i] = id;
    }
    for (let i = 0; i < size; i++) {
      const run = readVarint(p);
      if ((!run && parent) || rows.ids[i] + run > (rows.ids[i + 1] ?? parent?.end ?? 4 ** 16)) throw new StreetError(INVALID);
      rows.runs[i] = run;
    }
    for (let i = 0; i < size; i++) {
      const length = readVarint(p);
      if (!length || length > MAX_STREET_RANGE) throw new StreetError(INVALID);
      rows.lengths[i] = length;
    }
    let next = 0;
    for (let i = 0; i < size; i++) {
      const value = readVarint(p);
      const offset = !value && i ? next : value - 1;
      next = offset + rows.lengths[i];
      const limit = rows.runs[i] ? header.tileDataLength : header.leafDirectoryLength;
      if (offset < 0 || !limit || next > limit) throw new StreetError(INVALID);
      rows.offsets[i] = offset;
    }
    if (p.pos !== p.buf.length) throw new StreetError(INVALID);
    return rows;
  } catch {
    throw new StreetError(INVALID);
  }
}

/** 合并相邻请求；瓦片间允许小空隙，但额外流量不超过 25%。 */
function batches<T extends Span>(spans: T[], maxGap: number) {
  const groups: T[][] = [];
  let group: T[] = [];
  let stop = 0, used = 0;
  for (const span of spans) {
    const end = span.offset + span.length;
    const size = group.length ? end - group[0].offset : span.length;
    if (!group.length || span.offset < stop || span.offset - stop > maxGap || size > 4 * MiB || size > (used + span.length) * 1.25) {
      group = [];
      groups.push(group);
      used = 0;
      if (groups.length > 8192) throw new StreetError(TOO_LARGE);
    }
    group.push(span);
    used += span.length;
    stop = end;
  }
  return groups;
}

async function* fetchGroups<T extends Span>(source: Source, base: number, groups: T[][], signal: AbortSignal) {
  for (let i = 0; i < groups.length; i += 3) {
    signal.throwIfAborted();
    const blocks = await Promise.all(groups.slice(i, i + 3).map(async (group) => {
      const first = group[0].offset, last = group.at(-1)!;
      const length = last.offset + last.length - first;
      const { data } = await source.getBytes(base + first, length, signal);
      if (data.byteLength !== length) throw new StreetError(INVALID);
      return { group, bytes: new Uint8Array(data) };
    }));
    for (const block of blocks) {
      signal.throwIfAborted();
      yield block;
    }
  }
}

async function selectTiles(source: Source, header: Header, root: Uint8Array, ranges: Interval[], capacity: number, signal: AbortSignal) {
  const selected = columns(capacity);
  const leaves: Leaf[] = [];
  let count = 0, addressed = 0, leafBytes = 0, r = 0;
  function select(rows: Columns) {
    for (let i = 0; i < rows.ids.length && r < ranges.length; i++) {
      const start = rows.ids[i], run = rows.runs[i];
      const end = run ? start + run : (rows.ids[i + 1] ?? 4 ** 16);
      while (r < ranges.length && ranges[r].end <= start) r++;
      if (r === ranges.length || ranges[r].start >= end) continue;
      const length = rows.lengths[i], offset = rows.offsets[i];
      if (!run) {
        leafBytes += length;
        if (leafBytes > MAX_LEAVES) throw new StreetError(TOO_LARGE);
        leaves.push({ start, end, offset, length });
        continue;
      }
      // 同一段海洋等重复内容可能穿过多个不相连的选区，只保留交集。
      for (let j = r; j < ranges.length && ranges[j].start < end; j++) {
        const id = Math.max(start, ranges[j].start);
        const n = Math.min(end, ranges[j].end) - id;
        addressed += n;
        if (addressed > capacity) throw new StreetError(INVALID);
        selected.ids[count] = id;
        selected.runs[count] = n;
        selected.lengths[count] = length;
        selected.offsets[count++] = offset;
      }
    }
  }
  select(decodeDirectory(root, header));
  const mixed = count > 0 && leaves.length > 0;
  // 叶目录同样按 TileID 递增，只需在根切换到叶时重置一次选区游标。
  r = 0;
  for await (const { group, bytes } of fetchGroups(source, header.leafDirectoryOffset, batches(leaves, 0), signal)) {
    for (const leaf of group) {
      const start = leaf.offset - group[0].offset;
      select(decodeDirectory(bytes.subarray(start, start + leaf.length), header, leaf));
    }
  }
  if (!count) throw new StreetError("所选区域没有街道地图瓦片，请调整范围。");
  return { selected, count, addressed, mixed };
}

/** 按源文件偏移去重、紧排，回填新偏移；索引本身仍须按 TileID 排序。 */
function arrange(rows: Columns, count: number, mixed: boolean) {
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  order.sort((a, b) => rows.offsets[a] - rows.offsets[b]);
  const spans: Span[] = [];
  let total = 0, contents = 0, previous = -1, previousLength = 0;
  for (const i of order) {
    const offset = rows.offsets[i], length = rows.lengths[i];
    if (offset === previous) {
      if (length !== previousLength) throw new StreetError(INVALID);
      rows.offsets[i] = total - length;
      continue;
    }
    if (offset < previous + previousLength) throw new StreetError(INVALID);
    const last = spans.at(-1);
    if (last && offset === previous + previousLength && last.length + length <= 4 * MiB) last.length += length;
    else spans.push({ offset, length });
    rows.offsets[i] = total;
    total += length;
    contents++;
    if (total > MAX_BYTES || spans.length > 131_072) throw new StreetError(TOO_LARGE);
    previous = offset;
    previousLength = length;
  }
  if (mixed) order.sort((a, b) => rows.ids[a] - rows.ids[b]);
  else for (let i = 0; i < count; i++) order[i] = i;
  return { order, total, contents, groups: batches(spans, 16 * 1024) };
}

function encodeDirectory(entries: Entry[], compression: Compression) {
  const data: number[] = [];
  function write(n: number) {
    while (n >= 128) {
      data.push((n & 127) | 128);
      n = Math.floor(n / 128);
    }
    data.push(n);
  }
  write(entries.length);
  entries.forEach(({ tileId }, i) => write(tileId - (entries[i - 1]?.tileId ?? 0)));
  for (const entry of entries) write(entry.runLength);
  for (const entry of entries) write(entry.length);
  entries.forEach(({ offset }, i) => {
    const previous = entries[i - 1];
    write(previous && previous.offset + previous.length === offset ? 0 : offset + 1);
  });
  const bytes = Uint8Array.from(data);
  return compression === Compression.Gzip ? view(gzipSync(bytes)) : bytes;
}

function indexPrefix(header: Header, metadata: Uint8Array, bounds: StreetBounds, maxZoom: number, rows: Columns,
  addressed: number, { order, total, contents }: ReturnType<typeof arrange>) {
  const pointers: Entry[] = [], leaves: Uint8Array[] = [];
  let leafLength = 0;
  for (let first = 0; first < order.length; first += 4096) {
    const entries: Entry[] = [];
    for (const i of order.subarray(first, first + 4096)) {
      entries.push({ tileId: rows.ids[i], runLength: rows.runs[i], length: rows.lengths[i], offset: rows.offsets[i] });
    }
    const leaf = encodeDirectory(entries, header.internalCompression);
    pointers.push({ tileId: entries[0].tileId, runLength: 0, length: leaf.length, offset: leafLength });
    leaves.push(leaf);
    leafLength += leaf.length;
  }
  // 根目录必须完整落在文件头 16 KiB 内。小包省去一次叶目录读取。
  const direct = leaves.length === 1 && HEADER + leafLength <= ROOT_END;
  const root = direct ? leaves.pop()! : encodeDirectory(pointers, header.internalCompression);
  const info = Buffer.alloc(HEADER);
  info.write("PMTiles\x03");
  const metaOffset = HEADER + root.length, leafOffset = metaOffset + metadata.length;
  const tileOffset = leafOffset + (direct ? 0 : leafLength);
  if (tileOffset + total > MAX_BYTES) throw new StreetError(TOO_LARGE);
  [HEADER, root.length, metaOffset, metadata.length, leafOffset, tileOffset - leafOffset, tileOffset, total,
    addressed, order.length, contents].forEach((value, i) => info.writeBigUInt64LE(BigInt(value), 8 + i * 8));
  // 去重内容按物理偏移排列，未必按本地 TileID 首次出现次序，不能宣称 clustered。
  info.set([0, header.internalCompression, header.tileCompression, TileType.Mvt, 7, maxZoom], 96);
  bounds.forEach((value, i) => info.writeInt32LE(Math.round(value * 1e7), 102 + 4 * i));
  info[118] = Math.min(12, maxZoom);
  info.writeInt32LE(Math.round((bounds[0] + bounds[2]) * 5e6), 119);
  info.writeInt32LE(Math.round((bounds[1] + bounds[3]) * 5e6), 123);
  return view(Buffer.concat([view(info), root, metadata, ...leaves]));
}

/** 丢掉已写入的输出字节（不包含拼读时略过的空隙），首个请求可从瓦片中间开始。 */
function remaining(groups: Span[][], skip: number) {
  if (!skip) return groups;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    for (let j = 0; j < group.length; j++) {
      const { offset, length } = group[j];
      if (skip < length) return [[{ offset: offset + skip, length: length - skip }, ...group.slice(j + 1)], ...groups.slice(i + 1)];
      skip -= length;
    }
  }
  return [];
}

/** 计划只取目录和元数据；输出流原样复制压缩的 MVT，既不逐瓦片请求也不落整包缓存。 */
export async function planStreetExtract(source: Source, bounds: StreetBounds, maxZoom: number, signal: AbortSignal):
  Promise<{ bytes: number; chunks: (resumeAt: number) => AsyncIterable<Uint8Array> }> {
  signal.throwIfAborted();
  if (!streetRegion.shape.bounds.safeParse(bounds).success || !streetRegion.shape.maxZoom.safeParse(maxZoom).success) {
    throw new StreetError("街道地图需选择不跨日期变更线的有效区域，精度为 7 至 15 级。");
  }
  const capacity = streetTileCount({ bounds, maxZoom });
  if (capacity > STREET_TILE_LIMIT) throw new StreetError(TOO_LARGE);
  const { data } = await source.getBytes(0, HEADER, signal);
  if (data.byteLength !== HEADER || Buffer.from(data, 0, 8).toString() !== "PMTiles\x03") throw new StreetError(INVALID);
  const header = bytesToHeader(data);
  if (header.tileType !== TileType.Mvt || header.minZoom > 7 || header.maxZoom < maxZoom
    || ![Compression.None, Compression.Gzip].includes(header.internalCompression)
    || ![Compression.None, Compression.Gzip].includes(header.tileCompression)
    || header.rootDirectoryOffset < HEADER || header.rootDirectoryOffset + header.rootDirectoryLength > ROOT_END
    || !header.rootDirectoryLength || !header.jsonMetadataLength || header.jsonMetadataLength > MiB) throw new StreetError(INVALID);
  const [root, meta] = await Promise.all([
    source.getBytes(header.rootDirectoryOffset, header.rootDirectoryLength, signal),
    source.getBytes(header.jsonMetadataOffset, header.jsonMetadataLength, signal),
  ]);
  signal.throwIfAborted();
  const metadata = new Uint8Array(meta.data);
  if (metadata.length !== header.jsonMetadataLength || root.data.byteLength !== header.rootDirectoryLength) throw new StreetError(INVALID);
  try {
    const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(unpack(metadata, header)));
    if (!Array.isArray(json.vector_layers)) throw new StreetError(INVALID);
  } catch {
    throw new StreetError(INVALID);
  }
  const { selected, count, addressed, mixed } = await selectTiles(source, header, new Uint8Array(root.data), hilbertRanges(bounds, maxZoom), capacity, signal);
  const layout = arrange(selected, count, mixed);
  const prefix = indexPrefix(header, metadata, bounds, maxZoom, selected, addressed, layout);
  const bytes = prefix.length + layout.total;
  const { groups } = layout;
  async function* chunks(resumeAt: number) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(resumeAt) || resumeAt < 0 || resumeAt > bytes) throw new StreetError("街道地图续传位置无效，请重新下载。");
    if (resumeAt < prefix.length) yield prefix.subarray(resumeAt);
    const rest = remaining(groups, Math.max(0, resumeAt - prefix.length));
    for await (const { group, bytes: block } of fetchGroups(source, header.tileDataOffset, rest, signal)) {
      if (group.length === 1) yield block;
      else yield view(Buffer.concat(group.map(({ offset, length }) => {
        const start = offset - group[0].offset;
        return block.subarray(start, start + length);
      })));
    }
  }
  return { bytes, chunks };
}
