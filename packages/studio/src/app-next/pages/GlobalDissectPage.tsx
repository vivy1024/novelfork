import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { BookMarked, ExternalLink, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchJson } from "@/hooks/use-api";
import {
  DissectLibraryPanel,
  PracticeWorkshopPanel,
  type CompareRunState,
  type DissectBookIdentity,
  type DissectBookKind,
  type DissectChapterTarget,
  type DissectOpenTargetRequest,
  type DissectReadingContext,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";
import { STUDY_SCOPE_API_PATH } from "../backend-contract/api-paths";
import type { RuntimeProductClient } from "../runtime/product-contract";
import type { ShellBookItem } from "../shell/shell-route";
import { StudyAssistant, type StudyHandle } from "./StudyAssistant";

export interface GlobalDissectPageProps {
  readonly books: readonly ShellBookItem[];
  readonly client: RuntimeProductClient;
  readonly dissectDocPath?: string;
  readonly initialTarget?: DissectChapterTarget | null;
  readonly onOpenBook: (bookId: string, mode: "dissect" | "practice") => void;
  readonly onOpenSettings?: () => void;
}

type StudyWorkspaceMode = "dissect" | "compare" | "practice";

/** 作者级独立研习工作台：拆书建库 → 深度阅读 → 跨书检索 → 横向比较 → 提炼技法 → 定向练笔 → 点评重写 → 研究沉淀。 */
export function GlobalDissectPage({
  books,
  client,
  dissectDocPath,
  initialTarget,
  onOpenBook,
  onOpenSettings,
}: GlobalDissectPageProps) {
  const [scopeId, setScopeId] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<StudyWorkspaceMode>("dissect");
  const [source, setSource] = useState("");
  const [slug, setSlug] = useState<string | null>(null);
  const [selectedKind, setSelectedKind] = useState<DissectBookKind | null>(null);
  const [availableLibraryBooks, setAvailableLibraryBooks] = useState<readonly DissectBookIdentity[]>([]);
  const [libraryBooksLoaded, setLibraryBooksLoaded] = useState(false);
  const [readingContext, setReadingContext] = useState<DissectReadingContext | null>(null);
  const [compareRunState, setCompareRunState] = useState<CompareRunState>({ status: "idle" });
  const [assistantOpen, setAssistantOpen] = useState(false);

  // 研究助手或横评成果中直接打开个人拆书笔记 / 按「书种 + 书名 + 章/节」精确回跳
  const [personalOpenDoc, setPersonalOpenDoc] = useState<{ readonly path: string; readonly seq: number } | null>(null);
  const [personalOpenTarget, setPersonalOpenTarget] = useState<DissectOpenTargetRequest | null>(
    () => initialTarget ? { ...initialTarget, seq: 1 } : null,
  );

  // 从拆书阅读 / 技法报告 / 多书横评带上下文（书名 + 书种 + 技法意图）切入定向练笔
  const [practiceContext, setPracticeContext] = useState<{
    readonly referenceBookTitle: string | null;
    readonly referenceBookKind?: DissectBookKind | null;
    readonly techniqueHint?: string | null;
  }>({ referenceBookTitle: null, referenceBookKind: null });

  const [dirty, setDirty] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const assistant = useRef<StudyHandle>(null);
  const router = useRouter();
  const oldBook = books.find((b) => b.id === source);
  const showPersonal = !source;

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void fetchJson<{ scopeId: string }>(STUDY_SCOPE_API_PATH, { signal: controller.signal })
      .then((result) => {
        if (!result?.scopeId) throw new Error("未能确认个人拆书库，请重新登录或重试。");
        if (!controller.signal.aborted) setScopeId(result.scopeId);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "读取个人库失败，请重试。");
      });
    return () => controller.abort();
  }, [attempt]);

  const preventLoss = useCallback(() => {
    if (dirty) setBlocked(true);
    return !!dirty;
  }, [dirty]);

  useEffect(() => {
    if (!dirty) {
      setBlocked(false);
      return;
    }
    return router.history.block({ enableBeforeUnload: true, blockerFn: preventLoss });
  }, [dirty, preventLoss, router]);

  const handleOpenPersonalNote = useCallback(
    (notePath: string) => {
      if (preventLoss()) return;
      setMode("dissect");
      setPersonalOpenDoc((prev) => ({ path: notePath, seq: (prev?.seq ?? 0) + 1 }));
    },
    [preventLoss],
  );

  const handleOpenPersonalBookTarget = useCallback(
    (target: { slug: string; kind: DissectBookKind; ordinal?: number }) => {
      if (preventLoss()) return;
      // 若书籍已不在当前库中且书单已加载，不强制把用户从横评/研究视图踢走，同时让拆书面板也记录准确告警
      const exists =
        !libraryBooksLoaded
        || availableLibraryBooks.some((b) => b.slug === target.slug && b.kind === target.kind);
      if (exists) {
        setMode("dissect");
      }
      setPersonalOpenTarget((prev) => ({
        slug: target.slug,
        kind: target.kind,
        ...(typeof target.ordinal === "number" && target.ordinal >= 1 ? { ordinal: target.ordinal } : {}),
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [availableLibraryBooks, libraryBooksLoaded, preventLoss],
  );

  const handleStartPracticeForBook = useCallback(
    (bookTitle: string, techniqueHint?: string, bookKind?: DissectBookKind) => {
      if (preventLoss()) return;
      setPracticeContext({
        referenceBookTitle: bookTitle,
        referenceBookKind: bookKind ?? null,
        ...(techniqueHint ? { techniqueHint } : {}),
      });
      setMode("practice");
    },
    [preventLoss],
  );

  const handleSelectedBookChange = useCallback((nextSlug: string | null, nextKind?: DissectBookKind | null) => {
    setSlug(nextSlug);
    setSelectedKind(nextKind ?? null);
  }, []);

  const handleAvailableBooksChange = useCallback((list: readonly DissectBookIdentity[]) => {
    setAvailableLibraryBooks(list);
    setLibraryBooksLoaded(true);
  }, []);

  // 切到「刻意练笔」页签时，左侧没有打开任何拆书读本，绝不把之前浏览过的参考书暗带给研究助手
  const effectiveAssistantContext = mode === "practice" ? null : readingContext;

  return (
    <section
      className="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col bg-card"
      data-testid="global-dissect-page"
      aria-label="拆书与练笔"
    >
      <header className="flex h-11 min-h-11 shrink-0 items-center gap-3 overflow-x-auto border-b border-[var(--nf-hairline)] bg-card px-4 sm:px-5">
        <div className="flex shrink-0 items-center gap-2 pr-1">
          <BookMarked className="size-4 text-primary" strokeWidth={1.65} />
          <span className="nf-display text-sm font-semibold text-foreground">拆书与练笔</span>
        </div>

        <Tabs
          value={mode}
          onValueChange={(value) => {
            if ((value === "dissect" || value === "compare" || value === "practice") && !preventLoss()) {
              if (value === "practice") {
                const inheritedBook =
                  readingContext?.mode === "compare"
                    ? readingContext.compareSelection?.slugs[0] ?? slug
                    : readingContext?.slug ?? slug;
                const inheritedKind =
                  readingContext?.mode === "compare"
                    ? readingContext.compareSelection?.bookKinds[0] ?? selectedKind
                    : readingContext?.bookKind ?? selectedKind;
                setPracticeContext((prev) => ({
                  referenceBookTitle: inheritedBook ?? prev.referenceBookTitle,
                  referenceBookKind: inheritedBook ? (inheritedKind ?? null) : prev.referenceBookKind,
                  techniqueHint: prev.techniqueHint,
                }));
              }
              setMode(value);
            }
          }}
        >
          <TabsList aria-label="学习方式" className="h-7 rounded-lg bg-muted/60 p-0.5">
            <TabsTrigger value="dissect" className="h-6 rounded-md px-2.5 text-xs">拆书库</TabsTrigger>
            <TabsTrigger value="compare" className="h-6 rounded-md px-2.5 text-xs">多书横评</TabsTrigger>
            <TabsTrigger value="practice" className="h-6 rounded-md px-2.5 text-xs">刻意练笔</TabsTrigger>
          </TabsList>
        </Tabs>

        {books.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <select
              aria-label="资料来源"
              className="h-7 max-w-44 truncate rounded-md border border-[var(--nf-hairline)] bg-muted/30 px-2 text-xs text-foreground outline-none transition-colors hover:bg-muted/60 focus:border-primary"
              value={source}
              onChange={(e) => {
                if (!preventLoss()) {
                  setSlug(null);
                  setSelectedKind(null);
                  setReadingContext(null);
                  setPersonalOpenDoc(null);
                  setPersonalOpenTarget(null);
                  setSource(e.target.value);
                  if (e.target.value) setAssistantOpen(false);
                }
              }}
            >
              <option value="">我的个人库</option>
              <optgroup label="作品内的资料">
                {books.map((book) => (
                  <option key={book.id} value={book.id}>
                    《{book.title}》
                  </option>
                ))}
              </optgroup>
            </select>

            {oldBook ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => onOpenBook(oldBook.id, mode === "practice" ? "practice" : "dissect")}
              >
                <ExternalLink className="size-3.5" />
                在作品中打开
              </Button>
            ) : null}
          </div>
        ) : null}

        {showPersonal && scopeId ? (
          <Button
            size="sm"
            variant={assistantOpen ? "secondary" : "ghost"}
            aria-pressed={assistantOpen}
            className="ml-auto h-7 shrink-0 gap-1.5 px-2.5 text-xs"
            onClick={() => setAssistantOpen((prev) => !prev)}
          >
            <Sparkles data-icon="inline-start" className="size-3.5 text-primary" />
            AI 研究助手
          </Button>
        ) : null}
      </header>

      {blocked && dirty ? (
        <p className="shrink-0 border-b border-warning/30 bg-warning/10 px-5 py-2 text-xs text-foreground" role="alert">
          《{dirty}》有未保存的修改。请先保存笔记，或取消编辑后再切换离开。
        </p>
      ) : null}

      {dissectDocPath && showPersonal && books.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/50 px-5 py-2 text-xs">
          <span className="text-muted-foreground">这是作品内的拆书文档链接，请选择所属作品打开：</span>
          {books.map((book) => (
            <Button key={book.id} variant="outline" size="sm" className="h-7 text-xs" onClick={() => onOpenBook(book.id, "dissect")}>
              {book.title}
            </Button>
          ))}
        </div>
      ) : null}

      {/* 主体：左中工作面 + 右侧常驻可折叠 AI 研究助手 */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {source && !oldBook ? (
            <p role="alert" className="p-6 text-sm text-muted-foreground">原作品不可用，请切回个人库。</p>
          ) : showPersonal && error ? (
            <div role="alert" className="flex items-center gap-3 p-6 text-sm text-destructive">
              <span>{error}</span>
              <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
                重试
              </Button>
            </div>
          ) : showPersonal && !scopeId ? (
            <p role="status" className="p-6 text-sm text-muted-foreground">正在打开个人拆书库…</p>
          ) : mode === "practice" ? (
            <PracticeWorkshopPanel
              key={source || scopeId}
              bookId={source || scopeId}
              personalScopeId={showPersonal ? scopeId : undefined}
              initialReferenceBookTitle={showPersonal ? practiceContext.referenceBookTitle : undefined}
              initialReferenceBookKind={showPersonal ? practiceContext.referenceBookKind : undefined}
              initialTechniqueHint={showPersonal ? practiceContext.techniqueHint : undefined}
              onOpenReferenceBookInDissect={
                showPersonal
                  ? (bookTitle, bookKind) => {
                      // 严格按书名 + 书种精确回跳；旧记录或未指定书种时绝不猜测同名书归属
                      if (bookKind === "novel" || bookKind === "knowledge") {
                        handleOpenPersonalBookTarget({ slug: bookTitle, kind: bookKind });
                        return;
                      }
                      if (!preventLoss()) {
                        setMode("dissect");
                      }
                    }
                  : undefined
              }
            />
          ) : (
            <DissectLibraryPanel
              key={source || scopeId}
              bookId={source || scopeId}
              personal={showPersonal}
              personalScopeId={showPersonal ? scopeId : undefined}
              compareView={mode === "compare"}
              onCompareViewChange={(active) => setMode(active ? "compare" : "dissect")}
              compareRunState={showPersonal ? compareRunState : undefined}
              onDirtyChange={setDirty}
              onSelectedBookChange={handleSelectedBookChange}
              onAvailableBooksChange={handleAvailableBooksChange}
              onReadingContextChange={setReadingContext}
              onStartPracticeForBook={showPersonal ? handleStartPracticeForBook : undefined}
              onOpenSettings={onOpenSettings}
              openDocPath={oldBook ? dissectDocPath : personalOpenDoc?.path}
              openDocSeq={personalOpenDoc?.seq}
              skipBookmarkRestore={showPersonal && initialTarget === null}
              openTargetRequest={showPersonal ? personalOpenTarget : null}
              onStudyAction={showPersonal ? (req) => assistant.current?.analyze(req) : undefined}
              onCancelStudyAction={showPersonal ? () => assistant.current?.cancelActive() : undefined}
              onPrefillNarrator={showPersonal ? (excerpt) => assistant.current?.open(excerpt) : undefined}
            />
          )}
        </div>

        {showPersonal && scopeId ? (
          <StudyAssistant
            key={scopeId}
            handle={assistant}
            open={assistantOpen}
            onOpenChange={setAssistantOpen}
            scopeId={scopeId}
            slug={slug}
            readingContext={effectiveAssistantContext}
            availableLibraryBooks={availableLibraryBooks}
            libraryBooksLoaded={libraryBooksLoaded}
            books={books}
            client={client}
            onCompareStateChange={setCompareRunState}
            onOpenDissectNote={handleOpenPersonalNote}
            onOpenDissectBookTarget={handleOpenPersonalBookTarget}
            onEnterCompareMode={() => {
              if (!preventLoss()) setMode("compare");
            }}
            onOpenSettings={onOpenSettings}
          />
        ) : null}
      </div>
    </section>
  );
}
