import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { crc32, zipPayloads } from "../book-archive/zip.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { CbdbPlaces, cbdbIndex, extractCbdbPlaces } from "./cbdb-places.js";
import { CBDB_BYTES, CBDB_MIRROR_URL, CBDB_OFFICIAL_URL, CBDB_RELEASE } from "./cbdb-release.js";
import { streetRoots } from "./street-files.js";
import { StreetError } from "./street-source.js";

const MiB = 1024 * 1024;
export interface CbdbStatus {
  status: "missing" | "downloading" | "verifying" | "ready" | "failed";
  source?: "official" | "mirror" | "local";
  bytes: number;
  total: number;
  explanation?: { what: string; why: string; next: string };
}

// 所有入口先按内置快照核对整包，再解析 ZIP。包内清单不参与信任判断。
async function unpack(bytes: Uint8Array, folder: string) {
  const { version, sqliteBytes, sqliteSha256 } = CBDB_RELEASE;
  const entries = zipPayloads(bytes, { maxEntries: 2, maxEntryBytes: sqliteBytes, maxTotalBytes: sqliteBytes + 65536 });
  const db = entries.get(`${version}.sqlite3`);
  if (!db || db.uncompressedSize !== sqliteBytes) throw new StreetError("CBDB 数据库与本版不匹配。");
  const path = join(folder, "cbdb.sqlite3");
  const hash = createHash("sha256");
  let size = 0;
  const source = Readable.from([db.payload]);
  await pipeline(source, db.method === 8 ? createInflateRaw() : new PassThrough(), async function* (chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > sqliteBytes) throw new StreetError("CBDB 数据库超过预期大小。");
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  if (size !== sqliteBytes || hash.digest("hex") !== sqliteSha256) throw new StreetError("CBDB 数据库完整性校验失败。");
  return extractCbdbPlaces(path, version);
}

/** 与街道包共用存储根、单飞任务与原子发布约定；整包源中断后重新下载。 */
export class CbdbLibrary {
  private readonly path: string;
  private state: CbdbStatus = { status: "missing", bytes: 0, total: 0 };
  private loading?: Promise<void>;
  private places?: CbdbPlaces;
  constructor(private readonly directory: string) { this.path = join(directory, "cbdb-places-v1.json"); }

  private fail(what: string) {
    this.state = { ...this.state, status: "failed", explanation: {
      what, why: "仅启用完整且通过校验的古地名库，不影响已有地图。",
      next: "可在地图资源重试，或打开官方下载链接，保存 latest.zip 后选「从本地文件导入」，不用解压。",
    } };
  }
  private async load() {
    try {
      const file = await lstat(this.path);
      if (!file.isFile() || file.size > 64 * MiB) throw new Error();
      this.places = new CbdbPlaces(cbdbIndex.parse(JSON.parse(await readFile(this.path, "utf8"))));
      this.state = { status: "ready", bytes: 0, total: 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.fail("本地古地名索引不可用。");
    }
  }
  async status() {
    await (this.loading ??= this.load());
    return this.state;
  }
  private start(source: CbdbStatus["source"]) {
    this.state = { status: "downloading", source, bytes: 0, total: CBDB_BYTES };
  }
  async install() {
    await this.status();
    if (this.state.status === "missing" || this.state.status === "failed") {
      this.start("official");
      void this.download().catch((error) => this.installError(error));
    }
    return this.state;
  }
  /** 请求结束后宿主可能关闭输入流，先完整接收并核验，再转为后台解包。 */
  async importZip(body: ReadableStream<Uint8Array>) {
    await this.status();
    if (this.state.status === "missing" || this.state.status === "failed") {
      this.start("local");
      try {
        await this.checkSpace();
        const archive = await this.receive(body);
        void this.publish(archive).catch((error) => this.installError(error));
      } catch (error) { this.installError(error); }
    } else {
      await body.cancel().catch(() => {});
    }
    return this.state;
  }
  private installError(error: unknown) {
    this.fail(error instanceof StreetError ? error.message : "CBDB 文件读取、解包或索引生成失败，请检查文件和存储目录。");
  }
  private async checkSpace() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw new StreetError("地图存储目录无效。");
    const fs = await statfs(this.directory);
    if (fs.bavail * fs.bsize < 3 * 1024 * MiB) throw new StreetError("磁盘空间不足，请至少留出 3 GiB 临时空间。");
  }
  private async download() {
    await this.checkSpace();
    let archive: Uint8Array;
    try { archive = await this.fetchPackage(CBDB_OFFICIAL_URL); }
    catch {
      this.start("mirror");
      try { archive = await this.fetchPackage(CBDB_MIRROR_URL); }
      catch { throw new StreetError("官方和镜像均未能下载匹配本版的完整 CBDB 包。"); }
    }
    // 已核验整包后若写盘失败，不再重复下载相同文件。
    await this.publish(archive);
  }
  private async fetchPackage(url: string) {
    const controller = new AbortController();
    // 连不上时尽快切换来源，正常传输时按读到的分块刷新超时。
    let timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok || !response.body) throw new StreetError("无法连接下载源。");
      return await this.receive(response.body, () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 30_000);
      });
    } finally { clearTimeout(timer); controller.abort(); }
  }
  private async receive(body: ReadableStream<Uint8Array>, onChunk?: () => void) {
    const archive = new Uint8Array(CBDB_BYTES);
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = this.state.bytes + value.length;
        if (bytes > CBDB_BYTES) throw new StreetError("CBDB 文件超出本版大小。");
        archive.set(value, this.state.bytes);
        this.state = { ...this.state, bytes };
        onChunk?.();
      }
    } finally { await reader.cancel().catch(() => {}); }
    this.state = { ...this.state, status: "verifying" };
    if (this.state.bytes !== CBDB_BYTES || crc32(archive) !== CBDB_RELEASE.zipCrc
      || createHash("sha256").update(archive).digest("hex") !== CBDB_RELEASE.zipSha256) {
      throw new StreetError("CBDB 文件不完整或不是本版指定的 latest.zip。");
    }
    return archive;
  }
  private async publish(archive: Uint8Array) {
    const folder = await mkdtemp(join(this.directory, ".cbdb-"));
    try {
      const index = await unpack(archive, folder);
      const places = new CbdbPlaces(index);
      await writeFileAtomic(this.path, JSON.stringify(index));
      this.places = places;
    } finally { await rm(folder, { recursive: true, force: true }); }
    this.state = { ...this.state, status: "ready" };
  }
  async query(location: string, year: number) {
    const cbdb = await this.status();
    return { cbdb, ...(cbdb.status === "ready" && this.places ? this.places.lookup(location, year) : {}) };
  }
  async matches(reference: string, pos: { lat: number; lon: number }) {
    return (await this.status()).status === "ready" && !!this.places?.matches(reference, pos);
  }
}

const libraries = new Map<string, CbdbLibrary>();
export function cbdbLibrary() {
  const roots = streetRoots();
  const directory = join(roots.custom ?? join(roots.home, "maps"), "packs");
  let library = libraries.get(directory);
  if (!library) libraries.set(directory, library = new CbdbLibrary(directory));
  return library;
}
