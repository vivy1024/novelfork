import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { loadPlotEventIds } from "../event-tier.js";
import type { SceneSpec } from "../../../handlers/scene-spec-handler.js";
import type { NarrativeRetrievalChannel } from "../channels.js";
import { expandFactsOneHop, factToContextCard } from "../facts.js";
import { queryCurrentNarrativeLedger } from "../ledger.js";
import { isMachineExtractedFactSource } from "../staleness.js";
import type { NarrativeContextCard, NarrativeFact } from "../types.js";

export interface FactsChannelInput {
  readonly storage: StorageDatabase;
  readonly bookId: string;
  readonly currentChapter?: number;
  readonly sceneSpec?: SceneSpec;
  readonly sceneText?: string;
  readonly entities?: readonly string[];
  readonly maxPerEntity?: number;
  readonly limit?: number;
  /** 正文在结算后又被改过的章：这些章上结算出的机器事实照样注入，但标明可能过期、以正文为准。 */
  readonly staleChapters?: readonly number[];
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

function collectSceneEntities(sceneSpec?: SceneSpec): string[] {
  return sceneSpec?.scenes.flatMap((scene) => [
    ...(scene.characters ?? []),
    scene.location,
    ...(scene.hooks_used ?? []),
    ...(scene.hooks_planted ?? []),
  ]) ?? [];
}

function collectSceneTextTerms(sceneText?: string): string[] {
  if (!sceneText) return [];
  const matches = sceneText.match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  return matches.filter((term) => term.length <= 12).slice(0, 20);
}

function buildReason(subject: string, object: string, queryEntities: readonly string[]): string {
  const matched = queryEntities.filter((entity) => entity === subject || entity === object);
  return matched.length > 0
    ? `facts channel 直接/一跳命中实体：${matched.join("、")}`
    : `facts channel 由相关事实一跳扩展：${subject}/${object}`;
}

/** 机器从正文抽取的事实随来源章节过期；作者手写与导入的事实不随正文改动失效。 */
function isStaleSourceFact(fact: NarrativeFact, staleChapters: ReadonlySet<number>): boolean {
  return fact.sourceChapter !== undefined && staleChapters.has(fact.sourceChapter) && isMachineExtractedFactSource(fact.sourceType);
}

function markStaleFactCard(card: NarrativeContextCard): NarrativeContextCard {
  return {
    ...card,
    content: `${card.content}\n（注意：来源章节正文在结算后被改过，这条事实可能已过期，与正文冲突时以正文为准。）`,
    tags: [...card.tags, "stale"],
    priority: card.priority - 20,
    reason: `${card.reason}；来源章节正文在结算后被改过，事实可能过期，已降低优先级并标注。`,
  };
}

export function createFactsChannel(): NarrativeRetrievalChannel<FactsChannelInput> {
  return {
    name: "facts",
    run(input) {
      const queryEntities = uniqueStrings([
        ...(input.entities ?? []),
        ...collectSceneEntities(input.sceneSpec),
        ...collectSceneTextTerms(input.sceneText),
      ]);
      const staleChapters = new Set(input.staleChapters ?? []);

      let facts: NarrativeFact[];
      let isFallbackRecent = false;
      if (queryEntities.length > 0) {
        facts = expandFactsOneHop(input.storage, {
          bookId: input.bookId,
          entities: queryEntities,
          currentChapter: input.currentChapter,
          maxPerEntity: input.maxPerEntity ?? 3,
          limit: input.limit ?? 30,
        });
      } else {
        // 未显式传 entities/sceneSpec/sceneText 时，自动兜底读取台账中最近生效的跨章动态事实（过滤一次性情绪噪音），
        // 避免 memory.read 不传实体参数时直接 skipped 吐空。
        isFallbackRecent = true;
        const asOfChapter = input.currentChapter === undefined
          ? undefined
          : Math.max(0, input.currentChapter - 1);
        const ledger = queryCurrentNarrativeLedger(input.storage, {
          bookId: input.bookId,
          asOfChapter,
          limit: Math.min(input.limit ?? 12, 16),
        });
        facts = ledger.items.filter((fact) => fact.predicate !== "情绪");
      }

      // 主线节点（plot 档事件派生的事实）排前面并略提优先级；只排序，不过滤 state 档。
      const plotEventIds = loadPlotEventIds(
        input.storage,
        input.bookId,
        facts.filter((fact) => fact.sourceType === "event" && fact.sourceId).map((fact) => fact.sourceId!),
      );
      const isPlotFact = (fact: NarrativeFact) => fact.sourceType === "event" && fact.sourceId !== undefined && plotEventIds.has(fact.sourceId);
      const ordered = plotEventIds.size > 0
        ? [...facts.filter(isPlotFact), ...facts.filter((fact) => !isPlotFact(fact))]
        : facts;
      const cards: NarrativeContextCard[] = ordered.map((fact) => {
        const reason = isFallbackRecent
          ? `facts channel 自动兜底返回近期活跃台账事实：${fact.subject}/${fact.predicate}`
          : buildReason(fact.subject, fact.object, queryEntities);
        const base = factToContextCard(fact, reason);
        const card = isPlotFact(fact)
          ? { ...base, priority: base.priority + 10, tags: [...base.tags, "plot"], reason: `${base.reason}；主线节点，优先召回。` }
          : base;
        return isStaleSourceFact(fact, staleChapters) ? markStaleFactCard(card) : card;
      });

      if (cards.length === 0) {
        return {
          status: "skipped",
          cards: [],
          warnings: [queryEntities.length === 0
            ? "facts channel 为空：缺少 sceneSpec/entities/sceneText 查询实体，且台账暂无可见 narrative facts。"
            : "facts channel 为空：未找到当前实体相关的可见 narrative facts。"],
        };
      }
      return { cards, warnings: [] };
    },
  };
}
