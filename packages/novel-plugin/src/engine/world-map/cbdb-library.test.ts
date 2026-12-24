// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { crc32, writeZip } from "../book-archive/zip.js";
import { CBDB_MIRROR_URL, CBDB_OFFICIAL_URL } from "./cbdb-release.js";
import { CbdbLibrary } from "./cbdb-library.js";

// 测试只替换内置发行指纹，不提供任何外部设置校验值的入口。
const release = vi.hoisted(() => ({ version: "cbdb_20250101", bytes: 0, zipCrc: 0, zipSha256: "", sqliteBytes: 0, sqliteSha256: "" }));
vi.mock("./cbdb-release.js", async (original) => ({
  ...await original<typeof import("./cbdb-release.js")>(), get CBDB_BYTES() { return release.bytes; }, CBDB_RELEASE: release,
}));

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "nf-cbdb-")); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

// 自造极小库，仅模拟官方表结构和发行清单，不携带任何原库数据。
async function fixture() {
  const filename = "cbdb_20250101.sqlite3";
  const path = join(dir, filename);
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE ADDR_CODES(c_addr_id, c_name_chn, c_alt_names, c_firstyear, c_lastyear, c_admin_type, c_admin_cat_code, x_coord, y_coord);
      CREATE TABLE ADDR_BELONGS_DATA(c_addr_id, c_belongs_to, c_firstyear, c_lastyear);
      INSERT INTO ADDR_CODES VALUES
        (1,'臨安','其他;南城',800,900,'Xian',21,110,32),
        (2,'臨安',NULL,900,920,'Xian',21,112,35),
        (3,'臨安府',NULL,870,920,'Fu',62,120,30),
        (4,'臨安府',NULL,940,970,'Fu',62,130,35),
        (5,'缺坐標',NULL,-200,-180,'Xian',21,NULL,36),
        (6,'未注明',NULL,NULL,950,'Xian',21,135,36);
      INSERT INTO ADDR_BELONGS_DATA VALUES (1,3,870,900),(1,4,940,970);`);
  } finally { db.close(); }
  const data = await readFile(path);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const zip = writeZip([
    { path: filename, data },
    { path: "cbdb_20250101.json", data: new TextEncoder().encode(JSON.stringify({ sqlite_filename: filename, sha256 })) },
  ]);
  Object.assign(release, { bytes: zip.length, zipCrc: crc32(zip), zipSha256: createHash("sha256").update(zip).digest("hex"),
    sqliteBytes: data.length, sqliteSha256: sha256 });
  return zip;
}

it("固定源、单飞下载，摘要失败不发布，能重试且重启离线可查", async () => {
  const zip = await fixture();
  const library = new CbdbLibrary(join(dir, "packs"));
  const body = new Uint8Array(zip);
  body[4] ^= 1;
  const network = vi.fn(async () => new Response(body, { headers: { "content-length": String(body.length) } }));
  vi.stubGlobal("fetch", network);
  expect((await library.status()).status).toBe("missing");
  await Promise.all([library.install(), library.install()]);
  await vi.waitFor(async () => expect((await library.status()).status).toBe("failed"));
  expect(await readdir(join(dir, "packs"))).toEqual([]);
  expect(network).toHaveBeenCalledTimes(2);
  expect(network).toHaveBeenNthCalledWith(1, CBDB_OFFICIAL_URL, expect.anything());
  expect(network).toHaveBeenNthCalledWith(2, CBDB_MIRROR_URL, expect.anything());
  expect((await library.status()).explanation?.next).toContain("从本地文件导入");
  body.set(zip);
  await library.install();
  await vi.waitFor(async () => expect(await library.status()).toMatchObject({ status: "ready", bytes: body.length, total: body.length }));
  expect(await readdir(join(dir, "packs"))).toEqual(["cbdb-places-v1.json"]);
  const offline = new CbdbLibrary(join(dir, "packs"));
  const result = await offline.query("临安", 900);
  expect(result.candidates?.map((c) => c.id)).toEqual([3, 1, 2]);
  expect(result.candidates?.[1]).toMatchObject({ parents: ["臨安府"], source: "cbdb", pos: { lon: 110, lat: 32 } });
  expect(result.otherPeriods).toBe(1);
  expect((await offline.query("臨安縣", 900)).candidates?.map((c) => c.id)).toEqual([1, 2]);
  expect((await offline.query("南城", 900)).candidates?.map((c) => c.id)).toEqual([1]);
  expect((await offline.query("临安", 500)).candidates).toEqual([]);
  expect((await offline.query("未注明", 900)).candidates).toEqual([]);
  expect((await offline.query("缺坐標", -199)).candidates?.[0].pos).toBeNull();
  expect(await offline.matches("cbdb_20250101:1:900", { lon: 110, lat: 32 })).toBe(true);
  expect(await offline.matches("cbdb_20250101:1:901", { lon: 110, lat: 32 })).toBe(false);
  expect(await offline.matches("cbdb_20250101:1:900", { lon: 112, lat: 35 })).toBe(false);
  expect(await offline.matches("cbdb_20250101:1:900:extra", { lon: 110, lat: 32 })).toBe(false);
  await offline.install();
  expect(network).toHaveBeenCalledTimes(3);
});

it("官方不可达后用镜像，忽略镜像提供的长度与摘要，只以固定指纹为准", async () => {
  const body = await fixture();
  const library = new CbdbLibrary(join(dir, "packs"));
  const network = vi.fn().mockRejectedValueOnce(new Error("连接超时")).mockResolvedValueOnce(new Response(body, {
    headers: { "content-length": "1", etag: "untrusted" },
  }));
  vi.stubGlobal("fetch", network);
  await library.install();
  await vi.waitFor(async () => expect(await library.status()).toMatchObject({ status: "ready", source: "mirror", bytes: body.length }));
  expect(network.mock.calls.map(([url]) => url)).toEqual([CBDB_OFFICIAL_URL, CBDB_MIRROR_URL]);
  expect((await library.query("临安", 900)).candidates).toHaveLength(3);
});

it("本地导入不联网，校验失败不发布，重选原包可安装并离线复用", async () => {
  const body = await fixture();
  const library = new CbdbLibrary(join(dir, "packs"));
  vi.stubGlobal("fetch", vi.fn());
  for (const bad of [body.slice(0, -1), new Uint8Array(body.length + 1)]) {
    expect(await library.importZip(new Response(bad).body!)).toMatchObject({ status: "failed", source: "local" });
  }
  for (const key of ["zipCrc", "zipSha256", "sqliteSha256"] as const) {
    const pin = { ...release };
    Object.assign(release, { [key]: key === "zipCrc" ? 1 : "0".repeat(64) });
    await library.importZip(new Response(body).body!);
    await vi.waitFor(async () => expect(await library.status()).toMatchObject({ status: "failed" }));
    expect(await readdir(join(dir, "packs"))).toEqual([]);
    Object.assign(release, pin);
  }
  expect(await library.importZip(new Response(body).body!)).toMatchObject({ status: "verifying", source: "local" });
  await vi.waitFor(async () => expect((await library.status()).status).toBe("ready"));
  expect((await new CbdbLibrary(join(dir, "packs")).query("临安", 900)).candidates).toHaveLength(3);
  expect(fetch).not.toHaveBeenCalled();
});
