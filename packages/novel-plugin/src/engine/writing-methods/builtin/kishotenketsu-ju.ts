import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, QIANHUAN, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 起承转合 / 局：可叠加在其他写作法上的微结构（一个局约一万字，三四章）。
 * 出处：千幻冰云 split_022 / split_032 / split_049，惨爽节制见 split_004。
 */
export const KISHOTENKETSU_JU_METHOD: WritingMethod = {
  id: "kishotenketsu-ju",
  name: "起承转合（局）",
  summary: "把剧情切成三四章一个的局：开局、布局、解局，最后一章结尾放高潮。可以叠在任何写作法上用。",
  fit: { length: ["long", "medium"] },
  confidence: "local",
  layers: [
    {
      id: "ju-plan",
      title: "设计一个局",
      questions: [
        "这个局因为什么开始，谁先动手？",
        "布局阶段主角要做哪些准备？读者能看到哪些伏笔？",
        "解局的高潮放在哪一章结尾？",
      ],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      selfChecks: ["这个局大约三四章、一万字上下？", "高潮只放在局的最后一章结尾，没有每章都掐高潮？"],
      source: src(QIANHUAN, "split_032", "每1万字左右……开局、布局、解局……大概三四章一个局"),
    },
    {
      id: "ju-chapter",
      title: "本章在局里的位置",
      questions: ["这一章是起、承、转、合里的哪一步？它把局往前推了什么？"],
      output: { target: "chapter-outline" },
      assist: ["probe", "critique"],
      source: src(QIANHUAN, "split_022 / split_049"),
    },
    {
      id: "ju-hooks",
      title: "局内伏笔",
      questions: ["布局时埋的东西，解局时要兑现哪几样？"],
      output: { target: "foreshadow" },
      assist: ["probe", "critique"],
      source: src(QIANHUAN, "split_032"),
    },
  ],
  pacingAnchors: [
    {
      id: "first-ju-climax",
      label: "第一个局收束",
      words: 10_000,
      scope: "volume",
      expectation: "卷首第一个局在约一万字处解局，局的最后一章结尾布置高潮。",
      source: src(QIANHUAN, "split_032"),
    },
  ],
  // 不覆写节奏规则：一个局约一万字、惨爽不过三章与规则默认（同出千幻冰云 split_032 / split_004）相同。
  chapterQuestions: [
    "这一章是局里的起、承、转还是合？",
    "它让局里的哪股力量变了？",
    "如果是局的最后一章，结尾的高潮是什么；不是的话，留什么悬念？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "惨或爽有没有连续超过三章？"],
  sources: [src(QIANHUAN, "split_004 / split_022 / split_032 / split_049"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
