// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blake3 } from "@noble/hashes/blake3.js";
import { StreetFiles } from "./street-files.js";
import { StreetLibrary } from "./street-library.js";
import { MAX_STREET_RANGE, StreetSource } from "./street-source.js";
import type { StreetBuild } from "./street-contract.js";

let home: string;
let bytes: Buffer;
let build: StreetBuild;
let files: StreetFiles;
let library: StreetLibrary;
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const requests: string[] = [];
const current = async () => {
  const status = await library.status();
  expect(["paused", "failed", undefined]).toContain(status.job?.phase);
  return status;
};
const settled = () => vi.waitFor(current, { interval: 10, timeout: 5000 });
function serve(url: string, init: RequestInit) {
  if (url === "https://build-metadata.protomaps.dev/builds.json") return Response.json([build, { key: "../../bad" }]);
  expect(url).toBe(`https://build.protomaps.com/${build.key}`);
  const range = new Headers(init.headers).get("Range")!;
  requests.push(range);
  const [start, end] = range.slice(6).split("-").map(Number);
  return new Response(bytes.subarray(start, end + 1), { status: 206, headers: {
    "Content-Range": `bytes ${start}-${end}/${bytes.length}`, "Content-Length": String(end - start + 1), ETag: '"v1"',
  } });
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nf-streets-"));
  files = new StreetFiles(join(home, "book"), { home });
  library = new StreetLibrary(files);
  requests.length = 0;
  // 用随应用分发的真实归档模拟发布服务，只调整最高级别以匹配全球包协议。
  bytes = await readFile(new URL("./offline-data/world-washington.pmtiles", import.meta.url));
  bytes[101] = 15;
  build = { key: "20260101.pmtiles", version: "4.15.2", size: bytes.length, b3sum: Buffer.from(blake3(bytes)).toString("hex") };
  vi.stubGlobal("fetch", vi.fn(serve));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

it("安装校验、断网重启、本地 206、跨书隔离、旧版本保护与卸载", async () => {
  expect((await library.status()).installed).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  await library.act({ action: "check" });
  await library.act({ action: "install", key: build.key });
  const first = (await settled()).installed[0];
  expect(first.sha256).toBe(sha(bytes));
  expect(requests).toEqual([`bytes=0-${bytes.length - 1}`]);
  library = new StreetLibrary(files);
  vi.mocked(fetch).mockClear();
  const response = await library.range("planet", first.sha256, "bytes=1-6");
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe(`bytes 1-6/${bytes.length}`);
  expect(await response.text()).toBe("MTiles");
  for (const range of [undefined, "bytes=-1", "bytes=5-3", "bytes=1-4,6-9", `bytes=0-${bytes.length}`]) {
    expect((await library.range("planet", first.sha256, range)).status).toBe(416);
  }
  const other = new StreetLibrary(new StreetFiles(join(home, "other"), { home }));
  expect((await other.range("planet", first.sha256, "bytes=0-5")).status).toBe(404);
  await library.act({ action: "verify", id: "planet" });
  expect((await settled()).message).toContain("BLAKE3 一致");
  expect(fetch).not.toHaveBeenCalled();
  build = { ...build, key: "20260102.pmtiles", b3sum: "0".repeat(64) };
  await library.act({ action: "check" });
  await library.act({ action: "install", key: build.key });
  const failed = await settled();
  expect(failed.job?.error).toContain("完整性校验失败");
  expect(failed.installed).toEqual([first]);
  await library.act({ action: "discard", id: "planet" });
  bytes[bytes.length - 1] ^= 1;
  build.b3sum = Buffer.from(blake3(bytes)).toString("hex");
  await library.act({ action: "check" });
  await library.act({ action: "install", key: build.key });
  expect((await settled()).installed[0].sha256).toBe(sha(bytes));
  expect((await library.range("planet", first.sha256, "bytes=0-5")).status).toBe(404);
  await library.act({ action: "remove", id: "planet" });
  expect((await new StreetLibrary(files).status()).installed).toEqual([]);
  expect(await readdir(join(home, (await readdir(home))[0]))).toEqual(["index.json"]);
});

it("暂停后可在新进程从已验证断点继续；损坏的前缀拒绝续传", async () => {
  bytes = Buffer.concat([bytes, Buffer.alloc(MAX_STREET_RANGE)]);
  build.size = bytes.length;
  build.b3sum = Buffer.from(blake3(bytes)).toString("hex");
  await library.act({ action: "check" });
  let pending = false;
  vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
    if (!requests.length) return serve(url, init);
    pending = true;
    return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  }));
  await library.act({ action: "install", key: build.key });
  await vi.waitFor(() => expect(pending).toBe(true), { timeout: 5000 });
  await library.act({ action: "pause", id: "planet" });
  library = new StreetLibrary(files);
  expect((await library.status()).job).toMatchObject({ phase: "paused", downloaded: MAX_STREET_RANGE });
  const part = join(home, (await readdir(home))[0], "download.part");
  await writeFile(part, Buffer.alloc(MAX_STREET_RANGE));
  await library.act({ action: "resume", id: "planet" });
  expect((await settled()).job?.error).toContain("断点文件校验失败");
  await writeFile(part, bytes.subarray(0, MAX_STREET_RANGE));
  vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("If-Match")).toBe('"v1"');
    return serve(url, init);
  }));
  await library.act({ action: "resume", id: "planet" });
  expect((await settled()).installed[0].sha256).toBe(sha(bytes));
  expect(requests.at(-1)).toBe(`bytes=${MAX_STREET_RANGE}-${bytes.length - 1}`);
}, 15_000);

it("拒绝整包响应、强版本不符、超限分段和存储目录穿越", async () => {
  const source = new StreetSource(build, new AbortController().signal, '"other"');
  await expect(source.getBytes(0, 127)).rejects.toThrow("分段");
  vi.stubGlobal("fetch", vi.fn(() => new Response("not a range")));
  await expect(source.getBytes(0, 127)).rejects.toThrow("分段");
  await expect(source.getBytes(0, MAX_STREET_RANGE + 1)).rejects.toThrow("越界");
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(library.act({ action: "storage", location: "../tmp" })).rejects.toThrow();
  expect(await readdir(home)).toEqual([]);
});

it("同长度内容损坏经校验后停止提供瓦片，重开也不能绕过", async () => {
  await library.act({ action: "check" });
  await library.act({ action: "install", key: build.key });
  const file = (await settled()).installed[0];
  const path = join(home, (await readdir(home))[0], `${file.sha256}.pmtiles`);
  const damaged = Buffer.from(bytes);
  damaged[300] ^= 1;
  await writeFile(path, damaged);
  await library.act({ action: "verify", id: file.id });
  expect((await settled()).installed[0].invalid).toBe(true);
  library = new StreetLibrary(files);
  expect((await library.range(file.id, file.sha256, "bytes=0-5")).status).toBe(404);
  await writeFile(path, bytes);
  await library.act({ action: "verify", id: file.id });
  expect((await settled()).installed[0].invalid).toBeUndefined();
  expect((await library.range(file.id, file.sha256, "bytes=0-5")).status).toBe(206);
});

it("区域包超出工具上限时不下载瓦片，重启续传仍受限", async () => {
  const region = { name: "测试街区", bounds: [-77.077, 38.835, -77.003, 38.943] as [number, number, number, number], maxZoom: 14 };
  await library.act({ action: "check" });
  await library.act({ action: "install", key: build.key, region }, 1);
  const { job, installed } = await settled();
  expect(installed).toEqual([]);
  expect(job).toMatchObject({ phase: "failed", downloaded: 0, error: expect.stringContaining("单包") });
  library = new StreetLibrary(files);
  await library.act({ action: "resume", id: job!.id });
  expect((await settled()).job).toMatchObject({ phase: "failed", downloaded: 0, error: expect.stringContaining("单包") });
  const tileOffset = Number(bytes.readBigUInt64LE(56));
  expect(requests.every((range) => Number(range.split("-")[1]) < tileOffset)).toBe(true);
});
it("不为放不下的全球包发起归档请求", async () => {
  await library.act({ action: "check" });
  vi.spyOn(files, "locations").mockResolvedValue([{ id: "home", label: "本机", free: 0 }]);
  await expect(library.act({ action: "install", key: build.key })).rejects.toThrow("空间不足");
  expect(requests).toEqual([]);
});
