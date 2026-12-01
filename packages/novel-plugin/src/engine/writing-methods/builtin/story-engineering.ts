import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, STORY_ENGINEERING, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 故事工程（四盒）：第一情节点 20–25%、第一关键点 3/8、中点 50%、第二关键点 5/8、第二情节点 75%；
 * 四盒各约四分之一，职责：布局 / 置于危险被动摸索 / 新背景升级对抗 / 回报前三盒（第 21、26 节）。
 */
export const STORY_ENGINEERING_METHOD: WritingMethod = {
  id: "story-engineering",
  name: "故事工程（四盒）",
  summary: "把一卷切成四盒：布局、被动摸索、主动反击、收束回报，每个节点有明确位置。适合想要稳定结构的作者。",
  fit: { length: ["long", "medium"] },
  confidence: "local",
  layers: [
    {
      id: "concept",
      title: "概念与前提",
      questions: ["这本书的「如果……会怎样」是什么？"],
      output: { target: "premise" },
      assist: ["variants", "critique"],
      source: src(STORY_ENGINEERING, "六大核心要素：概念"),
    },
    {
      id: "hero",
      title: "主角",
      questions: ["主角心里要克服的东西是什么？它在第一盒里怎么让读者看见？"],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(STORY_ENGINEERING, "六大核心要素：人物"),
    },
    {
      id: "four-boxes",
      title: "四盒（按卷）",
      questions: [
        "第一盒（布局）读者要认识什么、在乎什么？",
        "第二盒主角怎么被推到危险里被动摸索？第三盒在新局面下怎么转主动、对抗怎么升级？",
        "第四盒怎么回报前三盒埋下的东西？",
      ],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      source: src(STORY_ENGINEERING, "第 21 节；第 26 节"),
    },
    {
      id: "scene-mission",
      title: "场景任务",
      questions: ["这一章的每个场景只有一个任务，分别是什么？"],
      output: { target: "chapter-outline" },
      assist: ["probe", "critique"],
      source: src(STORY_ENGINEERING, "场景执行"),
    },
  ],
  pacingAnchors: [
    {
      id: "plot-point-1",
      label: "第一情节点",
      ratio: 0.25,
      scope: "volume",
      expectation: "第一情节点（20%–25% 之间）：主角的处境被彻底改变，第一盒结束。",
      source: src(STORY_ENGINEERING, "第 26 节", "第一情节点 20%–25%"),
    },
    {
      id: "pinch-1",
      label: "第一关键点",
      ratio: 0.375,
      scope: "volume",
      expectation: "让读者直接看到对手的力量，提醒危险还在。",
      source: src(STORY_ENGINEERING, "第 26 节", "3/8 处"),
    },
    {
      id: "midpoint",
      label: "中点",
      ratio: 0.5,
      scope: "volume",
      expectation: "新信息改变主角和读者的理解，主角由被动转向主动。",
      source: src(STORY_ENGINEERING, "第 26 节"),
    },
    {
      id: "pinch-2",
      label: "第二关键点",
      ratio: 0.625,
      scope: "volume",
      expectation: "对手的力量再次正面压上来，比第一次更强。",
      source: src(STORY_ENGINEERING, "第 26 节", "5/8 处"),
    },
    {
      id: "plot-point-2",
      label: "第二情节点",
      ratio: 0.75,
      scope: "volume",
      expectation: "最后一块信息到位，主角拿到收束所需的一切；此后不再引入新的说明性信息（新人物、新规则、新底牌），结局只用前文已经摆出来的东西。",
      // 本地摘录没有这句；按布鲁克斯本人对第二情节点的定义（多处转引一致）写，原书核对前保留英文原话备查。
      source: src(
        STORY_ENGINEERING,
        "第 26 节；作者对第二情节点的定义",
        "the final injection of new information into the story, after which no new expository information may enter the story",
      ),
    },
  ],
  // 不覆写节奏规则：四盒各约四分之一、第二情节点在 75%，规则默认的阶段切分 0.25 与收敛期起点 0.75
  // 就出自本书第 21、26 节。两个关键点（3/8、5/8）是盒内的提醒节点，由上面的锚点承担，不改阶段切分。
  chapterQuestions: [
    "这一章落在哪一盒？它在完成这一盒的什么职责？",
    "这一章每个场景的唯一任务是什么？",
    "离下一个节点还有几章，这一章为它铺了什么？",
  ],
  selfChecks: [
    ...COMMON_SECTION_SELF_CHECKS,
    "第二情节点之后还在引入新的关键人物或设定吗？",
  ],
  sources: [src(STORY_ENGINEERING, "第 21 节；第 26 节"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
