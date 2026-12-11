/**
 * 写作法与节奏档案之间的派生视图（纯函数，无 Node 依赖）：
 * - writingMethodPacingChanges：某个写作法相对规则默认实际改了哪些节奏规则（等值覆写不算改变）；
 * - volumeStageLayout：卷内四段（布局 / 反应 / 进攻 / 解决）的分界比例，从本书节奏档案推出，不写死比例。
 *
 * 四段分界口径：第一段到「阶段摘要切分」（stageCheckpointRatio，四盒的第一盒），第四段从「收敛期起点」
 * （convergenceRatio）开始，中点取二者正中（第二幕的中间）。两条规则都按「作者覆写 > 写作法 > 默认」解析，
 * 所以作者改值或换写作法（例如麦基把收敛期起点推到 83%）时，四段位置随之变化。
 * - alignVolumeAnchorRatio：作者覆写这两条规则后，写作法的卷比例锚点跟着挪，不和四段分界打架。
 */
import { DEFAULT_PACING_PROFILE } from "../pacing-profile/profile.js";
import { wordsToChapters } from "../pacing-profile/convert.js";
import { PACING_RULES, isPacingRuleId } from "../pacing-profile/rules.js";
import type {
  PacingProfile,
  PacingResolvedValue,
  PacingRule,
  PacingRuleId,
  PacingRuleSource,
  PacingValueOrigin,
} from "../pacing-profile/types.js";
import type { WritingMethod } from "./types.js";

export interface WritingMethodPacingChange {
  readonly ruleId: PacingRuleId;
  readonly label: string;
  readonly unit: PacingRule["unit"];
  readonly defaultValue: number;
  /** 写作法给的值。 */
  readonly methodValue: number;
  readonly source: PacingRuleSource;
  /** 本书实际生效值：作者覆写优先；没给档案、或档案属于别的写作法时等于 methodValue。 */
  readonly effectiveValue: number;
  readonly effectiveOrigin: PacingValueOrigin;
}

function sourceText(source: PacingRuleSource | undefined): string {
  if (!source) return "";
  return source.section ? `${source.book} ${source.section}` : source.book;
}

/** 节奏值给人看的写法：比例 → 百分比，字数 → 万字（附本书每章字数下的章数），计数原样。 */
export function formatPacingValue(rule: PacingRule, value: number, chapterWordCount?: number): string {
  if (rule.unit === "ratio") return `${Math.round(value * 100)}%`;
  if (rule.unit === "count") return String(value);
  const words = value >= 10_000 ? `${Number((value / 10_000).toFixed(2))} 万字` : `${value} 字`;
  return chapterWordCount ? `${words}（约 ${wordsToChapters(value, chapterWordCount)} 章）` : words;
}

/**
 * 写作法相对规则默认实际改变的节奏规则（按规则登记顺序）。
 * 未登记的规则 id、与默认值相同的覆写都不列。传入本书档案时附上实际生效值（作者覆写会压过写作法）。
 */
export function writingMethodPacingChanges(method: WritingMethod, profile?: PacingProfile): WritingMethodPacingChange[] {
  const overrides = method.pacingOverrides ?? {};
  const changes: WritingMethodPacingChange[] = [];
  for (const [id, entry] of Object.entries(overrides)) {
    if (!entry || !isPacingRuleId(id)) continue;
    const rule = PACING_RULES[id];
    if (entry.value === rule.defaultValue) continue;
    const resolved: PacingResolvedValue | undefined = profile && profile.writingMethodId === method.id ? profile.values[id] : undefined;
    const authorWins = resolved?.origin === "author";
    changes.push({
      ruleId: id,
      label: rule.label,
      unit: rule.unit,
      defaultValue: rule.defaultValue,
      methodValue: entry.value,
      source: entry.source,
      effectiveValue: authorWins ? resolved.value : entry.value,
      effectiveOrigin: authorWins ? "author" : "method",
    });
  }
  const order = new Map(Object.keys(PACING_RULES).map((id, index) => [id, index]));
  return changes.sort((a, b) => (order.get(a.ruleId) ?? 0) - (order.get(b.ruleId) ?? 0));
}

/** 一句话说明写作法改了哪些节奏规则；没有改变时说明全部按默认。 */
export function describeWritingMethodPacingChanges(
  method: WritingMethod,
  changes: readonly WritingMethodPacingChange[],
  chapterWordCount?: number,
): string {
  if (changes.length === 0) return `「${method.name}」不改节奏规则，全部按规则默认值（作者覆写仍优先）。`;
  const items = changes.map((change) => {
    const rule = PACING_RULES[change.ruleId];
    const base = `${change.label} ${formatPacingValue(rule, change.defaultValue, chapterWordCount)} → ${formatPacingValue(rule, change.methodValue, chapterWordCount)}（${sourceText(change.source)}）`;
    return change.effectiveOrigin === "author"
      ? `${base}，本书作者已改为 ${formatPacingValue(rule, change.effectiveValue, chapterWordCount)}，以作者为准`
      : base;
  });
  return `「${method.name}」改变的节奏规则：${items.join("；")}。`;
}

export interface VolumeStageLayout {
  /** 第一段（布局）结束、第二段开始的进度比例。 */
  readonly setupEnd: number;
  /** 中点：第二、三段分界。 */
  readonly midpoint: number;
  /** 第四段（解决）起点 = 收敛期起点。 */
  readonly convergence: number;
  /** 分界比例从哪来，例如「第一段至 25%（规则默认）；第四段自 83% 起（写作法锚点：罗伯特·麦基《故事》第九章 幕设计）」。 */
  readonly basis: string;
}

function originText(value: PacingResolvedValue): string {
  if (value.origin === "author") return "作者设定";
  if (value.origin === "preset") return "本书节奏档位";
  if (value.origin === "method") return `写作法锚点：${sourceText(value.methodSource) || value.methodId || "当前写作法"}`;
  return "规则默认";
}

/** 卷内四段分界比例（按本书节奏档案）。阶段切分不小于收敛期起点时，第一段取收敛期起点的三分之一，保证四段有序。 */
export function volumeStageLayout(profile?: PacingProfile): VolumeStageLayout {
  const resolved = profile ?? DEFAULT_PACING_PROFILE;
  const stage = resolved.values.stageCheckpointRatio;
  const converge = resolved.values.convergenceRatio;
  const convergence = converge.value;
  const setupEnd = stage.value < convergence ? stage.value : convergence / 3;
  const midpoint = (setupEnd + convergence) / 2;
  const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;
  return {
    setupEnd,
    midpoint,
    convergence,
    basis: `第一段至 ${pct(setupEnd)}（${originText(stage)}）；中点约 ${pct(midpoint)}；第四段自 ${pct(convergence)} 起（${originText(converge)}）`,
  };
}

/** 阶段切分不小于收敛期起点时的兜底：第一段取收敛期起点的三分之一（与 volumeStageLayout 同口径）。 */
function orderedSplit(stage: number, convergence: number): { readonly stage: number; readonly convergence: number } {
  return { stage: stage < convergence ? stage : convergence / 3, convergence };
}

/**
 * 卷比例锚点跟随作者覆写：写作法的卷锚点是按它自己的阶段切分 / 收敛期起点排的
 * （单测保证首个卷锚点 = 阶段切分、最后一个 = 收敛期起点）。作者在节奏档案里改了这两条规则后，
 * 锚点按分段线性映射挪到新位置：[0, 原切分] → [0, 新切分]，[原切分, 原收敛] → [新切分, 新收敛]，
 * [原收敛, 1] → [新收敛, 1]。中点因此落在新的两者正中，与 volumeStageLayout 的四段分界一致。
 * 只有作者覆写才挪；没有覆写、或没有传档案时原样返回。
 */
export function alignVolumeAnchorRatio(ratio: number, method: Pick<WritingMethod, "pacingOverrides">, profile?: Partial<Pick<PacingProfile, "values">>): number {
  const stageValue = profile?.values?.stageCheckpointRatio;
  const convergeValue = profile?.values?.convergenceRatio;
  if (stageValue?.origin !== "author" && convergeValue?.origin !== "author") return ratio;
  const native = orderedSplit(
    method.pacingOverrides?.stageCheckpointRatio?.value ?? PACING_RULES.stageCheckpointRatio.defaultValue,
    method.pacingOverrides?.convergenceRatio?.value ?? PACING_RULES.convergenceRatio.defaultValue,
  );
  const target = orderedSplit(
    stageValue?.origin === "author" ? stageValue.value : native.stage,
    convergeValue?.origin === "author" ? convergeValue.value : native.convergence,
  );
  const lerp = (x: number, x0: number, x1: number, y0: number, y1: number) => (x1 === x0 ? y0 : y0 + ((x - x0) / (x1 - x0)) * (y1 - y0));
  if (ratio <= native.stage) return lerp(ratio, 0, native.stage, 0, target.stage);
  if (ratio <= native.convergence) return lerp(ratio, native.stage, native.convergence, target.stage, target.convergence);
  return lerp(ratio, native.convergence, 1, target.convergence, 1);
}

/** 进度比例落在四段里的第几段（1–4）；落在分界上算前一段（分界章就是该段的支点章）。 */
export function volumeStageIndex(ratio: number, layout: VolumeStageLayout): 1 | 2 | 3 | 4 {
  if (ratio <= layout.setupEnd) return 1;
  if (ratio <= layout.midpoint) return 2;
  if (ratio <= layout.convergence) return 3;
  return 4;
}
