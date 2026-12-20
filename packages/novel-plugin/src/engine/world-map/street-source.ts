import type { Source } from "pmtiles";
import { streetBuild, type StreetBuild } from "./street-contract.js";

export const MAX_STREET_RANGE = 16 * 1024 * 1024;
export class StreetError extends Error {}

/** 只接受官方清单中的 v4 日期版本。下载地址绝不取自调用方或清单中的 URL。 */
export async function latestStreetBuild(): Promise<StreetBuild> {
  const response = await fetch("https://build-metadata.protomaps.dev/builds.json", {
    redirect: "error", signal: AbortSignal.timeout(20_000), cache: "no-store",
  });
  if (!response.ok) throw new StreetError("无法获取地图版本，请检查网络后重试。");
  const records: unknown = await response.json();
  let latest: StreetBuild | undefined;
  if (Array.isArray(records)) for (const record of records) {
    const result = streetBuild.safeParse(record);
    if (result.success && (!latest || result.data.key > latest.key)) latest = result.data;
  }
  if (!latest) throw new StreetError("官方暂无带完整校验值的兼容地图版本，请稍后再试。");
  return latest;
}

/** 忽略 Range 的服务器绝不整包回退。断点、索引和瓦片必须来自同一强 ETag。 */
export class StreetSource implements Source {
  constructor(private readonly build: StreetBuild, private readonly lifetime: AbortSignal, public etag?: string) {}
  getKey() { return `https://build.protomaps.com/${this.build.key}`; }
  async getBytes(offset: number, length: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1
      || length > MAX_STREET_RANGE || offset + length > this.build.size) throw new StreetError("地图索引越界，请重新检查版本。");
    const end = offset + length - 1;
    const response = await fetch(this.getKey(), {
      headers: { Range: `bytes=${offset}-${end}`, "Accept-Encoding": "identity", ...(this.etag ? { "If-Match": this.etag } : {}) },
      redirect: "error", signal: AbortSignal.any([this.lifetime, signal ?? this.lifetime, AbortSignal.timeout(120_000)]),
    });
    const etag = response.headers.get("etag");
    if (response.status !== 206 || !etag || !/^"[^"\r\n]{1,150}"$/.test(etag) || (this.etag && this.etag !== etag)
      || response.headers.get("content-range") !== `bytes ${offset}-${end}/${this.build.size}`
      || Number(response.headers.get("content-length")) !== length || response.headers.has("content-encoding")) {
      await response.body?.cancel();
      throw new StreetError(response.status === 404 || response.status === 412
        ? "该构建已过期或已替换，请放弃本次下载并重新检查版本。"
        : "官方未返回匹配的文件分段，请检查网络或代理后继续。");
    }
    this.etag = etag;
    const data = await response.arrayBuffer();
    if (data.byteLength !== length) throw new StreetError("地图分段不完整，请稍后继续。");
    return { data, etag };
  }
}

export async function* planetChunks(source: Source, start: number, size: number) {
  for (let offset = start; offset < size; offset += MAX_STREET_RANGE) {
    yield new Uint8Array((await source.getBytes(offset, Math.min(MAX_STREET_RANGE, size - offset))).data);
  }
}
