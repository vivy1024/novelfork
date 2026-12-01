import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, MCKEE, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 麦基三幕：激励事件在前四分之一（第八章），第一幕约占 25%（第九章）；
 * 最后一幕最短：第九章一百二十分钟的示例里，第一幕高潮在 30 分钟、第二幕长 70 分钟、第三幕 18 分钟加 2 分钟结局，
 * 即最后一幕从约 100/120 ≈ 83% 处开始，比四段式的 75% 晚，因此覆写收敛期起点。
 * 场景看价值正负转变，以及期望与结果之间的鸿沟。
 */
const MCKEE_ACT_TIMING_QUOTE = "第一幕高潮在三十分钟处，第三幕为十八分钟，再有两分钟的结局直到淡出。这一节奏创造了一个长达七十分钟的第二幕";
/** 最后一幕起点：(30 + 70) / 120 分钟，取两位小数。 */
const MCKEE_LAST_ACT_RATIO = 0.83;

export const MCKEE_THREE_ACT_METHOD: WritingMethod = {
  id: "mckee-three-act",
  name: "麦基三幕",
  summary: "围绕一个价值的正负变化来组织：激励事件打破平衡，每场戏都要让价值翻转。适合重人物与主题的书。",
  fit: { length: ["long", "medium", "short"] },
  confidence: "local",
  layers: [
    {
      id: "controlling-idea",
      title: "主控思想",
      questions: ["这本书最后讲的是哪一个价值（比如生与死、忠与叛），它为什么会走向正面或负面？"],
      output: { target: "premise" },
      assist: ["variants", "probe", "critique"],
      source: src(MCKEE, "主控思想"),
    },
    {
      id: "inciting-incident",
      title: "激励事件",
      questions: [
        "什么事打破了主角生活的平衡？",
        "它让主角想要什么？他必须去追，为什么不能不管？",
      ],
      output: { target: "outline" },
      assist: ["variants", "probe", "critique"],
      source: src(MCKEE, "第八章"),
    },
    {
      id: "sequences",
      title: "序列（按卷）",
      questions: ["这一卷分几个序列？每个序列结束时，价值发生了什么比场景更大的转变？"],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      selfChecks: ["一个序列大约两到五个场景？", "全书大致四十到六十个场景、十二到十八个序列（长篇按卷参照比例）？"],
      source: src(MCKEE, "场景、序列与幕"),
    },
    {
      id: "scene-turn",
      title: "场景转折",
      questions: [
        "这场戏开始和结束时，价值的正负有没有翻转？",
        "主角期望发生什么，实际发生了什么？两者差在哪？",
      ],
      output: { target: "chapter-outline" },
      assist: ["probe", "critique"],
      source: src(MCKEE, "场景分析"),
    },
  ],
  pacingAnchors: [
    {
      id: "act-one-end",
      label: "第一幕结束",
      ratio: 0.25,
      scope: "volume",
      expectation: "激励事件最迟在这里之前发生，主角已经开始追他想要的东西。",
      source: src(MCKEE, "第八章；第九章", "激励事件在前四分之一"),
    },
    {
      id: "book-act-one-end",
      label: "全书第一幕结束",
      ratio: 0.25,
      scope: "book",
      expectation: "全书的核心欲望已经确立，读者知道这本书在追什么。",
      source: src(MCKEE, "第九章"),
    },
    {
      id: "last-act",
      label: "最后一幕开始",
      ratio: MCKEE_LAST_ACT_RATIO,
      scope: "volume",
      expectation: "第二幕高潮已经落下，进入最短的最后一幕：不再开大坑，把已有的线压向本卷最后的高潮。",
      source: src(MCKEE, "第九章 幕设计", MCKEE_ACT_TIMING_QUOTE),
    },
  ],
  pacingOverrides: {
    convergenceRatio: {
      value: MCKEE_LAST_ACT_RATIO,
      source: src(MCKEE, "第九章 幕设计（最后一幕必须是最短的一幕）", MCKEE_ACT_TIMING_QUOTE),
    },
  },
  chapterQuestions: [
    "这一章哪场戏让价值从正变负或从负变正？",
    "主角期望的和实际得到的差在哪？",
    "这次落差逼他下一步做什么？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "有没有价值不变的场景？没有转折的戏可以删或并。"],
  sources: [src(MCKEE, "第八章；第九章；场景分析"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
