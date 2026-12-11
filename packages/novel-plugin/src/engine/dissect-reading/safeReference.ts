/**
 * 防洗稿安全素材卡（纯函数）。
 *
 * 从拆书库向当前写作注入对标参考时，输出「技法结构切口 + 节奏节拍 + 脱敏示范」：
 * - 剥离原书专有名词（人名/宗门/招式/地名/功法），换成「主角/对手/门派/绝学」类槽位词；
 * - 附防照抄护栏标记，明确告诉模型：学结构与节奏，不抄句子与专名。
 */

export interface SafeReferenceEntity {
  /** 原书专名（如「唐三」「昊天宗」「玄天功」）。 */
  readonly name: string;
  /** 槽位类型：person 人物 | faction 宗门势力 | technique 功法招式 | place 地名 | item 器物 | other。 */
  readonly kind?: "person" | "faction" | "technique" | "place" | "item" | "other";
}

const SLOT_WORDS: Record<NonNullable<SafeReferenceEntity["kind"]>, string> = {
  person: "主角",
  faction: "门派",
  technique: "功法",
  place: "某地",
  item: "信物",
  other: "专有名词",
};

/** 从文本里机械抽取候选专名：书名号/方括号/直角引号内的名物。 */
export function extractBracketedEntities(text: string): string[] {
  const found = new Set<string>();
  for (const match of String(text ?? "").matchAll(/《([^》\n]{2,16})》|【([^】\n]{2,16})】|『([^』\n]{2,14})』/g)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (raw) found.add(raw);
  }
  return [...found];
}

export interface SanitizedMaterial {
  /** 脱敏后的素材文本。 */
  readonly text: string;
  /** 替换台账：原专名 → 槽位词（按出现顺序，去重）。 */
  readonly replacements: readonly { original: string; slot: string }[];
  /** 未被替换、仍疑似专名的残留（2-4 字连续大写感专名无法机械判定时留空，不硬猜）。 */
  readonly droppedProperNouns: readonly string[];
}

/**
 * 脱敏替换：按长度降序替换（先长后短，避免「唐门」先吃掉「唐门外门」的前缀）。
 * 同专名出现多次全部替换；替换台账保持发现顺序。
 */
export function sanitizeMaterialText(
  text: string,
  entities: readonly SafeReferenceEntity[],
): SanitizedMaterial {
  const replacements: { original: string; slot: string }[] = [];
  const seen = new Set<string>();
  const normalized = entities
    .map((entity) => ({ name: entity.name.trim(), kind: entity.kind ?? "other" }))
    .filter((entity) => entity.name.length >= 2)
    .sort((a, b) => b.name.length - a.name.length);
  let output = String(text ?? "");
  for (const entity of normalized) {
    if (!output.includes(entity.name)) continue;
    const slot = SLOT_WORDS[entity.kind];
    output = output.split(entity.name).join(slot);
    if (!seen.has(entity.name)) {
      seen.add(entity.name);
      replacements.push({ original: entity.name, slot });
    }
  }
  return { text: output, replacements, droppedProperNouns: [] };
}

export interface SafeMaterialCardInput {
  readonly bookTitle: string;
  /** 技法结构切口：这段素材示范了什么手法（一句话）。 */
  readonly techniqueCut: string;
  /** 节奏节拍：按拍子列出这段素材的推进步骤。 */
  readonly beats: readonly string[];
  /** 脱敏前的示范素材（精读批注摘录/技法样本原文摘要）。 */
  readonly material: string;
  /** 该书的专名清单（拆书实体台账/扫描候选）。 */
  readonly entities: readonly SafeReferenceEntity[];
}

export const COPYGUARD_NOTICE = "防照抄护栏：本卡只供学结构、节奏与手法切口；专名已脱敏为槽位词，严禁把槽位词反向还原成原书专名，严禁照抄或近似改写示范文本的句子。写进正文前必须换成你这本书自己的人物、地名与表达。";

/** 生成安全素材卡 Markdown：技法切口 + 节拍 + 脱敏示范 + 防照抄护栏。 */
export function buildSafeMaterialCard(input: SafeMaterialCardInput): {
  readonly markdown: string;
  readonly replacements: readonly { original: string; slot: string }[];
} {
  const sanitized = sanitizeMaterialText(input.material, input.entities);
  const beats = input.beats.map((beat) => sanitizeMaterialText(beat, input.entities).text);
  const lines: string[] = [
    `# 安全素材卡 · 对标《${input.bookTitle}》`,
    "",
    `> ${COPYGUARD_NOTICE}`,
    "",
    "## 技法结构切口",
    "",
    input.techniqueCut.trim() || "（未填写）",
    "",
    "## 节奏节拍",
    "",
    ...beats.map((beat, index) => `${index + 1}. ${beat}`),
    "",
    "## 脱敏示范",
    "",
    sanitized.text.trim() || "（空）",
  ];
  return { markdown: `${lines.join("\n")}\n`, replacements: sanitized.replacements };
}
