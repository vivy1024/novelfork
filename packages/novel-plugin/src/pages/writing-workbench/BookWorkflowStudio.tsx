/**
 * 书内一级「工作流无限画布 & 实时运行日志 & 写作帮手工坊」三合一工作台（P4 统一版本账本版）。
 *
 * 1. 「无限画布编排」：出厂方案与本书新建方案共用同一套可编辑无限画布——
 *    直接点选任意方案即可拖改与保存（写时复制落本书版本 v1+，不换 id 不重建不失焦，随时在底部版本抽屉回退到出厂版）；
 *    支持按方案 + 空白新建 + 从当前写作会话沉淀工作流。
 * 2. 「运行工作日志 (实时)」：实时监控本书各章工作流运行拓扑、步骤状态流、暂停/恢复与产物放行/打回。
 * 3. 「写作帮手工坊」：按本书子代理版本账本统一管理出厂帮手与自定义帮手。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, Bot, CheckCircle2, Download, Play, ScrollText, Star, Upload, Workflow, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { WorkflowGraphRecipe } from "../../engine/workflows/workflow-graph.js";
import { blankRecipe, copyRecipe, uniqueRecipeId } from "./workflow-canvas/workflow-canvas-model";
import { WorkflowRecipeEditor } from "./workflow-canvas/WorkflowRecipeEditor";
import { buildWorkflowKickoffMessage, WorkflowTimelinePanel } from "./WorkflowTimelinePanel";
import { WorkflowSubagentRoster } from "../workflows/WorkflowSubagentRoster";
import { DEEP_LINK_FOCUS_EVENT, takePendingDeepLinkFocus, type DeepLinkFocusDetail } from "./deep-link-focus";
import {
  bookApiBase,
  errorExplanation,
  jsonInit,
  workflowRequest,
  type BookDefaultWorkflowView,
  type Explanation,
  type WorkflowRecipeLedgerClientView,
} from "../workflows/workflow-api";
import { isBuiltinRecipe, stepListOf } from "../workflows/workflow-step-list-model";

export type BookWorkflowStudioMode = "canvas" | "logs" | "agents";

export interface BookWorkflowStudioProps {
  readonly bookId: string;
  readonly bookTitle?: string;
  readonly currentChapter?: number;
  readonly narratorId?: string;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly onBackToWrite?: () => void;
  readonly backButtonTestId?: string;
  readonly initialMode?: BookWorkflowStudioMode;
}

export function BookWorkflowStudio({
  bookId,
  bookTitle,
  currentChapter,
  narratorId,
  onSendToNarrator,
  onBackToWrite,
  backButtonTestId,
  initialMode = "canvas",
}: BookWorkflowStudioProps) {
  const [mode, setMode] = useState<BookWorkflowStudioMode>(initialMode);
  const apiBase = bookApiBase(bookId);

  const [recipes, setRecipes] = useState<readonly WorkflowGraphRecipe[]>([]);
  const [ledgers, setLedgers] = useState<Readonly<Record<string, WorkflowRecipeLedgerClientView>>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [defaultView, setDefaultView] = useState<BookDefaultWorkflowView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; explanation?: Explanation } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, current] = await Promise.all([
        workflowRequest<{
          recipes?: WorkflowGraphRecipe[];
          ledgers?: Record<string, WorkflowRecipeLedgerClientView>;
        }>(`${apiBase}/workflow-recipes`),
        workflowRequest<BookDefaultWorkflowView>(`${apiBase}/workflow-default`),
      ]);
      const fetched = Array.isArray(list.recipes) ? list.recipes : [];
      setRecipes(fetched);
      setLedgers(list.ledgers ?? {});
      setDefaultView(current);
      setSelectedId((prev) =>
        prev && fetched.some((r) => r.id === prev) ? prev : current.recipeId ?? fetched[0]?.id ?? null,
      );
    } catch (cause) {
      setError(errorExplanation(cause));
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    void load();
  }, [load]);

  // 聊天结果卡「打开差异预览」：切到画布、选中对应方案并打开 AI 提议差异审阅。
  // 当前方案有未保存修改时不切换（切换会丢修改），只提示。
  const [openProposalSeq, setOpenProposalSeq] = useState(0);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  useEffect(() => {
    const handle = (detail: DeepLinkFocusDetail | null) => {
      if (!detail || detail.type !== "workflow-proposal" || !detail.recipeId) return;
      if (detail.bookId && detail.bookId !== bookId) return;
      const recipeId = detail.recipeId;
      setMode("canvas");
      if (dirtyRef.current && selectedIdRef.current !== recipeId) {
        setNotice("当前方案有未保存的修改：先保存或放弃，再从版本抽屉打开 AI 提议的差异审阅。");
        return;
      }
      setSelectedId(recipeId);
      setOpenProposalSeq((seq) => seq + 1);
    };
    handle(takePendingDeepLinkFocus("workflow-proposal"));
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<DeepLinkFocusDetail>).detail;
      if (detail?.type !== "workflow-proposal") return;
      // 已由本面板处理，清掉缓存免得下次挂载重复打开。
      takePendingDeepLinkFocus("workflow-proposal");
      handle(detail);
    };
    window.addEventListener(DEEP_LINK_FOCUS_EVENT, listener);
    return () => window.removeEventListener(DEEP_LINK_FOCUS_EVENT, listener);
  }, [bookId]);

  const isBuiltinEntry = (recipe: WorkflowGraphRecipe) =>
    ledgers[recipe.id]?.isBuiltin ?? isBuiltinRecipe(recipe);

  const builtin = useMemo(() => recipes.filter((r) => isBuiltinEntry(r)), [recipes, ledgers]);
  const mine = useMemo(() => recipes.filter((r) => !isBuiltinEntry(r)), [recipes, ledgers]);
  const selected = recipes.find((r) => r.id === selectedId) ?? recipes[0] ?? null;
  const selectedLedger = selected ? ledgers[selected.id] ?? null : null;

  const handleSetDefault = async (recipeId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const next = await workflowRequest<BookDefaultWorkflowView>(
        `${apiBase}/workflow-default`,
        jsonInit("PUT", { recipeId }),
      );
      setDefaultView(next);
    } catch (cause) {
      setError(errorExplanation(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleQuickRunSelected = async () => {
    if (!selected || !narratorId) {
      setError({ message: !narratorId ? "请先在右侧打开本书的叙述者会话，再运行工作流。" : "请先选择一个已发布的工作流方案。" });
      return;
    }
    const targetChapter = typeof currentChapter === "number" && Number.isInteger(currentChapter) && currentChapter > 0 ? currentChapter : 1;
    setBusy(true);
    setError(null);
    try {
      await workflowRequest(`${apiBase}/workflow-runs`, jsonInit("POST", {
        recipeId: selected.id,
        chapterNumber: targetChapter,
        narratorId,
      }));
      window.dispatchEvent(new CustomEvent("novelfork:workflow-run-updated", { detail: { bookId } }));
      setMode("logs");
      if (onSendToNarrator) {
        await onSendToNarrator(buildWorkflowKickoffMessage(selected.name, targetChapter));
      }
    } catch (cause) {
      setError(errorExplanation(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRecipe = (createMode: "blank" | "copy", sourceOverride?: WorkflowGraphRecipe) => {
    const taken = new Set(recipes.map((r) => r.id));
    const source = sourceOverride ?? selected;
    const created =
      createMode === "copy" && source
        ? copyRecipe(source, uniqueRecipeId(`${source.id}-custom`, taken), `${source.name}（定制）`)
        : blankRecipe(uniqueRecipeId("custom-workflow", taken), "新建自定义工作流");
    setRecipes((prev) => [...prev, created]);
    setSelectedId(created.id);
    setDirty(true);
  };

  const handleSavedRecipe = (saved: WorkflowGraphRecipe, nextLedger?: WorkflowRecipeLedgerClientView) => {
    setRecipes((prev) => {
      const exists = prev.some((r) => r.id === saved.id);
      return exists ? prev.map((r) => (r.id === saved.id ? saved : r)) : [...prev, saved];
    });
    if (nextLedger) {
      setLedgers((prev) => ({ ...prev, [saved.id]: nextLedger }));
    }
    setSelectedId(saved.id);
    setDirty(false);
    if (defaultView?.storedRecipeId === saved.id) void load();
  };

  const handleCopiedNewRecipe = (copied: WorkflowGraphRecipe, nextLedger: WorkflowRecipeLedgerClientView) => {
    setRecipes((prev) => [...prev, copied]);
    setLedgers((prev) => ({ ...prev, [copied.id]: nextLedger }));
    setSelectedId(copied.id);
    setDirty(false);
  };

  const handleDeletedRecipe = (recipeId: string) => {
    setRecipes((prev) => {
      const next = prev.filter((r) => r.id !== recipeId);
      setSelectedId(next[0]?.id ?? null);
      return next;
    });
    setLedgers((prev) => {
      const copy = { ...prev };
      delete copy[recipeId];
      return copy;
    });
    setDirty(false);
  };

  const handleExportSelected = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const pkg = await workflowRequest<Record<string, unknown>>(
        `${apiBase}/workflow-recipes/${encodeURIComponent(selected.id)}/export`,
      );
      const json = JSON.stringify(pkg, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `workflow-${selected.id}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setNotice(`已导出方案「${selected.name}」（workflow-${selected.id}.json）`);
    } catch (cause) {
      setError(errorExplanation(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleImportFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError({ message: `「${file.name}」体积超过 2 MB 上限，无法作为工作流方案包导入。` });
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        setError({ message: `无法解析「${file.name}」：不是有效的 JSON 文件。` });
        return;
      }
      const res = await workflowRequest<{
        recipe: WorkflowGraphRecipe;
        ledger: WorkflowRecipeLedgerClientView;
        renamed?: boolean;
      }>(
        `${apiBase}/workflow-recipes/import`,
        jsonInit("POST", { package: parsed, conflictStrategy: "rename" }),
      );
      setRecipes((prev) => {
        const exists = prev.some((r) => r.id === res.recipe.id);
        return exists ? prev.map((r) => (r.id === res.recipe.id ? res.recipe : r)) : [...prev, res.recipe];
      });
      setLedgers((prev) => ({ ...prev, [res.recipe.id]: res.ledger }));
      setSelectedId(res.recipe.id);
      setDirty(false);
      setNotice(
        res.renamed
          ? `已导入方案「${res.recipe.name}」（同名已自动重命名为 ${res.recipe.id}）`
          : `已导入方案「${res.recipe.name}」`,
      );
    } catch (cause) {
      setError(errorExplanation(cause));
    } finally {
      setBusy(false);
    }
  };

  const renderRecipeItem = (recipe: WorkflowGraphRecipe) => {
    const active = recipe.id === selected?.id;
    const isDef = defaultView?.recipeId === recipe.id;
    const view = ledgers[recipe.id];
    return (
      <button
        key={recipe.id}
        type="button"
        disabled={dirty && !active}
        onClick={() => setSelectedId(recipe.id)}
        className={cn(
          "w-full rounded-md border p-2 text-left text-xs transition-colors disabled:opacity-50",
          active ? "border-primary bg-card font-semibold text-primary shadow-2xs" : "border-border/60 hover:bg-card",
        )}
      >
        <div className="flex items-center justify-between gap-1">
          <span className="truncate">{recipe.name}</span>
          <span className="flex shrink-0 items-center gap-1">
            {view?.customized ? (
              <span className="rounded bg-primary/10 px-1 text-2xs font-medium text-primary tabular-nums">
                v{view.head}
              </span>
            ) : null}
            {isDef ? <Star className="size-3 fill-current text-warning" /> : null}
          </span>
        </div>
        <div className="mt-0.5 text-2xs text-muted-foreground">
          {stepListOf(recipe).steps.length} 道工序 · {recipe.status === "draft" ? "草稿" : "已发布"}
          {view?.isBuiltin && view.customized ? " · 已改" : ""}
        </div>
      </button>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="book-workflow-studio">
      <header className="flex h-10 min-h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border/75 bg-card/90 px-2.5">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5">
          {onBackToWrite ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={onBackToWrite}
                data-testid={backButtonTestId ?? "wf-back-to-write"}
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-xs text-foreground hover:bg-muted/80"
              >
                <ArrowLeft className="size-3.5" strokeWidth={1.8} />
                回到稿纸
              </Button>
              <span className="h-4 w-px shrink-0 bg-border/80" aria-hidden />
            </>
          ) : null}

          <div
            className="hidden min-w-0 items-center gap-1.5 2xl:flex"
            title={bookTitle ? `工作流工坊 · 《${bookTitle}》` : "工作流工坊"}
          >
            <Workflow className="size-3.5 shrink-0 text-primary" />
            <h2 className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">
              工作流工坊
            </h2>
            <span className="truncate text-2xs text-muted-foreground" data-testid="wf-studio-subtitle">
              把写作方法、改编剧本、漫剧制作做成可复用的工作流
            </span>
          </div>

          <div
            className="inline-flex shrink-0 rounded-md border border-border/80 bg-muted/50 p-0.5 text-2xs"
            role="tablist"
            aria-label="工作流工坊模式切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "canvas"}
              data-testid="wf-studio-tab-canvas"
              onClick={() => setMode("canvas")}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 font-medium transition-colors",
                mode === "canvas" ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Workflow className="size-3 shrink-0" />
              <span>画布</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "logs"}
              data-testid="wf-studio-tab-logs"
              onClick={() => setMode("logs")}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 font-medium transition-colors",
                mode === "logs" ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <ScrollText className="size-3 shrink-0" />
              <span>日志</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "agents"}
              data-testid="wf-studio-tab-agents"
              onClick={() => setMode("agents")}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 font-medium transition-colors",
                mode === "agents" ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Bot className="size-3 shrink-0" />
              <span>帮手</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {mode === "canvas" ? (
            <>
              <input
                ref={importFileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(event) => void handleImportFileChange(event)}
                className="hidden"
                data-testid="wf-import-file-input"
                aria-label="选择工作流方案 JSON 文件"
              />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy || dirty}
                onClick={() => importFileInputRef.current?.click()}
                data-testid="wf-studio-import-json"
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2"
                aria-label="导入 JSON"
                title={dirty ? "请先保存当前画布修改再导入" : "导入单个工作流方案 JSON 包（同名自动改名避免覆盖）"}
              >
                <Upload className="size-3.5 shrink-0" />
                <span className="hidden 2xl:inline">导入</span>
              </Button>
              {selected && (selectedLedger?.isBuiltin || selected.revision > 0) ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleExportSelected()}
                  data-testid="wf-studio-export-json"
                  className="h-7 shrink-0 gap-1 whitespace-nowrap px-2"
                  aria-label="导出 JSON"
                  title={`导出「${selected.name}」为可复用的单方案 JSON 文件`}
                >
                  <Download className="size-3.5 shrink-0" />
                  <span className="hidden 2xl:inline">导出</span>
                </Button>
              ) : null}
            </>
          ) : null}
          {mode === "canvas" && selected && selected.status === "published" && (selectedLedger?.isBuiltin || selected.revision > 0) ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={busy || dirty || !narratorId}
              onClick={() => void handleQuickRunSelected()}
              data-testid="wf-studio-run-selected"
              className="h-7 shrink-0 gap-1 whitespace-nowrap px-2.5"
              aria-label={`运行此方案（第 ${currentChapter ?? 1} 章）`}
              title={!narratorId ? "需先在右侧连接叙述者对话" : dirty ? "请先保存当前画布修改再运行" : `立即对第 ${currentChapter ?? 1} 章运行「${selected.name}」`}
            >
              <Play className="size-3 shrink-0" />
              <span>运行 · 第 {currentChapter ?? 1} 章</span>
            </Button>
          ) : null}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden">
        {mode === "canvas" ? (
          <div className="flex h-full min-h-0">
            <aside className="flex w-44 shrink-0 flex-col border-r border-border bg-card/50 xl:w-52">
              <div className="space-y-1.5 border-b border-border p-2.5 text-2xs">
                <div className="flex items-center gap-1 font-semibold text-foreground">
                  <Star className="size-3.5 text-warning" />
                  <span>本书默认工作流</span>
                </div>
                <div className="truncate text-muted-foreground">
                  {defaultView?.recipeName && defaultView.recipeId
                    ? defaultView.recipeName
                    : "未设置（写章时按需选）"}
                </div>
                {selected && selected.status === "published" && (selectedLedger?.isBuiltin || selected.revision > 0) && defaultView?.recipeId !== selected.id ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleSetDefault(selected.id)}
                    className="h-6 w-full text-2xs"
                  >
                    设为本书默认
                  </Button>
                ) : defaultView?.storedRecipeId ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleSetDefault(null)}
                    className="h-6 w-full text-2xs"
                  >
                    取消默认绑定
                  </Button>
                ) : null}
              </div>

              <div className="flex items-center justify-between px-2.5 pt-2 pb-1">
                <span className="text-2xs font-bold text-muted-foreground">工作流方案</span>
              </div>

              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2 pb-3">
                {mine.length > 0 ? (
                  <div className="space-y-1">
                    <div className="px-1 text-2xs font-semibold text-primary">本书自建方案 ({mine.length})</div>
                    {mine.map(renderRecipeItem)}
                  </div>
                ) : null}

                <div className="space-y-1">
                  <div className="flex items-center justify-between px-1 text-2xs font-semibold text-muted-foreground">
                    <span>出厂方案基线</span>
                    <Badge variant="secondary" className="h-4 px-1 text-2xs">直改留版</Badge>
                  </div>
                  {builtin.map(renderRecipeItem)}
                </div>
              </div>
            </aside>

            {/* 唯一统一无限画布：所有方案（含出厂基线）直接可编辑，不再 key={id:rev} 销毁重建 */}
            <div className="flex min-w-0 flex-1 flex-col p-2">
              {notice ? (
                <div role="status" className="mb-2 flex items-center justify-between rounded-md border border-success/35 bg-success/5 px-3 py-1.5 text-xs text-success" data-testid="wf-studio-notice">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="size-3.5 shrink-0" />
                    {notice}
                  </span>
                  <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示" className="rounded p-0.5 hover:bg-success/10">
                    <X className="size-3" />
                  </button>
                </div>
              ) : null}
              {error ? (
                <div role="alert" className="mb-2 flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                  <span className="inline-flex items-center gap-1.5">
                    <AlertCircle className="size-3.5" />
                    {error.explanation?.what ?? error.message}
                  </span>
                  <Button type="button" size="xs" variant="outline" onClick={() => void load()}>重试</Button>
                </div>
              ) : null}

              {loading && !selected ? (
                <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                  正在载入工作流无限画布…
                </div>
              ) : selected ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <WorkflowRecipeEditor
                    key={selected.id}
                    recipe={selected}
                    ledger={selectedLedger}
                    apiBase={apiBase}
                    bookId={bookId}
                    {...(narratorId ? { narratorId } : {})}
                    openProposalSeq={openProposalSeq}
                    onOpenProposalHandled={() => setOpenProposalSeq(0)}
                    defaultInspectorOpen={false}
                    onSaved={handleSavedRecipe}
                    onDeleted={handleDeletedRecipe}
                    onCreate={(m) => handleCreateRecipe(m)}
                    onCopiedNewRecipe={handleCopiedNewRecipe}
                    onReload={() => void load()}
                    onDirtyChange={setDirty}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : mode === "logs" ? (
          <div className="h-full overflow-y-auto p-4">
            <WorkflowTimelinePanel
              bookId={bookId}
              currentChapter={currentChapter}
              {...(selectedId ? { initialRecipeId: selectedId } : {})}
              hideEmbeddedEditor
              {...(narratorId ? { narratorId } : {})}
              {...(onSendToNarrator ? { onSendToNarrator } : {})}
            />
          </div>
        ) : (
          <div className="h-full overflow-y-auto p-4">
            <WorkflowSubagentRoster bookId={bookId} />
          </div>
        )}
      </div>
    </div>
  );
}
