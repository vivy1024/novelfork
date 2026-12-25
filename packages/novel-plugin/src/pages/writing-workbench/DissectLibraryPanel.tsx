/**
 * 拆书与隔离练笔正式工作面（DissectLibraryPanel · B4 设计基准正式化）：
 * - 书架负责管理（B4PersonalBookshelf）：小说/知识书分类、检索、导入分章、跨书检索、多书横评、按 kind 精确双向删除；
 * - 阅读区负责学习 + 练笔区负责实践（B4StudyDesk）：原文只读对照、真实拆书技法卡片（引用 + 解析 + 迁移规则）、
 *   点击证据精准定位原文章段（B4EvidenceDrawer + 行内高亮）、同屏隔离练笔沙盒、本地规则即时反馈、
 *   AI 双视角看稿、第二稿重写与两稿并排对比；
 * - 阅读位置、未发草稿与练笔记录刷新后完整恢复。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ChevronLeft,
  FileSearch,
  FileText,
  FileUp,
  Pencil,
  Quote,
  Search,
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
  KnowledgeEssenceSummary,
  KnowledgeSectionAnalysis,
} from "../../engine/dissect-library/dissect-library";
import type { DissectSearchHit } from "../../engine/dissect-library/search";
import {
  markDissectReturnedToShelf,
  readDissectBookmark,
  readSavedBookOrdinal,
  saveDissectBookmark,
} from "./b4-study-model";
import { B4EvidenceDrawer, type B4EvidenceTarget } from "./B4EvidenceDrawer";
import {
  B4PersonalBookshelf,
  B4StudyDesk,
  type B4ChapterPairData,
} from "./B4StudyDesk";
import {
  classifyComparisonSample,
  COMPARE_DIMENSION_META,
  DissectCompareBoard,
  dissectEntryKey,
  dissectIdentityKey,
  unitLabelForKind,
  type CompareRunState,
  type CompareSelectionSnapshot,
  type DissectBookIdentity,
  type DissectBookKind,
  type StudyComparisonData,
  type StudyComparisonOutcome,
  type StudyComparisonSample,
  type StudyFocusDimension,
} from "./DissectCompareBoard";
import {
  DissectLibrarySearchView,
  type DissectSearchKind,
} from "./DissectSearchAndToc";
import { scrollToDissectSegment } from "./dissect-reader/AnnotationView";
import { DissectMarkdown, type AnchorJumpTarget } from "./dissect-reader/DissectMarkdown";
import {
  annotationDocPath,
  annotationOrdinalOf,
  buildCompareCommand,
  buildReadChapterCommand,
  listReadingBooks,
  parseAnnotationMarkdown,
  parseEvidenceMarkdown,
  studyNotes,
  wrapQuoteForNarrator,
  type AnnotationSegment,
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
  essence?: KnowledgeEssenceSummary;
}

interface ChapterPairResponse {
  slug: string;
  bookKind?: DissectBookKind;
  chapterNumber: number;
  title: string;
  sourceText: string;
  paragraphs?: readonly string[];
  analysisPath: string;
  analysisContent: string;
  knowledgeAnalysis?: KnowledgeSectionAnalysis | null;
  metrics: {
    words: number;
    dialogueRatio?: number;
    tension?: number;
    rhythmScore?: number;
    avgSentenceLength?: number;
    hooks?: readonly string[];
  } | null;
}

export {
  classifyComparisonSample,
  COMPARE_DIMENSION_META,
  dissectEntryKey,
  dissectIdentityKey,
  unitLabelForKind,
};
export type {
  CompareRunState,
  CompareSelectionSnapshot,
  DissectBookIdentity,
  DissectBookKind,
  StudyComparisonData,
  StudyComparisonOutcome,
  StudyComparisonSample,
  StudyFocusDimension,
};

export interface DissectChapterTarget extends DissectBookIdentity {
  readonly ordinal: number;
}

export interface DissectOpenTargetRequest {
  readonly slug: string;
  readonly kind: DissectBookKind;
  readonly ordinal?: number;
  readonly seq: number;
}

export type StudyAction =
  | {
      readonly action: "read";
      readonly slug: string;
      readonly bookKind?: "novel" | "knowledge";
      readonly ordinal?: number;
    }
  | {
      readonly action: "compare";
      readonly slugs: readonly string[];
      readonly bookKinds: readonly ("novel" | "knowledge")[];
      readonly chapterOrdinal?: number;
      readonly focusDimension?: StudyFocusDimension;
    };

export interface DissectReadingContext {
  readonly slug: string | null;
  readonly bookKind?: "novel" | "knowledge" | null;
  readonly ordinal?: number;
  readonly docTitle?: string;
  readonly docPath?: string;
  readonly mode: "browse" | "read" | "doc" | "compare" | "import" | "search";
  readonly compareSelection?: CompareSelectionSnapshot | null;
}

export interface DissectLibraryPanelProps {
  bookId: string;
  personal?: boolean;
  /** 个人库隔离作用域 ID（用于与同屏练笔沙盒共享草稿与阅读书签隔离键）。 */
  personalScopeId?: string;
  compareView?: boolean;
  onCompareViewChange?: (active: boolean) => void;
  compareRunState?: CompareRunState;
  onStudyAction?: (request: StudyAction) => void;
  onOpenGlobalDissect?: (target: DissectChapterTarget) => void;
  skipBookmarkRestore?: boolean;
  onCancelStudyAction?: () => void;
  onSelectedBookChange?: (slug: string | null, kind?: DissectBookKind | null) => void;
  onAvailableBooksChange?: (books: readonly DissectBookIdentity[]) => void;
  onReadingContextChange?: (context: DissectReadingContext) => void;
  onStartPracticeForBook?: (bookTitle: string, techniqueHint?: string, kind?: DissectBookKind) => void;
  onOpenSettings?: () => void;
  sidebarHost?: HTMLElement | null;
  fetchJson?: (path: string, init?: RequestInit) => Promise<unknown>;
  /** 拆书引用和单书分析只预填输入框，由作者确认后发送。 */
  onPrefillNarrator?: (text: string) => void;
  /** 仅供单书练笔明确请求看稿时发送。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
  openDocPath?: string;
  openDocSeq?: number;
  openTargetRequest?: DissectOpenTargetRequest | null;
  onDirtyChange?: (title: string | null) => void;
  defaultSidebarCollapsed?: boolean;
}

type ViewState =
  | { kind: "shelf" }
  | { kind: "import" }
  | { kind: "compare"; focusBook?: DissectBookIdentity | null; focusOrdinal?: number | null }
  | { kind: "search" }
  | {
      kind: "study";
      slug: string;
      bookKind: DissectBookKind;
      ordinal: number;
      preferAnnotationTab?: boolean;
      highlightParagraph?: number;
      highlightQuery?: string;
    }
  | {
      kind: "doc";
      slug: string | null;
      bookKind: DissectBookKind | null;
      path: string;
      title: string;
      highlightQuery?: string;
    };

interface ReturnReadingPosition {
  readonly view: Exclude<ViewState, { kind: "search" }>;
  readonly selectedTarget: DissectBookIdentity | null;
  readonly label: string;
}

type ShelfKindFilter = "all" | "novel" | "knowledge";

function flashElement(el: HTMLElement | null): void {
  if (!el) return;
  if (typeof el.scrollIntoView === "function") {
    el.scrollIntoView({
      block: "start",
      behavior:
        typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
    });
  }
  el.classList.remove("is-flashing");
  void el.offsetWidth;
  el.classList.add("is-flashing");
  window.setTimeout(() => el.classList.remove("is-flashing"), 1900);
}

export function DissectLibraryPanel({
  bookId,
  personal = false,
  personalScopeId,
  compareView,
  onCompareViewChange,
  compareRunState,
  onStudyAction,
  onOpenGlobalDissect,
  skipBookmarkRestore,
  onCancelStudyAction,
  onSelectedBookChange,
  onAvailableBooksChange,
  onReadingContextChange,
  onStartPracticeForBook,
  onOpenSettings,
  sidebarHost,
  fetchJson = defaultFetch,
  onPrefillNarrator,
  onSendToNarrator,
  onDirtyChange,
  openDocPath,
  openDocSeq,
  openTargetRequest,
}: DissectLibraryPanelProps) {
  const base = personal
    ? "/api/novelfork/study/dissect-library"
    : `/api/books/${encodeURIComponent(bookId)}/dissect-library`;
  const effectivePersonalScope = personal ? (personalScopeId || bookId) : undefined;
  const scopeKey = `${personal ? "personal" : "book"}:${effectivePersonalScope ?? bookId}`;

  const [shelfQuery, setShelfQuery] = useState("");
  const [shelfKind, setShelfKind] = useState<ShelfKindFilter>("all");
  const [chapterQuery, setChapterQuery] = useState("");

  const [fullSearchQuery, setFullSearchQuery] = useState("");
  const [fullSearchKind, setFullSearchKind] = useState<DissectSearchKind>("all");
  const [returnPosition, setReturnPosition] = useState<ReturnReadingPosition | null>(null);
  const [compareSelection, setCompareSelection] = useState<CompareSelectionSnapshot | null>(null);

  const [library, setLibrary] = useState<LibraryTree | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<DissectBookIdentity | null>(null);
  const selectedSlug = selectedTarget?.slug ?? null;
  const selectedKind = selectedTarget?.kind ?? null;

  const onSelectedBookChangeRef = useRef(onSelectedBookChange);
  onSelectedBookChangeRef.current = onSelectedBookChange;
  const onAvailableBooksChangeRef = useRef(onAvailableBooksChange);
  onAvailableBooksChangeRef.current = onAvailableBooksChange;
  const onReadingContextChangeRef = useRef(onReadingContextChange);
  onReadingContextChangeRef.current = onReadingContextChange;

  useEffect(() => {
    onSelectedBookChangeRef.current?.(selectedSlug, selectedKind);
  }, [selectedSlug, selectedKind]);

  const [workspace, setWorkspace] = useState<BookWorkspaceResponse | null>(null);
  const [view, setView] = useState<ViewState>(() => (compareView ? { kind: "compare" } : { kind: "shelf" }));

  const [docContent, setDocContent] = useState<{ path: string; content: string; userModified: boolean } | null>(null);
  const [chapterPair, setChapterPair] = useState<B4ChapterPairData | null>(null);
  const [annotationContent, setAnnotationContent] = useState<{
    slug: string;
    bookKind: DissectBookKind;
    ordinal: number;
    path?: string;
    markdown: string | null;
    userModified: boolean;
  } | null>(null);
  const [bookReportSlices, setBookReportSlices] = useState<{
    identityKey: string;
    techniqueMd: string | null;
    hooksMd: string | null;
  } | null>(null);
  const [evidenceDrawerTarget, setEvidenceDrawerTarget] = useState<B4EvidenceTarget | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DissectBookIdentity | null>(null);
  const [edit, setEdit] = useState<{ path: string; title: string; original: string; draft: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const [flashPending, setFlashPending] = useState(false);
  const dirtyTitle = edit && edit.draft !== edit.original ? edit.title : null;

  useEffect(() => {
    onDirtyChange?.(dirtyTitle);
    return () => onDirtyChange?.(null);
  }, [dirtyTitle, onDirtyChange]);

  const books = useMemo(() => listReadingBooks(library?.tree ?? null), [library]);

  const duplicateSlugs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of books) {
      const norm = b.info.slug.normalize().toLowerCase();
      counts.set(norm, (counts.get(norm) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [norm, c] of counts) {
      if (c > 1) dups.add(norm);
    }
    return dups;
  }, [books]);

  useEffect(() => {
    onAvailableBooksChangeRef.current?.(books.map((b) => ({ slug: b.info.slug, kind: b.info.kind })));
  }, [books]);

  // 同步当前真实阅读上下文给右侧研究助手（书架/搜索/导入态严格为 null，绝不暗带旧书）
  useEffect(() => {
    const emit = onReadingContextChangeRef.current;
    if (!emit) return;
    if (view.kind === "study") {
      emit({
        slug: view.slug,
        bookKind: view.bookKind,
        ordinal: view.ordinal,
        mode: "read",
        compareSelection,
      });
    } else if (view.kind === "doc") {
      emit({
        slug: view.slug,
        bookKind: view.bookKind,
        docTitle: view.title,
        docPath: view.path,
        mode: "doc",
        compareSelection,
      });
    } else if (view.kind === "compare") {
      emit({
        slug: null,
        bookKind: null,
        mode: "compare",
        compareSelection,
      });
    } else if (view.kind === "search") {
      emit({
        slug: null,
        bookKind: null,
        mode: "search",
        compareSelection: null,
      });
    } else if (view.kind === "import") {
      emit({
        slug: null,
        bookKind: null,
        mode: "import",
        compareSelection: null,
      });
    } else {
      emit({
        slug: null,
        bookKind: null,
        mode: "browse",
        compareSelection: null,
      });
    }
  }, [view, compareSelection]);

  const leaveEditor = useCallback(
    (next: () => void) => {
      if (saving) return;
      if (dirtyTitle) {
        setPendingSwitch(() => next);
        return;
      }
      setEdit(null);
      setNotice(null);
      next();
    },
    [dirtyTitle, saving],
  );

  const confirmSwitch = () => {
    setPendingSwitch(null);
    setEdit(null);
    setNotice(null);
    pendingSwitch?.();
  };

  const request = useRef(0);
  const deepLink = useRef<string | null>(null);
  const alive = useRef(true);
  const studyContainerRef = useRef<HTMLDivElement>(null);
  const docArticleRef = useRef<HTMLDivElement>(null);
  const reportSliceCacheRef = useRef<Map<string, { techniqueMd: string | null; hooksMd: string | null }>>(
    new Map(),
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current++;
    };
  }, []);

  const filteredBooks = useMemo(() => {
    const q = shelfQuery.trim().toLowerCase();
    return books.filter(({ node, info }) => {
      if (shelfKind !== "all" && info.kind !== shelfKind) return false;
      if (!q) return true;
      const hay = `${node.title} ${info.meta?.author ?? ""} ${info.meta?.category ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [books, shelfKind, shelfQuery]);

  const activeBook = useMemo(
    () =>
      selectedTarget
        ? books.find((entry) => entry.node.title === selectedTarget.slug && entry.info.kind === selectedTarget.kind) ?? null
        : null,
    [books, selectedTarget],
  );

  const workspaceMatchesActive =
    workspace !== null
    && selectedTarget !== null
    && workspace.slug === selectedTarget.slug
    && (!workspace.bookKind || workspace.bookKind === selectedTarget.kind);
  const safeWorkspace = workspaceMatchesActive ? workspace : null;
  const activeMeta = safeWorkspace?.meta ?? activeBook?.info.meta ?? null;
  const totalChapters = activeMeta?.totalChapters ?? 0;

  const refresh = useCallback(async () => {
    const result = (await fetchJson(`${base}/tree`)) as LibraryTree;
    if (!alive.current) return null;
    setLibrary(result);
    return result;
  }, [base, fetchJson]);

  const loadWorkspace = useCallback(
    async (slug: string, expectedKind: DissectBookKind) => {
      try {
        const qs = `?kind=${encodeURIComponent(expectedKind)}`;
        const result = (await fetchJson(
          `${base}/books/${encodeURIComponent(slug)}/workspace${qs}`,
        )) as BookWorkspaceResponse;
        if (!alive.current) return;
        if (result?.bookKind && result.bookKind !== expectedKind) {
          setWorkspace(null);
          return;
        }
        setWorkspace(result);
      } catch {
        if (alive.current) setWorkspace(null);
      }
    },
    [base, fetchJson],
  );

  const loadBookReportSlices = useCallback(
    async (
      slug: string,
      kind: DissectBookKind,
      bookList: ReturnType<typeof listReadingBooks>,
    ) => {
      const idKey = dissectIdentityKey(kind, slug);
      if (kind !== "novel") {
        setBookReportSlices({ identityKey: idKey, techniqueMd: null, hooksMd: null });
        return;
      }
      const cached = reportSliceCacheRef.current.get(idKey);
      if (cached) {
        setBookReportSlices({ identityKey: idKey, ...cached });
        return;
      }
      const entry = bookList.find((b) => b.node.title === slug && b.info.kind === kind);
      const reportGroup = entry?.info.docGroups.find((g) => g.group === "报告");
      const techDoc = reportGroup?.docs.find((d) => d.title === "技法库");
      const hooksDoc = reportGroup?.docs.find((d) => d.title === "情绪与钩子");
      const readOptional = async (docPath: string | undefined) => {
        if (!docPath) return null;
        try {
          const r = (await fetchJson(`${base}/doc?path=${encodeURIComponent(docPath)}`)) as {
            content?: string;
          };
          return typeof r?.content === "string" ? r.content : null;
        } catch {
          return null;
        }
      };
      const [techniqueMd, hooksMd] = await Promise.all([
        readOptional(techDoc?.path),
        readOptional(hooksDoc?.path),
      ]);
      if (!alive.current) return;
      reportSliceCacheRef.current.set(idKey, { techniqueMd, hooksMd });
      setBookReportSlices({ identityKey: idKey, techniqueMd, hooksMd });
    },
    [base, fetchJson],
  );

  // ─── 打开 B4 单书拆书与隔离练笔台（按 slug + kind + ordinal 精确加载） ────────
  const openBookStudyDirect = useCallback(
    async (
      slug: string,
      ordinal = 1,
      options?: {
        explicitKind?: DissectBookKind;
        highlightParagraph?: number;
        highlightQuery?: string;
        preferAnnotationTab?: boolean;
        bookListOverride?: ReturnType<typeof listReadingBooks>;
      },
    ) => {
      const seq = ++request.current;
      setError(null);
      const list = options?.bookListOverride ?? books;
      const entry = options?.explicitKind
        ? list.find((b) => b.node.title === slug && b.info.kind === options.explicitKind)
        : list.find((b) => b.node.title === slug && (!selectedKind || b.info.kind === selectedKind))
          ?? list.find((b) => b.node.title === slug);
      const resolvedKind: DissectBookKind =
        options?.explicitKind ?? entry?.info.kind ?? selectedKind ?? "novel";
      const safeOrd = Math.max(1, Math.trunc(ordinal || 1));

      setSelectedTarget({ slug, kind: resolvedKind });
      setChapterPair(null);
      setAnnotationContent(null);
      onCompareViewChange?.(false);
      saveDissectBookmark(scopeKey, {
        slug,
        kind: resolvedKind,
        ordinal: safeOrd,
        activeInDesk: true,
      });

      setView({
        kind: "study",
        slug,
        bookKind: resolvedKind,
        ordinal: safeOrd,
        ...(options?.preferAnnotationTab ? { preferAnnotationTab: true } : {}),
        ...(options?.highlightParagraph ? { highlightParagraph: options.highlightParagraph } : {}),
        ...(options?.highlightQuery ? { highlightQuery: options.highlightQuery } : {}),
      });

      if (!workspaceMatchesActive || workspace?.slug !== slug || workspace?.bookKind !== resolvedKind) {
        void loadWorkspace(slug, resolvedKind);
      }
      void loadBookReportSlices(slug, resolvedKind, list);

      const info = entry?.info ?? null;
      const isAnnotated = info ? info.annotatedOrdinals.includes(safeOrd) : false;
      const bookPath =
        entry?.node.path ?? `story/dissect-library/${resolvedKind === "knowledge" ? "知识书" : "小说"}/${slug}`;
      const annPath = annotationDocPath(bookPath, safeOrd);

      const annPromise = isAnnotated
        ? (fetchJson(`${base}/doc?path=${encodeURIComponent(annPath)}`) as Promise<{
            content: string;
            userModified?: boolean;
          }>).catch(() => null)
        : Promise.resolve(null);

      const kindParam = `?kind=${encodeURIComponent(resolvedKind)}`;
      const pairPromise = (
        fetchJson(
          `${base}/books/${encodeURIComponent(slug)}/chapters/${safeOrd}${kindParam}`,
        ) as Promise<ChapterPairResponse>
      ).catch((err: unknown) => ({ __err: err } as const));

      const [annRes, pairRes] = await Promise.all([annPromise, pairPromise]);
      if (!alive.current || request.current !== seq) return;

      if (annRes && typeof annRes.content === "string") {
        setAnnotationContent({
          slug,
          bookKind: resolvedKind,
          ordinal: safeOrd,
          path: annPath,
          markdown: annRes.content,
          userModified: annRes.userModified === true,
        });
      } else {
        setAnnotationContent({
          slug,
          bookKind: resolvedKind,
          ordinal: safeOrd,
          markdown: null,
          userModified: false,
        });
      }

      if (pairRes && !("__err" in pairRes)) {
        setChapterPair({
          ...pairRes,
          chapterNumber: Number.isFinite(pairRes.chapterNumber) ? pairRes.chapterNumber : safeOrd,
        });
      } else if (annRes && typeof annRes.content === "string") {
        // 当仅存在批注文档时，从批注段原文合成只读段落快照，保证技法卡片与原文核验完整可用
        const parsedAnn = parseAnnotationMarkdown(annRes.content);
        const derivedParas = parsedAnn?.segments.map((s) => s.source) ?? [];
        setChapterPair({
          slug,
          bookKind: resolvedKind,
          chapterNumber: safeOrd,
          title: parsedAnn?.title || `第${safeOrd}章`,
          sourceText: derivedParas.join("\n\n"),
          paragraphs: derivedParas,
          analysisPath: annPath,
          analysisContent: "",
          metrics: { words: derivedParas.join("").length },
        });
      } else if (pairRes && "__err" in pairRes) {
        const cause = pairRes.__err;
        setError(cause instanceof Error ? cause.message : "读取本章失败");
      }
    },
    [
      base,
      books,
      fetchJson,
      loadBookReportSlices,
      loadWorkspace,
      onCompareViewChange,
      scopeKey,
      selectedKind,
      workspace,
      workspaceMatchesActive,
    ],
  );

  // 初始加载：若有活跃阅读书签则自动恢复到 B4 研习台对应章/节；否则进入干净的个人书架
  useEffect(() => {
    const seq = ++request.current;
    reportSliceCacheRef.current.clear();
    setLibrary(null);
    setSelectedTarget(null);
    setEdit(null);
    setPendingSwitch(null);
    setWorkspace(null);
    setChapterPair(null);
    setDocContent(null);
    setAnnotationContent(null);
    setEvidenceDrawerTarget(null);
    setView(compareView ? { kind: "compare" } : { kind: "shelf" });
    void refresh()
      .then((res) => {
        if (!res || !alive.current || request.current !== seq) return;
        const all = listReadingBooks(res.tree);
        if (compareView || openDocPath || openTargetRequest || skipBookmarkRestore) return;
        const bookmark = readDissectBookmark(scopeKey);
        if (bookmark?.activeInDesk) {
          const matched = all.find(
            (b) => b.node.title === bookmark.slug && b.info.kind === bookmark.kind,
          );
          if (matched) {
            void openBookStudyDirect(matched.node.title, bookmark.ordinal, {
              explicitKind: matched.info.kind,
              bookListOverride: all,
            });
          }
        }
      })
      .catch((e: unknown) => {
        if (alive.current) setError(e instanceof Error ? e.message : "读取拆书库失败");
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, personal, scopeKey]);

  // 响应外部顶栏切换「多书横评 / 拆书库」
  useEffect(() => {
    if (compareView === undefined) return;
    if (compareView && view.kind !== "compare") {
      setView({ kind: "compare" });
    } else if (!compareView && view.kind === "compare") {
      if (selectedTarget) {
        const savedOrd = readSavedBookOrdinal(scopeKey, selectedTarget.kind, selectedTarget.slug) ?? 1;
        void openBookStudyDirect(selectedTarget.slug, savedOrd, {
          explicitKind: selectedTarget.kind,
        });
      } else {
        setView({ kind: "shelf" });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compareView]);

  const openDocDirect = useCallback(
    async (
      path: string,
      title: string,
      explicitSlug?: string | null,
      highlightQuery?: string,
      explicitKind?: DissectBookKind | null,
    ) => {
      const seq = ++request.current;
      setError(null);
      const parts = path.split("/");
      const pathKind: DissectBookKind | null =
        parts[2] === "知识书" ? "knowledge" : parts[2] === "小说" ? "novel" : null;
      const slug = explicitSlug !== undefined
        ? explicitSlug
        : pathKind && parts[3]
          ? parts[3]
          : null;
      const resolvedKind: DissectBookKind | null =
        slug === null ? null : (explicitKind ?? pathKind ?? selectedKind ?? "novel");
      setDocContent(null);
      onCompareViewChange?.(false);
      setView({
        kind: "doc",
        slug,
        bookKind: resolvedKind,
        path,
        title,
        ...(highlightQuery ? { highlightQuery } : {}),
      });
      if (!slug || !resolvedKind) {
        setSelectedTarget(null);
        setWorkspace(null);
      }
      try {
        const result = (await fetchJson(`${base}/doc?path=${encodeURIComponent(path)}`)) as {
          content: string;
          userModified?: boolean;
        };
        if (!alive.current || request.current !== seq) return;
        setDocContent({ path, content: result.content, userModified: result.userModified === true });
        if (slug && resolvedKind) {
          setSelectedTarget({ slug, kind: resolvedKind });
          if (!workspaceMatchesActive || workspace?.slug !== slug) void loadWorkspace(slug, resolvedKind);
        }
      } catch (e) {
        if (alive.current && request.current === seq) {
          setError(e instanceof Error ? e.message : "读取文档失败");
        }
      }
    },
    [base, fetchJson, loadWorkspace, onCompareViewChange, selectedKind, workspace, workspaceMatchesActive],
  );

  useWritingProgressRefresh(
    bookId,
    () => {
      reportSliceCacheRef.current.clear();
      void refresh().catch(() => {});
      if (selectedTarget) void loadWorkspace(selectedTarget.slug, selectedTarget.kind);
      if (edit || pendingSwitch) return;
      if (view.kind === "doc") void openDocDirect(view.path, view.title, view.slug, undefined, view.bookKind);
      if (view.kind === "study") {
        void openBookStudyDirect(view.slug, view.ordinal, {
          explicitKind: view.bookKind,
          preferAnnotationTab: view.preferAnnotationTab,
        });
      }
    },
    { scopes: ["dissect", "mechanism"], debounceMs: 150 },
  );

  const openBookStudy = useCallback(
    (
      slug: string,
      ordinal = 1,
      explicitKind?: DissectBookKind,
      highlightParagraph?: number,
      highlightQuery?: string,
      preferAnnotationTab?: boolean,
    ) => {
      leaveEditor(() => {
        void openBookStudyDirect(slug, ordinal, {
          explicitKind,
          highlightParagraph,
          highlightQuery,
          preferAnnotationTab,
        });
      });
    },
    [leaveEditor, openBookStudyDirect],
  );

  const returnToShelf = useCallback(() => {
    leaveEditor(() => {
      request.current++;
      setError(null);
      markDissectReturnedToShelf(scopeKey);
      onCompareViewChange?.(false);
      setView({ kind: "shelf" });
    });
  }, [leaveEditor, onCompareViewChange, scopeKey]);

  const openDoc = useCallback(
    (
      path: string,
      title: string,
      explicitSlug?: string | null,
      highlightQuery?: string,
      explicitKind?: DissectBookKind | null,
    ) => {
      leaveEditor(() => {
        void openDocDirect(path, title, explicitSlug, highlightQuery, explicitKind);
      });
    },
    [leaveEditor, openDocDirect],
  );

  const openLinkedDoc = useCallback(
    (path: string) => {
      leaveEditor(() => {
        const parts = path.split("/");
        const pathKind: DissectBookKind | null =
          parts[2] === "知识书" ? "knowledge" : parts[2] === "小说" ? "novel" : null;
        const slug = pathKind && parts[3] ? parts[3] : null;
        const title = (parts.at(-1) ?? path).replace(/\.md$/u, "");
        const isAnnotation = parts.at(-3) === "精读" && parts.at(-2) === "批注";
        const ordinal = isAnnotation ? annotationOrdinalOf(title) : null;
        setFlashPending(true);
        if (slug && ordinal) {
          void openBookStudyDirect(slug, ordinal, {
            explicitKind: pathKind ?? undefined,
            preferAnnotationTab: true,
          });
        } else {
          void openDocDirect(path, title, slug, undefined, pathKind);
        }
      });
    },
    [leaveEditor, openBookStudyDirect, openDocDirect],
  );

  const targetReqHandled = useRef<number>(0);

  useEffect(() => {
    if (!openTargetRequest || !library) return;
    if (targetReqHandled.current === openTargetRequest.seq) return;
    targetReqHandled.current = openTargetRequest.seq;
    const { slug, kind, ordinal } = openTargetRequest;
    const match = books.find((b) => b.info.slug === slug && b.info.kind === kind);
    if (!match) {
      setError(
        `《${slug}》（${kind === "knowledge" ? "知识书" : "小说"}）已不在当前拆书库中，无法打开原书；历史分析结论仍可正常阅读。`,
      );
      return;
    }
    const total = match.info.meta?.totalChapters;
    if (ordinal && total && ordinal > total) {
      setError(`《${slug}》没有第 ${ordinal} ${unitLabelForKind(kind)}，请重新选择。`);
      return;
    }
    leaveEditor(() => {
      const targetOrd =
        typeof ordinal === "number" && ordinal >= 1
          ? ordinal
          : (readSavedBookOrdinal(scopeKey, kind, slug) ?? 1);
      void openBookStudyDirect(slug, targetOrd, { explicitKind: kind });
    });
  }, [openTargetRequest, library, books, leaveEditor, openBookStudyDirect, scopeKey]);

  useEffect(() => {
    if (!openDocPath) {
      deepLink.current = null;
      return;
    }
    const key = `${bookId}:${openDocPath}:${openDocSeq ?? 0}`;
    if (!library || deepLink.current === key) return;
    deepLink.current = key;
    openLinkedDoc(openDocPath);
  }, [bookId, library, openDocPath, openDocSeq, openLinkedDoc]);

  useEffect(() => {
    if (personal) return;
    const handler = (event: Event) => {
      const path = (event as CustomEvent<{ path?: string }>).detail?.path;
      if (path && alive.current) openLinkedDoc(path);
    };
    window.addEventListener("novelfork:open-dissect-doc", handler);
    return () => window.removeEventListener("novelfork:open-dissect-doc", handler);
  }, [openLinkedDoc, personal]);

  useEffect(() => {
    if (!flashPending) return;
    const ready =
      (view.kind === "doc" && docContent?.path === view.path)
      || (view.kind === "study"
        && ((chapterPair && chapterPair.slug === view.slug && chapterPair.chapterNumber === view.ordinal)
          || (annotationContent && annotationContent.slug === view.slug && annotationContent.ordinal === view.ordinal)));
    if (!ready) return;
    const frame = requestAnimationFrame(() => {
      setFlashPending(false);
      if (view.kind === "study") {
        scrollToDissectSegment(studyContainerRef.current, 1);
      } else {
        flashElement(docArticleRef.current);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [flashPending, view, docContent, chapterPair, annotationContent]);

  const openImport = () => {
    leaveEditor(() => {
      request.current++;
      setError(null);
      onCompareViewChange?.(false);
      setView({ kind: "import" });
    });
  };

  const openCompare = (focusBook?: DissectBookIdentity | null, focusOrdinal?: number | null) => {
    leaveEditor(() => {
      request.current++;
      setError(null);
      onCompareViewChange?.(true);
      setView({
        kind: "compare",
        focusBook: focusBook ?? selectedTarget,
        focusOrdinal: focusOrdinal ?? null,
      });
    });
  };

  const describeCurrentPosition = (): ReturnReadingPosition | null => {
    if (view.kind === "search") return returnPosition;
    if (view.kind === "study") {
      const unit = unitLabelForKind(view.bookKind);
      return {
        view,
        selectedTarget,
        label: `《${view.slug}》第 ${view.ordinal} ${unit}`,
      };
    }
    if (view.kind === "doc") {
      return {
        view,
        selectedTarget,
        label: view.slug ? `《${view.slug}》· ${view.title}` : view.title,
      };
    }
    if (view.kind === "compare") {
      return { view, selectedTarget, label: "多书横评" };
    }
    if (view.kind === "shelf") {
      return { view, selectedTarget, label: "个人参考书架" };
    }
    return null;
  };

  const openFullSearch = (seedQuery?: string) => {
    const saved = describeCurrentPosition();
    leaveEditor(() => {
      if (saved && view.kind !== "search") {
        setReturnPosition(saved);
      }
      if (typeof seedQuery === "string") {
        setFullSearchQuery(seedQuery);
      }
      onCompareViewChange?.(false);
      setView({ kind: "search" });
    });
  };

  const restoreReadingPosition = () => {
    if (!returnPosition) {
      if (selectedTarget) {
        const ord = readSavedBookOrdinal(scopeKey, selectedTarget.kind, selectedTarget.slug) ?? 1;
        openBookStudy(selectedTarget.slug, ord, selectedTarget.kind);
      } else {
        setView({ kind: "shelf" });
      }
      return;
    }
    const target = returnPosition;
    setReturnPosition(null);
    leaveEditor(() => {
      if (target.view.kind === "study") {
        void openBookStudyDirect(target.view.slug, target.view.ordinal, {
          explicitKind: target.view.bookKind,
          highlightParagraph: target.view.highlightParagraph,
          preferAnnotationTab: target.view.preferAnnotationTab,
        });
      } else if (target.view.kind === "doc") {
        void openDocDirect(
          target.view.path,
          target.view.title,
          target.view.slug,
          undefined,
          target.view.bookKind,
        );
      } else if (target.view.kind === "compare") {
        onCompareViewChange?.(true);
        setView(target.view);
      } else {
        setView(target.view);
      }
    });
  };

  const handleSelectSearchHit = (hit: DissectSearchHit, activeKeyword: string) => {
    if ((hit.type === "source" || hit.type === "annotation") && hit.slug && hit.chapterNumber) {
      openBookStudy(
        hit.slug,
        hit.chapterNumber,
        hit.bookKind ?? undefined,
        hit.paragraph ?? undefined,
        activeKeyword,
        hit.type === "annotation",
      );
      return;
    }
    if (hit.path) {
      openDoc(hit.path, hit.title, hit.slug, activeKeyword, hit.bookKind ?? null);
    }
  };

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
      reportSliceCacheRef.current.clear();
      setDocContent((doc) => (doc?.path === path ? { ...doc, content: draft } : doc));
      setChapterPair((pair) => (pair?.analysisPath === path ? { ...pair, analysisContent: draft } : pair));
      setAnnotationContent((ann) => (ann?.path === path ? { ...ann, markdown: draft } : ann));
      setEdit(null);
      setPendingSwitch(null);
      setNotice("拆书笔记已保存");
      void refresh().catch(() => {});
    } catch (e) {
      if (alive.current && request.current === seq) {
        setError(e instanceof Error ? e.message : "保存失败，修改仍保留");
      }
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  const quoteToNarrator = useCallback(
    (label: string, body: string) => onPrefillNarrator?.(wrapQuoteForNarrator(label, body)),
    [onPrefillNarrator],
  );

  const canAnalyze = personal ? !!onStudyAction : !!onPrefillNarrator;

  const analyze = (req: StudyAction) => {
    if (personal) return onStudyAction?.(req);
    if (req.action === "read") {
      onPrefillNarrator?.(buildReadChapterCommand(req.slug, req.ordinal ?? 1, unitLabelForKind(req.bookKind ?? "novel")));
      return;
    }
    onPrefillNarrator?.(buildCompareCommand(
      req.slugs.map((slug, i) => ({ slug, kind: req.bookKinds[i]! })),
      COMPARE_DIMENSION_META[req.focusDimension ?? "opening"].label,
      req.chapterOrdinal,
    ));
  };

  const nextUnreadOrdinal = useMemo(() => {
    const annotated = activeBook?.info.annotatedOrdinals ?? [];
    const base1 = annotated.length > 0 ? Math.max(...annotated) + 1 : 1;
    return totalChapters > 0 ? Math.min(base1, totalChapters) : base1;
  }, [activeBook, totalChapters]);

  const completedList = useMemo(
    () => (activeBook ? (personal ? activeBook.info.studiedOrdinals : activeBook.info.annotatedOrdinals) : []),
    [activeBook, personal],
  );
  const completedSet = useMemo(() => new Set(completedList), [completedList]);
  const bookFullyRead = totalChapters > 0 && completedList.length >= totalChapters;
  const comparisons = useMemo(() => (personal ? studyNotes(library?.tree ?? null) : []), [personal, library]);

  const treeDerivedChapters = useMemo(() => {
    if (!activeBook) return [];
    const groupName = activeBook.info.kind === "knowledge" ? "学习分析" : "逐章拆解";
    const group = activeBook.info.docGroups.find((g) => g.group === groupName);
    if (!group) return [];
    const rows: DissectChapterSummaryMetric[] = [];
    for (const doc of group.docs) {
      const m = /^第(\d+)[章节]/u.exec(doc.title.trim());
      const num = m ? Number(m[1]) : NaN;
      if (!Number.isSafeInteger(num) || num < 1) continue;
      rows.push({
        number: num,
        title: doc.title,
        words: doc.wordCount,
        dialogueRatio: 0,
        tension: 0,
        conflictDensity: 0,
        hookCount: 0,
        rhythmScore: 0,
        avgSentenceLength: 0,
        head: "",
        tail: "",
        hooks: [],
        refined: false,
      });
    }
    return rows.sort((a, b) => a.number - b.number);
  }, [activeBook]);

  const filteredWorkspaceChapters = useMemo(() => {
    const list = safeWorkspace?.chapters?.length ? safeWorkspace.chapters : treeDerivedChapters;
    const q = chapterQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((ch) => `${ch.number} ${ch.title}`.toLowerCase().includes(q));
  }, [safeWorkspace?.chapters, treeDerivedChapters, chapterQuery]);

  const handleAnchorJump = useCallback(
    (target: AnchorJumpTarget) => {
      if (view.kind === "study") {
        if (target.ordinal === view.ordinal) {
          scrollToDissectSegment(studyContainerRef.current, target.paragraph);
          return;
        }
        openBookStudy(view.slug, target.ordinal, view.bookKind, target.paragraph);
        return;
      }
      if (view.kind === "doc" && view.slug) {
        openBookStudy(view.slug, target.ordinal, view.bookKind ?? undefined, target.paragraph);
      }
    },
    [view, openBookStudy],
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

  // 后端现已支持 DELETE /books/:targetSlug?kind=novel|knowledge 精确双向删除，移除旧版同名拦截
  const removeDirect = async (target: DissectBookIdentity) => {
    setBusy(true);
    try {
      await fetchJson(
        `${base}/books/${encodeURIComponent(target.slug)}?kind=${encodeURIComponent(target.kind)}`,
        { method: "DELETE" },
      );
      if (!alive.current) return;
      reportSliceCacheRef.current.delete(dissectIdentityKey(target.kind, target.slug));
      if (selectedTarget?.slug === target.slug && selectedTarget?.kind === target.kind) {
        setChapterPair(null);
        setAnnotationContent(null);
        setWorkspace(null);
        setSelectedTarget(null);
      }
      markDissectReturnedToShelf(scopeKey);
      setView({ kind: "shelf" });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const confirmRemove = () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (target) leaveEditor(() => void removeDirect(target));
  };

  const editable =
    view.kind === "doc" && docContent && view.title !== "证据档案"
      ? { path: docContent.path, title: view.title, content: docContent.content }
      : view.kind === "study" && annotationContent?.path && annotationContent.markdown !== null
        ? {
            path: annotationContent.path,
            title: `第 ${view.ordinal} 章批注`,
            content: annotationContent.markdown,
          }
        : view.kind === "study" && chapterPair?.analysisPath
          ? {
              path: chapterPair.analysisPath,
              title: `第 ${view.ordinal} 章笔记`,
              content: chapterPair.analysisContent,
            }
          : null;

  const editForm = edit ? (
    <Textarea
      aria-label="拆书笔记 Markdown"
      className="min-h-64 flex-1 resize-y rounded-none border-0 bg-background px-5 py-4 font-mono text-xs leading-relaxed focus-visible:ring-0"
      value={edit.draft}
      readOnly={saving}
      onChange={(event) => {
        const draft = event.target.value;
        setEdit((current) => current && { ...current, draft });
      }}
    />
  ) : null;

  const activeDocUserModified = view.kind === "doc" && docContent?.userModified === true;
  const activeStudyUserModified = view.kind === "study" && annotationContent?.userModified === true;

  // 仅当外部宿主显式传入 sidebarHost 时才挂载门户目录；正式主舞台保持纯净 B4 书房布局
  const portalSidebar = sidebarHost ? (
    <aside className="flex h-full flex-col bg-card p-2.5 text-xs" aria-label="拆书书架速览">
      {books.map(({ node, info }) => (
        <button
          key={node.path}
          type="button"
          onClick={() => openBookStudy(node.title, 1, info.kind)}
          className="flex min-h-8 items-center justify-between rounded px-2 py-1 text-left hover:bg-muted"
        >
          <span className="truncate font-medium text-foreground">《{node.title}》</span>
          <Badge variant="outline" className="text-2xs">
            {info.kind === "knowledge" ? "知识书" : "小说"}
          </Badge>
        </button>
      ))}
    </aside>
  ) : null;

  const activeIdentityKey =
    view.kind === "study" ? dissectIdentityKey(view.bookKind, view.slug) : "";

  return (
    <section
      className="relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      aria-label="拆书阅览室工作面"
      data-testid="dissect-library-panel"
    >
      {sidebarHost && portalSidebar ? createPortal(portalSidebar, sidebarHost) : null}

      {/* 文档/导入/编辑/搜索态顶栏（B4 书架与 B4 研习台各自拥有完整书房页头，不叠加双重工具条） */}
      {(view.kind === "doc"
        || view.kind === "import"
        || Boolean(edit)
        || activeDocUserModified
        || activeStudyUserModified) ? (
        <header className="flex h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--nf-hairline)] bg-card px-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            {view.kind === "doc" ? (
              <>
                {returnPosition ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="dissect-return-reading-btn"
                    className="h-8 gap-1 px-2.5 text-xs text-primary"
                    onClick={restoreReadingPosition}
                  >
                    <ArrowLeft className="size-3.5" />
                    <span>返回 {returnPosition.label}</span>
                  </Button>
                ) : null}
                {personal && fullSearchQuery.trim() ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="dissect-back-to-search-btn"
                    className="h-8 px-2 text-xs"
                    onClick={() => setView({ kind: "search" })}
                  >
                    检索结果
                  </Button>
                ) : null}
                {view.slug && view.bookKind ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    onClick={() => {
                      const ord = readSavedBookOrdinal(scopeKey, view.bookKind!, view.slug!) ?? 1;
                      openBookStudy(view.slug!, ord, view.bookKind!);
                    }}
                  >
                    <ChevronLeft className="mr-0.5 size-3.5" />
                    <span>返回《{view.slug}》研习台</span>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    onClick={returnToShelf}
                  >
                    <ChevronLeft className="mr-0.5 size-3.5" />
                    <span>书架</span>
                  </Button>
                )}
                <h2 className="nf-display truncate text-base font-semibold text-foreground">
                  {view.slug ? `《${view.slug}》· ` : ""}
                  {view.title}
                </h2>
              </>
            ) : view.kind === "import" ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-xs"
                  onClick={returnToShelf}
                >
                  <ChevronLeft className="mr-0.5 size-3.5" />
                  <span>返回书架</span>
                </Button>
                <h2 className="nf-display truncate text-base font-semibold text-foreground">
                  导入参考书
                </h2>
              </>
            ) : edit ? (
              <span className="text-xs font-semibold text-foreground">
                正在编辑：{edit.title}
              </span>
            ) : null}

            {(activeBook?.info.userModified || activeDocUserModified || activeStudyUserModified) ? (
              <Badge
                variant="outline"
                className="h-5 shrink-0 border-warning/40 px-1.5 text-2xs text-warning"
              >
                你改过这份笔记，AI 重跑不会覆盖
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {personal && books.length > 0 && view.kind === "doc" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="header-fulltext-search-btn"
                className="h-8 gap-1 text-xs"
                onClick={() => openFullSearch()}
              >
                <Search className="size-3.5" />
                <span>跨书检索</span>
              </Button>
            ) : null}

            {edit ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 text-xs"
                  onClick={() => leaveEditor(() => {})}
                  disabled={saving}
                >
                  退出编辑
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 text-xs"
                  onClick={() => void saveEdit()}
                  disabled={!dirtyTitle || saving}
                >
                  {saving ? "保存中…" : "保存笔记"}
                </Button>
              </>
            ) : view.kind === "doc" && editable ? (
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1 text-xs"
                onClick={() => startEditing(editable.path, editable.title, editable.content)}
              >
                <Pencil className="size-3.5" />
                <span>编辑笔记</span>
              </Button>
            ) : null}

            {onPrefillNarrator && view.kind === "doc" && docContent ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 gap-1 text-xs"
                onClick={() => quoteToNarrator(view.title, docContent.content)}
              >
                <Quote className="size-3.5" />
                <span>{onStudyAction ? "引用给研究助手" : "引用给叙述者"}</span>
              </Button>
            ) : null}
          </div>
        </header>
      ) : null}

      {/* 全局温和提示 / 未保存拦截 / 错误 / 页内删除确认条 */}
      {notice ? (
        <p
          role="status"
          className="shrink-0 border-b border-border/60 bg-primary/5 px-5 py-2 text-xs text-primary"
        >
          {notice}
        </p>
      ) : null}
      {pendingSwitch ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/10 px-5 py-2 text-xs">
          <p role="alert" className="flex-1 font-medium text-foreground">
            「{dirtyTitle}」有未保存修改。
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 text-xs"
            onClick={() => setPendingSwitch(null)}
          >
            留在此页
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            onClick={confirmSwitch}
            disabled={saving}
          >
            放弃修改
          </Button>
        </div>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-5 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}
      {deleteTarget ? (
        <div
          role="alert"
          data-testid="dissect-delete-confirm"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-destructive/40 bg-destructive/10 px-5 py-2.5 text-xs"
        >
          <span className="min-w-0 flex-1 text-destructive">
            确认删除《{deleteTarget.slug}》（{deleteTarget.kind === "knowledge" ? "知识书" : "小说"}）的全部拆书文档与原文快照？此操作不可撤销。
          </span>
          <Button
            size="xs"
            variant="destructive"
            className="h-8 px-2.5 text-xs"
            disabled={busy}
            onClick={confirmRemove}
          >
            确认删除
          </Button>
          <Button
            size="xs"
            variant="outline"
            className="h-8 px-2.5 text-xs"
            disabled={busy}
            onClick={() => setDeleteTarget(null)}
          >
            取消
          </Button>
        </div>
      ) : null}

      {/* 1. 个人参考书架（负责管理） */}
      {view.kind === "shelf" ? (
        <B4PersonalBookshelf
          scopeKey={scopeKey}
          personal={personal}
          loading={!library && !error}
          books={books}
          filteredBooks={filteredBooks}
          duplicateSlugs={duplicateSlugs}
          comparisons={comparisons}
          shelfQuery={shelfQuery}
          shelfKind={shelfKind}
          canAnalyze={canAnalyze}
          busy={busy}
          onShelfQueryChange={setShelfQuery}
          onShelfKindChange={setShelfKind}
          onEnterBookStudy={(slug, kind, ord) => openBookStudy(slug, ord ?? 1, kind)}
          onOpenDoc={(path, title, slug, kind) => openDoc(path, title, slug, undefined, kind)}
          onOpenImport={openImport}
          onOpenSearch={personal ? () => openFullSearch() : undefined}
          onOpenCompare={() => openCompare()}
          onRequestDelete={(target) => setDeleteTarget(target)}
        />
      ) : null}

      {/* 2. B4 拆书与隔离练笔台（阅读区负责学习 + 练笔区负责实践，同屏闭环） */}
      {view.kind === "study" ? (
        <div ref={studyContainerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {personal && books.length > 0 ? (
            <div className="sr-only">
              <button
                type="button"
                data-testid="header-fulltext-search-btn"
                onClick={() => openFullSearch()}
              >
                跨书检索
              </button>
            </div>
          ) : null}
          <B4StudyDesk
            bookId={bookId}
            personalScopeId={effectivePersonalScope}
            personal={personal}
            slug={view.slug}
            bookKind={view.bookKind}
            isDuplicateSlug={duplicateSlugs.has(view.slug.normalize().toLowerCase())}
            activeBook={activeBook}
            activeMeta={activeMeta}
            essence={safeWorkspace?.essence ?? null}
            ordinal={view.ordinal}
            totalChapters={totalChapters}
            workspaceChapters={filteredWorkspaceChapters}
            chapterQuery={chapterQuery}
            onChapterQueryChange={setChapterQuery}
            completedOrdinals={completedSet}
            chapterPair={
              chapterPair && chapterPair.slug === view.slug && chapterPair.chapterNumber === view.ordinal
                ? chapterPair
                : null
            }
            annotationMarkdown={
              annotationContent
              && annotationContent.slug === view.slug
              && annotationContent.ordinal === view.ordinal
                ? annotationContent.markdown
                : null
            }
            techniqueReportMarkdown={
              bookReportSlices?.identityKey === activeIdentityKey
                ? bookReportSlices.techniqueMd
                : null
            }
            hooksReportMarkdown={
              bookReportSlices?.identityKey === activeIdentityKey
                ? bookReportSlices.hooksMd
                : null
            }
            preferAnnotationTab={view.preferAnnotationTab}
            highlightParagraph={view.highlightParagraph}
            highlightQuery={view.highlightQuery}
            returnLabel={returnPosition?.label ?? null}
            showBackToSearch={Boolean(personal && fullSearchQuery.trim())}
            canAnalyze={canAnalyze}
            bookFullyRead={bookFullyRead}
            nextUnreadOrdinal={nextUnreadOrdinal}
            hasMultipleBooks={books.length >= 2}
            editForm={editForm}
            onStartEditNote={
              editable ? () => startEditing(editable.path, editable.title, editable.content) : undefined
            }
            fetchJson={fetchJson}
            onBackToShelf={returnToShelf}
            onReturnReading={restoreReadingPosition}
            onBackToSearch={personal ? () => setView({ kind: "search" }) : undefined}
            onOpenChapter={(nextOrd, highlightPara, preferAnn) =>
              openBookStudy(view.slug, nextOrd, view.bookKind, highlightPara, undefined, preferAnn)
            }
            onOpenEvidenceDrawer={(target) => setEvidenceDrawerTarget(target)}
            onOpenDoc={(path, title) => openDoc(path, title, view.slug, undefined, view.bookKind)}
            onOpenCompare={() => openCompare({ slug: view.slug, kind: view.bookKind }, null)}
            onOpenGlobalDissect={onOpenGlobalDissect
              ? () => onOpenGlobalDissect({ slug: view.slug, kind: view.bookKind, ordinal: view.ordinal })
              : undefined}
            onAnalyzeChapter={(targetOrd) =>
              analyze({
                action: "read",
                slug: view.slug,
                bookKind: view.bookKind,
                ...(typeof targetOrd === "number" ? { ordinal: targetOrd } : {}),
              })
            }
            onAnchorJump={handleAnchorJump}
            onQuoteSegment={onPrefillNarrator ? quoteSegment : undefined}
            onQuoteText={onPrefillNarrator ? quoteToNarrator : undefined}
            onSendToNarrator={onSendToNarrator}
            onOpenFullPractice={
              onStartPracticeForBook
                ? () => onStartPracticeForBook(view.slug, undefined, view.bookKind)
                : undefined
            }
            onRequestDeleteBook={() => setDeleteTarget({ slug: view.slug, kind: view.bookKind })}
          />
        </div>
      ) : null}

      {/* 3. 导入参考书 */}
      {view.kind === "import" ? (
        <DissectImportForm
          base={base}
          personal={personal}
          fetchJson={fetchJson}
          referenceFiles={library?.referenceFiles ?? []}
          onCancel={returnToShelf}
          onSaved={(slug, savedKind) => {
            if (!alive.current) return;
            void refresh()
              .then((res) => {
                if (!alive.current) return;
                const list = res ? listReadingBooks(res.tree) : books;
                void openBookStudyDirect(slug, 1, {
                  explicitKind: savedKind,
                  bookListOverride: list,
                });
                setNotice(
                  `已入库《${slug}》（${savedKind === "knowledge" ? "知识书" : "小说"}），已为你翻开第 1 ${savedKind === "knowledge" ? "节" : "章"}拆书与练笔案头。`,
                );
              })
              .catch(() => {
                if (alive.current) {
                  void openBookStudyDirect(slug, 1, { explicitKind: savedKind });
                }
              });
          }}
        />
      ) : null}

      {/* 4. 跨书全文检索 */}
      {view.kind === "search" ? (
        <DissectLibrarySearchView
          base={base}
          query={fullSearchQuery}
          kind={fullSearchKind}
          returnLabel={returnPosition?.label ?? null}
          fetchJson={fetchJson}
          onQueryChange={setFullSearchQuery}
          onKindChange={setFullSearchKind}
          onSelectHit={handleSelectSearchHit}
          onReturnReading={restoreReadingPosition}
        />
      ) : null}

      {/* 5. 多书横评工作台 */}
      {view.kind === "compare" ? (
        <DissectCompareBoard
          base={base}
          scopeKey={scopeKey}
          personal={personal}
          books={books}
          compareNotes={comparisons}
          fetchJson={fetchJson}
          initialFocusBook={view.focusBook}
          initialChapterOrdinal={view.focusOrdinal}
          compareRunState={compareRunState}
          onSelectionChange={setCompareSelection}
          onRunAiCompare={
            canAnalyze
              ? (sel) =>
                  analyze({
                    action: "compare",
                    slugs: sel.slugs,
                    bookKinds: sel.bookKinds,
                    focusDimension: sel.focusDimension,
                    ...(sel.lens === "chapter" && sel.chapterOrdinal
                      ? { chapterOrdinal: sel.chapterOrdinal }
                      : {}),
                  })
              : undefined
          }
          onCancelAiCompare={onCancelStudyAction}
          onOpenDoc={(path, title, slug, kind) => openDoc(path, title, slug, undefined, kind)}
          onOpenBookHome={(slug, kind) => {
            const ord = readSavedBookOrdinal(scopeKey, kind, slug) ?? 1;
            openBookStudy(slug, ord, kind);
          }}
          onOpenBookChapter={(slug, ord, kind) => openBookStudy(slug, ord, kind)}
          onPracticeBook={onStartPracticeForBook}
          onOpenSettings={onOpenSettings}
          onQuoteText={onPrefillNarrator ? quoteToNarrator : undefined}
          onOpenImport={openImport}
        />
      ) : null}

      {/* 6. 深度报告 / 证据档案 / 研究笔记阅读与编辑 */}
      {view.kind === "doc" && docContent ? (
        <div ref={docArticleRef} className="dissect-segment-anchor flex min-h-0 flex-1 flex-col overflow-hidden">
          {editForm ?? (
            view.title === "证据档案" ? (
              <EvidenceArchiveView
                markdown={docContent.content}
                onAnchorJump={handleAnchorJump}
                onOpenChapter={(ordinal, paragraph) =>
                  view.slug && openBookStudy(view.slug, ordinal, view.bookKind ?? undefined, paragraph)
                }
              />
            ) : (
              <DissectMarkdown
                key={docContent.path}
                content={docContent.content}
                onAnchorJump={handleAnchorJump}
              />
            )
          )}
        </div>
      ) : null}

      {/* B4 全局只读原文证据定位抽屉 */}
      <B4EvidenceDrawer
        base={base}
        evidence={evidenceDrawerTarget}
        totalChapters={totalChapters}
        currentSnapshot={
          chapterPair
          && evidenceDrawerTarget
          && chapterPair.slug === evidenceDrawerTarget.slug
          && chapterPair.chapterNumber === evidenceDrawerTarget.chapterNumber
            ? {
                chapterNumber: chapterPair.chapterNumber,
                title: chapterPair.title,
                paragraphs:
                  chapterPair.paragraphs && chapterPair.paragraphs.length > 0
                    ? chapterPair.paragraphs
                    : chapterPair.sourceText
                        .split(/\n+/)
                        .map((p) => p.trim())
                        .filter(Boolean),
              }
            : null
        }
        fetchJson={fetchJson}
        onClose={() => setEvidenceDrawerTarget(null)}
        onLocateInReader={(ord, para) => {
          if (evidenceDrawerTarget) {
            openBookStudy(
              evidenceDrawerTarget.slug,
              ord,
              evidenceDrawerTarget.bookKind,
              para,
            );
          }
        }}
        onQuoteParagraph={onPrefillNarrator ? quoteToNarrator : undefined}
      />
    </section>
  );
}

function DissectImportForm({
  base,
  personal,
  fetchJson,
  referenceFiles,
  onCancel,
  onSaved,
}: {
  base: string;
  personal: boolean;
  fetchJson: NonNullable<DissectLibraryPanelProps["fetchJson"]>;
  referenceFiles: LibraryTree["referenceFiles"];
  onCancel: () => void;
  onSaved: (slug: string, savedKind: DissectBookKind) => void;
}) {
  const [sourceKind, setSourceKind] = useState<"file" | "workspace" | "paste">("file");
  const [file, setFile] = useState<File | undefined>();
  const [filePath, setFilePath] = useState("");
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [category, setCategory] = useState("");
  const [bookKind, setBookKind] = useState<"novel" | "knowledge">("novel");
  const [userPickedKind, setUserPickedKind] = useState(false);
  const [splitPattern, setSplitPattern] = useState("");
  const [preview, setPreview] = useState<DissectPreviewResult | null>(null);
  const [working, setWorking] = useState<"preview" | "build" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const canPreview = sourceKind === "file" ? !!file : sourceKind === "workspace" ? !!filePath : !!text.trim();

  const run = async (action: "preview" | "build") => {
    if (!canPreview || working || (action === "build" && (!preview?.totalChapters || !title.trim()))) return;
    setWorking(action);
    setError(null);
    if (action === "preview") setPreview(null);
    try {
      const pattern = splitPattern.trim();
      const settings =
        action === "build"
          ? {
              bookTitle: title.trim(),
              bookKind,
              ...(author.trim() ? { author: author.trim() } : {}),
              ...(category.trim() ? { category: category.trim() } : {}),
              chapterSelection: { preset: "all" },
              dissectMode: "per-chapter",
              useModel: false,
            }
          : {};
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
        if (next.detectedTitle) setTitle((current) => (current.trim() ? current : next.detectedTitle!));
        if (next.bookKind && !userPickedKind) setBookKind(next.bookKind);
      } else {
        const res = result as { slug: string; bookKind?: DissectBookKind };
        onSaved(res.slug, res.bookKind ?? bookKind);
      }
    } catch (e) {
      if (alive.current) {
        setError(
          e instanceof Error ? e.message : action === "preview" ? "分章预览失败" : "保存参考书失败",
        );
      }
    } finally {
      if (alive.current) setWorking(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-6 lg:grid-cols-12">
        <form
          className="flex flex-col gap-4 rounded-xl border border-[var(--nf-hairline)] bg-card p-5 lg:col-span-7"
          onSubmit={(event) => {
            event.preventDefault();
            void run(preview ? "build" : "preview");
          }}
        >
          <div>
            <h3 className="nf-display text-lg font-semibold text-foreground">导入参考书入库</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              先确认章节划分，再保存至{personal ? "个人拆书库" : "本作品的拆书库"}。建库与本地拆解不需要模型。
            </p>
          </div>
          <fieldset className="flex flex-col gap-3.5" disabled={!!working}>
            <legend className="mb-0.5 text-xs font-semibold text-foreground">参考书信息</legend>
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              书名
              <Input
                value={title}
                maxLength={120}
                placeholder="如：诡秘之主 / 故事策略"
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                作者（可选）
                <Input
                  value={author}
                  maxLength={120}
                  placeholder="原作者名"
                  onChange={(event) => setAuthor(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                题材分类（可选）
                <Input
                  value={category}
                  maxLength={60}
                  placeholder="如：悬疑仙侠 / 叙事理论"
                  onChange={(event) => setCategory(event.target.value)}
                />
              </label>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                类型
                <select
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  value={bookKind}
                  onChange={(event) => {
                    setUserPickedKind(true);
                    setBookKind(event.target.value === "knowledge" ? "knowledge" : "novel");
                  }}
                >
                  <option value="novel">小说</option>
                  <option value="knowledge">知识书</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                原文来源
                <select
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  value={sourceKind}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === "file" || next === "workspace" || next === "paste") setSourceKind(next);
                    setPreview(null);
                  }}
                >
                  <option value="file">本地文件</option>
                  {referenceFiles.length > 0 ? <option value="workspace">作品参考资料</option> : null}
                  <option value="paste">粘贴原文</option>
                </select>
              </label>
            </div>
            {sourceKind === "file" ? (
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                原文文件（TXT、Markdown、EPUB、DOCX）
                <Input
                  type="file"
                  accept=".txt,.text,.md,.markdown,.epub,.docx"
                  onChange={(event) => {
                    const picked = event.target.files?.[0];
                    setFile(picked);
                    setPreview(null);
                    if (picked) {
                      setTitle((current) =>
                        current.trim() ? current : picked.name.replace(/\.[^.]+$/u, "").slice(0, 120),
                      );
                    }
                  }}
                />
                {file ? <span className="text-2xs text-muted-foreground">已选：{file.name}</span> : null}
              </label>
            ) : sourceKind === "workspace" ? (
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                参考资料
                <select
                  value={filePath}
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                  onChange={(event) => {
                    setFilePath(event.target.value);
                    setPreview(null);
                  }}
                >
                  <option value="">请选择参考资料</option>
                  {referenceFiles.map((item) => (
                    <option key={item.path} value={item.path}>
                      {item.title}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                原文
                <Textarea
                  rows={8}
                  placeholder="粘贴包含章节标题（如「第一章 …」）的参考正文…"
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    setPreview(null);
                  }}
                />
              </label>
            )}
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              自定义分章规则（可选）
              <Input
                value={splitPattern}
                maxLength={2000}
                placeholder="留空时自动识别中文章节标题"
                onChange={(event) => {
                  setSplitPattern(event.target.value);
                  setPreview(null);
                }}
              />
            </label>
          </fieldset>
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={!!working}>
              取消导入
            </Button>
            <Button
              type="button"
              size="sm"
              variant={preview ? "outline" : "default"}
              onClick={() => void run("preview")}
              disabled={!canPreview || !!working}
            >
              {working === "preview" ? "正在分章…" : "预览分章"}
            </Button>
            <Button
              type="submit"
              size="sm"
              variant={preview ? "default" : "outline"}
              disabled={!preview?.totalChapters || !title.trim() || !!working}
            >
              {working === "build" ? "正在保存…" : "保存到拆书库"}
            </Button>
          </div>
        </form>

        <div className="flex flex-col gap-4 lg:col-span-5">
          {preview ? (
            <section
              className="flex flex-col gap-3 rounded-lg border border-border bg-card p-5"
              aria-label="分章预览结果"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground tabular-nums">
                  共 {preview.totalChapters} 章 · {preview.totalWords.toLocaleString("zh-CN")} 字
                </h3>
                <Badge variant="secondary" className="text-2xs">
                  分章就绪
                </Badge>
              </div>
              {preview.warnings.map((warning, index) => (
                <p key={index} className="rounded-md bg-warning/10 px-2.5 py-1.5 text-2xs text-warning">
                  {warning}
                </p>
              ))}
              <ol className="max-h-96 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border/60 bg-background/50 px-3">
                {preview.chapters.slice(0, 80).map((chapter) => (
                  <li key={chapter.number} className="flex justify-between gap-2 py-2 text-xs">
                    <span className="truncate text-foreground">{chapter.title}</span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{chapter.words} 字</span>
                  </li>
                ))}
                {preview.chapters.length > 80 ? (
                  <>
                    <li className="py-2 text-center text-2xs text-muted-foreground">
                      … 中间省略 {preview.chapters.length - 81} 章（入库时完整保存全书 {preview.totalChapters} 章） …
                    </li>
                    {(() => {
                      const last = preview.chapters[preview.chapters.length - 1]!;
                      return (
                        <li key={last.number} className="flex justify-between gap-2 py-2 text-xs">
                          <span className="truncate text-foreground">{last.title}</span>
                          <span className="shrink-0 text-muted-foreground tabular-nums">{last.words} 字</span>
                        </li>
                      );
                    })()}
                  </>
                ) : null}
              </ol>
            </section>
          ) : (
            <div className="rounded-lg border border-dashed border-border bg-card/50 p-5 text-xs leading-relaxed text-muted-foreground">
              <p className="font-semibold text-foreground">分章预览将显示在这里</p>
              <ul className="mt-2.5 list-disc space-y-1.5 pl-4">
                <li>支持选择 TXT、Markdown、EPUB、DOCX 文件，自动提取目录并统计各章字数；</li>
                <li>入库后点开即进入「原文对照 · 技法卡片 · 隔离练笔」同屏研习台；</li>
                <li>保存在个人拆书库中的参考书可在任意作品工作台中随时调阅与引用。</li>
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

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
                <li
                  key={`${hit.ordinal}-${hit.segment}-${hit.query}`}
                  className="rounded-xl border border-[var(--nf-hairline)] bg-muted/15 px-3.5 py-2.5"
                >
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
                  <p className="mt-1.5 font-serif text-xs leading-relaxed text-muted-foreground">
                    …{hit.snippet}…
                  </p>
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
                <li
                  key={`${reread.ordinal}-${reread.first}-${reread.last}`}
                  className="flex items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5"
                >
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
