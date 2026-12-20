import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import {
  expandFactsOneHop,
  factToContextCard,
  searchFactsByEntities,
  upsertNarrativeFact,
} from "./facts.js";
import { correctNarrativeFact, createManualNarrativeFact, retireNarrativeFact } from "./fact-mutations.js";
import { ensureNarrativeMemorySchema, insertNarrativeEvent, trashPendingNarrativeEvents, updateNarrativeEventStatus } from "./storage.js";
import type { NarrativeFact } from "./types.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-narrative-facts-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  ensureNarrativeMemorySchema(storage);
  return storage;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fact(input: Partial<NarrativeFact> & Pick<NarrativeFact, "id" | "subject" | "predicate" | "object">): NarrativeFact {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    subject: input.subject,
    predicate: input.predicate,
    object: input.object,
    category: input.category ?? "state",
    layer: input.layer ?? "dynamic",
    confidence: input.confidence ?? 0.9,
    sourceType: input.sourceType ?? "manual",
    sourceId: input.sourceId,
    sourceChapter: input.sourceChapter,
    evidenceText: input.evidenceText,
    validFromChapter: input.validFromChapter,
    validUntilChapter: input.validUntilChapter,
    createdAt: input.createdAt ?? "2026-06-22T00:00:00.000Z",
    updatedAt: input.updatedAt ?? "2026-06-22T00:00:00.000Z",
  };
}

describe("Narrative facts", () => {
  it("upserts and searches direct facts by entity/category/predicate", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "f-1", subject: "韩立", predicate: "持有", object: "小瓶", category: "inventory", validFromChapter: 3 }));
      upsertNarrativeFact(storage, fact({ id: "f-1", subject: "韩立", predicate: "持有", object: "神秘小瓶", category: "inventory", validFromChapter: 3, confidence: 0.95 }));
      upsertNarrativeFact(storage, fact({ id: "f-2", subject: "墨大夫", predicate: "怀疑", object: "韩立", category: "relationship", validFromChapter: 10 }));

      const direct = searchFactsByEntities(storage, {
        bookId: "book-1",
        entities: ["韩立"],
        predicates: ["持有"],
        categories: ["inventory"],
        currentChapter: 12,
      });

      expect(direct.map((item) => item.id)).toEqual(["f-1"]);
      expect(direct[0]?.object).toBe("神秘小瓶");
      expect(direct[0]?.confidence).toBe(0.95);
    } finally {
      storage.close();
    }
  });

  it("blocks future facts when searching current chapter", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "past", subject: "韩立", predicate: "持有", object: "小瓶", validFromChapter: 11 }));
      upsertNarrativeFact(storage, fact({ id: "current", subject: "韩立", predicate: "获得", object: "筑基丹", validFromChapter: 12 }));
      upsertNarrativeFact(storage, fact({ id: "future", subject: "韩立", predicate: "进入", object: "筑基期", sourceChapter: 13, validFromChapter: 13 }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["韩立"], currentChapter: 12 });

      expect(result.map((item) => item.id)).toEqual(["past"]);
    } finally {
      storage.close();
    }
  });

  it("blocks facts sourced after the current chapter even when their validity starts earlier", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "sourced-later", subject: "韩立", predicate: "持有", object: "天书", validFromChapter: 3, sourceChapter: 13 }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["韩立"], currentChapter: 12 });

      expect(result.map((item) => item.id)).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("reads one current ledger truth per state slot", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({
        id: "state-old",
        subject: "韩立",
        predicate: "状态",
        object: "犹豫",
        validFromChapter: 1,
        validUntilChapter: 11,
      }));
      upsertNarrativeFact(storage, fact({
        id: "state-new",
        subject: "韩立",
        predicate: "状态",
        object: "坚定",
        validFromChapter: 11,
      }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["韩立"], currentChapter: 12 });

      expect(result.map((item) => item.id)).toEqual(["state-new"]);
      expect(result[0]?.object).toBe("坚定");
    } finally {
      storage.close();
    }
  });

  it("expands one-hop related facts with per-entity and total limits", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "direct-1", subject: "韩立", predicate: "持有", object: "小瓶", validFromChapter: 3 }));
      upsertNarrativeFact(storage, fact({ id: "direct-2", subject: "韩立", predicate: "被怀疑", object: "墨大夫", validFromChapter: 10 }));
      upsertNarrativeFact(storage, fact({ id: "hop-1", subject: "小瓶", predicate: "能力", object: "催熟灵草", validFromChapter: 3 }));
      upsertNarrativeFact(storage, fact({ id: "hop-2", subject: "墨大夫", predicate: "目标", object: "夺舍", validFromChapter: 8 }));
      upsertNarrativeFact(storage, fact({ id: "hop-3", subject: "墨大夫", predicate: "地点", object: "七玄门", validFromChapter: 1 }));
      upsertNarrativeFact(storage, fact({ id: "hop-4", subject: "墨大夫", predicate: "状态", object: "试探中", validFromChapter: 11 }));

      const expanded = expandFactsOneHop(storage, {
        bookId: "book-1",
        entities: ["韩立"],
        currentChapter: 12,
        maxPerEntity: 2,
        limit: 5,
      });

      expect(expanded.map((item) => item.id)).toEqual(["direct-1", "direct-2", "hop-1", "hop-2", "hop-3"]);
    } finally {
      storage.close();
    }
  });

  it("dedupes duplicate facts and converts fact to ContextCard", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "a", subject: "韩立", predicate: "持有", object: "小瓶", validFromChapter: 3, evidenceText: "韩立收好小瓶。" }));
      upsertNarrativeFact(storage, fact({ id: "b", subject: "韩立", predicate: "持有", object: "小瓶", validFromChapter: 3, confidence: 0.8 }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["韩立"], currentChapter: 12 });
      const card = factToContextCard(result[0]!, "直接命中实体：韩立");

      expect(result.map((item) => item.id)).toEqual(["a"]);
      expect(card.sourceType).toBe("fact");
      expect(card.channel).toBe("facts");
      expect(card.reason).toContain("韩立");
      expect(card.brief).toContain("韩立 持有 小瓶");
      expect(card.validFromChapter).toBe(3);
    } finally {
      storage.close();
    }
  });

  it("keeps entity facts outside the ledger's recency window", async () => {
    const storage = await createStorage();
    try {
      for (let index = 0; index < 501; index += 1) {
        upsertNarrativeFact(storage, fact({
          id: `filler-${index}`,
          subject: `路人-${index}`,
          predicate: "状态",
          object: "正常",
          validFromChapter: 1,
          sourceChapter: 1,
          updatedAt: `2026-07-22T02:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
        }));
      }
      upsertNarrativeFact(storage, fact({
        id: "target",
        subject: "目标角色",
        predicate: "状态",
        object: "潜伏",
        validFromChapter: 1,
        sourceChapter: 1,
        updatedAt: "2026-06-01T00:00:00.000Z",
      }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["目标角色"], currentChapter: 12 });
      expect(result.map((item) => item.id)).toEqual(["target"]);
    } finally {
      storage.close();
    }
  });

  it("does not resurrect a superseded value when the entity query differs in case", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "old-variant", subject: "Lu Hui", predicate: "状态", object: "旧状态", validFromChapter: 1, sourceChapter: 1, updatedAt: "2026-06-22T00:00:00.000Z" }));
      upsertNarrativeFact(storage, fact({ id: "new-variant", subject: "lu hui", predicate: "状态", object: "新状态", validFromChapter: 5, sourceChapter: 5, updatedAt: "2026-06-22T01:00:00.000Z" }));

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["Lu Hui"], currentChapter: 12 });
      expect(result.map((item) => item.id)).toEqual(["new-variant"]);
    } finally {
      storage.close();
    }
  });

  it("does not resurrect a superseded canon value when filtering by layer", async () => {
    const storage = await createStorage();
    try {
      upsertNarrativeFact(storage, fact({ id: "old-canon", subject: "韩立", predicate: "状态", object: "旧状态", layer: "canon", validFromChapter: 1, sourceChapter: 1, updatedAt: "2026-06-22T00:00:00.000Z" }));
      upsertNarrativeFact(storage, fact({ id: "new-dynamic", subject: "韩立", predicate: "状态", object: "新状态", layer: "dynamic", validFromChapter: 5, sourceChapter: 5, updatedAt: "2026-06-22T01:00:00.000Z" }));

      const canonOnly = searchFactsByEntities(storage, { bookId: "book-1", entities: ["韩立"], currentChapter: 12, layer: "canon" });
      expect(canonOnly).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("does not resurrect retired or cross-slot corrected facts on the immediately following chapter", async () => {
    const storage = await createStorage();
    try {
      const item = createManualNarrativeFact(storage, {
        bookId: "book-1",
        subject: "林岚",
        predicate: "持有",
        object: "破损铜哨",
        category: "character_state",
        validFromChapter: 1,
      });
      upsertNarrativeFact(storage, fact({
        id: "anchor-ch3",
        subject: "苏晚",
        predicate: "携带",
        object: "未盖印名册",
        category: "character_state",
        validFromChapter: 3,
        sourceChapter: 3,
      }));
      // 在第 3 章末手动作废（validUntilChapter = 3），写第 4 章（asOfChapter = 3）时不得复活
      const retired = retireNarrativeFact(storage, { bookId: "book-1", factId: item.fact!.id });
      expect(retired.ok).toBe(true);
      expect(retired.fact?.validUntilChapter).toBe(3);

      const wrong = createManualNarrativeFact(storage, {
        bookId: "book-1",
        subject: "守塔老汉",
        predicate: "真名",
        object: "陈木",
        category: "character_state",
        validFromChapter: 1,
      });
      const corrected = correctNarrativeFact(storage, {
        bookId: "book-1",
        factId: wrong.fact!.id,
        subject: "老陈",
        predicate: "身份",
        object: "陈长生",
      });
      expect(corrected.ok).toBe(true);

      const ch4Linlan = searchFactsByEntities(storage, { bookId: "book-1", entities: ["林岚"], currentChapter: 4 });
      expect(ch4Linlan.map((row) => row.object)).not.toContain("破损铜哨");

      const ch4OldSubject = searchFactsByEntities(storage, { bookId: "book-1", entities: ["守塔老汉"], currentChapter: 4 });
      expect(ch4OldSubject).toEqual([]);

      const ch4LaoChen = searchFactsByEntities(storage, { bookId: "book-1", entities: ["老陈"], currentChapter: 4 });
      expect(ch4LaoChen.map((row) => row.object)).toEqual(["陈长生"]);
    } finally {
      storage.close();
    }
  });

  it("does not resurrect a superseded cross-layer fact when querying by old object, synonym predicate, or one-hop expansion", async () => {
    const storage = await createStorage();
    try {
      // 第 1 章 canon 层旧位置（未显式写 valid_until_chapter），第 3 章 dynamic 层已移至雾港灯塔
      upsertNarrativeFact(storage, fact({
        id: "loc-canon-old",
        subject: "苏晚",
        predicate: "当前位置",
        object: "东栈桥",
        category: "location",
        layer: "canon",
        validFromChapter: 1,
        sourceChapter: 1,
        updatedAt: "2026-06-22T00:00:00.000Z",
      }));
      upsertNarrativeFact(storage, fact({
        id: "loc-dynamic-new",
        subject: "苏晚",
        predicate: "所在",
        object: "雾港灯塔",
        category: "location",
        layer: "dynamic",
        validFromChapter: 3,
        sourceChapter: 3,
        updatedAt: "2026-06-22T01:00:00.000Z",
      }));
      // 关联到旧地点「东栈桥」的另一条有效事实，会触发一跳扩展去查「东栈桥」
      upsertNarrativeFact(storage, fact({
        id: "bridge-clue",
        subject: "林岚",
        predicate: "查验",
        object: "东栈桥",
        category: "world_fact",
        validFromChapter: 2,
        sourceChapter: 2,
      }));

      // 直接查旧客体「东栈桥」不得把苏晚的旧位置重新选成 rank=1
      const byOldObject = searchFactsByEntities(storage, { bookId: "book-1", entities: ["东栈桥"], currentChapter: 4 });
      expect(byOldObject.map((row) => row.id)).toEqual(["bridge-clue"]);

      // 查旧同义谓词「当前位置」同样不得复活已被「所在」覆盖的旧行
      const byOldPredicate = searchFactsByEntities(storage, {
        bookId: "book-1",
        entities: ["苏晚"],
        predicates: ["当前位置"],
        currentChapter: 4,
      });
      expect(byOldPredicate).toEqual([]);

      // 从「林岚」一跳扩展经过「东栈桥」，也不得带回苏晚在东栈桥的过期旧事实
      const expanded = expandFactsOneHop(storage, { bookId: "book-1", entities: ["林岚"], currentChapter: 4 });
      expect(expanded.map((row) => row.id)).not.toContain("loc-canon-old");
    } finally {
      storage.close();
    }
  });

  it("excludes event-derived facts whose source event was rejected or moved to trash", async () => {
    const storage = await createStorage();
    try {
      insertNarrativeEvent(storage, {
        id: "ev-rejected",
        bookId: "book-1",
        chapterNumber: 2,
        eventType: "character_state_changed",
        subject: "林岚",
        predicate: "伤势",
        object: "右臂骨折",
        evidenceText: "误抽事件",
        confidence: 0.9,
        source: "settle",
        status: "applied",
        riskLevel: "low",
        createdAt: "2026-06-22T00:00:00.000Z",
      });
      upsertNarrativeFact(storage, fact({
        id: "fact-from-rejected",
        subject: "林岚",
        predicate: "伤势",
        object: "右臂骨折",
        category: "character_state",
        sourceType: "event",
        sourceId: "ev-rejected",
        sourceChapter: 2,
        validFromChapter: 2,
      }));
      updateNarrativeEventStatus(storage, { id: "ev-rejected", status: "rejected" });

      insertNarrativeEvent(storage, {
        id: "ev-trashed",
        bookId: "book-1",
        chapterNumber: 2,
        eventType: "character_state_changed",
        subject: "苏晚",
        predicate: "状态",
        object: "停职",
        evidenceText: "待丢弃事件",
        confidence: 0.9,
        source: "settle",
        status: "pending",
        riskLevel: "low",
        createdAt: "2026-06-22T00:00:00.000Z",
      });
      upsertNarrativeFact(storage, fact({
        id: "fact-from-trashed",
        subject: "苏晚",
        predicate: "状态",
        object: "停职",
        category: "character_state",
        sourceType: "event",
        sourceId: "ev-trashed",
        sourceChapter: 2,
        validFromChapter: 2,
      }));
      trashPendingNarrativeEvents(storage, { bookId: "book-1", eventIds: ["ev-trashed"], reason: "测试丢弃" });

      const result = searchFactsByEntities(storage, { bookId: "book-1", entities: ["林岚", "苏晚"], currentChapter: 4 });
      expect(result).toEqual([]);
    } finally {
      storage.close();
    }
  });
});
