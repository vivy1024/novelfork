import type { WritingMethod } from "../types.js";
import { COMMON_SECTION_SELF_CHECKS, QIANHUAN, WENYIZAIDAO_SECTION_SOURCE, src } from "./shared.js";

/**
 * 起点网文（默认）：黄金三章 + 开头三万字 + 起承转合局。
 * 出处：千幻冰云《别说你懂写网文》（原书 epub 各 split 已核对）。
 */
export const WEBNOVEL_QIDIAN_METHOD: WritingMethod = {
  id: "webnovel-qidian",
  name: "起点网文（黄金三章 + 局）",
  summary: "按起点长篇口径：前三章立住主角，三万字内让读者决定追更，之后三四章一个局往前推。",
  fit: { length: ["long"], genres: ["玄幻", "仙侠", "都市", "历史", "科幻", "游戏", "悬疑"] },
  confidence: "local",
  layers: [
    {
      id: "selling-point",
      title: "一句话卖点",
      questions: [
        "主角是谁、想要什么、凭什么跟别人不一样？一句话说完。",
        "读者点开第一章，最想看到的那个爽点是什么？",
      ],
      output: { target: "premise" },
      assist: ["variants", "probe", "critique"],
      source: src(QIANHUAN, "split_017"),
    },
    {
      id: "golden-three",
      title: "黄金三章",
      questions: [
        "主角第一、二章怎么出场？读者靠哪件事记住他？",
        "前三章要衬托、刻画、强化主角的哪一个属性？",
        "一万字内主角的短期目标是什么，埋下哪个重要伏笔？",
      ],
      output: { target: "chapter-outline" },
      assist: ["variants", "probe", "critique"],
      selfChecks: [
        "主角在第一、二章出场了吗？",
        "前一万字出场的人名有没有超过五个？",
        "三章是不是围绕同一个主角属性层层加码（衬托→刻画→强化）？",
      ],
      source: src(QIANHUAN, "split_024 / split_033", "前三章……衬托、刻画、强化"),
    },
    {
      id: "opening-30k",
      title: "开头三万字",
      questions: [
        "前十章读者凭什么决定追下去？",
        "中期目标是什么，什么时候让读者看清？",
        "哪些世界设定留到三万字以后再细讲？",
      ],
      output: { target: "outline" },
      assist: ["variants", "probe", "critique"],
      selfChecks: ["开头三万字的大纲里，主角的篇幅占一半以上吗？"],
      source: src(QIANHUAN, "split_018 / split_031"),
    },
    {
      id: "volume-ju",
      title: "卷与局",
      questions: [
        "这一卷主角要拿到或失去什么？",
        "这一卷分几个局？每个局的高潮放在哪一章结尾？",
      ],
      output: { target: "volume" },
      assist: ["variants", "probe", "critique"],
      selfChecks: ["没有每章都掐高潮，而是在局的最后一章结尾布置高潮？", "单条支线有没有拖过 6.5 万字？"],
      source: src(QIANHUAN, "split_032 / split_048", "大概三四章一个局"),
    },
    {
      id: "cast",
      title: "开场人物",
      questions: ["开头出场的几个人，各自和主角是什么关系、起什么作用？"],
      output: { target: "character" },
      assist: ["probe", "critique"],
      source: src(QIANHUAN, "split_024"),
    },
    {
      id: "opening-hooks",
      title: "开头伏笔",
      questions: ["开头埋的伏笔打算在哪一段兑现？说不出回收窗口的，先别埋。"],
      output: { target: "foreshadow" },
      assist: ["probe", "critique"],
      source: src(QIANHUAN, "split_019 / split_031"),
    },
  ],
  pacingAnchors: [
    {
      id: "protagonist-on-stage",
      label: "主角出场",
      words: 6_000,
      scope: "book",
      expectation: "主角在第一、二章出场，读者已经知道他是谁。",
      source: src(QIANHUAN, "split_024"),
    },
    {
      id: "short-term-goal",
      label: "一万字：短期目标",
      words: 10_000,
      scope: "book",
      expectation: "短期目标已经摆出来，点出一个重要伏笔；出场人名不超过五个。",
      source: src(QIANHUAN, "split_017 / split_024"),
    },
    {
      id: "reader-decides",
      label: "三万字：读者决定追不追",
      words: 30_000,
      scope: "book",
      expectation: "中期目标清楚了；从这里起可以细讲设定背景。",
      source: src(QIANHUAN, "split_018 / split_031"),
    },
    {
      id: "long-term-goal",
      label: "六万字：长期目标",
      words: 60_000,
      scope: "book",
      expectation: "长期目标突出；开头的伏笔兑现，同时埋下这一阶段的新伏笔。",
      source: src(QIANHUAN, "split_019 / split_031"),
    },
    {
      id: "big-opening",
      label: "二十万字：大凤头",
      words: 200_000,
      scope: "book",
      expectation: "一个完整的大高潮收束，通常对齐上架节点。",
      source: src(QIANHUAN, "split_048", "大的凤头……都是在作品的前20万字"),
    },
  ],
  // 不覆写节奏规则：规则默认值（局 / 压抑 / 支线 / 四档高潮）本身就出自千幻冰云原书，再写一遍只是重复。
  chapterQuestions: [
    "这一章主角想要什么，谁在拦他？",
    "这一章在当前局里是开局、布局还是解局？读者能拿到什么爽点或新信息？",
    "章末留什么钩子，让人想点下一章？",
  ],
  selfChecks: [...COMMON_SECTION_SELF_CHECKS, "主角连续受压有没有超过三章？"],
  sources: [src(QIANHUAN, "split_004 / 017 / 018 / 019 / 024 / 031 / 032 / 033 / 048 / 049"), WENYIZAIDAO_SECTION_SOURCE],
  origin: "builtin",
};
