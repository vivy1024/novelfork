/**
 * 独立「伏笔中心」（借鉴文以载道 ClueCenter 纸面工作台设计）
 *
 * 彻底取代原来把伏笔硬塞进「推进网格」又在底部重复列一遍的臃肿泳道：
 * - 顶部一行清晰状态统计（全部 / 待回收 / 已回收 / 超期提醒）；
 * - 搜索 + 状态筛选 + 一键新建伏笔；
 * - 每条伏笔单行紧凑展示：紧迫度徽章、标题、埋设章/跨度、一键「标记已回收」「排入下一章」「打开详情」；
 * - 零大段说教废话、零 3px 粗彩边、零上下重复。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEEP_LINK_FOCUS_EVENT, takePendingDeepLinkFocus, scrollAndFlash } from "./deep-link-focus";
import {
  AlertCircle,
  Check,
  Flag,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Input } from "@/components/ui/input";
import { fetchJson } from "@/hooks/use-api";
import { useNarrativeStructure } from "./useNarrativeStructure";
import { useWritingProgressRefresh } from "./use-writing-progress-refresh";

export interface ForeshadowCenterPanelProps {
  readonly bookId: string;
  readonly currentChapter?: number;
  readonly onOpenChapter?: (chapterNumber: number) => void;
  readonly onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

type StatusFilter = "all" | "open" | "overdue" | "watch" | "paid";

const URGENCY_META: Record<string, { readonly label: string; readonly tone: string }> = {
  overdue: { label: "已逾期", tone: "border-destructive/40 bg-destructive/10 text-destructive" },
  watch: { label: "临近回收", tone: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
  ok: { label: "待回收", tone: "border-border bg-muted/50 text-muted-foreground" },
  paid_off: { label: "已回收", tone: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
};

export function ForeshadowCenterPanel({
  bookId,
  currentChapter,
  onOpenChapter,
  onOpenEntityDetail,
  onSendToNarrator,
}: ForeshadowCenterPanelProps) {
  const { state, reload } = useNarrativeStructure(bookId);
  useWritingProgressRefresh(bookId, reload, { scopes: ["hooks", "chapter", "memory", "outline", "jingwei"], debounceMs: 150 });
  // 深链定位（T2.3）：「去看伏笔」结果卡跳来时滚动到目标行并短暂高亮。
  const focusEntryRef = useRef<string | null>(null);
  const [, forceFocusRender] = useState(0);
  useEffect(() => {
    const applyFocus = (entryId?: string) => {
      if (!entryId) return;
      focusEntryRef.current = entryId;
      forceFocusRender((n) => n + 1);
    };
    const pending = takePendingDeepLinkFocus("foreshadow");
    if (pending) applyFocus(pending.entryId);
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ type: string; entryId?: string }>).detail;
      if (detail?.type === "foreshadow") applyFocus(detail.entryId);
    };
    window.addEventListener(DEEP_LINK_FOCUS_EVENT, handler);
    return () => window.removeEventListener(DEEP_LINK_FOCUS_EVENT, handler);
  }, []);

  const [filter, setFilter] = useState<StatusFilter>("open");
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newNote, setNewNote] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const base = `/api/books/${encodeURIComponent(bookId)}`;

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((prev) => (prev === msg ? null : prev)), 2600);
  }, []);

  const debts = useMemo(
    () => (state.status === "ready" ? state.data.foreshadows ?? [] : []),
    [state],
  );
  const effectiveChapter = currentChapter ?? (state.status === "ready" ? state.data.currentChapter : 1);

  // 口径与引擎对齐（engine/narrative-taxonomy/foreshadow-debts.ts）：「已逾期」只数真正越过
  // 约定回收章终点 / 节奏档案逾期线的，「临近回收（留意期）」单独计数——留意期还没到回收窗口，
  // 混进超期红字会把警报打肿，让真正要救的伏笔淹没在里面。
  const stats = useMemo(() => {
    const paid = debts.filter((d) => d.status === "paid_off").length;
    const open = debts.length - paid;
    const overdue = debts.filter((d) => d.status !== "paid_off" && d.urgency === "overdue").length;
    const watch = debts.filter((d) => d.status !== "paid_off" && d.urgency === "watch").length;
    return { total: debts.length, open, paid, overdue, watch };
  }, [debts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return debts
      .filter((item) => {
        const isPaid = item.status === "paid_off";
        if (filter === "open" && isPaid) return false;
        if (filter === "paid" && !isPaid) return false;
        if (filter === "overdue" && (isPaid || item.urgency !== "overdue")) return false;
        if (filter === "watch" && (isPaid || item.urgency !== "watch")) return false;
        if (q && !item.title.toLowerCase().includes(q) && !(item.reason ?? "").toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const rank = (d: typeof a) =>
          d.status === "paid_off" ? 5 : d.urgency === "overdue" ? 0 : d.urgency === "watch" ? 1 : 2;
        return rank(a) - rank(b) || (b.chaptersPending ?? 0) - (a.chaptersPending ?? 0);
      });
  }, [debts, filter, query]);

  const handleCreate = useCallback(async () => {
    const title = newTitle.trim();
    if (!title) return;
    setBusyId("create");
    try {
      await fetchJson(`${base}/jingwei/entries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          contentMd: newNote.trim(),
          category: "foreshadowing",
          status: "planted",
          fields: { plantedChapter: effectiveChapter },
          relatedChapterNumbers: effectiveChapter > 0 ? [effectiveChapter] : [],
          layer: "dynamic",
        }),
      });
      setNewTitle("");
      setNewNote("");
      setCreateOpen(false);
      flash(`已登记伏笔「${title}」`);
      reload();
    } catch {
      flash("新建伏笔失败，请稍后重试。");
    } finally {
      setBusyId(null);
    }
  }, [base, effectiveChapter, flash, newNote, newTitle, reload]);

  const handleAction = useCallback(
    async (entryId: string, action: "mark_paid" | "reopen" | "schedule_next") => {
      setBusyId(entryId);
      try {
        if (action === "mark_paid" || action === "reopen") {
          await fetchJson(`${base}/jingwei/entries/${encodeURIComponent(entryId)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              status: action === "mark_paid" ? "paid_off" : "planted",
              resolveConflict: false,
            }),
          });
          flash(action === "mark_paid" ? "已标记为已回收" : "已恢复为待回收");
        } else {
          await fetchJson(`${base}/narrative-memory/events`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chapterNumber: effectiveChapter,
              eventType: "foreshadow_scheduled",
              subject: entryId,
              predicate: "排进下一章",
              evidenceText: "作者在伏笔中心将此伏笔排进下一章回收",
            }),
          });
          flash("已排入下一章写作提醒");
        }
        reload();
      } catch {
        flash("操作失败，请稍后重试。");
      } finally {
        setBusyId(null);
      }
    },
    [base, effectiveChapter, flash, reload],
  );

  useEffect(() => {
    if (focusEntryRef.current === null || state.status !== "ready") return;
    const entryId = focusEntryRef.current;
    if (!filtered.some((item) => item.entryId === entryId)) return;
    focusEntryRef.current = null;
    window.requestAnimationFrame(() => {
      scrollAndFlash(document.querySelector(`[data-testid="foreshadow-row-${entryId}"]`));
    });
  }, [state, filtered]);

  if (state.status === "loading") {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="foreshadow-center-loading">
        <Loader2 className="size-4 animate-spin" />
        加载伏笔中心…
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground" data-testid="foreshadow-center-error">
        <AlertCircle className="size-5 text-destructive" />
        <span>{state.message}</span>
        <Button size="xs" variant="outline" onClick={reload}>
          <RefreshCw className="mr-1 size-3" /> 重试
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full max-w-[1040px] flex-col gap-3 p-1" data-testid="foreshadow-center">
      {/* 顶栏：状态筛选 + 搜索 + 新建 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border/70 pb-2.5">
        <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5 text-xs" role="tablist" aria-label="伏笔状态筛选">
          {(
            [
              ["open", `待回收 ${stats.open}`],
              ["overdue", `已逾期 ${stats.overdue}`],
              ["watch", `临近回收 ${stats.watch}`],
              ["paid", `已回收 ${stats.paid}`],
              ["all", `全部 ${stats.total}`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              onClick={() => setFilter(key)}
              className={`rounded px-2.5 py-1 tabular-nums transition-colors ${
                filter === key
                  ? "bg-background font-medium text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative min-w-[180px] flex-1 max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索伏笔…"
            aria-label="搜索伏笔"
            className="h-7 pl-7 pr-7 text-xs"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清空搜索"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          ) : null}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" className="h-7 px-2 text-xs" onClick={reload}>
            <RefreshCw className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="xs"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => setCreateOpen((v) => !v)}
            data-testid="foreshadow-create-toggle"
          >
            <Plus className="size-3.5" />
            新建伏笔
          </Button>
        </div>
      </div>

      {notice ? (
        <div className="rounded-md bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      ) : null}

      {/* 新建内联表单 */}
      {createOpen ? (
        <div className="space-y-2 rounded-lg border border-border bg-card p-3 text-xs" data-testid="foreshadow-create-form">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">登记一条新伏笔（默认记为第 {effectiveChapter} 章埋设）</span>
            <button type="button" onClick={() => setCreateOpen(false)} className="text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          </div>
          <Input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="伏笔标题（如：老周头遗留的古崖洞残页）"
            className="h-8 text-xs"
          />
          <Input
            value={newNote}
            onChange={(e) => setNewNote(e.target.value)}
            placeholder="预期回收意图或备注（可选）"
            className="h-8 text-xs"
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button
              type="button"
              size="xs"
              disabled={!newTitle.trim() || busyId === "create"}
              onClick={() => void handleCreate()}
            >
              创建伏笔
            </Button>
          </div>
        </div>
      ) : null}

      {/* 伏笔列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-12 text-center text-xs text-muted-foreground">
            <p>{debts.length === 0 ? "当前还没有记录伏笔。" : "当前筛选条件下没有匹配的伏笔。"}</p>
            {debts.length === 0 && onSendToNarrator ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="gap-1"
                onClick={async () => {
                  try { await onSendToNarrator("请从已写正文中梳理已经埋下但尚未回收的关键伏笔，整理成待确认清单。"); }
                  catch (error) { toast(error instanceof Error ? error.message : "未能发送伏笔梳理请求，请重试。", "error"); }
                }}
              >
                <Sparkles className="size-3" /> 让助手从正文梳理伏笔
              </Button>
            ) : null}
          </div>
        ) : (
          <ul className="divide-y divide-border/60 rounded-lg border border-border bg-card">
            {filtered.map((item) => {
              const isPaid = item.status === "paid_off";
              const meta = isPaid ? URGENCY_META.paid_off! : (URGENCY_META[item.urgency] ?? URGENCY_META.ok!);
              const busy = busyId === item.entryId;
              return (
                <li
                  key={item.entryId}
                  className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-muted/35"
                  data-testid={`foreshadow-row-${item.entryId}`}
                >
                  <Badge variant="outline" className={`shrink-0 text-2xs font-normal ${meta.tone}`}>
                    {meta.label}
                  </Badge>

                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onOpenEntityDetail?.(item.title, item.entryId)}
                      className="block max-w-full truncate text-left text-xs font-medium text-foreground hover:text-primary"
                      title={item.title}
                    >
                      {item.title}
                    </button>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground tabular-nums">
                      {item.plantedChapter ? (
                        <button
                          type="button"
                          onClick={() => onOpenChapter?.(item.plantedChapter!)}
                          className="hover:text-primary hover:underline"
                        >
                          埋于第 {item.plantedChapter} 章
                        </button>
                      ) : null}
                      {typeof item.chaptersPending === "number" && !isPaid ? (
                        <span>已悬置 {item.chaptersPending} 章</span>
                      ) : null}
                      {item.reason ? <span className="truncate">{item.reason}</span> : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {!isPaid ? (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={busy}
                          onClick={() => void handleAction(item.entryId, "schedule_next")}
                          title="把这条伏笔加入下一章写作提醒"
                        >
                          <Flag className="size-3" />
                          排入下章
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="h-7 gap-1 px-2 text-xs"
                          disabled={busy}
                          onClick={() => void handleAction(item.entryId, "mark_paid")}
                        >
                          <Check className="size-3" />
                          标记回收
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        disabled={busy}
                        onClick={() => void handleAction(item.entryId, "reopen")}
                      >
                        重开
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
