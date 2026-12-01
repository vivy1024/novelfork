/**
 * 节奏档案公共入口：所有「多少章 / 多少字 / 多大比例」的节奏判断都从这里取值。
 * - rules.ts：规则注册表（每条写作规律带出处）
 * - profile.ts：纯函数解析（作者覆写 > 写作法锚点 > 默认），无 Node 依赖，前端可用
 * - resolve.ts：服务端加载（读 book.json、卷纲、写作法）
 * - convert.ts：字数 / 比例 → 章号
 */
export type * from "./types.js";
export { PACING_RULES, PACING_RULE_IDS, getPacingRule, isPacingRuleId } from "./rules.js";
export {
  DEFAULT_PACING_PROFILE,
  DEFAULT_TARGET_CHAPTERS,
  pacingChapters,
  pacingRatioChapter,
  pacingValue,
  resolvePacingProfile,
} from "./profile.js";
export { loadPacingProfile, type LoadPacingProfileInput } from "./resolve.js";
export { DEFAULT_CHAPTER_WORD_COUNT, ratioToChapter, wordsToChapters, type RatioRange } from "./convert.js";
