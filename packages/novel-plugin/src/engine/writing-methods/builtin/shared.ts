/**
 * 内置写作法共用的出处名与通用自查。
 * 书名与 pacing-profile/rules.ts 保持同一写法，设置页按书名归并出处。
 */
import type { PacingRuleSource } from "../../pacing-profile/types.js";

export const QIANHUAN = "别说你懂写网文（千幻冰云）";
export const SNOWFLAKE = "雪花写作法：10步写出一篇好小说";
export const MCKEE = "罗伯特·麦基《故事》";
export const STORY_ENGINEERING = "故事工程";
export const TRUBY = "故事写作大师班（约翰·特鲁比）";
export const HEROS_JOURNEY_WEB = "英雄之旅（网上通行口径，源自沃格勒《作家之旅》）";
export const WENYIZAIDAO = "文以载道";

export function src(book: string, section?: string, quote?: string): PacingRuleSource {
  return { book, ...(section ? { section } : {}), ...(quote ? { quote } : {}) };
}

/** 文以载道段落层五条启发的出处（意思转述，不照抄原文）。 */
export const WENYIZAIDAO_SECTION_SOURCE = src(WENYIZAIDAO, "大纲思考·段落层启发（交付、先立后破、递进、情绪落地、结尾悬念）");

/**
 * 段落通用自查：任何写作法都适用，写完一段 / 一章对照。
 * 意思取自文以载道段落层启发，用我们自己的话写。
 */
export const COMMON_SECTION_SELF_CHECKS: readonly string[] = [
  "这一段给后面留下了什么？删掉它，后文还成立吗？",
  "要打破的东西（规矩、地位、关系），前面有没有先让读者看到它立着？",
  "强度是一步步往上走，还是一上来就顶满了？",
  "情绪是靠具体发生的事带出来的，而不是旁白直接告诉读者？",
  "结尾有没有留一个读者想知道答案的东西？",
];
