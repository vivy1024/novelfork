// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PMTiles } from "pmtiles";
import { streetTileRect } from "../engine/world-map/street-contract.js";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core";
import type { ToolExecutionContext } from "@vivy1024/novelfork-core/plugins";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { streetLibraryFor } from "../engine/world-map/street-library.js";
import { resolveStreetArea } from "../engine/world-map/street-lookup.js";
import { getNovelToolPermissionPolicy } from "./tool-registry.js";
import { loadWorldMap } from "../engine/world-map/store.js";
import { NOVEL_RUNTIME_CONTRIBUTION } from "../runtime-contribution.js";

const tool = (name: string) => NOVEL_RUNTIME_CONTRIBUTION.tools!.find((tool) => tool.definition.name === name)!;
const bookId = "future-earth";
const streetArea = { countryCode: "CN", city: "上海市", district: "黄浦区", street: "南京东路" };
const action = "download_streets";
let root: string, bookRoot: string, context: ToolExecutionContext;
const write = (patch: Record<string, unknown> = {}) => tool("jingwei.write").handler({ action, streetArea, ...patch }, context);
const read = (patch: Record<string, unknown> = {}) => tool("jingwei.read").handler({ scope: "spatial", spatialAction: "street_packs", ...patch }, context);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nf-street-tools-"));
  bookRoot = join(root, "books", bookId);
  for (const [key, value] of Object.entries({ HOME: root, PROJECT_ROOT: root, BOOKS_ROOT: join(root, "books"),
    RUNTIME_DIR: join(root, "runtime"), SESSION_STORE_DIR: join(root, "sessions"), STORAGE_DB_PATH: join(root, "test.db"), MAPS_DIR: "" })) {
    vi.stubEnv(`NOVELFORK_${key}`, value);
  }
  const storage = initializeStorageDatabase({ databasePath: join(root, "test.db") });
  runStorageMigrations(storage);
  const now = new Date();
  await createBookRepository(storage).create({ id: bookId, name: "测试", currentChapter: 0, jingweiMode: "dynamic", createdAt: now, updatedAt: now });
  await mkdir(bookRoot, { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: bookId, title: "测试" }));
  context = { projectType: "novel", sessionId: "test", runtimeProjectId: "test", projectRoot: root,
    enabledPluginIds: ["novelfork-novel"], resourceBindings: { "novel.book": { kind: "novel.book", bookId, root: bookRoot } } };
});
afterEach(async () => {
  vi.unstubAllGlobals();
  closeStorageDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const road = { type: "street", countrycode: "CN", state: "上海市", city: "黄浦区", name: "南京东路", osm_key: "highway", osm_value: "pedestrian", osm_type: "W", osm_id: 1196714602 };
function point(properties: Record<string, unknown>, x = 121.48039) {
  return { properties, geometry: { type: "Point", coordinates: [x, 31.239564] } };
}

it("正式工具确认级别不能被批量字段降级；无地图也能离线查询，仅作者可见", async () => {
  const def = tool("jingwei.write").definition;
  expect(getNovelToolPermissionPolicy("jingwei.write")?.resolveRisk?.({ action, entries: [{ action: "create" }] })).toBe("confirmed-write");
  expect(JSON.stringify(def.inputSchema)).toContain("streetArea");
  expect(JSON.stringify(tool("jingwei.read").definition.inputSchema)).toContain("street_packs");
  vi.stubGlobal("fetch", vi.fn());
  expect(await read()).toMatchObject({ ok: true, data: { streetPacks: { installed: [], job: null } } });
  expect(await read({ observer: "reader", chapterNumber: 1 })).toMatchObject({ ok: false });
  expect(await read({ observer: "character", povCharacter: "甲", chapterNumber: 1 })).toMatchObject({ ok: false });
  for (const input of [{}, { ...streetArea, url: "https://example.invalid" }, { ...streetArea, street: "南京东路12号" }, { ...streetArea, street: "221B Baker Street" }, { ...streetArea, street: "南京东路１２号" }]) {
    expect(await write({ streetArea: input })).toMatchObject({ ok: false });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("不拿同名站点、其他城市、其他国家或相距过远的同名路当作目标，不外发正文", async () => {
  const features = [point({ ...road, osm_key: "railway", type: "house" }), point({ ...road, state: "浙江省" }), point({ ...road, countrycode: "JP" })];
  const network = vi.fn((url: URL) => {
    expect(url.hostname).toBe("photon.komoot.io");
    expect(url.searchParams.get("q")).toBe("上海市 南京东路");
    return Response.json({ features });
  });
  vi.stubGlobal("fetch", network);
  expect(await write({ reason: "不外发的剧情内容" })).toMatchObject({ ok: false, error: "street-pack-unavailable" });
  features.push(point(road), point(road, 121.9));
  await expect(resolveStreetArea(streetArea)).rejects.toThrow("无法唯一定位");
  features.pop();
  expect(await resolveStreetArea(streetArea)).toMatchObject({ region: { maxZoom: 15 }, osm: ["W1196714602"] });
  expect(network).toHaveBeenCalledTimes(3);
});

it("同名路即使相距很近也要核对区县，补充区名后只取本区", async () => {
  const features = [point(road), point({ ...road, city: "静安区", osm_id: 100 }, 121.481)];
  vi.stubGlobal("fetch", vi.fn(() => Response.json({ features })));
  await expect(resolveStreetArea({ ...streetArea, district: undefined })).rejects.toThrow("无法唯一定位");
  expect((await resolveStreetArea(streetArea)).osm).toEqual(["W1196714602"]);
});
it("只指定城市时剔除同名村庄，拒绝跨州同名城市", async () => {
  const town = { ...road, name: "上海市", type: "state", osm_value: "state", osm_key: "place", osm_id: 913067, osm_type: "R" };
  const features = [point({ ...town, name: "上海", type: "city", osm_value: "village", state: "四川省" }, 101), point({ ...town, osm_key: "railway", osm_value: "station" }), point(town)];
  vi.stubGlobal("fetch", vi.fn(() => Response.json({ features })));
  const area = { city: "上海", countryCode: "CN" };
  expect((await resolveStreetArea(area)).osm).toEqual(["R913067"]);
  features.push(point({ ...town, type: "city", osm_value: "city", state: "其他省" }));
  await expect(resolveStreetArea(area)).rejects.toThrow("无法唯一定位");
});

// 仅维护者显式启用：真实 Photon + 官方 Protomaps 小区域，不允许改为全量下载。
it.runIf(process.env.NOVELFORK_VERIFY_STREETS === "1")("经正式 Agent 工具安装南京东路、在界面共用清单查验、去重且不写正史", async () => {
  const started = await write();
  expect(started).toMatchObject({ ok: true, data: { installed: false, region: { maxZoom: 15 } } });
  const library = streetLibraryFor(bookRoot);
  await vi.waitFor(async () => {
    const { job } = await library.status();
    expect(job && !job.error).toBeFalsy();
  }, { interval: 500, timeout: 120_000 });
  const state = await library.status();
  expect(state.job).toBeUndefined();
  const file = state.installed[0];
  expect(file.region?.name).toContain("南京东路");
  expect(file.bytes).toBeLessThanOrEqual(128 * 1024 ** 2);
  expect(await read()).toMatchObject({ ok: true, data: { streetPacks: { installed: [{ id: file.id, available: true }], job: null } } });
  // 不只检查归档头：离线解压指定街角的真实 Z15 瓦片，核对含目标地名。
  const archive = new PMTiles({
    getKey: () => file.sha256,
    async getBytes(offset, length) {
      const end = Math.min(offset + length, file.bytes) - 1;
      const response = await library.range(file.id, file.sha256, `bytes=${offset}-${end}`);
      expect(response.status).toBe(206);
      return { data: await response.arrayBuffer() };
    },
  });
  const { x0, y0 } = streetTileRect([121.48038, 31.23955, 121.4804, 31.23957], 15);
  const tile = await archive.getZxy(15, x0, y0);
  expect(new TextDecoder().decode(tile?.data)).toContain("南京东路");
  expect(await write()).toMatchObject({ ok: true, data: { id: file.id, installed: true } });
  expect((await loadWorldMap(bookRoot)).revision).toBeNull();
  console.info("街道实测", file.region, file.build.key, file.bytes, file.sha256);
}, 160_000);
