/**
 * 输入法词库导出：把当前书经纬条目（专名 + 别名）导出为输入法自定义词库。
 *
 * 两种格式：
 * - 搜狗 / QQ 拼音纯文本：仓库没有 pinyin 依赖也不新增，退化为「词 + 空拼音」通用 txt，
 *   文件头注释如实说明——词库的骨头是专名本身，拼音输入法自己会补；
 * - Rime *.dict.yaml：columns 只写 text，不编造拼音码表。
 *
 * 纯函数部分（collect/export 两个 export* 函数）零 IO，经纬读取单独走 loadImeTerms。
 */

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";

export interface ImeTerm {
  readonly term: string;
  /** 来源：title = 条目正名，alias = 别名。 */
  readonly source: "title" | "alias";
  readonly category: string;
}

/** 词条清理：输入法词库一行一词，含换行/制表符/首尾空白的一律丢弃。 */
function cleanTerm(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (/[\r\n\t]/u.test(trimmed)) return null;
  if (Array.from(trimmed).length > 16) return null;
  return trimmed;
}

export interface ImeEntryInput {
  readonly title: string;
  readonly category: string;
  readonly aliases?: readonly string[];
  readonly lifecycle?: string;
}

/**
 * 从经纬条目收集词库词条：正名 + 别名去重（别名命中正名时只留正名），
 * 排序按字长降序再按字序，长词在前让输入法优先联想出专名。
 */
export function collectImeTerms(entries: readonly ImeEntryInput[]): {
  readonly terms: readonly ImeTerm[];
  readonly dropped: number;
} {
  const seen = new Map<string, ImeTerm>();
  let dropped = 0;
  const push = (raw: unknown, source: ImeTerm["source"], category: string) => {
    const term = cleanTerm(raw);
    if (!term) {
      if (typeof raw === "string" && raw.trim().length > 0) dropped += 1;
      return;
    }
    const key = term.toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      // 同名碰撞时正名优先于别名（先存的不覆盖：collect 顺序正名先行）。
      return;
    }
    seen.set(key, { term, source, category });
  };
  for (const entry of entries) {
    if (entry.lifecycle && entry.lifecycle !== "active") continue;
    push(entry.title, "title", entry.category);
    for (const alias of entry.aliases ?? []) push(alias, "alias", entry.category);
  }
  const terms = [...seen.values()].sort((a, b) => {
    const byLength = Array.from(b.term).length - Array.from(a.term).length;
    return byLength !== 0 ? byLength : a.term.localeCompare(b.term, "zh-Hans-CN-u-co-pinyin");
  });
  return { terms, dropped };
}

const SOGOU_HEADER_LINES = [
  "# NovelFork 输入法词库导出（搜狗 / QQ 拼音纯文本格式）",
  "# 格式说明：仓库无拼音注音依赖，本词库为「词 + 空拼音」的退化格式——每行只有一个词。",
  "# 搜狗/QQ 拼音导入时会把每行整词作为自定义词条，拼音由输入法自身注音引擎补齐；",
  "# 若导入器不认纯词行，请改用 Rime 格式导出后自行加注拼音，或把本文件交给表格工具补列。",
  "# 导出内容：当前书经纬专名（人物/地点/势力/物品/功法等条目的正名与别名，已去重）。",
];

/** 导出搜狗 / QQ 拼音纯文本词库。 */
export function exportSogouTxt(entries: readonly ImeEntryInput[]): { readonly text: string; readonly termCount: number; readonly dropped: number } {
  const { terms, dropped } = collectImeTerms(entries);
  const lines = [...SOGOU_HEADER_LINES, ...terms.map((item) => item.term)];
  return { text: `${lines.join("\n")}\n`, termCount: terms.length, dropped };
}

/** Rime dict.yaml 名称：只允许小写字母数字下划线。 */
export function rimeDictName(bookSlug?: string): string {
  const cleaned = (bookSlug ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 32);
  return `novelfork_${cleaned || "book"}`;
}

/** YAML 单行安全：词里不允许出现 ASCII 引号/反斜杠，出现即弃词（专名里本不该有）。 */
function yamlSafeTerm(term: string): string | null {
  if (/["'\\#]/u.test(term)) return null;
  return term;
}

/** 导出 Rime *.dict.yaml 词库。 */
export function exportRimeDictYaml(entries: readonly ImeEntryInput[], options?: { bookSlug?: string }): {
  readonly text: string;
  readonly termCount: number;
  readonly dropped: number;
} {
  const { terms, dropped: collectDropped } = collectImeTerms(entries);
  let dropped = collectDropped;
  const safeTerms: string[] = [];
  for (const item of terms) {
    const safe = yamlSafeTerm(item.term);
    if (safe === null) {
      dropped += 1;
    } else {
      safeTerms.push(safe);
    }
  }
  const name = rimeDictName(options?.bookSlug);
  const lines = [
    "---",
    `name: ${name}`,
    `version: "${new Date().toISOString().slice(0, 10)}"`,
    "sort: by_weight",
    "use_preset_vocabulary: false",
    "# NovelFork 输入法词库导出（Rime 格式）",
    "# columns 只含 text：本仓库无拼音依赖，不编造码表；词条由 Rime 按整词上屏。",
    "# 若需要拼音码表，可按 Rime 文档把 rows 扩成「词<TAB>拼音<TAB>权重」三列。",
    "columns:",
    "  - text",
    "...",
    "",
    ...safeTerms,
  ];
  return { text: `${lines.join("\n")}\n`, termCount: safeTerms.length, dropped };
}

/** 从存储层读取当前书经纬条目并收敛为词库输入（已过滤删除/非活跃条目）。 */
export async function loadImeEntryInputs(storage: StorageDatabase, bookId: string): Promise<ImeEntryInput[]> {
  const repo = createStoryJingweiEntryRepository(storage);
  const entries = await repo.listByBook(bookId);
  return entries.map((entry) => ({
    title: entry.title,
    category: entry.category,
    aliases: entry.aliases,
    lifecycle: entry.lifecycle,
  }));
}

export type ImeDictFormat = "sogou" | "rime";

export function normalizeImeFormat(raw: unknown): ImeDictFormat | null {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "sogou" || value === "qq" || value === "txt" || value === "sogou_txt") return "sogou";
  if (value === "rime" || value === "yaml" || value === "dict_yaml") return "rime";
  return null;
}
