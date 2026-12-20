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
import { DEEP_LINK_FOCUS_EVENT, takePendingDeepLinkFocus, scrollAndFlash, type DeepLinkFocusDetail } from "./deep-link-focus";
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Flag,
  Loader2,
  MapPin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Input } from "@/components/ui/input";
import { fetchJson } from "@/hooks/use-api";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { ForeshadowDebt } from "../../engine/narrative-taxonomy/foreshadow-debts";
import type { ForeshadowEvidence, readForeshadowEvidence } from "../../engine/narrative-taxonomy/foreshadow-evidence";
import { useNarrativeStructure } from "./useNarrativeStructure";
import { useWritingProgressRefresh } from "./use-writing-progress-refresh";

import type { WorkbenchResourceNode } from "./useWorkbenchResources";

export interface ForeshadowCenterPanelProps {
  readonly bookId: string;
  readonly currentChapter?: number;
  readonly loreEntries?: readonly WorkbenchResourceNode[];
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  readonly onOpenWorldMap?: (entryId?: string | null) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

type StatusFilter = "all" | "open" | "overdue" | "watch" | "paid";

const URGENCY_META: Record<string, { readonly label: string; readonly tone: string }> = {
  overdue: { label: "已逾期", tone: "border-destructive/40 bg-destructive/10 text-destructive" },
  watch: { label: "临近回收", tone: "border-warning/40 bg-warning/10 text-warning" },
  ok: { label: "待回收", tone: "border-border bg-muted/50 text-muted-foreground" },
  paid_off: { label: "已回收", tone: "border-success/35 bg-success/10 text-success" },
};

type EvidencePayload = NonNullable<Awaited<ReturnType<typeof readForeshadowEvidence>>>;
type EntryPayload = { entry: { id: string; fields?: Record<string, unknown>; contentMd?: string } };
type MapPayload = { map?: { locations?: { jingweiEntryId?: string; placement?: { mapId?: string } }[] } };

// 切书、换行或改变截止章都会重新挂载详情。各来源独立读取，地图和设定卡故障不吞掉可用的证据。
function useInspectionSource<T>(path: string | null, item: ForeshadowDebt, retry: number) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    setResult({});
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchJson<T>(path, { signal }).then((data) => {
      if (signal.aborted) return;
      setResult(data == null ? { error: "未收到有效数据，请重试。" } : { data });
    }).catch((cause) => {
      if (signal.aborted) return;
      setResult({ error: cause instanceof Error && cause.message ? cause.message : "读取失败，请稍后重试。" });
    });
    return () => controller.abort();
  }, [path, item, retry]);
  return result;
}

const STAGE_LABELS: Record<ForeshadowEvidence["stage"], string> = {
  planted: "埋设", progressed: "推进", triggered: "触发", resolved: "回收", reference: "出处",
};

function EvidenceList({ records, onOpenChapter }: {
  records: readonly ForeshadowEvidence[];
  onOpenChapter: ForeshadowCenterPanelProps["onOpenChapter"];
}) {
  return records.map(({ source, stage, eventId, chapterNumber, chapterAvailable, quote }, index) => {
    const key = eventId ?? `${source}-${stage}-${chapterNumber}-${index}`;
    return (
      <div key={key} className="flex flex-col items-start gap-1 rounded-md bg-muted/40 p-2 text-2xs">
        <span className="text-muted-foreground">
          {source === "event" ? "记忆佐证" : "经纬"} · {STAGE_LABELS[stage]} · 第 {chapterNumber} 章
        </span>
        {chapterAvailable !== true ? <span className="text-muted-foreground">正文不可用</span> : (
          <>
            {quote && <blockquote className="break-words leading-relaxed">「{quote}」</blockquote>}
            {onOpenChapter && (
              <Button
                type="button" variant="ghost" data-testid={`foreshadow-jump-quote-${key}`}
                onClick={() => quote ? onOpenChapter(chapterNumber, quote) : onOpenChapter(chapterNumber)}
              >
                <BookOpen data-icon="inline-start" />
                {quote ? `查看第 ${chapterNumber} 章原文` : `跳到第 ${chapterNumber} 章`}
              </Button>
            )}
          </>
        )}
      </div>
    );
  });
}

type InspectionProps = {
  bookId: string;
  item: ForeshadowDebt;
  currentChapter: number;
  through: number | null;
  flash: (message: string) => void;
} & { [K in "onOpenChapter" | "onOpenEntityDetail" | "onOpenWorldMap" | "onSendToNarrator"]: ForeshadowCenterPanelProps[K] };

function ForeshadowInspection({
  bookId, item, currentChapter, through, flash, onOpenChapter, onOpenEntityDetail, onOpenWorldMap, onSendToNarrator,
}: InspectionProps) {
  const base = `/api/books/${encodeURIComponent(bookId)}`;
  const id = encodeURIComponent(item.entryId);
  const [retry, setRetry] = useState(0);
  const wantLinks = Boolean(onOpenEntityDetail || onOpenWorldMap);
  const evidenceQs = new URLSearchParams();
  if (through !== null) evidenceQs.set("chapter", String(through));
  if (wantLinks) evidenceQs.set("includeLinks", "1");
  const qsText = evidenceQs.toString();
  const result = useInspectionSource<EvidencePayload>(
    `${base}/narrative-structure/foreshadowing/${id}/evidence${qsText ? `?${qsText}` : ""}`,
    item, retry,
  );
  // 经纬说明没有历史版本，按章不能回填全书的说明、关联或标题。
  const entry = useInspectionSource<EntryPayload>(through === null ? `${base}/jingwei/entries/${id}` : null, item, retry);
  const payload = result.data;
  const mismatch = payload && (!payload.ok || payload.bookId !== bookId || payload.entryId !== item.entryId
    || payload.chapter !== through || !Array.isArray(payload.evidence) || !Array.isArray(payload.relatedEntries));
  const failure = mismatch ? "证据与当前作品、伏笔或章节范围不符，请重试。" : result.error;
  const related = useMemo(() => {
    if (failure || !payload) return [];
    const baseList = [...payload.relatedEntries];
    const seen = new Set(baseList.map((r) => r.entryId));
    for (const charId of payload.relatedCharacterEntryIds ?? []) {
      if (typeof charId === "string" && charId.trim() && !seen.has(charId)) {
        seen.add(charId);
        baseList.push({ entryId: charId, category: "characters" });
      }
    }
    return baseList;
  }, [failure, payload]);
  const directWorldLocationId =
    !failure && through === null && typeof payload?.worldLocationId === "string" && payload.worldLocationId.trim()
      ? payload.worldLocationId.trim()
      : undefined;
  // 若已由 worldLocationId 唯一直达则无需重复拉取整张地图；否则按 relatedEntries 中的地点核对落位
  const needsMap = Boolean(onOpenWorldMap && !directWorldLocationId && related.some((rel) => rel.category === "locations"));
  const map = useInspectionSource<MapPayload>(needsMap ? `${base}/world-map` : null, item, retry);
  const placed = new Set(map.data?.map?.locations?.filter((loc) => loc.placement?.mapId).map((loc) => loc.jingweiEntryId));
  const evidence = !failure && payload ? payload.evidence.filter(({ chapterNumber }) =>
    Number.isSafeInteger(chapterNumber) && chapterNumber > 0 && (through === null || chapterNumber <= through),
  ) : [];
  const planted = evidence.filter((record) => record.stage === "planted");
  const progressed = evidence.filter((record) => record.stage === "progressed" || record.stage === "triggered");
  const resolved = evidence.filter((record) => record.stage === "resolved");
  const references = evidence.filter((record) => record.stage === "reference");
  const isPaid = item.status === "paid_off";
  const detail = entry.data?.entry?.id === item.entryId ? entry.data.entry : undefined;
  const fields = detail?.fields;
  const description = (typeof fields?.description === "string" && fields.description.trim()) || detail?.contentMd?.trim();
  const trigger = typeof fields?.triggerCondition === "string" ? fields.triggerCondition.trim() : "";
  const constraint = typeof fields?.payoffConstraint === "string" ? fields.payoffConstraint.trim() : "";
  const windowText = through !== null ? "" : item.targetRange
    ? item.targetRange.from === item.targetRange.to ? `第 ${item.targetRange.from} 章` : `第 ${item.targetRange.from}–${item.targetRange.to} 章`
    : typeof fields?.targetRange === "string" ? fields.targetRange.trim() : "";
  const askNarrator = async () => {
    try {
      await onSendToNarrator?.([
        `我想商量伏笔「${item.title}」的推进或回收安排（当前处于第 ${currentChapter} 章）。`,
        `经纬当前状态：${isPaid ? "已回收" : "待回收"}${windowText ? `，预定窗口：${windowText}` : ""}。`,
        ...(through !== null ? [`仅参考截至第 ${through} 章的证据。`] : []),
        ...(description ? [`伏笔描述：${description.slice(0, 200)}`] : []),
        ...(constraint ? [`回收要求：${constraint.slice(0, 160)}`] : []),
        "请只给出 2–3 个供我挑选的推进或回收构思，不要自动修改伏笔回收状态，也不要直接改写章节正文。",
      ].join("\n"));
      flash("已把伏笔构思请求发给叙述者");
    } catch (error) {
      toast(error instanceof Error ? error.message : "未能发送请求给叙述者，请重试。", "error");
    }
  };
  return (
    <>
      {failure || entry.error || map.error ? (
        <div role="alert" data-testid={`foreshadow-detail-error-${item.entryId}`} className="flex flex-wrap items-center gap-2 text-destructive">
          <AlertCircle className="size-4" />
          {failure && <span>读取伏笔证据失败：{failure}</span>}
          {entry.error && <span>读取经纬说明失败：{entry.error}</span>}
          {map.error && <span>无法核对地图位置：{map.error}</span>}
          <Button type="button" variant="outline" onClick={() => setRetry((n) => n + 1)}><RefreshCw data-icon="inline-start" />重试</Button>
        </div>
      ) : null}
      {!failure && !payload && <p role="status" className="text-muted-foreground">正在核对伏笔证据…</p>}
      {!failure && payload && !evidence.length && (
        <p data-testid="foreshadow-evidence-empty" className="text-muted-foreground">当前范围内暂无伏笔证据。</p>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-2" data-testid={`foreshadow-stages-${item.entryId}`}>
        <section className="flex min-w-0 flex-col gap-2 rounded-lg bg-card p-3" data-testid="foreshadow-stage-planted">
          <h3 className="font-semibold">1. 埋设</h3>
          {description && <p className="break-words leading-relaxed">{description}</p>}
          <EvidenceList records={planted} onOpenChapter={onOpenChapter} />
        </section>
        <section className="flex min-w-0 flex-col gap-2 rounded-lg bg-card p-3" data-testid="foreshadow-stage-progress">
          <h3 className="font-semibold">2. 推进与呼应</h3>
          {trigger && <p className="text-muted-foreground">触发条件：{trigger}</p>}
          <EvidenceList records={progressed} onOpenChapter={onOpenChapter} />
        </section>
        <section className="flex min-w-0 flex-col gap-2 rounded-lg bg-card p-3" data-testid="foreshadow-stage-payoff">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <h3 className="font-semibold">3. 回收</h3>
            <Badge variant="outline" className="text-2xs">权威状态：{isPaid ? "已回收" : "待回收"}</Badge>
          </div>
          {windowText && <p className="text-muted-foreground">预定回收窗口：{windowText}</p>}
          {constraint && <p className="text-muted-foreground">回收要求：{constraint}</p>}
          {!isPaid && resolved.some((record) => record.source === "event") && (
            <p className="rounded-md bg-warning/10 p-2 text-warning" data-testid="foreshadow-payoff-manual-guard">
              记忆有回收记录，经纬仍为待回收。请核实后手动点「标记回收」。
            </p>
          )}
          <EvidenceList records={resolved} onOpenChapter={onOpenChapter} />
        </section>
      </div>
      {references.length > 0 && (
        <section className="flex flex-col gap-2" data-testid="foreshadow-references">
          <h3 className="font-semibold">其他出处</h3>
          <EvidenceList records={references} onOpenChapter={onOpenChapter} />
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2" data-testid={`foreshadow-bindings-${item.entryId}`}>
        {!failure && payload && !related.length && <span className="text-muted-foreground">当前范围内暂无关联人物或地点。</span>}
        {related.map((rel, index) => {
          const character = rel.category === "characters";
          const Icon = character ? UserRound : MapPin;
          const name = (through === null && rel.title?.trim()) || `关联${character ? "人物" : "地点"} ${index + 1}`;
          return (
            <div key={rel.entryId} className="flex flex-wrap items-center gap-1">
              {onOpenEntityDetail ? (
                <Button type="button" variant="outline" data-testid={`foreshadow-related-${character ? "char" : "loc"}-${rel.entryId}`}
                  onClick={() => onOpenEntityDetail(name, rel.entryId)}>
                  <Icon data-icon="inline-start" />{name}
                </Button>
              ) : <Badge variant="secondary" className="text-2xs"><Icon className="size-3" />{name}</Badge>}
              {!character && onOpenWorldMap && (directWorldLocationId || placed.has(rel.entryId)) && (
                <Button type="button" variant="outline" data-testid={`foreshadow-locate-map-${rel.entryId}`}
                  aria-label={`定位地图 · ${name}`} onClick={() => onOpenWorldMap(directWorldLocationId ?? rel.entryId)}>
                  <MapPin data-icon="inline-start" />定位地图
                </Button>
              )}
            </div>
          );
        })}
        {directWorldLocationId && onOpenWorldMap && !related.some((r) => r.category === "locations") ? (
          <Button
            type="button"
            variant="outline"
            data-testid={`foreshadow-locate-world-${directWorldLocationId}`}
            onClick={() => onOpenWorldMap(directWorldLocationId)}
          >
            <MapPin data-icon="inline-start" />定位地图位置
          </Button>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {onOpenEntityDetail && (
            <Button type="button" variant="ghost" data-testid={`foreshadow-open-entry-${item.entryId}`}
              onClick={() => onOpenEntityDetail(item.title, item.entryId)}>
              <ExternalLink data-icon="inline-start" />编辑经纬设定卡
            </Button>
          )}
          {onSendToNarrator && (
            <Button type="button" variant="outline" data-testid={`foreshadow-ask-narrator-${item.entryId}`} onClick={askNarrator}>
              <Sparkles data-icon="inline-start" />让叙述者给推进构思
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

// 按书重新挂载：列表 Hook 的同书热刷新可以保留旧数据，切书则不能沿用旧列表、选中行或待定位请求。
export function ForeshadowCenterPanel(props: ForeshadowCenterPanelProps) {
  return <BookForeshadows key={props.bookId} {...props} />;
}

function BookForeshadows({
  bookId,
  currentChapter,
  onOpenChapter,
  onOpenEntityDetail,
  onOpenWorldMap,
  onSendToNarrator,
}: ForeshadowCenterPanelProps) {
  const { state, reload } = useNarrativeStructure(bookId);
  useWritingProgressRefresh(bookId, reload, { scopes: ["hooks", "chapter", "memory", "outline", "jingwei"], debounceMs: 150 });
  const [focus, setFocus] = useState<{ entryId: string } | null>(null);
  const [byChapter, setByChapter] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>("open");
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newNote, setNewNote] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const base = `/api/books/${encodeURIComponent(bookId)}`;

  useEffect(() => {
    const applyFocus = (detail: DeepLinkFocusDetail | null) => {
      if (detail?.type !== "foreshadow" || !detail.entryId) return;
      if (detail.bookId !== undefined && detail.bookId !== bookId) return;
      setFilter("all");
      setQuery("");
      setSelectedEntryId(detail.entryId);
      setFocus({ entryId: detail.entryId });
    };
    applyFocus(takePendingDeepLinkFocus("foreshadow"));
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<DeepLinkFocusDetail>).detail;
      if (detail?.type !== "foreshadow" || (detail.bookId !== undefined && detail.bookId !== bookId)) return;
      takePendingDeepLinkFocus("foreshadow");
      applyFocus(detail);
    };
    window.addEventListener(DEEP_LINK_FOCUS_EVENT, handler);
    return () => window.removeEventListener(DEEP_LINK_FOCUS_EVENT, handler);
  }, [bookId]);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((prev) => (prev === msg ? null : prev)), 2600);
  }, []);

  const debts = useMemo(
    () => (state.status === "ready" ? state.data.foreshadows ?? [] : []),
    [state],
  );
  const thresholds = state.status === "ready" ? state.data.foreshadowThresholds : undefined;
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

  const focusedRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focus || state.status !== "ready") return;
    const row = focusedRow.current;
    const frame = window.requestAnimationFrame(() => {
      if (row?.isConnected) scrollAndFlash(row);
      setFocus(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focus, state]);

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
    <div
      className="mx-auto flex h-full max-w-[1040px] flex-col gap-3 p-1"
      data-testid="foreshadow-center"
      onKeyDown={(event) => {
        if (event.key === "Escape" && selectedEntryId && !event.defaultPrevented) {
          if (event.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)) return;
          event.preventDefault();
          event.stopPropagation();
          setSelectedEntryId(null);
        }
      }}
    >
      {/* 顶栏：状态筛选 + 搜索 + 节奏阈值只读提示 + 新建 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border/70 pb-2.5">
        <div className="flex flex-wrap items-center gap-1 rounded-md bg-muted/60 p-0.5 text-xs" role="tablist" aria-label="伏笔状态筛选">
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
              className={`min-h-8 rounded px-2.5 py-1 tabular-nums transition-colors motion-reduce:transition-none ${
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
            className="h-8 pl-7 pr-7 text-xs"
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

        {thresholds ? (
          <span
            className="hidden text-2xs tabular-nums text-muted-foreground lg:inline"
            data-testid="foreshadow-thresholds-note"
          >
            节奏规则：留意 {thresholds.watchChapters} 章 · 逾期 {thresholds.overdueChapters} 章
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" className="h-8 px-2 text-xs" onClick={reload} aria-label="刷新伏笔中心">
            <RefreshCw className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="xs"
            className="h-8 gap-1 px-2.5 text-xs"
            onClick={() => setCreateOpen((v) => !v)}
            data-testid="foreshadow-create-toggle"
          >
            <Plus className="size-3.5" />
            新建伏笔
          </Button>
        </div>
      </div>

      {notice ? (
        <div className="rounded-md border border-success/30 bg-success/10 px-3 py-1.5 text-xs text-success" role="status">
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
              const isSelected = selectedEntryId === item.entryId;
              return (
                <li
                  key={item.entryId}
                  ref={focus?.entryId === item.entryId ? focusedRow : null}
                  className={`transition-colors motion-reduce:transition-none ${isSelected ? "bg-primary/[0.03]" : "hover:bg-muted/35"}`}
                  data-testid={`foreshadow-row-${item.entryId}`}
                  data-selected={isSelected ? "true" : "false"}
                >
                  <div className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
                    <Badge variant="outline" className={`shrink-0 text-2xs font-normal ${meta.tone}`}>
                      {meta.label}
                    </Badge>

                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        aria-expanded={isSelected}
                        data-testid={`foreshadow-select-${item.entryId}`}
                        onClick={() => setSelectedEntryId((prev) => (prev === item.entryId ? null : item.entryId))}
                        className="inline-flex min-h-8 max-w-full items-center gap-1 text-left text-xs font-medium text-foreground hover:text-primary"
                        title="展开核对埋设、推进、回收与原文证据"
                      >
                        {isSelected ? (
                          <ChevronDown className="size-3.5 shrink-0 text-primary" />
                        ) : (
                          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{item.title}</span>
                      </button>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 pl-4 text-2xs text-muted-foreground tabular-nums">
                        {item.plantedChapter ? <span>埋于第 {item.plantedChapter} 章</span> : null}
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
                            className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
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
                            className="h-8 gap-1 px-2 text-xs"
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
                          className="h-8 px-2 text-xs text-muted-foreground"
                          disabled={busy}
                          onClick={() => void handleAction(item.entryId, "reopen")}
                        >
                          重开
                        </Button>
                      )}
                    </div>
                  </div>

                  {isSelected ? (
                    <div data-testid={`foreshadow-detail-${item.entryId}`} className="flex flex-col gap-3 bg-muted/20 px-4 py-3 text-xs tabular-nums">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-muted-foreground">当前状态以经纬为准，记忆仅作佐证。筛选只影响证据与关联。</p>
                        <ToggleGroup
                          aria-label="证据范围"
                          variant="outline"
                          spacing={0}
                          value={[byChapter ? "chapter" : "book"]}
                          onValueChange={([scope]) => { if (scope) setByChapter(scope === "chapter"); }}
                        >
                          <ToggleGroupItem value="book" data-testid="foreshadow-scope-book">全书</ToggleGroupItem>
                          <ToggleGroupItem value="chapter" data-testid="foreshadow-scope-chapter" disabled={effectiveChapter < 1}>
                            截至第 {effectiveChapter} 章
                          </ToggleGroupItem>
                        </ToggleGroup>
                      </div>
                      <ForeshadowInspection
                        key={byChapter ? effectiveChapter : "book"}
                        bookId={bookId}
                        item={item}
                        currentChapter={effectiveChapter}
                        through={byChapter ? effectiveChapter : null}
                        onOpenChapter={onOpenChapter}
                        onOpenEntityDetail={onOpenEntityDetail}
                        onOpenWorldMap={onOpenWorldMap}
                        onSendToNarrator={onSendToNarrator}
                        flash={flash}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
