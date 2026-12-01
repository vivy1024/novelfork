import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, SNOWFLAKE, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 雪花写作法：从一句话一层层扩成场景清单（第十九章十步）。
 * 三次灾难在四分之一、中点、四分之三处（第五章）；作者自己说这些只是路标。
 */
export const SNOWFLAKE_METHOD: WritingMethod = {
  id: "snowflake",
  name: "雪花写作法",
  summary: "先一句话、再五句话、再一页纲要，像雪花一样一层层展开；适合想先把骨架想清楚的作者。",
  fit: { length: ["long", "medium", "short"] },
  confidence: "local",
  layers: [
    {
      id: "one-sentence",
      title: "一句话",
      questions: ["用一句话（二十来个字）说清这本书，别把结局说出来。"],
      output: { target: "premise" },
      assist: ["variants", "critique"],
      source: src(SNOWFLAKE, "第十九章 第一步"),
    },
    {
      id: "five-sentences",
      title: "五句话",
      questions: [
        "故事从什么背景、什么局面开始？",
        "三次灾难分别是什么？每次怎么把主角逼得更紧？",
        "结局怎么收？",
      ],
      output: { target: "outline" },
      assist: ["variants", "probe", "critique"],
      source: src(SNOWFLAKE, "第十九章 第二步"),
    },
    {
      id: "characters",
      title: "人物概要",
      questions: ["每个主要人物想要什么、目标是什么、和谁冲突、最后明白了什么？"],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(SNOWFLAKE, "第十九章 第三步"),
    },
    {
      id: "one-page",
      title: "一页纲要（按卷）",
      questions: ["把五句话每句扩成一段：两次灾难之间，主角靠什么、为什么继续往前走？"],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      source: src(SNOWFLAKE, "第十九章 第四步"),
    },
    {
      id: "scene-list",
      title: "场景清单",
      questions: [
        "这一章有哪几个场景？每个场景谁的视角、发生了什么？",
        "每个场景是主动场景（目标、冲突、挫折）还是被动场景（反应、两难、决定）？",
      ],
      output: { target: "chapter-outline" },
      assist: ["probe", "critique"],
      source: src(SNOWFLAKE, "第十九章 第八步；场景两类"),
    },
  ],
  pacingAnchors: [
    {
      id: "disaster-1",
      label: "第一次灾难",
      ratio: 0.25,
      scope: "volume",
      expectation: "第一次灾难到来，主角被迫投入，回不去了。",
      source: src(SNOWFLAKE, "第五章", "在四分之一、中点、四分之三处"),
    },
    {
      id: "disaster-2",
      label: "第二次灾难",
      ratio: 0.5,
      scope: "volume",
      expectation: "第二次灾难，局面比开头更糟，主角的做法要变。",
      source: src(SNOWFLAKE, "第五章", "在四分之一、中点、四分之三处"),
    },
    {
      id: "disaster-3",
      label: "第三次灾难",
      ratio: 0.75,
      scope: "volume",
      expectation: "第三次灾难，把主角逼到最后的决战前。",
      source: src(SNOWFLAKE, "第五章", "在四分之一、中点、四分之三处"),
    },
  ],
  // 不覆写节奏规则：三次灾难把一卷切成四段，第一段到 1/4、第四段从 3/4 起，正好等于规则默认的
  // 阶段切分 0.25 与收敛期起点 0.75（rules.ts 的收敛期出处即本书第五章）。
  chapterQuestions: [
    "这一章的场景是主动场景还是被动场景？",
    "主动：主角的目标是什么、遇到什么冲突、以什么挫折收尾？",
    "被动：主角怎么反应、面对什么两难、最后做了什么决定？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "这些层只是路标：写着写着想改，就回头改上一层，不必死守。"],
  sources: [src(SNOWFLAKE, "第五章；第十九章"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
