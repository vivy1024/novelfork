/**
 * 章节旁批随书存储：每章一个 JSON 文件，`<书根>/story/annotations/chapter-NNNN.json`
 * （命名沿用 story/style-vault/ 的每章文件约定）。
 *
 * - 旁批跟着书目录走：进工作区快照与 Git 版本记录、随项目档案导出（落在「正文」模块），换设备不丢。
 * - 读取零写入：文件不存在就返回空列表，不建文件也不建目录。
 * - 保存是整章覆盖：带上读取时拿到的 revision 做乐观并发，与磁盘不一致时拒绝（409），不覆盖别处的改动。
 *   revision 是文件内容的 sha256 前 16 位，文件不存在记为 "missing"。
 * - 原子写（tmp + fsync + rename）；清空整章旁批时删掉文件，书目录里不留空壳。
 * - 路径只由正整数章号拼出，并经 realpath 校验真实落点仍在书根内（挡住指向书外的目录联接 / 符号链接）。
 */

import { createHash } from "node:crypto";
import { copyFile, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";

import { writeFileAtomic } from "../writing-resource/atomic-write.js";
import { withChapterIndexLock } from "../writing-resource/chapter-index-lock.js";
import { listChapterFiles } from "../writing-resource/chapter-layout.js";
import { resolveChapterFile } from "../writing-resource/chapter-path-guard.js";
import {
  CHAPTER_ANNOTATIONS_FILE_VERSION,
  CHAPTER_ANNOTATIONS_MISSING_REVISION,
  MAX_CHAPTER_ANNOTATIONS,
  normalizeAnnotationList,
  type ChapterAnnotation,
} from "./record.js";

/** 相对书根的旁批目录（用 `/` 分隔，交给路径守卫逐段校验）。 */
export const CHAPTER_ANNOTATIONS_RELATIVE_DIR = "story/annotations";

export function chapterAnnotationsFileName(chapterNumber: number): string {
  return `chapter-${String(chapterNumber).padStart(4, "0")}.json`;
}

export function chapterAnnotationsRelativePath(chapterNumber: number): string {
  return `${CHAPTER_ANNOTATIONS_RELATIVE_DIR}/${chapterAnnotationsFileName(chapterNumber)}`;
}

export interface ChapterAnnotationsExplanation {
  readonly whatHappened: string;
  readonly whyItMatters: string;
  readonly suggestedAction: string;
}

export type ChapterAnnotationsErrorCode =
  | "CHAPTER_ANNOTATIONS_INVALID_CHAPTER"
  | "CHAPTER_ANNOTATIONS_INVALID_BODY"
  | "CHAPTER_ANNOTATIONS_TOO_MANY"
  | "CHAPTER_ANNOTATIONS_PATH_OUTSIDE_BOOK"
  | "CHAPTER_ANNOTATIONS_REVISION_CONFLICT"
  | "CHAPTER_ANNOTATIONS_CHAPTER_MISSING"
  | "CHAPTER_ANNOTATIONS_UNREADABLE";

/** 旁批读写被拒绝。路由按 statusCode 返回，并原样带上 explanation。 */
export class ChapterAnnotationsError extends Error {
  constructor(
    readonly code: ChapterAnnotationsErrorCode,
    readonly statusCode: 400 | 403 | 409 | 422 | 503,
    readonly explanation: ChapterAnnotationsExplanation,
    readonly details: { readonly currentRevision?: string } = {},
  ) {
    super(explanation.whatHappened);
    this.name = "ChapterAnnotationsError";
  }
}

/** 章号只认十进制正整数（不接受 `03`、`3.0`、`1e3`、负数与任何路径片段）。 */
export function parseAnnotationChapterNumber(raw: string | undefined): number {
  const value = typeof raw === "string" && /^[1-9]\d{0,8}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_INVALID_CHAPTER", 400, {
      whatHappened: `章号 ${JSON.stringify(raw ?? "")} 不是正整数，旁批没有读写任何文件。`,
      whyItMatters: "旁批按章号存进书目录，章号不合法就无法确定落点，也可能被用来拼出书外路径。",
      suggestedAction: "从章节列表重新打开这一章；问题持续时刷新页面。",
    });
  }
  return value;
}

/** 内容 revision：文件内容的 sha256 前 16 位；文件不存在记为 "missing"。 */
export function chapterAnnotationsRevision(content: string | null): string {
  return content === null
    ? CHAPTER_ANNOTATIONS_MISSING_REVISION
    : createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

function resolveAnnotationsPath(bookRoot: string, chapterNumber: number): string {
  const resolved = resolveChapterFile(resolve(bookRoot), chapterAnnotationsRelativePath(chapterNumber));
  if (!resolved) {
    throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_PATH_OUTSIDE_BOOK", 403, {
      whatHappened: `第 ${chapterNumber} 章旁批文件的真实位置不在书目录内（${CHAPTER_ANNOTATIONS_RELATIVE_DIR} 可能是指向书外的链接），已拒绝读写。`,
      whyItMatters: "旁批只能存在书目录里；跟随链接写到书外会把数据落到不受这本书管理的位置。",
      suggestedAction: `检查书目录下的 story 与 ${CHAPTER_ANNOTATIONS_RELATIVE_DIR} 是否为链接或目录联接，改成普通文件夹后重试。`,
    });
  }
  return resolved;
}

async function readRaw(path: string, chapterNumber: number): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_UNREADABLE", 503, {
      whatHappened: `读取第 ${chapterNumber} 章旁批失败（${error instanceof Error ? error.message : String(error)}），没有改动任何文件。`,
      whyItMatters: "读不到当前内容就无法确认别处是否改过；直接写入可能覆盖别处刚保存的旁批。",
      suggestedAction: "多半是文件被同步盘、杀毒软件或编辑器临时占用，稍后重试即可。",
    });
  }
}

interface ParsedAnnotationsFile {
  readonly annotations: ChapterAnnotation[];
  /** 整个文件解析失败（不是合法 JSON，或结构不认识）。 */
  readonly unreadable: boolean;
}

function parseAnnotationsFile(raw: string): ParsedAnnotationsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { annotations: [], unreadable: true };
  }
  // 兼容裸数组（手工整理或早期导出）；正式格式是带 version 的对象。
  if (Array.isArray(parsed)) return { annotations: normalizeAnnotationList(parsed), unreadable: false };
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { annotations?: unknown }).annotations)) {
    return { annotations: normalizeAnnotationList((parsed as { annotations: unknown }).annotations), unreadable: false };
  }
  return { annotations: [], unreadable: true };
}

export interface ChapterAnnotationsSnapshot {
  readonly chapterNumber: number;
  readonly version: number;
  readonly annotations: readonly ChapterAnnotation[];
  readonly revision: string;
  /** 文件存在但整份读不懂时给出；下一次保存会先把原文件留底再覆盖。 */
  readonly warning?: { readonly code: "CHAPTER_ANNOTATIONS_UNREADABLE"; readonly explanation: ChapterAnnotationsExplanation };
}

function unreadableWarning(chapterNumber: number): NonNullable<ChapterAnnotationsSnapshot["warning"]> {
  return {
    code: "CHAPTER_ANNOTATIONS_UNREADABLE",
    explanation: {
      whatHappened: `第 ${chapterNumber} 章的旁批文件 ${chapterAnnotationsRelativePath(chapterNumber)} 无法解析，这一章暂时显示为没有旁批。`,
      whyItMatters: "文件可能被外部编辑器改坏；里面的旁批现在读不出来。",
      suggestedAction: "可以从版本记录找回旧版；在这一章新加或改动旁批时，原文件会先另存为 .corrupt- 备份再写新内容。",
    },
  };
}

/** 读取一章旁批。零写入：文件不存在返回空列表，不创建文件或目录。 */
export async function readChapterAnnotations(bookRoot: string, chapterNumber: number): Promise<ChapterAnnotationsSnapshot> {
  const path = resolveAnnotationsPath(bookRoot, chapterNumber);
  const raw = await readRaw(path, chapterNumber);
  const revision = chapterAnnotationsRevision(raw);
  if (raw === null) return { chapterNumber, version: CHAPTER_ANNOTATIONS_FILE_VERSION, annotations: [], revision };
  const parsed = parseAnnotationsFile(raw);
  return {
    chapterNumber,
    version: CHAPTER_ANNOTATIONS_FILE_VERSION,
    annotations: parsed.annotations,
    revision,
    ...(parsed.unreadable ? { warning: unreadableWarning(chapterNumber) } : {}),
  };
}

function serializeAnnotationsFile(chapterNumber: number, annotations: readonly ChapterAnnotation[]): string {
  return `${JSON.stringify({ version: CHAPTER_ANNOTATIONS_FILE_VERSION, chapterNumber, annotations }, null, 2)}\n`;
}

/**
 * 整章覆盖保存旁批。
 *
 * - baseRevision 必须等于磁盘当前内容的 revision，否则说明别处（另一个窗口、另一台设备经同步盘、
 *   外部编辑器）改过，整次拒绝（409，带 currentRevision），不覆盖。
 * - 坏条目逐条剔除后落盘；清空时删除文件。
 * - 内容与磁盘逐字相同时不重写，避免无意义地改动文件时间与版本记录。
 */
export async function saveChapterAnnotations(
  bookRoot: string,
  chapterNumber: number,
  input: { readonly annotations: readonly unknown[]; readonly baseRevision: string },
): Promise<ChapterAnnotationsSnapshot> {
  const annotations = normalizeAnnotationList(input.annotations);
  if (annotations.length > MAX_CHAPTER_ANNOTATIONS) {
    throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_TOO_MANY", 422, {
      whatHappened: `第 ${chapterNumber} 章要保存 ${annotations.length} 条旁批，超过单章上限 ${MAX_CHAPTER_ANNOTATIONS} 条，本次没有保存。`,
      whyItMatters: "旁批是页边便签，条数异常多通常意味着重复提交或数据出错，整章覆盖会把问题写进书目录。",
      suggestedAction: "删掉已处理或重复的旁批后再保存；确实需要更多时把内容整理进经纬或章节笔记。",
    });
  }
  return withChapterIndexLock(bookRoot, async () => {
    const path = resolveAnnotationsPath(bookRoot, chapterNumber);
    // 章号仍对应活稿才能保存。回收完成后，迟到的首次保存也不能重建孤立旁批。
    if (!(await listChapterFiles(bookRoot)).some((file) => file.number === chapterNumber)) {
      throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_CHAPTER_MISSING", 409, {
        whatHappened: `第 ${chapterNumber} 章正文不在章节目录中，本次未保存旁批。`,
        whyItMatters: "旁批需要关联活跃正文；回收后继续写入会留下孤立旁批。",
        suggestedAction: "刷新章节目录；如果章节已移入回收站，请先恢复正文。",
      });
    }
    const raw = await readRaw(path, chapterNumber);
    const currentRevision = chapterAnnotationsRevision(raw);
    if (input.baseRevision !== currentRevision) {
      throw new ChapterAnnotationsError("CHAPTER_ANNOTATIONS_REVISION_CONFLICT", 409, {
        whatHappened: `第 ${chapterNumber} 章的旁批在你打开之后被别处改过，本次保存没有覆盖。`,
        whyItMatters: "直接覆盖会丢掉另一个窗口、另一台设备或外部编辑器刚保存的旁批。",
        suggestedAction: "重新读取最新旁批，合并你的改动后再保存（写作台会自动完成这一步）。",
      }, { currentRevision });
    }

    if (raw !== null && parseAnnotationsFile(raw).unreadable) {
      // 读不懂的原文件先留底再覆盖：作者还能从备份或版本记录里找回。
      const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
      await copyFile(path, `${path}.corrupt-${stamp}`);
    }

    if (annotations.length === 0) {
      if (raw !== null) {
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      return {
        chapterNumber,
        version: CHAPTER_ANNOTATIONS_FILE_VERSION,
        annotations: [],
        revision: CHAPTER_ANNOTATIONS_MISSING_REVISION,
      };
    }

    const content = serializeAnnotationsFile(chapterNumber, annotations);
    if (content !== raw) await writeFileAtomic(path, content);
    return {
      chapterNumber,
      version: CHAPTER_ANNOTATIONS_FILE_VERSION,
      annotations,
      revision: chapterAnnotationsRevision(content),
    };
  });
}
