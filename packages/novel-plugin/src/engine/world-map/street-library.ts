import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { STREET_TILE_LIMIT, streetTileCount, type StreetAction, type StreetBuild, type StreetFile, type StreetStatus } from "./street-contract.js";
import { planStreetExtract } from "./street-extract.js";
import { type Checkpoint, type Library, regionId, StreetFiles } from "./street-files.js";
import { latestStreetBuild, planetChunks, StreetError, StreetSource } from "./street-source.js";

const reserve = 2 * 1024 ** 3;
const invalid = () => new StreetError("地图任务或版本已变化，请刷新资源列表后重试。");
function reason(error: unknown) {
  if (error instanceof StreetError) return error.message;
  if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") return "可用空间已不足，请释放空间后继续。";
  return "无法完成地图操作，请检查网络和存储目录权限后重试。";
}

/** 一本书最多一个写任务。读者始终看到已通过校验的旧版或新版，不对外提供临时文件。 */
export class StreetLibrary {
  private latest?: StreetBuild;
  private job?: StreetStatus["job"];
  private message?: string;
  private active?: { controller: AbortController; done: Promise<void> };
  private changing = false;
  private state?: Library;
  constructor(private readonly files: StreetFiles) {}

  private async current() {
    if (this.state) return this.state;
    const state = await this.files.load();
    return this.state ??= state;
  }
  private async commit(next: Library) {
    await this.files.save(next);
    this.state = next;
  }
  async status(): Promise<StreetStatus> {
    const locations = await this.files.locations();
    const { installed, location, pending } = await this.current();
    const job = this.job ?? (pending && {
      id: pending.id, region: pending.region, build: pending.build, bytes: pending.bytes, downloaded: pending.offset, phase: "paused" as const,
    });
    return { location, locations, reserve, installed, job: job && { ...job }, latest: this.latest, message: this.message };
  }
  async range(id: string, sha: string, range?: string) {
    const state = await this.current();
    const file = state.installed.find((item) => item.id === id && item.sha256 === sha);
    if (!file || file.invalid) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    return this.files.range(state.location, file, range);
  }
  async act(action: StreetAction, maxRegionBytes?: number) {
    if (this.changing) throw invalid();
    this.changing = true;
    try {
      const state = await this.current();
      this.message = undefined;
      if (action.action === "pause" && this.active && this.job?.id === action.id && this.job.phase !== "verifying") {
        this.active.controller.abort();
        await this.active.done;
      } else if (this.active) throw invalid();
      else if (state.pending) {
        if (!("id" in action) || state.pending.id !== action.id) throw invalid();
        if (action.action === "discard") {
          await this.files.remove(state.location);
          await this.commit({ ...state, pending: undefined });
          this.job = undefined;
        } else if (action.action === "resume") this.start(state, state.pending);
        else throw invalid();
      } else if (action.action === "check") {
        this.latest = await latestStreetBuild();
      } else if (action.action === "storage") {
        if (state.installed.length || !Object.hasOwn(this.files.roots, action.location)) throw invalid();
        await this.commit({ ...state, location: action.location });
      } else if (action.action === "install") {
        const build = this.latest;
        if (!build || build.key !== action.key) throw invalid();
        const region = action.region;
        const id = regionId(region);
        if (region && streetTileCount(region) > STREET_TILE_LIMIT) throw new StreetError("区域过大，请降低精度或缩小范围。");
        if (state.installed.length >= 128 && !state.installed.some((f) => f.id === id)) throw new StreetError("地图包已达 128 个，请先卸载不用的区域。");
        const pending = { id, region, build, bytes: region ? 0 : build.size, offset: 0, maxRegionBytes };
        await this.ensureSpace(state.location, pending.bytes);
        await this.commit({ ...state, pending });
        this.start(state, pending);
      } else {
        const file = state.installed.find((item) => item.id === action.id);
        if (!file) throw invalid();
        if (action.action === "verify") this.verify(state, file);
        else if (action.action === "remove") {
          const installed = state.installed.filter((item) => item.id !== file.id);
          if (!installed.some((item) => item.sha256 === file.sha256)) await this.files.remove(state.location, file.sha256);
          await this.commit({ ...state, installed });
        } else throw invalid();
      }
      return await this.status();
    } catch (error) { throw new StreetError(reason(error)); }
    finally { this.changing = false; }
  }
  private async ensureSpace(location: string, required: number) {
    const free = (await this.files.locations()).find((item) => item.id === location)?.free ?? 0;
    if (free < required + reserve) throw new StreetError(`空间不足，需另有 ${(required / 1e9).toFixed(2)} GB 下载空间并保留 2 GiB，请释放空间或更换目录。`);
  }
  private verify(state: Library, file: StreetFile) {
    const controller = new AbortController();
    const job = this.job = { ...file, downloaded: 0, phase: "verifying" };
    const quarantine = async (invalid: boolean) => {
      if (Boolean(file.invalid) === invalid) return;
      const next = { ...state, installed: state.installed.map((item) => item.id === file.id
        ? { ...item, invalid: invalid ? true as const : undefined } : item) };
      // 校验未通过的包仍可重验、更新或卸载，但立即停止提供瓦片。
      if (invalid) this.state = next;
      await this.commit(next);
    };
    const done = this.files.verify(state.location, file, controller.signal, (size) => { job.downloaded = size; })
      .then(async () => {
        await quarantine(false);
        this.message = `${file.region?.name ?? "全球"} · SHA-256 校验通过${file.region ? "" : "，与官方 BLAKE3 一致"}。`;
      }, async (error) => { await quarantine(true); this.message = reason(error); })
      .catch(() => { this.message = "无法写入校验状态，请检查存储目录后重试。"; })
      .finally(() => { this.job = undefined; this.active = undefined; });
    this.active = { controller, done };
  }
  private start(state: Library, pending: Checkpoint) {
    const controller = new AbortController();
    const { id, build, region, bytes, offset } = pending;
    const job: NonNullable<StreetStatus["job"]> = { id, build, region, bytes, downloaded: offset, phase: "planning" };
    this.job = job;
    const done = this.transfer(state, { ...pending }, job, controller.signal)
      .then(() => { this.job = undefined; })
      .catch((error) => {
        job.phase = controller.signal.aborted ? "paused" : "failed";
        job.downloaded = this.state?.pending?.offset ?? 0;
        if (!controller.signal.aborted) job.error = reason(error);
      }).finally(() => { this.active = undefined; });
    this.active = { controller, done };
  }
  private async transfer(state: Library, cursor: Checkpoint, job: NonNullable<StreetStatus["job"]>, signal: AbortSignal) {
    const { build, region, id } = cursor;
    const source = new StreetSource(build, signal, cursor.etag);
    const { location } = state;
    const hash = createHash("sha256");
    const handle = await this.files.openPart(location, cursor, hash, signal);
    try {
      if (cursor.bytes === 0 || cursor.offset < cursor.bytes) {
        const plan = region ? await planStreetExtract(source, region.bounds, region.maxZoom, signal) : {
          bytes: build.size, chunks: (start: number) => planetChunks(source, start, build.size),
        };
        if (cursor.bytes && cursor.bytes !== plan.bytes) throw new StreetError("裁包结果已变化，请放弃本次下载并重新安装。");
        job.bytes = cursor.bytes = plan.bytes;
        if (cursor.maxRegionBytes && plan.bytes > cursor.maxRegionBytes) {
          throw new StreetError("超过 Agent 单包 128 MiB 上限，未下载瓦片。请在地图资源中放弃本次任务，改选具体街道。");
        }
        await this.ensureSpace(location, cursor.bytes - cursor.offset);
        job.phase = "downloading";
        const checkpoint = async () => {
          await handle.sync();
          cursor.digest = hash.copy().digest("hex");
          cursor.etag = source.etag;
          await this.commit({ ...state, pending: { ...cursor } });
        };
        let saved = cursor.offset;
        try {
          for await (const chunk of plan.chunks(cursor.offset)) {
            signal.throwIfAborted();
            if (cursor.offset + chunk.length > cursor.bytes) throw invalid();
            for (let pos = 0; pos < chunk.length;) {
              const { bytesWritten } = await handle.write(chunk, pos, chunk.length - pos, cursor.offset + pos);
              if (!bytesWritten) throw new StreetError("无法写入地图包，请检查磁盘后重试。");
              pos += bytesWritten;
            }
            hash.update(chunk);
            job.downloaded = cursor.offset += chunk.length;
            if (cursor.offset - saved >= 16 * 1024 ** 2) {
              await checkpoint();
              saved = cursor.offset;
              await this.ensureSpace(location, cursor.bytes - cursor.offset);
            }
          }
        } finally { if (cursor.offset !== saved) await checkpoint(); }
      }
    } finally { await handle.close(); }
    signal.throwIfAborted();
    if (cursor.offset !== cursor.bytes) throw new StreetError("地图包不完整，请继续下载。");
    const file: StreetFile = { id, build, region, bytes: cursor.bytes, sha256: hash.digest("hex") };
    job.phase = "verifying";
    job.downloaded = 0;
    await this.files.verify(location, file, signal, (size) => { job.downloaded = size; }, true);
    const old = state.installed.find((item) => item.id === id);
    const installed = [...state.installed.filter((item) => item.id !== id), file];
    await this.files.publish(location, file.sha256);
    await this.commit({ location, installed });
    if (old && !installed.some((item) => item.sha256 === old.sha256)) {
      await this.files.remove(location, old.sha256).catch(() => { this.message = "新版本已安装；旧包被占用，请检查可用空间。"; });
    }
  }
}

// 产品工具与 HTTP 路由共用同一书根的运行中任务、写锁和已校验清单。
const libraries = new Map<string, StreetLibrary>();
export function streetLibraryFor(bookRoot: string) {
  const key = resolve(bookRoot);
  let library = libraries.get(key);
  if (!library) {
    library = new StreetLibrary(new StreetFiles(key));
    libraries.set(key, library);
  }
  return library;
}
