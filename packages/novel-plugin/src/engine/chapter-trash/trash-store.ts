import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveLengthCountingMode } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { deleteMemoryInRange } from "../../handlers/chapter-discard-range.js";
import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { chapterAnnotationsRelativePath, chapterManuscriptIdPath } from "../chapter-annotations/store.js";
import { createWritingResourceRepository, retireLegacyChapterRows } from "../writing-resource/repository.js";
import { getJingweiCategoryAliases, sqlInPlaceholders } from "../jingwei/category-compat.js";
import { chapterSummaryKey } from "../jingwei/entry-identity.js";
import { rebuildNarrativeEntityIndex } from "../narrative-entity/entity-index.js";
import { markArcSummariesStaleForChapter } from "../narrative-memory/arc-summary-store.js";
import { toSummaryChapterNumber } from "../narrative-memory/chapter-summary-source.js";
import { chapterContentFingerprint, invalidateChapterSettlementAttempts, readChapterSettlementRecord } from "../narrative-memory/settlement-idempotency.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { withChapterIndexLock } from "../writing-resource/chapter-index-lock.js";
import {
  chapterFileName, chapterTitleFromContent, chapterWordCount, isChapterIndexRecord, listChapterFiles,
  parseChapterFileName, type ChapterIndexRecord,
} from "../writing-resource/chapter-layout.js";
import { resolveChapterFile } from "../writing-resource/chapter-path-guard.js";

const TRASH_DIR = ".novelfork/trash";
const CHAPTER_INDEX = "chapters/index.json";
const TRASH_INDEX = `${TRASH_DIR}/index.json`;

export interface TrashedChapter {
  readonly trashId: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly wordCount: number;
  readonly relativePath: string;
  readonly volumeDirectory: string | null;
  readonly deletedAt: string;
}

interface TrashRecord extends TrashedChapter {
  readonly chapterRecord: ChapterIndexRecord | null;
  readonly annotationsSnapshot: string | null;
}

export interface ChapterTrashScope {
  readonly storage: StorageDatabase;
  readonly bookId: string;
}

export class ChapterTrashError extends Error {
  constructor(readonly statusCode: 400 | 403 | 404 | 409 | 503, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChapterTrashError";
  }
}

function fail(status: ChapterTrashError["statusCode"], code: string, message: string): never {
  throw new ChapterTrashError(status, `CHAPTER_TRASH_${code}`, message);
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 999_999_999;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}

function chapterPath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  if (!normalized.startsWith("chapters/") || !/\.md$/iu.test(normalized) || normalized.split("/").includes("_discarded")) {
    fail(400, "INVALID_PATH", "请选择书籍章节目录中的 Markdown 正文。");
  }
  return normalized;
}

function pathInBook(root: string, relative: string): string {
  const path = resolveChapterFile(root, relative);
  if (!path) fail(403, "UNSAFE_PATH", "文件路径不在书籍目录内，未执行此操作。");
  return path;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function readOptional(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) fail(409, "NOT_A_FILE", "预期位置不是普通文件，未执行此操作。");
    const bytes = await readFile(path);
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return fail(409, "INVALID_ENCODING", "文件不是有效的 UTF-8，未移动或覆盖原文件。"); }
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function parseIndex<T>(raw: string | null, valid: (item: unknown) => item is T): T[] {
  if (raw === null) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { /* 无法解析时保留现场 */ }
  if (!Array.isArray(value) || !value.every(valid)) fail(409, "INVALID_INDEX", "章节或回收站索引已损坏。请检查文件，系统未覆盖现有索引。");
  return value;
}

function isTrashRecord(item: unknown): item is TrashRecord {
  if (!item || typeof item !== "object") return false;
  const entry = item as Partial<TrashRecord>;
  return validId(entry.trashId) && validNumber(entry.chapterNumber)
    && typeof entry.relativePath === "string" && typeof entry.title === "string"
    && typeof entry.wordCount === "number" && typeof entry.deletedAt === "string"
    && (entry.volumeDirectory === null || typeof entry.volumeDirectory === "string")
    && (entry.annotationsSnapshot === null || typeof entry.annotationsSnapshot === "string")
    && (entry.chapterRecord === null || isChapterIndexRecord(entry.chapterRecord));
}

function publicEntry({ chapterRecord: _chapterRecord, annotationsSnapshot: _annotationsSnapshot, ...entry }: TrashRecord): TrashedChapter {
  return entry;
}

async function readIndex<T>(root: string, relative: string, valid: (item: unknown) => item is T) {
  const path = pathInBook(root, relative);
  const raw = await readOptional(path);
  return { path, raw, entries: parseIndex(raw, valid) };
}

function json(entries: unknown): string {
  return `${JSON.stringify(entries, null, 2)}\n`;
}

type ChangeFile = (path: string, before: string | null, after: string | null) => Promise<void>;

/** 多文件没有共享原子 rename。先持久化可恢复副本，再移除原稿；正常 I/O 错误逆序回滚。 */
async function transaction<T>(run: (change: ChangeFile) => Promise<T>): Promise<T> {
  const undo: Array<() => Promise<void>> = [];
  async function set(path: string, text: string | null) {
    if (text === null) {
      await unlink(path).catch((error) => { if (!isMissing(error)) throw error; });
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, text);
    }
  }
  try {
    return await run(async (path, before, after) => {
      if (before === after) return;
      if (await readOptional(path) !== before) fail(409, "FILE_CHANGED", "文件已被其他编辑操作修改，请刷新后重试。");
      await set(path, after);
      undo.push(async () => {
        if (await readOptional(path) !== after) {
          fail(409, "FILE_CHANGED", "文件在操作期间又被修改，回滚没有覆盖该文件。");
        }
        await set(path, before);
      });
    });
  } catch (error) {
    // 倒序回滚遇到外部改动或二次 I/O 错误即停止，不能再移除保护副本。
    try { for (const revert of undo.reverse()) await revert(); }
    catch (rollbackError) { throw rollbackIncomplete(error, rollbackError); }
    throw error;
  }
}

function rollbackIncomplete(error: unknown, rollbackError: unknown): ChapterTrashError {
  return new ChapterTrashError(503, "CHAPTER_TRASH_ROLLBACK_INCOMPLETE",
    "操作中断且回滚未完成。请保留回收站副本，检查原目录和回收站后再重试。",
    { cause: new AggregateError([error, rollbackError]) });
}

function normalizedChapterRecordPath(record: ChapterIndexRecord): string {
  return `chapters/${record.fileName.replaceAll("\\", "/")}`;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function distinctPaths(paths: string[]): string[] {
  return paths.filter((path, index) => paths.findIndex((other) => samePath(path, other)) === index);
}

/** 保留摘要条目与修订，但退出现行稿的召回；重新结算会继续更新同一个条目。 */
function retireChapterSummaries({ storage, bookId }: ChapterTrashScope, chapterNumber: number): void {
  const categories = getJingweiCategoryAliases("chapter-summaries");
  const rows = storage.sqlite.prepare<{ id: string; title: string; fields_json: string | null; entry_key: string | null }>(`
    SELECT id, title, fields_json, entry_key FROM story_jingwei_entry
    WHERE book_id = ? AND category IN (${sqlInPlaceholders(categories)}) AND deleted_at IS NULL
  `).all(bookId, ...categories);
  const update = storage.sqlite.prepare(`
    UPDATE story_jingwei_entry SET status = 'needs-review', lifecycle = 'archived', participates_in_ai = 0, updated_at = ?
    WHERE book_id = ? AND id = ? AND (COALESCE(lifecycle, 'active') <> 'archived' OR participates_in_ai <> 0)
  `);
  for (const row of rows) {
    let fields: { chapterNumber?: unknown; chapter_number?: unknown } | null = null;
    try { fields = JSON.parse(row.fields_json ?? "null"); } catch { /* 旧条目按标题识别 */ }
    if (row.entry_key === chapterSummaryKey(chapterNumber)
      || toSummaryChapterNumber(fields?.chapterNumber ?? fields?.chapter_number, row.title) === chapterNumber) {
      update.run(Date.now(), bookId, row.id);
    }
  }
  markArcSummariesStaleForChapter(storage, bookId, chapterNumber);
}

/** 换稿只在回收与恢复时换代，普通改字、重命名、清空旁批均不影响。与文件一起逆序回滚。 */
async function rotateManuscript(root: string, chapterNumber: number, change: ChangeFile): Promise<void> {
  const path = pathInBook(root, chapterManuscriptIdPath(chapterNumber));
  await change(path, await readOptional(path), randomUUID());
}

/** 文件操作最后一步运行，SQL 失败则整批回滚，并交还外层文件事务恢复作者稿。 */
function commitChapterDomain(
  scope: ChapterTrashScope, chapterNumber: number, options: { preserveSettlement?: boolean; sourceNumber?: number } = {},
): void {
  const { storage, bookId } = scope;
  try {
    storage.sqlite.transaction(() => {
      // 旧版本的回收记录仍可能留有正式行；另存或清除最后一份副本时也要退役，否则会再物化。
      retireLegacyChapterRows(storage, bookId, chapterNumber);
      if (options.sourceNumber && options.sourceNumber !== chapterNumber) retireLegacyChapterRows(storage, bookId, options.sourceNumber);
      if (options.preserveSettlement) return;
      deleteMemoryInRange(storage, bookId, chapterNumber, chapterNumber);
      retireChapterSummaries(scope, chapterNumber);
      const index = rebuildNarrativeEntityIndex(storage, bookId);
      if (!index.ok) throw new Error(index.explanation);
    })();
  } catch (error) {
    throw new ChapterTrashError(503, "CHAPTER_TRASH_DOMAIN_CLEANUP_FAILED", "章域数据未能清理，正文和回收站操作已撤回。", { cause: error });
  }
  if (!options.preserveSettlement) invalidateChapterSettlementAttempts(storage, bookId, chapterNumber);
}

/** 只有仍在书中的唯一索引正文通过磁盘指纹与原结算校验，才能保留同章号的原结算。 */
async function retainsTrustedSettlement(
  scope: ChapterTrashScope, bookRoot: string, chapterNumber: number, records: ChapterIndexRecord[],
): Promise<boolean> {
  const [record, duplicate] = records.filter((row) => row.number === chapterNumber);
  if (!record || duplicate) return false;
  const [file, other] = (await listChapterFiles(bookRoot)).filter((row) => row.number === chapterNumber);
  if (!file || other || !samePath(normalizedChapterRecordPath(record), file.relativePath)) return false;
  const body = await readOptional(pathInBook(bookRoot, file.relativePath));
  if (body === null) return false;
  const fingerprint = chapterContentFingerprint(body);
  return readChapterSettlementRecord(scope.storage, { bookId: scope.bookId, chapterNumber })?.contentFingerprint === fingerprint;
}

export async function listTrashedChapters(bookRoot: string): Promise<TrashedChapter[]> {
  return withChapterIndexLock(bookRoot, async () => {
    const { entries } = await readIndex(bookRoot, TRASH_INDEX, isTrashRecord);
    return entries.map(publicEntry).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  });
}

export async function moveChapterToTrash(
  bookRoot: string, params: { chapterNumber?: number; relativePath?: string }, scope?: ChapterTrashScope,
): Promise<TrashedChapter> {
  return withChapterIndexLock(bookRoot, () => transaction((change) => stageChapterToTrash(bookRoot, params, change, scope)));
}

async function stageChapterToTrash(
  bookRoot: string, params: { chapterNumber?: number; relativePath?: string }, change: ChangeFile, scope?: ChapterTrashScope,
): Promise<TrashedChapter> {
  return withChapterIndexLock(bookRoot, async () => {
    if ((params.chapterNumber !== undefined && !validNumber(params.chapterNumber))
      || (params.relativePath !== undefined && typeof params.relativePath !== "string")
      || (params.chapterNumber === undefined && params.relativePath === undefined)) {
      fail(400, "INVALID_CHAPTER", "请提供有效章号或章节相对路径。");
    }
    const requestedPath = params.relativePath === undefined ? undefined : chapterPath(params.relativePath);
    if (requestedPath) pathInBook(bookRoot, requestedPath);
    const active = await readIndex(bookRoot, CHAPTER_INDEX, isChapterIndexRecord);
    // 磁盘章节与索引可能尚未对账；旧扁平目录和卷目录均可回收。
    const files = requestedPath ? [] : (await listChapterFiles(bookRoot)).filter((file) => file.number === params.chapterNumber);
    const matchingRecords = active.entries.filter((entry) => requestedPath
      ? samePath(normalizedChapterRecordPath(entry), requestedPath)
      : entry.number === params.chapterNumber);
    if (!requestedPath && distinctPaths([...files.map((file) => file.relativePath), ...matchingRecords.map(normalizedChapterRecordPath)]).length > 1) {
      fail(409, "AMBIGUOUS_CHAPTER", "这个章号对应多个文件，请使用章节相对路径指定原稿。");
    }
    const chapterRecord = matchingRecords[0] ?? null;
    const relativePath = requestedPath ?? (chapterRecord ? normalizedChapterRecordPath(chapterRecord) : files[0]?.relativePath);
    if (!relativePath) fail(404, "CHAPTER_NOT_FOUND", "未找到这章正文，目录可能已经变更。");
    const sourcePath = pathInBook(bookRoot, chapterPath(relativePath));
    const parsed = parseChapterFileName(relativePath);
    const chapterNumber = chapterRecord?.number ?? parsed?.number;
    if (!validNumber(chapterNumber) || (params.chapterNumber !== undefined && chapterNumber !== params.chapterNumber)
      || (parsed && parsed.number !== chapterNumber) || matchingRecords.some((row) => row.number !== chapterNumber)) {
      fail(409, "CHAPTER_MISMATCH", "章号和章节文件不一致，请刷新目录后重试。");
    }
    const body = await readOptional(sourcePath);
    if (body === null) fail(404, "CHAPTER_NOT_FOUND", "未找到这章正文，目录可能已经变更。");
    // 同号旁批按章位存，无法证明属于被选中的副本时不随副本复制或迁移。
    const sharesAnnotations = active.entries.some((row) => row.number === chapterNumber && !samePath(normalizedChapterRecordPath(row), relativePath))
      || (requestedPath ? await listChapterFiles(bookRoot) : files).some((file) => file.number === chapterNumber && !samePath(file.relativePath, relativePath));
    const annotationPath = pathInBook(bookRoot, chapterAnnotationsRelativePath(chapterNumber));
    const annotationsSnapshot = sharesAnnotations ? null : await readOptional(annotationPath);
    const relativeToChapters = relativePath.slice("chapters/".length);
    const volume = relativeToChapters.split("/").slice(0, -1).join("/");
    const config = chapterRecord ? null : await readBookConfigFile(bookRoot).catch(() => null);
    const countingMode = resolveLengthCountingMode(config?.language === "en" ? "en" : "zh");
    const entry: TrashRecord = {
      trashId: randomUUID(), chapterNumber, relativePath, volumeDirectory: volume || null,
      title: chapterRecord?.title ?? (parsed ? chapterTitleFromContent(parsed, body) : `第 ${chapterNumber} 章`),
      wordCount: chapterRecord?.wordCount ?? chapterWordCount(body, countingMode), deletedAt: new Date().toISOString(),
      annotationsSnapshot, chapterRecord,
    };
    const trash = await readIndex(bookRoot, TRASH_INDEX, isTrashRecord);
    const copyPath = pathInBook(bookRoot, `${TRASH_DIR}/${entry.trashId}.md`);
    await change(copyPath, null, body);
    await change(trash.path, trash.raw, json([entry, ...trash.entries]));
    if (chapterRecord) await change(active.path, active.raw, json(active.entries.filter((row) => !samePath(normalizedChapterRecordPath(row), relativePath))));
    if (!sharesAnnotations) await change(annotationPath, annotationsSnapshot, null);
    await change(sourcePath, body, null);
    await rotateManuscript(bookRoot, chapterNumber, change);
    if (scope) {
      const preserveSettlement = sharesAnnotations && await retainsTrustedSettlement(scope, bookRoot, chapterNumber, active.entries);
      commitChapterDomain(scope, chapterNumber, { preserveSettlement });
    }
    return publicEntry(entry);
  });
}

function getTrashRecord(entries: TrashRecord[], trashId: string): TrashRecord {
  if (!validId(trashId)) fail(400, "INVALID_ID", "回收站条目标识无效。");
  const entry = entries.find((item) => item.trashId === trashId);
  if (!entry) fail(404, "NOT_FOUND", "回收站已没有此章节。");
  return entry;
}

export async function restoreTrashedChapter(
  bookRoot: string, trashId: string, options: { overwrite?: boolean; newChapterNumber?: number } = {}, scope?: ChapterTrashScope,
): Promise<TrashedChapter & { readonly displacedRelativePath?: string }> {
  return withChapterIndexLock(bookRoot, async () => {
    const trash = await readIndex(bookRoot, TRASH_INDEX, isTrashRecord);
    const entry = getTrashRecord(trash.entries, trashId);
    if (options.newChapterNumber !== undefined && (!validNumber(options.newChapterNumber) || options.overwrite)) {
      fail(400, "INVALID_CHAPTER", "另存时请填写有效章号，不能同时覆盖现有章节。");
    }
    if (options.newChapterNumber === entry.chapterNumber) {
      fail(400, "INVALID_CHAPTER", "另存须使用不同章号；要找回原位置，请使用原位恢复。");
    }
    const original = chapterPath(entry.relativePath);
    const parsed = parseChapterFileName(original);
    if ((parsed && parsed.number !== entry.chapterNumber) || (entry.chapterRecord && entry.chapterRecord.number !== entry.chapterNumber)) {
      fail(409, "CHAPTER_MISMATCH", "回收站记录的章号与原文件不一致，已保留原稿供检查。");
    }
    const chapterNumber = options.newChapterNumber ?? entry.chapterNumber;
    if (scope && options.newChapterNumber !== undefined
      && !trash.entries.some((row) => row.chapterNumber === chapterNumber)
      && createWritingResourceRepository(scope.storage).findAcceptedChapter(scope.bookId, chapterNumber)) {
      fail(409, "RESTORE_CONFLICT", "另存章号已有旧版正式稿，请选择未占用的新章号。");
    }
    const relativePath = chapterNumber === entry.chapterNumber
      ? original : `${original.slice(0, original.lastIndexOf("/") + 1)}${chapterFileName(chapterNumber, entry.title)}`;
    const target = pathInBook(bookRoot, relativePath);
    const copyPath = pathInBook(bookRoot, `${TRASH_DIR}/${trashId}.md`);
    const body = await readOptional(copyPath);
    if (body === null) fail(409, "BODY_MISSING", "回收站正文文件缺失，保留条目供检查。");
    let active = await readIndex(bookRoot, CHAPTER_INDEX, isChapterIndexRecord);
    if (active.entries.some((row) => row.number !== chapterNumber && samePath(relativePath, normalizedChapterRecordPath(row)))) {
      fail(409, "RESTORE_CONFLICT", "目标文件对应其他章号，不能安全覆盖，请另存为新章。");
    }
    const conflicting = distinctPaths([
      ...active.entries.filter((row) => row.number === chapterNumber).map(normalizedChapterRecordPath),
      ...(await listChapterFiles(bookRoot)).filter((file) => file.number === chapterNumber || samePath(relativePath, file.relativePath)).map((file) => file.relativePath),
      ...(await readOptional(target) !== null ? [relativePath] : []),
    ]);
    const annotationPath = pathInBook(bookRoot, chapterAnnotationsRelativePath(chapterNumber));
    const previousAnnotations = await readOptional(annotationPath);
    if ((conflicting.length > 0 || previousAnnotations !== null) && !options.overwrite) {
      fail(409, "RESTORE_CONFLICT", `第 ${chapterNumber} 章的原位置或章号已被占用。可以确认覆盖，或另存为新章。`);
    }
    if (conflicting.length > 1 || (conflicting.length === 0 && previousAnnotations !== null)) {
      fail(409, "RESTORE_CONFLICT", "原位置有多个文件或独立旁批，不能安全覆盖，请另存为新章。");
    }
    return transaction(async (change) => {
      // 覆盖和恢复共用回滚栈；章域只在两者均成功后清理。
      const displaced = conflicting[0] ? await stageChapterToTrash(bookRoot, { chapterNumber, relativePath: conflicting[0] }, change) : null;
      active = await readIndex(bookRoot, CHAPTER_INDEX, isChapterIndexRecord);
      const latestTrash = await readIndex(bookRoot, TRASH_INDEX, isTrashRecord);
      const fingerprint = chapterContentFingerprint(body);
      const trustedRecord = chapterNumber === entry.chapterNumber && entry.chapterRecord
        && samePath(normalizedChapterRecordPath(entry.chapterRecord), original) && entry.chapterRecord.contentHash === fingerprint
        ? entry.chapterRecord : null;
      const config = scope ? await readBookConfigFile(bookRoot).catch(() => null) : null;
      const restored: ChapterIndexRecord = {
        ...(scope ? { contentHash: fingerprint } : entry.chapterRecord),
        number: chapterNumber,
        title: scope && !trustedRecord && parsed ? chapterTitleFromContent(parsed, body) : entry.title,
        wordCount: scope
          ? chapterWordCount(body, resolveLengthCountingMode(config?.language === "en" ? "en" : "zh")) : entry.wordCount,
        fileName: relativePath.slice("chapters/".length),
        updatedAt: (scope ? trustedRecord : entry.chapterRecord)?.updatedAt ?? new Date().toISOString(),
      };
      let annotations = entry.annotationsSnapshot;
      if (annotations !== null && chapterNumber !== entry.chapterNumber) {
        // 旧版裸数组没有内含章号，原样保留；不能把数组展开成不可读的数字键对象。
        try {
          const snapshot = JSON.parse(annotations);
          if (snapshot && Array.isArray(snapshot.annotations)) annotations = json({ ...snapshot, chapterNumber });
        } catch { /* 坏文件原样保留以便找回旁批。 */ }
      }
      await change(target, null, body);
      await change(annotationPath, null, annotations);
      if (active.raw !== null || entry.chapterRecord !== null) {
        await change(active.path, active.raw, json([...active.entries, restored].sort((a, b) => a.number - b.number)));
      }
      await change(latestTrash.path, latestTrash.raw, json(latestTrash.entries.filter((item) => item.trashId !== trashId)));
      await change(copyPath, body, null);
      // 无论是旧回收站条目、原位恢复还是章位再用，都不接纳该章位的旧结算。
      if (!displaced) await rotateManuscript(bookRoot, chapterNumber, change);
      if (scope) commitChapterDomain(scope, chapterNumber, { sourceNumber: entry.chapterNumber });
      return { ...publicEntry(entry), chapterNumber, relativePath, title: restored.title, wordCount: restored.wordCount,
        ...(displaced ? { displacedRelativePath: displaced.relativePath } : {}) };
    });
  });
}

export async function purgeTrashedChapter(bookRoot: string, trashId: string, scope?: ChapterTrashScope): Promise<TrashedChapter> {
  return withChapterIndexLock(bookRoot, async () => {
    const trash = await readIndex(bookRoot, TRASH_INDEX, isTrashRecord);
    const entry = getTrashRecord(trash.entries, trashId);
    const copyPath = pathInBook(bookRoot, `${TRASH_DIR}/${trashId}.md`);
    const body = await readOptional(copyPath);
    await transaction(async (change) => {
      // 先移除正文：即使进程突然退出，残留索引也能让用户再次完成清除。
      await change(copyPath, body, null);
      await change(trash.path, trash.raw, json(trash.entries.filter((item) => item.trashId !== trashId)));
      if (scope) commitChapterDomain(scope, entry.chapterNumber, { preserveSettlement: true });
    });
    return publicEntry(entry);
  });
}
