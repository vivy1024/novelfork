import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { listWorldMapHistory, loadWorldMap, restoreWorldMapFromHistory } from "../engine/world-map/store.js";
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

describe("handleWorldMapWrite (Slice 1B-1)", () => {
  it("首次写入可新建世界地图、创建 dynamic/needs-review 经纬条目并保留快照", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      const r1 = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_location",
          location: { name: "青云城", rel: { x: 0.4, y: 0.3 }, createJingweiEntry: true, summary: "北境重镇" },
          reason: "第 1 章登场",
        },
        { bookRoot, storage },
      );
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.renderer).toBe("generic");
      expect(r1.data.createdJingweiEntryId).toBeTruthy();

      const entry = await createStoryJingweiEntryRepository(storage).getById("book-1", r1.data.createdJingweiEntryId!);
      expect(entry).toMatchObject({
        title: "青云城",
        category: "locations",
        layer: "dynamic",
        status: "confirmed",
      });

      // 第二次写入产生历史快照，且串行并发两笔都成功落盘
      const [r2, r3] = await Promise.all([
        handleWorldMapWrite(
          {
            bookId: "book-1",
            mapAction: "upsert_location",
            location: { name: "白玉京", rel: { x: 0.6, y: 0.5 } },
            reason: "并发写入 1",
          },
          { bookRoot, storage },
        ),
        handleWorldMapWrite(
          {
            bookId: "book-1",
            mapAction: "upsert_location",
            location: { name: "天剑山", rel: { x: 0.7, y: 0.4 } },
            reason: "并发写入 2",
          },
          { bookRoot, storage },
        ),
      ]);
      expect(r2.ok).toBe(true);
      expect(r3.ok).toBe(true);

      const loaded = await loadWorldMap(bookRoot);
      expect(loaded.map.locations.map((l) => l.name).sort()).toEqual(["天剑山", "白玉京", "青云城"]);
      const history = await listWorldMapHistory(bookRoot);
      expect(history.length).toBeGreaterThanOrEqual(2);

      // 过期 expectedRevision 返回冲突
      const conflict = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_location",
          location: { name: "幽冥谷" },
          expectedRevision: "stale-rev",
          reason: "并发冲突测试",
        },
        { bookRoot, storage },
      );
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.error).toBe("WORLD_MAP_REVISION_CONFLICT");
    } finally {
      storage.close();
    }
  });

  it("v2 全部地图动作直接生效、落盘快照并可撤销回退（create_map / wrap_root_map / place_location / upsert_voyage / upsert_stage / rebuild_layer）", async () => {
    const { bookRoot, storage } = await makeTempEnv();
    try {
      // 1. 先写入顶层地点（无坐标默认进托盘）
      const locRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_location",
          location: { name: "樊川区", kind: "city" },
          reason: "建首卷核心地区",
        },
        { bookRoot, storage },
      );
      expect(locRes.ok).toBe(true);
      if (!locRes.ok) return;
      const fanchuanId = locRes.data.touchedLocationIds?.[0]!;
      expect(fanchuanId).toBeTruthy();

      const beforeCreate = await loadWorldMap(bookRoot);
      const rootMapId = beforeCreate.map.rootMapId;
      expect(beforeCreate.map.locations.find((l) => l.id === fanchuanId)?.placement).toBeUndefined();

      // 2. place_location：把托盘地点落到根图
      const placeRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "place_location",
          place: { location: fanchuanId, mapId: rootMapId, pos: { u: 0.42, v: 0.61 } },
          reason: "落位樊川区",
        },
        { bookRoot, storage },
      );
      expect(placeRes.ok).toBe(true);

      // 3. create_map：建子图（尺度 region + picture-2d）
      const childMapRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "create_map",
          map: {
            name: "樊川细图",
            scaleTier: "region",
            kind: "picture-2d",
            parentMapId: rootMapId,
            representsLocationId: fanchuanId,
          },
          reason: "展开樊川区平面图",
        },
        { bookRoot, storage },
      );
      expect(childMapRes.ok).toBe(true);
      if (!childMapRes.ok) return;
      const childMapId = childMapRes.data.touchedMapIds?.[0]!;
      expect(childMapId).toBeTruthy();

      // 4. wrap_root_map：在原根图上方补一层星球图
      const wrapRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "wrap_root_map",
          wrap: { name: "地球", scaleTier: "planet", kind: "planet-3d" },
          reason: "升维补星球顶层",
        },
        { bookRoot, storage },
      );
      expect(wrapRes.ok).toBe(true);
      const afterWrap = await loadWorldMap(bookRoot);
      expect(afterWrap.map.maps.find((m) => m.id === afterWrap.map.rootMapId)?.name).toBe("地球");

      // 5. upsert_stage：直接生效（含莲花图 hub / petal 与校验防环）
      const hubStageRes = await handleWorldMapWrite(
        {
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
        },
        { bookRoot, storage },
      );
      expect(hubStageRes.ok).toBe(true);

      // 悬空 hubStageId 应被 validateStageCard 拦截
      const badPetalRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_stage",
          stage: {
            name: "无效花瓣舞台",
            role: "petal",
            hubStageId: "stage-non-existent",
            mapIds: [childMapId],
            chapterRange: { from: 91, to: 120 },
          },
          reason: "测试莲花图校验",
        },
        { bookRoot, storage },
      );
      expect(badPetalRes.ok).toBe(false);

      // 6. upsert_voyage：登记航程
      const locMarsRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_location",
          location: { name: "火星前哨", kind: "port" },
          reason: "补火星目的地",
        },
        { bookRoot, storage },
      );
      expect(locMarsRes.ok).toBe(true);
      if (!locMarsRes.ok) return;
      const marsId = locMarsRes.data.touchedLocationIds?.[0]!;

      const voyageRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "upsert_voyage",
          voyage: {
            name: "启明号 地火航线",
            fromLocationId: fanchuanId,
            toLocationId: marsId,
            departChapter: 321,
            arriveChapter: 326,
            durationHours: 1080,
            passengers: ["薛行之"],
          },
          reason: "登记太阳系航程",
        },
        { bookRoot, storage },
      );
      expect(voyageRes.ok).toBe(true);

      // 7. rebuild_layer：重建樊川细图（city/sketch-2d）——先改尺度为 city 再重建为 sketch-2d，旧图进 archivedMaps，且可从历史快照恢复
      const historyBeforeRebuild = await listWorldMapHistory(bookRoot);
      const rebuildRes = await handleWorldMapWrite(
        {
          bookId: "book-1",
          mapAction: "rebuild_layer",
          rebuild: { mapId: childMapId, scaleTier: "city", kind: "sketch-2d", aspectMode: "fit" },
          reason: "改为手绘平面图",
        },
        { bookRoot, storage },
      );
      expect(rebuildRes.ok).toBe(true);
      const afterRebuild = await loadWorldMap(bookRoot);
      expect(afterRebuild.map.archivedMaps.some((m) => m.id === childMapId)).toBe(true);
      expect(afterRebuild.map.stages.find((s) => s.id === "stage-hub")?.status).toBe("confirmed");
      expect(afterRebuild.map.voyages).toHaveLength(1);

      const historyAfterRebuild = await listWorldMapHistory(bookRoot);
      expect(historyAfterRebuild.length).toBeGreaterThan(historyBeforeRebuild.length);
      const latestSnap = historyAfterRebuild[0]!;
      const restored = await restoreWorldMapFromHistory(bookRoot, latestSnap.id);
      expect(restored.map.maps.some((m) => m.id === childMapId && m.kind === "picture-2d")).toBe(true);
    } finally {
      storage.close();
    }
  });
});
