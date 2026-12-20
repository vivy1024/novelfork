import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  BookMarked,
  BookOpen,
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Columns2,
  FileSearch,
  FileText,
  FileUp,
  FolderOpen,
  Link2,
  ListOrdered,
  Loader2,
  Pencil,
  PenTool,
  Quote,
  Scale,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  DissectBookKind,
  DissectChapterSummaryMetric,
  DissectMeta,
  DissectNode,
  KnowledgeEssenceSummary,
  KnowledgeSectionAnalysis,
} from "../../engine/dissect-library/dissect-library";
import {
  extractKnowledgeTechniqueCards,
  extractNovelTechniqueCards,
  locateQuoteInParagraphs,
  readSavedBookOrdinal,
  type RealTechniqueCard,
} from "./b4-study-model";
import { renderParagraphWithEvidenceMark, type B4EvidenceTarget } from "./B4EvidenceDrawer";
import {
  B4InlinePracticeSandbox,
  type B4TargetedDrillRequest,
} from "./B4InlinePracticeSandbox";
import { dissectEntryKey, type DissectBookIdentity } from "./DissectCompareBoard";
import {
  highlightKeywordNodes,
  VirtualChapterToc,
} from "./DissectSearchAndToc";
import { AnnotationView } from "./dissect-reader/AnnotationView";
import type { AnchorJumpTarget } from "./dissect-reader/DissectMarkdown";
import { DissectMarkdown } from "./dissect-reader/DissectMarkdown";
import type { AnnotationSegment, ReadingBookInfo, ReadingDocEntry } from "./dissect-reader/reading-model";

export interface BookShelfEntry {
  readonly node: DissectNode;
  readonly info: ReadingBookInfo;
}

export interface B4ChapterPairData {
  readonly slug: string;
  readonly bookKind?: DissectBookKind;
  readonly chapterNumber: number;
  readonly title: string;
  readonly sourceText: string;
  readonly paragraphs?: readonly string[];
  readonly analysisPath: string;
  readonly analysisContent: string;
  readonly knowledgeAnalysis?: KnowledgeSectionAnalysis | null;
  readonly metrics: {
    readonly words: number;
    readonly dialogueRatio?: number;
    readonly tension?: number;
    readonly rhythmScore?: number;
    readonly avgSentenceLength?: number;
    readonly hooks?: readonly string[];
  } | null;
}

function formatUpdatedDate(raw: string | undefined): string {
  if (!raw) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  if (match?.[1]) return match[1];
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString().slice(0, 10);
}

// ─── 一、个人参考书架（书架只负责管理，不堆砌后台统计与报告树） ─────────────────

export interface B4PersonalBookshelfProps {
  readonly scopeKey: string;
  readonly personal: boolean;
  readonly loading: boolean;
  readonly books: readonly BookShelfEntry[];
  readonly filteredBooks: readonly BookShelfEntry[];
  readonly duplicateSlugs: ReadonlySet<string>;
  readonly comparisons: readonly ReadingDocEntry[];
  readonly shelfQuery: string;
  readonly shelfKind: "all" | "novel" | "knowledge";
  readonly canAnalyze: boolean;
  readonly busy: boolean;
  readonly onShelfQueryChange: (q: string) => void;
  readonly onShelfKindChange: (k: "all" | "novel" | "knowledge") => void;
  readonly onEnterBookStudy: (slug: string, kind: DissectBookKind, ordinal?: number) => void;
  readonly onOpenDoc: (path: string, title: string, slug?: string | null, kind?: DissectBookKind | null) => void;
  readonly onOpenImport: () => void;
  readonly onOpenSearch?: () => void;
  readonly onOpenCompare: () => void;
  readonly onAnalyzeCompareLegacy?: () => void;
  readonly onRequestDelete: (target: DissectBookIdentity) => void;
}

export function B4PersonalBookshelf({
  scopeKey,
  personal,
  loading,
  books,
  filteredBooks,
  duplicateSlugs,
  comparisons,
  shelfQuery,
  shelfKind,
  canAnalyze,
  busy,
  onShelfQueryChange,
  onShelfKindChange,
  onEnterBookStudy,
  onOpenDoc,
  onOpenImport,
  onOpenSearch,
  onOpenCompare,
  onAnalyzeCompareLegacy,
  onRequestDelete,
}: B4PersonalBookshelfProps) {
  const [expandNotes, setExpandNotes] = useState(false);

  if (loading) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-xs text-muted-foreground"
        role="status"
      >
        <Loader2 className="size-4 animate-spin text-primary" />
        <span>正在整理书房参考书架…</span>
      </div>
    );
  }

  if (books.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-6 overflow-y-auto p-8">
        <div className="max-w-xl space-y-2.5 text-center">
          <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <BookMarked className="size-6" strokeWidth={1.5} />
          </div>
          <h3 className="nf-display text-2xl font-semibold text-foreground">
            读书有痕 · 拆书有法 · 练笔有据
          </h3>
          <p className="text-sm leading-relaxed text-muted-foreground">
            导入值得细读的标杆小说或写作方法论知识书。点开任意一册，即可在书房案头同屏对照只读原文、核验技法卡片，并在隔离练笔沙盒中完成迁移实操与双视角看稿。
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5">
          <Button size="sm" className="h-9 gap-1.5 px-4 text-xs" onClick={onOpenImport}>
            <FileUp className="size-4" />
            <span>导入参考书</span>
          </Button>
        </div>
      </div>
    );
  }

  const novelCount = books.filter((b) => b.info.kind === "novel").length;
  const knowledgeCount = books.filter((b) => b.info.kind === "knowledge").length;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6" data-testid="b4-personal-bookshelf">
      <div className="mx-auto max-w-6xl space-y-5">
        {/* 书架案头栏 */}
        <div className="rounded-lg border border-border bg-card p-4 sm:p-5">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="nf-display text-lg font-semibold text-foreground">
                  {personal ? "个人参考书架" : "作品参考书架"}
                </h2>
                <Badge variant="secondary" className="text-2xs">
                  共 {books.length} 册
                </Badge>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                书架负责收纳与分类参考读物；点开任意一册即进入「原文 · 技法卡片 · 隔离练笔」同屏研习案头。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {personal && onOpenSearch ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="shelf-fulltext-search-btn"
                  onClick={onOpenSearch}
                  className="h-8 gap-1.5 text-xs"
                >
                  <Search className="size-3.5" />
                  <span>跨书全文检索</span>
                </Button>
              ) : null}

              {books.length >= 2 ? (
                personal ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onOpenCompare}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Scale className="size-3.5" />
                    <span>多书横评</span>
                  </Button>
                ) : canAnalyze && onAnalyzeCompareLegacy ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onAnalyzeCompareLegacy}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Scale className="size-3.5" />
                    <span>让 AI 横评</span>
                  </Button>
                ) : null
              ) : null}

              <Button
                type="button"
                size="sm"
                onClick={onOpenImport}
                disabled={busy}
                className="h-8 gap-1.5 text-xs"
              >
                <FileUp className="size-3.5" />
                <span>导入参考书</span>
              </Button>
            </div>
          </div>

          {/* 分类与书架检索 */}
          <div className="mt-4 flex flex-col gap-2.5 border-t border-border pt-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="参考书类型筛选">
              {(
                [
                  ["all", `全部 ${books.length}`],
                  ["novel", `小说 ${novelCount}`],
                  ["knowledge", `知识书 ${knowledgeCount}`],
                ] as const
              ).map(([kindKey, label]) => (
                <button
                  key={kindKey}
                  type="button"
                  aria-pressed={shelfKind === kindKey}
                  onClick={() => onShelfKindChange(kindKey)}
                  className={`min-h-8 rounded-md px-3 text-xs font-medium transition-colors motion-reduce:transition-none ${
                    shelfKind === kindKey
                      ? "bg-primary text-primary-foreground"
                      : "border border-border bg-background text-foreground hover:bg-accent"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={shelfQuery}
                onChange={(e) => onShelfQueryChange(e.currentTarget.value)}
                placeholder="搜书名、作者、分类…"
                aria-label="检索拆书书架"
                className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-7 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {shelfQuery ? (
                <button
                  type="button"
                  aria-label="清空书架搜索"
                  onClick={() => onShelfQueryChange("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {/* 书籍卡片网格 */}
        {filteredBooks.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
            没有匹配的参考书，可调整筛选条件或导入新书。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filteredBooks.map(({ node, info }) => {
              const unit = info.kind === "knowledge" ? "节" : "章";
              const total = info.meta?.totalChapters ?? 0;
              const doneList = personal ? info.studiedOrdinals : info.annotatedOrdinals;
              const doneCount = doneList.length;
              const savedOrd = readSavedBookOrdinal(scopeKey, info.kind, node.title);
              const resumeOrd =
                savedOrd && (total === 0 || savedOrd <= total) ? savedOrd : 1;
              const isDup = duplicateSlugs.has(info.slug.normalize().toLowerCase());
              const testId = isDup
                ? `dissect-book-${info.kind}-${node.title}`
                : `dissect-book-${node.title}`;

              return (
                <article
                  key={node.path}
                  data-testid={testId}
                  data-book-identity={dissectEntryKey(info)}
                  className="group flex flex-col justify-between rounded-lg border border-border border-l-4 border-l-primary/70 bg-card p-4 transition-colors motion-reduce:transition-none hover:border-primary/60"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onEnterBookStudy(node.title, info.kind, resumeOrd)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <h3 className="nf-display truncate text-base font-semibold text-foreground group-hover:text-primary">
                          《{node.title}》
                        </h3>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <Badge
                          variant={info.kind === "knowledge" ? "secondary" : "outline"}
                          className="text-2xs"
                        >
                          {info.kind === "knowledge" ? "知识书" : "小说"}
                        </Badge>
                        {info.meta?.category ? (
                          <Badge variant="secondary" className="text-2xs">
                            {info.meta.category}
                          </Badge>
                        ) : null}
                      </div>
                    </div>

                    <p className="mt-2 text-xs text-muted-foreground tabular-nums">
                      {info.meta?.author?.trim() || info.meta?.sourceFile?.trim() || "来源未记录"}
                      {" · "}共 {total} {unit}
                      {info.meta?.totalWords
                        ? ` · ${(info.meta.totalWords / 10000 >= 1 ? `${(info.meta.totalWords / 10000).toFixed(1)} 万` : info.meta.totalWords.toLocaleString("zh-CN"))} 字`
                        : ""}
                    </p>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground tabular-nums">
                      <span>
                        {doneCount > 0 ? (
                          <span className="font-medium text-success">已精读 {doneCount}</span>
                        ) : (
                          "待精读"
                        )}
                        {" / "}
                        {total} {unit}
                      </span>
                      {savedOrd && savedOrd > 1 ? (
                        <span className="text-primary">书签：第 {savedOrd} {unit}</span>
                      ) : null}
                      {info.meta?.updatedAt ? (
                        <span>更新于 {formatUpdatedDate(info.meta.updatedAt)}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2 border-t border-border pt-3">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => onEnterBookStudy(node.title, info.kind, resumeOrd)}
                      className="h-8 gap-1.5 text-xs"
                    >
                      <BookOpenText className="size-3.5" />
                      <span>
                        {savedOrd && savedOrd > 1
                          ? `继续研读 · 第 ${savedOrd} ${unit}`
                          : "进入拆书研习"}
                      </span>
                    </Button>

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={
                        isDup
                          ? `删除《${node.title}》（${info.kind === "knowledge" ? "知识书" : "小说"}）`
                          : `删除《${node.title}》`
                      }
                      data-testid={`delete-book-${info.kind}-${node.title}`}
                      onClick={() => onRequestDelete({ slug: node.title, kind: info.kind })}
                      className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* 跨书横评笔记沉淀条（安静收纳于书架底部，不挤占阅读台） */}
        {comparisons.length > 0 ? (
          <section
            aria-label="跨书横评研究笔记"
            className="rounded-lg border border-border bg-card p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                跨书横评笔记（{comparisons.length}）
              </h3>
              {comparisons.length > 6 ? (
                <button
                  type="button"
                  onClick={() => setExpandNotes((v) => !v)}
                  className="text-2xs text-primary hover:underline"
                >
                  {expandNotes ? "收起" : `查看全部 ${comparisons.length} 篇`}
                </button>
              ) : null}
            </div>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {(expandNotes ? comparisons : comparisons.slice(0, 6)).map((doc) => (
                <button
                  key={doc.path}
                  type="button"
                  onClick={() => onOpenDoc(doc.path, doc.title, null, null)}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:border-primary/50 hover:bg-accent"
                >
                  <FileText className="size-3.5 text-primary" />
                  <span>{doc.title}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

// ─── 二、B4 拆书与隔离练笔台（打开参考书后的核心研习工作面） ─────────────────

export interface B4StudyDeskProps {
  readonly bookId: string;
  readonly personalScopeId?: string;
  readonly personal: boolean;
  readonly slug: string;
  readonly bookKind: DissectBookKind;
  readonly isDuplicateSlug: boolean;
  readonly activeBook: BookShelfEntry | null;
  readonly activeMeta: DissectMeta | null;
  readonly essence?: KnowledgeEssenceSummary | null;
  readonly ordinal: number;
  readonly totalChapters: number;
  readonly workspaceChapters: readonly DissectChapterSummaryMetric[];
  readonly chapterQuery: string;
  readonly onChapterQueryChange: (q: string) => void;
  readonly completedOrdinals: ReadonlySet<number>;
  readonly chapterPair: B4ChapterPairData | null;
  readonly annotationMarkdown: string | null;
  readonly techniqueReportMarkdown: string | null;
  readonly hooksReportMarkdown: string | null;
  readonly preferAnnotationTab?: boolean;
  readonly highlightParagraph?: number;
  readonly highlightQuery?: string;
  readonly returnLabel?: string | null;
  readonly showBackToSearch?: boolean;
  readonly canAnalyze: boolean;
  readonly bookFullyRead: boolean;
  readonly nextUnreadOrdinal: number;
  readonly hasMultipleBooks: boolean;
  readonly editForm: ReactNode | null;
  readonly onStartEditNote?: () => void;
  readonly fetchJson: (path: string, init?: RequestInit) => Promise<unknown>;
  readonly onBackToShelf: () => void;
  readonly onReturnReading?: () => void;
  readonly onBackToSearch?: () => void;
  readonly onOpenChapter: (ordinal: number, highlightParagraph?: number, preferAnnotationTab?: boolean) => void;
  readonly onOpenEvidenceDrawer: (target: B4EvidenceTarget) => void;
  readonly onOpenDoc: (path: string, title: string) => void;
  readonly onOpenCompare: () => void;
  readonly onAnalyzeCompareLegacy?: () => void;
  readonly onAnalyzeChapter: (ordinal?: number) => void;
  readonly onAnchorJump: (target: AnchorJumpTarget) => void;
  readonly onQuoteSegment?: (segment: AnnotationSegment) => void;
  readonly onQuoteText?: (label: string, body: string) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onOpenFullPractice?: () => void;
  readonly onRequestDeleteBook: () => void;
}

export function B4StudyDesk({
  bookId,
  personalScopeId,
  personal,
  slug,
  bookKind,
  isDuplicateSlug,
  activeBook,
  activeMeta,
  essence,
  ordinal,
  totalChapters,
  workspaceChapters,
  chapterQuery,
  onChapterQueryChange,
  completedOrdinals,
  chapterPair,
  annotationMarkdown,
  techniqueReportMarkdown,
  hooksReportMarkdown,
  preferAnnotationTab = false,
  highlightParagraph,
  highlightQuery,
  returnLabel,
  showBackToSearch,
  canAnalyze,
  bookFullyRead,
  nextUnreadOrdinal,
  hasMultipleBooks,
  editForm,
  onStartEditNote,
  fetchJson,
  onBackToShelf,
  onReturnReading,
  onBackToSearch,
  onOpenChapter,
  onOpenEvidenceDrawer,
  onOpenDoc,
  onOpenCompare,
  onAnalyzeCompareLegacy,
  onAnalyzeChapter,
  onAnchorJump,
  onQuoteSegment,
  onQuoteText,
  onSendToNarrator,
  onOpenFullPractice,
  onRequestDeleteBook,
}: B4StudyDeskProps) {
  const unit = bookKind === "knowledge" ? "节" : "章";
  const [sourceCompareOpen, setSourceCompareOpen] = useState(true);
  const [sourceOnlyMode, setSourceOnlyMode] = useState(false);
  const [practicePaneOpen, setPracticePaneOpen] = useState(true);
  const [leftTab, setLeftTab] = useState<"cards" | "detail">(
    preferAnnotationTab ? "detail" : "cards",
  );
  const [selectedTechId, setSelectedTechId] = useState<string>("");
  const [drillRequest, setDrillRequest] = useState<B4TargetedDrillRequest | null>(null);
  const [tocDrawerOpen, setTocDrawerOpen] = useState(false);
  const [docsDrawerOpen, setDocsDrawerOpen] = useState(false);
  const [directJumpInput, setDirectJumpInput] = useState(String(ordinal));

  const sourcePaperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDirectJumpInput(String(ordinal));
  }, [ordinal]);

  useEffect(() => {
    setLeftTab(preferAnnotationTab ? "detail" : "cards");
  }, [preferAnnotationTab, slug, bookKind, ordinal]);

  // 从真实章节/批注/报告/知识书候选提取 B4 技法卡片（零硬编码）
  const techniqueCards: readonly RealTechniqueCard[] = useMemo(() => {
    const paragraphs =
      chapterPair?.paragraphs && chapterPair.paragraphs.length > 0
        ? chapterPair.paragraphs
        : (chapterPair?.sourceText ?? "")
            .split(/\n+/)
            .map((s) => s.trim())
            .filter(Boolean);

    if (bookKind === "knowledge") {
      return extractKnowledgeTechniqueCards({
        sectionOrdinal: ordinal,
        paragraphs,
        knowledgeAnalysis: chapterPair?.knowledgeAnalysis ?? null,
        essence: essence ?? null,
      });
    }
    return extractNovelTechniqueCards({
      chapterNumber: ordinal,
      chapterTitle: chapterPair?.title ?? `第${ordinal}章`,
      paragraphs,
      analysisContent: chapterPair?.analysisContent ?? "",
      annotationMarkdown,
      techniqueReportMarkdown,
      hooksReportMarkdown,
      metrics: chapterPair?.metrics ?? null,
    });
  }, [
    annotationMarkdown,
    bookKind,
    chapterPair,
    essence,
    hooksReportMarkdown,
    ordinal,
    techniqueReportMarkdown,
  ]);

  const activeTech = useMemo(
    () => techniqueCards.find((t) => t.id === selectedTechId) ?? techniqueCards[0] ?? null,
    [selectedTechId, techniqueCards],
  );

  useEffect(() => {
    if (techniqueCards.length > 0 && !techniqueCards.some((c) => c.id === selectedTechId)) {
      setSelectedTechId(techniqueCards[0]!.id);
    }
  }, [selectedTechId, techniqueCards]);

  const paragraphs = useMemo(() => {
    if (chapterPair?.paragraphs && chapterPair.paragraphs.length > 0) {
      return chapterPair.paragraphs;
    }
    if (chapterPair?.sourceText) {
      return chapterPair.sourceText
        .split(/\n+/)
        .map((p) => p.trim())
        .filter(Boolean);
    }
    return [] as readonly string[];
  }, [chapterPair]);

  const activeQuoteMatch = useMemo(() => {
    if (!activeTech || paragraphs.length === 0) return { paragraphNumber: undefined, matchedSubstring: null };
    const found = locateQuoteInParagraphs(paragraphs, activeTech.quote);
    return {
      paragraphNumber: activeTech.paragraphNumber ?? found.paragraphNumber,
      matchedSubstring: found.matchedSubstring || null,
    };
  }, [activeTech, paragraphs]);

  // 显式段落跳转或切换技法卡时，将行内原文对照区滚动到对应段落
  const scrollSourceParagraphIntoView = (paraNo: number | undefined) => {
    if (!paraNo || !sourcePaperRef.current) return;
    const el = sourcePaperRef.current.querySelector(`[data-dissect-paragraph="${paraNo}"]`);
    if (el instanceof HTMLElement && typeof el.scrollIntoView === "function") {
      const reduced =
        typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    }
  };

  useEffect(() => {
    if (highlightParagraph) {
      setSourceCompareOpen(true);
      requestAnimationFrame(() => scrollSourceParagraphIntoView(highlightParagraph));
    }
  }, [highlightParagraph, ordinal, paragraphs.length]);

  const handleTriggerDrill = (tech: RealTechniqueCard) => {
    setSelectedTechId(tech.id);
    setSourceOnlyMode(false);
    setPracticePaneOpen(true);
    setDrillRequest((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      drillHint: tech.drillHint,
      chapterNumber: tech.chapterNumber,
      cardTitle: tech.title,
      quote: tech.quote,
      transferRule: tech.transferRule,
    }));
  };

  const chapterHeading = chapterPair?.title
    ? chapterPair.title.includes(`第${ordinal}`) || chapterPair.title.includes(`第 ${ordinal}`)
      ? chapterPair.title
      : `第 ${ordinal} ${unit} · ${chapterPair.title}`
    : `第 ${ordinal} ${unit}`;

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto p-4 sm:p-5" data-testid="b4-study-desk">
      <div className="mx-auto max-w-[1600px] space-y-4">
        {/* 顶部 B4 隔离声明与模式控制头 */}
        <header className="rounded-lg border border-border bg-card p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onBackToShelf}
                  data-testid="b4-back-to-shelf-btn"
                  className="h-8 gap-1 px-2 text-xs"
                >
                  <ChevronLeft className="size-3.5" />
                  <span>书架</span>
                </Button>

                {returnLabel && onReturnReading ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="dissect-return-reading-btn"
                    onClick={onReturnReading}
                    className="h-8 gap-1 px-2.5 text-xs text-primary"
                  >
                    <ArrowLeft className="size-3.5" />
                    <span>返回 {returnLabel}</span>
                  </Button>
                ) : null}
                {showBackToSearch && onBackToSearch ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="dissect-back-to-search-btn"
                    onClick={onBackToSearch}
                    className="h-8 px-2 text-xs"
                  >
                    检索结果
                  </Button>
                ) : null}

                <h2 className="nf-display truncate text-lg font-semibold text-foreground">
                  《{slug}》
                  {isDuplicateSlug ? `（${bookKind === "knowledge" ? "知识书" : "小说"}）` : ""}
                </h2>
                <Badge variant={bookKind === "knowledge" ? "secondary" : "outline"} className="text-2xs">
                  {bookKind === "knowledge" ? "知识书研读" : "小说拆书"}
                </Badge>
                <span
                  data-testid="isolation-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-success/40 bg-success/12 px-2.5 py-0.5 text-xs font-medium text-success"
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  <span>练笔沙盒已隔离 · 不写入正式稿</span>
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {bookKind === "knowledge"
                  ? `左侧研读《${slug}》只读小节原文与可核验方法论卡片，右侧在隔离沙盒中将写作原则转化为具体场景练习。`
                  : `左侧对照《${slug}》只读原文与可核验拆书技法卡片，右侧在隔离沙盒中针对性练笔并获得实时规则反馈与双视角看稿。`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={sourceCompareOpen}
                data-testid="b4-source-compare-toggle"
                onClick={() => {
                  setSourceOnlyMode(false);
                  setSourceCompareOpen((v) => !v);
                }}
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors motion-reduce:transition-none ${
                  sourceCompareOpen
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-accent"
                }`}
              >
                <Columns2 className="size-4" aria-hidden="true" />
                <span>{sourceCompareOpen ? "已开启：原文对照模式" : "开启原文对照模式"}</span>
              </button>

              <button
                type="button"
                aria-pressed={practicePaneOpen && !sourceOnlyMode}
                data-testid="b4-practice-pane-toggle"
                onClick={() => {
                  setSourceOnlyMode(false);
                  setPracticePaneOpen((v) => !v);
                }}
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors motion-reduce:transition-none ${
                  practicePaneOpen && !sourceOnlyMode
                    ? "border-primary/50 bg-primary/10 text-primary"
                    : "border-border bg-card text-foreground hover:bg-accent"
                }`}
              >
                <PenTool className="size-3.5" aria-hidden="true" />
                <span>{practicePaneOpen && !sourceOnlyMode ? "同屏练笔中" : "展开同屏练笔"}</span>
              </button>

              <Button
                type="button"
                size="sm"
                variant={sourceOnlyMode ? "default" : "outline"}
                aria-pressed={sourceOnlyMode}
                onClick={() => {
                  const next = !sourceOnlyMode;
                  setSourceOnlyMode(next);
                  if (next) setSourceCompareOpen(true);
                }}
                className="h-9 text-xs"
              >
                仅看原文
              </Button>
            </div>
          </div>

          {/* 次级工具带：章节切换 + 虚拟化目录抽屉 + AI 精读 + 档案与笔记收纳 */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={ordinal <= 1}
                onClick={() => onOpenChapter(ordinal - 1)}
                className="h-8 px-2.5 text-xs"
              >
                <ChevronLeft className="size-3.5" />
                <span>上一{unit}</span>
              </Button>

              {workspaceChapters.length > 0 && workspaceChapters.length <= 120 ? (
                <select
                  aria-label="快速跳转章节"
                  value={ordinal}
                  onChange={(e) => {
                    const next = Number(e.currentTarget.value);
                    if (next >= 1) onOpenChapter(next);
                  }}
                  className="h-8 max-w-52 truncate rounded-md border border-input bg-background px-2 text-xs text-foreground tabular-nums"
                >
                  {workspaceChapters.map((ch) => (
                    <option key={ch.number} value={ch.number}>
                      第 {ch.number} {unit} · {ch.title}
                    </option>
                  ))}
                </select>
              ) : totalChapters > 1 ? (
                <div className="inline-flex items-center gap-1 text-xs tabular-nums">
                  <Input
                    aria-label="快速跳转章节"
                    data-testid="reader-direct-jump-input"
                    inputMode="numeric"
                    value={directJumpInput}
                    onChange={(e) => setDirectJumpInput(e.currentTarget.value.replace(/[^\d]/gu, ""))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const num = Number.parseInt(directJumpInput.trim(), 10);
                        if (Number.isSafeInteger(num) && num >= 1 && num <= totalChapters) {
                          onOpenChapter(num);
                        }
                      }
                    }}
                    className="h-8 w-16 px-2 text-center text-xs tabular-nums"
                  />
                  <span className="text-2xs text-muted-foreground">/ {totalChapters} {unit}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid="reader-direct-jump-btn"
                    className="h-8 px-2 text-xs"
                    onClick={() => {
                      const num = Number.parseInt(directJumpInput.trim(), 10);
                      if (Number.isSafeInteger(num) && num >= 1 && num <= totalChapters) {
                        onOpenChapter(num);
                      }
                    }}
                  >
                    跳转
                  </Button>
                </div>
              ) : null}

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={totalChapters > 0 ? ordinal >= totalChapters : false}
                onClick={() => onOpenChapter(ordinal + 1)}
                className="h-8 px-2.5 text-xs"
              >
                <span>下一{unit}</span>
                <ChevronRight className="size-3.5" />
              </Button>

              <Button
                type="button"
                size="sm"
                variant={tocDrawerOpen ? "secondary" : "ghost"}
                aria-expanded={tocDrawerOpen}
                data-testid="b4-toc-toggle-btn"
                onClick={() => {
                  setDocsDrawerOpen(false);
                  setTocDrawerOpen((v) => !v);
                }}
                className="h-8 gap-1 text-xs"
              >
                <ListOrdered className="size-3.5" />
                <span>目录（{activeMeta?.totalChapters ?? totalChapters} {unit}）</span>
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {canAnalyze ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onAnalyzeChapter(ordinal)}
                    className="h-8 gap-1 text-xs"
                  >
                    <Sparkles className="size-3.5 text-primary" />
                    <span>让 AI 精读本{unit}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={bookFullyRead}
                    onClick={() => onAnalyzeChapter(personal ? undefined : nextUnreadOrdinal)}
                    className="h-8 text-xs"
                  >
                    让 AI 精读下一章
                  </Button>
                </>
              ) : null}

              {hasMultipleBooks ? (
                personal ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={onOpenCompare}
                    className="h-8 gap-1 text-xs"
                  >
                    <Scale className="size-3.5" />
                    <span>多书横评</span>
                  </Button>
                ) : canAnalyze && onAnalyzeCompareLegacy ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={onAnalyzeCompareLegacy}
                    className="h-8 gap-1 text-xs"
                  >
                    <Scale className="size-3.5" />
                    <span>让 AI 横评</span>
                  </Button>
                ) : null
              ) : null}

              {onStartEditNote && !editForm ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSourceOnlyMode(false);
                    setLeftTab("detail");
                    onStartEditNote();
                  }}
                  className="h-8 gap-1 text-xs"
                >
                  <Pencil className="size-3.5" />
                  <span>编辑笔记</span>
                </Button>
              ) : null}

              <Button
                type="button"
                size="sm"
                variant={docsDrawerOpen ? "secondary" : "outline"}
                aria-expanded={docsDrawerOpen}
                data-testid="b4-docs-drawer-toggle"
                onClick={() => {
                  setTocDrawerOpen(false);
                  setDocsDrawerOpen((v) => !v);
                }}
                className="h-8 gap-1 text-xs"
              >
                <FolderOpen className="size-3.5" />
                <span>档案与报告</span>
              </Button>

              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`删除《${slug}》`}
                onClick={onRequestDeleteBook}
                className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </div>

          {/* 按需展开的千章虚拟化目录面板（绝不常驻霸占首页） */}
          {tocDrawerOpen ? (
            <div className="mt-3 border-t border-border pt-3" data-testid="b4-toc-drawer">
              <VirtualChapterToc
                chapters={workspaceChapters}
                totalChapters={totalChapters}
                unitLabel={unit}
                completedSet={completedOrdinals}
                chapterQuery={chapterQuery}
                onChapterQueryChange={onChapterQueryChange}
                onOpenChapter={(nextOrd) => {
                  setTocDrawerOpen(false);
                  onOpenChapter(nextOrd);
                }}
              />
            </div>
          ) : null}

          {/* 按需展开的全书研究报告、精读批注与证据档案抽屉 */}
          {docsDrawerOpen && activeBook ? (
            <div
              className="mt-3 space-y-3 rounded-lg border border-border bg-background/70 p-3.5"
              data-testid="b4-docs-drawer"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground">
                  《{slug}》深度档案与专题报告（按需查阅，不干扰主阅读面）
                </span>
                <button
                  type="button"
                  onClick={() => setDocsDrawerOpen(false)}
                  className="text-2xs text-muted-foreground hover:text-foreground"
                >
                  收起
                </button>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {activeBook.info.evidencePath ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDocsDrawerOpen(false);
                      onOpenDoc(activeBook.info.evidencePath!, "证据档案");
                    }}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-primary/40 bg-primary/8 px-2.5 py-1 text-xs font-medium text-primary hover:bg-primary/15"
                  >
                    <FileSearch className="size-3.5" />
                    <span>证据档案</span>
                  </button>
                ) : null}

                {activeBook.info.annotatedOrdinals.map((annOrd) => (
                  <button
                    key={`ann-${annOrd}`}
                    type="button"
                    onClick={() => {
                      setDocsDrawerOpen(false);
                      setLeftTab("detail");
                      onOpenChapter(annOrd, undefined, true);
                    }}
                    className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:border-primary/50 hover:bg-accent"
                  >
                    <BookOpenText className="size-3.5 text-primary" />
                    <span>第 {annOrd} {unit}批注</span>
                  </button>
                ))}
              </div>

              {activeBook.info.docGroups.map((group) => (
                <div key={group.group} className="space-y-1">
                  <p className="text-2xs font-semibold text-muted-foreground">
                    {group.group}（{group.docs.length}）
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {group.docs.slice(0, 24).map((doc) => (
                      <button
                        key={doc.path}
                        type="button"
                        onClick={() => {
                          setDocsDrawerOpen(false);
                          onOpenDoc(doc.path, doc.title);
                        }}
                        className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:border-primary/40 hover:bg-accent"
                      >
                        <FileText className="size-3 text-primary" />
                        <span>{doc.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </header>

        {/* 主体：B4 同屏布局（左栏：拆书技法卡片 + 只读原文对照；右栏：隔离练笔沙盒 + 即时反馈 + AI 点评重写） */}
        {sourceOnlyMode ? (
          <section
            aria-label="参考书只读原文"
            data-testid="readonly-source-compare"
            className="rounded-lg border border-border bg-card p-5"
          >
            <div className="mx-auto max-w-3xl">
              <div className="mb-4 flex items-center justify-between border-b border-border pb-3">
                <h3 className="nf-display text-base font-semibold text-foreground">
                  {chapterHeading}
                </h3>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {chapterPair?.metrics?.words ?? 0} 字 · 只读原文
                </span>
              </div>
              <div
                ref={sourcePaperRef}
                style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
                className="space-y-4 rounded-lg border border-border p-5 font-serif text-base leading-8 text-foreground"
              >
                {paragraphs.map((para, idx) => {
                  const paraNo = idx + 1;
                  return (
                    <div
                      key={paraNo}
                      data-dissect-paragraph={paraNo}
                      className="group relative rounded-md px-2.5 py-1 hover:bg-muted/35"
                    >
                      <p className={bookKind === "knowledge" ? "" : "indent-7"}>
                        <span className="mr-2 inline-block font-sans text-2xs text-muted-foreground/70 tabular-nums">
                          {paraNo}
                        </span>
                        {highlightQuery ? highlightKeywordNodes(para, highlightQuery) : para}
                      </p>
                      {onQuoteText ? (
                        <button
                          type="button"
                          aria-label={`引用第 ${paraNo} 段原文`}
                          onClick={() =>
                            onQuoteText(`${slug} 第${ordinal}${unit}第${paraNo}段`, para)
                          }
                          className="absolute right-1.5 top-1 inline-flex size-7 items-center justify-center rounded-md bg-card text-muted-foreground opacity-0 ring-1 ring-border transition-opacity hover:text-primary focus-visible:opacity-100 group-hover:opacity-100"
                        >
                          <Quote className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        ) : (
          <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
            {/* 左栏（或专注阅读双栏）：拆书技法卡片 + 只读原文对照 */}
            <div
              className={
                practicePaneOpen
                  ? "space-y-4 xl:col-span-5"
                  : sourceCompareOpen
                    ? "grid grid-cols-1 gap-5 xl:col-span-12 xl:grid-cols-12"
                    : "space-y-4 xl:col-span-12"
              }
            >
              {/* 技法卡片 / 逐段批注面板 */}
              <div
                className={`rounded-lg border border-border bg-card p-4 ${
                  !practicePaneOpen && sourceCompareOpen ? "xl:order-2 xl:col-span-5" : ""
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="nf-display flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <BookOpen className="size-4 text-primary" aria-hidden="true" />
                    <span>
                      {bookKind === "knowledge"
                        ? "方法论卡片（带原文证据核验）"
                        : "拆书技法卡片（带原文引用核验）"}
                    </span>
                  </h3>

                  <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 p-0.5">
                    <button
                      type="button"
                      aria-pressed={leftTab === "cards" && !editForm}
                      onClick={() => setLeftTab("cards")}
                      className={`min-h-7 rounded px-2 text-2xs font-medium transition-colors ${
                        leftTab === "cards" && !editForm
                          ? "bg-card text-primary shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      技法卡片（{techniqueCards.length}）
                    </button>
                    <button
                      type="button"
                      aria-pressed={leftTab === "detail" || Boolean(editForm)}
                      onClick={() => setLeftTab("detail")}
                      className={`min-h-7 rounded px-2 text-2xs font-medium transition-colors ${
                        leftTab === "detail" || Boolean(editForm)
                          ? "bg-card text-primary shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {annotationMarkdown ? "逐段批注 ⭐" : `本${unit}拆解笔记`}
                    </button>
                  </div>
                </div>

                {editForm ? (
                  <div className="mt-3 overflow-hidden rounded-lg border border-border">
                    {editForm}
                  </div>
                ) : leftTab === "detail" ? (
                  <div className="mt-3 max-h-[42rem] overflow-y-auto rounded-lg border border-border bg-background/50">
                    {annotationMarkdown ? (
                      <AnnotationView
                        key={`${slug}-${ordinal}-ann`}
                        markdown={annotationMarkdown}
                        highlightParagraph={highlightParagraph}
                        onAnchorJump={onAnchorJump}
                        onQuoteSegment={onQuoteSegment}
                      />
                    ) : chapterPair?.analysisContent ? (
                      <div className="p-4">
                        <DissectMarkdown
                          content={chapterPair.analysisContent}
                          onAnchorJump={onAnchorJump}
                          ariaLabel={`本${unit}拆解笔记`}
                        />
                      </div>
                    ) : (
                      <p className="p-4 text-xs text-muted-foreground">正在加载本{unit}拆解内容…</p>
                    )}
                  </div>
                ) : (
                  <div
                    className={`mt-3 space-y-2.5 ${
                      sourceCompareOpen && practicePaneOpen
                        ? "max-h-[21rem] overflow-y-auto pr-1"
                        : ""
                    }`}
                    data-testid="b4-technique-cards-list"
                  >
                    {!chapterPair && !annotationMarkdown ? (
                      <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                        <Loader2 className="size-4 animate-spin text-primary" />
                        <span>正在提炼第 {ordinal} {unit}技法卡片…</span>
                      </div>
                    ) : (
                      techniqueCards.map((tech) => {
                        const active = activeTech?.id === tech.id;
                        return (
                          <article
                            key={tech.id}
                            data-testid={`b4-tech-card-${tech.id}`}
                            className={`rounded-lg border p-3.5 transition-colors motion-reduce:transition-none ${
                              active
                                ? "border-primary bg-accent/65"
                                : "border-border bg-card hover:bg-muted/50"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedTechId(tech.id);
                                if (tech.paragraphNumber) {
                                  scrollSourceParagraphIntoView(tech.paragraphNumber);
                                }
                              }}
                              className="w-full text-left"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-sm font-semibold text-foreground">
                                  {tech.title}
                                </span>
                                <div className="flex items-center gap-1">
                                  <span className="rounded-full border border-success/35 bg-success/12 px-2 py-0.5 text-2xs font-medium text-success">
                                    {tech.category}
                                  </span>
                                  <Badge variant="outline" className="text-2xs font-normal">
                                    {tech.provenanceLabel}
                                  </Badge>
                                </div>
                              </div>

                              <blockquote className="mt-2 border-l-2 border-primary pl-2.5 font-serif text-xs italic leading-relaxed text-foreground/90">
                                “{tech.quote}”
                              </blockquote>

                              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                                {tech.analysis}
                              </p>

                              {tech.steps && tech.steps.length > 0 ? (
                                <ol className="mt-2 list-inside list-decimal space-y-0.5 rounded bg-muted/50 px-2.5 py-1.5 text-2xs leading-relaxed text-foreground/90">
                                  {tech.steps.slice(0, 4).map((step, sIdx) => (
                                    <li key={sIdx}>{step}</li>
                                  ))}
                                </ol>
                              ) : null}

                              {tech.conditionsAndLimits ? (
                                <p className="mt-1.5 text-2xs leading-relaxed text-muted-foreground">
                                  {tech.conditionsAndLimits}
                                </p>
                              ) : null}
                            </button>

                            <div className="mt-2.5 space-y-2 border-t border-border pt-2">
                              <p className="text-2xs leading-relaxed text-foreground/85">
                                <strong>迁移规则：</strong>
                                {tech.transferRule}
                              </p>
                              <div className="flex flex-wrap items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`verify-quote-${tech.id}`}
                                  onClick={() => {
                                    setSelectedTechId(tech.id);
                                    onOpenEvidenceDrawer({
                                      slug,
                                      bookKind,
                                      chapterNumber: tech.chapterNumber,
                                      paragraphNumber: tech.paragraphNumber,
                                      quote: tech.quote,
                                      label: `第${tech.chapterNumber}${unit} · ${tech.title}`,
                                    });
                                  }}
                                  className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-2xs font-medium text-foreground transition-colors hover:border-primary hover:text-primary"
                                >
                                  <Link2 className="size-3 text-primary" aria-hidden="true" />
                                  <span>
                                    核验第{tech.chapterNumber}{unit}原文
                                  </span>
                                </button>

                                <button
                                  type="button"
                                  data-testid={`drill-tech-${tech.id}`}
                                  onClick={() => handleTriggerDrill(tech)}
                                  className="inline-flex min-h-8 items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2.5 text-2xs font-medium text-primary transition-colors hover:bg-primary hover:text-primary-foreground"
                                >
                                  <PenTool className="size-3" aria-hidden="true" />
                                  <span>练这一手</span>
                                </button>

                                {onQuoteText ? (
                                  <button
                                    type="button"
                                    aria-label={`引用技法 ${tech.title}`}
                                    onClick={() =>
                                      onQuoteText(
                                        `《${slug}》第${tech.chapterNumber}${unit}技法 · ${tech.title}`,
                                        `引用：“${tech.quote}”\n解析：${tech.analysis}\n迁移规则：${tech.transferRule}`,
                                      )
                                    }
                                    className="inline-flex min-h-8 items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs text-muted-foreground hover:text-primary"
                                  >
                                    <Quote className="size-3" />
                                    <span>引用</span>
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* 只读原文对照面板（默认开启，实现原文阅读与技法卡片直接对照） */}
              {sourceCompareOpen ? (
                <section
                  aria-label="参考书只读原文对照"
                  data-testid="readonly-source-compare"
                  className={`rounded-lg border border-border bg-card p-4 ${
                    !practicePaneOpen ? "xl:order-1 xl:col-span-7" : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                    <span className="text-xs font-semibold text-foreground">
                      参考书只读对照 · {chapterHeading}
                    </span>
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {chapterPair?.metrics?.words ?? 0} 字 · 点击段右图标可送入研究对话
                    </span>
                  </div>

                  <div
                    ref={sourcePaperRef}
                    style={{ backgroundColor: "var(--nf-paper, var(--card))" }}
                    className={`mt-3 space-y-3 overflow-y-auto rounded-lg border border-border p-4 font-serif text-base leading-8 text-foreground ${
                      practicePaneOpen ? "max-h-[26rem]" : "max-h-[46rem]"
                    }`}
                  >
                    {paragraphs.length === 0 ? (
                      <p className="font-sans text-xs text-muted-foreground">
                        {chapterPair ? "本章暂无保存的原文快照。" : "正在翻开本章原文…"}
                      </p>
                    ) : (
                      paragraphs.map((para, idx) => {
                        const paraNo = idx + 1;
                        const isSearchHit = highlightParagraph === paraNo;
                        const isTechQuoteHit =
                          activeQuoteMatch.paragraphNumber === paraNo
                          || Boolean(
                            !activeQuoteMatch.paragraphNumber
                              && activeQuoteMatch.matchedSubstring
                              && para.includes(activeQuoteMatch.matchedSubstring),
                          );
                        return (
                          <div
                            key={paraNo}
                            data-dissect-paragraph={paraNo}
                            className={`dissect-segment-anchor group relative rounded-md px-2.5 py-1.5 transition-colors motion-reduce:transition-none ${
                              isSearchHit || isTechQuoteHit
                                ? "bg-accent ring-1 ring-primary/40"
                                : "hover:bg-muted/35"
                            }`}
                          >
                            <p className={bookKind === "knowledge" ? "" : "indent-7"}>
                              <span className="mr-2 inline-block font-sans text-2xs text-muted-foreground/70 tabular-nums">
                                {paraNo}
                              </span>
                              {highlightQuery
                                ? highlightKeywordNodes(para, highlightQuery)
                                : isTechQuoteHit && activeQuoteMatch.matchedSubstring
                                  ? renderParagraphWithEvidenceMark(
                                      para,
                                      activeQuoteMatch.matchedSubstring,
                                      "inline-evidence-highlight",
                                    )
                                  : para}
                            </p>
                            {onQuoteText ? (
                              <button
                                type="button"
                                aria-label={`引用第 ${paraNo} 段原文`}
                                title="引用此段到研究对话"
                                onClick={() =>
                                  onQuoteText(`${slug} 第${ordinal}${unit}第${paraNo}段`, para)
                                }
                                className="absolute right-1.5 top-1 inline-flex size-7 items-center justify-center rounded-md bg-card/95 text-muted-foreground opacity-0 ring-1 ring-border transition-opacity hover:text-primary focus-visible:opacity-100 group-hover:opacity-100"
                              >
                                <Quote className="size-3.5" />
                              </button>
                            ) : null}
                          </div>
                        );
                      })
                    )}
                  </div>
                </section>
              ) : null}
            </div>

            {/* 右栏：B4 同屏隔离练笔沙盒 + 实时规则反馈 + AI 双视角点评与重写 */}
            {practicePaneOpen ? (
              <div className="xl:col-span-7">
                <B4InlinePracticeSandbox
                  key={`${bookKind}:${slug}`}
                  bookId={bookId}
                  personalScopeId={personalScopeId}
                  referenceBookTitle={slug}
                  referenceBookKind={bookKind}
                  activeReferenceQuote={activeTech?.quote ?? null}
                  drillRequest={drillRequest}
                  fetchJson={fetchJson}
                  onSendToNarrator={onSendToNarrator}
                  onOpenFullPracticePage={onOpenFullPractice}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
