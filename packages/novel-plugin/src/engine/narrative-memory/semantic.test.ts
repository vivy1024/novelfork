import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { mergeNarrativeContextCards } from "./merge.js";
import { upsertNarrativeFact } from "./facts.js";
import {
  ensureNarrativeMemorySchema,
  queryNarrativeContextVectors,
  upsertNarrativeContextVector,
} from "./storage.js";
import { createSemanticChannel, exactCosineSimilarity, type NarrativeEmbeddingProvider } from "./channels/semantic-channel.js";
import { DEFAULT_SEMANTIC_MIN_SIMILARITY, SemanticChannelConfigSchema, type NarrativeContextCard, type NarrativeContextVector } from "./types.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
  const dir = join(tmpdir(), `novelfork-narrative-semantic-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function card(input: Partial<NarrativeContextCard> & Pick<NarrativeContextCard, "id" | "sourceType" | "sourceId" | "channel" | "title" | "content">): NarrativeContextCard {
  return {
    id: input.id,
    bookId: input.bookId ?? "book-1",
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    channel: input.channel,
    title: input.title,
    content: input.content,
    normal: input.normal,
    summary: input.summary,
    brief: input.brief ?? input.summary ?? input.content,
    tags: input.tags ?? [],
    entities: input.entities ?? [],
    priority: input.priority ?? 50,
    importance: input.importance ?? 50,
    accessCount: input.accessCount ?? 0,
    lastAccessedAt: input.lastAccessedAt,
    validFromChapter: input.validFromChapter,
    validUntilChapter: input.validUntilChapter,
    reason: input.reason ?? "test reason",
    estimatedTokens: input.estimatedTokens ?? 20,
    score: input.score,
    scoreBreakdown: input.scoreBreakdown,
  };
}

function vector(input: Partial<NarrativeContextVector> & Pick<NarrativeContextVector, "cardId" | "vector">): NarrativeContextVector {
  const sourceCard = input.sourceCard ?? card({
    id: input.cardId,
    sourceType: "jingwei",
    sourceId: input.cardId,
    channel: "semantic",
    title: input.cardId,
    content: input.cardId,
  });
  return {
    cardId: input.cardId,
    bookId: input.bookId ?? sourceCard.bookId,
    embeddingModelId: input.embeddingModelId ?? "fake-embedding-v1",
    embeddingDim: input.embeddingDim ?? input.vector.length,
    vector: input.vector,
    vectorUpdatedAt: input.vectorUpdatedAt ?? "2026-06-22T00:00:00.000Z",
    sourceCard,
  };
}

describe("Semantic vector storage and channel", () => {
  it("stores vector metadata and reports dimension mismatch candidates", async () => {
    const storage = await createStorage();
    try {
      ensureNarrativeMemorySchema(storage);
      upsertNarrativeContextVector(storage, vector({ cardId: "match", vector: [1, 0, 0] }));
      upsertNarrativeContextVector(storage, vector({ cardId: "mismatch", vector: [1, 0], embeddingDim: 2 }));

      const result = queryNarrativeContextVectors(storage, {
        bookId: "book-1",
        embeddingModelId: "fake-embedding-v1",
        embeddingDim: 3,
      });

      expect(result.vectors.map((item) => item.cardId)).toEqual(["match"]);
      expect(result.dimensionMismatchCardIds).toEqual(["mismatch"]);
      expect(result.vectors[0]?.vector).toEqual([1, 0, 0]);
    } finally {
      storage.close();
    }
  });

  it("skips semantic retrieval when disabled or provider unavailable", async () => {
    const storage = await createStorage();
    try {
      const disabled = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 12,
        queryText: "韩立 小瓶",
        config: { enabled: false },
      });
      expect(disabled.status).toBe("skipped");
      expect(disabled.warnings?.[0]).toContain("disabled");

      const unavailable = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 12,
        queryText: "韩立 小瓶",
        config: { enabled: true },
      });
      expect(unavailable.status).toBe("skipped");
      expect(unavailable.warnings?.[0]).toContain("provider unavailable");
    } finally {
      storage.close();
    }
  });

  it("applies entity prefilter before maxCandidates so relevant vectors are not cut off", async () => {
    const storage = await createStorage();
    try {
      const provider: NarrativeEmbeddingProvider = {
        modelId: "fake-embedding-v1",
        dim: 3,
        async embed() {
          return [1, 0, 0];
        },
      };
      upsertNarrativeContextVector(storage, vector({
        cardId: "irrelevant-newer",
        vector: [1, 0, 0],
        vectorUpdatedAt: "2026-06-22T02:00:00.000Z",
        sourceCard: card({ id: "irrelevant-newer", sourceType: "jingwei", sourceId: "irrelevant", channel: "semantic", title: "路人", content: "路人消息", entities: ["路人"] }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "relevant-older",
        vector: [1, 0, 0],
        vectorUpdatedAt: "2026-06-22T01:00:00.000Z",
        sourceCard: card({ id: "relevant-older", sourceType: "jingwei", sourceId: "relevant", channel: "semantic", title: "韩立小瓶", content: "韩立的小瓶秘密。", entities: ["韩立"] }),
      }));

      const result = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 12,
        queryText: "韩立 小瓶",
        entities: ["韩立"],
        provider,
        config: { enabled: true, topK: 1, minSimilarity: 0.7, maxCandidates: 1 },
      });

      expect(result.cards.map((item) => item.id)).toEqual(["relevant-older"]);
      expect(result.diagnostics?.candidateCount).toBe(1);
    } finally {
      storage.close();
    }
  });

  it("reads context vectors one page at a time instead of loading the whole book", async () => {
    const storage = await createStorage();
    try {
      for (let index = 0; index < 25; index += 1) {
        upsertNarrativeContextVector(storage, vector({
          cardId: `card-${String(index).padStart(3, "0")}`,
          vector: [1, 0, 0],
          vectorUpdatedAt: new Date(Date.UTC(2026, 5, 22, 0, index)).toISOString(),
          sourceCard: card({ id: `card-${index}`, sourceType: "jingwei", sourceId: `e-${index}`, channel: "semantic", title: `条目${index}`, content: `内容${index}`, entities: [`角色${index}`] }),
        }));
      }

      const firstPage = queryNarrativeContextVectors(storage, {
        bookId: "book-1",
        embeddingModelId: "fake-embedding-v1",
        embeddingDim: 3,
        limit: 10,
      });
      const secondPage = queryNarrativeContextVectors(storage, {
        bookId: "book-1",
        embeddingModelId: "fake-embedding-v1",
        embeddingDim: 3,
        limit: 10,
        cursor: firstPage.nextCursor,
      });

      expect(firstPage.vectors).toHaveLength(10);
      expect(secondPage.vectors).toHaveLength(10);
      const seen = [...firstPage.vectors, ...secondPage.vectors].map((item) => item.cardId);
      expect(new Set(seen).size).toBe(20);
      expect(firstPage.nextCursor).toBeDefined();
    } finally {
      storage.close();
    }
  });

  it("默认阈值按原始余弦的实测分布标定：强相关（0.615）命中，中位数（0.256）与无关（0.20）不命中", async () => {
    expect(SemanticChannelConfigSchema.parse({}).minSimilarity).toBe(DEFAULT_SEMANTIC_MIN_SIMILARITY);
    expect(DEFAULT_SEMANTIC_MIN_SIMILARITY).toBe(0.45);
    const storage = await createStorage();
    try {
      // 与查询向量 [1, 0] 的余弦恰为 c 的单位向量：[c, sqrt(1 - c²)]
      const at = (c: number) => [c, Math.sqrt(1 - c * c)];
      const provider: NarrativeEmbeddingProvider = { modelId: "fake-embedding-v1", dim: 2, embed: () => [1, 0] };
      upsertNarrativeContextVector(storage, vector({ cardId: "close", vector: at(0.615) }));
      upsertNarrativeContextVector(storage, vector({ cardId: "median", vector: at(0.256) }));
      upsertNarrativeContextVector(storage, vector({ cardId: "far", vector: at(0.2) }));
      expect(exactCosineSimilarity([1, 0], at(0.615))).toBeCloseTo(0.615, 6);

      // 不传 minSimilarity：走默认值（通道内与 schema 同一常量）
      const result = await createSemanticChannel().run({ storage, bookId: "book-1", queryText: "薛行之", provider, config: { enabled: true } });
      expect(result.cards.map((item) => item.id)).toEqual(["close"]);
    } finally {
      storage.close();
    }
  });

  it("ranks semantic hits with exact cosine after visibility/entity filtering", async () => {
    const storage = await createStorage();
    try {
      const provider: NarrativeEmbeddingProvider = {
        modelId: "fake-embedding-v1",
        dim: 3,
        async embed(text) {
          if (text.includes("小瓶")) return [1, 0, 0];
          return [0, 1, 0];
        },
      };
      upsertNarrativeContextVector(storage, vector({
        cardId: "small-bottle",
        vector: [0.98, 0.02, 0],
        sourceCard: card({ id: "small-bottle", sourceType: "jingwei", sourceId: "entry-1", channel: "semantic", title: "小瓶", content: "小瓶可以催熟药草。", entities: ["韩立", "小瓶"], tags: ["item"], validFromChapter: 2 }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "future-secret",
        vector: [1, 0, 0],
        sourceCard: card({ id: "future-secret", sourceType: "jingwei", sourceId: "entry-2", channel: "semantic", title: "未来秘密", content: "未来才知道的秘密。", entities: ["韩立"], validFromChapter: 20 }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "unrelated",
        vector: [0, 1, 0],
        sourceCard: card({ id: "unrelated", sourceType: "jingwei", sourceId: "entry-3", channel: "semantic", title: "南宫婉", content: "南宫婉闭关。", entities: ["南宫婉"] }),
      }));

      const result = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 12,
        queryText: "韩立在药园试探小瓶",
        entities: ["韩立"],
        provider,
        config: { enabled: true, topK: 2, minSimilarity: 0.7, maxCandidates: 10 },
      });

      expect(result.status).toBe("ok");
      expect(result.cards.map((item) => item.id)).toEqual(["small-bottle"]);
      expect(result.cards[0]?.channel).toBe("semantic");
      expect(result.cards[0]?.reason).toContain("semantic cosine");
      expect(result.diagnostics?.candidateCount).toBe(1);
      expect(result.diagnostics?.hitCount).toBe(1);
      expect(result.diagnostics?.dimensionMismatchCount).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("preserves hard priority when semantic duplicates hard context", () => {
    const merged = mergeNarrativeContextCards([
      card({ id: "semantic-rule", sourceType: "jingwei", sourceId: "rule-1", channel: "semantic", title: "禁忌", content: "语义召回", priority: 100 }),
      card({ id: "hard-rule", sourceType: "jingwei", sourceId: "rule-1", channel: "hard", title: "禁忌", content: "硬规则", priority: 10 }),
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("hard-rule");
  });

  it("filters out closed, cross-layer superseded, or stale-chapter fact vectors from semantic recall", async () => {
    const storage = await createStorage();
    try {
      ensureNarrativeMemorySchema(storage);
      const provider: NarrativeEmbeddingProvider = {
        modelId: "fake-embedding-v1",
        dim: 3,
        embed: () => [1, 0, 0],
      };
      // 1. 第 1 章旧事实（写入向量时仍为 open，后在第 3 章被跨层新事实取代）
      upsertNarrativeFact(storage, {
        id: "fact-old-loc",
        bookId: "book-1",
        subject: "苏晚",
        predicate: "当前位置",
        object: "东栈桥",
        category: "location",
        layer: "canon",
        confidence: 0.9,
        sourceType: "manual",
        sourceChapter: 1,
        validFromChapter: 1,
        createdAt: "2026-06-22T00:00:00.000Z",
        updatedAt: "2026-06-22T00:00:00.000Z",
      });
      upsertNarrativeFact(storage, {
        id: "fact-new-loc",
        bookId: "book-1",
        subject: "苏晚",
        predicate: "所在",
        object: "雾港灯塔",
        category: "location",
        layer: "dynamic",
        confidence: 0.95,
        sourceType: "event",
        sourceChapter: 3,
        validFromChapter: 3,
        createdAt: "2026-06-22T01:00:00.000Z",
        updatedAt: "2026-06-22T01:00:00.000Z",
      });
      // 2. 第 1 章建立、第 2 章已永久关闭的事实（即使第 3 章失效也不应恢复）
      upsertNarrativeFact(storage, {
        id: "fact-retired-ch2",
        bookId: "book-1",
        subject: "林岚",
        predicate: "持有",
        object: "旧欠条",
        category: "character_state",
        layer: "dynamic",
        confidence: 0.9,
        sourceType: "manual",
        sourceChapter: 1,
        validFromChapter: 1,
        validUntilChapter: 2,
        createdAt: "2026-06-22T00:20:00.000Z",
        updatedAt: "2026-06-22T00:40:00.000Z",
      });
      // 3. 第 2 章建立、第 3 章末刚关闭的事实（validUntilChapter = 3），写第 4 章时已到期
      upsertNarrativeFact(storage, {
        id: "fact-retired-ch3",
        bookId: "book-1",
        subject: "老陈",
        predicate: "保管",
        object: "旧怀表残骸",
        category: "character_state",
        layer: "dynamic",
        confidence: 0.9,
        sourceType: "manual",
        sourceChapter: 2,
        validFromChapter: 2,
        validUntilChapter: 3,
        createdAt: "2026-06-22T00:30:00.000Z",
        updatedAt: "2026-06-22T01:00:00.000Z",
      });

      upsertNarrativeContextVector(storage, vector({
        cardId: "fact:fact-old-loc",
        vector: [1, 0, 0],
        sourceCard: card({
          id: "fact:fact-old-loc",
          sourceType: "fact",
          sourceId: "fact-old-loc",
          channel: "facts",
          title: "苏晚 当前位置 东栈桥",
          content: "苏晚 当前位置 东栈桥",
          entities: ["苏晚", "东栈桥"],
          validFromChapter: 1,
        }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "fact:fact-retired-ch2",
        vector: [1, 0, 0],
        sourceCard: card({
          id: "fact:fact-retired-ch2",
          sourceType: "fact",
          sourceId: "fact-retired-ch2",
          channel: "facts",
          title: "林岚 持有 旧欠条",
          content: "林岚 持有 旧欠条",
          entities: ["林岚"],
          validFromChapter: 1,
        }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "fact:fact-retired-ch3",
        vector: [1, 0, 0],
        sourceCard: card({
          id: "fact:fact-retired-ch3",
          sourceType: "fact",
          sourceId: "fact-retired-ch3",
          channel: "facts",
          title: "老陈 保管 旧怀表残骸",
          content: "老陈 保管 旧怀表残骸",
          entities: ["老陈"],
          validFromChapter: 2,
        }),
      }));
      upsertNarrativeContextVector(storage, vector({
        cardId: "fact:fact-new-loc",
        vector: [0.98, 0.02, 0],
        sourceCard: card({
          id: "fact:fact-new-loc",
          sourceType: "fact",
          sourceId: "fact-new-loc",
          channel: "facts",
          title: "苏晚 所在 雾港灯塔",
          content: "苏晚 所在 雾港灯塔",
          entities: ["苏晚", "雾港灯塔"],
          validFromChapter: 3,
        }),
      }));

      const fresh = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 4,
        queryText: "苏晚 林岚 老陈",
        provider,
        config: { enabled: true, topK: 5, minSimilarity: 0.7, maxCandidates: 2 },
      });
      expect(fresh.cards.map((item) => item.sourceId)).toEqual(["fact-new-loc"]);
      expect(JSON.stringify(fresh.cards)).not.toMatch(/东栈桥|旧欠条|旧怀表残骸/u);

      // 若第 3 章结算失效（staleChapters: [3]）：第 3 章机器事实被剔除，第 2 章已关闭的旧欠条仍不得泄漏，第 3 章才变更的状态回退到上次确认并标注待复核
      const stale = await createSemanticChannel().run({
        storage,
        bookId: "book-1",
        currentChapter: 4,
        staleChapters: [3],
        queryText: "苏晚",
        provider,
        config: { enabled: true, topK: 5, minSimilarity: 0.7, maxCandidates: 5 },
      });
      expect(stale.cards.map((item) => item.sourceId)).not.toContain("fact-new-loc");
      expect(stale.cards.map((item) => item.sourceId)).not.toContain("fact-retired-ch2");
      expect(stale.cards.map((item) => item.sourceId)).toContain("fact-old-loc");
      expect(stale.cards.find((item) => item.sourceId === "fact-old-loc")?.title).toContain("上次确认");
    } finally {
      storage.close();
    }
  });
});
