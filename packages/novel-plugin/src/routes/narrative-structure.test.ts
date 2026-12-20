/**
 * 叙事结构聚合路由（Narrative Structure）行为契约与单测。
 *
 * 验证：
 * 1. 空书返回默认空集合，ok=true，不报 500；
 * 2. 卷大纲、章节与张力分、场景（含 0036 补齐字段）、剧情线、挂载关系、伏笔债务、实体全部单次取全；
 * 3. 伏笔债务排序与判定正确（超期优先）；
 * 4. 拒绝空 bookId。
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { buildCarrierTree } from "../engine/narrative-taxonomy/scene-trees.js";
import { createScene, createStoryline, mountSceneToStoryline } from "../engine/narrative-memory/scene-store.js";
import { ensureNarrativeMemorySchema } from "../engine/narrative-memory/storage.js";
import { chapterContentFingerprint, recordChapterSettlement } from "../engine/narrative-memory/settlement-idempotency.js";
import { createEmptyWorldMap } from "../engine/world-map/types.js";
import { createNarrativeStructureRouter } from "./narrative-structure.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-structure-test-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("GET /api/books/:bookId/narrative-structure", () => {
  it("空书返回空集合而非报错", async () => {
    const storage = await createStorage();
    try {
      const app = createNarrativeStructureRouter({ storage });
      const res = await app.request("/api/books/empty-book/narrative-structure");
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.bookId).toBe("empty-book");
      expect(body.currentChapter).toBe(0);
      expect(body.volumes).toEqual([]);
      expect(body.chapters).toEqual([]);
      expect(body.scenes).toEqual([]);
      expect(body.storylines).toEqual([]);
      expect(body.mounts).toEqual([]);
      expect(body.foreshadows).toEqual([]);
      expect(body.entities).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("单次请求返回全部叙事结构字段，来源与关联准确", async () => {
    const storage = await createStorage();
    try {
      const bookId = "test-book-structure";
      const now = Date.now();

      // 0. 注入作品记录（外键约束所需）
      storage.sqlite.exec(`
        INSERT INTO book (id, name, created_at, updated_at)
        VALUES ('${bookId}', '测试结构专著', ${now}, ${now});
      `);

      // 1. 注入已采纳章节
      storage.sqlite.exec(`
        INSERT INTO writing_resource (id, book_id, type, status, chapter_number, title, content, created_at, updated_at)
        VALUES
          ('ch-1', '${bookId}', 'chapter', 'accepted', 1, '第一章：风起', '第一章正文内容...', ${now}, ${now}),
          ('ch-2', '${bookId}', 'chapter', 'accepted', 2, '第二章：云涌', '第二章正文较长内容，字数更多...', ${now}, ${now});
      `);

      // 2. 注入张力评分
      storage.sqlite.exec(`
        INSERT INTO narrative_structure_score (id, book_id, chapter_number, feature_id, dimension, value, numeric_value, recorded_at)
        VALUES
          ('score-1', '${bookId}', 1, 'f-1', 'tension', '75', 75.0, ${now}),
          ('score-2', '${bookId}', 2, 'f-2', 'tension', '88', 88.5, ${now});
      `);

      // 3. 注入卷大纲（经纬 outline 条目）
      const volumePayload = {
        volumes: [
          {
            id: "vol-1",
            title: "第一卷：青云之变",
            chapterRange: { from: 1, to: 30 },
            status: "active",
            goal: "走出新手村，查清家族血案",
            mainlineBeats: ["大宴受辱", "后山得宝", "击杀外门恶霸"],
          },
        ],
      };
      storage.sqlite.exec(`
        INSERT INTO story_jingwei_section (id, book_id, key, name, "order", created_at, updated_at)
        VALUES ('sec-outline', '${bookId}', 'outline', '大纲卷次', 1, ${now}, ${now});

        INSERT INTO story_jingwei_entry (id, section_id, book_id, category, title, fields_json, created_at, updated_at)
        VALUES ('entry-vol-1', 'sec-outline', '${bookId}', 'outline', '卷纲', '${JSON.stringify(volumePayload)}', ${now}, ${now});
      `);

      // 4. 注入剧情线与场景（含 0036 新列与正交挂载）
      const mainLine = createStoryline(storage, { bookId, name: "主线：复仇", kind: "main" }).data!;
      const subLine = createStoryline(storage, { bookId, name: "支线：寻剑", kind: "sub" }).data!;

      const scene1 = createScene(storage, {
        bookId,
        chapterNumber: 1,
        ordinal: 1,
        title: "祠堂夜读",
        conflict: "被恶管家刁难",
        mood: "压抑后反弹",
        outcome: "暗中立誓",
        characters: ["萧炎", "恶管家"],
        hooksPlanted: ["黑戒微光"],
      }).data!;

      mountSceneToStoryline(storage, scene1.id, mainLine.id, "primary");
      mountSceneToStoryline(storage, scene1.id, subLine.id, "supporting");

      // 5. 注入伏笔经纬条目
      const foreshadowEntry = {
        plantedChapter: 1,
        status: "planted",
      };
      storage.sqlite.exec(`
        INSERT INTO story_jingwei_section (id, book_id, key, name, "order", created_at, updated_at)
        VALUES ('sec-foreshadow', '${bookId}', 'foreshadowing', '伏笔库', 2, ${now}, ${now});

        INSERT INTO story_jingwei_entry (id, section_id, book_id, category, title, fields_json, created_at, updated_at)
        VALUES ('entry-fs-1', 'sec-foreshadow', '${bookId}', 'foreshadowing', '黑戒来历之谜', '${JSON.stringify(foreshadowEntry)}', ${now}, ${now});
      `);

      // 6. 注入实体
      storage.sqlite.exec(`
        INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, first_chapter, last_chapter, created_at, updated_at)
        VALUES ('ent-1', '${bookId}', '萧炎', 'character', 1, 2, '${new Date().toISOString()}', '${new Date().toISOString()}');
      `);

      // 发起真实 HTTP 请求测试
      const app = createNarrativeStructureRouter({ storage });
      const res = await app.request(`/api/books/${bookId}/narrative-structure`);
      expect(res.status).toBe(200);

      const body = await res.json() as Record<string, any>;
      expect(body.ok).toBe(true);
      expect(body.bookId).toBe(bookId);
      expect(body.currentChapter).toBe(2);

      // 卷验证
      expect(body.volumes.length).toBe(1);
      expect(body.volumes[0].title).toBe("第一卷：青云之变");
      expect(body.volumes[0].mainlineBeats).toEqual(["大宴受辱", "后山得宝", "击杀外门恶霸"]);

      // 章节与张力分
      expect(body.chapters.length).toBe(2);
      expect(body.chapters[0].number).toBe(1);
      expect(body.chapters[0].tensionScore).toBe(75.0);
      expect(body.chapters[1].number).toBe(2);
      expect(body.chapters[1].tensionScore).toBe(88.5);

      // 场景（含任务 1 新字段）
      expect(body.scenes.length).toBe(1);
      expect(body.scenes[0].title).toBe("祠堂夜读");
      expect(body.scenes[0].conflict).toBe("被恶管家刁难");
      expect(body.scenes[0].characters).toEqual(["萧炎", "恶管家"]);
      expect(body.scenes[0].hooksPlanted).toEqual(["黑戒微光"]);

      // 剧情线与挂载
      expect(body.storylines.length).toBe(2);
      expect(body.mounts.length).toBe(2);
      expect(body.mounts.some((m: any) => m.sceneId === scene1.id && m.storylineId === mainLine.id && m.role === "primary")).toBe(true);

      // 伏笔债务计算
      expect(body.foreshadows.length).toBe(1);
      expect(body.foreshadows[0].title).toBe("黑戒来历之谜");
      expect(body.foreshadows[0].plantedChapter).toBe(1);
      expect(body.foreshadows[0].chaptersPending).toBe(1);

      // 实体
      expect(body.entities.length).toBe(1);
      expect(body.entities[0].canonicalName).toBe("萧炎");

    } finally {
      storage.close();
    }
  });

  it("章节以 chapters/index.json 为准：新书的文件章节进快照，当前章与伏笔悬置按它算；软删的旧行不算", async () => {
    const storage = await createStorage();
    try {
      const bookId = "file-chapter-book";
      const now = Date.now();
      storage.sqlite.exec(`INSERT INTO book (id, name, created_at, updated_at) VALUES ('${bookId}', '文件章节书', ${now}, ${now});`);
      // 旧表里只剩一条已软删的第 9 章：不得冒出来。
      storage.sqlite.exec(`
        INSERT INTO writing_resource (id, book_id, type, status, chapter_number, title, content, created_at, updated_at, deleted_at)
        VALUES ('ch-9', '${bookId}', 'chapter', 'accepted', 9, '已删的章', '旧正文', ${now}, ${now}, ${now});
      `);
      storage.sqlite.exec(`
        INSERT INTO story_jingwei_section (id, book_id, key, name, "order", created_at, updated_at)
        VALUES ('sec-hook', '${bookId}', 'foreshadowing', '伏笔', 1, ${now}, ${now});
        INSERT INTO story_jingwei_entry (id, section_id, book_id, category, title, fields_json, created_at, updated_at)
        VALUES ('hook-1', 'sec-hook', '${bookId}', 'foreshadowing', '停摆的钟', '${JSON.stringify({ status: "已埋设", plantedChapter: 1 })}', ${now}, ${now});
      `);

      const bookRoot = join(tmpdir(), `novelfork-structure-files-${crypto.randomUUID()}`);
      tempDirs.push(bookRoot);
      await mkdir(join(bookRoot, "chapters"), { recursive: true });
      await writeFile(join(bookRoot, "chapters", "index.json"), JSON.stringify([
        { number: 1, title: "雨夜", fileName: "卷01/0001_雨夜.md", wordCount: 120, updatedAt: new Date(now).toISOString() },
        { number: 2, title: "旧站台", fileName: "卷01/0002_旧站台.md", wordCount: 80, updatedAt: new Date(now).toISOString() },
        { number: 7, title: "雾钟", fileName: "卷02/0007_雾钟.md", wordCount: 60, updatedAt: new Date(now).toISOString() },
      ]), "utf8");

      const app = createNarrativeStructureRouter({ storage, resolveBookRoot: () => bookRoot });
      const body = await (await app.request(`/api/books/${bookId}/narrative-structure`)).json() as {
        currentChapter: number;
        chapters: Array<{ number: number; title: string; wordCount: number }>;
        foreshadows: Array<{ title: string; chaptersPending?: number }>;
      };
      expect(body.chapters.map((chapter) => [chapter.number, chapter.title, chapter.wordCount])).toEqual([
        [1, "雨夜", 120],
        [2, "旧站台", 80],
        [7, "雾钟", 60],
      ]);
      expect(body.currentChapter).toBe(7);
      expect(body.foreshadows.find((debt) => debt.title === "停摆的钟")?.chaptersPending).toBe(6);

      // 没给书籍目录（或目录读不到）时退回旧表，不报 500。
      const legacyOnly = await createNarrativeStructureRouter({ storage }).request(`/api/books/${bookId}/narrative-structure`);
      expect(legacyOnly.status).toBe(200);
      expect(((await legacyOnly.json()) as { chapters: unknown[] }).chapters).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("拒绝空 bookId", async () => {
    const storage = await createStorage();
    try {
      const app = createNarrativeStructureRouter({ storage });
      const res = await app.request("/api/books/%20/narrative-structure");
      expect(res.status).toBe(400);
    } finally {
      storage.close();
    }
  });
});

describe("GET /api/books/:bookId/narrative-structure 伏笔阈值按书设置", () => {
  async function seedBook(storage: StorageDatabase, bookId: string): Promise<void> {
    const now = Date.now();
    storage.sqlite.exec(`
      INSERT INTO book (id, name, created_at, updated_at) VALUES ('${bookId}', '阈值测试', ${now}, ${now});
      INSERT INTO writing_resource (id, book_id, type, status, chapter_number, title, content, created_at, updated_at)
      VALUES
        ('${bookId}-ch-1', '${bookId}', 'chapter', 'accepted', 1, '第一章', '正文', ${now}, ${now}),
        ('${bookId}-ch-2', '${bookId}', 'chapter', 'accepted', 2, '第二章', '正文', ${now}, ${now}),
        ('${bookId}-ch-3', '${bookId}', 'chapter', 'accepted', 3, '第三章', '正文', ${now}, ${now});
      INSERT INTO story_jingwei_section (id, book_id, key, name, "order", created_at, updated_at)
      VALUES ('${bookId}-sec', '${bookId}', 'foreshadowing', '伏笔库', 1, ${now}, ${now});
      INSERT INTO story_jingwei_entry (id, section_id, book_id, category, title, fields_json, created_at, updated_at)
      VALUES ('${bookId}-fs', '${bookId}-sec', '${bookId}', 'foreshadowing', '断剑之谜', '{"plantedChapter":1,"status":"planted"}', ${now}, ${now});
    `);
  }

  it("作者在 book.json 设置的阈值决定伏笔判定，并随快照返回", async () => {
    const storage = await createStorage();
    try {
      await seedBook(storage, "fast-book");
      const app = createNarrativeStructureRouter({
        storage,
        loadBookConfig: async () => ({ foreshadowDebtThresholds: { watchChapters: 1, overdueChapters: 2 } }),
      });
      const body = await (await app.request("/api/books/fast-book/narrative-structure")).json() as any;
      // 悬置 2 章：默认阈值下还是 ok，这本书把超期线设为 2 章，所以已超期。
      // 旧字段按每章字数映射为节奏档案的作者覆写，仍优先于规则默认；到期提前量取节奏档案。
      expect(body.foreshadowThresholds).toEqual({ watchChapters: 1, overdueChapters: 2, dueWindowChapters: 2 });
      expect(body.foreshadows[0].chaptersPending).toBe(2);
      expect(body.foreshadows[0].urgency).toBe("overdue");
    } finally {
      storage.close();
    }
  });

  it("没设置、设置不合法或读不到 book.json 时用默认阈值，快照照常返回", async () => {
    const storage = await createStorage();
    try {
      await seedBook(storage, "default-book");
      const loaders = [
        undefined,
        async () => ({}),
        async () => ({ foreshadowDebtThresholds: { watchChapters: 8, overdueChapters: 3 } }),
        async () => {
          throw new Error("book.json 损坏");
        },
      ];
      for (const loadBookConfig of loaders) {
        const app = createNarrativeStructureRouter({ storage, ...(loadBookConfig ? { loadBookConfig } : {}) });
        const res = await app.request("/api/books/default-book/narrative-structure");
        expect(res.status).toBe(200);
        const body = await res.json() as any;
        // 节奏档案规则默认（每章 3000 字）：留意 1 万字 ≈ 4 章，逾期 3 万字 = 10 章，到期提前 6000 字 = 2 章。
        expect(body.foreshadowThresholds).toEqual({ watchChapters: 4, overdueChapters: 10, dueWindowChapters: 2 });
        expect(body.foreshadows[0].urgency).toBe("ok");
      }
    } finally {
      storage.close();
    }
  });
});

describe("GET /api/books/:bookId/narrative-structure/foreshadowing/:entryId/evidence", () => {
  const url = (bookId = "book-a", entryId = "hook") =>
    `/api/books/${bookId}/narrative-structure/foreshadowing/${entryId}/evidence`;

  async function fixture(storage: StorageDatabase, map?: ReturnType<typeof createEmptyWorldMap>) {
    const bookRoot = join(tmpdir(), `novelfork-hook-${crypto.randomUUID()}`);
    if (map) {
      await mkdir(join(bookRoot, "story"), { recursive: true });
      await writeFile(join(bookRoot, "story", "world-map.json"), JSON.stringify(map));
    }
    tempDirs.push(bookRoot);
    const chapters = join(bookRoot, "chapters");
    await mkdir(chapters, { recursive: true });
    const index = [];
    for (const [i, text] of ["钟停了。", "水滴。水滴。", "灯暗了。", "钟声再起。"].entries()) {
      const fileName = `000${i + 1}_雨.md`;
      await writeFile(join(chapters, fileName), text, "utf8");
      index.push({ number: i + 1, fileName, title: "雨", wordCount: text.length, updatedAt: new Date().toISOString() });
    }
    await writeFile(join(chapters, "index.json"), JSON.stringify(index), "utf8");
    storage.sqlite.exec(`
      INSERT INTO book (id, name, created_at, updated_at) VALUES ('book-a', '甲', 1, 1), ('book-b', '乙', 1, 1);
      INSERT INTO story_jingwei_section (id, book_id, key, name, "order", created_at, updated_at)
        VALUES ('a', 'book-a', 'foreshadowing', '甲', 1, 1, 1), ('b', 'book-b', 'foreshadowing', '乙', 1, 1, 1);
      INSERT INTO story_jingwei_entry (id, section_id, book_id, category, title, created_at, updated_at) VALUES
        ('hook', 'a', 'book-a', 'foreshadowing', '钟的最终真相', 1, 1),
        ('empty', 'a', 'book-a', 'foreshadow', '第九章', 1, 1),
        ('actor', 'a', 'book-a', 'character', '后来的名字', 1, 1),
        ('place', 'a', 'book-a', 'locations', '钟楼', 1, 1),
        ('later', 'a', 'book-a', 'locations', '未来地点', 1, 1),
        ('static', 'a', 'book-a', 'characters', '无日期关联', 1, 1),
        ('deleted', 'a', 'book-a', 'characters', '已删', 1, 1),
        ('unlinked', 'a', 'book-a', 'locations', '钟楼', 1, 1),
        ('foreign', 'b', 'book-b', 'characters', '后来的名字', 1, 1);
      UPDATE story_jingwei_entry SET deleted_at = 2 WHERE id = 'deleted';
      UPDATE story_jingwei_entry SET fields_json = '{"status":"已回收","plantedChapter":1,"triggerChapter":3,"payoffChapter":4,"targetChapter":2}',
        source_refs_json = '[{"chapterNumber":1,"excerpt":"钟停了。"},{"chapterNumber":5,"excerpt":"未来原句"}]',
        related_chapter_numbers_json = '[1,5,6,6,0]', related_entry_ids_json = '["static","deleted","missing","foreign"]' WHERE id = 'hook';
    `);
    return createNarrativeStructureRouter({ storage, loadBookConfig: async (id) => ({ id }), resolveBookRoot: () => bookRoot });
  }

  function addEvents(storage: StorageDatabase) {
    ensureNarrativeMemorySchema(storage);
    storage.sqlite.exec(`
      INSERT INTO narrative_event (id, book_id, chapter_number, event_type, subject_entry_id, object_entry_id, evidence_text, status,
        subject, predicate, object, confidence, source, risk_level, created_at) VALUES
        ('progress', 'book-a', 2, 'hook_progressed', 'hook', 'actor', '水滴。', 'applied', '原名', '提及', '钟楼', 1, 'settle', 'low', '1'),
        ('trigger', 'book-a', 3, 'hook_triggered', 'hook', 'foreign', '手写摘要', 'applied', '原名', '触发', '钟楼', 1, 'settle', 'low', '2'),
        ('payoff', 'book-a', 4, 'hook_resolved', 'hook', 'later', '钟声再起。', 'applied', '原名', '回收', '钟楼', 1, 'settle', 'low', '3'),
        ('same-name', 'book-a', 1, 'hook_planted', NULL, 'later', '钟停了。', 'applied', '钟的最终真相', '埋设', '钟楼', 1, 'settle', 'low', '4'),
        ('pending', 'book-a', 1, 'hook_resolved', 'hook', 'later', '钟停了。', 'pending', '原名', '回收', '钟楼', 1, 'settle', 'low', '5'),
        ('other', 'book-b', 1, 'hook_planted', 'hook', 'later', '钟停了。', 'applied', '原名', '埋设', '钟楼', 1, 'settle', 'low', '6');
      INSERT INTO narrative_entity (id, book_id, canonical_name, entity_type, entry_id, created_at, updated_at)
        VALUES ('entity', 'book-a', '原地名', 'location', 'place', 1, 1);
      INSERT INTO narrative_event_participant (event_id, book_id, entity_id) VALUES ('progress', 'book-a', 'entity');
    `);
  }

  it("只返回同书明示关联；原句须唯一匹配，不将摘要、重复句、缺失章节当成可定位原文", async () => {
    const storage = await createStorage();
    try {
      const app = await fixture(storage);
      addEvents(storage);
      storage.sqlite.exec("PRAGMA query_only = ON");
      const response = await app.request(url());
      expect(response.status).toBe(200);
      const body = await response.json() as { relatedEntries: unknown[] };
      expect(body).toMatchObject({ ok: true, bookId: "book-a", entryId: "hook", chapter: null });
      expect(body).toHaveProperty("evidence", [
        { source: "jingwei", stage: "planted", chapterNumber: 1, chapterAvailable: true, quote: "钟停了。" },
        { source: "event", stage: "progressed", eventId: "progress", chapterNumber: 2, chapterAvailable: true },
        { source: "jingwei", stage: "triggered", chapterNumber: 3, chapterAvailable: true },
        { source: "event", stage: "triggered", eventId: "trigger", chapterNumber: 3, chapterAvailable: true },
        { source: "jingwei", stage: "resolved", chapterNumber: 4, chapterAvailable: true },
        { source: "event", stage: "resolved", eventId: "payoff", chapterNumber: 4, chapterAvailable: true, quote: "钟声再起。" },
        { source: "jingwei", stage: "reference", chapterNumber: 5, chapterAvailable: false },
        { source: "jingwei", stage: "reference", chapterNumber: 6, chapterAvailable: false },
      ]);
      expect(body.relatedEntries).toHaveLength(4);
      expect(body.relatedEntries).toEqual(expect.arrayContaining([
        { entryId: "static", category: "characters", title: "无日期关联" },
        { entryId: "actor", category: "characters", title: "后来的名字" },
        { entryId: "place", category: "locations", title: "钟楼" },
        { entryId: "later", category: "locations", title: "未来地点" },
      ]));
    } finally {
      storage.close();
    }
  });

  it.each([false, true])("显式请求关联才解析地图，角色只取有效 ID；重复绑定不猜目标（重复：%s）", async duplicate => {
    const storage = await createStorage();
    try {
      const map = createEmptyWorldMap();
      map.locations.push(
        { id: "tower", name: "旧称", kind: "city", jingweiEntryId: "place" },
        { id: "same-name", name: "钟楼", kind: "city", jingweiEntryId: "unlinked" },
        { id: "pending", name: "待确认", kind: "city", jingweiEntryId: "place", provenance: { source: "ai", status: "needs-review" } },
      );
      if (duplicate) map.locations.push({ id: "duplicate", name: "城", kind: "city", jingweiEntryId: "place" });
      const app = await fixture(storage, map);
      addEvents(storage);
      const linked = `${url()}?includeLinks=1`;
      expect(await (await app.request(linked)).json()).not.toHaveProperty("worldLocationId"); // 两个地点条目
      storage.sqlite.exec("UPDATE narrative_event SET status='pending' WHERE id='payoff'; PRAGMA query_only = ON");
      const result = await (await app.request(linked)).json();
      expect(result).toHaveProperty("relatedCharacterEntryIds", ["actor", "static"]);
      if (duplicate) expect(result).not.toHaveProperty("worldLocationId");
      else expect(result).toHaveProperty("worldLocationId", "tower");
      const history = await (await app.request(`${linked}&chapter=2`)).json();
      expect(history).toHaveProperty("relatedCharacterEntryIds", ["actor"]);
      expect(history).not.toHaveProperty("worldLocationId");
      const plain = await (await app.request(url())).json();
      expect(plain).not.toHaveProperty("relatedCharacterEntryIds");
      expect(plain).not.toHaveProperty("worldLocationId");
      for (const query of ["includeLinks=0", "includeLinks=1&includeLinks=1", "includeLinks=1&perspective=pov"]) {
        expect((await app.request(`${url()}?${query}`)).status).toBe(400);
      }
    } finally {
      storage.close();
    }
  });

  it("历史截止章含本章；不返回今天的状态、标题、无日期关联、未来证据或失效结算的关联", async () => {
    const storage = await createStorage();
    try {
      const app = await fixture(storage);
      addEvents(storage);
      const res = await app.request(`${url()}?chapter=2`);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = await res.json() as { relatedEntries: unknown[] };
      expect(body.relatedEntries).toHaveLength(2);
      expect(body).toEqual({
        ok: true, bookId: "book-a", entryId: "hook", chapter: 2,
        evidence: [
          { source: "jingwei", stage: "planted", chapterNumber: 1, chapterAvailable: true, quote: "钟停了。" },
          { source: "event", stage: "progressed", eventId: "progress", chapterNumber: 2, chapterAvailable: true },
        ],
        relatedEntries: expect.arrayContaining([{ entryId: "actor", category: "characters" }, { entryId: "place", category: "locations" }]),
      });
      recordChapterSettlement(storage, {
        bookId: "book-a", chapterNumber: 2, contentFingerprint: chapterContentFingerprint("改稿前"),
        eventIds: ["progress"], settledAt: new Date().toISOString(),
      });
      const stale = await app.request(`${url()}?chapter=2`);
      expect(await stale.json()).toEqual({
        ok: true, bookId: "book-a", entryId: "hook", chapter: 2,
        evidence: [{ source: "jingwei", stage: "planted", chapterNumber: 1, chapterAvailable: true, quote: "钟停了。" }], relatedEntries: [],
      });
    } finally {
      storage.close();
    }
  });

  it.each(["narrative_event_participant", "narrative_entity"])("旧库缺 %s 时保留直连；仅提及和排期都不能充当回收", async (table) => {
    const storage = await createStorage();
    try {
      const app = await fixture(storage);
      addEvents(storage);
      storage.sqlite.exec(`
        ALTER TABLE ${table} RENAME TO legacy_index;
        UPDATE story_jingwei_entry SET fields_json = '{"status":"planted","targetChapter":2}',
          related_chapter_numbers_json = '[2]', source_refs_json = '[]' WHERE id = 'hook';
        UPDATE narrative_event SET event_type = 'foreshadow_scheduled' WHERE id IN ('trigger','payoff');
        PRAGMA query_only = ON;
      `);
      const response = await app.request(url());
      expect(response.status).toBe(200);
      const body = await response.json() as { relatedEntries: unknown[] };
      expect(body.relatedEntries).toHaveLength(2);
      expect(body.relatedEntries).toEqual(expect.arrayContaining([
        { entryId: "actor", category: "characters", title: "后来的名字" },
        { entryId: "static", category: "characters", title: "无日期关联" },
      ]));
      expect(body).toHaveProperty("evidence", [
        { source: "jingwei", stage: "reference", chapterNumber: 2, chapterAvailable: true },
        { source: "event", stage: "progressed", eventId: "progress", chapterNumber: 2, chapterAvailable: true },
      ]);
    } finally {
      storage.close();
    }
  });

  it("旧书没有记忆表也不建表，空伏笔不从标题猜章节；跨书、已删和非伏笔统一 404", async () => {
    const storage = await createStorage();
    try {
      const app = await fixture(storage);
      storage.sqlite.exec("PRAGMA query_only = ON");
      const res = await app.request(url("book-a", "empty"));
      expect(await res.json()).toEqual({ ok: true, bookId: "book-a", entryId: "empty", chapter: null, evidence: [], relatedEntries: [] });
      for (const path of [url("book-b"), url("book-a", "deleted"), url("book-a", "actor"), url("book-a", "missing")]) {
        const response = await app.request(path);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "foreshadow-not-found", explanation: expect.any(String) });
      }
    } finally {
      storage.close();
    }
  });

  it("非法参数及错配、缺失的服务端配置不回落到整书数据", async () => {
    const storage = await createStorage();
    try {
      const app = createNarrativeStructureRouter({ storage });
      for (const query of ["", "0", "-1", "2.3", "2e2", "9007199254740992", "1&chapter=2"]) {
        expect((await app.request(`${url()}?chapter=${query}`)).status).toBe(400);
      }
      for (const path of [url("%20"), url("book-a", "%20"), url("book-a", "bad%2Fid"), `${url()}?perspective=reader`]) {
        expect((await app.request(path)).status).toBe(400);
      }
      expect((await app.request(url())).status).toBe(503);
      const wrongBook = createNarrativeStructureRouter({ storage, loadBookConfig: async () => ({ id: "book-b" }), resolveBookRoot: () => "" });
      expect((await wrongBook.request(url())).status).toBe(404);
      const missing = createNarrativeStructureRouter({ storage, resolveBookRoot: () => "", loadBookConfig: async () => {
        throw Object.assign(new Error("缺失"), { code: "ENOENT" });
      } });
      expect((await missing.request(url())).status).toBe(404);
    } finally {
      storage.close();
    }
  });
});
