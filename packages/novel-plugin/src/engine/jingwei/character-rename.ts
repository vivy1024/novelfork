import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ApiError, resolveLengthCountingMode, type LengthCountingMode, type StorageDatabase } from "@vivy1024/novelfork-core";
import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { chapterContentFingerprint } from "../narrative-memory/settlement-idempotency.js";
import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { withChapterIndexLock } from "../writing-resource/chapter-index-lock.js";
import { chapterWordCount, isChapterIndexRecord, listChapterFiles, type ChapterIndexRecord } from "../writing-resource/chapter-layout.js";
import { resolveChapterFile } from "../writing-resource/chapter-path-guard.js";
import { createStoryJingweiEntryRepository } from "./repositories/entry-repo.js";
import { normalizeCategory } from "./unified-categories.js";
import type { StoryJingweiEntryRecord } from "./types.js";

interface RenameParams {
  bookRoot: string;
  oldName: string;
  newName: string;
  fromChapter?: number;
  /** 设定卡与章纲的权威来源是经纬库，由可信路由提供。 */
  bookId?: string;
  storage?: StorageDatabase;
  entryId?: string;
}

interface ApplyRenameParams extends RenameParams {
  selectedChapters?: number[];
  expectedRevision?: string;
  countingMode?: LengthCountingMode;
}

export interface CharacterRenameHit {
  readonly chapterNumber: number;
  readonly count: number;
  readonly outlineCount: number;
  readonly contexts: readonly string[];
}

export interface CharacterRenamePreview {
  readonly chapters: readonly CharacterRenameHit[];
  readonly totalMatches: number;
  readonly totalOutlineMatches: number;
  readonly ambiguityWarning?: string;
  readonly revision: string;
  readonly characterTitleWillChange: boolean;
}

interface ChapterChange {
  chapterNumber: number;
  relativePath: string;
  path: string;
  before: string;
  after: string;
  count: number;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 999_999_999;
}

function validate(params: ApplyRenameParams) {
  const oldName = params.oldName?.trim();
  const newName = params.newName?.trim();
  if (!oldName || !newName || oldName === newName || [oldName, newName].some((name) => /[\r\n\0]/u.test(name) || name.length > 100)) {
    throw new ApiError(400, "CHARACTER_RENAME_INVALID_NAME", "请输入不相同的有效旧名、新名（各不超过 100 字）。");
  }
  if (params.fromChapter !== undefined && !positive(params.fromChapter)) {
    throw new ApiError(400, "CHARACTER_RENAME_INVALID_CHAPTER", "起始章号必须为正整数。");
  }
  if (params.selectedChapters !== undefined && (!Array.isArray(params.selectedChapters) || !params.selectedChapters.every(positive))) {
    throw new ApiError(400, "CHARACTER_RENAME_INVALID_CHAPTER", "选中的章号必须为正整数。");
  }
  return { oldName, newName, fromChapter: params.fromChapter ?? 1 };
}

function bookPath(bookRoot: string, relativePath: string): string {
  const path = resolveChapterFile(bookRoot, relativePath);
  if (!path) throw new ApiError(403, "CHARACTER_RENAME_UNSAFE_PATH", "文件路径不在书籍目录内，未执行改名。");
  return path;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new ApiError(409, "CHARACTER_RENAME_INVALID_FILE", "正文或索引不是普通文件，未执行改名。");
    const bytes = await readFile(path);
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new ApiError(409, "CHARACTER_RENAME_INVALID_ENCODING", "文件不是有效的 UTF-8，原文件未被覆盖。"); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function readActiveIndex(bookRoot: string) {
  const indexPath = bookPath(bookRoot, "chapters/index.json");
  const indexRaw = await readOptional(indexPath);
  let records: ChapterIndexRecord[] = [];
  if (indexRaw !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(indexRaw); } catch { /* 预览与执行均不改写坏索引 */ }
    if (!Array.isArray(parsed) || !parsed.every(isChapterIndexRecord)) {
      throw new ApiError(409, "CHARACTER_RENAME_INVALID_INDEX", "无法读取章节索引；请修复索引后重试，原文件未被覆盖。");
    }
    records = parsed;
  }
  return { indexPath, indexRaw, records };
}

function outlineChapter(entry: StoryJingweiEntryRecord): number | undefined {
  const value = entry.fields.targetChapterNumber ?? entry.fields.chapterNumber;
  if (positive(value)) return value;
  const number = Number(entry.title.match(/第\s*(\d{1,9})\s*章/u)?.[1]);
  if (positive(number)) return number;
  return entry.relatedChapterNumbers.length === 1 && positive(entry.relatedChapterNumbers[0]) ? entry.relatedChapterNumbers[0] : undefined;
}

/** 字面替换，保留已写的新名以及包含旧名的其他已知角色全名。 */
function scanText(text: string, oldName: string, newName: string, protectedNames: readonly string[]) {
  const alternatives = [...new Set([...protectedNames, oldName])].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(alternatives.map((value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|"), "gu");
  const contexts: string[] = [];
  let count = 0;
  const after = text.replace(pattern, (matched: string, offset: number) => {
    if (matched !== oldName) return matched;
    count++;
    if (contexts.length < 2) {
      const snippet = text.slice(Math.max(0, offset - 22), offset + oldName.length + 22).replace(/\s+/gu, " ").trim();
      if (snippet && !contexts.includes(snippet)) contexts.push(snippet);
    }
    return newName;
  });
  return { after, count, contexts };
}

async function analyze(params: RenameParams) {
  const { bookRoot, storage, bookId } = params;
  const { oldName, newName, fromChapter } = validate(params);
  const repo = storage && bookId ? createStoryJingweiEntryRepository(storage) : undefined;
  const entries = repo && bookId ? await repo.listByBook(bookId) : [];
  const characters = entries.filter((entry) => normalizeCategory(entry.category).category === "characters");
  const sameName = characters.filter((entry) => entry.title === oldName);
  const character = params.entryId ? characters.find((entry) => entry.id === params.entryId) : sameName.length === 1 ? sameName[0] : undefined;
  if (params.entryId && (!character || character.title !== oldName)) {
    throw new ApiError(409, "CHARACTER_RENAME_CHARACTER_CHANGED", "角色条目不存在或名称已变更，请重新选择角色后预览。");
  }
  if (!params.entryId && sameName.length > 1) throw new ApiError(409, "CHARACTER_RENAME_AMBIGUOUS_CHARACTER", "存在同名角色，请选定角色条目再改名。");
  if (character && characters.some((entry) => entry.id !== character.id && entry.title === newName)) {
    throw new ApiError(409, "CHARACTER_RENAME_NAME_TAKEN", "另一个角色已经使用这个名字，请换一个新名。");
  }
  const overlaps = [...new Set(characters.filter((entry) => entry.id !== character?.id).map((entry) => entry.title)
    .filter((title) => title !== oldName && title.includes(oldName)))];
  const protectedNames = [...overlaps, ...(newName.includes(oldName) ? [newName] : [])];
  const warnings = [
    ...([...oldName].length === 1 ? ["旧名只有一个字，可能命中普通词语，请逐章核对。"] : []),
    ...(overlaps.length ? [`旧名也出现在其他角色全名中（${overlaps.join("、")}），这些完整名字不会被替换。`] : []),
  ];
  const index = await readActiveIndex(bookRoot);
  const paths = new Map<string, number>();
  const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  for (const { number, fileName } of index.records) {
    const relative = `chapters/${fileName.replaceAll("\\", "/")}`;
    if (!/\.md$/iu.test(relative) || relative.split("/").includes("_discarded")) continue;
    paths.set(relative, number);
  }
  const indexedPaths = new Set([...paths.keys()].map(pathKey));
  for (const file of await listChapterFiles(bookRoot)) if (!indexedPaths.has(pathKey(file.relativePath))) paths.set(file.relativePath, file.number);
  const hits = new Map<number, { chapterNumber: number; count: number; outlineCount: number; contexts: string[] }>();
  function hit(chapterNumber: number) {
    const result = hits.get(chapterNumber) ?? { chapterNumber, count: 0, outlineCount: 0, contexts: [] };
    hits.set(chapterNumber, result);
    return result;
  }
  const changes: ChapterChange[] = [];
  const digest = createHash("sha256");
  digest.update(JSON.stringify([oldName, newName, fromChapter, character?.id, character?.version, protectedNames]));
  for (const [relativePath, chapterNumber] of [...paths].sort(([a], [b]) => a.localeCompare(b))) {
    if (chapterNumber < fromChapter) continue;
    const path = bookPath(bookRoot, relativePath);
    const before = await readOptional(path);
    if (before === null) continue;
    digest.update(JSON.stringify([relativePath, chapterNumber, createHash("sha256").update(before).digest("hex")]));
    const { count, contexts, after } = scanText(before, oldName, newName, protectedNames);
    if (!count) continue;
    const match = hit(chapterNumber);
    match.count += count;
    match.contexts = [...new Set([...match.contexts, ...contexts])].slice(0, 2);
    changes.push({ chapterNumber, relativePath, path, before, after, count });
  }
  for (const entry of entries) {
    if (normalizeCategory(entry.category).category !== "outline") continue;
    const chapterNumber = outlineChapter(entry);
    if (!chapterNumber || chapterNumber < fromChapter) continue;
    const { count, contexts } = scanText(`${entry.title}\n${entry.contentMd}`, oldName, newName, protectedNames);
    if (!count) continue;
    digest.update(JSON.stringify([entry.id, entry.version, count, contexts]));
    const match = hit(chapterNumber);
    match.outlineCount += count;
    match.contexts = [...new Set([...match.contexts, ...contexts])].slice(0, 2);
  }
  const chapters = [...hits.values()].sort((a, b) => a.chapterNumber - b.chapterNumber);
  const preview: CharacterRenamePreview = {
    chapters, characterTitleWillChange: character !== undefined,
    totalMatches: chapters.reduce((n, chapter) => n + chapter.count, 0),
    totalOutlineMatches: chapters.reduce((n, chapter) => n + chapter.outlineCount, 0),
    ...(warnings.length ? { ambiguityWarning: warnings.join(" ") } : {}),
    revision: digest.digest("hex"),
  };
  return { preview, changes, index, pathKey, character, repo, oldName, newName, fromChapter };
}

export async function previewCharacterRename(params: RenameParams): Promise<CharacterRenamePreview> {
  return withChapterIndexLock(params.bookRoot, async () => (await analyze(params)).preview);
}

export async function applyCharacterRename(params: ApplyRenameParams) {
  return withChapterIndexLock(params.bookRoot, async () => {
    validate(params);
    const { preview, changes, index, pathKey, character, repo, oldName, newName, fromChapter } = await analyze(params);
    if (params.expectedRevision !== undefined && params.expectedRevision !== preview.revision) {
      throw new ApiError(409, "CHARACTER_RENAME_STALE_PREVIEW", "正文或设定已变更，请重新预览命中后再替换。");
    }
    const selected = params.selectedChapters === undefined ? undefined : new Set(params.selectedChapters);
    const chosen = changes.filter((chapter) => selected === undefined || selected.has(chapter.chapterNumber));
    const updateCharacter = character !== undefined && (selected === undefined || selected.size > 0);
    if (!chosen.length && !updateCharacter) return { chapterNumbers: [], chapterChanges: [], replacementCount: 0, entry: null, historyId: null };
    const config = !params.countingMode && chosen.length > 0 ? await readBookConfigFile(params.bookRoot).catch(() => null) : null;
    const countingMode = params.countingMode ?? resolveLengthCountingMode(config?.language === "en" ? "en" : "zh");
    const historyId = `${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID()}`;
    const historyPath = bookPath(params.bookRoot, `.novelfork/rename-history/${historyId}.json`);
    const backup = {
      oldName, newName, fromChapter, selectedChapters: params.selectedChapters, at: new Date().toISOString(),
      character: character ? { id: character.id, title: character.title, aliases: character.aliases, version: character.version } : null,
      chapters: chosen.map(({ chapterNumber, relativePath, count, before }) => ({ chapterNumber, relativePath, count, before })),
      previousIndex: index.indexRaw,
    };
    await mkdir(dirname(historyPath), { recursive: true });
    const writeHistory = (status: string) => writeFileAtomic(historyPath, `${JSON.stringify({ ...backup, status }, null, 2)}\n`);
    await writeHistory("prepared");
    const written: ChapterChange[] = [];
    let newIndex: string | undefined;
    let entry: StoryJingweiEntryRecord | null = null;
    try {
      for (const change of chosen) {
        if (await readOptional(change.path) !== change.before) throw new ApiError(409, "CHARACTER_RENAME_STALE_PREVIEW", "正文已变更，请重新预览命中后再替换。");
        await writeFileAtomic(change.path, change.after);
        written.push(change);
      }
      const chosenByPath = new Map(chosen.map((change) => [pathKey(change.relativePath), change]));
      const now = new Date().toISOString();
      const next = index.records.map((record) => {
        const changed = chosenByPath.get(pathKey(`chapters/${record.fileName.replaceAll("\\", "/")}`));
        return changed ? { ...record, updatedAt: now, wordCount: chapterWordCount(changed.after, countingMode),
          contentHash: chapterContentFingerprint(changed.after), fileModifiedAt: undefined } : record;
      });
      if (next.some((row, i) => row !== index.records[i])) {
        if (await readOptional(index.indexPath) !== index.indexRaw) throw new ApiError(409, "CHARACTER_RENAME_STALE_PREVIEW", "章节索引已变更，请重新预览。");
        const updated = `${JSON.stringify(next, null, 2)}\n`;
        await writeFileAtomic(index.indexPath, updated);
        newIndex = updated;
      }
      if (updateCharacter && repo && params.bookId) {
        entry = await repo.update(params.bookId, character.id, {
          title: newName, aliases: [...new Set([...character.aliases, oldName])], expectedVersion: character.version,
          revisionReason: "全书角色改名", source: "user",
        });
        if (!entry) throw new ApiError(409, "CHARACTER_RENAME_CHARACTER_CHANGED", "角色条目已变更，请重新预览。");
      }
    } catch (error) {
      const failures: unknown[] = [];
      for (const change of written.reverse()) {
        try { if (await readOptional(change.path) === change.after) await writeFileAtomic(change.path, change.before); }
        catch (failure) { failures.push(failure); }
      }
      if (newIndex !== undefined && index.indexRaw !== null) {
        try { if (await readOptional(index.indexPath) === newIndex) await writeFileAtomic(index.indexPath, index.indexRaw); }
        catch (failure) { failures.push(failure); }
      }
      await writeHistory(failures.length ? "rollback-incomplete" : "failed").catch(() => {});
      if (failures.length) throw new AggregateError([error, ...failures], "角色改名未完成；请用改名历史中的原稿检查恢复。");
      throw error;
    }
    // 备份在落盘前已完整保存；若仅最终状态标记写不进去，不误报正文或角色更新失败。
    await writeHistory("applied").catch(() => {});
    return {
      chapterNumbers: [...new Set(chosen.map((change) => change.chapterNumber))].sort((a, b) => a - b),
      chapterChanges: chosen.map((change) => ({
        chapterNumber: change.chapterNumber, path: change.relativePath, kind: "modified" as const,
        wordCount: chapterWordCount(change.after, countingMode),
      })),
      replacementCount: chosen.reduce((n, change) => n + change.count, 0), entry, historyId,
    };
  });
}
