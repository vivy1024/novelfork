import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, TRUBY, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 特鲁比七大步骤（第 3 章）+ 二十二步（8.4 节）。
 * 原书不给比例（明确反对把三幕式从外部硬套到故事上），因此这里不设节奏锚点、也不覆写节奏规则，节奏按本书节奏档案的默认值走；
 * 二十二步里的关键节点（第 9/15/17 步揭露、第 11 步对手主要反击、第 14 步看似落败、第 18 步闸门）写进层问题。
 */
export const TRUBY_22_METHOD: WritingMethod = {
  id: "truby-22",
  name: "特鲁比 22 步",
  summary: "从主角的弱点和需求长出整个故事：欲望、对手、计划、对决、自我揭露、新平衡。适合人物驱动、反转多的书。",
  fit: { length: ["long", "medium", "short"] },
  confidence: "local",
  layers: [
    {
      id: "premise",
      title: "前提",
      questions: ["一句话说出故事前提。它能长出什么样的冲突？"],
      output: { target: "premise" },
      assist: ["variants", "critique"],
      source: src(TRUBY, "第 2 章 前提"),
    },
    {
      id: "weakness-desire",
      title: "弱点、需求与欲望",
      questions: [
        "主角的弱点是什么？他真正需要的是什么？",
        "他嘴上想要什么？这跟他真正需要的有什么不同？",
      ],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(TRUBY, "第 3 章 七大步骤：弱点与需求、欲望"),
    },
    {
      id: "opponent",
      title: "对手",
      questions: ["对手想要的东西和主角是同一样吗？他为什么非跟主角争不可？"],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(TRUBY, "第 3 章 七大步骤：对手"),
    },
    {
      id: "seven-steps",
      title: "计划、对决与新平衡",
      questions: [
        "主角打算怎么拿到他想要的？",
        "最后的对决在哪、怎么打？",
        "他最后认清了自己什么，回到了怎样的新平衡？",
      ],
      output: { target: "outline" },
      assist: ["variants", "probe", "critique"],
      source: src(TRUBY, "第 3 章 七大步骤：计划、对决、自我揭露、新平衡"),
    },
    {
      id: "reveals",
      title: "揭露与反击（按卷）",
      questions: [
        "这一卷安排了几次揭露？每次让主角或读者改变了什么判断？",
        "对手的主要反击在哪？主角在哪里看起来彻底输了？",
      ],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      source: src(TRUBY, "8.4 节 二十二步：第 9/15/17 步揭露、第 11 步对手主要反击、第 14 步看似落败、第 18 步闸门"),
    },
  ],
  pacingAnchors: [],
  chapterQuestions: [
    "这一章主角的欲望往前推了，还是被挡回来了？",
    "对手在这一章做了什么，让主角不得不调整计划？",
    "这一章有没有一条新揭露，改变了谁的判断？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "主角的弱点在这一段有没有让他付出代价？"],
  sources: [src(TRUBY, "第 3 章；8.4 节"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
