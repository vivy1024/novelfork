/**
 * 章节便签旁批（页边细线批注）的纯数据层。
 *
 * 旁批随书存储：服务端按书按章落盘 `<书根>/story/annotations/chapter-NNNN.json`
 * （读写走 GET/PUT /api/books/:bookId/chapters/:n/annotations，见 use-chapter-annotations.ts），
 * 进工作区快照与版本记录，换浏览器、清缓存或改用 EXE 都不丢。旁批不参与叙事记忆结算。
 * 早期版本存在浏览器 localStorage（按书 + 章分键）；这里只保留读取与清除旧键，供一次性迁移使用。
 * 锚点存引文片段（quote）而非绝对偏移——正文每次编辑后由编辑器扩展按引文
 * 重新定位，和审稿意见波浪线同一套重新匹配思路。
 */

import {
  normalizeAnnotationList,
  type AnnotationKind,
  type ChapterAnnotation,
} from "../../engine/chapter-annotations/record";

export {
  annotationManuscriptId,
  normalizeAnnotationList,
  normalizeAnnotationRecord,
  type AnnotationKind,
  type ChapterAnnotation,
} from "../../engine/chapter-annotations/record";

const STORAGE_PREFIX = "novelfork:chapter-annotations:v1:";
const QUOTE_MAX_LENGTH = 60;

/** 旧版 localStorage 键（按书 + 章分键）。旁批只支持编号的章节；没有章号就没有稳定的锚点归属。 */
export function annotationScopeKey(bookId: string, chapterNumber: number): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(bookId)}:chapter:${chapterNumber}`;
}

/** 读取旧版存在浏览器里的旁批（只用于迁移进书目录）；坏 JSON / 非数组 / 坏条目都不炸。 */
export function loadLegacyChapterAnnotations(bookId: string, chapterNumber: number): readonly ChapterAnnotation[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(annotationScopeKey(bookId, chapterNumber));
    if (!raw) return [];
    return normalizeAnnotationList(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 迁移成功后删除旧键。 */
export function clearLegacyChapterAnnotations(bookId: string, chapterNumber: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(annotationScopeKey(bookId, chapterNumber));
  } catch {
    // localStorage 被禁：旧键删不掉也无妨，服务端已有数据时不会再次迁移。
  }
}

export interface AnnotationRecovery {
  readonly text: string;
  readonly discard: () => void;
}

// 仅供作者查看、复制，绝不作为 PUT 的输入。不同窗口的副本互不覆盖。
const memoryCopies = new Map<string, string>();

export class AnnotationRecoveryStore {
  private readonly prefix: string;
  private readonly instance = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  private readonly fallback: Map<string, string>;
  private currentKey: string | null = null;

  constructor(private readonly accountId: string | undefined, bookId: string, chapterNumber: number) {
    this.fallback = accountId ? memoryCopies : new Map();
    this.prefix = `novelfork:annotation-recovery:v1:${encodeURIComponent(accountId || this.instance)}:${encodeURIComponent(bookId)}:${chapterNumber}:`;
  }

  save(annotations: readonly ChapterAnnotation[], manuscriptId: string | null): boolean {
    const key = this.currentKey ??= `${this.prefix}${manuscriptId ?? "original"}:${this.instance}`;
    const text = JSON.stringify(annotations, null, 2);
    if (this.accountId) {
      try {
        window.localStorage.setItem(key, text);
        this.fallback.delete(key);
        return true;
      } catch { /* 无存储权限或配额不足时仍可手工复制。 */ }
    }
    this.fallback.set(key, text);
    return false;
  }

  clearCurrent(): void {
    if (!this.currentKey) return;
    this.fallback.delete(this.currentKey);
    try { window.localStorage.removeItem(this.currentKey); } catch { /* 副本不会自动写回书目录。 */ }
    this.currentKey = null;
  }

  snapshot(onDiscard: () => void, legacyKey?: string): AnnotationRecovery | null {
    const copies = new Map<string, string>();
    // 没有稿件身份的 v1 数据只提供人工取回，不迁到换过稿的章位。
    if (legacyKey) {
      try {
        const text = window.localStorage.getItem(legacyKey);
        if (text) copies.set(legacyKey, text);
      } catch { /* 浏览器未开放旧存储。 */ }
    }
    if (this.accountId) {
      try {
        const storage = window.localStorage;
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i);
          if (!key?.startsWith(this.prefix)) continue;
          const text = storage.getItem(key);
          if (text) copies.set(key, text);
        }
      } catch { /* 只展示当前页面的副本。 */ }
    }
    for (const [key, text] of this.fallback) if (key.startsWith(this.prefix)) copies.set(key, text);
    if (copies.size === 0) return null;
    return {
      text: [...copies.values()].join("\n\n"),
      discard: () => {
        // 作者只能放弃自己看过的版本，不能删掉另一窗口随后写入的内容。
        for (const [key, text] of copies) {
          if (this.fallback.get(key) === text) this.fallback.delete(key);
          try {
            if (window.localStorage.getItem(key) === text) window.localStorage.removeItem(key);
          } catch { /* 不可访问时保留副本。 */ }
        }
        onDiscard();
      },
    };
  }
}

/** 把选区文本截成适合做锚点的引文：压缩空白、截前 60 字。 */
export function normalizeQuote(selectedText: string): string {
  const compact = selectedText.replace(/\s+/g, " ").trim();
  return compact.length > QUOTE_MAX_LENGTH ? compact.slice(0, QUOTE_MAX_LENGTH) : compact;
}

export function createAnnotation(input: {
  readonly quote: string;
  readonly quoteOffset?: number;
  readonly kind: AnnotationKind;
  readonly text: string;
  readonly now?: string;
  readonly id?: string;
}): ChapterAnnotation {
  const now = input.now ?? new Date().toISOString();
  return {
    id: input.id ?? `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    quote: normalizeQuote(input.quote),
    ...(input.quoteOffset !== undefined ? { quoteOffset: input.quoteOffset } : {}),
    kind: input.kind,
    text: input.text,
    createdAt: now,
    updatedAt: now,
  };
}

export function upsertAnnotation(
  annotations: readonly ChapterAnnotation[],
  next: ChapterAnnotation,
): readonly ChapterAnnotation[] {
  const index = annotations.findIndex((item) => item.id === next.id);
  if (index === -1) return [...annotations, next];
  const copy = [...annotations];
  copy[index] = next;
  return copy;
}

export function removeAnnotation(
  annotations: readonly ChapterAnnotation[],
  id: string,
): readonly ChapterAnnotation[] {
  return annotations.filter((item) => item.id !== id);
}

/**
 * 保存冲突（别处先存了一版）时合并两边：按 id 取并集，同一条取 updatedAt 较新的一侧（相同取本地）。
 * 宁可让本地刚删的旁批在别处仍存在时留下，也不丢任何一侧新写的内容。
 */
export function mergeAnnotationsOnConflict(
  server: readonly ChapterAnnotation[],
  local: readonly ChapterAnnotation[],
): readonly ChapterAnnotation[] {
  const localById = new Map(local.map((item) => [item.id, item]));
  const merged = server.map((remote) => {
    const mine = localById.get(remote.id);
    if (!mine) return remote;
    return remote.updatedAt.localeCompare(mine.updatedAt) > 0 ? remote : mine;
  });
  const serverIds = new Set(server.map((item) => item.id));
  return [...merged, ...local.filter((item) => !serverIds.has(item.id))];
}

/** 侧栏与页边轨统一按引文锚点在正文中的先后排列。 */
export function sortAnnotationsByAnchor(
  annotations: readonly ChapterAnnotation[],
  anchorOffsetOf: (annotation: ChapterAnnotation) => number | null,
): readonly ChapterAnnotation[] {
  return [...annotations].sort((a, b) => {
    const oa = anchorOffsetOf(a);
    const ob = anchorOffsetOf(b);
    if (oa === null && ob === null) return a.createdAt.localeCompare(b.createdAt);
    if (oa === null) return 1;
    if (ob === null) return -1;
    return oa - ob;
  });
}

/** 「发给 AI 处理」送进修写输入框的消息模板。 */
export function buildAnnotationNarratorMessage(input: {
  readonly chapterNumber: number;
  readonly annotation: ChapterAnnotation;
}): string {
  const kindLabel = input.annotation.kind === "instruction" ? "就地指令" : "旁批便签";
  return [
    `【${kindLabel} · 第${input.chapterNumber}章】`,
    `锚点引文：「${input.annotation.quote}」`,
    `批注内容：${input.annotation.text}`,
    input.annotation.kind === "instruction"
      ? "请处理这条批注：涉及正文改动时先给局部修订候选，等我确认再落笔；改完回报这条批注的处理结果。"
      : "请阅读这条旁批并回应：如果它暗示了设定或剧情调整，先复述你的理解再行动。",
  ].join("\n");
}

export function buildBatchAnnotationNarratorMessage(
  chapterNumber: number,
  sorted: readonly ChapterAnnotation[],
): string {
  return [
    `请按以下旁批统一修改第 ${chapterNumber} 章，生成本章改稿候选。`,
    "只修改批注指向的位置；保留其余未批注段落原貌，包括措辞、标点与空行。引文找不到或无法唯一定位时，说明原因并跳过，不要猜。不要直接写入章节。",
    ...sorted.map((item, index) => `${index + 1}. 【原句摘录】${item.quote}\n   【修改批注】${item.text}`),
  ].join("\n");
}

export const ANNOTATION_KIND_LABELS: Record<AnnotationKind, string> = {
  note: "灵感随记",
  instruction: "给 AI 的就地指令",
};
