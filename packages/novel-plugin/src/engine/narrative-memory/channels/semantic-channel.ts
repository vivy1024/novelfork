import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createStoryJingweiEntryRepository } from "../../jingwei/repositories/entry-repo.js";
import { disclosureAtChapter } from "../../jingwei/context/visibility-filter.js";
import type { StoryJingweiEntryRecord } from "../../jingwei/types.js";
import type { ChannelRunResult, NarrativeRetrievalChannel } from "../channels.js";
import { factToContextCard } from "../facts.js";
import { queryNarrativeContextVectors, queryNarrativeFactSlotHeads } from "../storage.js";
import {
  DEFAULT_SEMANTIC_MIN_SIMILARITY,
  SemanticChannelConfigSchema,
  type NarrativeContextCard,
  type NarrativeContextVector,
  type NarrativeFact,
  type SemanticChannelConfig,
} from "../types.js";

export interface NarrativeEmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  embed(text: string): Promise<readonly number[]> | readonly number[];
}

export type SemanticChannelInput = Readonly<{
  storage: StorageDatabase;
  bookId: string;
  currentChapter?: number;
  staleChapters?: readonly number[];
  queryText?: string;
  entities?: readonly string[];
  categories?: readonly string[];
  provider?: NarrativeEmbeddingProvider;
  config?: Partial<SemanticChannelConfig>;
}>;

export type SemanticChannelDiagnostics = Readonly<{
  embeddingLatencyMs: number;
  candidateCount: number;
  hitCount: number;
  dimensionMismatchCount: number;
  skippedReason?: string;
}>;

function elapsedSince(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function normalizeVector(vector: readonly number[]): number[] {
  return vector.map((value) => Number(value)).filter((value) => Number.isFinite(value));
}

export function exactCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return Number.NEGATIVE_INFINITY;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return Number.NEGATIVE_INFINITY;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function withSemanticScore(card: NarrativeContextCard, similarity: number): NarrativeContextCard {
  return {
    ...card,
    channel: "semantic",
    priority: Math.max(card.priority, 45 + similarity * 40),
    reason: `${card.reason}；semantic cosine=${similarity.toFixed(3)}`,
    scoreBreakdown: {
      ...(card.scoreBreakdown ?? {}),
      semanticSimilarity: similarity,
    },
  };
}

function tableExists(storage: StorageDatabase, tableName: string): boolean {
  return Boolean(
    storage.sqlite
      .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName),
  );
}

function factIdOfCard(card: NarrativeContextCard): string {
  return card.id.startsWith("fact:") ? card.id.slice("fact:".length) : card.sourceId;
}

async function loadBookJingweiIndex(
  storage: StorageDatabase,
  bookId: string,
): Promise<{ entriesById: ReadonlyMap<string, StoryJingweiEntryRecord>; deletedIds: ReadonlySet<string> }> {
  if (!tableExists(storage, "story_jingwei_entry")) {
    return { entriesById: new Map(), deletedIds: new Set() };
  }
  const entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const deletedRows = storage.sqlite
    .prepare<{ id: string }>("SELECT id FROM story_jingwei_entry WHERE book_id = ? AND deleted_at IS NOT NULL")
    .all(bookId);
  return { entriesById, deletedIds: new Set(deletedRows.map((row) => row.id)) };
}

function isJingweiCardStillActive(
  entryId: string,
  currentChapter: number | undefined,
  index: { entriesById: ReadonlyMap<string, StoryJingweiEntryRecord>; deletedIds: ReadonlySet<string> },
): boolean {
  if (index.deletedIds.has(entryId)) return false;
  const entry = index.entriesById.get(entryId);
  // 未落库虚拟向量（单测或外部注入）保持兼容放行；已落库经纬条目则严格按当前确认态与披露窗口核验。
  if (!entry) return true;
  if (!entry.participatesInAi || entry.status !== "confirmed") return false;
  if (entry.lifecycle && entry.lifecycle !== "active") return false;
  if (currentChapter !== undefined) {
    const disclosure = disclosureAtChapter(entry, currentChapter);
    if (disclosure.retired || disclosure.state === "hidden") return false;
  }
  return true;
}

export function createSemanticChannel(): NarrativeRetrievalChannel<SemanticChannelInput> {
  return {
    name: "semantic",
    async run(input): Promise<ChannelRunResult & { readonly diagnostics: SemanticChannelDiagnostics }> {
      const config = SemanticChannelConfigSchema.parse({
        enabled: false,
        maxCandidates: 80,
        topK: 8,
        // 原始余弦口径，见 DEFAULT_SEMANTIC_MIN_SIMILARITY 的标定说明
        minSimilarity: DEFAULT_SEMANTIC_MIN_SIMILARITY,
        ...(input.config ?? {}),
      });
      if (!config.enabled) {
        return {
          status: "skipped",
          cards: [],
          warnings: ["semantic channel disabled"],
          diagnostics: { embeddingLatencyMs: 0, candidateCount: 0, hitCount: 0, dimensionMismatchCount: 0, skippedReason: "disabled" },
        };
      }
      if (!input.provider) {
        return {
          status: "skipped",
          cards: [],
          warnings: ["semantic provider unavailable"],
          diagnostics: { embeddingLatencyMs: 0, candidateCount: 0, hitCount: 0, dimensionMismatchCount: 0, skippedReason: "provider unavailable" },
        };
      }
      const queryText = input.queryText?.trim() || [...(input.entities ?? []), ...(input.categories ?? [])].join(" ").trim();
      if (!queryText) {
        return {
          status: "skipped",
          cards: [],
          warnings: ["semantic query text empty"],
          diagnostics: { embeddingLatencyMs: 0, candidateCount: 0, hitCount: 0, dimensionMismatchCount: 0, skippedReason: "empty query" },
        };
      }

      const embedStartedAt = performance.now();
      const queryVector = normalizeVector(await input.provider.embed(queryText));
      const embeddingLatencyMs = elapsedSince(embedStartedAt);
      if (queryVector.length !== input.provider.dim) {
        return {
          status: "skipped",
          cards: [],
          warnings: [`semantic query vector dimension mismatch: expected ${input.provider.dim}, got ${queryVector.length}`],
          diagnostics: { embeddingLatencyMs, candidateCount: 0, hitCount: 0, dimensionMismatchCount: 0, skippedReason: "query dimension mismatch" },
        };
      }

      const visibleChapter = input.currentChapter === undefined ? undefined : Math.max(0, input.currentChapter - 1);
      let activeFactsById: ReadonlyMap<string, NarrativeFact> | null = null;
      let jingweiIndex: { entriesById: ReadonlyMap<string, StoryJingweiEntryRecord>; deletedIds: ReadonlySet<string> } | null = null;

      const getActiveFacts = (): ReadonlyMap<string, NarrativeFact> => {
        if (!activeFactsById) {
          const heads = queryNarrativeFactSlotHeads(input.storage, {
            bookId: input.bookId,
            asOfChapter: visibleChapter,
            staleChapters: input.staleChapters,
          });
          activeFactsById = new Map(heads.map((fact) => [fact.id, fact]));
        }
        return activeFactsById;
      };

      const validVectors: Array<{ vector: NarrativeContextVector; liveCard: NarrativeContextCard }> = [];
      const dimensionMismatchCardIds = new Set<string>();
      const pageSize = Math.min(Math.max(config.maxCandidates, 16), 200);
      let cursor: string | undefined;

      while (validVectors.length < config.maxCandidates) {
        const page = queryNarrativeContextVectors(input.storage, {
          bookId: input.bookId,
          embeddingModelId: input.provider.modelId,
          embeddingDim: input.provider.dim,
          currentChapter: input.currentChapter,
          entities: input.entities,
          categories: input.categories,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
        });
        for (const id of page.dimensionMismatchCardIds) dimensionMismatchCardIds.add(id);
        if (page.vectors.length === 0) break;

        for (const item of page.vectors) {
          const card = item.sourceCard;
          if (card.sourceType === "fact") {
            const liveFact = getActiveFacts().get(factIdOfCard(card));
            // 已被关闭、被同槽新事实（含跨层）覆盖、来自过期结算章或已删除的事实，不得经向量快照重新召回。
            if (!liveFact) continue;
            validVectors.push({
              vector: item,
              liveCard: factToContextCard(liveFact, card.reason, input.staleChapters),
            });
          } else if (card.sourceType === "jingwei") {
            if (!jingweiIndex) {
              jingweiIndex = await loadBookJingweiIndex(input.storage, input.bookId);
            }
            if (!isJingweiCardStillActive(card.sourceId, input.currentChapter, jingweiIndex)) continue;
            validVectors.push({ vector: item, liveCard: card });
          } else {
            validVectors.push({ vector: item, liveCard: card });
          }
          if (validVectors.length >= config.maxCandidates) break;
        }

        if (!page.nextCursor || page.vectors.length < pageSize || validVectors.length >= config.maxCandidates) break;
        cursor = page.nextCursor;
      }

      const hits = validVectors
        .map(({ vector: item, liveCard }) => ({ item, liveCard, similarity: exactCosineSimilarity(queryVector, item.vector) }))
        .filter((item) => item.similarity >= config.minSimilarity)
        .sort((a, b) => b.similarity - a.similarity || a.item.cardId.localeCompare(b.item.cardId))
        .slice(0, config.topK);
      const cards = hits.map((hit) => withSemanticScore(hit.liveCard, hit.similarity));

      return {
        status: cards.length > 0 ? "ok" : "skipped",
        cards,
        warnings: cards.length > 0 ? [] : ["semantic channel found no hits"],
        diagnostics: {
          embeddingLatencyMs,
          candidateCount: validVectors.length,
          hitCount: cards.length,
          dimensionMismatchCount: dimensionMismatchCardIds.size,
        },
      };
    },
  };
}
