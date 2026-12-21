import { AlertTriangle, Settings } from "lucide-react";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";

import { useLocalAppearanceEffects } from "@/hooks/use-local-preferences";

import {
  createFetchJsonContractClient,
  createResourceClient,
  type ContractResult,
  type ResourceDomainClient,
} from "./backend-contract";
import { type StudioNextRoute } from "./entry";
// 套路页：通用部分嵌 Runtime 原页；按书覆盖、写作配置与子代理小说工具是 NovelFork 自己的面板。
const RoutinesNextPage = lazy(() =>
  import("./routines/RoutinesNextPage").then((m) => ({
    default: m.RoutinesNextPage,
  })),
);
// 设置页：通用部分嵌 Runtime 原页；外观、Embedding、用户与关于是 NovelFork 自己的面板。
const SettingsNextPage = lazy(() =>
  import("./settings/SettingsNextPage").then((m) => ({
    default: m.SettingsNextPage,
  })),
);
const SessionCenterPage = lazy(() =>
  import("./sessions/SessionCenterPage").then((m) => ({
    default: m.SessionCenterPage,
  })),
);
const BookManagementPageLazy = lazy(() =>
  import("./books/BookManagementPage").then((m) => ({
    default: m.BookManagementPage,
  })),
);
const MarketResearchPageLazy = lazy(() =>
  import("./market/MarketResearchPage").then((m) => ({
    default: m.MarketResearchPage,
  })),
);
const GlobalDissectPageLazy = lazy(() =>
  import("./pages/GlobalDissectPage").then((m) => ({
    default: m.GlobalDissectPage,
  })),
);
const RuntimeNarratorConversationLoaderLazy = lazy(() =>
  import("./runtime/RuntimeNarratorConversationRoute").then((m) => ({
    default: m.RuntimeNarratorConversationLoader,
  })),
);
const RuntimeWritingWorkbenchRouteLazy = lazy(() =>
  import("./runtime/RuntimeWritingWorkbenchRoute").then((m) => ({
    default: m.RuntimeWritingWorkbenchRoute,
  })),
);
import { BookCover } from "../components/BookCover";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  AgentShell,
  recentTabKey,
  recentTabNarratorId,
  toShellPath,
  parseShellRoute,
  useShellDataStore,
  type ShellBookItem,
  type ShellRecentTabItem,
  type ShellRoute,
  type ShellSessionItem,
  type ShellDataProviderSummary,
  type ShellDataProviderStatus,
} from "./shell";
import {
  createRuntimeProductClient,
  type RuntimeProductClient,
} from "./runtime/product-contract";
import { clearRuntimeAuthentication } from "./runtime/auth";
import {
  createRuntimeNarratorClient,
  type RuntimeNarratorClient,
} from "./runtime/runtime-narrator-client";
import { useRuntimeShellData } from "./runtime/useRuntimeShellData";
import {
  GettingStartedChecklist,
  type GettingStartedStatus,
} from "../components/onboarding/GettingStartedChecklist";
import { useApi, fetchJson } from "../hooks/use-api";
import { ToastContainer } from "../components/ui/toast";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RuntimePageMount } from "./runtime/RuntimePageMount";
import { runtimePageSectionOf, type RuntimePageSection } from "./runtime/runtime-page-sections";
import { runtimePageRoute } from "./shell/shell-route";
import { StorageIntegrityBanner } from "./shell/StorageIntegrityBanner";

const RUNTIME_PAGE_LABELS: Record<Exclude<RuntimePageSection, "routines" | "settings">, string> = {
  search: "搜索",
  knowledge: "知识库",
  "scheduled-tasks": "定时任务",
  learn: "学习",
};
import { DirectoryPickerDialog } from "./components/DirectoryPickerDialog";
import { WorkspaceCreateWizard, type WorkspaceCreateInput } from "./components/WorkspaceCreateWizard";
import { createManuscriptImportClient } from "./runtime/manuscript-import-client";
import type { WorkbenchCanvasContext } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

interface StudioNextAppProps {
  readonly initialRoute?: StudioNextRoute; // kept for API compat; ignored when router is active
}

function ShellPlaceholder({
  title,
  description,
}: {
  readonly title: string;
  readonly description: string;
}) {
  return (
    <section
      className="flex h-full flex-1 flex-col p-6"
      data-testid="agent-shell-route"
    >
      <h1 className="mt-2 text-2xl font-semibold">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{description}</p>
    </section>
  );
}

/** 旧稿导入的请求封装没有状态，整个外壳共用一份。 */
const manuscriptImportClient = createManuscriptImportClient();

function LazyFallback() {
  return (
    <div className="flex h-full flex-1 items-center justify-center">
      <p className="text-sm text-muted-foreground animate-pulse">加载中…</p>
    </div>
  );
}

interface LazyErrorBoundaryState {
  error: Error | null;
}

class LazyErrorBoundary extends Component<
  { children: ReactNode; fallbackLabel?: string },
  LazyErrorBoundaryState
> {
  state: LazyErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 p-6">
          <p className="text-sm text-destructive">
            加载{this.props.fallbackLabel ?? "页面"}失败
          </p>
          <p className="text-xs text-muted-foreground">
            {this.state.error.message}
          </p>
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
            onClick={() => this.setState({ error: null })}
          >
            重试
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function providerSummaryRecord(
  providerSummary: ShellDataProviderSummary | null,
): Record<string, unknown> | null {
  if (!providerSummary || typeof providerSummary !== "object") return null;
  const record = providerSummary as Record<string, unknown>;
  if (record.summary && typeof record.summary === "object")
    return record.summary as Record<string, unknown>;
  return record;
}

type ProviderRuntimeStatusView = {
  readonly hasUsableModel?: boolean;
  readonly hasProvider?: boolean;
  /** 模型状态说明；未就绪时是服务端给出的具体原因。 */
  readonly label?: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly lastConnectionError?: string;
};

function providerRuntimeStatus(
  providerStatus: ShellDataProviderStatus | null,
): ProviderRuntimeStatusView | null {
  if (!providerStatus || typeof providerStatus !== "object") return null;
  const record = providerStatus as Record<string, unknown>;
  if (record.status && typeof record.status === "object")
    return record.status as ProviderRuntimeStatusView;
  return record as ProviderRuntimeStatusView;
}

function HomeStatCard({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-lg font-semibold text-foreground">{value}</div>
    </div>
  );
}

interface HomeRouteLiveProps {
  readonly books: readonly ShellBookItem[];
  readonly sessions: readonly ShellSessionItem[];
  readonly providerSummary: ShellDataProviderSummary | null;
  readonly providerStatus: ShellDataProviderStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onNavigate: (route: ShellRoute) => void;
  readonly runtimeProductMode?: boolean;
  readonly onCreateRuntimeBook?: (title: string, projectInit?: WorkspaceCreateInput["projectInit"]) => Promise<string>;
}

function HomeRouteLive({
  books,
  sessions,
  providerSummary,
  providerStatus,
  loading,
  error,
  onNavigate,
  runtimeProductMode = false,
  onCreateRuntimeBook,
}: HomeRouteLiveProps) {
  const shellDataStore = useShellDataStore();
  const resourceClient = useMemo(() => createDefaultResourceClient(), []);
  const [createBookOpen, setCreateBookOpen] = useState(false);
  const [newBookTitle, setNewBookTitle] = useState("");
  const [newBookRepoSource, setNewBookRepoSource] = useState<
    "none" | "new" | "existing"
  >("none");
  const [newBookRepoPath, setNewBookRepoPath] = useState("");
  const [createBookError, setCreateBookError] = useState<string | null>(null);
  const [creatingBook, setCreatingBook] = useState(false);
  const [showDirPicker, setShowDirPicker] = useState(false);
  const recentBook = books[0] ?? null;

  // Onboarding checklist state
  const { data: onboardingData, refetch: refetchOnboarding } = useApi<{
    status: GettingStartedStatus;
  }>(runtimeProductMode ? null : "/onboarding/status");
  const onboardingStatus = onboardingData?.status ?? null;
  const runtimeStatus = providerRuntimeStatus(providerStatus);

  const handleCreateBookInput = async (input: WorkspaceCreateInput) => {
    try {
      const bookId = runtimeProductMode
        ? await (() => {
            if (!onCreateRuntimeBook) throw new Error("暂时无法新建作品，请刷新后重试");
            return onCreateRuntimeBook(input.title, input.projectInit);
          })()
        : await (async () => {
            const result = await resourceClient.createBook({ title: input.title, language: "zh", projectInit: input.projectInit });
            if (!result.ok) throw new Error(contractErrorMessage(result, "创建作品失败"));
            if (!result.data.bookId) throw new Error("创建作品失败：响应缺少 bookId");
            shellDataStore.invalidate("books");
            return result.data.bookId;
          })();
      setCreateBookOpen(false);
      onNavigate({ kind: "book", bookId });
    } catch (caught) {
      setCreateBookError(caught instanceof Error ? caught.message : String(caught));
      throw caught;
    }
  };

  return (
    <section
      className="flex h-full flex-1 flex-col gap-6 overflow-auto p-6"
      data-testid="agent-shell-route"
    >
      <header className="space-y-4">
        <div className="space-y-2">
          <h1 className="nf-display text-3xl">作者首页</h1>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {recentBook && (
            <Button
              type="button"
              size="lg"
              className="w-full sm:w-auto"
              onClick={() =>
                onNavigate({ kind: "book", bookId: recentBook.id })
              }
            >
              继续写作 → {recentBook.title}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full sm:w-auto"
            onClick={() => setCreateBookOpen(true)}
          >
            新建作品
          </Button>
        </div>
      </header>

      {books.length > 0 ? (
        <section aria-labelledby="home-bookshelf-title" className="space-y-3" data-testid="home-bookshelf">
          <h2 id="home-bookshelf-title" className="nf-display text-xl">书架</h2>
          <ul className="flex flex-wrap gap-3">
            {books.map((book) => (
              <li key={book.id} className="group relative">
                <button
                  type="button"
                  className="flex w-28 flex-col items-center gap-2 rounded-md p-2 text-center transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onNavigate({ kind: "book", bookId: book.id })}
                >
                  <BookCover bookId={book.id} title={book.title} className="transition-transform group-hover:-translate-y-0.5" />
                  <span className="line-clamp-2 text-xs text-foreground">{book.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`设置 ${book.title}`}
                  title="本书设置"
                  className="absolute right-1 top-1 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-primary group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => onNavigate({ kind: "book", bookId: book.id, panel: "settings" })}
                >
                  <Settings className="size-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      {!loading && !runtimeStatus?.hasUsableModel && (
        <div className="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 flex items-center gap-3">
          <AlertTriangle className="size-5 shrink-0 text-warning" aria-hidden="true" />
          <div className="flex-1">
            <p className="text-sm font-medium text-warning">
              AI 模型尚未就绪
            </p>
            {runtimeStatus?.label ? (
              <p className="text-xs text-warning">
                {runtimeStatus.label}
              </p>
            ) : null}
            <p className="text-xs text-warning">
              就绪后可使用 AI 写作、续写、审校、去 AI
              味等功能；在此之前仍可本地编辑。
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 border-warning/30 text-warning hover:bg-warning/10"
            onClick={() => onNavigate({ kind: "settings" })}
          >
            去配置
          </Button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 max-w-md">
        <HomeStatCard label="作品数" value={`${books.length} 本`} />
        <HomeStatCard label="对话数" value={`${sessions.length} 条`} />
      </div>

      {onboardingStatus && !onboardingStatus.dismissedGettingStarted && (
        <GettingStartedChecklist
          status={onboardingStatus}
          onConfigureModel={() => onNavigate({ kind: "settings" })}
          onCreateBook={() => setCreateBookOpen(true)}
          onMeetNarrator={() => {
            const firstBook = books[0];
            if (firstBook) onNavigate({ kind: "book", bookId: firstBook.id });
            else setCreateBookOpen(true);
          }}
          onOpenJingwei={() => {
            const firstBook = books[0];
            if (firstBook) onNavigate({ kind: "book", bookId: firstBook.id });
            else setCreateBookOpen(true);
          }}
          onTryAiWriting={() => {
            const firstBook = books[0];
            if (firstBook) onNavigate({ kind: "book", bookId: firstBook.id });
            else onNavigate({ kind: "settings" });
          }}
          onDismiss={() => {
            void fetchJson("/api/onboarding/status", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dismissedGettingStarted: true }),
            }).then(() => refetchOnboarding());
          }}
        />
      )}

      <WorkspaceCreateWizard
        open={createBookOpen}
        onOpenChange={setCreateBookOpen}
        submitting={creatingBook}
        onSubmit={handleCreateBookInput}
      />

      {loading ? (
        <p className="text-sm text-muted-foreground">正在加载作者首页数据…</p>
      ) : null}

      {!loading && books.length === 0 && sessions.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border bg-muted/20 px-4 py-5 text-sm text-muted-foreground">
          还没有内容，先新建一本作品。
        </div>
      ) : null}
    </section>
  );
}

function createDefaultResourceClient(): ResourceDomainClient {
  return createResourceClient(createFetchJsonContractClient());
}

function contractErrorMessage(
  result: ContractResult<unknown>,
  fallback: string,
): string {
  if (result.ok) return fallback;
  const error = result.error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    if (record.error && typeof record.error === "object") {
      const nested = record.error as Record<string, unknown>;
      if (typeof nested.message === "string") return nested.message;
    }
  }
  if (typeof error === "string") return error;
  return result.code ? `${fallback}：${result.code}` : fallback;
}

function RouteMountPoint({
  route,
  onCanvasContextChange,
  onNavigateToConversation,
  onNavigate,
  books,
  sessions,
  providerSummary,
  providerStatus,
  loading,
  error,
  runtimeClient,
  narratorClient,
  onCreateRuntimeBook,
  reloadRuntimeShell,
  selectedBook,
  onSelectBook,
  onNavigateRuntimePath,
  onReplaceRoute,
}: {
  readonly route: ShellRoute;
  readonly onCanvasContextChange: (context: WorkbenchCanvasContext) => void;
  readonly onNavigateToConversation: (sessionId: string) => void;
  readonly onNavigate: (route: ShellRoute) => void;
  /** 改地址但不压历史（例如清掉已处理的一次性请求参数）。 */
  readonly onReplaceRoute: (route: ShellRoute) => void;
  readonly books: readonly ShellBookItem[];
  readonly sessions: readonly ShellSessionItem[];
  readonly providerSummary: ShellDataProviderSummary | null;
  readonly providerStatus: ShellDataProviderStatus | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly runtimeClient: RuntimeProductClient;
  readonly narratorClient: RuntimeNarratorClient;
  readonly onCreateRuntimeBook: (title: string) => Promise<string>;
  readonly reloadRuntimeShell: () => Promise<void>;
  readonly selectedBook: ShellBookItem | null;
  /** 套路页「本书设置」换书。 */
  readonly onSelectBook: (bookId: string) => void;
  /** 嵌入的 Runtime 原页要去自己范围以外的 Runtime 路径。 */
  readonly onNavigateRuntimePath: (path: string) => void;
}) {
  switch (route.kind) {
    case "narrator":
      return (
        <LazyErrorBoundary fallbackLabel="叙述者会话">
          <Suspense fallback={<LazyFallback />}>
            <RuntimeNarratorConversationLoaderLazy
              narratorId={route.sessionId}
              client={runtimeClient}
              narratorClient={narratorClient}
              onOpened={reloadRuntimeShell}
              onInvalidNarrator={() => onNavigate({ kind: "sessions" })}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "book": {
      const modelStatus = loading || error ? null : providerRuntimeStatus(providerStatus);
      return (
        <LazyErrorBoundary fallbackLabel="写作工作台">
          <Suspense fallback={<LazyFallback />}>
            <RuntimeWritingWorkbenchRouteLazy
              bookId={route.bookId}
              activeZone={route.panel === "settings" ? "settings" : route.zone ?? "write"}
              dissectMode={route.dissectMode}
              dissectDocPath={route.dissectDocPath}
              onZoneChange={(zone) => {
                onNavigate({
                  kind: "book",
                  bookId: route.bookId,
                  ...(zone === "write" ? {} : { zone }),
                });
              }}
              onCanvasContextChange={onCanvasContextChange}
              onNavigateToConversation={onNavigateToConversation}
              modelSetupRequired={modelStatus?.hasUsableModel === false}
              shellSessions={sessions}
              onConfigureModel={() => onNavigate({
                kind: "settings",
                path: modelStatus?.hasProvider === false ? "/settings/providers" : "/settings/models",
              })}
              onChanged={reloadRuntimeShell}
              client={runtimeClient}
              onOpenWorkflows={() => {
                onSelectBook(route.bookId);
                onNavigate({ kind: "book", bookId: route.bookId, zone: "workflow" });
              }}
              onOpenGlobalDissect={(dissectTarget) => onNavigate({ kind: "dissect", dissectTarget })}
              onBackToShelf={() => onNavigate({ kind: "books" })}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    }
    case "dissect":
      return (
        <LazyErrorBoundary fallbackLabel="拆书与练笔">
          <Suspense fallback={<LazyFallback />}>
            <GlobalDissectPageLazy
              key={toShellPath(route)}
              initialTarget={route.dissectTarget}
              books={books}
              client={runtimeClient}
              dissectDocPath={route.dissectDocPath}
              onOpenSettings={() => onNavigate({ kind: "settings" })}
              onOpenBook={(bookId, mode) => onNavigate({
                kind: "book",
                bookId,
                zone: "dissect",
                ...(mode === "practice" ? { dissectMode: "practice" } : { dissectDocPath: route.dissectDocPath }),
              })}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "home":
    case "books":
      return (
        <LazyErrorBoundary fallbackLabel="作品书架">
          <Suspense fallback={<LazyFallback />}>
            <BookManagementPageLazy
              books={books}
              loading={loading}
              error={error}
              onNavigateToBook={(bookId, panel) =>
                onNavigate({ kind: "book", bookId, ...(panel ? { panel } : {}) })
              }
              onCreateBook={async (input) => {
                if (!input) { onNavigate({ kind: "home" }); return; }
                const operation = await runtimeClient.createBook(input, crypto.randomUUID());
                if (operation.state !== "ready") throw new Error(operation.error ?? `书籍初始化尚未完成（${operation.state}）`);
                await reloadRuntimeShell();
                onNavigate({ kind: "book", bookId: operation.bookId });
              }}
              onClaimLegacyBook={async (bookId) => {
                const operation = await runtimeClient.claimLegacyBook(bookId);
                await reloadRuntimeShell();
                return operation;
              }}
              onImportBook={async (sourcePath) => {
                const operation = await runtimeClient.importBook(
                  { sourcePath },
                  crypto.randomUUID(),
                );
                await reloadRuntimeShell();
                return operation;
              }}
              onRepairBook={async (bookId) => {
                const operation = await runtimeClient.repairBookBinding(bookId);
                await reloadRuntimeShell();
                return operation;
              }}
              onRebindBookWorkspace={async (bookId, workspaceRoot) => {
                const result = await runtimeClient.rebindBookWorkspace(
                  bookId,
                  workspaceRoot,
                );
                await reloadRuntimeShell();
                return result;
              }}
              onDeleteBook={async (bookId) => {
                await runtimeClient.deleteBook(bookId);
                await reloadRuntimeShell();
              }}
              loadArchiveModules={runtimeClient.listBookArchiveModules}
              onExportBookArchive={async (bookId, modules) => {
                const { blob, fileName } = await runtimeClient.exportBookArchive(bookId, modules);
                const url = URL.createObjectURL(blob);
                try {
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = fileName;
                  document.body.appendChild(link);
                  link.click();
                  link.remove();
                } finally {
                  // 给浏览器留出开始下载的时间再释放。
                  setTimeout(() => URL.revokeObjectURL(url), 60_000);
                }
              }}
              onImportBookArchive={async (archive, modules) => {
                const result = await runtimeClient.importBookArchive(archive, modules, crypto.randomUUID());
                await reloadRuntimeShell();
                return result;
              }}
              manuscriptImportClient={manuscriptImportClient}
              onCreateManuscriptBook={async (title) => {
                // 旧稿导入先建一本空书（与「新建作品」同一接口），之后的切分、写章都只操作这本书。
                const operation = await runtimeClient.createBook({ title }, crypto.randomUUID());
                if (operation.state !== "ready") throw new Error(operation.error ?? `书籍初始化尚未完成（${operation.state}）`);
                await reloadRuntimeShell();
                return operation.bookId;
              }}
              onBooksChanged={reloadRuntimeShell}
              createRequested={route.kind === "books" && route.create === true}
              onCreateRequestHandled={() => onReplaceRoute({ kind: "books" })}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "sessions":
      return (
        <LazyErrorBoundary fallbackLabel="叙述者中心">
          <Suspense fallback={<LazyFallback />}>
            <SessionCenterPage
              client={narratorClient}
              initialCreateOpen={route.create === true}
              onOpenNarrator={onNavigateToConversation}
              onChanged={reloadRuntimeShell}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "routines":
      return (
        <LazyErrorBoundary fallbackLabel="套路页">
          <Suspense fallback={<LazyFallback />}>
            <RoutinesNextPage
              route={route}
              onNavigate={onNavigate}
              onNavigateRuntimePath={onNavigateRuntimePath}
              books={books}
              selectedBookId={selectedBook?.id ?? null}
              onSelectBook={onSelectBook}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "search":
    case "knowledge":
    case "scheduled-tasks":
    case "learn": {
      const section = route.kind;
      return (
        <LazyErrorBoundary fallbackLabel={RUNTIME_PAGE_LABELS[section]}>
          <RuntimePageMount
            section={section}
            path={route.path}
            onPathChange={(path) => onNavigate({ kind: section, path })}
            onNavigateOutside={onNavigateRuntimePath}
          />
        </LazyErrorBoundary>
      );
    }
    case "market":
      return (
        <LazyErrorBoundary fallbackLabel="市场风向">
          <Suspense fallback={<LazyFallback />}>
            <MarketResearchPageLazy />
          </Suspense>
        </LazyErrorBoundary>
      );
    case "settings":
      return (
        <LazyErrorBoundary fallbackLabel="设置页">
          <Suspense fallback={<LazyFallback />}>
            <SettingsNextPage
              route={route}
              onNavigate={onNavigate}
              onNavigateRuntimePath={onNavigateRuntimePath}
            />
          </Suspense>
        </LazyErrorBoundary>
      );
    default:
      return (
        <ShellPlaceholder
          title="NovelFork 书房"
          description="请从左侧选择一部作品或工具开始创作。"
        />
      );
  }
}

export function StudioNextApp(_props: StudioNextAppProps) {
  const routerState = useRouterState();
  // 本地外观偏好的执行者（OLED 纯黑、屏幕常亮）。挂在产品外壳而不是外观设置页：
  // 开关在嵌入的 Runtime 外观页上，而该页只在打开设置页时挂载；执行者必须一直活着。
  useLocalAppearanceEffects();
  const activeRoute: ShellRoute = parseShellRoute(
    routerState.location.href,
  );
  const currentHrefRef = useRef(routerState.location.href);
  currentHrefRef.current = routerState.location.href;
  const [, setCanvasContext] = useState<WorkbenchCanvasContext | null>(null);
  const runtimeClient = useMemo(() => createRuntimeProductClient(), []);
  const narratorClient = useMemo(() => createRuntimeNarratorClient(), []);
  const activeNarratorId =
    activeRoute.kind === "narrator" ? activeRoute.sessionId : undefined;
  const {
    books,
    sessions,
    recentTabs = [],
    providerSummary,
    providerStatus,
    storageIntegrity,
    loading,
    error: runtimeShellError,
    reload: reloadRuntimeShell,
  } = useRuntimeShellData(runtimeClient, narratorClient, activeNarratorId);
  const error = runtimeShellError?.message ?? null;
  const routerNavigate = useNavigate();
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedBookId((current) => {
      if (activeRoute.kind === "book") return activeRoute.bookId;
      if (current && books.some((book) => book.id === current)) return current;
      return books[0]?.id ?? null;
    });
  }, [activeRoute, books]);

  const selectedBook = useMemo(
    () => books.find((book) => book.id === selectedBookId) ?? null,
    [books, selectedBookId],
  );

  const navigate = useCallback(
    (route: ShellRoute) => {
      const href = toShellPath(route);
      // 嵌入的 Runtime 原页会把 Studio 刚同步给它的路径再报告回来：同一地址不再压一条历史。
      if (href === currentHrefRef.current) return;
      void routerNavigate({ href });
    },
    [routerNavigate],
  );

  const replaceRoute = useCallback(
    (route: ShellRoute) => {
      const href = toShellPath(route);
      if (href === currentHrefRef.current) return;
      void routerNavigate({ href, replace: true });
    },
    [routerNavigate],
  );

  // Runtime 原页里的链接用 Runtime 路径：属于某个原页入口的切到那个入口，其余（叙述者、章节、设置）
  // 交给 router 里的兼容路由转进产品外壳。
  const navigateRuntimePath = useCallback(
    (path: string) => {
      const section = runtimePageSectionOf(path.split(/[?#]/u, 1)[0] ?? path);
      if (section) navigate(runtimePageRoute(section, path));
      else void routerNavigate({ href: path });
    },
    [navigate, routerNavigate],
  );

  const navigateToConversation = useCallback(
    (sessionId: string) => {
      navigate({ kind: "narrator", sessionId });
    },
    [navigate],
  );

  const createRuntimeBook = useCallback(
    async (title: string, projectInit?: WorkspaceCreateInput["projectInit"]): Promise<string> => {
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `runtime-book-${Date.now()}`;
      const operation = await runtimeClient.createBook(
        { title, ...(projectInit ? { projectInit } : {}) },
        idempotencyKey,
      );
      if (operation.state !== "ready") {
        throw new Error(
          operation.error ?? `书籍初始化尚未完成（${operation.state}）`,
        );
      }
      await reloadRuntimeShell();
      return operation.bookId;
    },
    [reloadRuntimeShell, runtimeClient],
  );

  const removeRecentTab = useCallback(
    async (tab: ShellRecentTabItem) => {
      await narratorClient.removeRecentTab(tab);
      if (
        activeRoute.kind === "narrator" &&
        recentTabNarratorId(tab) === activeRoute.sessionId
      ) {
        navigate({ kind: "sessions" });
      }
      await reloadRuntimeShell();
    },
    [activeRoute, narratorClient, navigate, reloadRuntimeShell],
  );

  const clearInactiveRecentTabs = useCallback(async () => {
    const activeTab =
      activeRoute.kind === "narrator"
        ? recentTabs.find(
            (tab) => recentTabNarratorId(tab) === activeRoute.sessionId,
          )
        : undefined;
    await narratorClient.clearRecentTabs(
      "inactive_narrators",
      activeTab ? recentTabKey(activeTab) : undefined,
    );
    await reloadRuntimeShell();
  }, [activeRoute, narratorClient, recentTabs, reloadRuntimeShell]);

  const setRecentTabPinned = useCallback(
    async (tab: ShellRecentTabItem, pinned: boolean) => {
      await narratorClient.setRecentTabPinned(tab, pinned);
      await reloadRuntimeShell();
    },
    [narratorClient, reloadRuntimeShell],
  );

  const moveRecentTab = useCallback(
    async (tab: ShellRecentTabItem, target: ShellRecentTabItem) => {
      const sourceKey = recentTabKey(tab);
      const targetKey = recentTabKey(target);
      const sourceIndex = recentTabs.findIndex(
        (candidate) => recentTabKey(candidate) === sourceKey,
      );
      if (sourceIndex < 0 || sourceKey === targetKey) return;

      const next = [...recentTabs];
      const [moved] = next.splice(sourceIndex, 1);
      const targetIndex = next.findIndex(
        (candidate) => recentTabKey(candidate) === targetKey,
      );
      if (!moved || targetIndex < 0) return;
      next.splice(targetIndex, 0, moved);
      const toIndex = next.findIndex(
        (candidate) => recentTabKey(candidate) === sourceKey,
      );
      if (toIndex < 0) return;

      await narratorClient.moveRecentTab(tab, { toIndex });
      await reloadRuntimeShell();
    },
    [narratorClient, recentTabs, reloadRuntimeShell],
  );

  return (
    <AgentShell
      route={activeRoute}
      books={books}
      sessions={sessions}
      recentTabs={recentTabs}
      onNavigate={navigate}
      onRemoveRecentTab={(tab) => {
        void removeRecentTab(tab);
      }}
      onPinRecentTab={(tab, pinned) => {
        void setRecentTabPinned(tab, pinned);
      }}
      onMoveRecentTab={(tab, target) => {
        void moveRecentTab(tab, target);
      }}
      onClearInactiveRecentTabs={() => {
        void clearInactiveRecentTabs();
      }}
      onLogout={() => clearRuntimeAuthentication("logout")}
      banner={
        <StorageIntegrityBanner
          alert={storageIntegrity}
          onOpenBooks={() => navigate({ kind: "books" })}
        />
      }
    >
      <RouteMountPoint
        route={activeRoute}
        onCanvasContextChange={setCanvasContext}
        onNavigateToConversation={navigateToConversation}
        onNavigate={navigate}
        books={books}
        sessions={sessions}
        providerSummary={providerSummary}
        providerStatus={providerStatus}
        loading={loading}
        error={error}
        runtimeClient={runtimeClient}
        narratorClient={narratorClient}
        onCreateRuntimeBook={createRuntimeBook}
        reloadRuntimeShell={reloadRuntimeShell}
        selectedBook={selectedBook}
        onSelectBook={setSelectedBookId}
        onNavigateRuntimePath={navigateRuntimePath}
        onReplaceRoute={replaceRoute}
      />
      <ToastContainer />
    </AgentShell>
  );
}
