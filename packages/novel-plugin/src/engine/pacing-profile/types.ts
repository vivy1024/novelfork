/**
 * 节奏档案（Pacing Profile）契约。
 *
 * 所有与「多少章 / 多少字 / 多大比例」相关的节奏判断都从这里取值，不在业务代码里写死数字。
 * 取值优先级（高 → 低）：
 *   1. 作者覆写（book.json `pacingOverrides`，旧版手调数值）
 *   2. 伏笔 / 卷自身数据（伏笔约定回收章、当前卷章号区间）——由调用方在具体判定时使用
 *   3. 本书节奏档位（book.json `pacingPreset`，presets.ts 的命名档位）
 *   4. 所选写作法的节奏锚点（engine/writing-methods）
 *   5. 规则默认值（rules.ts，每条带出处）
 *
 * 字数为第一性：写作规律按「字数」存，章数 = ceil(字数 / chapterWordCount) 在运行时换算。
 */

import type { PacingPresetId, PacingPresetSelection } from "./presets.js";

/** writing：有写作出处的规律；engineering：工程参数（提醒条数、展示截断等），同样可覆写。 */
export type PacingRuleGroup = "writing" | "engineering";

/** words：字数；ratio：0–1 比例；count：纯计数（条数、章数上限等，不随每章字数换算）。 */
export type PacingRuleUnit = "words" | "ratio" | "count";

export interface PacingRuleSource {
  /** 书名或资料名，例如「别说你懂写网文（千幻冰云）」「雪花写作法」「文以载道」。 */
  readonly book: string;
  /** 节名 / 文件名 / split 编号。 */
  readonly section?: string;
  /** 原文短句（可选，便于设置页展示「为什么是这个数」）。 */
  readonly quote?: string;
}

export interface PacingRule {
  readonly id: PacingRuleId;
  readonly group: PacingRuleGroup;
  readonly unit: PacingRuleUnit;
  readonly defaultValue: number;
  /** 允许作者覆写的范围（含端点）。 */
  readonly min: number;
  readonly max: number;
  /** 给作者看的一句话说明。 */
  readonly label: string;
  readonly description: string;
  /** 工程参数可以没有出处；写作规律必须有。 */
  readonly source?: PacingRuleSource;
}

/** 规则 id 一览；新增规则时在此登记，rules.ts 必须给出同名定义。 */
export type PacingRuleId =
  // —— 写作规律（字数口径） ——
  | "localStallWords" // 剧情线 / 主线断档多少字算停滞
  | "oppressionMaxWords" // 压抑、憋屈最多持续多少字
  | "arcLengthWords" // 一个「局」（开局-布局-解局）的篇幅
  | "climaxSmallWords" // 小情节 / 小高潮间隔
  | "climaxMidWords" // 中等高潮间隔
  | "climaxMidLargeWords" // 中大高潮间隔
  | "climaxLargeWords" // 大高潮间隔
  | "readerMemoryWords" // 读者还记得前情的窗口（角色冷场、伏笔休眠）
  | "foreshadowWatchWords" // 无回收窗口的伏笔：悬置多少字进入「留意」
  | "foreshadowOverdueWords" // 无回收窗口的伏笔：悬置多少字判「逾期」
  | "foreshadowDueWindowWords" // 伏笔约定回收章前多少字开始提示「本章应推进」
  | "finaleWords" // 全书剩余多少字进入终局集中回收
  | "factStaleWords" // 动态状态多久没被结算刷新算「可能过时」
  | "lowTensionStreakWords" // 连续低张力多少字告警
  | "arcStallWords" // 角色弧线多久没有新节拍算停滞
  | "povAbsenceWords" // POV 角色多久没出场告警
  | "fallbackVolumeWords" // 没有卷纲时按多少字切一卷（卷摘要分段）
  // —— 写作规律（比例口径） ——
  | "convergenceRatio" // 进入收敛期（不宜再开大坑）的进度比例
  | "stageCheckpointRatio" // 阶段卷摘要的切分比例（每多少比例生成一次）
  // —— 工程参数 ——
  | "remindLimit" // 每次写前提醒的伏笔 / 断档条数
  | "dueForeshadowLimit" // 「本章到期伏笔」最多列几条
  | "settlementEventsPerChapterMax" // 每章结算最多入库事件数
  | "outlineBatchMaxChapters" // 大纲推演单次最多章数
  | "treeDisplayMaxChapters" // 故事树单卷最多展示章数
  | "rhythmWeightTension" // 节奏分析权重：张力
  | "rhythmWeightPayoff" // 节奏分析权重：爽点
  | "rhythmWeightHook"; // 节奏分析权重：钩子

/** 每个解析值的来源层级：作者手调 / 本书节奏档位 / 写作法 / 默认。 */
export type PacingValueOrigin = "author" | "preset" | "method" | "default";

export interface PacingResolvedValue {
  readonly id: PacingRuleId;
  readonly value: number;
  readonly origin: PacingValueOrigin;
  readonly rule: PacingRule;
  /** origin=method 时给出写作法 id 与锚点出处。 */
  readonly methodId?: string;
  readonly methodSource?: PacingRuleSource;
  /** origin=preset 时给出档位 id。 */
  readonly presetId?: PacingPresetId;
}

/** 卷章号区间（闭区间）；来自 outline-volume 的当前卷。 */
export interface PacingVolumeRange {
  readonly from: number;
  readonly to: number;
}

export interface PacingProfile {
  readonly bookId: string;
  /** 每章字数（book.json chapterWordCount，非法时回落 3000）。 */
  readonly chapterWordCount: number;
  /** 全书目标章数（book.json targetChapters）。 */
  readonly targetChapters: number;
  /** 当前所选写作法 id（book.json writingMethodId，缺省为起点默认方法）。 */
  readonly writingMethodId: string;
  /** 本书节奏档位；手调数值（pacingOverrides / 旧伏笔阈值）生效时为 custom。 */
  readonly pacingPreset: PacingPresetSelection;
  /** 切换命名档位时停用的旧自定义是否可恢复。 */
  readonly hasInactiveCustomPacing: boolean;
  /** 当前章所在卷的章号区间；没有卷纲时为 undefined。 */
  readonly currentVolume?: PacingVolumeRange;
  readonly values: Readonly<Record<PacingRuleId, PacingResolvedValue>>;
}

/** 写作法提供给节奏档案的锚点覆写（由 engine/writing-methods 解析后传入）。 */
export interface PacingMethodOverride {
  readonly methodId: string;
  readonly values: Partial<Readonly<Record<PacingRuleId, { readonly value: number; readonly source: PacingRuleSource }>>>;
}

export interface ResolvePacingProfileInput {
  readonly bookId: string;
  /** book.json 原始对象（缺省视为空对象）。 */
  readonly bookConfig?: Record<string, unknown> | null;
  /** 当前章所在卷的章号区间。 */
  readonly currentVolume?: PacingVolumeRange;
  /** 所选写作法的锚点覆写；缺省时只用作者覆写 + 默认值。 */
  readonly method?: PacingMethodOverride;
}
