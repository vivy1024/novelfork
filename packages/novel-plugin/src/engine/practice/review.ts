/**
 * 双视角看稿协议与结构校验（纯函数，无 IO）。
 *
 * 协议设计吸收文以载道练习场的两条铁律：
 * - 编辑（这里叫「网文责编」）只回答「读者会不会读下去」，作者视角只回答「人物与细节立不立得住」；
 * - 两个视角最后收敛成「下一稿只改这一件事」——一次列十个问题等于没说。
 *
 * NO_GHOSTWRITING 硬边界：看稿只看、只问、只挑一件事；严禁替作者改写、续写或输出示范正文。
 * 宿主做结构校验，不合格按 problems 原样打回，模型照着改完重交。
 */

import { ACADEMIC_JARGON_BLACKLIST } from "../dissect-reading/methodCard.js";

export interface DualReviewSection {
  /** 本视角的总体判断（一句话开头，随后展开）。 */
  readonly verdict: string;
  /** 具体观察点（落到稿子具体位置，不做空泛点评）。 */
  readonly points: readonly string[];
  /** 这个视角追问作者的一个问题（作者想清楚，稿才会变）。 */
  readonly followUp: string;
}

export interface DualReviewResult {
  readonly editorView: DualReviewSection;
  readonly authorView: DualReviewSection;
  /** 下一稿只改这一件事（强制单条）。 */
  readonly oneThingToChange: string;
}

export interface DualReviewValidation {
  readonly ok: boolean;
  /** 结构化打回原因：每条都是可以直接照着改的修正指令。 */
  readonly problems: readonly string[];
  /** 命中的学院派黑话（只提示不打回：换成具体的话再说一遍）。 */
  readonly jargonHits: readonly string[];
  /** 通过校验的规范化结果。 */
  readonly result?: DualReviewResult;
}

const VERDICT_CHAR_LIMIT = 1000;
const POINT_CHAR_LIMIT = 300;
const POINT_COUNT_LIMIT = 12;
const FOLLOW_UP_CHAR_LIMIT = 500;
const ONE_THING_CHAR_LIMIT = 240;

function charCount(text: string): number {
  return Array.from(text).length;
}

/** 枚举/列表标记（单行判定用，非全局无状态）：数字序号、「第一/第二」、（一）（1）、破折号/圆点列表符。 */
const ENUMERATION_LINE_RE = /^(?:\d{1,2}\s*[.、]|第[一二三四五六七八九十]\b|[（(][一二三四五六七八九十\d]{1,2}[)）]|[-*•]\s)/u;
/** 行内枚举分隔：「；」或「。」后跟序号/序数词（如「第一……；第二……」）。 */
const ENUMERATION_INLINE_RE = /[；;。]\s*(?:\d{1,2}\s*[.、]|第[一二三四五六七八九十]\b|[（(][一二三四五六七八九十\d]{1,2}[)）])/gu;

/**
 * 判断一段文字是不是「塞了多件事」：
 * 换行拆出的多条并列条目、或行内出现两处以上枚举分隔，都视为多件。
 */
export function looksLikeMultipleItems(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lines = trimmed.split(/\n+/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1) {
    const itemish = lines.filter((line) => ENUMERATION_LINE_RE.test(line) || charCount(line) >= 8);
    if (itemish.length > 1) return true;
  }
  const inline = trimmed.match(ENUMERATION_INLINE_RE);
  if ((inline?.length ?? 0) >= 2) return true;
  // 「先做 A；再做 B」式两件并列：分号两侧都是成句子的动作，按多件处理。
  const semicolonParts = trimmed.split(/[；;]/u).map((part) => part.trim()).filter(Boolean);
  if (semicolonParts.length >= 2 && semicolonParts.filter((part) => charCount(part) >= 6).length >= 2) return true;
  return false;
}

function normalizeSection(raw: unknown, label: string, problems: string[]): DualReviewSection | null {
  if (typeof raw === "string") {
    problems.push(`「${label}」只给了一段文字：需要对象 { verdict, points, followUp }——verdict 总体判断、points 具体观察（落到稿子具体位置）、followUp 一个追问，三样齐了这个视角才算看完整。`);
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`「${label}」缺失：看稿必须分两个视角提交，缺一个视角等于只看了一半。`);
    return null;
  }
  const row = raw as Record<string, unknown>;
  const verdict = typeof row.verdict === "string" ? row.verdict.trim() : "";
  const points = Array.isArray(row.points)
    ? row.points.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const followUp = typeof row.followUp === "string" ? row.followUp.trim() : "";
  if (!verdict) {
    problems.push(`「${label}」缺少总体判断 verdict：一句话先回答这个视角的核心问题（读者会不会划走 / 人物立不立得住）。`);
    return null;
  }
  return finalizeSection({ verdict, points, followUp }, label, problems);
}

function finalizeSection(section: DualReviewSection, label: string, problems: string[]): DualReviewSection | null {
  if (charCount(section.verdict) > VERDICT_CHAR_LIMIT) {
    problems.push(`「${label}」总体判断 ${charCount(section.verdict)} 字，超过 ${VERDICT_CHAR_LIMIT} 字：看稿不是写论文，挑最要紧的说。`);
  }
  if (section.points.length > POINT_COUNT_LIMIT) {
    problems.push(`「${label}」观察点 ${section.points.length} 条，超过 ${POINT_COUNT_LIMIT} 条：删掉不影响作者决策的，留最重的。`);
  }
  const longPoint = section.points.find((point) => charCount(point) > POINT_CHAR_LIMIT);
  if (longPoint) {
    problems.push(`「${label}」有观察点 ${charCount(longPoint)} 字，超过 ${POINT_CHAR_LIMIT} 字：每条只讲一个观察，落到稿子具体位置。`);
  }
  if (!section.followUp.trim()) {
    problems.push(`「${label}」缺少追问 followUp：这个视角最想问作者的一个问题——作者想清楚，稿才会变。只提问，不替他答。`);
  }
  if (charCount(section.followUp) > FOLLOW_UP_CHAR_LIMIT) {
    problems.push(`「${label}」追问 ${charCount(section.followUp)} 字，超过 ${FOLLOW_UP_CHAR_LIMIT} 字：一个问题一句话。`);
  }
  return {
    verdict: section.verdict,
    points: section.points,
    followUp: section.followUp.trim(),
  };
}

/** 扫描文本中的学院派黑话（复用精读黑名单），返回命中词。 */
export function detectJargon(text: string): readonly string[] {
  return ACADEMIC_JARGON_BLACKLIST.filter((jargon) => text.includes(jargon));
}

function sectionBlob(section: DualReviewSection | null): string {
  if (!section) return "";
  return [section.verdict, ...section.points, section.followUp].join("\n");
}

/**
 * 双视角看稿结构校验：
 * - 两段齐全且各段非空；
 * - oneThingToChange 必须恰好一件（数组、多行并列、枚举多件一律打回，要求收敛为一条）；
 * - 命中学院派黑话只做提示（jargonHits），不构成打回；
 * - NO_GHOSTWRITING：检测到「我帮你改写成/示范如下」这类替写腔时打回——看稿只看不写。
 */
export function validateDualReviewSubmission(raw: unknown): DualReviewValidation {
  const problems: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      problems: ["看稿结果必须是对象：{ editorView, authorView, oneThingToChange }。"],
      jargonHits: [],
    };
  }
  const input = raw as Record<string, unknown>;
  const editorView = normalizeSection(input.editorView, "网文责编视角", problems);
  const authorView = normalizeSection(input.authorView, "原作者视角", problems);

  // ─── oneThingToChange：强制恰好一条 ────────────────────────────────────────
  let oneThing = "";
  const rawOneThing = input.oneThingToChange;
  if (Array.isArray(rawOneThing)) {
    problems.push(`「下一稿只改这一件事」收到了 ${rawOneThing.length} 条：一次改一件，其余删掉，只留下最要紧的那一件。`);
  } else if (typeof rawOneThing === "string") {
    oneThing = rawOneThing.trim();
    if (!oneThing) {
      problems.push("缺少「下一稿只改这一件事」：看稿的落点只有一件事，不许空着。");
    } else if (looksLikeMultipleItems(oneThing)) {
      problems.push("「下一稿只改这一件事」里塞了多件事：只留最要紧的一件，写成一句话；其余的疑问放进追问，不进修改要求。");
    } else if (charCount(oneThing) > ONE_THING_CHAR_LIMIT) {
      problems.push(`「下一稿只改这一件事」${charCount(oneThing)} 字，超过 ${ONE_THING_CHAR_LIMIT} 字：一件事一句话，说清改哪里、往哪个方向改。`);
    }
  } else {
    problems.push("缺少「下一稿只改这一件事」（oneThingToChange）：看稿的落点只有一件事，不许空着。");
  }

  // ─── NO_GHOSTWRITING：看稿不许替写 ─────────────────────────────────────────
  const blob = [sectionBlob(editorView), sectionBlob(authorView), oneThing].join("\n");
  const ghostwritingHit = /(?:帮你|替你|我为你|我帮你)\s*(?:改写|重写|续写|润色)/u.test(blob)
    || /改写(?:后|稿|如下|示范)\s*[:：]/u.test(blob)
    || /示范(?:正文|片段|改写)\s*[:：]/u.test(blob);
  if (ghostwritingHit) {
    problems.push("看稿里出现了替作者改写/示范正文的内容：练笔的字必须作者自己写，看稿只指方向、只追问，删掉所有替写内容后重交。");
  }

  const jargonHits = [...new Set(detectJargon(blob))];
  const complete = Boolean(editorView && authorView && oneThing);
  return {
    ok: problems.length === 0 && complete,
    problems,
    jargonHits,
    ...(complete ? { result: { editorView: editorView!, authorView: authorView!, oneThingToChange: oneThing } } : {}),
  };
}

/** 黑话提示文案：只提示、不打回。 */
export function jargonAdvice(jargonHits: readonly string[]): string | null {
  if (jargonHits.length === 0) return null;
  return `看稿命中学院派黑话：${jargonHits.map((word) => `「${word}」`).join("、")}。术语代替不了观察，建议换成具体的话——直接写发生了什么、哪两处差在哪。`;
}

// ─── 看稿协议提示词 ─────────────────────────────────────────────────────────

export interface DualReviewProtocolInput {
  /** 大白话题目。 */
  readonly promptText: string;
  /** 要练的一个技法。 */
  readonly technique: string;
  /** 练笔约束（字数/视角/场景）。 */
  readonly constraints: string;
  /** 作者稿（第一稿或第二稿原文）。 */
  readonly draftText: string;
  /** 第几稿（1 = 初稿，2 = 改过一轮的第二稿）。 */
  readonly draftRound: number;
  /** 可选：安全素材卡（已脱敏），看稿时只允许引用其结构切口。 */
  readonly referenceCard?: string;
  /** 可选：上一轮的「只改这一件事」，供检查这一稿有没有改好。 */
  readonly previousOneThing?: string;
}

/**
 * 生成双视角看稿协议提示词：发给叙述者，要求分两段看稿 + 各一个追问 + 收敛一件事。
 * 协议本身不含任何替写空间——看稿产出只有结构化 JSON，写正文的权力留在作者手里。
 */
export function buildDualReviewProtocol(input: DualReviewProtocolInput): string {
  const round = input.draftRound >= 2 ? 2 : 1;
  const lines: string[] = [
    "# 练笔看稿协议（双视角）",
    "",
    "你是练笔工坊的看稿人。下面是一道练笔题和作者的稿子。你的任务是看稿、追问、挑一件事，**绝不替作者写**——不改写、不续写、不润色、不出示范正文，一个字的正文都不要替他写。",
    "",
    "## 题目",
    "",
    input.promptText,
    "",
    `- 要练的技法：${input.technique}`,
    `- 约束：${input.constraints}`,
    "",
  ];
  if (input.referenceCard?.trim()) {
    lines.push(
      "## 安全素材卡（只许学结构切口，严禁照抄句子、严禁还原专名）",
      "",
      input.referenceCard.trim(),
      "",
    );
  }
  lines.push(
    `## 作者稿（第 ${round} 稿）`,
    "",
    input.draftText.trim(),
    "",
  );
  if (input.previousOneThing?.trim()) {
    lines.push(
      "## 上一轮「只改这一件事」",
      "",
      input.previousOneThing.trim(),
      "",
      "先在两个视角里检查这一稿有没有把这件事改好，再看新的问题。",
      "",
    );
  }
  lines.push(
    "## 输出协议（严格遵守）",
    "",
    "分两段看稿，每段只回答本视角的问题：",
    "",
    "1. **网文责编视角**：读者会不会划走？开头三行有没有人味和事？钩子与爽点是否到位、节奏密度会不会让人想跳章、手机屏上一屏下来是不是全是墙？只说流失风险，不谈文学性。",
    "2. **原作者视角**：人物动机成不成立？这个细节是不是这个人物独有的（换个人名还成立就说明没写到人）？对话有没有潜文本？情绪最后落在哪里、落没落实？",
    "",
    "两个视角各附**一个追问**：你最想问作者的一个问题。作者想清楚，稿才会变。只提问，不替他答。",
    "",
    "最后把两个视角收敛成**恰好一件**「下一稿只改这一件事」：最要紧的一件，一句话说清改哪里、往哪个方向改。多于一件等于没说，宿主会打回。",
    "",
    "看稿结果只输出下面的 JSON 对象。若通过 book.import 的 practice_review 提交，用 practiceSessionId 指定本次练笔，practiceReview 传入该对象：",
    "",
    "```json",
    "{",
    '  "editorView": { "verdict": "总体判断", "points": ["具体观察，落到稿子具体位置"], "followUp": "一个追问" },',
    '  "authorView": { "verdict": "总体判断", "points": ["具体观察"], "followUp": "一个追问" },',
    '  "oneThingToChange": "下一稿只改这一件事"',
    "}",
    "```",
    "",
    "再给作者看时用人话讲：两个视角各说各的，黑话术语（解构、母题、范式这类）一律换成具体的话——直接写发生了什么、哪两处差在哪。",
  );
  return `${lines.join("\n")}\n`;
}
