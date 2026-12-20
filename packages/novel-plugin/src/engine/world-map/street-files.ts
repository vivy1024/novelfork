import { createHash, type Hash } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, statfs, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHeader, TileType } from "pmtiles";
import { z } from "zod";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { streetFile, type StreetFile, type StreetRegion } from "./street-contract.js";
import { MAX_STREET_RANGE, StreetError } from "./street-source.js";

const checkpoint = streetFile.omit({ sha256: true, invalid: true }).extend({
  maxRegionBytes: z.number().int().positive().optional(),
  bytes: z.number().int().nonnegative(), offset: z.number().int().nonnegative(),
  digest: streetFile.shape.sha256.optional(), etag: z.string().regex(/^"[^"\r\n]{1,150}"$/).optional(),
});
const library = z.object({
  location: z.string(), installed: z.array(streetFile).max(128), pending: checkpoint.optional(),
});
export type Checkpoint = z.infer<typeof checkpoint>;
export type Library = z.infer<typeof library>;
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
export function regionId(region?: StreetRegion) {
  return region ? fingerprint(JSON.stringify([region.bounds, region.maxZoom])) : "planet";
}
export function streetRoots() {
  const roots: Record<string, string> = { home: resolve(process.env.NOVELFORK_HOME?.trim() || join(homedir(), ".novelfork")) };
  const project = process.env.NOVELFORK_PROJECT_ROOT?.trim();
  if (project && resolve(project) !== roots.home) roots.project = resolve(project);
  const custom = process.env.NOVELFORK_MAPS_DIR?.trim();
  if (custom) roots.custom = resolve(custom);
  return roots;
}

async function inspect(path: string, directory = false) {
  try {
    const stat = await lstat(path);
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new StreetError("地图路径不是独立的本地文件或目录，请检查存储位置。");
    return stat;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return undefined;
  }
}

/** 位置只由服务端配置提供；按书分区，目录名和已发布文件名均为摘要，不接受客户端路径。 */
export class StreetFiles {
  private readonly folder: string;
  constructor(bookRoot: string, readonly roots = streetRoots()) {
    this.folder = `.novelfork-streets-${fingerprint(resolve(bookRoot))}`;
  }
  private async directory(location: string, create = false) {
    if (!Object.hasOwn(this.roots, location)) throw new StreetError("原地图目录不可用，请恢复原存储配置后重启。");
    const path = join(this.roots[location], this.folder);
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    await inspect(path, true);
    return path;
  }
  async locations() {
    const labels: Record<string, string> = { home: "应用数据", project: "项目目录", custom: "自定义目录" };
    return Promise.all(Object.entries(this.roots).map(async ([id, path]) => {
      const fs = await statfs(path).catch(() => null);
      return { id, label: `${labels[id]} · ${parse(path).root}`, free: fs ? fs.bavail * fs.bsize : 0 };
    }));
  }
  async load(): Promise<Library> {
    const path = join(await this.directory("home"), "index.json");
    if (!await inspect(path)) return { location: "home", installed: [] };
    const state = library.parse(JSON.parse(await readFile(path, "utf8")));
    await this.directory(state.location);
    return state;
  }
  async save(state: Library) {
    const path = join(await this.directory("home", true), "index.json");
    await inspect(path);
    await writeFileAtomic(path, JSON.stringify(library.parse(state)));
  }
  private async file(location: string, sha?: string) {
    return join(await this.directory(location), sha ? `${streetFile.shape.sha256.parse(sha)}.pmtiles` : "download.part");
  }
  async remove(location: string, sha?: string) {
    const path = await this.file(location, sha);
    if (await inspect(path)) await unlink(path);
  }
  async publish(location: string, sha: string) {
    const target = await this.file(location, sha);
    await inspect(target);
    await rename(await this.file(location), target);
  }
  async openPart(location: string, cursor: Checkpoint, hash: Hash, signal: AbortSignal) {
    await this.directory(location, true);
    const path = await this.file(location);
    const stat = await inspect(path);
    if (cursor.offset && (!stat || stat.size < cursor.offset || !cursor.etag || !cursor.digest)) {
      throw new StreetError("断点数据缺失，请放弃下载后重新安装。");
    }
    const handle = await open(path, stat ? "r+" : "wx+", 0o600);
    try {
      // 恢复时只认已持久化的检查点，丢弃进程中断时尚未完成的段。
      await handle.truncate(cursor.offset);
      if (cursor.offset) {
        await scan(handle, cursor.offset, signal, (chunk) => hash.update(chunk));
        if (hash.copy().digest("hex") !== cursor.digest) throw new StreetError("断点文件校验失败，请放弃下载后重新安装。");
      }
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }
  async verify(location: string, file: StreetFile, signal: AbortSignal, progress: (bytes: number) => void, part = false) {
    const path = await this.file(location, part ? undefined : file.sha256);
    if ((await inspect(path))?.size !== file.bytes) throw new StreetError("文件缺失或大小异常，请重新安装。");
    const handle = await open(path, "r");
    try {
      const digest = createHash("sha256");
      const official = file.region ? null : blake3.create();
      await scan(handle, file.bytes, signal, (chunk, offset) => {
        if (!offset) {
          const header = bytesToHeader(chunk.slice(0, 127).buffer as ArrayBuffer);
          if (Buffer.from(chunk.subarray(0, 8)).toString() !== "PMTiles\u0003" || header.tileType !== TileType.Mvt
            || header.maxZoom !== (file.region?.maxZoom ?? 15) || header.rootDirectoryOffset + header.rootDirectoryLength > file.bytes
            || header.tileDataOffset + (header.tileDataLength ?? 0) > file.bytes) throw new StreetError("地图格式不兼容，请重新检查版本。");
        }
        digest.update(chunk);
        official?.update(chunk);
        progress(offset + chunk.length);
      });
      if (digest.digest("hex") !== file.sha256 || (official && Buffer.from(official.digest()).toString("hex") !== file.build.b3sum)) {
        throw new StreetError("完整性校验失败，文件未通过验证，请重新安装。");
      }
    } finally { await handle.close(); }
  }
  async range(location: string, file: StreetFile, range?: string): Promise<Response> {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
    const start = Number(match?.[1]);
    const end = Number(match?.[2]);
    const size = end - start + 1;
    const headers = { "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" };
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end >= file.bytes || size < 1 || size > MAX_STREET_RANGE) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${file.bytes}` } });
    }
    const path = await this.file(location, file.sha256);
    if ((await inspect(path))?.size !== file.bytes) return new Response(null, { status: 404, headers });
    const handle = await open(path, "r");
    try {
      const data = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(data, offset, size - offset, start + offset);
        if (!bytesRead) throw new StreetError("地图分段缺失，请检查安装包。");
        offset += bytesRead;
      }
      return new Response(data, { status: 206, headers: { ...headers, "Content-Type": "application/octet-stream",
        "Content-Length": String(size), "Content-Range": `bytes ${start}-${end}/${file.bytes}`, ETag: `"${file.sha256}"` } });
    } finally { await handle.close(); }
  }
}

async function scan(handle: Awaited<ReturnType<typeof open>>, bytes: number, signal: AbortSignal,
  accept: (chunk: Uint8Array, offset: number) => void) {
  const buffer = new Uint8Array(1024 * 1024);
  for (let offset = 0; offset < bytes;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
    if (!bytesRead) throw new StreetError("本地分段缺失，请重新安装。");
    accept(buffer.subarray(0, bytesRead), offset);
    offset += bytesRead;
  }
}
