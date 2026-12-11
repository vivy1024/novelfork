/**
 * 练笔出题的脱敏素材卡构建（复用 dissect-reading 的防洗稿素材卡管线）。
 *
 * 数据流：拆书库精读产物 → 承重段原文 + 章级节拍 → sanitizeMaterialText 剥离原书专名 →
 * buildSafeMaterialCard 组装「技法切口 + 节奏节拍 + 脱敏示范 + 防照抄护栏」。
 * 产物里只有结构、节奏与槽位词，AI 出题/看稿时学的是手法，原书的字一个也漏不出去。
 */

import { readFile } from "node:fs/promises";

import {
  annotationFilePath,
  buildSafeMaterialCard,
  extractBracketedEntities,
  extractParagraphs,
  listReadingRecordOrdinals,
  loadChapterParagraphs,
  loadDissectChapters,
  loadReadingRecord,
  recordFilePath,
  resolveDissectBook,
  scanBookEntities,
  type DissectBookLocation,
  type SafeReferenceEntity,
} from "../dissect-reading/index.js";

export interface PracticeReferenceCard {
  readonly bookTitle: string;
  readonly markdown: string;
  readonly replacementCount: number;
  /** 取材的章序。 */
  readonly ordinal: number;
}

export type PracticeReferenceCardResult =
  | { readonly ok: true; readonly card: PracticeReferenceCard }
  | { readonly ok: false; readonly error: string; readonly summary: string };

const KEY_SENTENCE_RE = /> \*\*关键句\*\*：(.+)$/gmu;
const MATERIAL_CHAR_LIMIT = 1800;

const SCAN_STOP_WORDS = new Set([
  "心中", "于是", "继续", "轻轻", "缓缓", "默默", "静静", "冷冷", "淡淡", "暗暗", "微微", "哈哈", "呵呵",
  "忽然", "突然", "顿时", "立刻", "连忙", "片刻", "半晌", "良久", "两人", "三人", "众人", "弟子", "长老",
  "掌门", "少年", "少女", "青年", "女子", "男子", "前辈", "师兄", "师姐", "师父", "大人", "点头", "摇头",
]);

/**
 * 无阈值人名候选扫描：与 dissect-reading 同一套说话语境正则，但不要求跨章出现。
 * 只供练笔素材卡脱敏用——替换范围仅限卡内文本，误伤的代价是把卡内某个普通词槽位化，
 * 远比漏掉专名便宜。
 */
function scanSpeechNamesWithoutThreshold(chapters: readonly { text: string }[]): string[] {
  const found = new Set<string>();
  for (const chapter of chapters) {
    for (const match of chapter.text.matchAll(/(?:^|[，。！？；：\s“”‘’（）])([\p{Script=Han}]{2,3})(?=[^”」』\n]{0,12}(?:说道|问道|喝道|笑道|冷笑|叹道|沉声道|低声道|喃喃道|拱手|转身|点了点头|摇了摇头|开口))/gmu)) {
      const name = match[1];
      if (!name || SCAN_STOP_WORDS.has(name) || /^([\p{Script=Han}])\1/u.test(name)) continue;
      found.add(name);
    }
  }
  return [...found];
}

/** 从精读批注 Markdown 抽取关键句（宿主拼装时逐字摘自原文）。 */
function extractKeySentences(markdown: string, limit = 4): string[] {
  const out: string[] = [];
  for (const match of markdown.matchAll(KEY_SENTENCE_RE)) {
    const sentence = (match[1] ?? "").trim();
    if (sentence && !out.includes(sentence)) out.push(sentence);
    if (out.length >= limit) break;
  }
  return out;
}

interface ReviewRecordShape {
  readonly review?: {
    readonly mainline?: string;
    readonly turningPoint?: string;
    readonly hook?: string;
    readonly valueShift?: string;
    readonly conclusion?: string;
  } | null;
  readonly loadBearingParagraphs?: readonly number[];
}

async function loadFullReadingRecord(bookDir: string, ordinal: number): Promise<ReviewRecordShape | null> {
  try {
    return JSON.parse(await readFile(recordFilePath(bookDir, ordinal), "utf8")) as ReviewRecordShape;
  } catch {
    return null;
  }
}

async function pickAnnotatedOrdinal(location: DissectBookLocation): Promise<number | null> {
  const ordinals = await listReadingRecordOrdinals(location.bookDir);
  if (ordinals.length === 0) return null;
  // 优先取有承重段的记录；都没有就退第一章精读记录。
  for (const ordinal of ordinals.slice(0, 12)) {
    const stats = await loadReadingRecord(location.bookDir, ordinal);
    if (stats && stats.loadBearing > 0 && stats.keySentences > 0) return ordinal;
  }
  return ordinals[0]!;
}

/**
 * 从拆书库精读产物构建练笔素材卡。
 * 没有精读产物时明确失败（不用原文硬凑），调用方可以选择不带素材卡出题。
 */
export async function buildPracticeReferenceCard(
  bookRoot: string,
  referenceBookTitle: string,
  options?: { technique?: string },
): Promise<PracticeReferenceCardResult> {
  const title = referenceBookTitle.trim();
  if (!title) return { ok: false, error: "missing-book-title", summary: "缺少参照书名。" };
  const location = await resolveDissectBook(bookRoot, title);
  if (!location) {
    return { ok: false, error: "dissect-book-not-found", summary: `拆书库里没有《${title}》，先在拆书功能里建库。` };
  }

  const ordinal = await pickAnnotatedOrdinal(location);
  if (!ordinal) {
    return {
      ok: false,
      error: "no-reading-yet",
      summary: `《${title}》还没有精读产物：先让叙述者精读至少一章（book.import action=reading_begin），素材卡只从精读里取承重段与节拍，不用原文硬凑。`,
    };
  }

  const chapter = await loadChapterParagraphs(location, ordinal);
  if (!chapter) {
    return { ok: false, error: "chapter-missing", summary: `《${title}》第 ${ordinal} 章不在拆书库里。` };
  }
  const fullRecord = await loadFullReadingRecord(location.bookDir, ordinal);

  // 示范素材：承重段原文（取前 3 段承重段，拼接到长度上限）。
  const loadBearing = (fullRecord?.loadBearingParagraphs ?? []).slice(0, 3);
  const paragraphs = chapter.paragraphs.filter((paragraph) => loadBearing.includes(paragraph.number));
  const materialSource = paragraphs.length > 0
    ? paragraphs.map((paragraph) => paragraph.text)
    : extractKeySentences(await readAnnotationSafely(location.bookDir, ordinal)).map((sentence) => `……${sentence}……`);
  let material = materialSource.join("\n");
  if (Array.from(material).length > MATERIAL_CHAR_LIMIT) {
    material = Array.from(material).slice(0, MATERIAL_CHAR_LIMIT).join("");
  }
  if (!material.trim()) {
    return {
      ok: false,
      error: "empty-material",
      summary: `《${title}》第 ${ordinal} 章精读产物里没有承重段或关键句，换一章精读后重试。`,
    };
  }

  // 节拍：章级总评的主线/转折/价值翻转/钩子天然是节奏切口，逐条脱敏后使用。
  const review = fullRecord?.review ?? null;
  const beats: string[] = [];
  if (review?.mainline) beats.push(`主线：${review.mainline}`);
  if (review?.turningPoint) beats.push(`转折：${review.turningPoint}`);
  if (review?.valueShift) beats.push(`价值翻转：${review.valueShift}`);
  if (review?.hook) beats.push(`章末钩子：${review.hook}`);
  if (beats.length === 0) beats.push("起：人物带着目标进场", "承：目标遇阻，代价抬升", "转：局面翻转", "合：落在新问题上收尾");

  const techniqueCut = options?.technique?.trim()
    ? `练笔技法切口：${options.technique.trim()}（示范来自精读承重段，看结构与节奏，不看字句）`
    : (review?.conclusion?.trim() || "学这段素材的结构切口与节奏推进，不抄字句。");

  // 专名清单：全书扫描 + 素材内括号名物，脱敏宁多勿漏。
  // 注意：scanBookEntities 要求人名跨 2 章出现才收——练笔卡常取短书/单章精读产物，
  // 这里另做一遍「无阈值」说话语境人名扫描（误伤普通词可接受，漏专名不可接受），
  // 再并上跨章扫描与括号名物，取并集。
  const chapters = await loadDissectChapters(location);
  const scanned = scanBookEntities(chapters);
  const speechCandidates = scanSpeechNamesWithoutThreshold(chapters);
  const bracketed = extractBracketedEntities(`${material}\n${beats.join("\n")}`).map((name): SafeReferenceEntity => ({ name, kind: "other" }));
  const merged = new Map<string, SafeReferenceEntity>();
  for (const entity of [...bracketed, ...scanned]) {
    if (!merged.has(entity.name)) merged.set(entity.name, entity);
  }
  for (const name of speechCandidates) {
    if (!merged.has(name)) merged.set(name, { name, kind: "person" });
  }

  const card = buildSafeMaterialCard({
    bookTitle: location.bookTitle,
    techniqueCut,
    beats,
    material,
    entities: [...merged.values()].slice(0, 160),
  });

  return {
    ok: true,
    card: {
      bookTitle: location.bookTitle,
      markdown: card.markdown,
      replacementCount: card.replacements.length,
      ordinal,
    },
  };
}

async function readAnnotationSafely(bookDir: string, ordinal: number): Promise<string> {
  try {
    return await readFile(annotationFilePath(bookDir, ordinal), "utf8");
  } catch {
    return "";
  }
}

/** 段落切分直通（供出题方自行取材时复用同一套分段口径）。 */
export { extractParagraphs };
