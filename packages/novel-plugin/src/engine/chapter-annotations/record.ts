/**
 * 章节旁批（稿纸页边便签）的记录格式与清洗规则。
 *
 * 前后端共用一份：前端数据层（pages/writing-workbench/chapter-annotations.ts）与服务端存储
 * （./store.ts）都从这里取类型和清洗函数，不各写一套。本文件不得引入任何 node 内置模块。
 *
 * 落盘格式（每章一个文件，见 store.ts）：
 * `{ "version": 1, "chapterNumber": 3, "annotations": [ChapterAnnotation, ...] }`
 */

export type AnnotationKind = "note" | "instruction";

export interface ChapterAnnotation {
  readonly id: string;
  /** 锚定的正文片段（前 60 字足够重新定位，且不把小批注拖成长文拷贝）。 */
  readonly quote: string;
  /** 创建时引文在正文中的字符偏移；重新打开章节时优先按引文重锚。 */
  readonly quoteOffset?: number;
  readonly kind: AnnotationKind;
  readonly text: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 「发给 AI 处理」成功后标记，避免重复发送，也让作者知道哪条已交办。 */
  readonly sentAt?: string;
  /** 由作者确认解决；与已经派给叙述者处理不同。 */
  readonly resolvedAt?: string;
}

/** 旁批文件的格式版本。 */
export const CHAPTER_ANNOTATIONS_FILE_VERSION = 1;
/** 旁批文件不存在时的修订号（乐观并发的基准）。 */
export const CHAPTER_ANNOTATIONS_MISSING_REVISION = "missing";

/** 换稿后的修订号为「稿件身份:旁批内容版本」；未换稿的旧书仍是裸哈希或 missing。 */
export function annotationManuscriptId(revision: string): string | null {
  const separator = revision.indexOf(":");
  return separator < 0 ? null : revision.slice(0, separator);
}

/** 单章旁批条数上限：便签不是正文副本，超过这个数多半是数据出了问题。 */
export const MAX_CHAPTER_ANNOTATIONS = 500;

function cleanKind(value: unknown): AnnotationKind {
  return value === "instruction" ? "instruction" : "note";
}

function cleanTimestamp(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : new Date(0).toISOString();
}

/**
 * 把一条持久化记录清洗成合法旁批；id/quote/text 缺失或类型不对时判死返回 null。
 * kind 非法降级为 note（早期版本没有类型字段），时间戳缺失给纪元值，
 * 坏的一条只丢那一条，不拖垮整章便签。
 */
export function normalizeAnnotationRecord(raw: unknown): ChapterAnnotation | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) return null;
  if (typeof record.quote !== "string") return null;
  if (typeof record.text !== "string") return null;
  return {
    id: record.id,
    quote: record.quote,
    ...(typeof record.quoteOffset === "number" && Number.isFinite(record.quoteOffset) ? { quoteOffset: record.quoteOffset } : {}),
    kind: cleanKind(record.kind),
    text: record.text,
    createdAt: cleanTimestamp(record.createdAt),
    updatedAt: cleanTimestamp(record.updatedAt),
    ...(typeof record.sentAt === "string" && record.sentAt.trim() ? { sentAt: record.sentAt } : {}),
    ...(typeof record.resolvedAt === "string" && record.resolvedAt.trim() ? { resolvedAt: record.resolvedAt } : {}),
  };
}

/** 清洗整组旁批：非数组视为空；坏条目逐条剔除；同 id 重复时保留第一条。 */
export function normalizeAnnotationList(raw: unknown): ChapterAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: ChapterAnnotation[] = [];
  for (const item of raw) {
    const annotation = normalizeAnnotationRecord(item);
    if (!annotation || seen.has(annotation.id)) continue;
    seen.add(annotation.id);
    result.push(annotation);
  }
  return result;
}
