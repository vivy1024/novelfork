import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import { classifyPressureResource } from "../agents/pressure-ledger-kinds.js";
import { parseChineseNumber } from "./story-time.js";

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

/**
 * 从状态值字符串中提取带符号的数值（兼容阿拉伯数字、负号与简单中文数字，如 "-50灵石" / "三百两" / "12000元"）。
 * 无法确定性提取时返回 undefined（绝不瞎猜）。
 */
export function parseSignedLedgerNumber(raw: string | null | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const negative = /^[-−负欠]/u.test(text);
  const stripped = text.replace(/^[-+−正负欠]\s*/u, "");

  const arabicMatch = stripped.match(/^(\d+(?:\.\d+)?)(?:\s*(万|千|百))?/u);
  if (arabicMatch) {
    let value = Number(arabicMatch[1]);
    if (!Number.isFinite(value)) return undefined;
    if (arabicMatch[2] === "万") value *= 10_000;
    else if (arabicMatch[2] === "千") value *= 1_000;
    else if (arabicMatch[2] === "百") value *= 100;
    return negative ? -value : value;
  }

  const cnMatch = stripped.match(/^([零〇一二三四五六七八九十百千]+|两(?=[十百千]|$)[零〇一二三四五六七八九十百千]*)/u);
  if (cnMatch) {
    const parsed = parseChineseNumber(cnMatch[1]!);
    if (parsed !== undefined) return negative ? -parsed : parsed;
  }
  return undefined;
}

/**
 * 确定性数值流水软检查（Slice 1B-2）：
 * - numeric-negative：资源类（money / debt 等）状态值出现负数，报 warning；
 * - numeric-jump：同一（实体, fluent）相邻两章数值暴涨 ≥10 倍且绝对增量 ≥100，报 info；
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
    for (const row of list) {
      const chapter = row.chapter_number!;
      const value = parseSignedLedgerNumber(row.new_value);
      if (value === undefined) continue;

      const inTargetChapters = !chapterSet || chapterSet.has(chapter);
      const resourceKind = classifyPressureResource(row.fluent, `${row.fluent} ${row.new_value ?? ""}`);

      if (inTargetChapters && value < 0 && (resourceKind === "money" || resourceKind === "debt")) {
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
            suggestedAction: "核对第 " + chapter + " 章原文收支：若是算术错误请修正正文或记忆；若是有意欠债，建议在叙事体检里点「忽略此条」并改用债务描述。",
          },
        });
      }

      if (
        inTargetChapters
        && prevValue !== undefined
        && prevChapter !== undefined
        && chapter > prevChapter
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
    }
  }

  return findings;
}
