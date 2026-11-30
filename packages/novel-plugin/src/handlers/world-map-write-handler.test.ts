import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import { listWorldMapHistory, loadWorldMap } from "../engine/world-map/store.js";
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
        status: "needs-review",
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
});
