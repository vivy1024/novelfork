/**
 * 写作法（Writing Method）契约。
 *
 * 写作法是数据，不是代码分支：前端引导、叙述者工具（writing.method）、工作流步骤提示词、
 * 节奏档案（pacing-profile）都只读这份数据。内置方法放 builtin/，作者可在书目录
 * story/writing-methods/*.json 复制内置方法后自定义。
 *
 * 作者主导原则（借鉴文以载道）：
 * - AI 只提问、给方向和变体，不代写；只有作者确认过的内容才写进大纲 / 经纬。
 * - 每层只问少量对应问题，避免「全塞进来等于没有重点」。
 * - 每条节奏锚点必须带出处。
 */
import type { PacingRuleId, PacingRuleSource } from "../pacing-profile/types.js";

export type WritingMethodLayerTarget =
  | "premise" // 经纬 premise / 一句话核心
  | "outline" // 总纲
  | "volume" // 卷纲（outline.volume）
  | "chapter-outline" // 章纲 / 章节蓝图
  | "foreshadow" // 伏笔台账（只登记作者确认过的伏笔）
  | "character"; // 人物条目

/** AI 在这一层可以做的事：给 3 个变体 / 追问补全 / 对作者写的内容提意见。都不直接写入。 */
export type WritingMethodAssist = "variants" | "probe" | "critique";

export interface WritingMethodLayer {
  readonly id: string;
  readonly title: string;
  /** 这一层作者要回答的 1–3 个问题。 */
  readonly questions: readonly string[];
  /** 产出写到哪里。 */
  readonly output: { readonly target: WritingMethodLayerTarget; readonly field?: string };
  readonly assist: readonly WritingMethodAssist[];
  /** 可选：本层的自查清单（无 AI 也能对照）。 */
  readonly selfChecks?: readonly string[];
  readonly source?: PacingRuleSource;
}

/** 节奏锚点：在全书或当前卷的某个比例 / 字数处应发生的事。 */
export interface WritingMethodPacingAnchor {
  readonly id: string;
  readonly label: string;
  /** 二选一：比例（0–1）或字数。 */
  readonly ratio?: number;
  readonly words?: number;
  /** book：按全书目标章数换算；volume：按当前卷章号区间换算。 */
  readonly scope: "book" | "volume";
  /** 这一处作者 / 叙述者该检查什么。 */
  readonly expectation: string;
  readonly source: PacingRuleSource;
}

export interface WritingMethod {
  readonly id: string;
  readonly name: string;
  /** 一句话说明它适合什么书。 */
  readonly summary: string;
  readonly fit: { readonly length: readonly ("long" | "medium" | "short")[]; readonly genres?: readonly string[] };
  /** 来源可信度：local=本地拆书 / 原书核对过；web=只有网上口径。 */
  readonly confidence: "local" | "web";
  readonly layers: readonly WritingMethodLayer[];
  readonly pacingAnchors: readonly WritingMethodPacingAnchor[];
  /** 覆写节奏档案的规则值（例如起承转合局把 arcLengthWords 设为 1 万字）。 */
  readonly pacingOverrides?: Partial<Readonly<Record<PacingRuleId, { readonly value: number; readonly source: PacingRuleSource }>>>;
  /** 写章前的「本章三问」（该方法下的版本）。 */
  readonly chapterQuestions: readonly string[];
  /** 通用自查（每章 / 每段可对照）。 */
  readonly selfChecks?: readonly string[];
  readonly sources: readonly PacingRuleSource[];
  /** 内置 or 作者自定义。 */
  readonly origin?: "builtin" | "author";
}

/** 起点基准：没选写作法时用它。 */
export const DEFAULT_WRITING_METHOD_ID = "webnovel-qidian";

export interface WritingMethodStageInfo {
  readonly methodId: string;
  /** 当前应推进的层（按已有产出判定）；全部完成时为 undefined。 */
  readonly currentLayerId?: string;
  readonly completedLayerIds: readonly string[];
  /** 锚点换算成章号后的结果（按当前卷或全书）。 */
  readonly anchors: readonly { readonly anchorId: string; readonly label: string; readonly chapter: number; readonly expectation: string; readonly scope: "book" | "volume" }[];
  readonly chapterQuestions: readonly string[];
}
