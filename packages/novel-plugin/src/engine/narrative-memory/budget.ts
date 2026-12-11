import type { JingweiBudgetDetailLevel } from "../jingwei/read-model/token-budget.js";
import { applyTokenBudgetWithDegradation } from "../jingwei/read-model/token-budget.js";
import { estimateTokens } from "../jingwei/context/token-budget.js";
import type { NarrativeContextCard, NarrativeContextChannel } from "./types.js";

const DETAIL_LEVELS: readonly JingweiBudgetDetailLevel[] = ["full", "normal", "summary", "brief"];

// 口径说明（T4.7）：预算表按 CJK 感知估算尺定标，各通道数值为旧英文尺 ×3，
// 保住原表约 4k/3k/2k… 中文字的真实容量；总和（含层级前情档）68100 > 全局默认 24000，
// 常规写作走 scaleBudgets 比例缩放（hard 份额 ≈4400 ≈ 旧尺 4000）。
export const DEFAULT_NARRATIVE_CHANNEL_BUDGETS: Readonly<Record<NarrativeContextChannel, number>> = {
  hard: 12000,
  state: 12000,
  // 原 9000 拆出 4500 给层级前情档（DEFAULT_STORY_ARC_BUDGET），总和不变，hard 等通道的缩放份额不变。
  timeline: 4500,
  hooks: 6000,
  facts: 6000,
  style: 3000,
  // 原 6000 拆出 3400 给原文证据（prose-evidence）：总和不变，其它通道的缩放份额不变。
  // 3400 × (24000 / 68100) ≈ 1198，默认召回预算下原文证据约 1200 字；语义通道默认关闭，让出的份额它用不上。
  semantic: 2600,
  relationship: 3000,
  "character-kernel": 4500,
  "recent-summary": 3600,
  knowledge: 3000,
  "prose-evidence": 3400,
};

/**
 * 层级前情档位（本卷前情 / 前卷卷摘要 / 全书梗概，见 story-arc.ts）。
 * 卡片挂在 timeline 分段，但单独装箱：不和前章尾部、Runtime 时间线抢 timeline 份额，
 * 档内按 priority 降档/丢弃（本卷前情 > 前卷近→远 > 全书梗概）。近章在 recent-summary 通道，不在本档。
 * 与各通道一起参与 maxTokens 等比缩放；它是可丢弃档，永远不挤 hard。
 */
export const DEFAULT_STORY_ARC_BUDGET = 4500;
const STORY_ARC_TAG = "story-arc";

export type NarrativeBudgetPolicy = Readonly<{
  maxTokens?: number;
  channelBudgets?: Partial<Record<NarrativeContextChannel, number>>;
  /** 层级前情档位预算；缺省时：给了 channelBudgets 就跟随其 timeline 份额（没给 timeline 即 0），否则用默认值。 */
  storyArcBudget?: number;
}>;

export type PackedNarrativeContextCard = Readonly<{
  card: NarrativeContextCard;
  detailLevel: JingweiBudgetDetailLevel;
  content: string;
  estimatedTokens: number;
}>;

export type DegradedNarrativeCard = Readonly<{
  id: string;
  from: JingweiBudgetDetailLevel;
  to: JingweiBudgetDetailLevel;
}>;

export const DEFAULT_TOTAL_NARRATIVE_BUDGET = 24000;

// 记忆系统零参数化（2026-10-31）：预算是内置固定行为，没有「调大预算」的口子。
// 软预算 24000：常规写作的召回总量目标。必带档（硬设定/规则等受保护资料）先降档压进软预算；
// 压不进时允许必带档越过软预算——直到硬上限（软预算的 2 倍）。
// 只有超过硬上限才视为召回失败：必带档不许被静默裁掉，宁可报错让作者精简，也不丢。
export const HARD_NARRATIVE_BUDGET_CAP = DEFAULT_TOTAL_NARRATIVE_BUDGET * 2;

/** 必带档标签：作者意图三件套、本章规划留白、本章空间位置/舞台卡/空间矛盾等显式标记。 */
export const MUST_HAVE_TAG = "must-have";

/**
 * 判断一张卡片是否属于「必带档」（不参与候选池竞争，装不下时诚实报错不静默裁掉）：
 * - hard 通道（硬设定、硬规则、退场约束、作者意图三件套、本章规划留白）
 * - 显式带 `must-have` 标签（如本章空间位置、命中舞台卡、空间矛盾告警）
 * - 本章出场角色的知情边界（knowledge）
 * - 本章出场角色的硬状态/设定（state + entity-canon / hard-state）
 * - 到期或逾期的伏笔（hooks + due-hook）
 */
export function isMustHaveCard(card: NarrativeContextCard): boolean {
  const tags = card.tags ?? [];
  if (card.channel === "hard") return true;
  if (tags.includes(MUST_HAVE_TAG)) return true;
  if (card.channel === "knowledge") return true;
  if (card.channel === "state" && (tags.includes(ENTITY_CANON_TAG) || tags.includes("hard-state"))) return true;
  if (card.channel === "hooks" && tags.includes("due-hook")) return true;
  return false;
}

export type NarrativeBudgetResult = Readonly<{
  cards: readonly PackedNarrativeContextCard[];
  mustHaveCardIds: readonly string[];
  poolCardIds: readonly string[];
  droppedCards: readonly NarrativeContextCard[];
  degradedCards: readonly DegradedNarrativeCard[];
  totalEstimatedTokens: number;
  mustHaveEstimatedTokens: number;
  poolEstimatedTokens: number;
  injectedTokensByChannel: Readonly<Partial<Record<NarrativeContextChannel, number>>>;
  channelBudgets: Readonly<Record<NarrativeContextChannel, number>>;
  /** 层级前情档位的最终预算（兼容字段）。 */
  storyArcBudget: number;
  warnings: readonly string[];
}>;

function detailIndex(level: JingweiBudgetDetailLevel): number {
  return DETAIL_LEVELS.indexOf(level);
}

function uniqueChannels(cards: readonly NarrativeContextCard[]): NarrativeContextChannel[] {
  return [...new Set(cards.map((card) => card.channel))];
}

function normalizeTokenBudget(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

type ResolvedBudgets = { channels: Record<NarrativeContextChannel, number>; storyArc: number };

function scaleBudgets(budgets: Readonly<Record<NarrativeContextChannel, number>>, storyArc: number, maxTokens?: number): ResolvedBudgets {
  const normalizedMax = normalizeTokenBudget(maxTokens);
  const total = Object.values(budgets).reduce((sum, value) => sum + normalizeTokenBudget(value), 0) + storyArc;
  if (normalizedMax <= 0 || total <= normalizedMax) return { channels: { ...budgets }, storyArc };

  const scale = normalizedMax / total;
  const scaled = Object.fromEntries(Object.entries(budgets).map(([channel, value]) => [channel, Math.floor(normalizeTokenBudget(value) * scale)])) as Record<NarrativeContextChannel, number>;
  const scaledArc = Math.floor(storyArc * scale);
  const allocated = Object.values(scaled).reduce((sum, value) => sum + value, 0) + scaledArc;
  let remainder = normalizedMax - allocated;
  for (const channel of ["hard", "state", "timeline", "recent-summary", "hooks", "facts", "character-kernel", "knowledge", "prose-evidence", "semantic", "relationship", "style"] satisfies readonly NarrativeContextChannel[]) {
    if (remainder <= 0) break;
    scaled[channel] += 1;
    remainder -= 1;
  }
  return { channels: scaled, storyArc: scaledArc };
}

/** 各通道最终预算（含 maxTokens 缩放）；召回前通道据此自裁，与打包时用的是同一份数字。 */
export function resolveNarrativeChannelBudgets(policy: NarrativeBudgetPolicy = {}): Record<NarrativeContextChannel, number> {
  return resolveBudgets(policy).channels;
}

function resolveBudgets(policy: NarrativeBudgetPolicy): ResolvedBudgets {
  const source = policy.channelBudgets
    ? Object.fromEntries(Object.keys(DEFAULT_NARRATIVE_CHANNEL_BUDGETS).map((channel) => [channel, policy.channelBudgets?.[channel as NarrativeContextChannel] ?? 0])) as Record<NarrativeContextChannel, number>
    : { ...DEFAULT_NARRATIVE_CHANNEL_BUDGETS };
  const normalized = Object.fromEntries(Object.entries(source).map(([channel, value]) => [channel, normalizeTokenBudget(value)])) as Record<NarrativeContextChannel, number>;
  // 层级前情挂在 timeline 分段：调用方圈定通道（channelBudgets）时，跟随 timeline 是否被圈定。
  const storyArc = normalizeTokenBudget(policy.storyArcBudget ?? (policy.channelBudgets ? policy.channelBudgets.timeline ?? 0 : DEFAULT_STORY_ARC_BUDGET));
  return scaleBudgets(normalized, storyArc, policy.maxTokens);
}

function isStoryArcCard(card: NarrativeContextCard): boolean {
  return card.tags.includes(STORY_ARC_TAG);
}

/**
 * 本章出场实体的 canon 设定（state 通道，标 entity-canon）：可降档，但在同通道里最后才动，
 * 全局裁剪时也排在可丢弃卡的最后；真被裁掉时由 packNarrativeContext 写进 warnings 点名，不静默。
 */
const ENTITY_CANON_TAG = "entity-canon";
const ENTITY_CANON_PRIORITY_LIFT = 1000;

function isEntityCanonCard(card: NarrativeContextCard): boolean {
  return card.tags.includes(ENTITY_CANON_TAG);
}

function contentAtLevel(card: NarrativeContextCard, level: JingweiBudgetDetailLevel): string {
  switch (level) {
    case "full":
      return card.content;
    case "normal":
      return card.normal ?? card.summary ?? card.brief;
    case "summary":
      return card.summary ?? card.brief;
    case "brief":
      return card.brief;
  }
}

function tokenEstimateFor(value: string, fallback: number): number {
  const estimated = estimateTokens(value);
  return Math.max(1, estimated || Math.min(Math.max(1, fallback), 1));
}

function tokenAtLevel(card: NarrativeContextCard, level: JingweiBudgetDetailLevel): number {
  if (level === "full") return Math.max(1, card.estimatedTokens);
  return tokenEstimateFor(contentAtLevel(card, level), card.estimatedTokens);
}

function packCard(card: NarrativeContextCard, detailLevel: JingweiBudgetDetailLevel): PackedNarrativeContextCard {
  return {
    card,
    detailLevel,
    content: contentAtLevel(card, detailLevel),
    estimatedTokens: tokenAtLevel(card, detailLevel),
  };
}

function recordDegradation(card: NarrativeContextCard, to: JingweiBudgetDetailLevel): DegradedNarrativeCard | undefined {
  return to === "full" ? undefined : { id: card.id, from: "full", to };
}

/**
 * 必带档装箱：先朝软预算降档；压不进软预算时允许越过软预算（此时产出信息级告知，不是失败），
 * 直到硬上限 hardCap——超过硬上限才产出 `hard channel exceeds hard cap` 溢出告警并点名最大的条目，
 * 由 overflow-guard 升级成写作用途的显式报错。
 */
function packHardChannel(cards: readonly NarrativeContextCard[], channelBudget: number, hardCap: number): { packed: PackedNarrativeContextCard[]; degraded: DegradedNarrativeCard[]; warnings: string[] } {
  const ordered = [...cards].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.priority - a.priority || a.id.localeCompare(b.id));
  const state = new Map<string, JingweiBudgetDetailLevel>(ordered.map((card) => [card.id, "full"]));
  const total = (): number => ordered.reduce((sum, card) => sum + tokenAtLevel(card, state.get(card.id) ?? "full"), 0);
  const byLowPriority = [...ordered].sort((a, b) => a.priority - b.priority || (a.score ?? 0) - (b.score ?? 0) || a.id.localeCompare(b.id));

  let guard = 0;
  while (total() > channelBudget && guard < ordered.length * DETAIL_LEVELS.length + 1) {
    guard += 1;
    const target = byLowPriority.find((card) => detailIndex(state.get(card.id) ?? "full") < DETAIL_LEVELS.length - 1);
    if (!target) break;
    const current = state.get(target.id) ?? "full";
    state.set(target.id, DETAIL_LEVELS[detailIndex(current) + 1] ?? "brief");
  }

  const packed = ordered.map((card) => packCard(card, state.get(card.id) ?? "full"));
  const degraded = packed.map((item) => recordDegradation(item.card, item.detailLevel)).filter((item): item is DegradedNarrativeCard => Boolean(item));
  const warnings: string[] = [];
  const finalTotal = total();
  if (finalTotal > hardCap) {
    // 超硬上限：点名最大的几条必带资料，报错文案由 overflow-guard 组装（须指出谁过大、建议精简内容）。
    const top = [...packed]
      .sort((a, b) => b.estimatedTokens - a.estimatedTokens)
      .slice(0, 3)
      .map((item) => `《${item.card.title}》（${item.card.channel}，约 ${item.estimatedTokens} token）`)
      .join("、");
    warnings.push(`hard channel exceeds hard cap after degradation: ${finalTotal}/${hardCap} largest: ${top}`);
  } else if (finalTotal > channelBudget) {
    // 越过软预算但在硬上限内：如实用信息级告知，不当作失败。
    warnings.push(`必带档资料（硬设定/规则等）全部降档后约 ${finalTotal} 估算 token，越过召回软预算 ${channelBudget}，仍在硬上限内故完整注入——正文质量优先，若嫌上下文过重可精简硬设定与写作规则。`);
  }
  return { packed, degraded, warnings };
}

function packDroppableChannel(cards: readonly NarrativeContextCard[], channelBudget: number): { packed: PackedNarrativeContextCard[]; dropped: NarrativeContextCard[]; degraded: DegradedNarrativeCard[] } {
  const ordered = [...cards].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.priority - a.priority || a.id.localeCompare(b.id));
  const itemById = new Map(ordered.map((card) => [card.id, card]));
  const result = applyTokenBudgetWithDegradation(ordered.map((card) => ({
    id: card.id,
    priority: card.priority + (card.score ?? 0) + (isEntityCanonCard(card) ? ENTITY_CANON_PRIORITY_LIFT : 0),
    initialLevel: "full" as const,
    levels: DETAIL_LEVELS.map((detailLevel) => ({ detailLevel, estimatedTokens: tokenAtLevel(card, detailLevel) })),
  })), channelBudget);

  const packed = result.items.map((item) => packCard(itemById.get(item.id)!, item.detailLevel));
  const droppedIds = new Set(result.droppedEntryIds);
  const dropped = ordered.filter((card) => droppedIds.has(card.id));
  const degraded = packed.map((item) => recordDegradation(item.card, item.detailLevel)).filter((item): item is DegradedNarrativeCard => Boolean(item));
  return { packed, dropped, degraded };
}

/** 层级前情档：严格按 priority 降档/丢弃（不掺 score），保证「本卷前情 > 前卷 > 全书梗概」的次序可预期。 */
function packStoryArcTier(cards: readonly NarrativeContextCard[], budget: number): { packed: PackedNarrativeContextCard[]; dropped: NarrativeContextCard[]; degraded: DegradedNarrativeCard[] } {
  const ordered = [...cards].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const itemById = new Map(ordered.map((card) => [card.id, card]));
  const result = applyTokenBudgetWithDegradation(ordered.map((card) => ({
    id: card.id,
    priority: card.priority,
    initialLevel: "full" as const,
    levels: DETAIL_LEVELS.map((detailLevel) => ({ detailLevel, estimatedTokens: tokenAtLevel(card, detailLevel) })),
  })), budget);
  const packed = result.items.map((item) => packCard(itemById.get(item.id)!, item.detailLevel));
  const droppedIds = new Set(result.droppedEntryIds);
  return {
    packed,
    dropped: ordered.filter((card) => droppedIds.has(card.id)),
    degraded: packed.map((item) => recordDegradation(item.card, item.detailLevel)).filter((item): item is DegradedNarrativeCard => Boolean(item)),
  };
}

function dropGloballyIfNeeded(
  packed: readonly PackedNarrativeContextCard[],
  maxTokens?: number,
): { packed: PackedNarrativeContextCard[]; dropped: NarrativeContextCard[] } {
  const budget = normalizeTokenBudget(maxTokens);
  if (budget <= 0) return { packed: [...packed], dropped: [] };
  const alive = new Set(packed.map((item) => item.card.id));
  let total = packed.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const dropOrder = [...packed]
    .filter((item) => item.card.channel !== "hard")
    .sort((a, b) => Number(isEntityCanonCard(a.card)) - Number(isEntityCanonCard(b.card)) || a.card.priority - b.card.priority || (a.card.score ?? 0) - (b.card.score ?? 0) || b.estimatedTokens - a.estimatedTokens || a.card.id.localeCompare(b.card.id));
  const dropped: NarrativeContextCard[] = [];
  for (const item of dropOrder) {
    if (total <= budget) break;
    alive.delete(item.card.id);
    total -= item.estimatedTokens;
    dropped.push(item.card);
  }
  return { packed: packed.filter((item) => alive.has(item.card.id)), dropped };
}

/**
 * 统一候选池装箱：不再按通道切固定预算，按统一打分从高到低贪心装满剩余预算；
 * 单卡 full 装不下时尝试降档（normal → summary → brief），仍装不下则落入 droppedCards 进索引卡。
 */
function packUnifiedCandidatePool(
  cards: readonly NarrativeContextCard[],
  remainingBudget: number,
): { packed: PackedNarrativeContextCard[]; dropped: NarrativeContextCard[]; degraded: DegradedNarrativeCard[] } {
  const ordered = [...cards].sort(
    (a, b) => (b.score ?? 0) - (a.score ?? 0) || b.priority - a.priority || a.id.localeCompare(b.id),
  );
  let budgetLeft = Math.max(0, remainingBudget);
  const packed: PackedNarrativeContextCard[] = [];
  const dropped: NarrativeContextCard[] = [];
  const degraded: DegradedNarrativeCard[] = [];

  for (const card of ordered) {
    if (budgetLeft <= 0) {
      dropped.push(card);
      continue;
    }
    let chosen: PackedNarrativeContextCard | undefined;
    for (const level of DETAIL_LEVELS) {
      const candidate = packCard(card, level);
      if (candidate.estimatedTokens <= budgetLeft) {
        chosen = candidate;
        break;
      }
    }
    if (chosen) {
      packed.push(chosen);
      budgetLeft -= chosen.estimatedTokens;
      const deg = recordDegradation(chosen.card, chosen.detailLevel);
      if (deg) degraded.push(deg);
    } else {
      dropped.push(card);
    }
  }
  return { packed, dropped, degraded };
}

/** 该卡片在打分时是否吃到了「旧」的负加权（新近变动加权为负）。用于可解释诊断。 */
function isAgedDown(card: NarrativeContextCard): boolean {
  const boost = card.scoreBreakdown?.recentChangeBoost;
  return typeof boost === "number" && boost < 0;
}

export function packNarrativeContext(cards: readonly NarrativeContextCard[], policy: NarrativeBudgetPolicy = {}): NarrativeBudgetResult {
  const resolved = resolveBudgets(policy);
  const channelBudgets = resolved.channels;
  const warnings: string[] = [];
  const degradedCards: DegradedNarrativeCard[] = [];
  const droppedCards: NarrativeContextCard[] = [];

  // 若调用方显式传了 channelBudgets（如 memory.read(channels=["facts"]) 窄范围按需取用），只保留圈定通道的卡片。
  const scopedCards = policy.channelBudgets
    ? cards.filter((card) => (policy.channelBudgets?.[card.channel] ?? 0) > 0)
    : cards;

  const totalBudget = policy.maxTokens !== undefined
    ? normalizeTokenBudget(policy.maxTokens)
    : policy.channelBudgets
      ? Object.values(policy.channelBudgets).reduce((sum, value) => sum + normalizeTokenBudget(value), 0)
      : DEFAULT_TOTAL_NARRATIVE_BUDGET;

  // 两档分流：必带档（不参与竞争，永不静默丢弃）vs 统一候选池（按统一分从高往下装满剩余预算）。
  const mustCards = scopedCards.filter(isMustHaveCard);
  const poolCards = scopedCards.filter((card) => !isMustHaveCard(card));

  // 硬上限 = 软预算的 2 倍：必带档允许越过软预算，只有超过硬上限才升级为显式报错。
  // 生产口径下软预算恒为内置固定值 24000（DEFAULT_TOTAL_NARRATIVE_BUDGET），硬上限恒为 48000（HARD_NARRATIVE_BUDGET_CAP）；
  // 没有配置项或工具入参能调它。
  const mustResult = packHardChannel(mustCards, totalBudget, totalBudget * 2);
  degradedCards.push(...mustResult.degraded);
  warnings.push(...mustResult.warnings);

  const mustHaveEstimatedTokens = mustResult.packed.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const remainingBudget = Math.max(0, totalBudget - mustHaveEstimatedTokens);

  const poolResult = packUnifiedCandidatePool(poolCards, remainingBudget);
  degradedCards.push(...poolResult.degraded);
  droppedCards.push(...poolResult.dropped);

  const poolEstimatedTokens = poolResult.packed.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const mustHaveCardIds = mustResult.packed.map((item) => item.card.id);
  const poolCardIds = poolResult.packed.map((item) => item.card.id);

  // 关键内容通道有候选被整卡折入目录时按通道汇总点名，不静默变薄。
  const DROPPED_CHANNEL_WARNINGS: ReadonlyArray<readonly [NarrativeContextChannel, string, string]> = [
    ["state", "角色当前状态", "正文里人物的伤势、位置、心态可能接不上前文"],
    ["hooks", "伏笔线索", "正文可能漏推进或误回收伏笔"],
    ["facts", "已发生事实", "正文可能与前文既成事实矛盾"],
  ];
  for (const [channel, label, impact] of DROPPED_CHANNEL_WARNINGS) {
    const dropped = droppedCards.filter((card) => card.channel === channel && !isEntityCanonCard(card));
    if (dropped.length === 0) continue;
    const titles = dropped.slice(0, 3).map((card) => `《${card.title}》`).join("、");
    const suffix = dropped.length > 3 ? ` 等，共 ${dropped.length} 条` : dropped.length > 1 ? `，共 ${dropped.length} 条` : "";
    warnings.push(
      `召回预算不足，${label}通道有内容未注入：${titles}${suffix}。${impact}。可精简这些条目的正文与摘要释放预算，或重调 memory.read 只点名需要的通道按需取用。`,
    );
  }

  // 可解释：新近变动加权让长期未变动的旧内容在候选池竞争中吃负加权，点名「谁因为旧而落选」。
  const agedDroppedIds = droppedCards.filter(isAgedDown).map((card) => card.id);
  if (agedDroppedIds.length > 0) {
    warnings.push(`因长期未变动（新近度低）被丢弃 ${agedDroppedIds.length} 张卡片：${agedDroppedIds.join("、")}`);
  }
  const degradedIdSet = new Set(degradedCards.map((item) => item.id));
  const agedDegradedIds = [...mustResult.packed, ...poolResult.packed]
    .filter((item) => degradedIdSet.has(item.card.id) && isAgedDown(item.card))
    .map((item) => item.card.id);
  if (agedDegradedIds.length > 0) {
    warnings.push(`因长期未变动（新近度低）被降级 ${agedDegradedIds.length} 张卡片：${agedDegradedIds.join("、")}`);
  }

  const finalCards = [...mustResult.packed, ...poolResult.packed].sort(
    (a, b) => Number(isMustHaveCard(b.card)) - Number(isMustHaveCard(a.card))
      || (b.card.score ?? 0) - (a.card.score ?? 0)
      || b.card.priority - a.card.priority
      || a.card.id.localeCompare(b.card.id),
  );
  const totalEstimatedTokens = mustHaveEstimatedTokens + poolEstimatedTokens;
  const injectedTokensByChannel: Partial<Record<NarrativeContextChannel, number>> = {};
  for (const item of finalCards) {
    injectedTokensByChannel[item.card.channel] = (injectedTokensByChannel[item.card.channel] ?? 0) + item.estimatedTokens;
  }

  return {
    cards: finalCards,
    mustHaveCardIds,
    poolCardIds,
    droppedCards,
    degradedCards,
    totalEstimatedTokens,
    mustHaveEstimatedTokens,
    poolEstimatedTokens,
    injectedTokensByChannel,
    channelBudgets,
    storyArcBudget: resolved.storyArc,
    warnings,
  };
}
