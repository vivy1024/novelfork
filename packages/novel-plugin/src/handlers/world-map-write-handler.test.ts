import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { listWorldMapHistory, loadWorldMap, restoreWorldMapFromHistory, saveWorldMap } from "../engine/world-map/store.js";
import { handleWorldMapWrite } from "./world-map-write-handler.js";

const tempDirs: string[] = [];

async function makeTempEnv(): Promise<{ bookRoot: string; storage: StorageDatabase }> {
  const dir = join(tmpdir(), `novelfork-map-write-${crypto.randomUUID()}`);
  const bookRoot = join(dir, "book");
  await mkdir(bookRoot, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  const now = new Date("2026-06-22T00:00:00.000Z");
  await createBookRepository(storage).create({
    id: "book-1",
    name: "地图写入测试书",
    jingweiMode: "dynamic",
    currentChapter: 1,
    createdAt: now,
    updatedAt: now,
  });
  await createStoryJingweiSectionRepository(storage).create({
    id: "sec-loc",
    bookId: "book-1",
    key: "locations",
    name: "地点",
    description: "",
    icon: null,
    order: 1,
    enabled: true,
    showInSidebar: true,
    participatesInAi: true,
    defaultVisibility: "tracked",
    fieldsJson: [],
    builtinKind: "locations",
    sourceTemplate: null,
    createdAt: now,
    updatedAt: now,
  });
  return { bookRoot, storage };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type WriteInput = Parameters<typeof handleWorldMapWrite>[0];
type WriteDeps = Parameters<typeof handleWorldMapWrite>[1];

/** 按协作契约顺序写：每次带上一笔返回的 revision 作为 base_revision。 */
function createSequentialWriter(deps: WriteDeps, startRevision = 0) {
  let revision = startRevision;
  return {
    get revision() { return revision; },
    async write(input: Omit<WriteInput, "base_revision">) {
      const result = await handleWorldMapWrite({ ...input, base_revision: revision } as WriteInput, deps);
      if (result.ok && typeof result.data.revision === "number") revision = result.data.revision;
      return result;
    },
  };
}

describe("handleWorldMapWrite (Slice 1B-1)", () => {
  it("首次写入可新建世界地图、创建经纬条目；同一基准的并发写只成功一笔，另一笔按 stale 拒绝", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const r1 = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_location",
          location: { name: "青云城", rel: { x: 0.4, y: 0.3 }, createJingweiEntry: true, summary: "北境重镇" },
          base_revision: 0,
          reason: "第 1 章登场",
        },
        { bookRoot, storage },
      );
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.renderer).toBe("generic");
      expect(r1.data).toMatchObject({ revision: 1, previousRevision: 0, previousContentRevision: null, updatedBy: "agent", canvas: "world-map" });
      expect(r1.data.changes?.created.length).toBeGreaterThan(0);
      // 空地图上建图：没有写入前快照，因此不给撤销入口。
      expect(r1.data.undo).toBeUndefined();
      expect(r1.data.createdJingweiEntryId).toBeTruthy();

      const entry = await createStoryJingweiEntryRepository(storage).getById("book-1", r1.data.createdJingweiEntryId!);
      expect(entry).toMatchObject({ title: "青云城", category: "locations", layer: "dynamic", status: "confirmed" });

      const [r2, r3] = await Promise.all([
        handleWorldMapWrite(
          { bookId: "book-1", mapAction: "upsert_location", location: { name: "白玉京", rel: { x: 0.6, y: 0.5 } }, base_revision: 1, reason: "并发写入 1" },
          { bookRoot, storage },
        ),
        handleWorldMapWrite(
          { bookId: "book-1", mapAction: "upsert_location", location: { name: "天剑山", rel: { x: 0.7, y: 0.4 } }, base_revision: 1, reason: "并发写入 2" },
          { bookRoot, storage },
        ),
      ]);
      const winners = [r2, r3].filter((r) => r.ok);
      const losers = [r2, r3].filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      const loser = losers[0]!;
      if (loser.ok) return;
      expect(loser.error).toBe("stale");
      expect(loser.data).toMatchObject({ reason: "stale", revision: 2, updatedBy: "agent" });
      expect(loser.data?.explanation?.whatHappened).toBeTruthy();
      expect(loser.data?.explanation?.suggestedAction).toContain("base_revision");

      const winner = winners[0]!;
      if (!winner.ok) return;
      expect(winner.data).toMatchObject({ revision: 2, previousRevision: 1, contentRevision: expect.any(String) });
      expect(winner.data.undo).toMatchObject({ kind: "world-map", revision: 2 });
      expect(winner.data.writeBeforeRevisionId).toBeTruthy();

      const history = await listWorldMapHistory(bookRoot);
      expect(history.some(({ id }) => id === winner.data.writeBeforeRevisionId)).toBe(true);

      // 缺 base_revision 的写操作要求先读后写。
      const missing = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "upsert_location", location: { name: "幽冥谷" }, reason: "缺基准" },
        { bookRoot, storage },
      );
      expect(missing).toMatchObject({ ok: false, error: "invalid", data: { reason: "invalid", revision: 2 } });

      // 旧字段 expectedRevision（内容指纹）兼容一个版本：对得上照常写，对不上按 stale 拒绝并提示改名。
      const legacyOk = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "upsert_location", location: { name: "幽冥谷" }, expectedRevision: winner.data.contentRevision!, reason: "旧调用方" },
        { bookRoot, storage },
      );
      expect(legacyOk).toMatchObject({ ok: true, data: { revision: 3 } });
      const legacyStale = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "upsert_location", location: { name: "落霞渡" }, expectedRevision: "stale-rev", reason: "旧调用方冲突" },
        { bookRoot, storage },
      );
      expect(legacyStale.ok).toBe(false);
      if (!legacyStale.ok) {
        expect(legacyStale.error).toBe("stale");
        expect(legacyStale.data?.explanation?.suggestedAction).toContain("base_revision");
      }
      // 签发制图令牌只读：可省略基准，给了过期基准则拒绝。
      expect(await handleWorldMapWrite({
        bookId: "book-1", mapAction: "propose_cartography_plan", base_revision: 1, reason: "准备底图",
      }, { bookRoot, storage })).toMatchObject({ ok: false, error: "stale" });

      const loaded = await loadWorldMap(bookRoot);
      expect(loaded.map.locations.map((l) => l.name).sort()).toEqual([...["青云城", "幽冥谷"], winner === r2 ? "白玉京" : "天剑山"].sort());
    } finally {
      storage.close();
    }
  });

  it("作者在面板手改后，AI 以旧基准写入返回 user_edited", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const first = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "upsert_location", location: { name: "青云城", rel: { x: 0.4, y: 0.3 } }, base_revision: 0, reason: "建图" },
        { bookRoot, storage },
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      // 作者经面板保存（默认 updatedBy=user）
      const loaded = await loadWorldMap(bookRoot);
      await saveWorldMap(bookRoot, {
        map: { ...loaded.map, locations: loaded.map.locations.map((loc) => ({ ...loc, summary: "作者补的说明" })) },
        expectedRevision: loaded.revision,
        enforceRevision: true,
      });
      const stale = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "upsert_location", location: { name: "白玉京" }, base_revision: first.data.revision as number, reason: "AI 跟进" },
        { bookRoot, storage },
      );
      expect(stale).toMatchObject({ ok: false, error: "user_edited", data: { reason: "user_edited", revision: 2, updatedBy: "user" } });
      if (!stale.ok) expect(stale.data?.explanation?.whyItMatters).toBeTruthy();
    } finally {
      storage.close();
    }
  });

  it("批量全成功或全失败，批内 `$别名` 可引用刚建的地点", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const writer = createSequentialWriter({ bookRoot, storage });
      const seed = await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "樊川区", kind: "city" }, reason: "建图" });
      expect(seed.ok).toBe(true);

      const failed = await writer.write({
        bookId: "book-1",
        mapAction: "batch",
        reason: "一批里有坏步骤",
        ops: [
          { op: "upsert_location", alias: "port", location: { name: "白沙渡", kind: "port" } },
          { op: "place_location", place: { location: "$nope", mapId: "root", pos: { u: 0.1, v: 0.1 } } },
        ],
      });
      expect(failed).toMatchObject({ ok: false, error: "invalid", data: { failedIndex: 1 } });
      expect((await loadWorldMap(bookRoot)).map.locations.map((l) => l.name)).toEqual(["樊川区"]);

      const rootMapId = (await loadWorldMap(bookRoot)).map.rootMapId;
      const ok = await writer.write({
        bookId: "book-1",
        mapAction: "batch",
        reason: "建渡口并连路",
        ops: [
          { op: "upsert_location", alias: "port", location: { name: "白沙渡", kind: "port" } },
          { op: "place_location", place: { location: "$port", mapId: rootMapId, pos: { u: 0.3, v: 0.6 } } },
          { op: "upsert_route", route: { from: "樊川区", to: "$port", distance: 12, distanceUnit: "km" } },
        ],
      });
      expect(ok.ok).toBe(true);
      if (!ok.ok) return;
      const map = (await loadWorldMap(bookRoot)).map;
      const port = map.locations.find((l) => l.name === "白沙渡")!;
      expect(ok.data.aliases).toEqual({ port: port.id });
      expect(port.placement).toMatchObject({ mapId: rootMapId });
      expect(map.edges).toHaveLength(1);
      // 一批只记一个版本、一次修订
      expect(ok.data.revision).toBe((seed.ok ? seed.data.revision as number : 0) + 1);
      expect(ok.data.applied.length).toBe(3);
    } finally {
      storage.close();
    }
  });

  it("作者固定（pinned）的位置 AI 不改，overridePinned 显式覆盖", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const writer = createSequentialWriter({ bookRoot, storage });
      const loc = await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "樊川区" }, reason: "建图" });
      if (!loc.ok) throw new Error("seed failed");
      const id = loc.data.touchedLocationIds![0]!;
      const rootMapId = (await loadWorldMap(bookRoot)).map.rootMapId;
      const placed = await writer.write({ bookId: "book-1", mapAction: "place_location", place: { location: id, mapId: rootMapId, pos: { u: 0.2, v: 0.2 } }, reason: "落位" });
      expect(placed.ok).toBe(true);
      // 作者在面板上把它钉住
      const loaded = await loadWorldMap(bookRoot);
      await saveWorldMap(bookRoot, {
        map: { ...loaded.map, locations: loaded.map.locations.map((l) => (l.id === id ? { ...l, pinned: true } : l)) },
        expectedRevision: loaded.revision,
        enforceRevision: true,
      });
      const afterPin = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "place_location", place: { location: id, mapId: rootMapId, pos: { u: 0.9, v: 0.9 } }, base_revision: writer.revision + 1, reason: "AI 想挪" },
        { bookRoot, storage },
      );
      expect(afterPin).toMatchObject({ ok: false, error: "author-locked-position" });
      expect((await loadWorldMap(bookRoot)).map.locations.find((l) => l.id === id)?.placement?.pos).toEqual({ u: 0.2, v: 0.2 });

      const overridden = await handleWorldMapWrite(
        { bookId: "book-1", mapAction: "place_location", place: { location: id, mapId: rootMapId, pos: { u: 0.9, v: 0.9 } }, base_revision: writer.revision + 1, overridePinned: true, reason: "作者同意后挪" },
        { bookRoot, storage },
      );
      expect(overridden.ok).toBe(true);
      expect((await loadWorldMap(bookRoot)).map.locations.find((l) => l.id === id)?.placement?.pos).toEqual({ u: 0.9, v: 0.9 });
    } finally {
      storage.close();
    }
  });

  it("undo_write 按写入前快照精确撤销一次 AI 写入；之后又被改过则拒绝整图覆盖", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const writer = createSequentialWriter({ bookRoot, storage });
      await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "樊川区" }, reason: "建图" });
      const second = await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "白沙渡" }, reason: "加渡口" });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      const versionId = second.data.undo!.versionId;

      const undone = await handleWorldMapWrite({ bookId: "book-1", mapAction: "undo_write", versionId, reason: "作者点了撤销" }, { bookRoot, storage });
      expect(undone).toMatchObject({ ok: true, data: { updatedBy: "restore", revision: (second.data.revision as number) + 1 } });
      if (undone.ok) expect(undone.data.changes?.removed.length).toBeGreaterThan(0);
      expect((await loadWorldMap(bookRoot)).map.locations.map((l) => l.name)).toEqual(["樊川区"]);

      // 再写一笔后撤销更早的版本：之后已有修改，拒绝覆盖
      const writer2 = createSequentialWriter({ bookRoot, storage }, (undone.ok ? undone.data.revision as number : 0));
      const third = await writer2.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "落霞渡" }, reason: "再加" });
      expect(third.ok).toBe(true);
      const blocked = await handleWorldMapWrite({ bookId: "book-1", mapAction: "undo_write", versionId, reason: "撤旧版" }, { bookRoot, storage });
      expect(blocked.ok).toBe(false);
      const missing = await handleWorldMapWrite({ bookId: "book-1", mapAction: "undo_write", versionId: "wmv_nope", reason: "找不到" }, { bookRoot, storage });
      expect(missing).toMatchObject({ ok: false, error: "not_found" });
    } finally {
      storage.close();
    }
  });

  it("v2 全部地图动作直接生效、落盘快照并可撤销回退（create_map / wrap_root_map / place_location / upsert_voyage / upsert_stage / rebuild_layer）", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const writer = createSequentialWriter({ bookRoot, storage });
      // 1. 先写入顶层地点（无坐标默认进托盘）
      const locRes = await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "樊川区", kind: "city" }, reason: "建首卷核心地区" });
      expect(locRes.ok).toBe(true);
      if (!locRes.ok) return;
      const fanchuanId = locRes.data.touchedLocationIds?.[0]!;
      expect(fanchuanId).toBeTruthy();

      const beforeCreate = await loadWorldMap(bookRoot);
      const rootMapId = beforeCreate.map.rootMapId;
      expect(beforeCreate.map.locations.find((l) => l.id === fanchuanId)?.placement).toBeUndefined();

      // 2. place_location：把托盘地点落到根图
      const placeRes = await writer.write({ bookId: "book-1", mapAction: "place_location", place: { location: fanchuanId, mapId: rootMapId, pos: { u: 0.42, v: 0.61 } }, reason: "落位樊川区" });
      expect(placeRes.ok).toBe(true);

      // 3. create_map：建子图（尺度 region + picture-2d）
      const childMapRes = await writer.write({
        bookId: "book-1",
        mapAction: "create_map",
        map: { name: "樊川细图", scaleTier: "region", kind: "picture-2d", parentMapId: rootMapId, representsLocationId: fanchuanId },
        reason: "展开樊川区平面图",
      });
      expect(childMapRes.ok).toBe(true);
      if (!childMapRes.ok) return;
      const childMapId = childMapRes.data.touchedMapIds?.[0]!;
      expect(childMapId).toBeTruthy();

      // 4. wrap_root_map：在原根图上方补一层星球图
      const wrapRes = await writer.write({ bookId: "book-1", mapAction: "wrap_root_map", wrap: { name: "地球", scaleTier: "planet", kind: "planet-3d" }, reason: "升维补星球顶层" });
      expect(wrapRes.ok).toBe(true);
      const afterWrap = await loadWorldMap(bookRoot);
      expect(afterWrap.map.maps.find((m) => m.id === afterWrap.map.rootMapId)?.name).toBe("地球");

      // 5. upsert_stage：直接生效（含莲花图 hub / petal 与校验防环）
      const hubStageRes = await writer.write({
        bookId: "book-1",
        mapAction: "upsert_stage",
        stage: {
          id: "stage-hub",
          name: "寒门助修 · 樊川",
          status: "confirmed",
          role: "hub",
          mapIds: [childMapId],
          chapterRange: { from: 1, to: 90 },
          protagonistStage: "胎息 → 练气三层",
          returnHook: "家中老铺与同窗债务仍在樊川",
        },
        reason: "登记首卷主舞台",
      });
      expect(hubStageRes.ok).toBe(true);

      // 悬空 hubStageId 应被 validateStageCard 拦截
      const badPetalRes = await writer.write({
        bookId: "book-1",
        mapAction: "upsert_stage",
        stage: { name: "无效花瓣舞台", role: "petal", hubStageId: "stage-non-existent", mapIds: [childMapId], chapterRange: { from: 91, to: 120 } },
        reason: "测试莲花图校验",
      });
      expect(badPetalRes.ok).toBe(false);

      // 6. upsert_voyage：登记航程
      const locMarsRes = await writer.write({ bookId: "book-1", mapAction: "upsert_location", location: { name: "火星前哨", kind: "port" }, reason: "补火星目的地" });
      expect(locMarsRes.ok).toBe(true);
      if (!locMarsRes.ok) return;
      const marsId = locMarsRes.data.touchedLocationIds?.[0]!;

      const voyageRes = await writer.write({
        bookId: "book-1",
        mapAction: "upsert_voyage",
        voyage: { name: "启明号 地火航线", fromLocationId: fanchuanId, toLocationId: marsId, departChapter: 321, arriveChapter: 326, durationHours: 1080, passengers: ["薛行之"] },
        reason: "登记太阳系航程",
      });
      expect(voyageRes.ok).toBe(true);

      // 7. rebuild_layer：旧图进 archivedMaps，且可从历史快照恢复
      const historyBeforeRebuild = await listWorldMapHistory(bookRoot);
      const rebuildRes = await writer.write({
        bookId: "book-1",
        mapAction: "rebuild_layer",
        rebuild: { mapId: childMapId, scaleTier: "city", kind: "sketch-2d", aspectMode: "fit" },
        reason: "改为手绘平面图",
      });
      expect(rebuildRes.ok).toBe(true);
      const afterRebuild = await loadWorldMap(bookRoot);
      expect(afterRebuild.map.archivedMaps.some((m) => m.id === childMapId)).toBe(true);
      expect(afterRebuild.map.stages.find((s) => s.id === "stage-hub")?.status).toBe("confirmed");
      expect(afterRebuild.map.voyages).toHaveLength(1);

      const historyAfterRebuild = await listWorldMapHistory(bookRoot);
      expect(historyAfterRebuild.length).toBeGreaterThan(historyBeforeRebuild.length);
      if (!rebuildRes.ok) return;
      const latestSnap = historyAfterRebuild.find(({ id }) => id === rebuildRes.data.writeBeforeRevisionId)!;
      const restored = await restoreWorldMapFromHistory(bookRoot, latestSnap.id, rebuildRes.data.contentRevision!);
      expect(restored.map.maps.some((m) => m.id === childMapId && m.kind === "picture-2d")).toBe(true);
    } finally {
      storage.close();
    }
  });
});
