/**
 * 刻意练笔工坊宿主编排：book.import 的 practice_* action 与 REST 路由共用同一套处理器。
 *
 * NO_GHOSTWRITING 硬边界：
 * - 宿主只出题、存稿、校验看稿结构、生成看稿协议——正文永远是作者写的；
 * - practice_draft 返回的是「看稿协议提示词」，不是稿子的修改版；
 * - practice_review 检测到替写内容一票否决，结构不合格按 problems 原样打回。
 */

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import {
  buildDualReviewProtocol,
  comparePracticeDrafts,
  composePracticePrompt,
  countPracticeSessions,
  createPracticeSession,
  deletePracticeSession,
  exportRimeDictYaml,
  exportSogouTxt,
  isValidSessionId,
  jargonAdvice,
  listPracticeSessions,
  loadImeEntryInputs,
  loadPracticeSession,
  normalizeImeFormat,
  updatePracticeSession,
  validateDualReviewSubmission,
  type DualReviewResult,
  type PracticePrompt,
  type PracticeSession,
} from "../engine/practice/index.js";

export interface PracticeToolDeps {
  readonly bookRoot: string;
  /** 个人库没有书籍身份；只有 IME 需要用书籍 ID 读取经纬。 */
  readonly bookId?: string;
  /** IME 词库导出需要读经纬存储；不需要的 action 可不传。 */
  readonly storage?: StorageDatabase;
}

export interface PracticeToolResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
}

function fail(error: string, summary: string, data?: Record<string, unknown>): PracticeToolResult {
  return { ok: false, error, summary, ...(data ? { data } : {}) };
}

function succeed(summary: string, data?: Record<string, unknown>): PracticeToolResult {
  return { ok: true, summary, ...(data ? { data } : {}) };
}

function charCount(text: string): number {
  return Array.from(text).length;
}

const DRAFT_CHAR_LIMIT = 30_000;

function readString(input: Readonly<Record<string, unknown>>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value.trim() : "";
}

/** 文件本身由 loadPracticeSession 核验；工具还须防止父目录通过链接指向别书。 */
async function hasLocalPracticeDirectory(bookRoot: string): Promise<boolean> {
  const practice = join(bookRoot, "practice");
  for (const path of [practice, join(practice, "sessions")]) {
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  return true;
}

/** REST 沿用 sessionId 响应；工具只向模型暴露业务编号，不与宿主会话混用。 */
export async function handlePracticeTool(
  action: string,
  deps: PracticeToolDeps & { readonly bookId: string },
  input: Readonly<Record<string, unknown>>,
): Promise<PracticeToolResult> {
  if (action !== "practice_ime_dict" && !await hasLocalPracticeDirectory(deps.bookRoot)) {
    return fail("invalid-practice-directory", "练笔目录不是本书的普通目录，请检查目录链接后重试。", { action });
  }
  let result: PracticeToolResult;
  switch (action) {
    case "practice_open": result = await handlePracticeOpen(deps, input); break;
    case "practice_draft": result = await handlePracticeDraft(deps, input); break;
    case "practice_review": result = await handlePracticeReview(deps, input); break;
    case "practice_sessions": result = await handlePracticeSessions(deps); break;
    case "practice_session": result = await handlePracticeSession(deps, input); break;
    case "practice_ime_dict": result = await handlePracticeImeDict(deps, input); break;
    default: return fail("invalid-action", "不支持的练笔操作。", { action });
  }
  const { sessionId, ...data } = result.data ?? {};
  return { ...result, data: { ...data, action, ...(sessionId ? { practiceSessionId: sessionId } : {}) } };
}

function sessionPayload(session: PracticeSession): Record<string, unknown> {
  return {
    session: {
      ...session,
      drafts: comparePracticeDrafts(session),
    },
  };
}

/** practice_open：开题（种子轮换 + 主题改写 + 可选脱敏素材卡），可顺带存初稿。 */
export async function handlePracticeOpen(
  deps: PracticeToolDeps,
  input: Readonly<Record<string, unknown>>,
  selectedSeed?: PracticePrompt,
): Promise<PracticeToolResult> {
  const offset = selectedSeed ? 0 : await countPracticeSessions(deps.bookRoot);
  const topic = readString(input, "topic");
  const techniqueHint = readString(input, "techniqueHint");
  // 参照书优先 referenceBookTitle，兼容复用拆书系共用的 bookTitle 字段。
  const referenceBookTitle = readString(input, "referenceBookTitle") || readString(input, "bookTitle");

  const composed = await composePracticePrompt(deps.bookRoot, {
    ...(selectedSeed ? { selectedSeed } : {}),
    ...(topic ? { topic } : {}),
    ...(techniqueHint ? { techniqueHint } : {}),
    ...(referenceBookTitle ? { referenceBookTitle } : {}),
    offset,
  });

  const session = await createPracticeSession(deps.bookRoot, { prompt: composed.prompt });

  const notes: string[] = [];
  if (composed.referenceCardNote) notes.push(`素材卡未附上：${composed.referenceCardNote}`);
  if (composed.prompt.referenceCard) notes.push(`素材卡已脱敏（只许学结构切口，严禁还原专名照抄句子）。`);

  const draftText = readString(input, "draft");
  if (draftText) {
    const draftResult = await storeDraft(deps, session.id, draftText);
    if (!draftResult.ok) {
      return fail("draft-rejected", `题目已开出（${session.id}），但初稿存不入：${draftResult.summary}`, {
        sessionId: session.id,
        prompt: composed.prompt,
      });
    }
    return succeed(
      `已开题「${composed.prompt.technique}」并存入初稿，看稿协议已生成——把协议发给模型看稿，产出的结构化结果用 practice_review 交回。${notes.join(" ")}`.trim(),
      {
        sessionId: session.id,
        prompt: composed.prompt,
        ...(draftResult.data ?? {}),
      },
    );
  }

  return succeed(
    `已开题「${composed.prompt.technique}」：${composed.prompt.prompt} 约束：${composed.prompt.constraints}。练笔的字作者自己写——写完用 practice_draft 交稿。${notes.join(" ")}`.trim(),
    {
      sessionId: session.id,
      prompt: composed.prompt,
      referenceCardNote: composed.referenceCardNote,
    },
  );
}

/** 存稿共用逻辑：轮次由会话状态决定（有看稿 → 第二稿），绝不允许覆盖已存的同轮稿。 */
async function storeDraft(deps: PracticeToolDeps, sessionId: string, draftText: string): Promise<PracticeToolResult> {
  const session = await loadPracticeSession(deps.bookRoot, sessionId);
  if (!session) return fail("session-not-found", `练笔会话 ${sessionId} 不存在或编号不合法。`);
  const normalized = draftText.replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return fail("empty-draft", "稿子是空的：练笔的字作者自己写，写多少是多少，写完再交。");
  if (charCount(normalized) > DRAFT_CHAR_LIMIT) {
    return fail("draft-too-long", `稿子 ${charCount(normalized)} 字，超过单次练笔上限 ${DRAFT_CHAR_LIMIT} 字：练笔是小切口训练，裁到一个场景再交。`);
  }

  const round = session.review ? 2 : 1;
  const existing = round === 1 ? session.draft1 : session.draft2;
  if (existing?.trim()) {
    return fail(
      "draft-already-exists",
      `第 ${round} 稿已存在：稿子落下就不回改，改稿走下一轮（先看稿再交第二稿）。如果这轮看稿还没做，先把看稿结果用 practice_review 交回。`,
      { sessionId, round },
    );
  }

  const updated = await updatePracticeSession(deps.bookRoot, sessionId, (current) => ({
    ...current,
    ...(round === 1
      ? { draft1: normalized, draft1At: new Date().toISOString() }
      : { draft2: normalized, draft2At: new Date().toISOString() }),
  }));
  if (!updated) return fail("session-not-found", `练笔会话 ${sessionId} 不存在或编号不合法。`);

  const protocol = buildPracticeReviewProtocol(session, normalized, round);

  return succeed(
    `已存第 ${round} 稿（${charCount(normalized)} 字）。看稿协议在 protocol 字段：把它发给模型看稿，看稿产出用 practice_review 交回，宿主做结构校验——两视角齐全、各带一个追问、只改一件事，不合格原样打回。`,
    {
      sessionId,
      round,
      draftChars: charCount(normalized),
      protocol,
      protocolNote: "看稿协议只看不写：任何改写、续写、示范正文都会被宿主一票否决。",
    },
  );
}

/** 首次交稿与仅重试看稿必须使用相同的题目、稿件和上一轮要求。 */
export function buildPracticeReviewProtocol(session: PracticeSession, draftText: string, round: 1 | 2): string {
  return buildDualReviewProtocol({
    promptText: session.prompt.prompt,
    technique: session.prompt.technique,
    constraints: session.prompt.constraints,
    draftText,
    draftRound: round,
    ...(session.prompt.referenceCard ? { referenceCard: session.prompt.referenceCard } : {}),
    ...(round === 2 && session.review?.oneThingToChange ? { previousOneThing: session.review.oneThingToChange } : {}),
  });
}

/** practice_draft：交稿（第一稿或改后第二稿）。 */
export async function handlePracticeDraft(deps: PracticeToolDeps, input: Readonly<Record<string, unknown>>): Promise<PracticeToolResult> {
  const sessionId = readString(input, "practiceSessionId");
  if (!sessionId) return fail("missing-session-id", "缺少 practiceSessionId：先用 practice_open 开题拿到本书的练笔编号。");
  if (!isValidSessionId(sessionId)) return fail("invalid-session-id", "练笔编号不合法，请从本书的 practice_sessions 列表里取 id。");
  return storeDraft(deps, sessionId, readString(input, "draft"));
}

/** practice_review：交看稿结果，宿主结构校验通过后落盘。 */
export async function handlePracticeReview(deps: PracticeToolDeps, input: Readonly<Record<string, unknown>>): Promise<PracticeToolResult> {
  const sessionId = readString(input, "practiceSessionId");
  if (!sessionId) return fail("missing-session-id", "缺少 practiceSessionId：指定这次看稿属于本书的哪次练笔。");
  if (!isValidSessionId(sessionId)) return fail("invalid-session-id", "练笔编号不合法，请从本书的 practice_sessions 列表里取 id。");
  const session = await loadPracticeSession(deps.bookRoot, sessionId);
  if (!session) return fail("session-not-found", `练笔会话 ${sessionId} 不存在或编号不合法。`);
  if (!session.draft1?.trim()) {
    return fail("no-draft-yet", "这次练笔还没有稿子：看稿不能凭空看，先把作者的稿子用 practice_draft 交上来。");
  }
  if (session.review && !session.draft2?.trim()) {
    return fail("review-already-exists", "这次练笔已有看稿结果：按约定下一步是作者改第二稿，不是再出一遍看稿。如果作者已改完，先交第二稿再重新看。");
  }
  if (session.review && session.draft2?.trim()) {
    // 第二稿的看稿允许覆盖第一稿看稿（会话进入「改后复检」）。
  }

  // 工具使用 practiceReview，REST 仍可用 review。
  const reviewInput = input.practiceReview ?? input.review;
  const validation = validateDualReviewSubmission(reviewInput);
  const advice = jargonAdvice(validation.jargonHits);
  if (!validation.ok || !validation.result) {
    return fail(
      "review-rejected",
      [
        "看稿结构不合格，按下面的问题原样修正后重交 practice_review：",
        ...validation.problems.map((problem, index) => `${index + 1}. ${problem}`),
        ...(advice ? [advice] : []),
      ].join("\n"),
      { problems: validation.problems, jargonHits: validation.jargonHits, sessionId },
    );
  }

  const review: DualReviewResult = validation.result;
  const updated = await updatePracticeSession(deps.bookRoot, sessionId, (current) => ({
    ...current,
    review,
    reviewRound: current.draft2 ? 2 : 1,
    reviewJargon: validation.jargonHits,
    reviewAt: new Date().toISOString(),
  }));
  if (!updated) return fail("session-not-found", "练笔记录已失效，未写入看稿结果，请刷新练笔列表。");

  return succeed(
    [
      `看稿已落盘。下一稿只改这一件事：${review.oneThingToChange}`,
      "把两个视角和这一件事原样拿给作者看——改不改、怎么改作者说了算；改完用 practice_draft 交第二稿。",
      ...(advice ? [advice] : []),
    ].join("\n"),
    {
      sessionId,
      review,
      jargonHits: validation.jargonHits,
      oneThingToChange: review.oneThingToChange,
    },
  );
}

/** practice_sessions：练笔历史列表。 */
export async function handlePracticeSessions(deps: PracticeToolDeps): Promise<PracticeToolResult> {
  const { sessions, corruptFiles } = await listPracticeSessions(deps.bookRoot);
  return succeed(
    sessions.length === 0
      ? "还没有练笔记录：用 practice_open 出第一道题。"
      : `共 ${sessions.length} 次练笔。${corruptFiles.length > 0 ? `注意：${corruptFiles.length} 个记录文件损坏（未删除，需人工查看）。` : ""}`.trim(),
    { sessions, corruptFiles },
  );
}

/** practice_session：单次练笔详情 + 前后稿对照。 */
export async function handlePracticeSession(deps: PracticeToolDeps, input: Readonly<Record<string, unknown>>): Promise<PracticeToolResult> {
  const sessionId = readString(input, "practiceSessionId");
  if (!isValidSessionId(sessionId)) {
    return fail("invalid-session-id", "缺少或不合法的 practiceSessionId：从本书的 practice_sessions 列表里取 id。");
  }
  const session = await loadPracticeSession(deps.bookRoot, sessionId);
  if (!session) return fail("session-not-found", `本书不存在练笔会话 ${sessionId}，请从 practice_sessions 重新选择。`);
  const stage = session.draft2?.trim()
    ? "已交第二稿"
    : session.review
      ? "已看稿，等第二稿"
      : session.draft1?.trim()
        ? "已交初稿，等看稿"
        : "已开题，等初稿";
  return succeed(`练笔「${session.prompt.technique}」${stage}。`, sessionPayload(session));
}

/** practice_ime_dict：导出输入法词库（搜狗/QQ 拼音退化纯词 txt 或 Rime dict.yaml）。 */
export async function handlePracticeImeDict(deps: PracticeToolDeps & { readonly bookId: string }, input: Readonly<Record<string, unknown>>): Promise<PracticeToolResult> {
  const format = normalizeImeFormat(input.format);
  if (!format) {
    return fail("invalid-format", "format 只支持 sogou | rime：sogou 是纯词 txt（仓库无拼音依赖，词 + 空拼音退化格式），rime 是 dict.yaml。");
  }
  if (!deps.storage) {
    return fail("storage-unavailable", "词库导出需要读取经纬条目存储，当前运行环境未提供。");
  }
  const entries = await loadImeEntryInputs(deps.storage, deps.bookId);
  if (entries.length === 0) {
    return fail("no-entries", "这本书经纬里还没有条目：先有专名（人物/地点/势力/物品/功法）才有词可导。");
  }
  const exported = format === "rime"
    ? exportRimeDictYaml(entries, { bookSlug: deps.bookId })
    : exportSogouTxt(entries);
  if (exported.termCount === 0) {
    return fail("no-terms", "经纬条目的正名与别名清理后没有可导出的词（单字、含换行或过长的词不收）。");
  }
  const droppedNote = exported.dropped > 0 ? `，丢弃 ${exported.dropped} 个不合格词（单字/含换行/超长/特殊字符）` : "";
  return succeed(
    format === "rime"
      ? `已导出 Rime 词库：${exported.termCount} 个词（含别名去重）${droppedNote}。columns 只含 text，不编造拼音码表。`
      : `已导出搜狗/QQ 拼音词库：${exported.termCount} 个词（含别名去重）${droppedNote}。纯词行 + 空拼音退化格式，文件头有说明。`,
    {
      format,
      termCount: exported.termCount,
      dropped: exported.dropped,
      filename: format === "rime" ? `${deps.bookId.replace(/[^a-zA-Z0-9-]/gu, "_")}.dict.yaml` : "novelfork-sogou-dict.txt",
      text: exported.text,
    },
  );
}

/** practice_delete：删除单次练笔记录。 */
export async function handlePracticeDelete(deps: PracticeToolDeps, input: Readonly<Record<string, unknown>>): Promise<PracticeToolResult> {
  const sessionId = readString(input, "sessionId");
  if (!sessionId || !isValidSessionId(sessionId)) {
    return fail("invalid-session-id", "缺少或不合法的 sessionId。");
  }
  const deleted = await deletePracticeSession(deps.bookRoot, sessionId);
  if (!deleted) return fail("session-not-found", `练笔会话 ${sessionId} 不存在。`);
  return succeed(`已删除练笔记录 ${sessionId}。`, { deleted: true, sessionId });
}

/** 列出种子题库（REST 出题接口用：出题透明化，题从哪来作者看得见）。 */
export async function listPracticeSeeds(): Promise<readonly { id: string; technique: string; prompt: string; constraints: string }[]> {
  const { SEED_PRACTICE_PROMPTS } = await import("../engine/practice/index.js");
  return SEED_PRACTICE_PROMPTS.map((seed) => ({
    id: seed.id,
    technique: seed.technique,
    prompt: seed.prompt,
    constraints: seed.constraints,
  }));
}
