/**
 * 章节旁批的读写同步：数据随书存进 `<书根>/story/annotations/chapter-NNNN.json`。
 *
 * - 打开章节时 GET 一次；改动先更新界面，再防抖（ANNOTATION_SAVE_DEBOUNCE_MS）整章 PUT 写回，
 *   带上次拿到的 revision 做乐观并发。
 * - 只有同稿的旁批版本冲突才按 id 合并并重试。换稿或回收时停止同步，另存可复制副本。
 * - 一次性迁移：服务端这一章为空、而浏览器 localStorage 里还有旧旁批时，把旧旁批 PUT 上去；
 *   成功后删掉旧键，失败保留旧键，下次打开再试。
 * - 换章、卸载、页面隐藏（pagehide）时立即写回尚未保存的改动。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { ApiRequestError, fetchJson } from "@/hooks/use-api";

import {
  AnnotationRecoveryStore,
  annotationManuscriptId,
  annotationScopeKey,
  type AnnotationRecovery,
  clearLegacyChapterAnnotations,
  loadLegacyChapterAnnotations,
  mergeAnnotationsOnConflict,
  normalizeAnnotationList,
  type ChapterAnnotation,
} from "./chapter-annotations";

/** 改动后多久写回书目录。 */
export const ANNOTATION_SAVE_DEBOUNCE_MS = 600;
const MAX_CONFLICT_RETRIES = 2;

export interface ChapterAnnotationsServerSnapshot {
  readonly annotations: readonly ChapterAnnotation[];
  readonly revision: string;
  /** 服务端读到坏文件时的说明（whatHappened）。 */
  readonly warning?: string;
}

export function chapterAnnotationsApiPath(bookId: string, chapterNumber: number): string {
  return `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterNumber}/annotations`;
}

function toSnapshot(data: unknown): ChapterAnnotationsServerSnapshot {
  const record = (data && typeof data === "object" ? data : {}) as {
    annotations?: unknown;
    revision?: unknown;
    warning?: { explanation?: { whatHappened?: unknown } };
  };
  if (typeof record.revision !== "string" || !record.revision) throw new Error("旁批接口返回缺少 revision");
  const warning = record.warning?.explanation?.whatHappened;
  return {
    annotations: normalizeAnnotationList(record.annotations),
    revision: record.revision,
    ...(typeof warning === "string" && warning ? { warning } : {}),
  };
}

export async function fetchChapterAnnotations(bookId: string, chapterNumber: number): Promise<ChapterAnnotationsServerSnapshot> {
  return toSnapshot(await fetchJson<unknown>(chapterAnnotationsApiPath(bookId, chapterNumber)));
}

export async function putChapterAnnotations(
  bookId: string,
  chapterNumber: number,
  annotations: readonly ChapterAnnotation[],
  revision: string,
  options: { readonly keepalive?: boolean } = {},
): Promise<ChapterAnnotationsServerSnapshot> {
  return toSnapshot(await fetchJson<unknown>(chapterAnnotationsApiPath(bookId, chapterNumber), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ annotations, revision }),
    ...(options.keepalive ? { keepalive: true } : {}),
  }));
}

function describeError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

interface SyncListener {
  readonly onAnnotations: (next: readonly ChapterAnnotation[]) => void;
  readonly onNotice: (message: string | null) => void;
  readonly onRecovery?: (copy: AnnotationRecovery | null) => void;
}

/** 一本书一章的同步状态。换章即换一个实例；旧实例卸下后仍会把未保存的改动写完。 */
export class ChapterAnnotationSync {
  private latest: readonly ChapterAnnotation[] = [];
  /** 上次从服务端拿到的修订号；未成功读取前为 null。 */
  private revision: string | null = null;
  private loaded = false;
  private loading = false;
  private saving = false;
  /** latest 里有尚未写回书目录的改动。 */
  private dirty = false;
  /** latest 来自浏览器旧旁批、尚未迁移成功。 */
  private legacyPending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private stopped = false;
  private readonly recovery: AnnotationRecoveryStore;

  constructor(
    readonly bookId: string,
    readonly chapterNumber: number,
    private readonly listener: SyncListener,
    accountId?: string,
    private readonly openedManuscriptId?: string | null,
  ) {
    this.recovery = new AnnotationRecoveryStore(accountId, bookId, chapterNumber);
  }

  private showRecovery(): void {
    if (this.disposed) return;
    const legacyKey = this.stopped || (this.revision && annotationManuscriptId(this.revision))
      ? annotationScopeKey(this.bookId, this.chapterNumber) : undefined;
    this.listener.onRecovery?.(this.recovery.snapshot(() => {
      if (this.stopped) {
        this.apply([]);
        this.notice("请重新打开正文后再编辑旁批。");
      }
      this.showRecovery();
    }, legacyKey));
  }

  private keepCopy(): boolean {
    const id = this.revision ? annotationManuscriptId(this.revision) : this.openedManuscriptId ?? null;
    return this.recovery.save(this.latest, id);
  }

  private stopSync(message: string): void {
    this.stopped = true;
    const retained = this.dirty || this.legacyPending;
    this.dirty = false;
    this.legacyPending = false;
    const stored = retained && this.keepCopy();
    this.showRecovery();
    this.notice(!retained ? message : `${message} ${stored ? "未写入的旁批已在本机留底，可复制后手动恢复。" : "请在离开页面前复制未写入的旁批。"}`);
  }

  private apply(next: readonly ChapterAnnotation[]): void {
    this.latest = next;
    if (!this.disposed) this.listener.onAnnotations(next);
  }

  private notice(message: string | null): void {
    if (!this.disposed) this.listener.onNotice(message);
  }

  async load(): Promise<void> {
    if (this.loading || this.stopped) return;
    this.loading = true;
    try {
      const snapshot = await fetchChapterAnnotations(this.bookId, this.chapterNumber);
      if (this.disposed && !this.dirty) return;
      const manuscriptId = annotationManuscriptId(snapshot.revision);
      if (this.openedManuscriptId !== undefined ? manuscriptId !== this.openedManuscriptId : this.dirty && manuscriptId !== null) {
        this.stopSync("旁批与打开的正文不是同一稿，请重新打开章节。");
        return;
      }
      const legacy = manuscriptId === null && snapshot.annotations.length === 0
        ? loadLegacyChapterAnnotations(this.bookId, this.chapterNumber) : [];
      this.legacyPending = legacy.length > 0;
      const base = this.legacyPending ? legacy : snapshot.annotations;
      this.revision = snapshot.revision;
      this.loaded = true;
      // 读取期间作者已经动过旁批：合并进来，不覆盖。
      this.apply(this.dirty ? mergeAnnotationsOnConflict(base, this.latest) : base);
      this.notice(snapshot.warning ?? null);
      this.showRecovery();
    } catch (error) {
      // 未确认稿件时不把浏览器旧旁批贴到当前正文上。
      this.notice(`旁批没能从书目录读取（${describeError(error)}），改动会在下次保存时重试。`);
      return;
    } finally {
      this.loading = false;
    }
    if (this.dirty || this.legacyPending) await this.flush();
  }

  /** 界面改动：立即生效，防抖后写回。 */
  update(next: readonly ChapterAnnotation[]): void {
    this.latest = next;
    this.dirty = true;
    if (this.stopped) {
      this.stopSync("当前稿件已变化，旁批同步已暂停。");
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, ANNOTATION_SAVE_DEBOUNCE_MS);
  }

  hasPendingChanges(): boolean {
    return !this.stopped && (this.dirty || this.saving || this.timer !== null || this.legacyPending);
  }

  async flush(options: { readonly keepalive?: boolean } = {}): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;
    // 页面退出后无法依赖请求回调。先留本地副本，确认写入后仅清掉本次副本。
    if ((this.disposed || options.keepalive) && this.hasPendingChanges()) this.keepCopy();
    if (!this.loaded) {
      // 还没拿到服务端基准（首次读取失败）：先重读，读到后会自动合并并保存。
      if (this.dirty) await this.load();
      return;
    }
    // 正在保存：那一轮结束前会再检查 dirty，把这次改动一起写掉。
    if (this.saving) return;
    if (!this.dirty && !this.legacyPending) return;
    this.saving = true;
    try {
      let conflicts = 0;
      while (this.dirty || this.legacyPending) {
        const payload = this.latest;
        const migrating = this.legacyPending;
        this.dirty = false;
        try {
          const saved = await putChapterAnnotations(this.bookId, this.chapterNumber, payload, this.revision ?? "missing", options);
          this.revision = saved.revision;
          if (migrating) {
            clearLegacyChapterAnnotations(this.bookId, this.chapterNumber);
            this.legacyPending = false;
          }
          if (!this.dirty) this.recovery.clearCurrent();
          this.notice(null);
        } catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 409
            || error.code !== "CHAPTER_ANNOTATIONS_REVISION_CONFLICT" || conflicts >= MAX_CONFLICT_RETRIES) throw error;
          conflicts += 1;
          const snapshot = await fetchChapterAnnotations(this.bookId, this.chapterNumber);
          // 版本冲突到重读之间仍可能发生换稿，必须先核对稿件身份，不能直接换用新 revision。
          if (annotationManuscriptId(snapshot.revision) !== annotationManuscriptId(this.revision ?? "missing")) {
            this.dirty = true;
            this.stopSync("重新读取旁批时发现正文已换稿，没有合并两份稿的旁批。");
            return;
          }
          this.revision = snapshot.revision;
          this.apply(mergeAnnotationsOnConflict(snapshot.annotations, this.latest));
          this.dirty = true;
        }
      }
    } catch (error) {
      // 改动留在内存里：下次改动（或换章 / 关页面）时再写；旧浏览器旁批保留，下次打开再迁移。
      this.dirty = true;
      if (error instanceof ApiRequestError && error.status === 409
        && (error.code === "CHAPTER_ANNOTATIONS_MANUSCRIPT_CHANGED" || error.code === "CHAPTER_ANNOTATIONS_CHAPTER_MISSING")) {
        this.stopSync(error.message);
        return;
      }
      this.notice(this.legacyPending
        ? `浏览器里的旧旁批没能迁进书目录（${describeError(error)}），已原样保留，下次打开这一章会再试。`
        : `旁批没能保存到书目录（${describeError(error)}），再改动一次会重试。`);
    } finally {
      this.saving = false;
    }
  }

  /** 换章或卸载：不再回写界面，但把未保存的改动写完。 */
  dispose(): void {
    this.disposed = true;
    if (this.hasPendingChanges()) void this.flush();
  }
}

export interface UseChapterAnnotationsResult {
  readonly annotations: readonly ChapterAnnotation[];
  readonly persistAnnotations: (next: readonly ChapterAnnotation[]) => void;
  /** 读取或写回书目录失败时的提示；成功后清空。 */
  readonly syncNotice: string | null;
  readonly annotationRecovery: AnnotationRecovery | null;
}

export function useChapterAnnotations(
  bookId: string | undefined, chapterNumber: number | undefined, accountId?: string, manuscriptId?: string | null,
): UseChapterAnnotationsResult {
  const [annotationRecovery, setRecovery] = useState<AnnotationRecovery | null>(null);
  const [annotations, setAnnotations] = useState<readonly ChapterAnnotation[]>([]);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const syncRef = useRef<ChapterAnnotationSync | null>(null);

  useEffect(() => {
    setAnnotations([]);
    setSyncNotice(null);
    setRecovery(null);
    if (!bookId || typeof chapterNumber !== "number") {
      syncRef.current = null;
      return;
    }
    const sync = new ChapterAnnotationSync(bookId, chapterNumber, {
      onAnnotations: setAnnotations,
      onNotice: setSyncNotice,
      onRecovery: setRecovery,
    }, accountId, manuscriptId);
    syncRef.current = sync;
    void sync.load();
    return () => {
      if (syncRef.current === sync) syncRef.current = null;
      sync.dispose();
    };
  }, [bookId, chapterNumber, accountId, manuscriptId]);

  // 关页面 / 切到后台时立刻写回（keepalive 让请求在页面卸载后继续完成）。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = () => {
      const sync = syncRef.current;
      if (sync?.hasPendingChanges()) void sync.flush({ keepalive: true });
    };
    window.addEventListener("pagehide", handler);
    return () => window.removeEventListener("pagehide", handler);
  }, []);

  const persistAnnotations = useCallback((next: readonly ChapterAnnotation[]) => {
    setAnnotations(next);
    syncRef.current?.update(next);
  }, []);

  return { annotations, persistAnnotations, syncNotice, annotationRecovery };
}
