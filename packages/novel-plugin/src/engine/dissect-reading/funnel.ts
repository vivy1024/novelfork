/**
 * 千章书四步漏斗：分层抽样索引（纯函数）。
 *
 * 千章长篇动辄几百万字，不能整本塞进上下文。漏斗把「该读哪些章」压成一个
 * 有结构的采样清单，四步层层递进：
 *   1. 开篇黄金三章 + 前 10 章 —— 一本书怎么抓读者；
 *   2. 卷首卷尾 / 换地图节点 —— 大结构怎么转弯；
 *   3. 爽点蓄水与高潮章 —— 张力曲线上的峰值与峰值前的蓄水；
 *   4. 中段常规抽样 —— 普通章节平均水准。
 * 剩下的章不进首轮精读，需要时按段号精准补读。
 */

export interface FunnelChapterMetric {
  readonly number: number;
  readonly title?: string;
  readonly words?: number;
  readonly tension?: number;
  readonly hookCount?: number;
  /** 卷纲推导的换地图/卷边界章号由调用方单独传入 volumeBoundaries。 */
  readonly anomaly?: string;
}

export interface FunnelEntry {
  readonly ordinal: number;
  readonly step: 1 | 2 | 3 | 4;
  readonly reason: string;
}

export interface FunnelPlan {
  readonly totalChapters: number;
  readonly entries: readonly FunnelEntry[];
  /** 四步各自的章数统计，供摘要展示。 */
  readonly stepCounts: { step1: number; step2: number; step3: number; step4: number };
  /** 漏斗之外的章节数（需要时按段补读）。 */
  readonly omitted: number;
}

export interface FunnelOptions {
  /** 采样章数预算，默认 30。短于预算的书全员进 step1/step4。 */
  readonly budget?: number;
  /** 卷首卷尾/换地图节点章号（来自卷纲或作者标注）。 */
  readonly volumeBoundaries?: readonly number[];
  /** 张力进入「高潮」的分位阈值（0-1），默认取前 12%。 */
  readonly climaxQuantile?: number;
  /** 高潮章前的蓄水窗口（章数），默认 2。 */
  readonly backingWindow?: number;
}

/** 等距抽样：从 candidates 里均匀取 count 个（含首尾）。 */
function evenSample(candidates: readonly number[], count: number): number[] {
  if (candidates.length <= count) return [...candidates];
  if (count <= 1) return [candidates[0]!];
  const out: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const position = Math.round((index * (candidates.length - 1)) / (count - 1));
    const value = candidates[position]!;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

export function buildFunnelPlan(chapters: readonly FunnelChapterMetric[], options: FunnelOptions = {}): FunnelPlan {
  const total = chapters.length;
  if (total === 0) {
    return { totalChapters: 0, entries: [], stepCounts: { step1: 0, step2: 0, step3: 0, step4: 0 }, omitted: 0 };
  }
  const budget = Math.max(4, Math.trunc(options.budget ?? 30));
  const boundarySet = new Set((options.volumeBoundaries ?? []).map((value) => Math.trunc(value)).filter((value) => value >= 1 && value <= total));
  const climaxQuantile = Math.min(0.5, Math.max(0.02, options.climaxQuantile ?? 0.12));
  const backingWindow = Math.max(1, Math.trunc(options.backingWindow ?? 2));

  const story = chapters.filter((chapter) => chapter.anomaly !== "notice");
  const effective = story.length > 0 ? story : chapters;
  const ordinals = effective.map((chapter) => chapter.number);

  const chosen = new Map<number, FunnelEntry>();
  /** 章号入列顺序：预算超额时按 step 4→3→2→1 从后往前淘汰。 */
  const insertionOrder: number[] = [];
  const take = (ordinal: number, step: FunnelEntry["step"], reason: string) => {
    if (chosen.has(ordinal)) return;
    chosen.set(ordinal, { ordinal, step, reason });
    insertionOrder.push(ordinal);
  };

  // ── 第 1 步：开篇黄金三章 + 前 10 章 ──────────────────────────────────────
  for (const ordinal of ordinals.slice(0, 10)) {
    const metric = effective.find((chapter) => chapter.number === ordinal);
    take(ordinal, 1, ordinal <= 3 ? "黄金三章：开篇怎么抓读者" : `前 10 章奠基期${metric?.title ? `（${metric.title}）` : ""}`);
  }

  // ── 第 2 步：卷首卷尾 / 换地图节点 ────────────────────────────────────────
  const boundaryOrdinals = [...boundarySet].sort((a, b) => a - b);
  for (const ordinal of boundaryOrdinals) {
    take(ordinal, 2, "卷首/卷尾或换地图节点：大结构转弯处");
    // 卷尾章（边界前一章）一并纳入。
    if (ordinal > 1) take(ordinal - 1, 2, "卷边界前一章：换地图前的收束");
  }

  // ── 第 3 步：爽点蓄水与高潮章 ─────────────────────────────────────────────
  // 高潮判定用 mean+1σ 统计阈值而不是固定分位：全量扫描的书每章都有张力值，
  // 「前 12%」会把 120/1000 章都算成高潮。统计阈值只留真正的峰值；
  // 分布太平时（标准差近 0）回退到前 2 章，并设规模上限防膨胀。
  const tensioned = effective.filter((chapter) => typeof chapter.tension === "number" && chapter.tension > 0);
  if (tensioned.length >= 8) {
    const values = tensioned.map((chapter) => chapter.tension ?? 0);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    const stddev = Math.sqrt(variance);
    const threshold = mean + stddev * Math.max(0.5, climaxQuantile * 8);
    const cap = Math.max(2, Math.ceil(effective.length / 50));
    let climaxChapters = tensioned.filter((chapter) => (chapter.tension ?? 0) >= threshold && (chapter.tension ?? 0) > mean);
    if (climaxChapters.length < 2) {
      climaxChapters = [...tensioned].sort((a, b) => (b.tension ?? 0) - (a.tension ?? 0)).slice(0, 2);
    }
    if (climaxChapters.length > cap) {
      climaxChapters = [...climaxChapters].sort((a, b) => (b.tension ?? 0) - (a.tension ?? 0)).slice(0, cap);
    }
    const sorted = [...tensioned].sort((a, b) => (b.tension ?? 0) - (a.tension ?? 0));
    const climax = climaxChapters.map((chapter) => chapter.number).sort((a, b) => a - b);
    for (const ordinal of climax) {
      take(ordinal, 3, `高潮章：张力峰值 ${sorted.find((chapter) => chapter.number === ordinal)?.tension ?? ""}`.trim());
      // 蓄水窗口：高潮前的铺垫章。
      for (let back = 1; back <= backingWindow; back += 1) {
        const before = ordinal - back;
        if (before >= 1 && ordinals.includes(before)) take(before, 3, "高潮前蓄水章：铺垫与压抑");
      }
    }
  }

  // ── 第 4 步：中段常规抽样，填满剩余预算 ───────────────────────────────────
  const remaining = ordinals.filter((ordinal) => !chosen.has(ordinal));
  const rest = Math.max(0, budget - chosen.size);
  if (rest > 0 && remaining.length > 0) {
    for (const ordinal of evenSample(remaining, rest)) {
      take(ordinal, 4, "中段常规抽样：普通章节的平均水准");
    }
  }

  // ── 预算硬约束：第 3 步在千章书里可能膨胀（高潮+蓄水窗口），超额时
  //    按 step 4→3→2→1 的牺牲顺序、后入列先淘汰裁回预算内。
  if (chosen.size > budget) {
    const victims = [...insertionOrder].reverse().sort((a, b) => {
      const stepA = chosen.get(a)?.step ?? 4;
      const stepB = chosen.get(b)?.step ?? 4;
      if (stepA !== stepB) return stepB - stepA;
      return insertionOrder.lastIndexOf(b) - insertionOrder.lastIndexOf(a);
    });
    for (const ordinal of victims) {
      if (chosen.size <= budget) break;
      chosen.delete(ordinal);
    }
  }

  const entries = [...chosen.values()].sort((a, b) => a.ordinal - b.ordinal);
  const stepCounts = {
    step1: entries.filter((entry) => entry.step === 1).length,
    step2: entries.filter((entry) => entry.step === 2).length,
    step3: entries.filter((entry) => entry.step === 3).length,
    step4: entries.filter((entry) => entry.step === 4).length,
  };
  return {
    totalChapters: total,
    entries,
    stepCounts,
    omitted: total - entries.length,
  };
}
