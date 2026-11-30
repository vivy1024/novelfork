/**
 * 世界地图 HTTP 路由测试：读写、乐观锁 409、经纬同步、历史快照与恢复、统一空间查询。
 */

import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { createEmptyWorldMap, type WorldMapDocument } from "../engine/world-map/index.js";
import { createWorldMapRouter } from "./world-map.js";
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
    await server.request("/api/books/book-1/world-map", json({ map: v2 }, "PUT"));

    const historyRes = await server.request("/api/books/book-1/world-map/history");
    const history = (await historyRes.json()).history;
    expect(history.length).toBe(1);
    expect(history[0].locationCount).toBe(2);

    const restore = await server.request("/api/books/book-1/world-map/restore", json({ historyId: history[0].id }));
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

  it("支持 smart-layout 一键智能排图与 basemap-assets 安全图片上传读取", async () => {
    const server = await seed();
    const layoutRes = await server.request("/api/books/book-1/world-map/smart-layout", json({ relayoutExisting: false }));
    expect(layoutRes.status).toBe(200);
    const layoutBody = await layoutRes.json();
    expect(layoutBody.ok).toBe(true);
    expect(typeof layoutBody.summary).toBe("string");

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

    const fetchRes = await server.request(uploadBody.url);
    expect(fetchRes.status).toBe(200);
    expect(fetchRes.headers.get("content-type")).toBe("image/png");
    expect(fetchRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 拒绝 SVG 上传防 XSS
    const svgRes = await server.request("/api/books/book-1/world-map/basemap-assets", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "<svg onload='alert(1)'></svg>",
    });
    expect(svgRes.status).toBe(400);
  });
});
