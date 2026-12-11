import { useEffect, useMemo, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { createRuntimeProductClient, type RuntimeProductClient } from "../../runtime/product-contract";
import { RuntimeProjectSettingsMount } from "../../runtime/RuntimeProjectSettingsMount";
import { SettingsPage } from "../components/SettingsPage";

export interface BookRuntimeSettingsPanelProps {
  /** 测试注入；缺省用产品契约客户端读书架。 */
  readonly client?: Pick<RuntimeProductClient, "getBootstrap">;
}

interface BookRuntimeOption {
  readonly id: string;
  readonly title: string;
  /** 服务端可信绑定给出的 Runtime 项目；建书尚未走完时为 null。 */
  readonly runtimeProjectId: string | null;
}

type ShelfState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly books: readonly BookRuntimeOption[] };

/**
 * 设置 › 小说 › 书籍运行环境：AI 为每本书准备的工具、技能与权限（Runtime 项目设置）。
 *
 * 每本书对应一个 Runtime 项目，项目 id 只取服务端可信绑定（bootstrap 返回的 runtimeProjectId），
 * 前端不拼、不猜。默认由 AI 自己管理，作者日常不用来这里，所以不放在写作台的本书设置里；
 * 选中一本书之后才挂载 Runtime 自己的项目设置界面，Runtime 仍是这些设置的唯一实现方。
 */
export function BookRuntimeSettingsPanel({ client }: BookRuntimeSettingsPanelProps) {
  const productClient = useMemo(() => client ?? createRuntimeProductClient(), [client]);
  const [shelf, setShelf] = useState<ShelfState>({ status: "loading" });
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setShelf({ status: "loading" });
    productClient
      .getBootstrap()
      .then((bootstrap) => {
        if (!active) return;
        setShelf({
          status: "ready",
          books: bootstrap.books.map((book) => ({
            id: book.id,
            title: book.title,
            runtimeProjectId: book.runtimeProjectId ?? null,
          })),
        });
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setShelf({ status: "error", message: reason instanceof Error ? reason.message : String(reason) });
      });
    return () => { active = false; };
  }, [productClient]);

  const books = shelf.status === "ready" ? shelf.books : [];
  const selected = books.find((book) => book.id === selectedBookId) ?? null;

  return (
    <SettingsPage
      title="书籍运行环境"
      description="这里是 AI 为每本书准备的工具和技能，默认由 AI 自己管理，一般不需要改动。"
    >
      {shelf.status === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">正在读取书架…</p>
      ) : null}
      {shelf.status === "error" ? (
        <Alert>
          <AlertTitle>书架读取失败</AlertTitle>
          <AlertDescription>{shelf.message || "没能读到书架上的作品，请稍后重试。"}</AlertDescription>
        </Alert>
      ) : null}
      {shelf.status === "ready" && books.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="book-runtime-empty">书架上还没有作品，建好书后再来这里。</p>
      ) : null}
      {shelf.status === "ready" && books.length > 0 ? (
        <Field data-testid="book-runtime-picker">
          <FieldLabel htmlFor="book-runtime-select">选择作品</FieldLabel>
          <Select value={selectedBookId ?? undefined} onValueChange={setSelectedBookId}>
            <SelectTrigger id="book-runtime-select" aria-label="选择作品" className="w-full max-w-sm">
              <SelectValue placeholder="选一本书再查看" />
            </SelectTrigger>
            <SelectContent>
              {books.map((book) => (
                <SelectItem key={book.id} value={book.id} disabled={!book.runtimeProjectId}>
                  {book.runtimeProjectId ? book.title : `${book.title}（还在准备）`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription>每本书各有一套，只对选中的这本书生效。</FieldDescription>
        </Field>
      ) : null}
      {selected?.runtimeProjectId ? (
        <RuntimeProjectSettingsMount key={selected.runtimeProjectId} projectId={selected.runtimeProjectId} />
      ) : null}
    </SettingsPage>
  );
}
