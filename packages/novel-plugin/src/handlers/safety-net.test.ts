import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeStorageDatabase,
  initializeStorageDatabase,
  runStorageMigrations,
  type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { afterEach, describe, expect, it } from "vitest";

import {
  extractAndSaveMechanismCards,
  listMechanismCardsHistory,
  loadMechanismCards,
  restoreMechanismCardsFromHistory,
  updateMechanismCard,
} from "../engine/writing-layers/mechanism-cards.js";
import { createStylePreset } from "../engine/writing-layers/style-preset.js";
import {
  listStylePresetHistory,
  loadStylePreset,
  restoreStylePresetFromHistory,
  saveStylePreset,
} from "../engine/writing-layers/style-preset-store.js";
import { ensureNarrativeMemorySchema, insertNarrativeFact } from "../engine/narrative-memory/storage.js";
import { handleJingweiRead } from "./jingwei-read-unified.js";
import { handleJingweiWrite } from "./jingwei-write-handler.js";
import { handleMemoryEvents } from "./lore-memory-boundary-handlers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  try {
    closeStorageDatabase();
  } catch {
    // ignore
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createBookDb(): Promise<{ dir: string; storage: StorageDatabase }> {
  const dir = await makeTempDir("nf-safety-net-");
  const storage = initializeStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  runStorageMigrations(storage);
  ensureNarrativeMemorySchema(storage);
  const now = Date.now();
  storage.sqlite
    .prepare(
      `INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at)
       VALUES ('book-1', '测试书', 'dynamic', 5, ?, ?)`,
    )
    .run(now, now);
  storage.sqlite
    .prepare(
      `INSERT INTO story_jingwei_section (
        id, book_id, key, name, description, "order", enabled, show_in_sidebar,
        participates_in_ai, default_visibility, fields_json, created_at, updated_at
      ) VALUES ('sec-chars', 'book-1', 'characters', '人物', '', 0, 1, 1, 1, 'tracked', '[]', ?, ?)`,
    )
    .run(now, now);
  return { dir, storage };
}

describe("模块 A：安全撤回网（经纬历史回滚 / 文风与机制卡快照 / memory.events undo_fact）", () => {
  it("jingwei.read(scope=history/entry) 与 jingwei.write(action=revert) 构成完整回滚闭环", async () => {
    const { storage } = await createBookDb();

    const created = await handleJingweiWrite({
      bookId: "book-1",
      action: "create",
      category: "characters",
      layer: "dynamic",
      title: "陈默",
      contentMd: "第一版：陈默是炼气三层散修。",
      status: "confirmed",
    });
    expect(created.ok).toBe(true);
    const entryId = created.ok ? created.data.entryId : "";
    expect(entryId).toBeTruthy();

    const updated = await handleJingweiWrite({
      bookId: "book-1",
      action: "update",
      entryId,
      layer: "dynamic",
      title: "陈默",
      category: "characters",
      contentMd: "第二版：陈默误写成金丹巅峰。",
      reason: "测试改写",
    });
    expect(updated.ok).toBe(true);

    const historyRes = await handleJingweiRead({
      bookId: "book-1",
      scope: "history",
      entryId,
      storage,
    });
    expect(historyRes.ok).toBe(true);
    if (!historyRes.ok || !("data" in historyRes) || !historyRes.data || !("revisions" in historyRes.data)) {
      throw new Error("expected history revisions");
    }
    expect(historyRes.data.total).toBeGreaterThanOrEqual(1);
    const firstRev = historyRes.data.revisions[0]!;
    expect(firstRev.preview).toContain("炼气三层");

    const revertRes = await handleJingweiWrite({
      bookId: "book-1",
      action: "revert",
      entryId,
      revisionId: firstRev.revisionId,
      reason: "撤回误写境界",
    });
    expect(revertRes.ok).toBe(true);

    const entryRes = await handleJingweiRead({
      bookId: "book-1",
      scope: "entry",
      entryId,
      storage,
    });
    expect(entryRes.ok).toBe(true);
    if (!entryRes.ok || !("data" in entryRes) || !entryRes.data || !("entries" in entryRes.data)) {
      throw new Error("expected entry payload");
    }
    expect(entryRes.data.entries[0]!.contentMd).toContain("炼气三层");
  });

  it("文风预设覆盖写自动留存历史快照并支持一键恢复", async () => {
    const bookRoot = await makeTempDir("nf-style-history-");
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-1", title: "测试书" }), "utf8");

    const v1 = { ...createStylePreset(), bookVoice: { tone: "冷峻白描", narrativeVoice: "第三人称限知", principles: ["句子短促"] } };
    const saved1 = await saveStylePreset(bookRoot, v1, null);

    const v2 = { ...v1, bookVoice: { tone: "第二版误改", narrativeVoice: "第三人称限知", principles: ["过分华丽"] } };
    await saveStylePreset(bookRoot, v2, saved1.revision);

    const history = await listStylePresetHistory(bookRoot);
    expect(history.length).toBeGreaterThanOrEqual(1);

    const restored = await restoreStylePresetFromHistory(bookRoot, history[0]!.id);
    expect(restored.preset?.bookVoice.tone).toBe("冷峻白描");

    const current = await loadStylePreset(bookRoot);
    expect(current.preset?.bookVoice.tone).toBe("冷峻白描");
  });

  it("机制卡库覆盖写自动留存历史快照并支持一键恢复", async () => {
    const bookRoot = await makeTempDir("nf-mech-history-");
    await mkdir(join(bookRoot, "story"), { recursive: true });
    const refFile = join(bookRoot, "ref.txt");
    await writeFile(refFile, "第1章 催债账单\n主角盘算着把吐纳法改成劳务提效手艺还债。".repeat(12), "utf8");

    const extracted = await extractAndSaveMechanismCards({
      bookRoot,
      sourceTitle: "示例参考书",
      filePath: refFile,
      chapterRange: { from: 1, to: 1 },
      generateText: async () => ({
        text: JSON.stringify({
          cards: [{
            name: "债务高压降维套利",
            readerDesire: "压迫感反杀",
            emotionChain: "欠账->改法->反超",
            triggerAndPayoff: "定期催债迫使主角把功法改成生产力",
            abstractSlots: [{ slot: "刚性成本", roleDescription: "固定支出" }],
            forbiddenSourceTerms: [],
            tags: ["搞钱"],
          }],
        }),
      }),
    });
    const cardId = extracted.extracted[0]!.id;

    await updateMechanismCard(bookRoot, cardId, { name: "误改后的坏名字" });
    expect((await loadMechanismCards(bookRoot)).cards[0]!.name).toBe("误改后的坏名字");

    const history = await listMechanismCardsHistory(bookRoot);
    expect(history.length).toBeGreaterThanOrEqual(1);

    await restoreMechanismCardsFromHistory(bookRoot, history[0]!.id);

    const current = await loadMechanismCards(bookRoot);
    expect(current.cards[0]!.name).toBe("债务高压降维套利");
  });

  it("memory.events action=undo_fact 可安全关闭已生效的错误事实", async () => {
    const { storage } = await createBookDb();
    const now = new Date().toISOString();
    insertNarrativeFact(storage, {
      id: "fact-bad-1",
      bookId: "book-1",
      subject: "陈默",
      predicate: "境界",
      object: "化神期",
      category: "character_state",
      layer: "dynamic",
      confidence: 0.9,
      validFromChapter: 5,
      validToChapter: null,
      sourceType: "event",
      sourceChapter: 5,
      evidenceText: "误抽事实",
      createdAt: now,
      updatedAt: now,
    });

    const res = await handleMemoryEvents({
      bookId: "book-1",
      action: "undo_fact",
      factId: "fact-bad-1",
      reason: "作者纠正：本章仍是炼气期",
    });
    expect(res.ok).toBe(true);
    const row = storage.sqlite
      .prepare(`SELECT valid_until_chapter FROM narrative_fact WHERE id = ?`)
      .get("fact-bad-1") as { valid_until_chapter: number | null } | undefined;
    expect(row?.valid_until_chapter).not.toBeNull();
  });
});
