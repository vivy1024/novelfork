import type { NarrativeContextCard } from "./types.js";

export interface NarrativeScoringContext {
  readonly currentChapter?: number;
  readonly queryEntities?: readonly string[];
  readonly sceneKeywords?: readonly string[];
  readonly now?: Date;
}

const CHANNEL_IMPORTANCE_WEIGHT: Record<string, number> = {
  hard: 1.5,
  knowledge: 1.3,
  state: 1.25,
  hooks: 1.2,
  facts: 1.15,
  timeline: 1.1,
  relationship: 1.1,
  "recent-summary": 1.15,
  "character-kernel": 1.0,
  "prose-evidence": 0.95,
  semantic: 0.95,
  style: 0.85,
};

const CHANNEL_BOOST: Record<string, number> = {
  hard: 100,
  state: 70,
  timeline: 55,
  hooks: 65,
  facts: 60,
  relationship: 55,
  style: 20,
  semantic: 35,
  "recent-summary": 50,
  "prose-evidence": 40,
  knowledge: 75,
  "character-kernel": 45,
};

/**
 * 新近变动加权（P5 规模化 · 子项2）。
 *
 * 长篇后期同配额竞争时，第 8 章的旧 fact 不该和第 99 章的新 fact 权重一样。
 * 这里按「最后变动章 → 当前章」的距离给非 hard 卡片加/减权：变动越近加权越
 * 高，越旧减权越多，从而让新近变动的内容在通道内装箱竞争与全局丢弃排序中占优。
 *
 * 边界与纪律：
 *   - hard 通道（canon/硬规则）恒不加权：canon 不随时间失效，不能因为「旧」被
 *     降级或丢弃，加权只在可丢弃通道内部竞争时生效。
 *   - 拿不到当前章号、或卡片无变动章号（validFromChapter 缺失）时返回 0（中性），
 *     绝不凭空制造旧惩罚。
 *   - 距离为负（变动章晚于当前章，例如预设的未来生效事实）按 0 处理，只给满额
 *     正加权，不额外奖励。
 */
const RECENT_CHANGE_MAX_BOOST = 20;
/** 超过这个章距后不再有正加权；再远则进入负加权（旧惩罚）区间。 */
const RECENT_CHANGE_NEUTRAL_DISTANCE = 20;

function recentChangeBoost(card: NarrativeContextCard, currentChapter?: number): number {
  // canon/硬规则不随时间失效：绝不给 hard 卡片加旧惩罚，否则可能被优先降级。
  if (card.channel === "hard") return 0;
  if (currentChapter === undefined || !Number.isFinite(currentChapter)) return 0;
  const changedChapter = card.validFromChapter;
  if (changedChapter === undefined || !Number.isFinite(changedChapter)) return 0;
  const distance = Math.max(0, currentChapter - changedChapter);
  // 线性衰减：distance=0 时 +MAX，distance=NEUTRAL 时 0，更旧则负，封底 -MAX。
  const raw = RECENT_CHANGE_MAX_BOOST * (1 - distance / RECENT_CHANGE_NEUTRAL_DISTANCE);
  return Math.max(-RECENT_CHANGE_MAX_BOOST, Math.min(RECENT_CHANGE_MAX_BOOST, raw));
}

function entityMatchBoost(card: NarrativeContextCard, queryEntities: readonly string[]): number {
  if (queryEntities.length === 0) return 0;
  const haystack = [card.title, card.content, card.brief, ...(card.entities ?? []), ...(card.tags ?? [])].join("\n");
  return queryEntities.reduce((sum, entity) => sum + (entity && haystack.includes(entity) ? 12 : 0), 0);
}

function layerBoost(card: NarrativeContextCard): number {
  if (card.channel === "hard") return 20;
  if (card.tags.includes("canon")) return 16;
  if (card.tags.includes("dynamic")) return 10;
  if (card.tags.includes("reference")) return 3;
  return 6;
}

function chapterProximityBoost(card: NarrativeContextCard, currentChapter?: number): number {
  if (currentChapter === undefined) return 0;
  const chapter = card.validUntilChapter ?? card.validFromChapter;
  if (chapter === undefined) return 0;
  const distance = Math.abs(currentChapter - chapter);
  return Math.max(0, 24 - distance * 3);
}

function recencyBoost(card: NarrativeContextCard, now: Date): number {
  if (!card.lastAccessedAt) return 0;
  const ageMs = now.getTime() - new Date(card.lastAccessedAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return 0;
  const ageDays = ageMs / 86_400_000;
  return Math.max(0, 12 - ageDays);
}

function keywordMatchBoost(card: NarrativeContextCard, sceneKeywords: readonly string[]): number {
  if (sceneKeywords.length === 0) return 0;
  const haystack = [card.title, card.content, card.brief, ...(card.tags ?? [])].join("\n").toLowerCase();
  let hits = 0;
  for (const kw of sceneKeywords) {
    const normalized = kw.trim().toLowerCase();
    if (normalized.length >= 2 && haystack.includes(normalized)) hits += 1;
  }
  return Math.min(24, hits * 6);
}

/**
 * 统一候选池三维因子（相关度 × 重要度 × 新近度）：
 * - 相关度：出场实体命中 + 场景关键词命中 + 语义/FTS 匹配 + 伏笔相关度
 * - 重要度：类型权重 + 卡片 importance/priority + 事实置信度/层级
 * - 新近度：按章距衰减（复用 recentChangeBoost 口径；hard 不衰减）
 */
function computeUnifiedFactors(
  card: NarrativeContextCard,
  breakdown: {
    readonly entityMatchBoost: number;
    readonly keywordMatchBoost: number;
    readonly ftsBoost: number;
    readonly hookRelevanceBoost: number;
    readonly importanceBoost: number;
    readonly layerBoost: number;
    readonly factConfidenceBoost: number;
    readonly recentChangeBoost: number;
    readonly chapterProximityBoost: number;
  },
): { relevance: number; importance: number; recency: number; unifiedScore: number } {
  const relevance = 1
    + Math.min(2.0, breakdown.entityMatchBoost / 20)
    + Math.min(1.0, breakdown.keywordMatchBoost / 24)
    + Math.min(1.0, Math.max(0, breakdown.ftsBoost) / 20)
    + Math.min(1.2, Math.max(0, breakdown.hookRelevanceBoost) / 25);

  const channelWeight = CHANNEL_IMPORTANCE_WEIGHT[card.channel] ?? 1.0;
  const importance = channelWeight * (
    1
    + Math.min(1.5, Math.max(0, breakdown.importanceBoost) / 50)
    + Math.min(0.6, Math.max(0, breakdown.layerBoost) / 30)
    + Math.min(0.4, Math.max(0, breakdown.factConfidenceBoost) / 25)
  );

  // 新近度因子：recentChangeBoost ∈ [-20, +20] → 映射到 [0.45, 1.45]，叠加章距接近度
  const recency = card.channel === "hard"
    ? 1.0
    : Math.max(
      0.4,
      1.0 + (breakdown.recentChangeBoost / 40) + Math.min(0.25, breakdown.chapterProximityBoost / 100),
    );

  // 缩放到直观分值区间（~10..200），并减去极长卡片的轻微 token 惩罚
  const tokenPenalty = Math.min(15, card.estimatedTokens / 160);
  const unifiedScore = Math.round((relevance * importance * recency * 30 - tokenPenalty) * 100) / 100;
  return { relevance, importance, recency, unifiedScore };
}

export function scoreNarrativeContextCard(card: NarrativeContextCard, context: NarrativeScoringContext = {}): NarrativeContextCard {
  const existing = card.scoreBreakdown ?? {};
  const entityMatch = entityMatchBoost(card, context.queryEntities ?? []);
  const keywordMatch = keywordMatchBoost(card, context.sceneKeywords ?? []);
  const layer = layerBoost(card);
  const chapterProximity = chapterProximityBoost(card, context.currentChapter);
  const importance = card.importance / 2 + card.priority / 5;
  const fts = existing.ftsBoost ?? 0;
  const hookRelevance = card.channel === "hooks" ? existing.hookRelevanceBoost ?? 0 : 0;
  const factConfidence = existing.factConfidenceBoost ?? (card.sourceType === "fact" ? (card.score ?? 0) * 10 : 0);
  const recency = recencyBoost(card, context.now ?? new Date());
  const recentChange = recentChangeBoost(card, context.currentChapter);

  const factors = computeUnifiedFactors(card, {
    entityMatchBoost: entityMatch,
    keywordMatchBoost: keywordMatch,
    ftsBoost: fts,
    hookRelevanceBoost: hookRelevance,
    importanceBoost: importance,
    layerBoost: layer,
    factConfidenceBoost: factConfidence,
    recentChangeBoost: recentChange,
    chapterProximityBoost: chapterProximity,
  });

  const breakdown = {
    channelBoost: CHANNEL_BOOST[card.channel] ?? 0,
    entityMatchBoost: entityMatch,
    keywordMatchBoost: keywordMatch,
    layerBoost: layer,
    chapterProximityBoost: chapterProximity,
    importanceBoost: importance,
    ftsBoost: fts,
    // hooks 通道算好的伏笔相关度（触发词 / 到期 / 分量），让伏笔在统一候选池里按本章相关度竞争
    hookRelevanceBoost: hookRelevance,
    factConfidenceBoost: factConfidence,
    recencyBoost: recency,
    recentChangeBoost: recentChange,
    relevanceFactor: Math.round(factors.relevance * 1000) / 1000,
    importanceFactor: Math.round(factors.importance * 1000) / 1000,
    recencyFactor: Math.round(factors.recency * 1000) / 1000,
    tokenCostPenalty: -Math.min(15, card.estimatedTokens / 160),
  };
  return {
    ...card,
    score: factors.unifiedScore,
    scoreBreakdown: breakdown,
  };
}
