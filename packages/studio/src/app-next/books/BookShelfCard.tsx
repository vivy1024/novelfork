import {
  ArrowRight,
  Clock,
  Download,
  FolderPen,
  Image as ImageIcon,
  MoreHorizontal,
  RefreshCw,
  Settings,
  Trash2,
} from "lucide-react";

import { BookCover, useBookCoverSummary } from "@/components/BookCover";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  bookShelfStatusLabel,
  buildBookProgressItems,
  formatBookUpdatedAt,
  type ManagedBook,
} from "./book-shelf-utils";

export interface BookCardActionsProps {
  readonly book: ManagedBook;
  readonly busy: boolean;
  readonly manuscriptImportEnabled: boolean;
  readonly archiveExportEnabled: boolean;
  readonly onOpenBook: (bookId: string, panel?: "settings") => void;
  readonly onResumeManuscript: (bookId: string, jobId: string) => void;
  readonly onEditCover: (book: ManagedBook) => void;
  readonly onRepairBook: (bookId: string) => void;
  readonly onRebindBook: (book: ManagedBook) => void;
  readonly onExportArchive: (book: ManagedBook) => void;
  readonly onDeleteBook: (book: ManagedBook) => void;
}

function BookOverflowMenu({
  book,
  busy,
  archiveExportEnabled,
  onOpenBook,
  onEditCover,
  onRepairBook,
  onRebindBook,
  onExportArchive,
  onDeleteBook,
}: Omit<BookCardActionsProps, "manuscriptImportEnabled" | "onResumeManuscript">) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
          disabled={busy}
          aria-label={`更多操作：${book.title}`}
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onSelect={() => onEditCover(book)}>
          <ImageIcon className="mr-2 size-4" />
          更换封面
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onOpenBook(book.id, "settings")}>
          <Settings className="mr-2 size-4" />
          本书设置
        </DropdownMenuItem>
        {archiveExportEnabled ? (
          <DropdownMenuItem onSelect={() => onExportArchive(book)}>
            <Download className="mr-2 size-4" />
            导出档案
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onRepairBook(book.id)}>
          <RefreshCw className="mr-2 size-4" />
          修复绑定
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onRebindBook(book)}>
          <FolderPen className="mr-2 size-4" />
          修正目录
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => onDeleteBook(book)}
        >
          <Trash2 className="mr-2 size-4" />
          删除作品
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BookStatusBadge({ book }: { readonly book: ManagedBook }) {
  if (book.manuscriptImportJobId) {
    return <Badge variant="secondary">导入中</Badge>;
  }
  const label = bookShelfStatusLabel(book.status);
  if (!label) return null;
  return (
    <Badge variant="secondary" data-testid="book-shelf-status">
      {label}
    </Badge>
  );
}

/**
 * 「最近创作」主卡：大书封 + 真实卷章字数/更新时间 + 突出「继续写作」主动作。
 */
export function RecentBookHero(props: BookCardActionsProps) {
  const {
    book,
    busy,
    manuscriptImportEnabled,
    archiveExportEnabled,
    onOpenBook,
    onResumeManuscript,
    onEditCover,
    onRepairBook,
    onRebindBook,
    onExportArchive,
    onDeleteBook,
  } = props;
  const { ref, summary } = useBookCoverSummary(book.id);
  const progress = summary?.progress;
  const progressItems = buildBookProgressItems(book, progress);
  const updatedLabel = formatBookUpdatedAt(progress?.updatedAt ?? book.updatedAt);
  const isImporting = Boolean(book.manuscriptImportJobId && manuscriptImportEnabled);

  return (
    <section
      ref={ref as React.RefObject<HTMLElement | null>}
      aria-label="最近创作"
      data-testid="recent-book-hero"
      className="nf-shelf-hero rounded-xl p-5 sm:p-6"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wider text-muted-foreground">
          最近创作
        </span>
        {updatedLabel ? (
          <span className="nf-shelf-tabular inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="size-3.5" aria-hidden="true" />
            {updatedLabel}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
        <button
          type="button"
          className="nf-shelf-cover-trigger shrink-0 self-start"
          aria-label={`更换《${book.title}》封面`}
          onClick={() => onEditCover(book)}
        >
          <BookCover
            title={book.title}
            size="lg"
            cover={summary?.current ?? null}
          />
          <span className="nf-shelf-cover-badge" aria-hidden="true">
            <ImageIcon className="size-3" />
            换封面
          </span>
        </button>

        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="nf-display line-clamp-2 text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                  {book.title}
                </h2>
                <BookStatusBadge book={book} />
              </div>

              {progressItems.length > 0 ? (
                <p className="nf-shelf-tabular flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                  {progressItems.map((item, idx) => (
                    <span key={idx} className="inline-flex items-center gap-2">
                      {idx > 0 ? (
                        <span aria-hidden="true" className="text-border">
                          ·
                        </span>
                      ) : null}
                      <span>{item}</span>
                    </span>
                  ))}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {isImporting ? (
              <Button
                className="min-h-9"
                onClick={() => onResumeManuscript(book.id, book.manuscriptImportJobId!)}
              >
                继续导入
                <ArrowRight data-icon="inline-end" className="size-4" />
              </Button>
            ) : null}
            <Button
              variant={isImporting ? "outline" : "default"}
              className="min-h-9"
              onClick={() => onOpenBook(book.id)}
            >
              继续写作
              {!isImporting ? <ArrowRight data-icon="inline-end" className="size-4" /> : null}
            </Button>
            <Button
              variant="outline"
              className="min-h-9"
              onClick={() => onEditCover(book)}
            >
              <ImageIcon data-icon="inline-start" className="size-4" />
              更换封面
            </Button>
            <BookOverflowMenu
              book={book}
              busy={busy}
              archiveExportEnabled={archiveExportEnabled}
              onOpenBook={onOpenBook}
              onEditCover={onEditCover}
              onRepairBook={onRepairBook}
              onRebindBook={onRebindBook}
              onExportArchive={onExportArchive}
              onDeleteBook={onDeleteBook}
            />
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * 书架单书卡：真实缩略图或主题题签 + 真实元数据 + 「继续写作」与收拢的「更多」菜单。
 */
export function BookShelfCard(props: BookCardActionsProps) {
  const {
    book,
    busy,
    manuscriptImportEnabled,
    archiveExportEnabled,
    onOpenBook,
    onResumeManuscript,
    onEditCover,
    onRepairBook,
    onRebindBook,
    onExportArchive,
    onDeleteBook,
  } = props;
  const { ref, summary } = useBookCoverSummary(book.id);
  const progress = summary?.progress;
  const progressItems = buildBookProgressItems(book, progress);
  const updatedLabel = formatBookUpdatedAt(progress?.updatedAt ?? book.updatedAt);
  const isImporting = Boolean(book.manuscriptImportJobId && manuscriptImportEnabled);

  return (
    <article
      ref={ref as React.RefObject<HTMLElement | null>}
      data-testid="book-shelf-card"
      className="nf-shelf-card flex flex-col justify-between gap-4 rounded-xl p-4"
    >
      <div className="flex items-start gap-3.5">
        <button
          type="button"
          className="nf-shelf-cover-trigger shrink-0"
          aria-label={`更换《${book.title}》封面`}
          onClick={() => onEditCover(book)}
        >
          <BookCover
            title={book.title}
            size="md"
            cover={summary?.current ?? null}
            className="w-16"
          />
          <span className="nf-shelf-cover-badge" aria-hidden="true">
            换封面
          </span>
        </button>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-start justify-between gap-1.5">
            <h3
              className="nf-display line-clamp-2 text-base font-semibold leading-snug text-foreground"
              title={book.title}
            >
              {book.title}
            </h3>
            <BookOverflowMenu
              book={book}
              busy={busy}
              archiveExportEnabled={archiveExportEnabled}
              onOpenBook={onOpenBook}
              onEditCover={onEditCover}
              onRepairBook={onRepairBook}
              onRebindBook={onRebindBook}
              onExportArchive={onExportArchive}
              onDeleteBook={onDeleteBook}
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <BookStatusBadge book={book} />
            {updatedLabel ? (
              <span className="nf-shelf-tabular text-xs text-muted-foreground">
                {updatedLabel}
              </span>
            ) : null}
          </div>

          {progressItems.length > 0 ? (
            <p className="nf-shelf-tabular line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {progressItems.join(" · ")}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex items-center gap-2 pt-0.5">
        {isImporting ? (
          <Button
            size="sm"
            className="min-h-8 flex-1"
            onClick={() => onResumeManuscript(book.id, book.manuscriptImportJobId!)}
          >
            继续导入
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={isImporting ? "outline" : "secondary"}
          className="min-h-8 flex-1"
          onClick={() => onOpenBook(book.id)}
        >
          继续写作
        </Button>
      </div>
    </article>
  );
}
