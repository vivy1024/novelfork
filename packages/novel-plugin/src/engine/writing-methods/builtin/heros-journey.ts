import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, HEROS_JOURNEY_WEB, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 英雄之旅 12 阶段。本地没有原书，只有网上通行口径（confidence: "web"）：
 * 第一幕 0–25%（平凡世界 → 跨越第一道门槛），第二幕 25–75%（考验 → 磨难 → 奖赏），第三幕 75–100%（归途 → 复活 → 携宝归来）。
 */
const WEB_SECTION = "十二阶段与三幕划分（网上口径，未核对原书）";

export const HEROS_JOURNEY_METHOD: WritingMethod = {
  id: "heros-journey",
  name: "英雄之旅（网上口径）",
  summary: "主角离开平凡世界、经历考验与磨难、带着收获归来。适合冒险、成长类故事。比例来自网上通行说法。",
  fit: { length: ["long", "medium", "short"], genres: ["玄幻", "仙侠", "奇幻", "冒险"] },
  confidence: "web",
  layers: [
    {
      id: "ordinary-world",
      title: "平凡世界与召唤",
      questions: [
        "主角原来的日子是什么样？他缺什么？",
        "什么召唤打破了它？他一开始为什么不想去？",
      ],
      output: { target: "premise" },
      assist: ["variants", "probe", "critique"],
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
    {
      id: "mentor-allies",
      title: "导师、盟友与敌人",
      questions: ["谁是导师，给了他什么？路上谁帮他、谁挡他？"],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
    {
      id: "journey-arc",
      title: "旅程主线",
      questions: [
        "跨过哪道门槛之后，他再也回不去了？",
        "最大的磨难是什么？他拿到了什么奖赏？",
        "他带着什么回来，世界因此有什么不同？",
      ],
      output: { target: "outline" },
      assist: ["variants", "probe", "critique"],
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
    {
      id: "volume-trials",
      title: "这一卷的考验",
      questions: ["这一卷对应旅程的哪几个阶段？主角要过哪几道考验？"],
      output: { target: "volume" },
      assist: ["variants", "probe"],
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
  ],
  pacingAnchors: [
    {
      id: "first-threshold",
      label: "跨越第一道门槛",
      ratio: 0.25,
      scope: "volume",
      expectation: "主角离开熟悉的世界，第一幕结束。",
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
    {
      id: "ordeal",
      label: "磨难",
      ratio: 0.5,
      scope: "volume",
      expectation: "主角面对最大的考验，像是要死过一次。",
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
    {
      id: "road-back",
      label: "归途",
      ratio: 0.75,
      scope: "volume",
      expectation: "拿到奖赏后踏上归途，追兵或代价随之而来，第二幕结束。",
      source: src(HEROS_JOURNEY_WEB, WEB_SECTION),
    },
  ],
  // 不覆写节奏规则：网上口径的三幕是 25% / 50% / 25%，与规则默认的阶段切分 0.25、收敛期起点 0.75 相同。
  chapterQuestions: [
    "这一章在旅程的哪个阶段？",
    "主角在这一章面对什么考验，谁帮了他、谁挡了他？",
    "他离「带着收获回来」近了一步还是远了一步？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "这些比例是网上的通行说法，不合适就按你的书改。"],
  sources: [src(HEROS_JOURNEY_WEB, WEB_SECTION), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
