/**
 * 全局共享拆书精读中心：book.import 的精读/取证/横评/安全素材卡 action 编排。
 *
 * 数据流纪律：
 * - 模型不复述原文。reading_window / lookup_paragraph 由宿主从拆书库磁盘原样拼出；
 *   reading_save 收到的只是段号+批注，成品 Markdown 由宿主逐段拼装后落盘。
 * - 跨章引用必须先查证：lookup_paragraph / search_evidence 自动记入《证据档案》，
 *   reading_save 对未查证引用一票否决。
 * - 成品受 Markdown+JSON 双重哈希手改保护；作者手改过的产物不静默覆盖，
 *   显式 forceOverwriteUserEdits=true 时自动留存 .bak 副本。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  annotationFilePath,
  appendEvidenceHits,
  appendEvidenceReread,
  assembleReadingMarkdown,
  buildComparisonLedger,
  buildFunnelPlan,
  buildSafeMaterialCard,
  checkReadingArtifactStatus,
  evidencePredicate,
  extractBracketedEntities,
  formatParagraphWindow,
  listSharedDissectBooks,
  loadChapterParagraphs,
  loadDissectChapters,
  loadEvidenceLog,
  loadGlobalMethodCard,
  loadReadingRecord,
  loadReadingSession,
  readingChapterStats,
  resolveDissectBook,
  saveEvidenceLog,
  saveReadingArtifacts,
  saveReadingSession,
  scanBookEntities,
  serializeEvidenceLog,
  sliceParagraphs,
  validateComparisonNumbers,
  validateReadingSubmission,
  type DissectBookLocation,
  type NumberedParagraph,
  type ReadingAnnotationInput,
  type ReadingChapterReview,
  type SafeReferenceEntity,
} from "../engine/dissect-reading/index.js";

export interface ReadingToolDeps {
  /** 当前书（发起调用的书）根目录绝对路径。 */
  readonly bookRoot: string;
}

export interface ReadingToolResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
}

function fail(error: string, summary: string, data?: Record<string, unknown>): ReadingToolResult {
  return { ok: false, error, summary, ...(data ? { data } : {}) };
}

function succeed(summary: string, data?: Record<string, unknown>): ReadingToolResult {
  return { ok: true, summary, ...(data ? { data } : {}) };
}

async function resolveBook(deps: ReadingToolDeps, bookTitle: unknown): Promise<DissectBookLocation | ReadingToolResult> {
  const title = typeof bookTitle === "string" ? bookTitle.trim() : "";
  if (!title) return fail("missing-book-title", "缺少 bookTitle：指定要精读的拆书库书名。");
  const location = await resolveDissectBook(deps.bookRoot, title);
  if (!location) {
    const known = (await listSharedDissectBooks(deps.bookRoot)).map((book) => book.bookTitle);
    return fail(
      "dissect-book-not-found",
      `拆书库里没有《${title}》。${known.length ? `当前可共享的书：${known.join("、")}` : "先用拆书功能把书建进拆书库。"}`,
      { knownBooks: known },
    );
  }
  return location;
}

function isFailure(value: unknown): value is ReadingToolResult {
  return typeof value === "object" && value !== null && (value as ReadingToolResult).ok === false;
}

// ─── reading_list_books ─────────────────────────────────────────────────────

export async function handleReadingListBooks(deps: ReadingToolDeps): Promise<ReadingToolResult> {
  const books = await listSharedDissectBooks(deps.bookRoot);
  return succeed(
    books.length ? `全局拆书库共 ${books.length} 本可共享：${books.map((book) => `《${book.bookTitle}》`).join("、")}` : "拆书库为空，先建库再精读。",
    {
      books: books.map((book) => ({
        bookTitle: book.bookTitle,
        kind: book.kind,
        scope: book.scope,
        totalChapters: book.totalChapters,
        ...(book.category ? { category: book.category } : {}),
      })),
    },
  );
}

// ─── reading_begin ──────────────────────────────────────────────────────────

export async function handleReadingBegin(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const chapters = await loadDissectChapters(location);
  if (chapters.length === 0) return fail("empty-library", `《${location.bookTitle}》拆书库里没有可读正文（缺 _source.txt/_sections.json），先重新建库。`);

  const stopAt = typeof input.stopAt === "number" && input.stopAt > 0 ? Math.min(Math.trunc(input.stopAt), chapters.length) : chapters.length;
  const { session, created } = await loadReadingSession(location.bookDir, chapters.length);
  const resume = input.resume === true;
  const explicitOrdinals = Array.isArray(input.ordinals)
    ? input.ordinals.filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= chapters.length)
    : [];

  // 漏斗：显式章号优先；恢复会话按已完成进度继续；否则按千章漏斗分层抽样。
  let planOrdinals: number[];
  let funnelSummary: string;
  let funnel = false;
  if (explicitOrdinals.length > 0) {
    planOrdinals = [...new Set(explicitOrdinals)].sort((a, b) => a - b);
    funnelSummary = `按你指定的 ${planOrdinals.length} 章精读`;
  } else if (resume && session.completedOrdinals.length > 0) {
    planOrdinals = [];
    funnelSummary = "恢复既有会话进度";
  } else if (input.funnel === false || chapters.length <= 30) {
    planOrdinals = Array.from({ length: Math.min(stopAt, chapters.length) }, (_, index) => index + 1);
    funnelSummary = chapters.length <= 30 ? `全书 ${chapters.length} 章全部精读` : `前 ${stopAt} 章顺序精读`;
  } else {
    // 量化指标索引：建库时落盘的 _chapters.json；缺失时用字数兜底。
    let metrics: { number: number; title?: string; words?: number; tension?: number; hookCount?: number }[] = [];
    try {
      const parsed = JSON.parse(await readFile(join(location.bookDir, "_chapters.json"), "utf8")) as {
        chapters?: { number: number; title?: string; words?: number; tension?: number; hookCount?: number }[];
      };
      metrics = Array.isArray(parsed.chapters) ? parsed.chapters : [];
    } catch {
      metrics = chapters.map((chapter) => ({ number: chapter.ordinal, title: chapter.title, words: chapter.words }));
    }
    if (metrics.length === 0) {
      metrics = chapters.map((chapter) => ({ number: chapter.ordinal, title: chapter.title, words: chapter.words }));
    }
    const plan = buildFunnelPlan(metrics, { budget: 30 });
    planOrdinals = plan.entries.map((entry) => entry.ordinal);
    funnel = true;
    funnelSummary = `千章漏斗四步抽样 ${plan.entries.length}/${plan.totalChapters} 章（黄金三章+卷界 ${plan.stepCounts.step1 + plan.stepCounts.step2}、高潮蓄水 ${plan.stepCounts.step3}、常规抽样 ${plan.stepCounts.step4}，其余 ${plan.omitted} 章需要时按段补读）`;
  }

  // 会话落盘（新建或更新 stopAt）。
  const nextSession = { ...session, stopAt };
  await saveReadingSession(location.bookDir, nextSession);

  const completed = new Set(session.completedOrdinals);
  const pending = planOrdinals.filter((ordinal) => !completed.has(ordinal));
  const nextOrdinal = pending[0] ?? (resume ? Math.min(session.cursor + 1, stopAt) : undefined);

  const methodCard = await loadGlobalMethodCard();

  const lines = [
    `精读会话已开启：《${location.bookTitle}》（${funnelSummary}）。`,
    "",
    "## 操作协议（严格按序执行）",
    "",
    "1. 用 reading_window 调取下一章正文窗口（宿主从磁盘拼原文，你没有原文记忆）；",
    "2. 整章读完后用 reading_save 一次性提交全部段级批注与章级总评；",
    "3. 需要引用本章以外的内容时，先用 lookup_paragraph（知道位置）或 search_evidence（只记得关键词）查证——查证过的位置自动记入《证据档案》；没查证就引用会被一票否决打回；",
    "4. 被打回时按 problems 逐条修正后原章重交，不要换章。",
    "",
    `进度：已完成 ${completed.size} 章${planOrdinals.length ? `，本轮计划 ${planOrdinals.length} 章` : ""}${nextOrdinal ? `，下一章：第 ${nextOrdinal} 章` : ""}。`,
    "",
    "---",
    "",
    methodCard.text,
  ];

  return succeed(`精读会话已开启：《${location.bookTitle}》，${funnelSummary}。下一章：${nextOrdinal ? `第 ${nextOrdinal} 章` : "待定"}。`, {
    bookTitle: location.bookTitle,
    totalChapters: chapters.length,
    stopAt,
    funnel,
    planOrdinals,
    completedOrdinals: [...completed].sort((a, b) => a - b),
    nextOrdinal: nextOrdinal ?? null,
    methodCardSource: methodCard.source,
    sessionCreated: created,
    instructions: lines.join("\n"),
  });
}

// ─── reading_window ─────────────────────────────────────────────────────────

const WINDOW_CHAR_CAP = 40_000;

export async function handleReadingWindow(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const ordinals = Array.isArray(input.ordinals)
    ? input.ordinals.filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
    : [];
  const single = typeof input.ordinal === "number" && Number.isSafeInteger(input.ordinal) ? [Math.trunc(input.ordinal)] : [];
  const wanted = [...new Set([...single, ...ordinals])].sort((a, b) => a - b).slice(0, 8);
  if (wanted.length === 0) return fail("missing-ordinal", "缺少 ordinal 或 ordinals：指定要读取的章号。");

  const windows: string[] = [];
  const loaded: number[] = [];
  const missing: number[] = [];
  let truncated = false;
  for (const ordinal of wanted) {
    const chapter = await loadChapterParagraphs(location, ordinal);
    if (!chapter) {
      missing.push(ordinal);
      continue;
    }
    const text = `# 第 ${ordinal} 章 ${chapter.chapter.title}\n\n${formatParagraphWindow(ordinal, chapter.paragraphs)}`;
    if (windows.join("\n\n").length + text.length > WINDOW_CHAR_CAP) {
      truncated = true;
      break;
    }
    windows.push(text);
    loaded.push(ordinal);
  }
  if (loaded.length === 0) {
    return fail("chapters-missing", `第 ${wanted.join("、")} 章都不在拆书库里（全书 ${(await loadDissectChapters(location)).length} 章）。`);
  }

  const completedNote = `读完逐章用 reading_save 提交：annotations 覆盖窗口内每一个段号，附章级 review。`;
  return succeed(
    `已调取《${location.bookTitle}》第 ${loaded.join("、")} 章正文窗口${missing.length ? `；第 ${missing.join("、")} 章不存在` : ""}${truncated ? "（超长截断，分批调取）" : ""}。`,
    {
      bookTitle: location.bookTitle,
      ordinals: loaded,
      missingOrdinals: missing,
      truncated,
      content: `${windows.join("\n\n")}\n\n---\n${completedNote}`,
    },
  );
}

// ─── lookup_paragraph ───────────────────────────────────────────────────────

export async function handleLookupParagraph(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const ordinal = typeof input.ordinal === "number" && Number.isSafeInteger(input.ordinal) ? Math.trunc(input.ordinal) : 0;
  const from = typeof input.segmentFrom === "number" && Number.isSafeInteger(input.segmentFrom) ? Math.trunc(input.segmentFrom) : 1;
  const to = typeof input.segmentTo === "number" && Number.isSafeInteger(input.segmentTo) ? Math.trunc(input.segmentTo) : from;
  if (ordinal < 1) return fail("missing-ordinal", "缺少 ordinal：指定要查证的章号。");
  if (to - from > 60) return fail("range-too-wide", "一次最多回读 60 段；范围太大就分两次查。");

  const chapter = await loadChapterParagraphs(location, ordinal);
  if (!chapter) return fail("chapter-missing", `第 ${ordinal} 章不在拆书库里。`);
  const slice = sliceParagraphs(chapter.paragraphs, from, Math.min(to, chapter.paragraphs.length));
  if (slice.length === 0) return fail("range-empty", `第 ${ordinal} 章共 ${chapter.paragraphs.length} 段，段 ${from}–${to} 不在范围内。`);

  // 回读登记进《证据档案》：这几段之后可以合法引用。
  const log = await loadEvidenceLog(location.bookDir);
  const next = appendEvidenceReread(log, ordinal, slice[0]!.number, slice[slice.length - 1]!.number);
  await saveEvidenceLog(location.bookDir, next, location.bookTitle);

  return succeed(
    `已回读《${location.bookTitle}》第 ${ordinal} 章段 ${slice[0]!.number}–${slice[slice.length - 1]!.number} 并登记进证据档案，精读批注里可以引用这些位置。`,
    {
      bookTitle: location.bookTitle,
      ordinal,
      segmentFrom: slice[0]!.number,
      segmentTo: slice[slice.length - 1]!.number,
      content: formatParagraphWindow(ordinal, slice),
    },
  );
}

// ─── search_evidence ────────────────────────────────────────────────────────

const SEARCH_HIT_CAP = 5;
const SEARCH_SNIPPET_CHARS = 80;

export async function handleSearchEvidence(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query.length < 2) return fail("query-too-short", "query 至少 2 个字：用专名、关键物、原句片段搜，不要用泛词。");

  const chapters = await loadDissectChapters(location);
  const hits: { ordinal: number; segment: number; snippet: string; paragraphs: NumberedParagraph[] }[] = [];
  for (const chapter of chapters) {
    if (hits.length >= SEARCH_HIT_CAP) break;
    const paragraphs = (await loadChapterParagraphs(location, chapter.ordinal))?.paragraphs ?? [];
    for (const paragraph of paragraphs) {
      if (hits.length >= SEARCH_HIT_CAP) break;
      const index = paragraph.text.indexOf(query);
      if (index < 0) continue;
      const start = Math.max(0, index - 20);
      const snippet = paragraph.text.slice(start, start + SEARCH_SNIPPET_CHARS);
      hits.push({ ordinal: chapter.ordinal, segment: paragraph.number, snippet, paragraphs: [paragraph] });
    }
  }
  if (hits.length === 0) {
    return succeed(`《${location.bookTitle}》全书没有搜到「${query}」。要引用的内容如果搜不到，就写「位置未查证」，不许凭印象编章号。`, {
      bookTitle: location.bookTitle,
      query,
      hits: [],
    });
  }

  // 命中登记进《证据档案》。
  const log = await loadEvidenceLog(location.bookDir);
  const next = appendEvidenceHits(log, hits.map((hit) => ({ ordinal: hit.ordinal, segment: hit.segment, query, snippet: hit.snippet })));
  await saveEvidenceLog(location.bookDir, next, location.bookTitle);

  const lines = hits.map((hit) => `[${hit.ordinal}-${hit.segment}] …${hit.snippet}…`);
  return succeed(
    `「${query}」命中 ${hits.length} 处，已登记进证据档案；引用这些位置前建议用 lookup_paragraph 回读上下文确认。`,
    {
      bookTitle: location.bookTitle,
      query,
      hits: hits.map((hit) => ({ ordinal: hit.ordinal, segment: hit.segment, snippet: hit.snippet })),
      content: lines.join("\n"),
    },
  );
}

// ─── reading_save ───────────────────────────────────────────────────────────

export async function handleReadingSave(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const ordinal = typeof input.ordinal === "number" && Number.isSafeInteger(input.ordinal) ? Math.trunc(input.ordinal) : 0;
  if (ordinal < 1) return fail("missing-ordinal", "缺少 ordinal：本次精读的是第几章。");

  const chapter = await loadChapterParagraphs(location, ordinal);
  if (!chapter) return fail("chapter-missing", `第 ${ordinal} 章不在拆书库里。`);

  const annotationsInput = Array.isArray(input.annotations) ? input.annotations : [];
  if (annotationsInput.length === 0) {
    return fail("missing-annotations", "缺少 annotations：逐段批注数组，每段一条（过渡段一句平实的话即可，但不能缺席）。");
  }
  const annotations: ReadingAnnotationInput[] = annotationsInput.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const raw = item as Record<string, unknown>;
    const paragraphIndex = typeof raw.paragraphIndex === "number" ? raw.paragraphIndex : 0;
    if (!paragraphIndex) return [];
    return [{
      paragraphIndex,
      note: typeof raw.note === "string" ? raw.note : "",
      ...(raw.isLoadBearing === true ? { isLoadBearing: true } : {}),
      ...(typeof raw.keySentence === "string" ? { keySentence: raw.keySentence } : {}),
      ...(typeof raw.readerSense === "string" ? { readerSense: raw.readerSense } : {}),
    }];
  });

  const reviewInput = input.review && typeof input.review === "object" ? (input.review as Record<string, unknown>) : undefined;
  const review: ReadingChapterReview | undefined = reviewInput
    ? {
        mainline: typeof reviewInput.mainline === "string" ? reviewInput.mainline : "",
        ...(typeof reviewInput.turningPoint === "string" ? { turningPoint: reviewInput.turningPoint } : {}),
        ...(typeof reviewInput.hook === "string" ? { hook: reviewInput.hook } : {}),
        ...(typeof reviewInput.valueShift === "string" ? { valueShift: reviewInput.valueShift } : {}),
        ...(typeof reviewInput.temperature === "string" ? { temperature: reviewInput.temperature } : {}),
        ...(typeof reviewInput.conclusion === "string" ? { conclusion: reviewInput.conclusion } : {}),
      }
    : undefined;

  const evidenceLog = await loadEvidenceLog(location.bookDir);
  const validation = validateReadingSubmission({
    annotations,
    ...(review ? { review } : {}),
    paragraphs: chapter.paragraphs,
    currentOrdinal: ordinal,
    hasEvidence: evidencePredicate(evidenceLog),
  });

  if (!validation.ok) {
    // 一票否决/质量打回：不写盘，原样把修正指令递给模型。
    return fail("reading-rejected", `第 ${ordinal} 章精读打回（${validation.problems.length} 条问题），逐条修正后重交：`, {
      problems: validation.problems,
      uncitedReferences: validation.uncitedReferences,
      badKeys: validation.badKeys,
      ordinal,
    });
  }

  const markdown = assembleReadingMarkdown({
    bookTitle: location.bookTitle,
    ordinal,
    chapterTitle: chapter.chapter.title,
    paragraphs: chapter.paragraphs,
    annotations: validation.annotations,
    ...(review ? { review } : {}),
  });
  const stats = readingChapterStats(chapter.paragraphs, validation.annotations);
  // 记录内容必须确定性：同样的批注重跑产生同样的哈希，才不会被手改保护误判；
  // 写入时间由产物清单 _artifacts.json 的 updatedAt 承担，不进记录体。
  const record = {
    version: 1 as const,
    bookTitle: location.bookTitle,
    ordinal,
    chapterTitle: chapter.chapter.title,
    stats,
    review: review ?? null,
    loadBearingParagraphs: validation.annotations.filter((a) => a.isLoadBearing).map((a) => a.paragraphIndex),
  };

  const artifactStatus = await checkReadingArtifactStatus(location.bookDir, ordinal);
  const forceOverwriteUserEdits = input.forceOverwriteUserEdits === true;
  if ((artifactStatus.annotationModified || artifactStatus.recordModified) && !forceOverwriteUserEdits) {
    return fail(
      "user-modified",
      `第 ${ordinal} 章的精读产物被作者手改过（与 AI 上次写入不一致），不静默覆盖。确认要覆盖时显式传 forceOverwriteUserEdits: true（会先自动留存 .bak 副本）。`,
      { ordinal, annotationModified: artifactStatus.annotationModified, recordModified: artifactStatus.recordModified },
    );
  }

  const saved = await saveReadingArtifacts({
    bookDir: location.bookDir,
    ordinal,
    markdown,
    record,
    ...(input.forceOverwriteUserEdits !== undefined ? { forceOverwriteUserEdits } : {}),
  });
  if (saved.userModified) {
    return fail(
      "user-modified",
      `第 ${ordinal} 章的精读产物被作者手改过，已拒绝覆盖。确认覆盖请显式传 forceOverwriteUserEdits: true。`,
      { ordinal },
    );
  }

  // 会话进度推进。
  const { session } = await loadReadingSession(location.bookDir, 0);
  const completed = new Set(session.completedOrdinals);
  completed.add(ordinal);
  const sortedCompleted = [...completed].sort((a, b) => a - b);
  let cursor = session.cursor;
  if (ordinal === cursor + 1) {
    cursor = ordinal;
    while (completed.has(cursor + 1)) cursor += 1;
  }
  await saveReadingSession(location.bookDir, { ...session, cursor, completedOrdinals: sortedCompleted });

  const backups = [saved.annotation.backupPath, saved.record.backupPath].filter(Boolean);
  return succeed(
    `第 ${ordinal} 章精读已保存（${stats.paragraphs} 段全覆盖，承重段 ${stats.loadBearing}，关键句 ${stats.keySentences} 处）。${backups.length ? `覆盖前已留存 ${backups.length} 份 .bak 副本。` : ""}继续下一章：reading_window。`,
    {
      ordinal,
      stats,
      annotationPath: annotationFilePath(location.bookDir, ordinal),
      userModifiedOverwritten: backups.length > 0,
      backupCount: backups.length,
      completedOrdinals: sortedCompleted,
      cursor,
    },
  );
}

// ─── compare（零正文横评：账本先行，野生数字熔断） ──────────────────────────

interface ChaptersIndexMetric {
  readonly number: number;
  readonly words?: number;
  readonly tension?: number;
  readonly dialogueRatio?: number;
  readonly hookCount?: number;
}

async function loadChapterMetrics(bookDir: string): Promise<ChaptersIndexMetric[]> {
  try {
    const parsed = JSON.parse(await readFile(join(bookDir, "_chapters.json"), "utf8")) as { chapters?: ChaptersIndexMetric[] };
    return Array.isArray(parsed.chapters) ? parsed.chapters : [];
  } catch {
    return [];
  }
}

export async function handleCompare(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const titles = Array.isArray(input.bookTitles)
    ? input.bookTitles.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  if (titles.length < 2) return fail("need-two-books", "横评至少需要 2 本书：bookTitles 传入拆书库里的书名列表。");

  const books = [];
  const missingBooks: string[] = [];
  for (const title of titles.slice(0, 6)) {
    const location = await resolveDissectBook(deps.bookRoot, title);
    if (!location) {
      missingBooks.push(title);
      continue;
    }
    const metrics = await loadChapterMetrics(location.bookDir);
    const recordOrdinals = metrics.map((metric) => metric.number).slice(0, 2000);
    const readingStats = (
      await Promise.all(recordOrdinals.slice(0, 400).map((ordinal) => loadReadingRecord(location.bookDir, ordinal)))
    ).filter((recordStat): recordStat is NonNullable<typeof recordStat> => recordStat !== null);
    books.push({
      bookTitle: location.bookTitle,
      totalChapters: location.totalChapters || metrics.length,
      chapters: metrics,
      readingStats,
    });
  }
  if (books.length < 2) {
    return fail("books-missing", `拆书库里凑不齐 2 本可横评的书${missingBooks.length ? `（缺：${missingBooks.join("、")}）` : ""}。`);
  }

  const ledger = buildComparisonLedger(books);
  const draft = typeof input.draft === "string" ? input.draft.trim() : "";

  if (!draft) {
    // 第一步：只给账本，不给任何原文。横评草稿写完后再带 draft 调一次做熔断校验。
    return succeed(
      `横评数字账本已生成（${books.length} 本书）。规则：零正文横评——不许把多书原文混进上下文对照；写完横评草稿后，带 draft 再调一次本动作做野生数字熔断校验。`,
      {
        books: books.map((book) => book.bookTitle),
        ledgerText: ledger.ledgerText,
        numberCount: ledger.numberSet.length,
      },
    );
  }

  const check = validateComparisonNumbers(draft, ledger);
  if (!check.ok) {
    return fail("wild-numbers", check.rejection, {
      issues: check.issues,
      ledgerText: ledger.ledgerText,
    });
  }
  return succeed(`横评草稿通过野生数字校验：${draft.length} 字，全部数字都能在账本里找到出处。`, {
    verified: true,
    books: books.map((book) => book.bookTitle),
  });
}

// ─── safe_reference（防洗稿安全素材卡） ─────────────────────────────────────

export async function handleSafeReference(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;

  const techniqueCut = typeof input.techniqueCut === "string" ? input.techniqueCut.trim() : "";
  const material = typeof input.material === "string" ? input.material.trim() : "";
  if (!techniqueCut) return fail("missing-technique-cut", "缺少 techniqueCut：一句话说清这段素材示范的手法切口（如「先抑后扬：压制三拍再兑现」）。");
  if (!material) return fail("missing-material", "缺少 material：示范素材原文（精读批注摘录或技法样本摘要）。");
  if (material.length > 3000) return fail("material-too-long", "material 超过 3000 字：安全素材卡是切口示范，不是章节搬运。");

  const beats = Array.isArray(input.beats) ? input.beats.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];

  // 专名清单：全书扫描实体（≤2 章出现过滤）+ 素材内书名号名物 + 调用方补充。
  const chapters = await loadDissectChapters(location);
  const scanned = scanBookEntities(chapters);
  const bracketed = extractBracketedEntities(`${material}\n${beats.join("\n")}`).map((name): SafeReferenceEntity => ({ name, kind: "other" }));
  const extras = Array.isArray(input.entities)
    ? input.entities.filter((value): value is string => typeof value === "string" && value.trim().length >= 2).map((name): SafeReferenceEntity => ({ name: name.trim(), kind: "person" }))
    : [];
  const merged = new Map<string, SafeReferenceEntity>();
  for (const entity of [...bracketed, ...scanned, ...extras]) {
    if (!merged.has(entity.name)) merged.set(entity.name, entity);
  }
  const entities = [...merged.values()].slice(0, 120);

  // techniqueCut 与 beats 里的专名同样脱敏（buildSafeMaterialCard 内部对 material 与 beats 脱敏；cut 在这里先过一遍）。
  const card = buildSafeMaterialCard({
    bookTitle: location.bookTitle,
    techniqueCut,
    beats,
    material,
    entities,
  });

  return succeed(
    `安全素材卡已生成：${card.replacements.length} 个专名已脱敏为槽位词，含防照抄护栏标记。把卡交给写作流程时学结构与节奏，不抄句子、不还原专名。`,
    {
      bookTitle: location.bookTitle,
      card: card.markdown,
      replacementCount: card.replacements.length,
      entityCount: entities.length,
    },
  );
}

// ─── evidence_log（查看/审计证据档案） ──────────────────────────────────────

export async function handleEvidenceLog(deps: ReadingToolDeps, input: Readonly<Record<string, unknown>>): Promise<ReadingToolResult> {
  const location = await resolveBook(deps, input.bookTitle);
  if (isFailure(location)) return location;
  const log = await loadEvidenceLog(location.bookDir);
  const markdown = serializeEvidenceLog(log, { bookTitle: location.bookTitle });
  return succeed(
    `《${location.bookTitle}》证据档案：搜索命中 ${log.hits.length} 条、回读登记 ${log.rereads.length} 条。`,
    { bookTitle: location.bookTitle, hitCount: log.hits.length, rereadCount: log.rereads.length, content: markdown },
  );
}
