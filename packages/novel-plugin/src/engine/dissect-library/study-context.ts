import { randomUUID } from "node:crypto";
import { open, opendir } from "node:fs/promises";
import { z } from "zod";
import { focusedKnowledgeExcerpt } from "./knowledge-recall.js";
import {
  DISSECT_LIBRARY,
  DissectLibraryError,
  getDissectChapterPair,
  resolveConfinedDissectPath,
  requireDissectBook,
  resolveExistingBookLocation,
  saveDissectDocument,
} from "./dissect-library.js";

export const comparisonDimensions = ["opening", "pacing", "dialogue", "hooks"] as const;
type Dimension = typeof comparisonDimensions[number];
const dimensions = {
  opening: { label: "开篇切入", report: "开篇分析", terms: ["开篇", "开场", "开头", "起笔", "切入", "第一章", "黄金三章"] },
  pacing: { label: "推进与节奏", report: "骨架与节奏", terms: ["节奏", "推进", "快慢", "张弛", "节拍", "转场"] },
  dialogue: { label: "对白与叙述的配比", report: "节奏", terms: ["对白", "对话", "台词", "潜台词", "口吻", "言外之意"] },
  hooks: { label: "悬念与钩子", report: "情绪与钩子", terms: ["悬念", "钩子", "伏笔", "悬疑", "留扣", "章末", "断章"] },
} as const;

interface Selection {
  slug?: string;
  bookKind?: StudyBook["kind"];
  bookKinds?: readonly StudyBook["kind"][];
  ordinal?: number;
  action?: "read" | "compare";
  slugs?: readonly string[];
  chapterOrdinal?: number;
  focusDimension?: Dimension;
}

// 即时响应和会话历史共用一份取材摘要契约，不持久化模型输入或原文节选。
const comparisonSlug = z.string().min(1).max(120).regex(/^[^/\\\x00-\x1f]+$/u);
export const studyComparisonSchema = z.object({
  slugs: z.array(comparisonSlug).min(2).max(3),
  focusDimension: z.enum(comparisonDimensions).optional(),
  chapterOrdinal: z.number().int().positive().safe().optional(),
  samples: z.array(z.object({
    slug: comparisonSlug,
    kind: z.enum(["novel", "knowledge"]),
    title: z.string().min(1).max(240),
    metrics: z.object({
      words: z.number().int().nonnegative(), dialogueRatio: z.number().optional(),
      rhythmScore: z.number().optional(), hookCount: z.number().int().nonnegative().optional(),
    }).strict().optional(),
  }).strict()).min(2).max(3),
}).strict().refine(({ slugs, samples }) => samples.length === slugs.length && samples.every((sample, i) => sample.slug === slugs[i]));
export type StudyComparison = z.infer<typeof studyComparisonSchema>;
interface StudyContext {
  instruction: string;
  material?: string;
  comparison?: StudyComparison;
  save?: (reply: string) => Promise<string>;
}

type StudyBook = NonNullable<Awaited<ReturnType<typeof resolveExistingBookLocation>>>;

// 树接口还会遍历全部报告、查找原文。横评只枚举私有库一级目录，精读进度只看笔记名。
async function* entries(root: string, path: string) {
  try {
    const dir = await opendir(await resolveConfinedDissectPath(root, path));
    for await (const entry of dir) {
      if (!entry.isSymbolicLink()) yield entry;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function readReport(root: string, book: StudyBook, report: string, maxBytes = 8192) {
  const path = await resolveConfinedDissectPath(root, `${book.folder}/报告/${report}.md`);
  const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!file) return "";
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new DissectLibraryError("报告文件不可用，请检查来源。", 422);
    const buffer = new Uint8Array(Math.min(info.size, maxBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: bytesRead < info.size }).trim();
  } finally {
    await file.close();
  }
}

async function comparisonReport(root: string, book: StudyBook, focus?: typeof dimensions[Dimension]) {
  if (book.kind === "knowledge" && focus) {
    // 先在两份有界报告中匹配，再裁剪模型输入，避免漏掉第 2500 字以后的专项条目。
    const [essence, catalog] = await Promise.all([
      readReport(root, book, "本书精华", 128 * 1024),
      readReport(root, book, "方法论清单", 64 * 1024),
    ]);
    if (!essence && !catalog) return { title: "本书精华、方法论清单", excerpt: "" };
    const match = focusedKnowledgeExcerpt(essence, catalog, focus.terms);
    if (match) return { title: `${match.title} · ${focus.label}`, excerpt: match.excerpt };
    const source = essence ? "本书精华" : "方法论清单";
    return { title: `${source}（通用节选，未匹配专项条目）`, excerpt: (essence || catalog).slice(0, 2500) };
  }
  const title = book.kind === "knowledge" ? "本书精华" : focus?.report ?? "开篇分析";
  return { title, excerpt: (await readReport(root, book, title)).slice(0, 2500) };
}

// 兼容旧的无选书入口。书库中存在多个可能组合时不把未选中的报告发往模型。
async function defaultPair(root: string) {
  const slugs: string[] = [];
  for (const kind of ["小说", "知识书"]) {
    for await (const entry of entries(root, `${DISSECT_LIBRARY}/${kind}`)) {
      if (!entry.isDirectory() || slugs.includes(entry.name)) continue;
      if (!await resolveExistingBookLocation(root, entry.name)) continue;
      slugs.push(entry.name);
      if (slugs.length > 2) throw new DissectLibraryError("库内超过两本参考书，请明确选择要横评的两到三本书。", 422);
    }
  }
  if (slugs.length < 2) throw new DissectLibraryError("横评至少需要两本参考书，请先在个人拆书库建库。", 422);
  return slugs;
}

async function prepareComparison(root: string, selection: Selection, signal?: AbortSignal): Promise<StudyContext> {
  const { focusDimension, chapterOrdinal } = selection;
  const focus = focusDimension && dimensions[focusDimension];
  const slugs = selection.slugs ?? await defaultPair(root);
  const books: StudyBook[] = [];
  const samples: StudyComparison["samples"] = [];
  const material: string[] = [];
  const names: string[] = [];
  // 逐本取材，避免同时解码多本长篇；指定章节时不附带报告、其他章或历史对话。
  for (const [index, slug] of slugs.entries()) {
    signal?.throwIfAborted();
    const book = await requireDissectBook(root, slug, selection.bookKinds?.[index]);
    books.push(book);
    const { kind } = book;
    const name = slugs.indexOf(slug) === slugs.lastIndexOf(slug) ? slug : `${slug}（${kind === "novel" ? "小说" : "知识书"}）`;
    names.push(name);
    if (chapterOrdinal === undefined) {
      const { title, excerpt } = await comparisonReport(root, book, focus);
      if (!excerpt) throw new DissectLibraryError(`《${name}》缺少「${title}」报告，请先补齐报告或选择同章对照。`, 422);
      samples.push({ slug, kind, title });
      material.push(`《${name}》${title}节选：\n${excerpt}`);
      continue;
    }
    const label = `第${chapterOrdinal}${kind === "knowledge" ? "节" : "章"}`;
    if (chapterOrdinal > book.meta.totalChapters) throw new DissectLibraryError(`《${name}》没有${label}，请重选共同章序。`, 422);
    const pair = await getDissectChapterPair(root, slug, chapterOrdinal, kind);
    if (!pair.sourceText.trim() || !pair.metrics) throw new DissectLibraryError(`《${name}》缺少${label}原文，请检查来源。`, 422);
    const { words, dialogueRatio, rhythmScore, hooks } = pair.metrics;
    const metrics = kind === "knowledge" ? { words } : { words, dialogueRatio, rhythmScore, hookCount: hooks.length };
    const title = `${label} ${pair.title.slice(0, 180)}`;
    samples.push({ slug, kind, title, metrics });
    const text = pair.sourceText;
    const excerpt = text.length <= 3400 ? text : `${text.slice(0, 2000)}\n【中段省略】\n${text.slice(-1400)}`;
    material.push(`《${name}》${title}\n本地扫描指标（对白占比为小数）：${JSON.stringify(metrics)}\n原文：\n${excerpt}`);
  }
  const scope = [chapterOrdinal ? `章序 ${chapterOrdinal}` : "报告节选", focus?.label].filter(Boolean).join(" · ");
  return {
    instruction: `横向比较所给书目，范围：${scope}。按所给顺序逐书举证，区分扫描指标与推断。省略处不要猜测。总结差异、可迁移方法和适用边界。`,
    material: material.join("\n\n"),
    comparison: { slugs: [...slugs], focusDimension, chapterOrdinal, samples },
    save: note(root, DISSECT_LIBRARY, "横评", `横评：${names.join("、")}（${scope}）`, books, signal),
  };
}

async function lastRead(root: string, book: StudyBook): Promise<number> {
  let ordinal = 0;
  for await (const entry of entries(root, `${book.folder}/研究笔记`)) {
    if (!entry.isFile()) continue;
    const match = /^精读第(\d+)[章节]-[\da-f-]+\.md$/u.exec(entry.name);
    if (match) ordinal = Math.max(ordinal, Number(match[1]));
  }
  return ordinal;
}

// 每次生成另存一份，不覆盖逐章拆解、作者手改的笔记，也不冒充通过逐段校验的精读记录。
function note(root: string, folder: string, name: string, heading: string, books: StudyBook[], signal?: AbortSignal) {
  return async (reply: string) => {
    const path = `${folder}/研究笔记/${name}-${randomUUID()}.md`;
    await saveDissectDocument(root, path, `# ${heading}\n\n${reply}\n`, async () => {
      for (const book of books) {
        const current = await resolveExistingBookLocation(root, book.meta.bookTitle, book.kind);
        if (!current || current.folder !== book.folder || current.meta.sourceHash !== book.meta.sourceHash
          || current.meta.splitPattern !== book.meta.splitPattern || current.meta.totalChapters !== book.meta.totalChapters) {
          throw new DissectLibraryError("生成期间参考书已变动，未保存笔记。请刷新后重试。", 409);
        }
      }
      signal?.throwIfAborted();
    });
    return path;
  };
}

export async function prepareStudyContext(root: string, selection: Selection, signal?: AbortSignal): Promise<StudyContext> {
  signal?.throwIfAborted();
  const { slug, action, ordinal } = selection;
  if (action === "compare") return prepareComparison(root, selection, signal);
  if (!slug) {
    if (action || ordinal) throw new DissectLibraryError("请先选择要精读的参考书。");
    return { instruction: "本次为独立写作咨询，没有附带书库材料。" };
  }
  const book = await requireDissectBook(root, slug, selection.bookKind);
  const reading = action === "read";
  const number = ordinal ?? Math.max(1, await lastRead(root, book) + (reading ? 1 : 0));
  if (number > book.meta.totalChapters) throw new DissectLibraryError("没有这一章或已读到末章，请重新选章。", 404);
  const pair = await getDissectChapterPair(root, slug, number, book.kind);
  if (!pair.sourceText.trim()) throw new DissectLibraryError("没有找到本章原文，请检查建库来源。", 422);
  const label = `第${number}${book.kind === "knowledge" ? "节" : "章"}`;
  const heading = `《${slug}》${label} ${pair.title.slice(0, 200)}`;
  const source = pair.sourceText.length <= 12_000 ? pair.sourceText
    : `${pair.sourceText.slice(0, 8000)}\n【篇幅较长，中段省略】\n${pair.sourceText.slice(-4000)}`;
  return {
    instruction: reading
      ? "精读指定章节，标明书名和章号。用短引文定位关键句，分析它如何改变读者预期、结构和节奏，提炼一条可练习的方法。材料省略处不要猜测。"
      : "结合本次所附章节回答问题，区分原文、已有分析和自己的判断。",
    material: `${heading}\n原文：\n${source}\n已有分析节选：\n${pair.analysisContent.slice(0, 1800)}`,
    ...(reading ? { save: note(root, book.folder, `精读${label}`, heading, [book], signal) } : {}),
  };
}
