import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { getJingweiCategoryAliases } from "../jingwei/category-compat.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { chapterWordCount, listChapterFiles } from "../writing-resource/chapter-layout.js";

export interface ChapterRippleBlueprint {
  readonly chapterNumber: number;
  readonly title: string;
  readonly blueprintSummary: string;
  readonly sharedEntities: readonly string[];
}

export interface ChapterRipplePreview {
  readonly affectedBlueprints: readonly ChapterRippleBlueprint[];
  readonly writtenLaterChaptersCount: number;
}

interface Blueprint {
  readonly chapterNumber: number;
  readonly title: string;
  readonly text: string;
  readonly entities?: readonly string[];
}

const CHAPTER_HEADING = /^第\s*(\d+)\s*章\s*[:：、.\-—]?\s*(.*)$/u;
const WORDS = new Intl.Segmenter("zh", { granularity: "word" });
const GENERIC_WORDS = new Set(["然后", "继续", "计划", "事件", "线索", "人物", "终于", "突然", "秘密", "发现", "宝物", "这个", "已经", "他们", "自己", "时候", "最后", "知道", "地方", "故事", "想起", "进入", "再次", "主角", "章节", "展开", "需要", "一个", "没有", "cannot", "after", "chapter", "later", "about", "these", "where", "there"]);

function fragments(text: string): Set<string> {
  return new Set(text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "")
    .replace(/^\s*#+[^\n]*$/gmu, "")
    .split(/[。！？!?；;\r\n]+|\.(?=\s|$)/u)
    .map((sentence) => sentence.replace(/\s+/gu, " ").trim())
    .filter(Boolean));
}

function keywords(text: string): Set<string> {
  const words = new Set<string>();
  let previousHan = "";
  for (const { segment, isWordLike } of WORDS.segment(text)) {
    const word = segment.toLowerCase();
    if (isWordLike && /^(?:\p{Script=Han}{2,}|[a-z][a-z0-9]{3,})$/iu.test(word) && !GENERIC_WORDS.has(word)) words.add(word);
    if (isWordLike && /^\p{Script=Han}$/u.test(word)) {
      // 词典可能将书内专名切为单字（如「铜 / 镜」），只补相邻单字对。
      if (previousHan && !GENERIC_WORDS.has(previousHan + word)) words.add(previousHan + word);
      previousHan = word;
    } else previousHan = "";
  }
  return words;
}

function includesName(text: string, name: string): boolean {
  if (/^\p{Script=Han}+$/u.test(name)) return text.includes(name);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "iu").test(text);
}

/** 纯规则：只比较有实质改动的句子，后文同一个章号最多计一次。 */
export function calculateChapterEditRipple(input: {
  readonly editedChapter: number;
  readonly previousText: string;
  readonly updatedText: string;
  readonly blueprints: readonly Blueprint[];
  readonly writtenChapters: ReadonlyMap<number, string>;
  readonly knownEntities?: readonly string[];
}): ChapterRipplePreview {
  const prior = fragments(input.previousText);
  const updated = fragments(input.updatedText);
  const changed = [...[...prior].filter((line) => !updated.has(line)), ...[...updated].filter((line) => !prior.has(line))].join("\n");
  if (!changed) return { affectedBlueprints: [], writtenLaterChaptersCount: 0 };

  const knownNames = [...new Set(input.knownEntities ?? [])].map((name) => name.trim())
    .filter((name) => name.length > 1 && includesName(changed, name));
  const changedWords = keywords(changed);
  const shared = (text: string, entities: readonly string[] = []) => {
    const names = [...new Set([...knownNames.filter((name) => includesName(text, name)), ...entities.filter((name) => name.length > 1 && includesName(changed, name))])];
    const words = [...keywords(text)].filter((word) => changedWords.has(word) && !names.some((name) => name.toLowerCase().includes(word)));
    return [...names, ...words].slice(0, 8);
  };

  const affected = new Map<number, ChapterRippleBlueprint>();
  for (const blueprint of input.blueprints) {
    if (blueprint.chapterNumber <= input.editedChapter || input.writtenChapters.has(blueprint.chapterNumber)) continue;
    const sharedEntities = shared(`${blueprint.title}\n${blueprint.text}`, blueprint.entities);
    if (sharedEntities.length === 0) continue;
    const earlier = affected.get(blueprint.chapterNumber);
    affected.set(blueprint.chapterNumber, {
      chapterNumber: blueprint.chapterNumber,
      title: earlier?.title ?? blueprint.title,
      blueprintSummary: earlier?.blueprintSummary || blueprint.text.trim().replace(/\s+/gu, " ").slice(0, 240),
      sharedEntities: [...new Set([...(earlier?.sharedEntities ?? []), ...sharedEntities])].slice(0, 8),
    });
  }
  return {
    affectedBlueprints: [...affected.values()].sort((a, b) => a.chapterNumber - b.chapterNumber),
    writtenLaterChaptersCount: [...input.writtenChapters].filter(([chapter, text]) =>
      chapter > input.editedChapter && shared([...fragments(text)].join("\n")).length > 0).length,
  };
}

/** 卷纲/总纲的章节小节；不把仅有分卷起止范围视为逐章规划。 */
function markdownBlueprints(markdown: string): Blueprint[] {
  const result: Blueprint[] = [];
  let current: { chapterNumber: number; title: string; lines: string[] } | undefined;
  const flush = () => {
    if (current) result.push({ ...current, text: current.lines.join("\n") });
    current = undefined;
  };
  for (const line of markdown.split(/\r?\n/u)) {
    const title = line.trim().replace(/^(?:#{1,6}\s+|[-*]\s+)?(?:\*\*)?/u, "");
    const match = CHAPTER_HEADING.exec(title);
    if (match) {
      flush();
      const chapterNumber = Number(match[1]);
      if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) continue;
      const heading = (match[2] ?? "").replace(/\*\*/gu, "").trim();
      if (/^(?:[~～—–-]|至\s*第?\s*\d)/u.test(heading)) continue;
      current = { chapterNumber, title: heading || `第 ${chapterNumber} 章`, lines: [] };
    } else if (/^\s*#{1,2}\s/u.test(line)) flush();
    else current?.lines.push(line);
  }
  flush();
  return result;
}

async function storedBlueprints(storage: StorageDatabase, bookId: string, editedChapter: number) {
  const hasTable = (name: string) => Boolean(storage.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const entries = hasTable("story_jingwei_entry")
    ? (await createStoryJingweiEntryRepository(storage).listByBook(bookId)).filter((entry) => entry.lifecycle === "active")
    : [];
  const outlines = new Set(getJingweiCategoryAliases("outline"));
  const entities = new Map(entries.filter((entry) => !outlines.has(entry.category)).map((entry) => [entry.id, entry.title]));
  const blueprints: Blueprint[] = [];
  const knownEntities = entries.filter((entry) => ["characters", "locations", "items", "foreshadowing", "storylines"].includes(entry.category))
    .flatMap((entry) => [entry.title, ...entry.aliases]);
  for (const entry of entries.filter((entry) => outlines.has(entry.category))) {
    const chapter = Number(CHAPTER_HEADING.exec(entry.title.trim())?.[1] ?? entry.fields.chapter ?? entry.fields.chapterNumber);
    if (Number.isSafeInteger(chapter) && chapter > 0) {
      const details = [entry.summaryMd, entry.summaryL0, entry.contentMd, entry.fields.summary, entry.fields.goal]
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
      blueprints.push({ chapterNumber: chapter, title: entry.title, text: [...new Set(details)].join("\n"), entities: entry.relatedEntryIds.flatMap((id) => entities.get(id) ?? []) });
    } else {
      blueprints.push(...markdownBlueprints(entry.contentMd));
    }
  }
  // 不走会确保/迁移 schema 的 listScenes；预览必须只有 SELECT。
  if (hasTable("narrative_scene")) {
    const columns = storage.sqlite.prepare("SELECT name FROM pragma_table_info('narrative_scene')").all();
    const characters = columns.some((column) => (column as { name: string }).name === "characters_json")
      ? "characters_json" : "'[]' AS characters_json";
    const scenes = storage.sqlite.prepare(`SELECT chapter_number, title, summary, conflict, outcome, ${characters}
      FROM narrative_scene WHERE book_id = ? AND chapter_number > ? AND status <> 'rejected'
      AND source IN ('workflow', 'manual') ORDER BY chapter_number, ordinal`).all(bookId, editedChapter) as unknown as {
      chapter_number: number; title: string; summary: string; conflict: string; outcome: string; characters_json: string;
    }[];
    for (const scene of scenes) {
      let characters: string[] = [];
      try {
        const raw: unknown = JSON.parse(scene.characters_json);
        if (Array.isArray(raw)) characters = raw.filter((value): value is string => typeof value === "string").map((name) => entities.get(name) ?? name);
      } catch { /* 旧行可能没有可解码的角色信息。 */ }
      blueprints.push({ chapterNumber: scene.chapter_number, title: scene.title, text: [scene.summary, scene.conflict, scene.outcome].filter(Boolean).join("\n"), entities: characters });
    }
  }
  return { blueprints, knownEntities, hasVolumeOutline: entries.some((entry) => outlines.has(entry.category) && Array.isArray(entry.fields.volumes)) };
}

/** 读书根正文与已存章纲；不保存正文、重建索引、迁移旧卷纲或写入数据库。 */
export async function previewChapterEditRipple(params: {
  readonly bookRoot: string;
  readonly editedChapter: number;
  readonly previousText?: string;
  readonly updatedText: string;
  readonly bookId?: string;
  readonly storage?: StorageDatabase;
}): Promise<ChapterRipplePreview> {
  const { bookRoot, bookId, storage, editedChapter, updatedText } = params;
  const files = (await listChapterFiles(bookRoot)).filter((file) => file.number >= editedChapter);
  const readChapter = (relativePath: string) => readFile(join(bookRoot, relativePath), "utf8");
  const editedFile = files.find((file) => file.number === editedChapter);
  const previousText = params.previousText ?? (editedFile ? await readChapter(editedFile.relativePath) : "");
  if (previousText === updatedText) return { affectedBlueprints: [], writtenLaterChaptersCount: 0 };
  const writtenChapters = new Map<number, string>();
  const laterFiles = files.filter((file) => file.number > editedChapter);
  for (let index = 0; index < laterFiles.length; index += 16) {
    const batch = await Promise.all(laterFiles.slice(index, index + 16).map(async (file) => ({
      number: file.number, text: await readChapter(file.relativePath),
    })));
    for (const { number, text } of batch) {
      if (chapterWordCount(text) > 0) writtenChapters.set(number, `${writtenChapters.get(number) ?? ""}\n${text}`);
    }
  }
  const stored = storage && bookId ? await storedBlueprints(storage, bookId, editedChapter) : undefined;
  const blueprints = stored?.blueprints ?? [];
  if (!stored?.hasVolumeOutline) {
    const legacy = await readFile(join(bookRoot, "story", "volume_outline.md"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    blueprints.push(...markdownBlueprints(legacy));
  }
  return calculateChapterEditRipple({ editedChapter, previousText, updatedText, blueprints, writtenChapters, knownEntities: stored?.knownEntities ?? [] });
}
