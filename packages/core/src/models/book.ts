import { z } from "zod";

export const PlatformSchema = z.enum(["tomato", "feilu", "qidian", "other"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const GenreSchema = z.string().min(1);
export type Genre = z.infer<typeof GenreSchema>;

export const BookStatusSchema = z.enum([
  "incubating",
  "outlining",
  "active",
  "paused",
  "completed",
  "dropped",
]);
export type BookStatus = z.infer<typeof BookStatusSchema>;

export const FanficModeSchema = z.enum(["canon", "au", "ooc", "cp"]);
export type FanficMode = z.infer<typeof FanficModeSchema>;

export const NarrativeContractSchema = z.object({
  /** 书名/简介对读者作出的核心承诺。 */
  titlePromise: z.string().optional(),
  /** 驱动主线的核心问题。 */
  coreQuestion: z.string().optional(),
  /** 贯穿全书的主题锚点。 */
  themeAnchors: z.array(z.string()).optional(),
  /** 章内允许揭示的底牌层级。 */
  revealBudget: z.object({
    level: z.number().int().min(0),
    description: z.string().optional(),
  }).optional(),
});
export type NarrativeContract = z.infer<typeof NarrativeContractSchema>;

export const BookConfigSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  platform: PlatformSchema,
  genre: GenreSchema,
  status: BookStatusSchema,
  /** 全书目标章数；默认 200（千幻冰云《别说你懂写网文》split_048「至少都是五六十万字打底」÷ 每章 3000 字）。 */
  targetChapters: z.number().int().min(1).default(200),
  /** 每章字数；默认 3000（千幻冰云《别说你懂写网文》split_049「一章3000字（2500—3500字）」）。节奏档案按它把字数规律换算成章数。 */
  chapterWordCount: z.number().int().min(1000).default(3000),
  language: z.enum(["zh", "en"]).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  parentBookId: z.string().optional(),
  fanficMode: FanficModeSchema.optional(),
  /** 已停用：前后端均无入口与读取，仅保留以兼容旧 book.json。 */
  arcTrackingMode: z.enum(["off", "rule", "llm"]).optional(),
  customSensitiveWords: z.string().optional(),
  /** 题材复杂度（决定经纬初始展开规模） */
  complexity: z.enum(["light", "medium", "heavy"]).optional(),
  /** 作者手动覆盖的可见经纬分类（覆盖模板默认） */
  visibleCategories: z.array(z.string()).optional(),
  /** 叙事契约：全书承诺、核心问题、主题锚点与揭示预算。 */
  narrativeContract: NarrativeContractSchema.optional(),
  /** 本书默认工作流方案 id（写作台启动时默认选它）；读写见 novel-plugin 的 book-default-workflow。 */
  defaultWorkflowRecipeId: z.string().optional(),
  /**
   * 旧版伏笔债务阈值（章），已停止写入。产品启动时折进 pacingOverrides 并删除；
   * 这里保留只为 parse 后写回 book.json 时不丢掉尚未迁移的旧值（novel-plugin pacing-profile/legacy-foreshadow-migration）。
   */
  foreshadowDebtThresholds: z.object({
    watchChapters: z.number().int().min(1),
    overdueChapters: z.number().int().min(1),
  }).optional(),
  /** 本书所选写作法 id（novel-plugin engine/writing-methods）；缺省为起点默认方法。 */
  writingMethodId: z.string().optional(),
  /**
   * 作者对节奏档案的覆写：规则 id → 数值（字数 / 比例 / 计数，见 novel-plugin engine/pacing-profile/rules.ts）。
   * 未登记 id 或越界值在解析时忽略。优先级：作者覆写 > 伏笔/卷自身数据 > 写作法锚点 > 规则默认。
   */
  pacingOverrides: z.record(z.string(), z.number()).optional(),
  /**
   * 本书节奏档位（novel-plugin engine/pacing-profile/presets.ts）：快节奏爽文 / 标准 / 慢热长线。
   * 作者在「本书设置 › 本书节奏」选，叙述者经 writing.method pace 选；缺省为标准。pacingOverrides 仍优先。
   */
  pacingPreset: z.enum(["brisk", "standard", "slow-burn"]).optional(),
  /**
   * 严格验收（默认关）：新章入库时正文触犯蓝图禁区拒绝保存，其余严重审计问题也拒存（等价于 requireFactCheckPass）；
   * 蓝图里的 microBeats / infoPayloads / valueTurn 变为必填。作者在「本书设置 › 写作参数」开关。
   * 这是本书默认值：进行中的工作流里，工序上的同名开关可覆盖它（novel-plugin engine/workflows/writing-gates.ts）。
   */
  strictAcceptance: z.boolean().optional(),
  /** 没写到也拦（默认关）：蓝图要求的内容没写到也拒绝入库。本书默认值，工作流工序可覆盖。 */
  blockUnfulfilledBlueprint: z.boolean().optional(),
  /** 写前提示本卷目标（默认关）：写前预检把当前卷目标与本章位置放进召回包最前面。本书默认值，工作流工序可覆盖。 */
  volumeGoalReminder: z.boolean().optional(),
});

export type BookConfig = z.infer<typeof BookConfigSchema>;
