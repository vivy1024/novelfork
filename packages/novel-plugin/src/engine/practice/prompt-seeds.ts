/**
 * 刻意练笔工坊 · 手写种子题库（纯数据，无 IO）。
 *
 * 设计原则：
 * - 每道题只练「一个技法」，题目本身用大白话说人话，不堆术语；
 * - constraints 明确字数 / 视角 / 场景限制，练的是可控的小切口，不是写一章正文；
 * - NO_GHOSTWRITING：种子题只出题，不含任何示范正文；AI 出题时只能在这些种子的结构上改写。
 */

export interface PracticeSeedPrompt {
  readonly id: string;
  /** 大白话题目：一句话说清要写什么。 */
  readonly prompt: string;
  /** 这道题要练的一个技法。 */
  readonly technique: string;
  /** 练笔约束（字数 / 视角 / 场景）。 */
  readonly constraints: string;
}

export const SEED_PRACTICE_PROMPTS: readonly PracticeSeedPrompt[] = [
  {
    id: "seed-opening-hook",
    prompt: "写一个开篇：主角正在做一件很平常的事，但三百字内必须出现一个让读者想问「怎么回事」的细节。",
    technique: "开篇钩子",
    constraints: "300–600 字；第三人称；只写一个场景；不许用「然而」「就在这时」开头。",
  },
  {
    id: "seed-scene-aftermath",
    prompt: "写一场激烈冲突结束后的安静场景：没有人再提刚才的事，但读者要能感到刚才那件事还在每个人心里压着。",
    technique: "场景与后续的呼吸",
    constraints: "400–800 字；不许直接复述冲突过程；至少两处环境细节替人物「说话」。",
  },
  {
    id: "seed-subtext-dialogue",
    prompt: "写一段两个人在饭桌上/赶路时的闲聊，表面上聊的是闲事，实际上其中一人在试探另一人。写完后读者能说出谁不想让对方知道什么。",
    technique: "潜文本对话",
    constraints: "300–700 字；对话为主；不许有一句台词直接说出真正想问的事。",
  },
  {
    id: "seed-specific-detail",
    prompt: "写一个只有「这个人」才会做的动作或习惯，让读者不看名字也知道是谁。先写他独处时的样子，再写他在人前收敛住这个样子的瞬间。",
    technique: "特异性细节",
    constraints: "300–600 字；不许写外貌穿着；同一个细节出现两次，两次意味不同。",
  },
  {
    id: "seed-value-shift",
    prompt: "写一个小场景：主角进场时以为自己是来占便宜的，出场时发现自己亏了（或反过来）。让转折发生在一件具体的小事上，而不是一段说教。",
    technique: "价值翻转",
    constraints: "400–800 字；场景结束时情绪方向必须与开场相反；转折靠事件不靠旁白点破。",
  },
  {
    id: "seed-quiet-tension",
    prompt: "写一章舒缓日常：做饭、缝补、赶集、喂马都行，没有任何打斗和争吵，但读完读者仍然想翻下一页。找出你埋进去的那根「细线」。",
    technique: "舒缓日常章的张力",
    constraints: "500–900 字；不许出现冲突爆发；至少一处「读者知道但人物不知道」或「人物在意但没说」的信息差。",
  },
  {
    id: "seed-first-impression",
    prompt: "写一个新人物第一次出场：不许介绍他是谁、什么来历，只写他做的三件事，让读者自己拼出这是个什么人。",
    technique: "行动立人",
    constraints: "300–700 字；三件事先小后大；不许出现「他是一个……的人」这类总结句。",
  },
  {
    id: "seed-chapter-end-hook",
    prompt: "写一个章末收尾：这一章的事情已经办完，但最后一百字要让读者停在这里睡不着。不许用问句，不许用省略号硬吊。",
    technique: "章末钩子",
    constraints: "200–500 字；前面铺垫要回收一半、留一半；最后一行必须是一个具体的画面或动作。",
  },
  {
    id: "seed-emotion-landing",
    prompt: "写主角收到一个坏消息后的半刻钟：不许写他哭、喊、砸东西，写他把情绪咽下去的过程，让读者自己替他难受。",
    technique: "情绪落点",
    constraints: "300–700 字；情绪只靠动作、物件和对白的错位传达；结尾落在一个静物上。",
  },
  {
    id: "seed-info-drop",
    prompt: "写一段必须交代重要设定/前史的场景：让读者在不知情的情况下把信息吃进去——信息藏在一件正在发生的事里，而不是讲述里。",
    technique: "信息投放",
    constraints: "400–800 字；设定信息至少三条；每条都依附在一个动作或冲突上；不许有整段纯说明。",
  },
  {
    id: "seed-cost-of-choice",
    prompt: "写主角做一个小决定（借不借钱、说不说实话、帮不帮这个人），写出他做决定时眼前闪过的代价，以及决定之后立刻失去的东西。",
    technique: "选择与代价",
    constraints: "300–700 字；代价必须当场可见，不许留到「以后再说」；不许有人物站出来评价对错。",
  },
  {
    id: "seed-group-pressure",
    prompt: "写主角在一群人中间说错了一句话，写接下来十秒内在场每个人的反应各不相同，主角怎么把场面圆回来（或圆不回来）。",
    technique: "群像压力场",
    constraints: "300–700 字；至少写出三个人的不同反应；靠动作和接话节奏区分人，不靠名字报幕。",
  },
] as const;

/** 种子题完整性自检（测试与宿主共用）：id 唯一、字段非空、题面与技法不重复。 */
export function validateSeedPromptLibrary(seeds: readonly PracticeSeedPrompt[] = SEED_PRACTICE_PROMPTS): readonly string[] {
  const problems: string[] = [];
  if (seeds.length < 12) problems.push(`种子题不足 12 道（当前 ${seeds.length} 道）。`);
  const ids = new Set<string>();
  const prompts = new Set<string>();
  for (const seed of seeds) {
    if (!seed.id.trim() || !/^seed-[a-z0-9-]+$/u.test(seed.id)) problems.push(`种子题 id 不合法：${seed.id || "(空)"}`);
    if (ids.has(seed.id)) problems.push(`种子题 id 重复：${seed.id}`);
    ids.add(seed.id);
    if (!seed.prompt.trim()) problems.push(`种子题 ${seed.id} 缺少题面。`);
    if (prompts.has(seed.prompt.trim())) problems.push(`种子题题面重复：${seed.prompt.slice(0, 16)}…`);
    prompts.add(seed.prompt.trim());
    if (!seed.technique.trim()) problems.push(`种子题 ${seed.id} 缺少技法名。`);
    if (!seed.constraints.trim()) problems.push(`种子题 ${seed.id} 缺少约束。`);
    if (!/\d/u.test(seed.constraints)) problems.push(`种子题 ${seed.id} 的约束里没有字数要求。`);
  }
  return problems;
}

/**
 * 确定性抽题：同一本书内按种子轮换（避免连出同一题），可选按技法偏好过滤。
 * offset 一般用「本书已有练笔次数」，纯确定性，作者刷新不会换题耍赖、AI 也无法操纵抽题结果。
 */
export function pickSeedPrompt(options?: {
  readonly techniqueHint?: string;
  readonly offset?: number;
  readonly seeds?: readonly PracticeSeedPrompt[];
}): PracticeSeedPrompt {
  const seeds = options?.seeds ?? SEED_PRACTICE_PROMPTS;
  const hint = options?.techniqueHint?.trim();
  const pool = hint
    ? seeds.filter((seed) => seed.technique.includes(hint) || seed.prompt.includes(hint) || seed.id.includes(hint))
    : seeds;
  const usable = pool.length > 0 ? pool : seeds;
  const offset = Number.isSafeInteger(options?.offset) && (options?.offset ?? 0) >= 0 ? options!.offset! : 0;
  return usable[offset % usable.length]!;
}

/** 按作者自选主题改写题面：只替换题面叙述，技法与约束沿用种子，保证题目仍然可练、可验。 */
export function topicizeSeedPrompt(seed: PracticeSeedPrompt, topic: string): PracticeSeedPrompt {
  const cleaned = topic.trim().replace(/\s+/gu, " ").slice(0, 60);
  if (!cleaned) return seed;
  return {
    id: `${seed.id}-topic`,
    prompt: `${seed.prompt}（本题指定情境：${cleaned}）`,
    technique: seed.technique,
    constraints: seed.constraints,
  };
}
