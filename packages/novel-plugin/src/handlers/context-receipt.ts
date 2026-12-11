/**
 * 写前可视化上下文收据（ContextReceipt，T2.4）。
 *
 * 将 write-preflight 构造的召回包转化为作者一眼能看懂的收据：
 * - 截至第几章
 * - 带了哪些资料（每类条目名与大致字数占比）
 * - 哪些资料因篇幅被折叠成可回查指针
 * - 是否用到了还没确认的卷摘要
 */

import { createHash } from "node:crypto";
import { isMustHaveCard } from "../engine/narrative-memory/budget.js";
import type { NarrativeContextPackage } from "../engine/narrative-memory/types.js";

export interface ContextReceiptCategory {
  readonly key: string;
  readonly label: string;
  readonly tier?: "must" | "pool";
  readonly items: readonly string[];
  readonly sharePercent: number;
  readonly approxChars: number;
}

export interface ContextReceiptFoldedPointer {
  readonly title: string;
  readonly categoryLabel: string;
  readonly chapter?: number;
  readonly summary?: string;
  readonly reason: string;
  readonly refetchHint?: string;
}

export interface ContextReceipt {
  readonly id: string;
  readonly asOfChapter: number;
  readonly headline: string;
  readonly categories: readonly ContextReceiptCategory[];
  readonly mustHaveCategories?: readonly ContextReceiptCategory[];
  readonly poolCategories?: readonly ContextReceiptCategory[];
  readonly foldedPointers: readonly ContextReceiptFoldedPointer[];
  readonly includesUnconfirmedVolumeSummary: boolean;
}

const RECEIPT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  "scene-spec": "本章蓝图",
  hard: "核心设定",
  state: "角色当前状态",
  hooks: "到期与活跃伏笔",
  timeline: "时间线动态",
  facts: "前文关键事实",
  style: "文风与角色声线",
  semantic: "关联回忆",
  "character-kernel": "人物内核",
  "story-arc": "卷级梗概",
  "recent-summary": "近章摘要",
  knowledge: "角色知情边界",
  "prose-evidence": "前文原文片段",
};

export function receiptCategoryLabel(channel: string): string {
  return RECEIPT_CATEGORY_LABELS[channel] ?? "相关资料";
}

function estimateCharsFromTokens(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.max(1, Math.round(tokens * 1.5));
}

function detectUnconfirmedVolumeSummary(pack: NarrativeContextPackage): boolean {
  const storyArcStat = pack.diagnostics.channelStats.find((stat) => stat.channel === "story-arc");
  const meta = (storyArcStat?.metadata ?? {}) as Record<string, unknown>;
  if (meta.hasUnconfirmedSummary === true || meta.includesUnconfirmed === true) return true;
  if (typeof meta.unconfirmedCount === "number" && meta.unconfirmedCount > 0) return true;

  for (const card of pack.cards) {
    if (String(card.channel) !== "story-arc") continue;
    const text = `${card.title ?? ""} ${card.content ?? ""}`;
    if (text.includes("未确认") || text.includes("待确认") || text.includes("草稿")) {
      return true;
    }
  }
  return false;
}

function buildHeadline(categories: readonly ContextReceiptCategory[]): string {
  if (categories.length === 0) {
    return "这章暂未带入额外前文资料";
  }
  const highlights: string[] = [];
  for (const cat of categories.slice(0, 4)) {
    if (cat.key === "hooks" && cat.items.length > 0) {
      highlights.push(`${cat.items.length} 条伏笔`);
    } else if (cat.items.length > 0) {
      const first = cat.items[0]!;
      highlights.push(cat.items.length > 1 ? `${cat.label}（${first}等 ${cat.items.length} 项）` : `${cat.label}（${first}）`);
    } else {
      highlights.push(cat.label);
    }
  }
  const suffix = categories.length > 4 ? `等 ${categories.length} 类资料` : "";
  return `这章带上了：${highlights.join("、")}${suffix}`;
}

export function buildContextReceipt(input: {
  readonly pack: NarrativeContextPackage;
  readonly asOfChapter: number;
}): ContextReceipt {
  const { pack, asOfChapter } = input;
  const cardsByChannel = new Map<string, string[]>();
  for (const card of pack.cards) {
    const title = (card.title ?? "").trim();
    if (!title) continue;
    const list = cardsByChannel.get(card.channel) ?? [];
    if (!list.includes(title) && list.length < 8) {
      list.push(title);
    }
    cardsByChannel.set(card.channel, list);
  }

  const activeStats = pack.diagnostics.channelStats.filter((stat) => {
    const injected = pack.diagnostics.injectedTokensByChannel[stat.channel] ?? 0;
    return injected > 0 || stat.returnedCount > 0;
  });

  const mustCardIdSet = new Set(pack.diagnostics.mustHaveCardIds ?? []);
  const cardsByTierAndChannel = new Map<string, { tier: "must" | "pool"; channel: string; items: string[]; tokens: number }>();
  for (const card of pack.cards) {
    const isMust = mustCardIdSet.size > 0 ? mustCardIdSet.has(card.id) : isMustHaveCard(card);
    const tier: "must" | "pool" = isMust ? "must" : "pool";
    const bucketKey = `${tier}:${card.channel}`;
    const bucket = cardsByTierAndChannel.get(bucketKey) ?? { tier, channel: card.channel, items: [], tokens: 0 };
    const title = (card.title ?? "").trim();
    if (title && !bucket.items.includes(title) && bucket.items.length < 8) {
      bucket.items.push(title);
    }
    bucket.tokens += card.estimatedTokens ?? 0;
    cardsByTierAndChannel.set(bucketKey, bucket);
  }

  const totalInjectedTokens = activeStats.reduce(
    (sum, stat) => sum + (pack.diagnostics.injectedTokensByChannel[stat.channel] ?? stat.estimatedTokens ?? 0),
    0,
  );

  const categories: ContextReceiptCategory[] = activeStats
    .map((stat) => {
      const tokens = pack.diagnostics.injectedTokensByChannel[stat.channel] ?? stat.estimatedTokens ?? 0;
      const sharePercent =
        totalInjectedTokens > 0
          ? Math.max(1, Math.round((tokens / totalInjectedTokens) * 100))
          : 0;
      const hasMust = cardsByTierAndChannel.has(`must:${stat.channel}`);
      const hasPool = cardsByTierAndChannel.has(`pool:${stat.channel}`);
      const tier: "must" | "pool" = hasMust && !hasPool ? "must" : stat.channel === "hard" || stat.channel === "knowledge" ? "must" : "pool";
      return {
        key: stat.channel,
        label: receiptCategoryLabel(stat.channel),
        tier,
        items: cardsByChannel.get(stat.channel) ?? [],
        sharePercent,
        approxChars: estimateCharsFromTokens(tokens),
      };
    })
    .sort((a, b) => b.approxChars - a.approxChars);

  const tierTotalTokens = [...cardsByTierAndChannel.values()].reduce((sum, b) => sum + b.tokens, 0) || totalInjectedTokens;
  const toTierCategories = (tier: "must" | "pool"): ContextReceiptCategory[] =>
    [...cardsByTierAndChannel.values()]
      .filter((b) => b.tier === tier)
      .map((b) => ({
        key: b.channel,
        label: receiptCategoryLabel(b.channel),
        tier,
        items: b.items,
        sharePercent: tierTotalTokens > 0 ? Math.max(1, Math.round((b.tokens / tierTotalTokens) * 100)) : 0,
        approxChars: estimateCharsFromTokens(b.tokens),
      }))
      .sort((a, b) => b.approxChars - a.approxChars);

  const mustHaveCategories = toTierCategories("must");
  const poolCategories = toTierCategories("pool");

  const trimReasonById = new Map<string, string>();
  for (const r of pack.diagnostics.trimReasons ?? []) {
    if (r.id && r.reason) trimReasonById.set(r.id, r.reason);
  }

  const foldedPointers: ContextReceiptFoldedPointer[] = (pack.diagnostics.droppedCards ?? []).map((card) => ({
    title: card.title || card.id,
    categoryLabel: receiptCategoryLabel(card.channel),
    ...(card.chapter !== undefined ? { chapter: card.chapter } : {}),
    ...(card.summary ? { summary: card.summary } : {}),
    reason: trimReasonById.get(card.id) || "因篇幅限制折叠为可随时回查的指针",
    ...(card.refetchHint ? { refetchHint: card.refetchHint } : {}),
  }));

  const includesUnconfirmedVolumeSummary = detectUnconfirmedVolumeSummary(pack);
  const headline = buildHeadline(categories);

  const fingerprintSource = JSON.stringify({
    asOfChapter,
    categories: categories.map((c) => [c.key, c.items, c.approxChars]),
    folded: foldedPointers.map((f) => f.title),
    includesUnconfirmedVolumeSummary,
  });
  const id = createHash("sha256").update(fingerprintSource).digest("hex").slice(0, 10);

  return {
    id,
    asOfChapter: Math.max(0, Math.trunc(asOfChapter)),
    headline,
    categories,
    mustHaveCategories,
    poolCategories,
    foldedPointers,
    includesUnconfirmedVolumeSummary,
  };
}
