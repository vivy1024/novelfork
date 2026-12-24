/**
 * 世界地图 HTTP 路由测试：读写、乐观锁 409、经纬同步、历史快照与恢复、统一空间查询。
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { readMediaAssetContent } from "../engine/media-assets/index.js";
import { upsertMediaAssetRecord, writeMediaAssetBinary } from "../engine/media-assets/store.js";
import { rehearsalSceneImageUrl } from "../engine/world-map/rehearsal-contract.js";
import { createEmptyWorldMap, type WorldMapDocument } from "../engine/world-map/index.js";
import { createWorldMapRouter } from "./world-map.js";
import { persistNarrativeEvents } from "../engine/narrative-memory/events.js";
import { createWorldBeliefEvent } from "../engine/world-map/world-beliefs.js";
import { writeChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import type { RouterContext } from "./context.js";

let storage: StorageDatabase;
let tempDir: string;
let bookRoot: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `novelfork-worldmap-route-${crypto.randomUUID()}`);
  bookRoot = join(tempDir, "book-1");
  await mkdir(bookRoot, { recursive: true });
  storage = createStorageDatabase({ databasePath: join(tempDir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = new Date("2026-09-01T00:00:00.000Z");
  await createBookRepository(storage).create({
    id: "book-1", name: "地图测试", jingweiMode: "dynamic", currentChapter: 0, createdAt: now, updatedAt: now,
  });
  await createStoryJingweiSectionRepository(storage).create({
    id: "sec-loc", bookId: "book-1", key: "locations", name: "地点", description: "", icon: null, order: 1,
    enabled: true, showInSidebar: true, participatesInAi: true, defaultVisibility: "global", fieldsJson: [],
    builtinKind: "locations", sourceTemplate: null, createdAt: now, updatedAt: now,
  });
});

afterEach(async () => {
  storage.close();
  await rm(tempDir, { recursive: true, force: true });
});

function app() {
  // 路由只用到 ctx.state.bookDir；测试注入 resolveBookRoot，ctx 可为最小桩
  const ctxStub = { state: { bookDir: () => bookRoot } } as unknown as RouterContext;
  return new Hono().route("/", createWorldMapRouter(ctxStub, { storage, resolveBookRoot: () => bookRoot }));
}

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

function makeMap(): WorldMapDocument {
  const map = createEmptyWorldMap();
  map.locations.push(
    { id: "loc-a", name: "青云城", kind: "city", x: 0, y: 0 },
    { id: "loc-b", name: "白帝城", kind: "capital", x: 100, y: 0 },
  );
  map.edges.push({
    id: "e-ab", fromLocationId: "loc-a", toLocationId: "loc-b",
    bidirectional: true, distance: 100, terrain: "road",
  });
  return map;
}

async function seedEntry(title: string, category: string) {
  const now = new Date("2026-09-01T00:00:00.000Z");
  return createStoryJingweiEntryRepository(storage).create({
    id: crypto.randomUUID(), bookId: "book-1", sectionId: "sec-loc", title, contentMd: "", category,
    fields: {}, customFields: {}, tags: [], aliases: [], relatedChapterNumbers: [], relatedEntryIds: [],
    visibilityRule: { type: "tracked" }, participatesInAi: true, tokenBudget: null, layer: "canon",
    status: "confirmed", createdAt: now, updatedAt: now,
  });
}

describe("按地图对象回看证据", () => {
  const base = "/api/books/book-1/world-map";
  it("同一座桥按获悉章回放；作者可见三方依据，角色拿不到原文、纠正链和他人视角", async () => {
    const server = app();
    const map = makeMap();
    map.edges[0]!.label = "秘密渡口";
    expect((await server.request(base, json({ map }, "PUT"))).status).toBe(200);
    const fileName = "0003_风暴.md";
    await writeChapterIndex(bookRoot, [{ fileName, number: 3, title: "风暴", wordCount: 4, updatedAt: new Date().toISOString() }]);
    await writeFile(join(bookRoot, "chapters", fileName), "桥已坍塌。\n守卫尚未离开。");
    storage.sqlite.prepare(`INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json,
      attrs_json, first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES ('xu', 'book-1', '许穗', 'character', '[]', '{}', 1, 5, 'active', 'settlement', 1, 0, 0)`).run();
    const claim = { routeId: "e-ab", passable: false };
    const objective = { bookId: "book-1", observer: "objective", chapterNumber: 3, action: "learn", source: "narration", claim, evidenceText: "桥已坍塌。" } as const;
    const character = { characterId: "xu" };
    persistNarrativeEvents(storage, [
      createWorldBeliefEvent(objective),
      createWorldBeliefEvent({ ...objective, observer: "reader", evidenceText: "已不存在的引句" }),
      createWorldBeliefEvent({ ...objective, bookId: "book-2", evidenceText: "他书证据" }),
      createWorldBeliefEvent({ ...objective, claim: { locationId: "loc-a", state: "别处的事" } }),
      createWorldBeliefEvent({ ...objective, id: "misled", observer: character, chapterNumber: 4, occurredChapter: 1,
        claim: { ...claim, passable: true }, action: "misbelief", source: "letter", evidenceText: "信使撒谎了。" }),
      createWorldBeliefEvent({ ...objective, id: "fixed", observer: character, chapterNumber: 5,
        action: "correct", replacesEventId: "misled", evidenceText: "亲眼看见断桥。" }),
    ]);
    const read = (observer: string, ch: number) => server.request(`${base}/evidence?routeId=e-ab&asOfChapter=${ch}&observer=${observer}`);
    const response = await read("author", 4);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const author = await response.json();
    expect(author.current).toHaveLength(3);
    expect(author.records).toHaveLength(3);
    expect(author.records).toContainEqual(expect.objectContaining({ observer: "objective", quote: "桥已坍塌。", chapterAvailable: true }));
    expect(author.records.find((item: { observer: string }) => item.observer === "reader")).not.toHaveProperty("quote");
    expect(JSON.stringify(author)).not.toMatch(/他书证据|别处的事|亲眼看见断桥|已不存在的引句|fixed/);
    const pov = "character&pov=xu";
    expect((await read(pov, 3)).status).toBe(404);
    const belief = await (await read(pov, 4)).json();
    expect(belief.current).toMatchObject([{ action: "learn", claim: { passable: true } }]);
    expect(JSON.stringify(belief)).not.toMatch(/秘密渡口|坍塌|撒谎|误信|misled|objective|reader|quote|eventId|evidenceText|occurredChapter|Links/);
    const corrected = await (await read(pov, 5)).json();
    expect(corrected.current).toMatchObject([{ action: "learn", claim: { passable: false } }]);
    expect(corrected.records).toHaveLength(2);
    expect(JSON.stringify(corrected)).not.toMatch(/correct|misbelief|replacesEventId|误信|纠正/);
    const reader = await (await read("reader", 4)).json();
    expect(reader.current).toMatchObject([{ observer: "reader", claim }]);
    expect(JSON.stringify(reader)).not.toMatch(/xu|许穗|quote|eventId|evidenceText|objective/);
  });

  it("地点手标按章展示，明确绑定才返回卡片，备注不是引句，未知或隐藏地点同样拒绝", async () => {
    const server = app();
    const map = makeMap();
    const place = await seedEntry("青云城", "locations");
    const actor = await seedEntry("许穗", "characters");
    map.locations[0]!.jingweiEntryId = place.id;
    map.characterPins.push(
      { id: "here", characterName: "许穗", chapterNumber: 1, locationId: "loc-a", jingweiEntryId: actor.id, note: "私记", source: "author" },
      { id: "later", characterName: "后人", chapterNumber: 3, locationId: "loc-a", jingweiEntryId: "missing", source: "author" },
    );
    expect((await server.request(base, json({ map }, "PUT"))).status).toBe(200);
    const read = (args: string) => server.request(`${base}/evidence?${args}`);
    const result = await (await read("observer=author&locationId=loc-a&asOfChapter=1")).json();
    expect(result).toMatchObject({ locationLinks: [{ locationId: "loc-a", entryId: place.id }], characterEntryIds: [actor.id],
      records: [{ kind: "pin", chapterNumber: 1, chapterAvailable: false }] });
    expect(JSON.stringify(result)).not.toMatch(/后人|私记|missing/);
    const visible = await (await read("observer=character&pov=许穗&locationId=loc-a&asOfChapter=1")).json();
    expect(visible).toMatchObject({ records: [], disclosure: { state: "revealed" } });
    expect(visible).not.toHaveProperty("characterEntryIds");
    const hidden = await read("observer=character&pov=许穗&locationId=loc-b&asOfChapter=1");
    const missing = await read("observer=character&pov=许穗&locationId=unknown&asOfChapter=1");
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
    expect((await server.request("/api/books/book-2/world-map/evidence?locationId=loc-a&observer=author")).status).toBe(404);
  });

  it("只从明确关联回查伏笔；同名与未标日期的关联不能混入章末投影", async () => {
    const server = app();
    const place = await seedEntry("青云城", "locations");
    const other = await seedEntry("青云城旧址", "locations");
    const hook = await seedEntry("桥下的信", "foreshadowing");
    const decoy = await seedEntry("青云城", "foreshadowing");
    for (const [id, linked] of [[hook.id, place.id], [decoy.id, other.id]]) {
      storage.sqlite.prepare("UPDATE story_jingwei_entry SET related_entry_ids_json = ? WHERE id = ?").run(JSON.stringify([linked]), id);
    }
    const map = makeMap();
    map.locations[0]!.jingweiEntryId = place.id;
    expect((await server.request(base, json({ map }, "PUT"))).status).toBe(200);
    const path = `${base}/evidence?observer=author&locationId=loc-a`;
    expect(await (await server.request(path)).json()).toMatchObject({ foreshadowEntryIds: [hook.id] });
    expect(await (await server.request(`${path}&asOfChapter=1`)).json()).not.toHaveProperty("foreshadowEntryIds");
  });

  it("分页保留同一章末结论，路线生效窗之外不返回作者证据", async () => {
    const server = app();
    const map = makeMap();
    map.edges[0]!.validFromChapter = 2;
    map.edges[0]!.validUntilChapter = 52;
    expect((await server.request(base, json({ map }, "PUT"))).status).toBe(200);
    persistNarrativeEvents(storage, Array.from({ length: 51 }, (_, i) => createWorldBeliefEvent({
      bookId: "book-1", observer: "objective", chapterNumber: i + 2, source: "narration", action: "learn",
      claim: { routeId: "e-ab", passable: i === 50 }, evidenceText: "桥况有变。",
    })));
    const path = `${base}/evidence?observer=author&routeId=e-ab&asOfChapter=`;
    expect((await server.request(`${path}1`)).status).toBe(404);
    expect((await server.request(`${path}53`)).status).toBe(404);
    const first = await (await server.request(`${path}52`)).json();
    expect(first.records).toHaveLength(50);
    expect(first.nextOffset).toBe(50);
    const last = await (await server.request(`${path}52&offset=${first.nextOffset}`)).json();
    expect(last).toMatchObject({ records: [{ chapterNumber: 2 }], current: [{ chapterNumber: 52, claim: { passable: true } }], nextOffset: null });
    expect(last.current).toEqual(first.current);
  });

  it("视角、章号或目标冲突不可退回全书", async () => {
    const server = app();
    for (const args of ["", "observer=reader", "observer=author&pov=x", "observer=author&observer=reader",
      "observer=author&asOfChapter=0", "observer=author&chapter=3", "observer=author&asOfChapter=1&asOfChapter=8",
      "observer=author&routeId=e-ab", "observer=author&offset=-1", "observer=author&perspective=pov"]) {
      expect((await server.request(`${base}/evidence?locationId=loc-a&${args}`)).status, args).toBe(400);
    }
  });
});

// 不把官方原图放入仓库；只替换测试指纹和长度，下载地址保持生产值。
const jpg = vi.hoisted(() => new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x80, 0xff, 0xd9]));
vi.mock("../engine/world-map/standard-map-release.js", async (original) => {
  const { STANDARD_MAP_RELEASE } = await original<typeof import("../engine/world-map/standard-map-release.js")>();
  return { STANDARD_MAP_RELEASE: {
    ...STANDARD_MAP_RELEASE, bytes: jpg.length, sha256: createHash("sha256").update(jpg).digest("hex"),
  } };
});

describe("独立标准地图原图", () => {
  const path = "/api/books/book-1/world-map/standard-map";
  const install = { method: "POST" };
  beforeEach(() => { vi.stubEnv("NOVELFORK_MAPS_DIR", join(tempDir, "maps")); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("先检查书籍和作者身份；不接受网址、路径或请求体，未安装只读不会联网", async () => {
    const server = app();
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    for (const method of ["GET", "POST"]) {
      expect((await server.request(path.replace("book-1", "missing"), { method })).status).toBe(404);
      for (const query of ["observer=reader", "pov=x", "url=https://invalid.example/", "path=x"]) {
        expect((await server.request(`${path}?${query}`, { method })).status).toBe(400);
      }
    }
    expect((await server.request(path, json({ url: "https://invalid.example/" }))).status).toBe(400);
    const missing = await server.request(`${path}?observer=author`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "WORLD_MAP_NOT_FOUND", explanation: { next: expect.any(String) } });
    expect(network).not.toHaveBeenCalled();
  });

  it("并发只下载一次，原字节发布，GET 和重复 POST 复用同一缓存；损坏后仅显式重装", async () => {
    const server = app();
    const network = vi.fn(async () => new Response(jpg));
    vi.stubGlobal("fetch", network);
    const responses = await Promise.all([server.request(path, install), server.request(path, install)]);
    for (const response of [...responses, await server.request(path), await server.request(path, install)]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(jpg);
    }
    expect(network).toHaveBeenCalledWith("https://www.gov.cn/xhtml/2016gov/images/guoqing/bigmap.jpg", expect.objectContaining({ redirect: "error" }));
    expect(network).toHaveBeenCalledTimes(1);
    expect(await readdir(bookRoot)).toEqual([]);
    const directory = join(tempDir, "maps", "packs");
    const files = await readdir(directory);
    expect(files).toEqual([expect.stringMatching(/\.jpg$/)]);
    const file = join(directory, files[0]);
    expect(await readFile(file)).toEqual(Buffer.from(jpg));
    await writeFile(file, new Uint8Array(jpg.length));
    expect((await server.request(path)).status).toBe(404);
    expect(network).toHaveBeenCalledTimes(1);
    expect((await server.request(path, install)).status).toBe(200);
    expect(network).toHaveBeenCalledTimes(2);
    expect(await readFile(file)).toEqual(Buffer.from(jpg));
  });

  it("超长、截断、等长改图和网络异常都不发布；失败不锁住重试", async () => {
    const server = app();
    const network = vi.fn(async () => new Response(jpg))
      .mockResolvedValueOnce(new Response(new Uint8Array(jpg.length + 1)))
      .mockResolvedValueOnce(new Response(jpg.slice(1)))
      .mockResolvedValueOnce(new Response(new Uint8Array(jpg.length)))
      .mockRejectedValueOnce(new Error("network"));
    vi.stubGlobal("fetch", network);
    for (let i = 0; i < 4; i++) {
      const response = await server.request(path, install);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: "STANDARD_MAP_UNAVAILABLE", explanation: {
        what: expect.any(String), why: expect.any(String), next: expect.any(String),
      } });
      expect(await readdir(join(tempDir, "maps", "packs"))).toEqual([]);
    }
    expect((await server.request(path, install)).status).toBe(200);
  });
});

describe("古地名包隔离", () => {
  it("仅作者可访问；拒绝外部地址与其他书籍", async () => {
    const server = app();
    const path = "/api/books/book-1/world-map/cbdb";
    expect((await server.request(path.replace("book-1", "missing"))).status).toBe(404);
    expect((await server.request(`${path}?observer=reader`)).status).toBe(400);
    expect((await server.request(`${path}?pov=x`, json({ action: "install" }))).status).toBe(400);
    expect((await server.request(path, json({ action: "install", url: "https://invalid.example/" }))).status).toBe(400);
    expect((await server.request(`${path}/import`, json({ path: "latest.zip" }))).status).toBe(400);
    const upload = { method: "POST", headers: { "content-type": "application/zip", "content-length": "3" }, body: "bad" };
    expect((await server.request(`${path}/import?observer=reader`, upload)).status).toBe(400);
    expect((await server.request(`${path}/import`, upload)).status).toBe(400);
  });
});

describe("街道包隔离", () => {
  it("不接受路径、外部来源、越权视角或任意书籍；未检查版本不能下载", async () => {
    const server = app();
    const path = "/api/books/book-1/world-map/streets";
    expect((await server.request(path.replace("book-1", "missing"))).status).toBe(404);
    expect((await server.request(`${path}?observer=reader`)).status).toBe(400);
    for (const body of [
      { action: "check", url: "https://invalid.example/" }, { action: "storage", location: "../books" },
      { action: "remove", id: "../abc" }, { action: "install", key: "20261212.pmtiles" },
    ]) expect((await server.request(path, json(body))).status).toBe(400);
    expect((await server.request(`${path}/planet/${"0".repeat(64)}`)).status).toBe(404);
  });
});

describe("世界地图路由：读写与乐观锁", () => {
  it("GET 空书返回带默认比例尺的空地图，PUT 后可读回", async () => {
    const server = app();
    const empty = await server.request("/api/books/book-1/world-map");
    expect(empty.status).toBe(200);
    const emptyBody = await empty.json();
    expect(emptyBody.revision).toBeNull();
    expect(emptyBody.map.scale.unit).toBe("km");
    expect(emptyBody.map.locations).toEqual([]);

    const put = await server.request("/api/books/book-1/world-map", json({ map: makeMap() }, "PUT"));
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.revision).toMatch(/^[a-f0-9]{64}$/u);

    const loaded = await server.request("/api/books/book-1/world-map");
    const loadedBody = await loaded.json();
    expect(loadedBody.revision).toBe(putBody.revision);
    expect(loadedBody.map.locations.map((l: { name: string }) => l.name)).toEqual(["青云城", "白帝城"]);
  });

  it("expectedRevision 匹配放行、不匹配 409，冲突响应带三段式解释", async () => {
    const server = app();
    const first = await (await server.request("/api/books/book-1/world-map", json({ map: makeMap() }, "PUT"))).json();

    // 改动内容再保存：revision 滚动
    const changed = makeMap();
    changed.locations.push({ id: "loc-c", name: "新城", kind: "city", x: 200, y: 0 });
    const okRes = await server.request("/api/books/book-1/world-map", json({ map: changed, expectedRevision: first.revision }, "PUT"));
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.revision).not.toBe(first.revision);

    // 拿着过期 revision 再来 → 409
    const conflict = await server.request("/api/books/book-1/world-map", json({ map: changed, expectedRevision: first.revision }, "PUT"));
    expect(conflict.status).toBe(409);
    const conflictBody = await conflict.json();
    expect(conflictBody.code).toBe("WORLD_MAP_REVISION_CONFLICT");
    expect(conflictBody.explanation).toMatchObject({
      what: expect.any(String),
      why: expect.any(String),
      next: expect.any(String),
    });
  });

  it("PUT 原地修改已有地图 kind 或既有版本地形模板时返回 409 并附 explanation", async () => {
    const server = app();
    const base = makeMap();
    const terrainDoc: WorldMapDocument = {
      ...base,
      maps: base.maps.map((m) =>
        m.id === base.rootMapId
          ? {
              ...m,
              scaleTier: "continent" as const,
              kind: "terrain-2d" as const,
              activeVersionId: "ver-1",
              versions: [
                {
                  versionId: "ver-1",
                  assetId: "ma_terrain_0000a47d",
                  label: "初版地形",
                  includeLocationIds: [],
                  recognitions: [],
                  generationParams: { seed: 42109, template: "nine-provinces", seaLevel: 20, patches: [] },
                  createdAt: 1_700_000_000_000,
                  createdBy: "author" as const,
                },
              ],
            }
          : m),
    };
    const created = await (await server.request("/api/books/book-1/world-map", json({ map: terrainDoc }, "PUT"))).json();

    const kindChanged = {
      ...created.map,
      maps: created.map.maps.map((m: { id: string }) =>
        m.id === base.rootMapId ? { ...m, kind: "picture-2d" } : m),
    };
    const kindRes = await server.request("/api/books/book-1/world-map", json({ map: kindChanged, expectedRevision: created.revision }, "PUT"));
    expect(kindRes.status).toBe(409);
    const kindBody = await kindRes.json();
    expect(kindBody.code).toBe("WORLD_MAP_KIND_LOCKED");
    expect(kindBody.explanation).toMatchObject({ what: expect.any(String), why: expect.any(String), next: expect.any(String) });

    const templateChanged = {
      ...created.map,
      maps: created.map.maps.map((m: { id: string; versions: Array<Record<string, unknown>> }) =>
        m.id === base.rootMapId
          ? {
              ...m,
              versions: m.versions.map((v) => ({ ...v, generationParams: { seed: 42109, template: "archipelago", seaLevel: 20, patches: [] } })),
            }
          : m),
    };
    const verRes = await server.request("/api/books/book-1/world-map", json({ map: templateChanged, expectedRevision: created.revision }, "PUT"));
    expect(verRes.status).toBe(409);
    const verBody = await verRes.json();
    expect(verBody.code).toBe("WORLD_MAP_VERSION_IMMUTABLE");
    expect(verBody.explanation).toMatchObject({ what: expect.any(String), why: expect.any(String), next: expect.any(String) });
  });

  it("结构不合法的地图 400 且不写盘", async () => {
    const server = app();
    const bad = await server.request("/api/books/book-1/world-map", json({ map: { schemaVersion: 9 } }, "PUT"));
    expect(bad.status).toBe(400);
    const after = await (await server.request("/api/books/book-1/world-map")).json();
    expect(after.revision).toBeNull();
  });

  it("非法书籍 ID 返回 400", async () => {
    const server = app();
    const response = await server.request("/api/books/..%2Fevil/world-map");
    expect([400, 404]).toContain(response.status);
  });
});

describe("世界地图路由：经纬同步", () => {
  it("GET ?syncJingwei=1 预演候选；POST sync-jingwei 落盘且幂等", async () => {
    await seedEntry("落霞宗", "locations");
    await seedEntry("玄天宗", "factions");
    await seedEntry("林舟", "characters");

    const server = app();
    const preview = await server.request("/api/books/book-1/world-map?syncJingwei=1");
    const previewBody = await preview.json();
    expect(previewBody.syncCandidates.locations.map((e: { title: string }) => e.title)).toEqual(["落霞宗"]);
    expect(previewBody.syncCandidates.factions.map((e: { title: string }) => e.title)).toEqual(["玄天宗"]);

    const sync = await server.request("/api/books/book-1/world-map/sync-jingwei", json({}));
    expect(sync.status).toBe(201);
    const syncBody = await sync.json();
    expect(syncBody.addedLocations).toEqual(["落霞宗"]);
    expect(syncBody.addedFactions).toEqual(["玄天宗"]);
    expect(syncBody.map.locations).toHaveLength(1);
    // 角色分类不入图
    expect(syncBody.map.locations.some((l: { name: string }) => l.name === "林舟")).toBe(false);

    // 预演候选清空
    const afterPreview = await (await server.request("/api/books/book-1/world-map?syncJingwei=1")).json();
    expect(afterPreview.syncCandidates.locations).toEqual([]);
    expect(afterPreview.syncCandidates.factions).toEqual([]);

    // 再同步幂等
    const second = await server.request("/api/books/book-1/world-map/sync-jingwei", json({}));
    expect(second.status).toBe(200);
    expect((await second.json()).changed).toBe(false);
  });

  it("同步不覆盖作者手工摆放的坐标", async () => {
    const entry = await seedEntry("落霞宗", "locations");
    const server = app();

    // 作者先手工放了一个绑定该经纬条目的节点
    const manual = createEmptyWorldMap();
    manual.locations.push({
      id: "loc-manual", name: "落霞宗", kind: "sect", x: 999, y: 888, jingweiEntryId: entry.id,
    });
    await server.request("/api/books/book-1/world-map", json({ map: manual }, "PUT"));

    await server.request("/api/books/book-1/world-map/sync-jingwei", json({}));
    const after = await (await server.request("/api/books/book-1/world-map")).json();
    const loc = after.map.locations.find((l: { name: string }) => l.name === "落霞宗")!;
    expect(loc.x).toBe(999);
    expect(loc.y).toBe(888);
    expect(after.map.locations).toHaveLength(1);
  });

  it("H4：无新增实体但补齐了 summary 时也要落盘，changed=true 且 revision 滚动", async () => {
    const server = app();
    // 先建一张图：落霞宗已入图但没有 summary，且绑定即将创建的经纬条目
    const entry = await seedEntry("落霞宗", "locations");
    // 给条目写上简介：直接更新仓储里的 summaryMd
    const repo = createStoryJingweiEntryRepository(storage);
    await repo.update("book-1", entry.id, { summaryMd: "主角的师门，坐落在落霞峰。" });

    const initial = createEmptyWorldMap();
    initial.locations.push({
      id: "loc-luoxia", name: "落霞宗", kind: "sect", x: 100, y: 100, jingweiEntryId: entry.id,
    });
    const put = await server.request("/api/books/book-1/world-map", json({ map: initial }, "PUT"));
    const putBody = await put.json();

    // 同步：没有新增地点/势力，但应当回填 summary 并落盘
    const sync = await server.request("/api/books/book-1/world-map/sync-jingwei", json({}));
    expect(sync.status).toBe(201);
    const syncBody = await sync.json();
    expect(syncBody.addedLocations).toEqual([]);
    expect(syncBody.addedFactions).toEqual([]);
    expect(syncBody.updatedSummaries).toBe(1);
    expect(syncBody.changed).toBe(true);
    expect(syncBody.revision).not.toBe(putBody.revision);
    expect(syncBody.map.locations[0].summary).toBe("主角的师门，坐落在落霞峰。");

    // 再读一次确认真的落了盘
    const after = await (await server.request("/api/books/book-1/world-map")).json();
    expect(after.map.locations[0].summary).toBe("主角的师门，坐落在落霞峰。");
    expect(after.revision).toBe(syncBody.revision);

    // 幂等：summary 已补齐后再同步 changed=false
    const second = await server.request("/api/books/book-1/world-map/sync-jingwei", json({}));
    expect(second.status).toBe(200);
    expect((await second.json()).changed).toBe(false);
  });
});

describe("世界地图路由：历史快照与恢复", () => {
  it("覆盖写入产生历史，restore 一键回滚", async () => {
    const server = app();
    const v1 = makeMap();
    await server.request("/api/books/book-1/world-map", json({ map: v1 }, "PUT"));

    const v2 = makeMap();
    v2.locations[0] = { ...v2.locations[0]!, name: "改名后的城" };
    const saved = await server.request("/api/books/book-1/world-map", json({ map: v2 }, "PUT"));
    const { revision } = await saved.json();

    const historyRes = await server.request("/api/books/book-1/world-map/history");
    const history = (await historyRes.json()).history;
    expect(history.length).toBe(1);
    expect(history[0].locationCount).toBe(2);

    const url = "/api/books/book-1/world-map/restore";
    const conflict = await server.request(url, json({ historyId: history[0].id, expectedRevision: "old" }));
    expect(conflict.status).toBe(409);
    expect((await (await server.request("/api/books/book-1/world-map")).json()).map.locations[0].name).toBe("改名后的城");
    const restore = await server.request(url, json({ historyId: history[0].id, expectedRevision: revision }));
    expect(restore.status).toBe(200);
    const loaded = await (await server.request("/api/books/book-1/world-map")).json();
    expect(loaded.map.locations[0].name).toBe("青云城");
  });

  it("缺少 historyId 报 400", async () => {
    const server = app();
    const response = await server.request("/api/books/book-1/world-map/restore", json({}));
    expect(response.status).toBe(400);
  });
});

describe("世界地图路由：统一空间查询", () => {
  async function seed() {
    const server = app();
    await server.request("/api/books/book-1/world-map", json({ map: makeMap() }, "PUT"));
    return server;
  }

  it("试演取图按当前场景复核；无效、撤权和跨分支请求无正文，不给玩家媒体库标识", async () => {
    const server = app();
    const base = "/api/books/book-1/world-map";
    const assetId = "ma_dusk_12345678";
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=", "base64");
    const { byteSize, mimeType, fileName } = await writeMediaAssetBinary(bookRoot, assetId, png, "image");
    await upsertMediaAssetRecord(bookRoot, {
      assetId, bookId: "book-1", kind: "image", title: "作者私记", prompt: "伏兵", revision: 1,
      status: "ready", model: "", protocol: "author-upload", providerId: "local", fingerprint: "12345678",
      boundEntityRef: { scope: "location", entityId: "loc-a" }, createdAt: 1, updatedAt: 1, byteSize, mimeType, fileName,
    });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1" }));
    storage.sqlite.prepare(`INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, aliases_json,
      attrs_json, first_chapter, last_chapter, lifecycle, source, confidence, created_at, updated_at)
      VALUES ('xu', 'book-1', '许穗', 'character', '[]', '{}', 1, 1, 'active', 'settlement', 1, 1, 1)`).run();
    const map = makeMap();
    map.locations[0].rehearsalImages = [{ characterId: "xu", chapterNumber: 1, assetId, revision: 1 }];
    map.characterPins.push({ id: "here", characterName: "许穗", chapterNumber: 1, locationId: "loc-a", source: "author" });
    const saved = await server.request(base, json({ map }, "PUT"));
    expect(saved.status).toBe(200);
    const { revision } = await saved.json();
    const response = await server.request(`${base}/rehearsal`, json({
      action: "open", branch: "a", povCharacter: "许穗", locationId: "loc-a", asOfChapter: 1,
    }));
    const { scene } = await response.json();
    expect(scene?.illustration).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(scene)).not.toMatch(/ma_dusk|作者私记|伏兵/);
    const url = rehearsalSceneImageUrl("book-1", scene);
    const image = await server.request(url);
    expect(image.headers.get("cache-control")).toBe("no-store");
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    for (const path of [url.replace("branch=a", "branch=b"), `${url}&action=save`, `${url}&token=bad`]) {
      const rejected = await server.request(path);
      expect(rejected.status).toBe(404);
      expect(await rejected.text()).toBe("");
    }
    delete map.locations[0].rehearsalImages;
    expect((await server.request(base, json({ map, expectedRevision: revision }, "PUT"))).status).toBe(200);
    expect((await server.request(url)).status).toBe(404);
  });
  it("角色响应按章重建，不泄露读者披露、作者备注、隐藏路线与全书计数", async () => {
    const server = app();
    const map = makeMap();
    map.locations[0]!.summary = "暗室藏着玉玺";
    map.locations[0]!.placement = { mapId: map.rootMapId, pos: { u: 0.5, v: 0.4 }, source: "inferred", reference: "作者私记：据后文推断" };
    map.locations[1]!.disclosure = { revealedFromChapter: 1 };
    map.characterPins.push(
      { id: "here", characterName: "许穗", chapterNumber: 1, locationId: "loc-a", source: "author", note: "私记" },
      { id: "later", characterName: "沈掌柜", chapterNumber: 9, locationId: "loc-b", source: "author" },
    );
    const url = "/api/books/book-1/world-map";
    expect((await server.request(url, json({ map }, "PUT"))).status).toBe(200);
    const read = (args: string) => server.request(`${url}/projection?${args}`);
    const pov = `pov=${encodeURIComponent("许穗")}`;
    const result = await (await read(`asOfChapter=1&${pov}`)).json();
    expect(result.projection).toMatchObject({ maxChapter: 1, disclosure: { pov: { character: "许穗" } },
      map: { locations: [{ name: "青云城" }], edges: [] }, characterPositions: [{ characterName: "许穗" }] });
    expect(JSON.stringify(result)).not.toMatch(/白帝城|沈掌柜|暗室|私记|loc-b|e-ab/);
    const reader = await (await read("asOfChapter=1&observer=reader")).json();
    expect(reader.projection.map.locations.map((loc: { name: string }) => loc.name)).toContain("白帝城");
    expect(JSON.stringify(reader)).not.toMatch(/沈掌柜|暗室|私记/);
    for (const args of [pov, "asOfChapter=1&pov=", "asOfChapter=1&pov=missing", "observer=typo"]) {
      expect((await read(args)).status).toBe(400);
    }
    expect((await server.request(`${url}?${pov}`)).status).toBe(400);
    expect((await server.request(`${url}/locations/loc-a/memory?${pov}`)).status).toBe(400);
    const context = await server.request(`${url}/query`, json({ kind: "context", asOfChapter: 1, pov: "许穗", locationId: "loc-a" }));
    expect(context.status).toBe(200);
    expect(await context.text()).not.toMatch(/白帝城|暗室|loc-b|e-ab/);
    expect(result.projection).not.toHaveProperty("continuity");
    expect(reader.projection).not.toHaveProperty("continuityContext");
    const alias = await (await read("asOfChapter=1&povCharacter=许穗")).json();
    expect(alias).toEqual(result);
    expect((await read("asOfChapter=1&observer=author&observer=reader")).status).toBe(400);
    const query = { kind: "context", asOfChapter: 1, locationId: "loc-a" };
    for (const options of [{ observer: null }, { pov: null }, { pov: "许穗", povCharacter: "别人" }]) {
      expect((await server.request(`${url}/query`, json({ ...query, ...options }))).status).toBe(400);
    }
    expect((await server.request(`${url}/query?observer=reader`, json({ ...query, observer: "author" }))).status).toBe(400);
  });
  it("kind=route 返回最短路径", async () => {
    const server = await seed();
    const response = await server.request("/api/books/book-1/world-map/query", json({
      kind: "route", fromLocationId: "loc-a", toLocationId: "loc-b", mode: "walk",
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.result.reachable).toBe(true);
    expect(body.result.totalHours).toBeCloseTo(25, 3);
    expect(body.result.path.map((p: { locationId: string }) => p.locationId)).toEqual(["loc-a", "loc-b"]);
  });

  it("同一章末，地点可达圈与路线查询遵守相同的起止窗口", async () => {
    const server = app();
    const map = makeMap();
    map.edges[0] = { ...map.edges[0]!, validFromChapter: 5, validUntilChapter: 7 };
    const saved = await server.request("/api/books/book-1/world-map", json({ map }, "PUT"));
    expect(saved.status).toBe(200);
    for (const asOfChapter of [2, 5, 7, 8]) {
      const query = async (body: object) => (await (await server.request("/api/books/book-1/world-map/query", json({ ...body, asOfChapter }))).json()).result;
      const location = await query({ kind: "context", locationId: "loc-a" });
      const route = await query({ kind: "route", fromLocationId: "loc-a", toLocationId: "loc-b" });
      expect(route.reachable).toBe(asOfChapter >= 5 && asOfChapter <= 7);
      expect(location.reachability.oneHop.length > 0).toBe(route.reachable);
    }
  });
  it("kind=context 返回区域势力上下文；未知地点 404", async () => {
    const server = await seed();
    const response = await server.request("/api/books/book-1/world-map/query", json({
      kind: "context", locationId: "loc-a",
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.result.location.name).toBe("青云城");
    expect(body.result.adjacentLocations.map((a: { locationId: string }) => a.locationId)).toContain("loc-b");

    const missing = await server.request("/api/books/book-1/world-map/query", json({ kind: "context", locationId: "nope" }));
    expect(missing.status).toBe(404);
  });

  it("kind=continuity 返回连续性检测报告", async () => {
    const server = await seed();
    // 先更新地图加角色锚点：剧情只过 0.5 小时，御剑（120km/h）走 100km 也要 0.83h > 0.75h 容差
    const map = makeMap();
    map.characterPins.push(
      { id: "p1", characterName: "林舟", locationId: "loc-a", chapterNumber: 1, storyTimeHours: 0, source: "author" },
      { id: "p2", characterName: "林舟", locationId: "loc-b", chapterNumber: 2, storyTimeHours: 0.5, source: "author" },
    );
    await server.request("/api/books/book-1/world-map", json({ map }, "PUT"));

    const response = await server.request("/api/books/book-1/world-map/query", json({ kind: "continuity" }));
    const body = await response.json();
    expect(body.result.issues.some((i: { kind: string }) => i.kind === "impossible-travel-speed")).toBe(true);
  });

  it("kind=brief 输出 Markdown；未知 kind 400 带解释", async () => {
    const server = await seed();
    const brief = await server.request("/api/books/book-1/world-map/query", json({
      kind: "brief", locationIds: ["loc-a", "loc-b"], asOfChapter: 3,
    }));
    const briefBody = await brief.json();
    expect(briefBody.result.markdown).toContain("## 空间上下文");
    expect(briefBody.result.markdown).toContain("青云城");

    const bad = await server.request("/api/books/book-1/world-map/query", json({ kind: "wat" }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).explanation.next).toBeTruthy();
  });

  it("route 查询缺参数 400", async () => {
    const server = await seed();
    const response = await server.request("/api/books/book-1/world-map/query", json({ kind: "route" }));
    expect(response.status).toBe(400);
  });

  it("L3：非法 asOfChapter 与 maxReasonableSpeedMultiplier 返回 400", async () => {
    const server = await seed();
    for (const body of [
      { kind: "brief", locationIds: ["loc-a"], asOfChapter: 0 },
      { kind: "brief", locationIds: ["loc-a"], asOfChapter: -3 },
      { kind: "brief", locationIds: ["loc-a"], asOfChapter: 2.5 },
      { kind: "continuity", maxReasonableSpeedMultiplier: 0 },
      { kind: "continuity", maxReasonableSpeedMultiplier: -1 },
      { kind: "continuity", maxReasonableSpeedMultiplier: 101 },
      { kind: "continuity", maxReasonableSpeedMultiplier: Number.POSITIVE_INFINITY },
    ]) {
      const response = await server.request("/api/books/book-1/world-map/query", json(body));
      expect(response.status).toBe(400);
    }
    // 对照：合法参数照常放行
    const ok = await server.request("/api/books/book-1/world-map/query", json({
      kind: "continuity", maxReasonableSpeedMultiplier: 2, asOfChapter: 3,
    }));
    expect(ok.status).toBe(200);
  });

  it("L4：PUT 超大请求体返回 413，不写盘", async () => {
    const server = app();
    // 构造一个超过 4 MiB 的 JSON 请求体（Content-Length 会自动带上真实长度）
    const filler = "x".repeat(4 * 1024 * 1024 + 100);
    const huge = await server.request("/api/books/book-1/world-map", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ map: makeMap(), padding: filler }),
    });
    expect(huge.status).toBe(413);
    const after = await (await server.request("/api/books/book-1/world-map")).json();
    expect(after.revision).toBeNull();
  });

  it("L4：Content-Length 超限声明直接 413（不等待解析）", async () => {
    const server = app();
    const response = await server.request("/api/books/book-1/world-map", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "content-length": String(5 * 1024 * 1024),
      },
      body: JSON.stringify({ map: makeMap() }),
    });
    expect(response.status).toBe(413);
  });

  it("basemap-assets 安全图片上传读取", async () => {
    const server = await seed();

    // 上传合法 PNG 头
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const dv = new DataView(png.buffer);
    dv.setUint32(16, 1024, false);
    dv.setUint32(20, 768, false);

    const uploadRes = await server.request("/api/books/book-1/world-map/basemap-assets", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: png,
    });
    expect(uploadRes.status).toBe(201);
    const uploadBody = await uploadRes.json();
    expect(uploadBody.asset.fileName.endsWith(".png")).toBe(true);
    expect(uploadBody.asset.width).toBe(1024);

    // 上传底图统一落进媒体资产库：返回 assetId 与媒体内容端点（由 media-assets 路由提供，不在本路由器内）。
    expect(typeof uploadBody.assetId).toBe("string");
    expect(uploadBody.url).toBe(`/api/books/book-1/media-assets/${encodeURIComponent(uploadBody.assetId)}/content`);
    const stored = await readMediaAssetContent(bookRoot, uploadBody.assetId);
    expect(stored.record.status).toBe("ready");
    expect(stored.record.mimeType).toBe("image/png");
    expect(stored.byteSize).toBe(png.byteLength);

    // 拒绝 SVG 上传防 XSS
    const svgRes = await server.request("/api/books/book-1/world-map/basemap-assets", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "<svg onload='alert(1)'></svg>",
    });
    expect(svgRes.status).toBe(400);
  });
});

describe("世界地图路由：舞台卡换图候选、否决记忆与卷纲体检", () => {
  async function seedOutlineVolumes() {
    const now = new Date("2026-12-01T00:00:00.000Z");
    await createStoryJingweiSectionRepository(storage).create({
      id: "sec-outline",
      bookId: "book-1",
      key: "outline",
      name: "大纲",
      description: "",
      icon: null,
      order: 2,
      enabled: true,
      showInSidebar: true,
      participatesInAi: true,
      defaultVisibility: "global",
      fieldsJson: [],
      builtinKind: "outline",
      sourceTemplate: null,
      createdAt: now,
      updatedAt: now,
    });
    await createStoryJingweiEntryRepository(storage).create({
      id: "entry-outline-vol",
      bookId: "book-1",
      sectionId: "sec-outline",
      title: "卷纲",
      contentMd: "",
      category: "outline",
      fields: {
        volumes: [
          {
            id: "vol-1",
            title: "第一卷 寒门助修",
            chapterRange: { from: 1, to: 90 },
            goal: "主角在樊川区起步突破练气。",
            status: "active",
          },
          {
            id: "vol-2",
            title: "第二卷 同参血账",
            chapterRange: { from: 91, to: 200 },
            goal: "远赴北方港口与公海医疗母舰揭露走私链。",
            status: "planned",
          },
          {
            id: "vol-3",
            title: "第三卷 逆相拆骨",
            chapterRange: { from: 201, to: 350 },
            goal: "进入太阳系，穿越月球与火星争夺深空航线。",
            status: "planned",
          },
        ],
      },
      customFields: {},
      tags: [],
      aliases: [],
      relatedChapterNumbers: [],
      relatedEntryIds: [],
      visibilityRule: { type: "global" },
      participatesInAi: true,
      tokenBudget: null,
      layer: "dynamic",
      status: "confirmed",
      createdAt: now,
      updatedAt: now,
    });
  }

  it("POST stage-candidates 返回正文初筛 + 卷纲推导；POST reject 写入否决后不再重复产出", async () => {
    await seedOutlineVolumes();
    await mkdir(join(bookRoot, "chapters"), { recursive: true });
    await writeFile(join(bookRoot, "chapters", "0001-ch.md"), "薛行之在樊川四高练气，日复一日。", "utf8");
    await writeFile(
      join(bookRoot, "chapters", "0002-ch.md"),
      "薛行之离开樊川，抵达西京城、北方港口、公海码头与医疗母舰，一举突破筑基。",
      "utf8",
    );
    await writeFile(
      join(bookRoot, "chapters", "index.json"),
      JSON.stringify([
        { number: 1, title: "第1章", fileName: "0001-ch.md", wordCount: 20, status: "accepted" },
        { number: 2, title: "第2章", fileName: "0002-ch.md", wordCount: 40, status: "accepted" },
      ]),
      "utf8",
    );

    const server = app();
    const res1 = await server.request("/api/books/book-1/world-map/stage-candidates", json({}));
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.ok).toBe(true);
    expect(body1.rejectedCount).toBe(0);
    expect(body1.candidates.length).toBeGreaterThan(0);
    const solar = body1.outlineCandidates.find((c: { toStage: string }) => c.toStage === "太阳系");
    expect(solar).toBeDefined();
    expect(solar.suggestedMap).toMatchObject({ scaleTier: "star-system", kind: "star-map-3d" });

    // 否决太阳系候选
    const rejRes = await server.request(
      "/api/books/book-1/world-map/stage-candidates/reject",
      json({ key: solar.rejectionKey, text: solar.name, chapterNumber: solar.chapterRange.from }),
    );
    expect(rejRes.status).toBe(200);
    const rejBody = await rejRes.json();
    expect(rejBody.ok).toBe(true);
    expect(rejBody.rejection.kind).toBe("stage-shift-candidate");

    // 缺 text/key 报 400
    const badRej = await server.request("/api/books/book-1/world-map/stage-candidates/reject", json({}));
    expect(badRej.status).toBe(400);

    // 再次拉取候选：太阳系不再出现且 rejectedCount >= 1
    const res2 = await server.request("/api/books/book-1/world-map/stage-candidates", json({}));
    const body2 = await res2.json();
    expect(body2.outlineCandidates.some((c: { toStage: string }) => c.toStage === "太阳系")).toBe(false);
    expect(body2.rejectedCount).toBeGreaterThanOrEqual(1);
  });

  it("GET stages/audit 只读比对当前舞台卡与经纬卷纲并返回缺口/漂移提示", async () => {
    await seedOutlineVolumes();
    const server = app();
    const map = makeMap();
    // 只覆盖第一卷前 60 章（61-90 漂移），第二、三卷完全未覆盖
    map.stages.push({
      id: "stage-1",
      name: "寒门助修",
      status: "confirmed",
      source: "author",
      mapIds: [map.rootMapId],
      role: "main",
      chapterRange: { from: 1, to: 60 },
      factions: [],
      resources: [],
      rivals: [],
      coreEvents: [],
      evidenceChapters: [1],
    });
    await server.request("/api/books/book-1/world-map", json({ map }, "PUT"));

    const auditRes = await server.request("/api/books/book-1/world-map/stages/audit");
    expect(auditRes.status).toBe(200);
    const auditBody = await auditRes.json();
    expect(auditBody.ok).toBe(true);
    expect(auditBody.auditedStageCount).toBe(1);
    expect(auditBody.auditedVolumeCount).toBe(3);
    const codes = auditBody.items.map((item: { code: string }) => item.code);
    expect(codes).toContain("stage-range-drift");
    expect(codes).toContain("volume-uncovered");
  });
});
