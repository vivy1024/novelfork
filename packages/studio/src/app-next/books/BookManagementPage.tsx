import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  FileArchive,
  FileText,
  FolderInput,
  FolderOpen,
  Plus,
  ShieldCheck,
} from "lucide-react";

import { BookCover, invalidateBookCoverCache } from "@/components/BookCover";
import { fetchJson } from "@/lib/api-client";
import { SAMPLE_BOOK_API_PATH } from "../backend-contract/api-paths";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { DirectoryPickerDialog } from "../components/DirectoryPickerDialog";
import { WorkspaceCreateWizard, type WorkspaceCreateInput } from "../components/WorkspaceCreateWizard";
import { BookArchiveExportDialog, BookArchiveImportDialog } from "./BookArchiveDialogs";
import { BookCoverEditor } from "./BookCoverEditor";
import { BookShelfCard, RecentBookHero } from "./BookShelfCard";
import { ManuscriptImportDialog } from "./ManuscriptImportDialog";
import { bookShelfStatusLabel, pickRecentBook, type ManagedBook } from "./book-shelf-utils";
import type { ManuscriptImportClient } from "../runtime/manuscript-import-client";
import type {
  RuntimeBookArchiveImportResult,
  RuntimeBookArchiveModule,
  RuntimeBookProvisionOperation,
  RuntimeRebindBookWorkspaceResult,
} from "../runtime/product-contract";
import "./book-shelf.css";

export { bookShelfStatusLabel };

export interface BookManagementPageProps {
  readonly books: readonly ManagedBook[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onNavigateToBook: (bookId: string, panel?: "settings") => void;
  readonly onCreateBook: (input?: WorkspaceCreateInput) => Promise<void> | void;
  readonly onClaimLegacyBook: (
    bookId: string,
  ) => Promise<RuntimeBookProvisionOperation>;
  readonly onImportBook?: (
    sourcePath: string,
  ) => Promise<RuntimeBookProvisionOperation>;
  readonly onRepairBook: (
    bookId: string,
  ) => Promise<RuntimeBookProvisionOperation>;
  readonly onRebindBookWorkspace: (
    bookId: string,
    workspaceRoot: string,
  ) => Promise<RuntimeRebindBookWorkspaceResult>;
  readonly onDeleteBook: (bookId: string) => Promise<void>;
  /** 项目档案：三个回调齐备时才显示导出 / 导入入口。 */
  readonly loadArchiveModules?: () => Promise<readonly RuntimeBookArchiveModule[]>;
  readonly onExportBookArchive?: (bookId: string, modules: readonly string[]) => Promise<void>;
  readonly onImportBookArchive?: (
    archive: File,
    modules: readonly string[],
  ) => Promise<RuntimeBookArchiveImportResult>;
  /** 导入旧稿（只有正文、没有 book.json）：客户端与建书回调齐备时才显示入口。 */
  readonly manuscriptImportClient?: ManuscriptImportClient;
  /** 为旧稿新建一本空书并返回书 ID。 */
  readonly onCreateManuscriptBook?: (title: string) => Promise<string>;
  /** 导入状态变化后刷新书架。 */
  readonly onBooksChanged?: () => Promise<void> | void;
  /** 地址要求直接打开「新建作品」对话框（侧栏「+ 新建作品」）。 */
  readonly createRequested?: boolean;
  /** 对话框已按地址打开：宿主据此把地址里的请求清掉，刷新或后退时不再重复弹出。 */
  readonly onCreateRequestHandled?: () => void;
}

export function BookManagementPage({
  books,
  loading,
  error,
  onNavigateToBook,
  onCreateBook,
  onClaimLegacyBook,
  onImportBook,
  onRepairBook,
  onRebindBookWorkspace,
  onDeleteBook,
  loadArchiveModules,
  onExportBookArchive,
  onImportBookArchive,
  manuscriptImportClient,
  onCreateManuscriptBook,
  onBooksChanged,
  createRequested = false,
  onCreateRequestHandled,
}: BookManagementPageProps) {
  const [createOpen, setCreateOpen] = useState(false);
  const createRequestHandledRef = useRef(onCreateRequestHandled);
  createRequestHandledRef.current = onCreateRequestHandled;
  useEffect(() => {
    if (!createRequested) return;
    setCreateOpen(true);
    createRequestHandledRef.current?.();
  }, [createRequested]);

  const [creating, setCreating] = useState(false);
  const [creatingSample, setCreatingSample] = useState(false);
  const creatingSampleRef = useRef(false);
  const [claimOpen, setClaimOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [importPath, setImportPath] = useState("");
  const [legacyBookId, setLegacyBookId] = useState("");
  const [actionBookId, setActionBookId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ManagedBook | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [rebindTarget, setRebindTarget] = useState<ManagedBook | null>(null);
  const [rebindPath, setRebindPath] = useState("");
  const [rebindPickerOpen, setRebindPickerOpen] = useState(false);
  const [archiveExportTarget, setArchiveExportTarget] = useState<ManagedBook | null>(null);
  const [archiveImportOpen, setArchiveImportOpen] = useState(false);
  const [coverEditorTarget, setCoverEditorTarget] = useState<ManagedBook | null>(null);

  const archiveExportEnabled = Boolean(loadArchiveModules && onExportBookArchive);
  const archiveImportEnabled = Boolean(loadArchiveModules && onImportBookArchive);
  const manuscriptImportEnabled = Boolean(manuscriptImportClient && onCreateManuscriptBook);
  const [manuscriptOpen, setManuscriptOpen] = useState(false);
  const [manuscriptResume, setManuscriptResume] = useState<{ bookId: string; jobId: string } | null>(null);

  const recentBook = useMemo(() => pickRecentBook(books), [books]);

  const openSampleBook = async () => {
    if (creatingSampleRef.current) return;
    creatingSampleRef.current = true;
    setCreatingSample(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await fetchJson<{ bookId: string; created: boolean; title: string }>(
        SAMPLE_BOOK_API_PATH,
        { method: "POST" },
      );
      if (!result.bookId) throw new Error("示例作品未返回有效编号，请重试。");
      // 先刷新宿主书架：工作台需要这本书的可信 Runtime 绑定摘要。
      await onBooksChanged?.();
      onNavigateToBook(result.bookId);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "示例作品准备失败，请重试；已有进度会保留。");
    } finally {
      creatingSampleRef.current = false;
      setCreatingSample(false);
    }
  };

  const claimLegacyBook = async () => {
    const bookId = legacyBookId.trim();
    if (!bookId) return;
    setActionBookId(bookId);
    setActionError(null);
    try {
      const operation = await onClaimLegacyBook(bookId);
      setActionMessage(`旧作品 ${operation.bookId} 已接管`);
      setLegacyBookId("");
      setClaimOpen(false);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "接管旧作品失败");
    } finally {
      setActionBookId(null);
    }
  };

  const importBook = async () => {
    const sourcePath = importPath.trim();
    if (!sourcePath) return;
    setActionBookId("import");
    setActionError(null);
    try {
      if (!onImportBook) return;
      await onImportBook(sourcePath);
      setActionMessage("作品已导入");
      setImportPath("");
      setImportOpen(false);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "导入作品失败");
    } finally {
      setActionBookId(null);
    }
  };

  const repairBook = async (bookId: string) => {
    setActionBookId(bookId);
    setActionError(null);
    try {
      const operation = await onRepairBook(bookId);
      setActionMessage(
        operation.state === "ready"
          ? "作品已检查完毕，可以正常打开。"
          : "作品已检查，仍有问题未修复，请稍后重试。",
      );
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "修复作品绑定失败");
    } finally {
      setActionBookId(null);
    }
  };

  const rebindBook = async () => {
    if (!rebindTarget) return;
    const workspaceRoot = rebindPath.trim();
    if (!workspaceRoot) return;
    setActionBookId(rebindTarget.id);
    setActionError(null);
    try {
      await onRebindBookWorkspace(rebindTarget.id, workspaceRoot);
      setActionMessage(`工作目录已修正为：${workspaceRoot}`);
      setRebindTarget(null);
      setRebindPath("");
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "修正作品目录失败");
    } finally {
      setActionBookId(null);
    }
  };

  const deleteBook = async () => {
    if (!deleteTarget || deleteConfirmation !== deleteTarget.title) return;
    setActionBookId(deleteTarget.id);
    setActionError(null);
    try {
      await onDeleteBook(deleteTarget.id);
      // 书籍摘要尚未告诉前端这本书是否位于外部目录，先用对两种书都成立的说法。
      setActionMessage(`作品 ${deleteTarget.title} 已删除；你自己文件夹里的文件保留不动。`);
      setDeleteTarget(null);
      setDeleteConfirmation("");
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "删除作品失败");
    } finally {
      setActionBookId(null);
    }
  };

  const sharedCardHandlers = {
    manuscriptImportEnabled,
    archiveExportEnabled,
    onOpenBook: onNavigateToBook,
    onResumeManuscript: (bookId: string, jobId: string) => {
      setManuscriptResume({ bookId, jobId });
      setManuscriptOpen(true);
    },
    onEditCover: (book: ManagedBook) => setCoverEditorTarget(book),
    onRepairBook: (bookId: string) => void repairBook(bookId),
    onRebindBook: (book: ManagedBook) => {
      setRebindTarget(book);
      setRebindPath("");
    },
    onExportArchive: (book: ManagedBook) => setArchiveExportTarget(book),
    onDeleteBook: (book: ManagedBook) => {
      setDeleteTarget(book);
      setDeleteConfirmation("");
    },
  };

  const [bookFilter, setBookFilter] = useState("");
  const visibleBooks = useMemo(() => {
    const q = bookFilter.trim().toLowerCase();
    if (!q) return books;
    return books.filter((b) => `${b.title} ${b.platform ?? ""}`.toLowerCase().includes(q));
  }, [books, bookFilter]);

  return (
    <div
      className="flex h-full w-full min-w-0 flex-1 flex-col overflow-auto bg-card"
      data-testid="book-management-page"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-5 py-6 sm:px-8 sm:py-8">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-[var(--nf-hairline,var(--border))] pb-5">
          <div className="space-y-1">
            <div className="flex items-baseline gap-2.5">
              <h1 className="nf-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                我的作品
              </h1>
              {books.length > 0 ? (
                <span className="nf-shelf-tabular text-sm text-muted-foreground">
                  共 {books.length} 部
                </span>
              ) : null}
            </div>
            <p className="text-sm text-muted-foreground">
              回到最近执笔的稿纸，或翻开书架上的任意一部作品。
            </p>
          </div>

          {books.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                className="min-h-9"
                disabled={creatingSample || loading}
                aria-busy={creatingSample}
                onClick={() => void openSampleBook()}
              >
                <BookOpen data-icon="inline-start" className="size-4" />
                {creatingSample ? "正在准备示例…" : "示例作品"}
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="min-h-9">
                    <FolderInput data-icon="inline-start" className="size-4" />
                    导入
                    <ChevronDown data-icon="inline-end" className="size-3.5 opacity-70" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuLabel>导入已有内容</DropdownMenuLabel>
                  {manuscriptImportEnabled ? (
                    <DropdownMenuItem
                      onSelect={() => {
                        setManuscriptResume(null);
                        setManuscriptOpen(true);
                      }}
                    >
                      <FileText className="mr-2 size-4" />
                      导入旧稿
                    </DropdownMenuItem>
                  ) : null}
                  {onImportBook ? (
                    <DropdownMenuItem onSelect={() => setPickerOpen(true)}>
                      <FolderOpen className="mr-2 size-4" />
                      导入已有作品
                    </DropdownMenuItem>
                  ) : null}
                  {archiveImportEnabled ? (
                    <DropdownMenuItem onSelect={() => setArchiveImportOpen(true)}>
                      <FileArchive className="mr-2 size-4" />
                      导入项目档案
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setClaimOpen(true)}>
                    <ShieldCheck className="mr-2 size-4" />
                    接管旧作品
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Button className="min-h-9" onClick={() => setCreateOpen(true)}>
                <Plus data-icon="inline-start" className="size-4" />
                新建作品
              </Button>
            </div>
          ) : null}
        </header>

        {error ? (
          <Alert className="border-destructive/30">
            <AlertTitle className="text-destructive">作品列表加载失败</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {actionError ? (
          <Alert className="border-destructive/30">
            <AlertTitle className="text-destructive">操作失败</AlertTitle>
            <AlertDescription>{actionError}</AlertDescription>
          </Alert>
        ) : null}
        {actionMessage ? (
          <Alert>
            <AlertTitle>操作完成</AlertTitle>
            <AlertDescription>{actionMessage}</AlertDescription>
          </Alert>
        ) : null}

        {loading ? (
          <div className="space-y-6" aria-label="正在加载作品">
            <Skeleton className="h-44 w-full rounded-xl" />
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 3 }, (_, index) => (
                <Skeleton key={index} className="h-40 rounded-xl" />
              ))}
            </div>
          </div>
        ) : books.length === 0 ? (
          <section
            aria-label="空书架"
            data-testid="empty-bookshelf"
            className="mx-auto my-auto flex w-full max-w-lg flex-col items-center rounded-2xl border border-border/80 bg-card px-6 py-10 text-center shadow-sm sm:px-10 sm:py-12"
          >
            <div className="mb-5">
              <BookCover title="新书初稿" size="md" className="w-16" />
            </div>
            <h2 className="nf-display text-xl font-semibold text-foreground sm:text-2xl">
              书架还是空的
            </h2>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted-foreground">
              新建一部作品，直接落笔开篇，或随时与陪写助手一起推演设定与大纲。
            </p>

            {/* 空态仅保留一个突出主动作 */}
            <div className="mt-6">
              <Button size="lg" className="min-h-10 px-6" onClick={() => setCreateOpen(true)}>
                <Plus data-icon="inline-start" className="size-4" />
                新建作品
              </Button>
            </div>

            <div className="mt-7 w-full border-t border-border/70 pt-6">
              <div className="flex flex-col items-center gap-2">
                <Button
                  variant="outline"
                  className="h-auto min-h-9 max-w-full whitespace-normal"
                  disabled={creatingSample}
                  aria-busy={creatingSample}
                  aria-describedby="sample-book-description"
                  onClick={() => void openSampleBook()}
                >
                  <BookOpen data-icon="inline-start" className="size-4" />
                  {creatingSample ? "正在准备示例作品…" : "体验完整示例作品（免配模型）"}
                </Button>
                <p
                  id="sample-book-description"
                  className="max-w-sm text-xs leading-relaxed text-muted-foreground"
                >
                  内置 3 章正文、角色设定、伏笔账本与页边批注，无需填写 API Key 即可逛透工作台
                </p>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {manuscriptImportEnabled ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-8 text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      setManuscriptResume(null);
                      setManuscriptOpen(true);
                    }}
                  >
                    导入旧稿
                  </Button>
                ) : null}
                {onImportBook ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-8 text-muted-foreground hover:text-foreground"
                    onClick={() => setPickerOpen(true)}
                  >
                    导入已有作品
                  </Button>
                ) : null}
                {archiveImportEnabled ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-h-8 text-muted-foreground hover:text-foreground"
                    onClick={() => setArchiveImportOpen(true)}
                  >
                    导入档案
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-8 text-muted-foreground hover:text-foreground"
                  onClick={() => setClaimOpen(true)}
                >
                  接管旧作品
                </Button>
              </div>
            </div>
          </section>
        ) : (
          <div className="space-y-8">
            {recentBook ? (
              <RecentBookHero
                book={recentBook}
                busy={actionBookId === recentBook.id}
                {...sharedCardHandlers}
              />
            ) : null}

            {books.length > 1 ? (
              <section aria-label="全部作品" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-medium tracking-wider text-muted-foreground">
                    全部作品
                  </h2>
                  {books.length >= 4 ? (
                    <Input
                      value={bookFilter}
                      onChange={(e) => setBookFilter(e.target.value)}
                      placeholder="按书名或平台筛选作品…"
                      aria-label="筛选书架作品"
                      className="h-8 w-56 text-xs"
                    />
                  ) : null}
                </div>
                {visibleBooks.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                    没有匹配「{bookFilter.trim()}」的作品
                  </p>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {visibleBooks.map((book) => (
                      <BookShelfCard
                        key={book.id}
                        book={book}
                        busy={actionBookId === book.id}
                        {...sharedCardHandlers}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        )}
      </div>

      {coverEditorTarget ? (
        <BookCoverEditor
          bookId={coverEditorTarget.id}
          title={coverEditorTarget.title}
          onClose={() => setCoverEditorTarget(null)}
          onApplied={() => {
            invalidateBookCoverCache(coverEditorTarget.id);
            void onBooksChanged?.();
          }}
        />
      ) : null}

      {loadArchiveModules && onExportBookArchive ? (
        <BookArchiveExportDialog
          book={archiveExportTarget}
          loadModules={loadArchiveModules}
          onExport={onExportBookArchive}
          onClose={() => setArchiveExportTarget(null)}
          onExported={(message) => {
            setActionError(null);
            setActionMessage(message);
          }}
        />
      ) : null}
      {loadArchiveModules && onImportBookArchive ? (
        <BookArchiveImportDialog
          open={archiveImportOpen}
          loadModules={loadArchiveModules}
          onImport={onImportBookArchive}
          onClose={() => setArchiveImportOpen(false)}
          onOpenBook={onNavigateToBook}
        />
      ) : null}

      {manuscriptImportClient && onCreateManuscriptBook ? (
        <ManuscriptImportDialog
          open={manuscriptOpen}
          resume={manuscriptResume}
          client={manuscriptImportClient}
          createBook={onCreateManuscriptBook}
          onClose={() => setManuscriptOpen(false)}
          onChanged={async () => {
            await onBooksChanged?.();
          }}
          onOpenBook={onNavigateToBook}
        />
      ) : null}

      <WorkspaceCreateWizard
        open={createOpen}
        onOpenChange={setCreateOpen}
        submitting={creating}
        onSubmit={async (input) => {
          setCreating(true);
          try {
            await onCreateBook(input);
            setCreateOpen(false);
          } finally {
            setCreating(false);
          }
        }}
      />

      <DirectoryPickerDialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(path) => {
          setImportPath(path);
          setPickerOpen(false);
          setImportOpen(true);
        }}
        initialPath={importPath || undefined}
      />

      <DirectoryPickerDialog
        open={rebindPickerOpen}
        onClose={() => setRebindPickerOpen(false)}
        onSelect={(path) => {
          setRebindPath(path);
          setRebindPickerOpen(false);
        }}
        initialPath={rebindPath || undefined}
      />

      <Dialog
        open={rebindTarget !== null}
        onOpenChange={(open) => {
          if (!open && actionBookId === null) {
            setRebindTarget(null);
            setRebindPath("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>修正作品工作目录</DialogTitle>
            <DialogDescription>
              作品文件夹搬过位置时，在这里重新指定它的完整路径。
              {rebindTarget ? (
                <>
                  {" "}
                  当前作品：
                  <strong className="mx-1 text-foreground">
                    {rebindTarget.title}
                  </strong>
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="rebind-book-path">正确目录</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="rebind-book-path"
                  value={rebindPath}
                  onChange={(event) => setRebindPath(event.target.value)}
                  placeholder="选择这本书所在的文件夹"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRebindPickerOpen(true)}
                >
                  选择目录
                </Button>
              </div>
              <FieldDescription>
                必须是这本书原来的文件夹；修正后不会移动文件。
              </FieldDescription>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={actionBookId !== null}
              onClick={() => {
                setRebindTarget(null);
                setRebindPath("");
              }}
            >
              取消
            </Button>
            <Button
              disabled={
                !rebindTarget || !rebindPath.trim() || actionBookId !== null
              }
              onClick={() => void rebindBook()}
            >
              {actionBookId === rebindTarget?.id ? "修正中…" : "确认修正"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={importOpen && Boolean(importPath)}
        onOpenChange={(open) => {
          if (!open) setImportOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>导入已有作品</DialogTitle>
            <DialogDescription>
              选择作品所在的文件夹，导入后可以接着写。
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="import-book-path">作品目录</FieldLabel>
              <Input id="import-book-path" value={importPath} readOnly />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportOpen(false)}>
              取消
            </Button>
            <Button
              disabled={actionBookId !== null}
              onClick={() => void importBook()}
            >
              {actionBookId === "import" ? "导入中…" : "确认导入"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && actionBookId === null) {
            setDeleteTarget(null);
            setDeleteConfirmation("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>永久删除作品</DialogTitle>
            <DialogDescription>
              此操作会删除这本书的全部数据和对话记录，且无法撤销。
              放在默认位置的作品文件会一并删除；放在你自己文件夹里的文件保留不动。请输入作品名
              <strong className="mx-1 text-foreground">
                {deleteTarget?.title}
              </strong>
              进行二次确认。
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="delete-book-confirmation">作品名</FieldLabel>
              <Input
                id="delete-book-confirmation"
                value={deleteConfirmation}
                onChange={(event) => setDeleteConfirmation(event.target.value)}
                autoComplete="off"
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={actionBookId !== null}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={
                !deleteTarget ||
                deleteConfirmation !== deleteTarget.title ||
                actionBookId !== null
              }
              onClick={() => void deleteBook()}
            >
              {actionBookId === deleteTarget?.id ? "删除中…" : "永久删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={claimOpen} onOpenChange={setClaimOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>接管旧作品</DialogTitle>
            <DialogDescription>
              接管已经存在但尚未出现在作品列表中的作品。
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field data-invalid={Boolean(actionError)}>
              <FieldLabel htmlFor="legacy-book-id">作品编号</FieldLabel>
              <Input
                id="legacy-book-id"
                value={legacyBookId}
                onChange={(event) => setLegacyBookId(event.target.value)}
                placeholder="例如：my-legacy-book"
                aria-invalid={Boolean(actionError)}
              />
              <FieldDescription>
                必须是受控根目录中的单一路径段。
              </FieldDescription>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => setClaimOpen(false)}>
              取消
            </Button>
            <Button
              disabled={!legacyBookId.trim() || actionBookId !== null}
              onClick={() => void claimLegacyBook()}
            >
              {actionBookId ? "接管中…" : "确认接管"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
