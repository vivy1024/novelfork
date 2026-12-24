import { createHash } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { STANDARD_MAP_RELEASE as release } from "./standard-map-release.js";
import { streetRoots } from "./street-files.js";

const installs = new Map<string, Promise<Uint8Array>>();
export class StandardMapDownloadError extends Error {}

function matches(image: Uint8Array) {
  return image.length === release.bytes && createHash("sha256").update(image).digest("hex") === release.sha256;
}

async function download() {
  const mismatch = new StandardMapDownloadError(`下载的原图不完整或与审图号 ${release.approval} 对应的版本不符。`);
  try {
    const response = await fetch(release.url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000) });
    const reader = response.body?.getReader();
    try {
      if (response.status !== 200 || !reader) throw new Error();
      const image = new Uint8Array(release.bytes);
      let offset = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.length > image.length) throw mismatch;
        image.set(value, offset);
        offset += value.length;
      }
      if (offset !== image.length || !matches(image)) throw mismatch;
      return image;
    } finally { await reader?.cancel().catch(() => {}); }
  } catch (error) {
    if (error instanceof StandardMapDownloadError) throw error;
    throw new StandardMapDownloadError("暂时无法从中国政府网下载标准地图原图。");
  }
}

async function cached(directory: string, path: string) {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error("地图资源目录无效。");
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1) throw new Error("地图资源路径无效。");
    if (file.size !== release.bytes) return null;
    const image = new Uint8Array(await readFile(path));
    return matches(image) ? image : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function install(directory: string, path: string) {
  const existing = await cached(directory, path);
  if (existing) return existing;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("地图资源目录无效。");
  const image = await download();
  await writeFileAtomic(path, image);
  return image;
}

/** 仅显式安装参与同目录下载合并；读取只检查已经原子发布的文件。 */
export function standardMapImage(installRequested: boolean) {
  const roots = streetRoots();
  const directory = join(roots.custom ?? join(roots.home, "maps"), "packs");
  const path = join(directory, `standard-map-${release.sha256}.jpg`);
  if (!installRequested) return cached(directory, path);
  let task = installs.get(path);
  if (!task) {
    task = install(directory, path).finally(() => installs.delete(path));
    installs.set(path, task);
  }
  return task;
}
