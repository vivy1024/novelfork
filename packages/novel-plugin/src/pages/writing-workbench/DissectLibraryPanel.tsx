/**
 * 拆书阅览室：本地导入、分章预览、逐章笔记与报告编辑无需模型。
 * 精读、取证和横评交给现有叙述者；精读批注的 [章-段] 锚点仍可跳转。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookMarked,
  BookOpenText,
  FileUp,
  Pencil,
  ChevronLeft,
  ChevronRight,
  FileSearch,
  FileText,
  Library,
  Quote,
  Scale,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fetchJson as defaultFetch } from "@/hooks/use-api";
import { useWritingProgressRefresh } from "./use-writing-progress-refresh";
import type {
  DissectChapterSummaryMetric,
  DissectMeta,
  DissectNode,
  DissectPreviewResult,
} from "../../engine/dissect-library/dissect-library";
import { AnnotationView, scrollToDissectSegment } from "./dissect-reader/AnnotationView";
import { DissectMarkdown, type AnchorJumpTarget } from "./dissect-reader/DissectMarkdown";
import {
  annotationDocPath,
  annotationOrdinalOf,
  buildCompareCommand,
  buildReadNextChapterCommand,
  listReadingBooks,
  parseEvidenceMarkdown,
  wrapQuoteForNarrator,
  type AnnotationSegment,
  type ReadingBookInfo,
  type ReadingDocEntry,
} from "./dissect-reader/reading-model";

interface LibraryTree {
  tree: DissectNode;
  referenceFiles: { path: string; title: string; bytes: number }[];
}

interface BookWorkspaceResponse {
  slug: string;
  bookKind?: string;
  meta: DissectMeta;
  hasStoredSource: boolean;
  chapters: readonly DissectChapterSummaryMetric[];
}

interface ChapterPairResponse {
  slug: string;
  bookKind?: string;
  chapterNumber: number;
  title: string;
  sourceText: string;
  paragraphs?: readonly string[];
  analysisPath: string;
  analysisContent: string;
  metrics: { words: number } | null;
}

export interface DissectLibraryPanelProps {
  bookId: string;
  sidebarHost?: HTMLElement | null;
  fetchJson?: (path: string, init?: RequestInit) => Promise<unknown>;
  onSendToNarrator?: (message: string) => Promise<void> | void;
  /** 已有的作品内拆书文档路径；面板完成加载后打开。 */
  openDocPath?: string;
  onDirtyChange?: (title: string | null) => void;
}

type ViewState =
  | { kind: "welcome" }
  | { kind: "import" }
  | { kind: "home"; slug: string }
  | { kind: "read"; slug: string; ordinal: number; highlightParagraph?: number }
  | { kind: "doc"; slug: string | null; path: string; title: string };

/** 深链滚动高亮用：面板实例内引用，避免与全局样式耦合。 */
function flashElement(el: HTMLElement | null): void {
  if (!el) return;
  el.scrollIntoView({ block: "start", behavior: typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  el.classList.remove("is-flashing");
  void el.offsetWidth;
  el.classList.add("is-flashing");
  window.setTimeout(() => el.classList.remove("is-flashing"), 1900);
}

function formatUpdatedAt(updatedAt: string | undefined): string {
  if (!updatedAt) return "时间未知";
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function DissectLibraryPanel({
  bookId,
  sidebarHost,
  fetchJson = defaultFetch,
  onSendToNarrator,
  onDirtyChange,
  openDocPath,
}: DissectLibraryPanelProps) {
  const base = `/api/books/${encodeURIComponent(bookId)}/dissect-library`;
  const [library, setLibrary] = useState<LibraryTree | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<BookWorkspaceResponse | null>(null);
  const [view, setView] = useState<ViewState>({ kind: "welcome" });

  const [docContent, setDocContent] = useState<{ path: string; content: string; userModified: boolean } | null>(null);
  const [chapterPair, setChapterPair] = useState<ChapterPairResponse | null>(null);
  const [readContent, setReadContent] = useState<{ slug: string; ordinal: number; path?: string; markdown: string | null; userModified: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ path: string; title: string; original: string; draft: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const dirtyTitle = edit && edit.draft !== edit.original ? edit.title : null;

  useEffect(() => {
    onDirtyChange?.(dirtyTitle);
    return () => onDirtyChange?.(null);
  }, [dirtyTitle, onDirtyChange]);

  const leaveEditor = useCallback((next: () => void) => {
    if (saving) return;
    if (dirtyTitle) {
      setPendingSwitch(() => next);
      return;
    }
    setEdit(null);
    setNotice(null);
    next();
  }, [dirtyTitle, saving]);

  const confirmSwitch = () => {
    setPendingSwitch(null);
    setEdit(null);
    setNotice(null);
    pendingSwitch?.();
  };
  // 深链打开后需要滚动高亮一次（文档/批注共用）：先挂起，等内容真正加载完再闪。
  const [flashPending, setFlashPending] = useState(false);

  const request = useRef(0);
  const deepLink = useRef<string | null>(null);
  const alive = useRef(true);
  const readerRef = useRef<HTMLDivElement>(null);
  const docArticleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current++;
    };
  }, []);

  const books = useMemo(() => listReadingBooks(library?.tree ?? null), [library]);
  const activeBook = useMemo(() => (selectedSlug ? books.find((entry) => entry.node.title === selectedSlug) ?? null : null), [books, selectedSlug]);
  const totalChapters = workspace?.meta.totalChapters ?? activeBook?.info.meta?.totalChapters ?? 0;

  const refresh = useCallback(async () => {
    const result = (await fetchJson(`${base}/tree`)) as LibraryTree;
    if (!alive.current) return null;
    setLibrary(result);
    return result;
  }, [base, fetchJson]);

  const loadWorkspace = useCallback(
    async (slug: string) => {
      try {
        const result = (await fetchJson(`${base}/books/${encodeURIComponent(slug)}/workspace`)) as BookWorkspaceResponse;
        if (alive.current) setWorkspace(result);
      } catch {
        if (alive.current) setWorkspace(null);
      }
    },
    [base, fetchJson],
  );

  useEffect(() => {
    const seq = ++request.current;
    setLibrary(null);
    setSelectedSlug(null);
    setEdit(null);
    setPendingSwitch(null);
    setWorkspace(null);
    setChapterPair(null);
    setDocContent(null);
    setReadContent(null);
    setView({ kind: "welcome" });
    void refresh()
      .then((res) => {
        if (!res || !alive.current || request.current !== seq) return;
        const first = listReadingBooks(res.tree)[0];
        if (first) {
          setSelectedSlug(first.node.title);
          setView({ kind: "home", slug: first.node.title });
          void loadWorkspace(first.node.title);
        }
      })
      .catch((e: unknown) => {
        if (alive.current) setError(e instanceof Error ? e.message : "读取拆书库失败");
      });
  }, [refresh, loadWorkspace]);

  // 产物落盘后刷新索引；编辑期间保留草稿与其底稿，不重载正文。
  useWritingProgressRefresh(
    bookId,
    () => {
      void refresh().catch(() => {});
      if (selectedSlug) void loadWorkspace(selectedSlug);
      if (edit || pendingSwitch) return;
      if (view.kind === "doc") void openDocDirect(view.path, view.title);
      if (view.kind === "read") void openChapterReadDirect(view.slug, view.ordinal);
    },
    { scopes: ["dissect", "mechanism"], debounceMs: 150 },
  );

  // ─── 打开各类阅读对象 ──────────────────────────────────────────────────────

  const openChapterReadDirect = useCallback(
    async (slug: string, ordinal: number, highlightParagraph?: number) => {
      const seq = ++request.current;
      setError(null);
      setChapterPair(null);
      setReadContent(null);
      setSelectedSlug(slug);
      setView({
        kind: "read",
        slug,
        ordinal,
        ...(highlightParagraph ? { highlightParagraph } : {}),
      });
      if (!workspace || workspace.slug !== slug) void loadWorkspace(slug);
      const info = books.find((entry) => entry.node.title === slug)?.info ?? null;
      const annotated = info ? info.annotatedOrdinals.includes(ordinal) : true;
      try {
        if (annotated) {
          const bookPath = books.find((entry) => entry.node.title === slug)?.node.path ?? `story/dissect-library/小说/${slug}`;
          const path = annotationDocPath(bookPath, ordinal);
        const result = (await fetchJson(`${base}/doc?path=${encodeURIComponent(path)}`)) as {
            content: string;
            userModified?: boolean;
          };
          if (!alive.current || request.current !== seq) return;
          setReadContent({ slug, ordinal, path, markdown: result.content, userModified: result.userModified === true });
          return;
        }
        throw new Error("no-annotation");
      } catch {
        // 本章还没有精读批注：降级为原文 + 建库时的本地拆解对照阅读。
        try {
          const pair = (await fetchJson(`${base}/books/${encodeURIComponent(slug)}/chapters/${ordinal}`)) as ChapterPairResponse;
          if (!alive.current || request.current !== seq) return;
          setChapterPair(pair);
          setReadContent({ slug, ordinal, markdown: null, userModified: false });
        } catch (e) {
          if (alive.current && request.current === seq) setError(e instanceof Error ? e.message : "读取本章失败");
        }
      }
    },
    [base, books, fetchJson, loadWorkspace, workspace],
  );

  const openDocDirect = useCallback(
    async (path: string, title: string) => {
      const seq = ++request.current;
      setError(null);
      const parts = path.split("/");
      const slug = (parts[2] === "小说" || parts[2] === "知识书") && parts[3] ? parts[3] : null;
      setDocContent(null);
      setChapterPair(null);
      setReadContent(null);
      setView({ kind: "doc", slug, path, title });
      try {
        const result = (await fetchJson(`${base}/doc?path=${encodeURIComponent(path)}`)) as { content: string; userModified?: boolean };
        if (!alive.current || request.current !== seq) return;
        setDocContent({ path, content: result.content, userModified: result.userModified === true });
        if (slug) {
          setSelectedSlug(slug);
          if (!workspace || workspace.slug !== slug) void loadWorkspace(slug);
        }
      } catch (e) {
        if (alive.current && request.current === seq) setError(e instanceof Error ? e.message : "读取文档失败");
      }
    },
    [base, fetchJson, loadWorkspace, workspace],
  );

  const openChapterRead = useCallback((slug: string, ordinal: number, paragraph?: number) => {
    leaveEditor(() => { void openChapterReadDirect(slug, ordinal, paragraph); });
  }, [leaveEditor, openChapterReadDirect]);

  const openDoc = useCallback((path: string, title: string) => {
    leaveEditor(() => { void openDocDirect(path, title); });
  }, [leaveEditor, openDocDirect]);

  // 旧结果卡事件与地址栏使用同一条打开路径和未保存保护。
  const openLinkedDoc = useCallback((path: string) => {
    leaveEditor(() => {
      const parts = path.split("/");
      const slug = (parts[2] === "小说" || parts[2] === "知识书") && parts[3] ? parts[3] : null;
      const title = (parts.at(-1) ?? path).replace(/\.md$/u, "");
      const isAnnotation = parts.at(-3) === "精读" && parts.at(-2) === "批注";
      const ordinal = isAnnotation ? annotationOrdinalOf(title) : null;
      setFlashPending(true);
      if (slug && ordinal) void openChapterReadDirect(slug, ordinal);
      else void openDocDirect(path, title);
    });
  }, [leaveEditor, openChapterReadDirect, openDocDirect]);

  useEffect(() => {
    if (!openDocPath) { deepLink.current = null; return; }
    const key = `${bookId}:${openDocPath}`;
    if (!library || deepLink.current === key) return;
    deepLink.current = key;
    openLinkedDoc(openDocPath);
  }, [bookId, library, openDocPath, openLinkedDoc]);

  useEffect(() => {
    const handler = (event: Event) => {
      const path = (event as CustomEvent<{ path?: string }>).detail?.path;
      if (path && alive.current) openLinkedDoc(path);
    };
    window.addEventListener("novelfork:open-dissect-doc", handler);
    return () => window.removeEventListener("novelfork:open-dissect-doc", handler);
  }, [openLinkedDoc]);

  // 深链打开后滚动高亮：等内容真正落地再闪——文档闪正文容器，批注闪第一段。
  useEffect(() => {
    if (!flashPending) return;
    const ready =
      (view.kind === "doc" && docContent?.path === view.path) ||
      (view.kind === "read" && readContent?.slug === view.slug && readContent.ordinal === view.ordinal);
    if (!ready) return;
    const frame = requestAnimationFrame(() => {
      setFlashPending(false);
      if (view.kind === "read") {
        scrollToDissectSegment(readerRef.current, 1);
      } else {
        flashElement(docArticleRef.current);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [flashPending, view, docContent, readContent]);

  const selectBookDirect = (slug: string) => {
    request.current++;
    setError(null);
    setSelectedSlug(slug);
    setDocContent(null);
    setChapterPair(null);
    setReadContent(null);
    setView({ kind: "home", slug });
    void loadWorkspace(slug);
  };

  const selectBook = (slug: string) => leaveEditor(() => selectBookDirect(slug));
  const openImport = () => leaveEditor(() => {
    request.current++;
    setError(null);
    setView({ kind: "import" });
  });

  const startEditing = (path: string, title: string, content: string) => {
    setPendingSwitch(null);
    setNotice(null);
    setError(null);
    setEdit({ path, title, original: content, draft: content });
  };

  const saveEdit = async () => {
    if (!edit || saving || !dirtyTitle) return;
    const { path, draft } = edit;
    const seq = request.current;
    setSaving(true);
    setError(null);
    try {
      await fetchJson(`${base}/doc`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content: draft }),
      });
      if (!alive.current || request.current !== seq) return;
      setDocContent((doc) => doc?.path === path ? { ...doc, content: draft } : doc);
      setChapterPair((pair) => pair?.analysisPath === path ? { ...pair, analysisContent: draft } : pair);
      setReadContent((read) => read?.path === path ? { ...read, markdown: draft } : read);
      setEdit(null);
      setPendingSwitch(null);
      setNotice("拆书笔记已保存");
      void refresh().catch(() => {});
    } catch (e) {
      if (alive.current && request.current === seq) setError(e instanceof Error ? e.message : "保存失败，修改仍保留");
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  // ─── 交给叙述者 ───────────────────────────────────────────────────────────

  const quoteToNarrator = useCallback(
    (label: string, body: string) => {
      if (!onSendToNarrator) return;
      void Promise.resolve(onSendToNarrator(wrapQuoteForNarrator(label, body))).catch((e: unknown) =>
        setError(e instanceof Error ? e.message : "发送失败"),
      );
    },
    [onSendToNarrator],
  );

  const sendCommand = useCallback(
    (command: string) => {
      if (!onSendToNarrator) return;
      void Promise.resolve(onSendToNarrator(command)).catch((e: unknown) => setError(e instanceof Error ? e.message : "发送失败"));
    },
    [onSendToNarrator],
  );

  // 下一章待精读：已精读最大章序 +1（没有批注则从第 1 章开始），不超过全书章数。
  const nextUnreadOrdinal = useMemo(() => {
    const annotated = activeBook?.info.annotatedOrdinals ?? [];
    const base1 = annotated.length > 0 ? Math.max(...annotated) + 1 : 1;
    return totalChapters > 0 ? Math.min(base1, totalChapters) : base1;
  }, [activeBook, totalChapters]);

  const bookFullyRead = totalChapters > 0 && (activeBook?.info.annotatedOrdinals.length ?? 0) >= totalChapters;

  const handleAnchorJump = useCallback(
    (target: AnchorJumpTarget) => {
      if (view.kind !== "read") return;
      if (target.ordinal === view.ordinal) {
        scrollToDissectSegment(readerRef.current, target.paragraph);
        return;
      }
      void openChapterRead(view.slug, target.ordinal, target.paragraph);
    },
    [view, openChapterRead],
  );

  const quoteSegment = useCallback(
    (segment: AnnotationSegment) => {
      if (!activeBook) return;
      quoteToNarrator(
        `${activeBook.info.slug} 第${segment.ordinal}章段${segment.paragraph}`,
        segment.raw || `### [${segment.ordinal}-${segment.paragraph}]\n\n${segment.source}\n\n> 批注：${segment.note}`,
      );
    },
    [activeBook, quoteToNarrator],
  );

  // 降级原文视图里深链定位的初始段落：渲染完成后滚到位。
  useEffect(() => {
    if (view.kind !== "read" || !view.highlightParagraph || !chapterPair) return;
    if (chapterPair.chapterNumber !== view.ordinal) return;
    const frame = requestAnimationFrame(() => {
      scrollToDissectSegment(readerRef.current, view.highlightParagraph!);
    });
    return () => cancelAnimationFrame(frame);
  }, [view, chapterPair]);

  // ─── 删除拆书（页内就地确认，不用 window.confirm） ─────────────────────────

  const removeDirect = async (slug: string) => {
    setBusy(true);
    try {
      await fetchJson(`${base}/books/${encodeURIComponent(slug)}`, { method: "DELETE" });
      if (!alive.current) return;
      setChapterPair(null);
      setReadContent(null);
      setWorkspace(null);
      setSelectedSlug(null);
      setView({ kind: "welcome" });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const confirmRemove = () => {
    const slug = deleteTarget;
    setDeleteTarget(null);
    if (slug) leaveEditor(() => { void removeDirect(slug); });
  };

  // ─── 左栏：书架 + 当前书阅读索引 ──────────────────────────────────────────

  const bookNavEntry = (doc: ReadingDocEntry, activePath: string | undefined) => (
    <button
      key={doc.path}
      type="button"
      aria-current={activePath === doc.path ? "page" : undefined}
      title={`${doc.title} · 约 ${doc.wordCount} 字`}
      onClick={() => void openDoc(doc.path, doc.title)}
      className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted aria-[current=page]:bg-primary/10 aria-[current=page]:text-primary"
    >
      <FileText className="size-3 shrink-0" />
      <span className="truncate">{doc.title}</span>
    </button>
  );

  const sidebar = (
    <aside className="flex h-full min-h-0 flex-col bg-card" aria-label="拆书库目录">
      <header className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Library className="size-4 text-primary" strokeWidth={1.65} />
          <span>拆书阅览室</span>
        </span>
      </header>

      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2">
        {!library ? (
          <p className="p-3 text-xs text-muted-foreground">正在翻阅书架…</p>
        ) : books.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
书架还是空的。导入一本参考书，即可分章、对照原文和记录笔记。
            </p>
          </div>
        ) : (
          <>
            <div className="space-y-1">
              <p className="px-1.5 text-2xs font-medium text-muted-foreground">书架（{books.length}）</p>
              {books.map(({ node, info }) => {
                const active = selectedSlug === node.title;
                return (
                  <button
                    key={node.path}
                    type="button"
                    data-testid={`dissect-book-${node.title}`}
                    onClick={() => selectBook(node.title)}
                    aria-current={active ? "page" : undefined}
                    className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      active
                        ? "border-primary/40 bg-primary/8 text-foreground"
                        : "border-transparent text-muted-foreground hover:border-border hover:bg-muted/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">《{node.title}》</span>
                      {info.meta?.category && (
                        <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-2xs">
                          {info.meta.category}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
                      <span>{info.meta?.author?.trim() || info.meta?.sourceFile?.trim() || "来源未记录"}</span>
                      <span>
                        {info.annotatedOrdinals.length > 0 ? (
                          <span className="text-success">已精读 {info.annotatedOrdinals.length}</span>
                        ) : (
                          <span>待精读</span>
                        )}
                        {" / "}
                        {info.meta?.totalChapters ?? 0} {info.kind === "knowledge" ? "节" : "章"}
                      </span>
                    </div>
                    {info.meta?.updatedAt && (
                      <div className="mt-0.5 text-2xs text-muted-foreground/80 tabular-nums">更新于 {formatUpdatedAt(info.meta.updatedAt)}</div>
                    )}
                  </button>
                );
              })}
            </div>

            {activeBook && (
              <div className="space-y-1 border-t border-border/60 pt-2">
                <p className="px-1.5 text-2xs font-medium text-muted-foreground">《{activeBook.info.slug}》阅读索引</p>

                {activeBook.info.annotatedOrdinals.length > 0 && (
                  <div className="pt-1">
                    <p className="px-1.5 pb-1 text-2xs text-muted-foreground">精读批注（{activeBook.info.annotatedOrdinals.length}）</p>
                    <div className="space-y-0.5">
                      {activeBook.info.annotatedOrdinals.map((ordinal) => (
                        <button
                          key={ordinal}
                          type="button"
                          aria-current={view.kind === "read" && view.ordinal === ordinal ? "page" : undefined}
                          onClick={() => void openChapterRead(activeBook.info.slug, ordinal)}
                          className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted aria-[current=page]:bg-primary/10 aria-[current=page]:text-primary"
                        >
                          <BookOpenText className="size-3 shrink-0" />
                          <span className="truncate tabular-nums">
                            第 {ordinal} {activeBook.info.kind === "knowledge" ? "节" : "章"}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {activeBook.info.evidencePath && (
                  <button
                    type="button"
                    aria-current={view.kind === "doc" && view.path === activeBook.info.evidencePath ? "page" : undefined}
                    onClick={() => void openDoc(activeBook.info.evidencePath!, "证据档案")}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted aria-[current=page]:bg-primary/10 aria-[current=page]:text-primary"
                  >
                    <FileSearch className="size-3 shrink-0" />
                    <span>证据档案</span>
                  </button>
                )}

                {activeBook.info.docGroups.map((group) => (
                  <div key={group.group} className="pt-1">
                    <p className="px-1.5 pb-1 text-2xs text-muted-foreground">{group.group}</p>
                    <div className="space-y-0.5">{group.docs.map((doc) => bookNavEntry(doc, view.kind === "doc" ? view.path : undefined))}</div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <div className="border-t border-border px-3 py-2 text-2xs leading-relaxed text-muted-foreground">
        导入、编辑笔记不需要模型；精读、取证与横评由叙述者完成。
      </div>
    </aside>
  );

  // ─── 主区域碎片 ────────────────────────────────────────────────────────────

  const headerTitle =
    view.kind === "home"
      ? `《${view.slug}》书房`
      : view.kind === "read"
        ? `《${view.slug}》· 第 ${view.ordinal} ${activeBook?.info.kind === "knowledge" ? "节" : "章"}`
        : view.kind === "doc"
          ? `${view.slug ? `《${view.slug}》· ` : ""}${view.title}`
          : view.kind === "import" ? "导入参考书" : "拆书阅览室";

  const editable = view.kind === "doc" && docContent && view.title !== "证据档案"
    ? { path: docContent.path, title: view.title, content: docContent.content }
    : view.kind === "read" && chapterPair?.analysisPath
      ? { path: chapterPair.analysisPath, title: `第 ${view.ordinal} 章笔记`, content: chapterPair.analysisContent }
      : view.kind === "read" && readContent?.path && readContent.markdown !== null
        ? { path: readContent.path, title: `第 ${view.ordinal} 章批注`, content: readContent.markdown }
        : null;
  const editForm = edit ? (
    <Textarea
      aria-label="拆书笔记 Markdown"
      className="min-h-56 flex-1 resize-none rounded-none border-0 bg-background px-5 py-4 font-mono"
      value={edit.draft}
      readOnly={saving}
      onChange={(event) => {
        const draft = event.target.value;
        setEdit((current) => current && { ...current, draft });
      }}
    />
  ) : null;

  const activeDocUserModified = view.kind === "doc" && docContent?.userModified === true;
  const activeReadUserModified = view.kind === "read" && readContent?.userModified === true;

  const chapterNav = view.kind === "read" ? (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        size="sm"
        variant="ghost"
        className="h-8 px-2 text-xs"
        onClick={() => selectBook(view.slug)}
      >
        <ChevronLeft className="mr-0.5 size-3.5" />
        返回书房
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="h-8 whitespace-nowrap px-2.5 text-xs"
        disabled={view.ordinal <= 1}
        onClick={() => void openChapterRead(view.slug, view.ordinal - 1)}
      >
        <ChevronLeft className="size-3.5" />
        上一章
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="h-8 whitespace-nowrap px-2.5 text-xs"
        disabled={totalChapters > 0 ? view.ordinal >= totalChapters : false}
        onClick={() => void openChapterRead(view.slug, view.ordinal + 1)}
      >
        下一章
        <ChevronRight className="size-3.5" />
      </Button>
      {onSendToNarrator && (
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-xs"
          onClick={() => sendCommand(buildReadNextChapterCommand(view.slug, view.ordinal))}
        >
          <Sparkles className="mr-1 size-3.5" />
          让 AI 精读本章
        </Button>
      )}
    </div>
  ) : null;

  const docNav = view.kind === "doc" && view.slug ? (
    <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => selectBook(view.slug!)}>
      <ChevronLeft className="mr-0.5 size-3.5" />
      返回书房
    </Button>
  ) : null;

  // ─── 渲染 ─────────────────────────────────────────────────────────────────

  return (
    <section className="flex h-full min-h-0 bg-background" aria-label="拆书阅览室工作面">
      {sidebarHost ? createPortal(sidebar, sidebarHost) : <div className="w-64 shrink-0 border-r border-border">{sidebar}</div>}

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="min-w-0">
              <p className="text-2xs tracking-widest text-muted-foreground">读书有痕 · 拆书有法 · 写作有据</p>
              <h2 className="mt-0.5 truncate text-base font-semibold text-foreground">{headerTitle}</h2>
            </div>
            {(activeBook?.info.userModified || activeDocUserModified || activeReadUserModified) && (
              <Badge
                variant="outline"
                className="h-5 shrink-0 border-warning/40 px-1.5 text-2xs text-warning"
                title="这份笔记在编辑器里被手改过，AI 重跑精读不会覆盖它"
              >
                你改过这份笔记，AI 重跑不会覆盖
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {chapterNav}
            {docNav}
            {view.kind !== "import" && (
              <Button type="button" size="sm" variant="outline" onClick={openImport} disabled={busy || saving}>
                <FileUp data-icon="inline-start" /> 导入参考书
              </Button>
            )}
            {edit ? (
              <>
                <Button type="button" size="sm" variant="ghost" onClick={() => leaveEditor(() => {})} disabled={saving}>退出编辑</Button>
                <Button type="button" size="sm" onClick={() => void saveEdit()} disabled={!dirtyTitle || saving}>
                  {saving ? "保存中…" : "保存笔记"}
                </Button>
              </>
            ) : editable ? (
              <Button type="button" size="sm" onClick={() => startEditing(editable.path, editable.title, editable.content)}>
                <Pencil data-icon="inline-start" /> 编辑笔记
              </Button>
            ) : null}
            {selectedSlug && onSendToNarrator && view.kind !== "welcome" && view.kind !== "import" && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  disabled={bookFullyRead}
                  title={bookFullyRead ? "这本书已经全部精读完成" : undefined}
                  onClick={() => sendCommand(buildReadNextChapterCommand(selectedSlug, nextUnreadOrdinal))}
                >
                  <Sparkles className="mr-1.5 size-3.5" />
                  让 AI 精读下一章
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  disabled={books.length < 2}
                  title={books.length < 2 ? "书架上至少有两本书才能横评" : undefined}
                  onClick={() => sendCommand(buildCompareCommand(books.map((entry) => entry.node.title)))}
                >
                  <Scale className="mr-1.5 size-3.5" />
                  让 AI 横评
                </Button>
                {view.kind === "doc" && docContent && (
                  <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => quoteToNarrator(view.title, docContent.content)}>
                    <Quote className="mr-1.5 size-3.5" />
                    引用给叙述者
                  </Button>
                )}
                {view.kind === "home" && workspace && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 text-xs"
                    onClick={() =>
                      quoteToNarrator(
                        view.slug,
                        `《${view.slug}》（${workspace.meta.category}），共 ${workspace.meta.totalChapters} 章，约 ${(workspace.meta.totalWords ?? 0).toLocaleString("zh-CN")} 字，已精读 ${activeBook?.info.annotatedOrdinals.length ?? 0} 章。`,
                      )
                    }
                  >
                    <Quote className="mr-1.5 size-3.5" />
                    引用本书概况
                  </Button>
                )}
              </>
            )}
            {selectedSlug && view.kind !== "import" && (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={`删除《${selectedSlug}》`}
                disabled={busy}
                onClick={() => setDeleteTarget(selectedSlug)}
              >
                <Trash2 className="size-4" />
              </Button>
            )}
          </div>
        </header>

        {notice && <p role="status" className="px-5 py-2 text-xs text-muted-foreground">{notice}</p>}
        {pendingSwitch && (
          <div className="flex flex-wrap items-center gap-2 bg-muted px-5 py-2 text-xs">
            <p role="alert" className="flex-1">「{dirtyTitle}」有未保存修改。</p>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPendingSwitch(null)}>留在此页</Button>
            <Button type="button" size="sm" variant="outline" onClick={confirmSwitch} disabled={saving}>放弃修改</Button>
          </div>
        )}
        {error && (
          <p role="alert" className="border-b border-destructive/20 bg-destructive/5 px-5 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        {deleteTarget ? (
          <div
            role="alert"
            data-testid="dissect-delete-confirm"
            className="flex flex-wrap items-center gap-2 border-b border-destructive/40 bg-destructive/10 px-5 py-2.5 text-xs"
          >
            <span className="min-w-0 flex-1 text-destructive">确认删除《{deleteTarget}》的全部拆书文档与原文快照？此操作不可撤销。</span>
            <Button size="xs" variant="destructive" disabled={busy} onClick={confirmRemove}>
              确认删除
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
          </div>
        ) : null}

        {view.kind === "import" && (
          <DissectImportForm
            base={base}
            fetchJson={fetchJson}
            referenceFiles={library?.referenceFiles ?? []}
            onCancel={() => selectedSlug ? selectBook(selectedSlug) : setView({ kind: "welcome" })}
            onSaved={(slug) => {
              if (!alive.current) return;
              selectBookDirect(slug);
              setNotice(`已保存《${slug}》，可以开始逐章记录笔记。`);
              void refresh().catch(() => {});
            }}
          />
        )}

        {/* 1. 空态欢迎台 */}
        {view.kind === "welcome" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-5 overflow-auto p-8">
            <div className="max-w-lg text-center">
              <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                <BookMarked className="size-6" strokeWidth={1.5} />
              </div>
              <h3 className="font-serif text-xl font-semibold text-foreground">这里是拆书阅览室</h3>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                导入参考书，预览分章，保存后可对照原文写逐章笔记。也可以请叙述者精读、查证。
              </p>
            </div>
            {onSendToNarrator && (
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  disabled={books.length === 0}
                  title={books.length === 0 ? "书架上还没有书" : undefined}
                  onClick={() => sendCommand(buildReadNextChapterCommand(books[0]?.node.title ?? "", nextUnreadOrdinal))}
                >
                  <Sparkles className="mr-1.5 size-3.5" />
                  让 AI 精读下一章
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  disabled={books.length < 2}
                  title={books.length < 2 ? "书架上至少有两本书才能横评" : undefined}
                  onClick={() => sendCommand(buildCompareCommand(books.map((entry) => entry.node.title)))}
                >
                  <Scale className="mr-1.5 size-3.5" />
                  让 AI 横评
                </Button>
              </div>
            )}
          </div>
        )}

        {/* 2. 书房首页：这本书的数字档案与导读 */}
        {view.kind === "home" && (
          <div className="flex-1 overflow-y-auto p-5">
            <div className="mx-auto max-w-3xl space-y-4">
              <div className="rounded-xl border border-border bg-card p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-serif text-lg font-semibold text-foreground">《{view.slug}》</span>
                  {workspace?.meta.category && <Badge variant="secondary">{workspace.meta.category}</Badge>}
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground tabular-nums">
                  {workspace?.meta.author?.trim() ? `作者：${workspace.meta.author} · ` : ""}
                  共 {workspace?.meta.totalChapters ?? totalChapters} {activeBook?.info.kind === "knowledge" ? "节" : "章"} ·{" "}
                  {(workspace?.meta.totalWords ?? 0).toLocaleString("zh-CN")} 字 · 已精读 {activeBook?.info.annotatedOrdinals.length ?? 0}{" "}
                  {activeBook?.info.kind === "knowledge" ? "节" : "章"}
                  {workspace?.meta.updatedAt ? ` · 更新于 ${formatUpdatedAt(workspace.meta.updatedAt)}` : ""}
                </p>
                <div className="mt-4 grid grid-cols-3 gap-3">
                  <div className="rounded-lg bg-muted/35 px-3 py-2.5">
                    <p className="text-2xs text-muted-foreground">精读批注</p>
                    <p className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
                      {activeBook?.info.annotatedOrdinals.length ?? 0}
                      <span className="ml-1 text-xs font-normal text-muted-foreground">{activeBook?.info.kind === "knowledge" ? "节" : "章"}</span>
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/35 px-3 py-2.5">
                    <p className="text-2xs text-muted-foreground">架构报告</p>
                    <p className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
                      {activeBook?.info.docGroups.reduce((sum, group) => sum + group.docs.length, 0) ?? 0}
                      <span className="ml-1 text-xs font-normal text-muted-foreground">篇</span>
                    </p>
                  </div>
                  <div className="rounded-lg bg-muted/35 px-3 py-2.5">
                    <p className="text-2xs text-muted-foreground">证据档案</p>
                    <p className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
                      {activeBook?.info.evidencePath ? "有" : "无"}
                    </p>
                  </div>
                </div>
                {totalChapters > 0 && (
                  <Button type="button" size="sm" variant="outline" className="mt-4" onClick={() => openChapterRead(view.slug, 1)}>
                    <BookOpenText data-icon="inline-start" /> 打开逐章笔记
                  </Button>
                )}
                <div className="mt-4 text-xs leading-relaxed text-muted-foreground">
                  {(activeBook?.info.annotatedOrdinals.length ?? 0) === 0 ? (
                    <p>
                      这本书还没有精读批注。可先打开一章，对照原文写笔记。
                      {onSendToNarrator && " 也可点右上「让 AI 精读下一章」，请叙述者批注。"}
                    </p>
                  ) : (
                    <p>从左侧「精读批注」挑一章开始读；批注里的 [章-段] 小标签可以直接跳到对应章段。</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 3. 精读批注 / 原文对照阅读 */}
        {view.kind === "read" && (
          <div ref={readerRef} className="flex min-h-0 flex-1 flex-col">
            {readContent && readContent.slug === view.slug && readContent.ordinal === view.ordinal && readContent.markdown !== null ? (
              editForm ?? (
                <AnnotationView
                  key={`${view.slug}-${view.ordinal}`}
                  markdown={readContent.markdown}
                  highlightParagraph={view.highlightParagraph}
                  onAnchorJump={handleAnchorJump}
                  onQuoteSegment={onSendToNarrator ? quoteSegment : undefined}
                />
              )
            ) : readContent && readContent.slug === view.slug && readContent.ordinal === view.ordinal && chapterPair ? (
              <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
                <section className="flex min-h-0 flex-col bg-background" aria-label="参考书原文">
                  <div className="border-b border-border/60 bg-muted/25 px-4 py-1.5 text-2xs font-medium text-muted-foreground tabular-nums">
                    原文（{chapterPair.metrics?.words ?? 0} 字）· 本章还没有精读批注
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                    {chapterPair.sourceText ? (
                      <div className="space-y-4 font-serif text-sm leading-loose text-foreground/95">
                        {(chapterPair.paragraphs?.length ? chapterPair.paragraphs : chapterPair.sourceText.split(/\n+/)).map((para, idx) => {
                          const paraNo = idx + 1;
                          const highlighted = view.highlightParagraph === paraNo;
                          return (
                            <p
                              key={idx}
                              data-dissect-paragraph={paraNo}
                              className={`dissect-segment-anchor rounded px-2 py-0.5 ${chapterPair.bookKind === "knowledge" ? "" : "indent-7"} ${
                                highlighted ? "bg-primary/12 ring-1 ring-primary/40" : ""
                              }`}
                            >
                              <span className="mr-2 inline-block font-sans text-2xs text-muted-foreground/70 tabular-nums">{paraNo}</span>
                              {para}
                            </p>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">没能读取本章原文（建库时未保存原文快照）。</p>
                    )}
                  </div>
                </section>
                <section className="flex min-h-0 flex-col bg-card" aria-label="本章本地拆解">
                  <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-4 py-1.5">
                    <span className="text-2xs font-medium text-muted-foreground">建库时的本地拆解（非精读）</span>
                    {onSendToNarrator && chapterPair.analysisContent && (
                      <button
                        type="button"
                        aria-label="引用本章拆解给叙述者"
                        title="引用本章拆解给叙述者"
                        onClick={() =>
                          quoteToNarrator(`${view.slug} 第${view.ordinal}章`, `${chapterPair.analysisContent}\n\n原文节选：\n${chapterPair.sourceText.slice(0, 2000)}`)
                        }
                        className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-muted hover:text-primary"
                      >
                        <Quote className="size-3.5" strokeWidth={1.75} />
                      </button>
                    )}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col">
                    {editForm ?? <DissectMarkdown key={chapterPair.analysisPath} content={chapterPair.analysisContent || "_本章暂无本地拆解内容。_"} onAnchorJump={handleAnchorJump} />}
                  </div>
                </section>
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-xs text-muted-foreground">正在翻开本章…</p>
              </div>
            )}
          </div>
        )}

        {/* 4. 架构报告 / 证据档案阅读 */}
        {view.kind === "doc" && docContent && (
          <div ref={docArticleRef} className="dissect-segment-anchor flex min-h-0 flex-1 flex-col">
            {editForm ?? (view.title === "证据档案" ? (
              <EvidenceArchiveView markdown={docContent.content} onAnchorJump={handleAnchorJump} onOpenChapter={(ordinal, paragraph) => view.slug && void openChapterRead(view.slug, ordinal, paragraph)} />
            ) : (
              <DissectMarkdown key={docContent.path} content={docContent.content} onAnchorJump={handleAnchorJump} />
            ))}
          </div>
        )}
      </main>
    </section>
  );
}

function DissectImportForm({ base, fetchJson, referenceFiles, onCancel, onSaved }: {
  base: string;
  fetchJson: NonNullable<DissectLibraryPanelProps["fetchJson"]>;
  referenceFiles: LibraryTree["referenceFiles"];
  onCancel: () => void;
  onSaved: (slug: string) => void;
}) {
  const [sourceKind, setSourceKind] = useState<"file" | "workspace" | "paste">("file");
  const [file, setFile] = useState<File | undefined>();
  const [filePath, setFilePath] = useState("");
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [bookKind, setBookKind] = useState<"novel" | "knowledge">("novel");
  const [splitPattern, setSplitPattern] = useState("");
  const [preview, setPreview] = useState<DissectPreviewResult | null>(null);
  const [working, setWorking] = useState<"preview" | "build" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const canPreview = sourceKind === "file" ? !!file : sourceKind === "workspace" ? !!filePath : !!text.trim();

  const run = async (action: "preview" | "build") => {
    if (!canPreview || working || (action === "build" && (!preview?.totalChapters || !title.trim()))) return;
    setWorking(action);
    setError(null);
    if (action === "preview") setPreview(null);
    try {
      const pattern = splitPattern.trim();
      const settings = action === "build" ? {
        bookTitle: title.trim(), bookKind, chapterSelection: { preset: "all" }, dissectMode: "per-chapter", useModel: false,
      } : {};
      let init: RequestInit;
      if (sourceKind === "file" && file) {
        const form = new FormData();
        form.append("files", file, file.name);
        form.append("relativePaths", file.name);
        if (pattern) form.set("splitPattern", pattern);
        for (const [key, value] of Object.entries(settings)) {
          form.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        init = { method: "POST", body: form };
      } else {
        init = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...settings,
            ...(sourceKind === "workspace" ? { filePath } : { text }),
            ...(pattern ? { splitPattern: pattern } : {}),
          }),
        };
      }
      const result = await fetchJson(`${base}/${action}`, init);
      if (!alive.current) return;
      if (action === "preview") {
        const next = result as DissectPreviewResult;
        setPreview(next);
        if (next.detectedTitle) setTitle((current) => current.trim() ? current : next.detectedTitle!);
        if (next.bookKind) setBookKind(next.bookKind);
      } else {
        onSaved((result as { slug: string }).slug);
      }
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : action === "preview" ? "分章预览失败" : "保存参考书失败");
    } finally {
      if (alive.current) setWorking(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5">
      <form className="mx-auto flex max-w-2xl flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void run(preview ? "build" : "preview"); }}>
        <p className="text-sm text-muted-foreground">先确认章节划分，再保存至本作品的拆书库。这个过程不需要模型。</p>
        <fieldset className="flex flex-col gap-3" disabled={!!working}>
          <legend className="pb-2 text-sm font-medium">参考书信息</legend>
          <label className="flex flex-col gap-1 text-sm">书名
            <Input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1 text-sm">类型
              <select className="min-h-8 rounded-md border bg-background px-2" value={bookKind} onChange={(event) => setBookKind(event.target.value === "knowledge" ? "knowledge" : "novel")}>
                <option value="novel">小说</option>
                <option value="knowledge">知识书</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">原文来源
              <select className="min-h-8 rounded-md border bg-background px-2" value={sourceKind} onChange={(event) => {
                const next = event.target.value;
                if (next === "file" || next === "workspace" || next === "paste") setSourceKind(next);
                setPreview(null);
              }}>
                <option value="file">本地文件</option>
                {referenceFiles.length > 0 && <option value="workspace">作品参考资料</option>}
                <option value="paste">粘贴原文</option>
              </select>
            </label>
          </div>
          {sourceKind === "file" ? (
            <label className="flex flex-col gap-1 text-sm">原文文件（TXT、Markdown、EPUB、DOCX）
              <Input type="file" accept=".txt,.text,.md,.markdown,.epub,.docx" onChange={(event) => {
                const picked = event.target.files?.[0];
                setFile(picked);
                setPreview(null);
                if (picked) setTitle((current) => current.trim() ? current : picked.name.replace(/\.[^.]+$/u, "").slice(0, 120));
              }} />
              {file && <span className="text-xs text-muted-foreground">已选：{file.name}</span>}
            </label>
          ) : sourceKind === "workspace" ? (
            <label className="flex flex-col gap-1 text-sm">参考资料
              <select value={filePath} className="min-h-8 rounded-md border bg-background px-2" onChange={(event) => { setFilePath(event.target.value); setPreview(null); }}>
                <option value="">请选择参考资料</option>
                {referenceFiles.map((item) => <option key={item.path} value={item.path}>{item.title}</option>)}
              </select>
            </label>
          ) : (
            <label className="flex flex-col gap-1 text-sm">原文
              <Textarea rows={8} value={text} onChange={(event) => { setText(event.target.value); setPreview(null); }} />
            </label>
          )}
          <label className="flex flex-col gap-1 text-sm">自定义分章规则（可选）
            <Input value={splitPattern} maxLength={2000} placeholder="留空时自动识别章节标题" onChange={(event) => { setSplitPattern(event.target.value); setPreview(null); }} />
          </label>
        </fieldset>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {preview && (
          <section className="flex flex-col gap-2 rounded-md bg-card p-3" aria-label="分章预览结果">
            <h3 className="text-sm font-medium tabular-nums">共 {preview.totalChapters} 章 · {preview.totalWords.toLocaleString("zh-CN")} 字</h3>
            {preview.warnings.map((warning, index) => <p key={index} className="text-sm text-muted-foreground">{warning}</p>)}
            <ol className="max-h-64 overflow-y-auto">
              {preview.chapters.map((chapter) => (
                <li key={chapter.number} className="flex justify-between gap-2 py-1 text-sm">
                  <span>{chapter.title}</span><span className="shrink-0 tabular-nums text-muted-foreground">{chapter.words} 字</span>
                </li>
              ))}
            </ol>
          </section>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={!!working}>取消导入</Button>
          <Button type="button" variant={preview ? "outline" : "default"} onClick={() => void run("preview")} disabled={!canPreview || !!working}>
            {working === "preview" ? "正在分章…" : "预览分章"}
          </Button>
          <Button type="submit" variant={preview ? "default" : "outline"} disabled={!preview?.totalChapters || !title.trim() || !!working}>
            {working === "build" ? "正在保存…" : "保存到拆书库"}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 证据档案专用视图：搜索命中与回读登记两段台账，锚点可点跳回对应章段。 */
function EvidenceArchiveView({
  markdown,
  onAnchorJump,
  onOpenChapter,
}: {
  markdown: string;
  onAnchorJump?: ((target: AnchorJumpTarget) => void) | undefined;
  onOpenChapter: (ordinal: number, paragraph?: number) => void;
}) {
  const parsed = useMemo(() => parseEvidenceMarkdown(markdown), [markdown]);
  if (parsed.hits.length === 0 && parsed.rereads.length === 0) {
    return <DissectMarkdown content={markdown} onAnchorJump={onAnchorJump} ariaLabel="证据档案" />;
  }
  return (
    <div className="h-full overflow-auto bg-card px-6 py-6" aria-label="证据档案">
      <div className="mx-auto max-w-3xl space-y-6">
        <header>
          <h1 className="font-serif text-xl font-semibold text-foreground">证据档案</h1>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            AI 精读时跨章引用过的位置都必须先查证登记在这里。删掉某一行，对应引用下一轮保存即失效——这是你对 AI 引用的否决权。
          </p>
        </header>

        <section>
          <h2 className="mb-2 border-b border-border/60 pb-1.5 font-serif text-base font-semibold text-foreground">
            搜索命中（{parsed.hits.length}）
          </h2>
          {parsed.hits.length === 0 ? (
            <p className="text-xs text-muted-foreground">还没有搜索命中记录。</p>
          ) : (
            <ul className="space-y-2">
              {parsed.hits.map((hit) => (
                <li key={`${hit.ordinal}-${hit.segment}-${hit.query}`} className="rounded-lg border border-border/70 bg-background/60 px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenChapter(hit.ordinal, hit.segment)}
                      title={`跳到第 ${hit.ordinal} 章第 ${hit.segment} 段`}
                      className="inline-flex h-6 items-center rounded border border-primary/30 bg-primary/8 px-1.5 font-sans text-2xs font-medium text-primary tabular-nums transition-colors hover:border-primary/60 hover:bg-primary/15"
                    >
                      [{hit.ordinal}-{hit.segment}]
                    </button>
                    <span className="text-2xs font-medium text-foreground/80">「{hit.query}」</span>
                  </div>
                  <p className="mt-1.5 font-serif text-xs leading-relaxed text-muted-foreground">…{hit.snippet}…</p>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h2 className="mb-2 border-b border-border/60 pb-1.5 font-serif text-base font-semibold text-foreground">
            回读登记（{parsed.rereads.length}）
          </h2>
          {parsed.rereads.length === 0 ? (
            <p className="text-xs text-muted-foreground">还没有回读登记记录。</p>
          ) : (
            <ul className="space-y-2">
              {parsed.rereads.map((reread) => (
                <li key={`${reread.ordinal}-${reread.first}-${reread.last}`} className="flex items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenChapter(reread.ordinal, reread.first)}
                    title={`跳到第 ${reread.ordinal} 章`}
                    className="inline-flex h-6 items-center rounded border border-primary/30 bg-primary/8 px-1.5 font-sans text-2xs font-medium text-primary tabular-nums transition-colors hover:border-primary/60 hover:bg-primary/15"
                  >
                    [{reread.ordinal}]
                  </button>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    第 {reread.ordinal} 章 · 段 {reread.first}–{reread.last}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
