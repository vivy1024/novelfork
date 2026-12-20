import type { RuntimeStateSnapshot } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { SceneSpec } from "../../../handlers/scene-spec-handler.js";
import { createStoryJingweiEntryRepository } from "../../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../../jingwei/repositories/section-repo.js";
import type { StoryJingweiEntryRecord, StoryJingweiSectionRecord } from "../../jingwei/types.js";
import { classifyCanonScope, isEntityCanonRelevant } from "../canon-scope.js";
import type { NarrativeRetrievalChannel } from "../channels.js";
import { jingweiEntryToContextCard, runtimeStateToContextCards } from "../context-card.js";
import { factToContextCard, searchFactsByEntities } from "../facts.js";
import { queryCurrentNarrativeLedger } from "../ledger.js";
import { narrativeFactSlotKey, normalizeSlotPart } from "../slot-key.js";
import { queryNarrativeFactSlotHeads } from "../storage.js";
import type { NarrativeContextCard } from "../types.js";

export interface StateChannelInput {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  /** 本书经纬条目（装配时读一次传进来，免得每个通道各读一遍整本）；缺省时通道自己读。 */
  readonly jingweiEntries?: readonly StoryJingweiEntryRecord[];
  readonly currentChapter?: number;
  readonly staleChapters?: readonly number[];
  readonly sceneSpec?: SceneSpec;
  readonly sceneText?: string;
  readonly entities?: readonly string[];
  readonly runtimeSnapshot?: RuntimeStateSnapshot;
  readonly limit?: number;
}

function visibleChapterFor(currentChapter?: number): number | undefined {
  return currentChapter === undefined ? undefined : Math.max(0, currentChapter - 1);
}

function uniqueStrings(values: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value?.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function collectQueryEntities(input: StateChannelInput): string[] {
  const sceneEntities = input.sceneSpec?.scenes.flatMap((scene) => [
    ...(scene.characters ?? []),
    scene.location,
    ...(scene.hooks_used ?? []),
    ...(scene.hooks_planted ?? []),
  ]) ?? [];
  return uniqueStrings([...(input.entities ?? []), ...sceneEntities]);
}

function entryCategory(entry: StoryJingweiEntryRecord, section?: StoryJingweiSectionRecord): string {
  const custom = typeof entry.customFields.category === "string" ? entry.customFields.category : "";
  return `${custom} ${section?.key ?? ""} ${section?.builtinKind ?? ""}`.toLowerCase();
}

function isStateCategory(category: string): boolean {
  return /people|character|characters|relationship|relationships|faction|factions|location|locations|prop|props|resource|state|current|人物|关系|地点|势力|道具/u.test(category);
}

function isVisibleEntry(entry: StoryJingweiEntryRecord, currentChapter?: number): boolean {
  const visibleChapter = visibleChapterFor(currentChapter);
  if (visibleChapter === undefined || entry.relatedChapterNumbers.length === 0) return true;
  return entry.relatedChapterNumbers.some((chapter) => chapter <= visibleChapter);
}

function matchScore(entry: StoryJingweiEntryRecord, section: StoryJingweiSectionRecord | undefined, input: StateChannelInput, queryEntities: readonly string[]): number {
  const haystack = [
    entry.title,
    entry.contentMd,
    entry.summaryMd ?? "",
    entry.summaryL0 ?? "",
    ...entry.tags,
    ...entry.aliases,
    section?.name ?? "",
    section?.key ?? "",
  ].join("\n");
  let score = 0;
  for (const entity of queryEntities) {
    if (haystack.includes(entity)) score += 10;
  }
  if (input.sceneText && haystack.split(/\s+/u).some((part) => part && input.sceneText?.includes(part))) score += 2;
  if (entry.priorityTier === "relevant") score += 3;
  if (entry.priorityTier === "core") score += 4;
  score += (entry.importance ?? 40) / 100;
  return score;
}

/** 实体型 canon 卡：本章出场实体的设定。标 entity-canon，写前裁剪与预算打包都按「点名保留、只降档不丢」处理。 */
export const ENTITY_CANON_TAG = "entity-canon";

function asStateCard(card: NarrativeContextCard, reason?: string): NarrativeContextCard {
  return {
    ...card,
    channel: "state",
    reason: reason ?? card.reason,
  };
}

export function createStateChannel(): NarrativeRetrievalChannel<StateChannelInput> {
  return {
    name: "state",
    async run(input) {
      const limit = Math.max(1, input.limit ?? 30);
      const warnings: string[] = [];
      const cards: NarrativeContextCard[] = [];
      let queryEntities = collectQueryEntities(input);
      // 未显式点名实体时，自动从当前动态台账提取最近活跃的实体（过滤瞬时情绪），
      // 保证不传 entities 时也能带出核心角色的当前动态状态与人物设定，不再直接 skipped。
      if (queryEntities.length === 0) {
        try {
          const asOfChapter = visibleChapterFor(input.currentChapter);
          const recentLedger = queryCurrentNarrativeLedger(input.storage, {
            bookId: input.bookId,
            asOfChapter,
            staleChapters: input.staleChapters,
            limit: 16,
          });
          const inferred = uniqueStrings(
            recentLedger.items
              .filter((item) => item.predicate !== "情绪" && item.subject.length <= 24)
              .map((item) => item.subject),
          ).slice(0, 6);
          if (inferred.length > 0) queryEntities = inferred;
        } catch {
          // 叙事表未初始化时忽略兜底推断。
        }
      }

      const sections = await createStoryJingweiSectionRepository(input.storage).listEnabledForAi(input.bookId);
      const sectionById = new Map(sections.map((section) => [section.id, section]));
      const entries = input.jingweiEntries ?? await createStoryJingweiEntryRepository(input.storage).listByBook(input.bookId);

      // 实体型 canon（角色 / 势力 / 地点 / 道具；hard 通道已不再全量注入）：只取本章出场的。
      // 出场 = sceneSpec 角色/地点 + 点名实体 + 正文/计划文本里出现的条目名或别名。
      // 这些卡不占 limit 名额（出场的实体一个都不能少），预算紧时由打包层降档。
      const entityCanonCards: NarrativeContextCard[] = [];
      let entityCanonTotal = 0;
      for (const entry of entries) {
        if (!entry.participatesInAi || entry.status !== "confirmed") continue;
        if (entry.lifecycle && entry.lifecycle !== "active") continue;
        const section = sectionById.get(entry.sectionId);
        if (classifyCanonScope(entry, section) !== "entity") continue;
        entityCanonTotal += 1;
        // 与下方 dynamic 经纬同一可见章口径：修第 N 章时，只关联到 N 章之后的条目（后面才登场的角色）不注入。
        if (!isVisibleEntry(entry, input.currentChapter)) continue;
        if (!isEntityCanonRelevant(entry, queryEntities, input.sceneText)) continue;
        const card = jingweiEntryToContextCard({
          entry,
          sectionKey: section?.key,
          sectionName: section?.name,
          reason: "state channel 注入本章出场实体的 canon 设定（实体型 canon 按出场相关性召回，可降档；不再全量进 hard）。",
        });
        entityCanonCards.push({
          ...asStateCard(card),
          tags: [...card.tags, ENTITY_CANON_TAG, "canon"],
          entities: [...new Set([...card.entities, entry.title, ...entry.aliases])],
          priority: Math.max(card.priority, 90),
          importance: Math.max(card.importance, 85),
        });
      }
      const entityCanonDiagnostics = {
        total: entityCanonTotal,
        injected: entityCanonCards.length,
        filteredOut: entityCanonTotal - entityCanonCards.length,
        injectedTitles: entityCanonCards.map((card) => card.title),
      };

      const scoredEntries = entries
        .filter((entry) => entry.participatesInAi && entry.status === "confirmed" && isVisibleEntry(entry, input.currentChapter))
        .map((entry) => ({ entry, section: sectionById.get(entry.sectionId), category: entryCategory(entry, sectionById.get(entry.sectionId)) }))
        .filter(({ entry, category }) => entry.layer !== "canon" && isStateCategory(category))
        .map((item) => ({ ...item, score: matchScore(item.entry, item.section, input, queryEntities) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || (b.entry.importance ?? 40) - (a.entry.importance ?? 40) || a.entry.id.localeCompare(b.entry.id));

      for (const item of scoredEntries.slice(0, limit)) {
        cards.push(asStateCard(jingweiEntryToContextCard({
          entry: item.entry,
          sectionKey: item.section?.key,
          sectionName: item.section?.name,
          reason: `state channel 命中当前场景实体/文本，相关度 ${item.score.toFixed(1)}。`,
        })));
      }

      if (input.runtimeSnapshot) {
        // RuntimeState 把多章事实汇成一张卡，须在汇总之前过滤失效章、已被台账新值取代或已被作废关闭的滞后事实。
        const { currentState } = input.runtimeSnapshot;
        const asOfChapter = visibleChapterFor(input.currentChapter);
        const staleSet = new Set(input.staleChapters ?? []);
        const runtimeSlotKey = (fact: { subject: string; predicate: string; object: string }) =>
          narrativeFactSlotKey({
            bookId: input.bookId,
            category: "character_state",
            subject: fact.subject,
            predicate: fact.predicate,
            object: fact.object,
          });
        const ledgerHeads = queryNarrativeFactSlotHeads(input.storage, {
          bookId: input.bookId,
          asOfChapter,
          staleChapters: input.staleChapters,
        });
        const headByRuntimeSlot = new Map(ledgerHeads.map((head) => [runtimeSlotKey(head), head]));
        const closedTriples = new Set(
          input.storage.sqlite
            .prepare<{ subject_key: string | null; predicate: string; object_key: string | null; valid_until_chapter: number }>(`
              SELECT subject_key, predicate, object_key, valid_until_chapter
              FROM narrative_fact
              WHERE book_id = ? AND valid_until_chapter IS NOT NULL
            `)
            .all(input.bookId)
            .filter((row) => !staleSet.has(row.valid_until_chapter) && (asOfChapter === undefined || row.valid_until_chapter <= asOfChapter))
            .map((row) => `${row.subject_key ?? ""}\u0000${normalizeSlotPart(row.predicate)}\u0000${row.object_key ?? ""}`),
        );
        const activeTriples = new Set(
          ledgerHeads.map((head) => `${normalizeSlotPart(head.subject)}\u0000${normalizeSlotPart(head.predicate)}\u0000${normalizeSlotPart(head.object)}`),
        );

        const nonStale = currentState.facts.filter((fact) => {
          if (staleSet.has(fact.sourceChapter)) return false;
          if (asOfChapter !== undefined && (fact.sourceChapter > asOfChapter || fact.validFromChapter > asOfChapter)) return false;
          if (fact.validUntilChapter !== null && (asOfChapter === undefined || fact.validUntilChapter <= asOfChapter)) return false;
          const triple = `${normalizeSlotPart(fact.subject)}\u0000${normalizeSlotPart(fact.predicate)}\u0000${normalizeSlotPart(fact.object)}`;
          if (closedTriples.has(triple) && !activeTriples.has(triple)) return false;
          const head = headByRuntimeSlot.get(runtimeSlotKey(fact));
          if (head) {
            const headChapter = head.validFromChapter ?? head.sourceChapter ?? 0;
            if ((headChapter >= fact.validFromChapter || head.sourceType === "manual")
              && normalizeSlotPart(head.object) !== normalizeSlotPart(fact.object)) {
              return false;
            }
          }
          return true;
        });

        const latestBySlot = new Map<string, (typeof nonStale)[number]>();
        for (const fact of nonStale) {
          const slot = runtimeSlotKey(fact);
          const prev = latestBySlot.get(slot);
          if (!prev || fact.validFromChapter >= prev.validFromChapter) {
            latestBySlot.set(slot, fact);
          }
        }
        const facts = nonStale.filter((fact) => latestBySlot.get(runtimeSlotKey(fact)) === fact);
        cards.push(...runtimeStateToContextCards({
          bookId: input.bookId,
          snapshot: { ...input.runtimeSnapshot, currentState: { ...currentState, facts } },
          currentChapter: input.currentChapter,
        }).filter((card) => card.channel === "state").map((card) => asStateCard(card, "state channel 注入 RuntimeState 当前状态。")));
      }

      if (queryEntities.length > 0) {
        const facts = searchFactsByEntities(input.storage, {
          bookId: input.bookId,
          entities: queryEntities,
          currentChapter: input.currentChapter,
          staleChapters: input.staleChapters,
          limit,
        });
        cards.push(...facts.map((fact) => asStateCard(factToContextCard(fact, `state channel 命中实体事实：${fact.subject}/${fact.object}`, input.staleChapters))));
      }

      // 通道内保留相关度顺序；limit 截断时优先保住 fact / runtime-state，经纬作兜底。
      const deduped = new Map<string, NarrativeContextCard>();
      for (const card of cards) {
        const key = `${card.sourceType}:${card.sourceId}:${card.channel}`;
        if (!deduped.has(key)) deduped.set(key, card);
      }
      const ordered = [...deduped.values()];
      const authoritative = ordered.filter((card) => card.sourceType === "fact" || card.sourceType === "runtime-state");
      const fallback = ordered.filter((card) => card.sourceType !== "fact" && card.sourceType !== "runtime-state");
      const reserved = authoritative.slice(0, limit);
      const remainingSlots = Math.max(0, limit - reserved.length);
      const chosenIds = new Set([...reserved, ...fallback.slice(0, remainingSlots)].map((card) => card.id));
      const result = [...entityCanonCards, ...ordered.filter((card) => chosenIds.has(card.id)).slice(0, limit)];
      const diagnostics = { entityCanon: entityCanonDiagnostics };

      if (result.length === 0) {
        warnings.push("state channel 为空：未找到当前场景相关 dynamic 经纬、RuntimeState 或可见 narrative facts。");
        return { status: "skipped", cards: [], warnings, diagnostics };
      }

      return { cards: result, warnings, diagnostics };
    },
  };
}
