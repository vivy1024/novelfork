import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import { classifyPressureResource } from "../agents/pressure-ledger-kinds.js";

export type NumericLedgerFindingKind = "numeric-negative" | "numeric-jump";

export interface NumericLedgerFinding {
  readonly kind: NumericLedgerFindingKind;
  readonly severity: "warning" | "info";
  readonly title: string;
  readonly detail: string;
  readonly entity: string;
  readonly entityId: string;
  readonly chapterNumber: number;
  readonly memoryPredicate: string;
  readonly memoryValue: string;
  readonly evidenceText?: string;
  readonly explanation: DiagnosticExplanation;
}

interface StateRow {
  readonly entity_id: string;
  readonly canonical_name: string;
  readonly fluent: string;
  readonly new_value: string | null;
  readonly chapter_number: number | null;
  readonly evidence_text: string | null;
}

/** 绝对跳变门槛：防止小数字（如 1→12）触发大量噪声。 */
const JUMP_MIN_DELTA = 100;
const JUMP_RATIO_THRESHOLD = 10;

const CN_DIGIT_VALUES: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const SMALL_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1_000 };
const NUMBER_UNIT_CHARS = "十百千万亿";

/** 表示负数（欠账）的前缀，长词在前。 */
const NEGATIVE_PREFIXES = ["负债", "亏空", "欠款", "欠", "负", "-", "−"] as const;
/** 不改变符号的常见前缀词，长词在前。 */
const NEUTRAL_PREFIXES = [
  "仅剩下", "仅剩", "还剩下", "还剩", "剩下", "剩余", "尚余", "尚有", "还有", "大约", "约莫", "余额", "现有", "持有", "共计", "合计", "总计", "总共",
  "约", "剩", "余", "共", "+",
] as const;
/** 数字后面的量词（单位比较前剥掉，「100块灵石」与「1500灵石」视为同单位）。 */
const MEASURE_WORD_RE = /^[块枚颗个张锭串粒]/u;

export interface LedgerAmount {
  readonly value: number;
  /** 数字后的单位后缀（已剥量词，最长 4 字）；没有时为空串。 */
  readonly unit: string;
}

function stripLedgerPrefixes(text: string): { readonly rest: string; readonly negative: boolean } {
  let rest = text;
  let negative = false;
  for (let guard = 0; guard < 6; guard += 1) {
    rest = rest.replace(/^[\s:：]+/u, "");
    const neg = NEGATIVE_PREFIXES.find((prefix) => rest.startsWith(prefix));
    if (neg) {
      negative = true;
      rest = rest.slice(neg.length);
      continue;
    }
    const neutral = NEUTRAL_PREFIXES.find((prefix) => rest.startsWith(prefix));
    if (neutral) {
      rest = rest.slice(neutral.length);
      continue;
    }
    break;
  }
  return { rest: rest.replace(/^[\s:：]+/u, ""), negative };
}

/**
 * 解析数字主体（阿拉伯数字含千分位、中文数字、两者与 十/百/千/万/亿 的组合，按「万/亿」节权累加）。
 * 返回值与消耗的字符数；不是合法数字时返回 undefined。
 */
function parseNumberBody(text: string): { readonly value: number; readonly consumed: number } | undefined {
  let index = 0;
  let yi = 0;
  let wan = 0;
  let section = 0;
  let number = 0;
  let hasPending = false;
  let pendingIsCn = false;
  let lastUnit = 0;
  let zeroAfterUnit = false;
  let seen = false;
  while (index < text.length) {
    const rest = text.slice(index);
    const arabic = rest.match(/^(?:\d{1,3}(?:[,，]\d{3})+|\d+)(?:\.\d+)?/u);
    if (arabic) {
      if (hasPending) return undefined;
      number = Number(arabic[0].replace(/[,，]/gu, ""));
      if (!Number.isFinite(number)) return undefined;
      hasPending = true;
      pendingIsCn = false;
      seen = true;
      index += arabic[0].length;
      continue;
    }
    const char = rest[0]!;
    if (char in CN_DIGIT_VALUES) {
      if (char === "两") {
        const next = rest[1];
        const isDigit = next !== undefined ? NUMBER_UNIT_CHARS.includes(next) : !seen;
        if (!isDigit) break;
      }
      const digit = CN_DIGIT_VALUES[char]!;
      if (hasPending && number !== 0 && digit !== 0) return undefined;
      number = digit;
      hasPending = digit !== 0;
      pendingIsCn = true;
      if (digit === 0) zeroAfterUnit = true;
      seen = true;
      index += 1;
      continue;
    }
    if (char in SMALL_UNITS) {
      section += (hasPending ? number : 1) * SMALL_UNITS[char]!;
      lastUnit = SMALL_UNITS[char]!;
      zeroAfterUnit = false;
      number = 0;
      hasPending = false;
      seen = true;
      index += 1;
      continue;
    }
    if (char === "万") {
      if (!seen) break;
      const base = section + number;
      wan += (base === 0 ? 1 : base) * 10_000;
      lastUnit = 10_000;
      zeroAfterUnit = false;
      section = 0;
      number = 0;
      hasPending = false;
      index += 1;
      continue;
    }
    if (char === "亿") {
      if (!seen) break;
      const base = yi + wan + section + number;
      yi = (base === 0 ? 1 : base) * 100_000_000;
      lastUnit = 100_000_000;
      zeroAfterUnit = false;
      wan = 0;
      section = 0;
      number = 0;
      hasPending = false;
      index += 1;
      continue;
    }
    break;
  }
  if (!seen || index === 0) return undefined;
  // 口语省略末位单位：「一万五」= 15000、「三百五」= 350、「两千五」= 2500（中间有「零」时不省略，如「一百零八」）。
  if (hasPending && pendingIsCn && !zeroAfterUnit && lastUnit >= 100) number *= lastUnit / 10;
  const value = Math.round((yi + wan + section + number) * 1e6) / 1e6;
  return Number.isFinite(value) ? { value, consumed: index } : undefined;
}

function normalizeLedgerUnit(rest: string): string {
  const trimmed = rest.trim().replace(MEASURE_WORD_RE, "");
  const match = trimmed.match(/^[\p{L}]+/u);
  return match ? match[0].slice(0, 4) : "";
}

/**
 * 从状态值字符串中提取带符号的数值与单位：
 * - 阿拉伯数字（含千分位逗号 / 全角逗号、小数）与 万/亿/千/百 组合（「1.2万」「3亿5千万」「12,000灵石」）；
 * - 中文数字含 万/亿 节权（「三万」「两万」「一亿」「三百二十」）；
 * - 常见前缀词（约 / 剩 / 剩余 / 余 / 共 / 合计 / 仅剩 / 还有 …）不影响数值；
 * - 欠 / 欠款 / 负债 / 亏空 / 负号 视为负数。
 * 无法确定性提取时返回 undefined（绝不瞎猜）。
 */
export function parseLedgerAmount(raw: string | null | undefined): LedgerAmount | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const { rest, negative } = stripLedgerPrefixes(text);
  const body = parseNumberBody(rest);
  if (!body) return undefined;
  const value = negative && body.value !== 0 ? -body.value : body.value;
  return { value, unit: normalizeLedgerUnit(rest.slice(body.consumed)) };
}

/** 只取数值的便捷版本（见 parseLedgerAmount）。 */
export function parseSignedLedgerNumber(raw: string | null | undefined): number | undefined {
  return parseLedgerAmount(raw)?.value;
}

/** 单位一致才比较跳变；任一方没写单位时按同单位处理（单位由 fluent 自身承载）。 */
function ledgerUnitsCompatible(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/**
 * 确定性数值流水软检查（Slice 1B-2）：
 * - numeric-negative：钱类资源（money）状态值出现负数，报 warning；债务类（debt）的数值本身就是欠款额，正负都不报；
 * - numeric-jump：同一（实体, fluent）相邻两章、同一单位下数值暴涨 ≥10 倍且绝对增量 ≥100，报 info（单位不同不比较）；
 * 仅做确定性软告警，不做守恒算术推理；表缺失时安全降级为空。
 */
export function detectNumericLedgerFindings(
  storage: StorageDatabase,
  input: {
    readonly bookId: string;
    readonly asOfChapter?: number;
    readonly chapters?: readonly number[];
  },
): NumericLedgerFinding[] {
  let rows: StateRow[];
  try {
    rows = storage.sqlite.prepare<StateRow>(`
      SELECT sc.entity_id, e.canonical_name, sc.fluent, sc.new_value, sc.chapter_number, sc.evidence_text
      FROM narrative_state_change sc
      JOIN narrative_entity e ON e.id = sc.entity_id AND e.book_id = sc.book_id
      WHERE sc.book_id = ?
      ORDER BY sc.entity_id ASC, sc.fluent ASC, sc.chapter_number ASC, sc.rowid ASC
    `).all(input.bookId);
  } catch {
    return [];
  }

  const chapterSet = input.chapters && input.chapters.length > 0 ? new Set(input.chapters) : null;
  const groups = new Map<string, StateRow[]>();
  for (const row of rows) {
    const chapter = row.chapter_number;
    if (typeof chapter !== "number" || !Number.isInteger(chapter) || chapter < 1) continue;
    if (input.asOfChapter !== undefined && chapter > input.asOfChapter) continue;
    const key = `${row.entity_id}\0${row.fluent}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const findings: NumericLedgerFinding[] = [];
  for (const list of groups.values()) {
    let prevValue: number | undefined;
    let prevChapter: number | undefined;
    let prevUnit = "";
    for (const row of list) {
      const chapter = row.chapter_number!;
      const amount = parseLedgerAmount(row.new_value);
      if (amount === undefined) continue;
      const value = amount.value;

      const inTargetChapters = !chapterSet || chapterSet.has(chapter);
      const resourceKind = classifyPressureResource(row.fluent, `${row.fluent} ${row.new_value ?? ""}`);

      if (inTargetChapters && value < 0 && resourceKind === "money") {
        findings.push({
          kind: "numeric-negative",
          severity: "warning",
          title: `数值资源出现负数：${row.canonical_name} 的「${row.fluent}」`,
          detail: `第 ${chapter} 章记录「${row.canonical_name}」的「${row.fluent}」为「${row.new_value}」（解析值 ${value}）。`,
          entity: row.canonical_name,
          entityId: row.entity_id,
          chapterNumber: chapter,
          memoryPredicate: row.fluent,
          memoryValue: row.new_value ?? String(value),
          ...(row.evidence_text?.trim() ? { evidenceText: row.evidence_text.trim() } : {}),
          explanation: {
            whatHappened: `第 ${chapter} 章状态流水记录「${row.canonical_name}」的「${row.fluent}」降至负数（${row.new_value}）。`,
            whyItMatters: "金钱、灵石或资源余额跌破零往往意味着扣款算错，或是欠债没有改记到独立债务字段里，续写容易串账。",
            suggestedAction: "核对第 " + chapter + " 章原文收支：若是算术错误请修正正文或记忆；若是有意欠债，建议把欠款单独记成债务类状态（如「欠款 3000 灵石」），或在叙事体检里点「忽略此条」。",
          },
        });
      }

      if (
        inTargetChapters
        && prevValue !== undefined
        && prevChapter !== undefined
        && chapter > prevChapter
        && ledgerUnitsCompatible(prevUnit, amount.unit)
        && prevValue > 0
        && value > prevValue
        && value >= prevValue * JUMP_RATIO_THRESHOLD
        && (value - prevValue) >= JUMP_MIN_DELTA
      ) {
        const ratio = Math.round((value / prevValue) * 10) / 10;
        findings.push({
          kind: "numeric-jump",
          severity: "info",
          title: `数值跨章大幅跳变：${row.canonical_name} 的「${row.fluent}」`,
          detail: `从第 ${prevChapter} 章的 ${prevValue} 跳到第 ${chapter} 章的 ${value}（约 ${ratio} 倍）。`,
          entity: row.canonical_name,
          entityId: row.entity_id,
          chapterNumber: chapter,
          memoryPredicate: row.fluent,
          memoryValue: row.new_value ?? String(value),
          ...(row.evidence_text?.trim() ? { evidenceText: row.evidence_text.trim() } : {}),
          explanation: {
            whatHappened: `「${row.canonical_name}」的「${row.fluent}」在第 ${prevChapter} 章为 ${prevValue}，到第 ${chapter} 章变为 ${value}（增幅约 ${ratio} 倍）。`,
            whyItMatters: "相邻章节资源或数值暴增超过 10 倍，常见原因是多写/少写了零或单位（如把百两写成万两）。",
            suggestedAction: "如果正文确实有奇遇暴富或大额进账，可点「忽略此条」；若为单位笔误，请核对原文与记忆数值。",
          },
        });
      }

      prevValue = value;
      prevChapter = chapter;
      prevUnit = amount.unit;
    }
  }

  return findings;
}
