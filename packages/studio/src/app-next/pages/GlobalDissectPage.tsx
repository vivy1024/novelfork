import { Button } from "@/components/ui/button";
import type { ShellBookItem } from "../shell/shell-route";

export interface GlobalDissectPageProps {
  readonly books: readonly ShellBookItem[];
  readonly loading: boolean;
  readonly dissectDocPath?: string;
  readonly onOpenBook: (bookId: string, mode: "dissect" | "practice") => void;
  readonly onNavigateToBooks: () => void;
}

/** 全局入口只选作品；拆书、文档编辑和练笔均由单书工作台承接。 */
export function GlobalDissectPage({ books, loading, dissectDocPath, onOpenBook, onNavigateToBooks }: GlobalDissectPageProps) {
  if (loading && books.length === 0) {
    return <p role="status" className="p-6 text-sm text-muted-foreground">正在读取作品…</p>;
  }

  if (books.length === 0) {
    return (
      <section className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-testid="global-dissect-empty">
        <h1 className="text-lg font-medium">拆书与练笔</h1>
        <p className="text-sm text-muted-foreground">还没有可用作品。先在作品书架新建一本，就能导入参考书、记录拆书笔记或开始练笔。</p>
        <Button type="button" onClick={onNavigateToBooks}>前往作品书架</Button>
      </section>
    );
  }

  return (
    <section className="h-full overflow-y-auto px-5 py-6" data-testid="global-dissect-page">
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        <header className="flex flex-col gap-1">
          <h1 className="text-lg font-medium">拆书与练笔</h1>
          <p className="text-sm text-muted-foreground">
            {dissectDocPath ? "选择指定文档所属的作品，在工作台打开。" : "选择要在哪本作品的工作台拆书或练笔。记录各自保存，不会跨作品混用。"}
          </p>
        </header>
        <ul className="flex flex-col gap-2" aria-label="选择作品">
          {books.map((book) => (
            <li key={book.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-card px-3 py-2">
              <h2 className="min-w-0 break-words text-sm font-medium">{book.title}</h2>
              <div className="flex shrink-0 gap-2">
                <Button type="button" variant="secondary" onClick={() => onOpenBook(book.id, "dissect")}>
                  {dissectDocPath ? "打开指定文档" : "打开拆书"}
                </Button>
                <Button type="button" variant="ghost" onClick={() => onOpenBook(book.id, "practice")}>打开练笔</Button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
