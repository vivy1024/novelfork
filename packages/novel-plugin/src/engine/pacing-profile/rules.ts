/**
 * 节奏规则注册表：所有节奏阈值的唯一默认值来源。
 *
 * 写作规律（group=writing）必须带出处；工程参数（group=engineering）是提醒条数、展示截断这类
 * 与写作规律无关的上限，同样允许作者覆写，设置页会标注「工程参数」。
 * 字数类规则按「每章字数」在运行时换算成章数，不在这里写章数。
 */
import type { PacingRule, PacingRuleId, PacingRuleSource } from "./types.js";

const QIANHUAN = "别说你懂写网文（千幻冰云）";
const SNOWFLAKE = "雪花写作法：10步写出一篇好小说";
const STORY_ENGINEERING = "故事工程";
const MCKEE = "罗伯特·麦基《故事》";
const NOVELFORK = "NovelFork 现有口径";

const WORDS_MIN = 1_000;
const WORDS_MAX = 2_000_000;

function writing(
  id: PacingRuleId,
  unit: "words" | "ratio",
  defaultValue: number,
  label: string,
  description: string,
  source: PacingRuleSource,
): PacingRule {
  return {
    id,
    group: "writing",
    unit,
    defaultValue,
    min: unit === "ratio" ? 0.05 : WORDS_MIN,
    max: unit === "ratio" ? 0.99 : WORDS_MAX,
    label,
    description,
    source,
  };
}

function engineering(id: PacingRuleId, defaultValue: number, label: string, description: string, max = 500): PacingRule {
  return { id, group: "engineering", unit: "count", defaultValue, min: 1, max, label, description };
}

export const PACING_RULES: Readonly<Record<PacingRuleId, PacingRule>> = {
  localStallWords: writing(
    "localStallWords",
    "words",
    10_000,
    "剧情线断档",
    "一条剧情线超过这么多字没有新进展，就提醒它停滞了。",
    { book: QIANHUAN, section: "split_004", quote: "1万字之内，要让读者看到变化" },
  ),
  oppressionMaxWords: writing(
    "oppressionMaxWords",
    "words",
    10_000,
    "压抑 / 憋屈上限",
    "主角连续受压不宜超过这么多字，超过就提醒给一点甜头或转机。",
    { book: QIANHUAN, section: "split_004", quote: "最惨不能惨过三章，最爽也不能爽过三章" },
  ),
  arcLengthWords: writing(
    "arcLengthWords",
    "words",
    10_000,
    "一个局的篇幅",
    "开局、布局、解局构成一个局，在最后一章结尾布置高潮。",
    { book: QIANHUAN, section: "split_032", quote: "每1万字左右……开局、布局、解局……大概三四章一个局" },
  ),
  climaxSmallWords: writing(
    "climaxSmallWords",
    "words",
    10_000,
    "小高潮间隔",
    "小情节约这么多字完成一次起伏。",
    { book: QIANHUAN, section: "split_049《速度》", quote: "小情节三章左右" },
  ),
  climaxMidWords: writing(
    "climaxMidWords",
    "words",
    30_000,
    "中等高潮间隔",
    "约这么多字安排一次中等高潮。",
    { book: QIANHUAN, section: "split_049《速度》" },
  ),
  climaxMidLargeWords: writing(
    "climaxMidLargeWords",
    "words",
    60_000,
    "中大高潮间隔",
    "约这么多字安排一次中大高潮，通常对应一个阶段的收束。",
    { book: QIANHUAN, section: "split_032 / split_049", quote: "二十章也就6万字" },
  ),
  climaxLargeWords: writing(
    "climaxLargeWords",
    "words",
    200_000,
    "大高潮间隔",
    "一次完整的大高潮约这么多字，常与卷末或上架节点对齐。",
    { book: QIANHUAN, section: "split_048 / split_049", quote: "大的凤头……都是在作品的前20万字" },
  ),
  readerMemoryWords: writing(
    "readerMemoryWords",
    "words",
    60_000,
    "读者记忆窗口",
    "超过这么多字没出现的角色或没被提起的伏笔，读者多半已经忘了，写前会提醒。",
    { book: QIANHUAN, section: "split_048", quote: "6万字左右，刚好是读者还能记得之前的情节" },
  ),
  foreshadowWatchWords: writing(
    "foreshadowWatchWords",
    "words",
    10_000,
    "伏笔留意线",
    "没有约定回收章的伏笔，悬置这么多字后进入「留意」。约定了回收章的伏笔按自己的窗口判定。",
    { book: QIANHUAN, section: "split_049（一个局）" },
  ),
  foreshadowOverdueWords: writing(
    "foreshadowOverdueWords",
    "words",
    30_000,
    "伏笔逾期线",
    "没有约定回收章的伏笔，悬置这么多字后判「逾期」。",
    { book: QIANHUAN, section: "split_049（中等高潮）" },
  ),
  foreshadowDueWindowWords: writing(
    "foreshadowDueWindowWords",
    "words",
    6_000,
    "伏笔到期提前量",
    "约定回收章前这么多字开始提示「本章应推进」。",
    { book: NOVELFORK, section: "原写前到期窗口 2 章 × 每章 3000 字" },
  ),
  finaleWords: writing(
    "finaleWords",
    "words",
    30_000,
    "终局篇幅",
    "全书最后这么多字进入终局，集中回收伏笔。",
    { book: `${QIANHUAN}；${MCKEE}`, section: "中等高潮篇幅；最后一幕最短" },
  ),
  factStaleWords: writing(
    "factStaleWords",
    "words",
    90_000,
    "动态状态陈旧线",
    "一条动态状态超过这么多字没被任何章后结算刷新，就提示「可能已过时」。只是复查提示，误报比漏报更烦人，所以比伏笔逾期宽松。",
    { book: NOVELFORK, section: "原 30 章 × 每章 3000 字（staleness.ts）" },
  ),
  lowTensionStreakWords: writing(
    "lowTensionStreakWords",
    "words",
    10_000,
    "连续低张力告警",
    "连续这么多字张力都偏低，就提醒安排冲突升级或信息增量。",
    { book: QIANHUAN, section: "split_004", quote: "1万字之内，要让读者看到变化" },
  ),
  arcStallWords: writing(
    "arcStallWords",
    "words",
    15_000,
    "角色弧停滞线",
    "一个角色的弧线超过这么多字没有新节拍，就提醒推进他的变化。",
    { book: NOVELFORK, section: "原角色弧停滞 5 章 × 每章 3000 字" },
  ),
  povAbsenceWords: writing(
    "povAbsenceWords",
    "words",
    30_000,
    "POV 角色缺席线",
    "一个视角角色超过这么多字没出场，就提醒读者可能忘了这条视角线。",
    { book: NOVELFORK, section: "原 POV 缺席 10 章 × 每章 3000 字" },
  ),
  fallbackVolumeWords: writing(
    "fallbackVolumeWords",
    "words",
    150_000,
    "无卷纲时的分卷篇幅",
    "没有卷纲时，按这么多字切一卷来生成卷摘要；有卷纲时以卷纲为准。",
    { book: NOVELFORK, section: "原兜底卷长 50 章 × 每章 3000 字" },
  ),
  convergenceRatio: writing(
    "convergenceRatio",
    "ratio",
    0.75,
    "收敛期起点",
    "进度到这个比例后进入收敛期，新开大坑要谨慎。有卷纲时按当前卷算。",
    { book: `${SNOWFLAKE}；${STORY_ENGINEERING}`, section: "第五章；第 26 节", quote: "在四分之一、中点、四分之三处" },
  ),
  stageCheckpointRatio: writing(
    "stageCheckpointRatio",
    "ratio",
    0.25,
    "阶段摘要切分",
    "每推进这个比例生成一份阶段卷摘要。有卷纲时按当前卷算。",
    { book: STORY_ENGINEERING, section: "第 21 节（四盒各约四分之一）" },
  ),
  remindLimit: engineering("remindLimit", 3, "每次提醒条数", "写前每类提醒最多列几条，避免一次塞太多。", 50),
  dueForeshadowLimit: engineering("dueForeshadowLimit", 6, "到期伏笔条数", "写前「本章到期伏笔」最多列几条；约定回收章已到或将到的伏笔优先。", 50),
  settlementEventsPerChapterMax: engineering(
    "settlementEventsPerChapterMax",
    8,
    "每章结算事件上限",
    "每章最多记入长期记忆的事件数，超出部分按重要程度舍弃。",
    50,
  ),
  outlineBatchMaxChapters: engineering("outlineBatchMaxChapters", 30, "大纲推演单次章数", "一次大纲推演最多覆盖的章数。"),
  treeDisplayMaxChapters: engineering("treeDisplayMaxChapters", 40, "故事树每卷显示章数", "故事树每卷最多显示的章数。"),
  rhythmWeightTension: engineering("rhythmWeightTension", 40, "节奏分析权重：张力", "全书节奏评分里张力的权重（百分比）。", 100),
  rhythmWeightPayoff: engineering("rhythmWeightPayoff", 35, "节奏分析权重：爽点", "全书节奏评分里爽点的权重（百分比）。", 100),
  rhythmWeightHook: engineering("rhythmWeightHook", 25, "节奏分析权重：钩子", "全书节奏评分里钩子的权重（百分比）。", 100),
};

export const PACING_RULE_IDS = Object.keys(PACING_RULES) as PacingRuleId[];

export function isPacingRuleId(value: string): value is PacingRuleId {
  return Object.prototype.hasOwnProperty.call(PACING_RULES, value);
}

export function getPacingRule(id: PacingRuleId): PacingRule {
  return PACING_RULES[id];
}
