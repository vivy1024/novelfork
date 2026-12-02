import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Ban,
  Brain,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Undo2,
  Wrench,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ApiRequestError, fetchJson } from "@/hooks/use-api";

import type { WorkbenchResourceNode } from "./useWorkbenchResources";
// 待确认事件的取数与审批与写作视图共用一条通道，避免两处审批语义漂移。
import {
  bulkMutatePendingEvents,
  fetchTrashedPendingEvents,
  mutatePendingEvent as mutatePendingEventRequest,
  restoreTrashedPendingEvents,
  riskLabel,
  type PendingEvent,
  type PendingEventEdit,
  type TrashedPendingEvent,
} from "./narrative-pending-events";
import {
  correctFact,
  createFact,
  fetchFactsByEntity,
  retireFact,
  type EntityFact,
  type EntityFactsGroup,
} from "./narrative-fact-edits";
import { MEMORY_FACT_CATEGORY_OPTIONS } from "./lore-workspace-split";
// 叙事线审批台账与章后结算历史是同一件事的两半：都要能回答「谁在什么时候
// 批了什么」。共用 narrative-line-proposals 这一条通道。
import {
  fetchNarrativeLineApprovals,
  type NarrativeLineApproval,
} from "./narrative-line-proposals";
import { useWriteInjection, type WriteInjectionReport } from "./use-write-injection";
import { usePacingProfile } from "./usePacingProfile";
import { foreshadowDebtThresholdsFromProfile } from "../../engine/narrative-taxonomy/foreshadow-debts";

type ResourceTreeAction = {
  type: "open-side";
  node: WorkbenchResourceNode;
};

interface ChannelSummary {
  channel: string;
  status: string;
  latencyMs?: number;
  candidateCount?: number;
  returnedCount?: number;
  estimatedTokens?: number;
}

interface DiagnosticsSummary {
  purpose: string;
  chapterNumber?: number;
  totalMs?: number;
  totalEstimatedTokens?: number;
  channels?: ChannelSummary[];
  injectedTokensByChannel?: Record<string, number>;
  droppedCount?: number;
  degradedCount?: number;
  warnings?: string[];
  wave?: Record<string, unknown> | null;
}

interface DiagnosticsResponse {
  summary?: DiagnosticsSummary;
}

interface MemoryStats {
  total: number;
  byKind?: { fact?: number; event?: number; log?: number; vector?: number };
  eventStatus?: Record<string, number>;
  pendingEvents?: number;
  latestUpdatedAt?: string;
}

interface MemoryStatsResponse {
  stats?: MemoryStats;
}

interface MemoryEntry {
  kind: "fact" | "event" | "log" | "vector";
  id: string;
  title?: string;
  summary?: string;
  subject?: string;
  predicate?: string;
  object?: string;
  status?: string;
  category?: string;
  eventType?: string;
  layer?: string;
  sourceType?: string;
  sourceId?: string;
  source?: string;
  sourceChapter?: number;
  evidenceText?: string;
  confidence?: number;
  riskLevel?: string;
  chapterNumber?: number;
  validFromChapter?: number;
  validUntilChapter?: number;
  createdAt?: string;
  updatedAt?: string;
  appliedAt?: string;
}

interface MemorySearchResponse {
  entries?: MemoryEntry[];
}

interface MemoryListResponse {
  entries?: MemoryEntry[];
}

interface CurrentLedgerResponse {
  items?: MemoryEntry[];
  facts?: MemoryEntry[];
  counts?: { byCategory?: Record<string, number> };
}

export type RejectedSuggestionKind =
  | "foreshadow-suggestion"
  | "story-decision"
  | "writing-suggestion";

export interface RejectedSuggestionItem {
  readonly id: string;
  readonly bookId: string;
  readonly kind: RejectedSuggestionKind;
  readonly key: string;
  readonly text: string;
  readonly chapterNumber?: number;
  readonly createdAt: string;
}

interface RejectedSuggestionsResponse {
  readonly bookId?: string;
  readonly total?: number;
  readonly items?: readonly RejectedSuggestionItem[];
}

interface DeleteRejectedSuggestionResponse {
  readonly ok?: boolean;
  readonly id?: string;
  readonly summary?: string;
}

interface NarrativeMemoryPanelProps {
  bookId: string;
  memoryNodes?: WorkbenchResourceNode[];
  selectedNodeId?: string | null;
  currentChapter?: number;
  onOpen?: (node: WorkbenchResourceNode) => void;
  onAction?: (action: ResourceTreeAction) => void;
  /** 打开实体详情抽屉：作者与叙述者看到同一条实体状态入口；带 entryId 时宿主可直接跳角色卡。 */
  onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  /** 顶部轻量跳转：打开故事画布发展历程视图（有回调才显示按钮）。 */
  onOpenDevelopmentTimeline?: () => void;
  /** 来源章节回跳：有来源章时打开对应章节。 */
  onOpenChapter?: (chapterNumber: number) => void;
}

interface NarrativeMemoryPanelShellProps {
  bookId: string;
  diagnostics: DiagnosticsSummary | null;
  events: PendingEvent[];
  historyEvents?: MemoryEntry[];
  /** 叙事线的批准/驳回台账，与章后结算历史并列展示。 */
  lineApprovals?: readonly NarrativeLineApproval[];
  stateFacts?: MemoryEntry[];
  entityGroups?: EntityFactsGroup[];
  stats?: MemoryStats | null;
  searchResults?: MemoryEntry[];
  searchQuery?: string;
  searchLoading?: boolean;
  actionLoadingId?: string | null;
  factEditingId?: string | null;
  actionError?: string | null;
  factEditError?: string | null;
  loading?: boolean;
  empty: boolean;
  error: string | null;
  memoryNodes?: WorkbenchResourceNode[];
  selectedNodeId?: string | null;
  currentChapter?: number;
  onOpen?: (node: WorkbenchResourceNode) => void;
  onAction?: (action: ResourceTreeAction) => void;
  onSearch?: (query: string) => void;
  onApprove?: (event: PendingEvent, edit?: PendingEventEdit) => void;
  onReject?: (event: PendingEvent) => void;
  /** 待确认队列批量批准（与单条批准同一语义），成功返回后由外层刷新队列。 */
  onBulkApprove?: (eventIds: readonly string[]) => Promise<void>;
  /** 待确认队列批量丢弃（软删除：搬进回收站，可撤销）。 */
  onBulkDelete?: (eventIds: readonly string[]) => Promise<void>;
  /** 撤销丢弃：把回收站里的事件搬回待确认队列。返回逐项结果，供调用方如实报告部分成功。 */
  onRestoreTrashed?: (eventIds: readonly string[]) => Promise<{
    readonly restored: readonly string[];
    readonly skipped: readonly string[];
    readonly missing: readonly string[];
  }>;
  onSearchEntryOpen?: (entry: MemoryEntry) => void;
  onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  onCorrectFact?: (fact: EntityFact, newObject: string) => void;
  onRetireFact?: (fact: EntityFact) => void;
  /** 顶部轻量跳转：打开故事画布发展历程视图（有回调才显示按钮）。 */
  onOpenDevelopmentTimeline?: () => void;
  /** 来源章节回跳：有来源章时打开对应章节。 */
  onOpenChapter?: (chapterNumber: number) => void;
  onRefresh: () => void;
  /** 结算历史 / 审批台账 / 搜索的追加式分页。 */
  historyHasMore?: boolean;
  historyLoadingMore?: boolean;
  onLoadMoreHistory?: () => void;
  approvalsHasMore?: boolean;
  approvalsLoadingMore?: boolean;
  onLoadMoreApprovals?: () => void;
  searchHasMore?: boolean;
  onLoadMoreSearch?: () => void;
  /** 已否决的 AI 建议（由容器加载后传入，或由测试直接注入）。 */
  rejectedSuggestions?: readonly RejectedSuggestionItem[];
  rejectedSuggestionsLoading?: boolean;
  rejectedSuggestionsNotice?: string | null;
  rejectedSuggestionsUnavailable?: boolean;
  onReloadRejectedSuggestions?: () => void;
  onRevokeRejectedSuggestion?: (item: RejectedSuggestionItem) => Promise<{ ok?: boolean; summary?: string } | void>;
}

/** 待确认队列置信度筛选分段。无 confidence 的事件不属于任何具体段，只在「全部」显示。 */
type PendingConfidenceFilter = "all" | "low" | "medium" | "high";

const PENDING_CONFIDENCE_FILTERS: readonly { value: PendingConfidenceFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "low", label: "低置信 <0.6" },
  { value: "medium", label: "中置信 0.6–0.75" },
  { value: "high", label: "高置信 ≥0.75" },
] as const;

/** 待确认队列语义类别筛选胶囊（按 category 或 eventType 归类并显示计数）。 */
export type PendingSemanticCategory =
  | "all"
  | "character_state"
  | "relationship"
  | "hook"
  | "key_event"
  | "world_fact"
  | "timeline";

export const PENDING_SEMANTIC_CATEGORIES: readonly { value: PendingSemanticCategory; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "character_state", label: "人物状态" },
  { value: "relationship", label: "关系变化" },
  { value: "hook", label: "伏笔线索" },
  { value: "key_event", label: "关键事件" },
  { value: "world_fact", label: "世界设定" },
  { value: "timeline", label: "时间锚" },
] as const;

/** 待确认队列风险等级筛选（支持高风险冲突优先看）。 */
export type PendingRiskFilter = "all" | "high" | "medium" | "low";

const PENDING_RISK_FILTERS: readonly { value: PendingRiskFilter; label: string }[] = [
  { value: "all", label: "全部风险" },
  { value: "high", label: "高风险优先" },
  { value: "medium", label: "中风险" },
  { value: "low", label: "低风险" },
] as const;

export function classifyPendingEventSemantic(event: PendingEvent): Exclude<PendingSemanticCategory, "all"> {
  const rawCategory = (event.category ?? "").trim().toLowerCase();
  const rawType = (event.eventType ?? "").trim().toLowerCase();
  if (rawCategory === "character_state" || rawCategory === "location" || rawType === "character_state_changed" || rawType === "location_changed") {
    return "character_state";
  }
  if (rawCategory === "relationship" || rawCategory === "relationships" || rawType === "relationship_changed") {
    return "relationship";
  }
  if (rawCategory === "hook" || rawCategory === "foreshadowing" || rawType.startsWith("hook_")) {
    return "hook";
  }
  if (rawCategory === "world_fact" || rawCategory === "world-model" || rawCategory === "rules" || (rawType === "world_fact_changed" || rawType === "world_fact_introduced")) {
    return "world_fact";
  }
  if (rawCategory === "timeline" || rawType === "timeline_advanced" || rawType === "time_anchor") {
    return "timeline";
  }
  return "key_event";
}

export function pendingEventSemanticLabel(event: PendingEvent): string {
  const bucket = classifyPendingEventSemantic(event);
  return PENDING_SEMANTIC_CATEGORIES.find((item) => item.value === bucket)?.label ?? "关键事件";
}

/** 真分页页大小：结算历史 / 审批台账 / 搜索各自独立 offset，追加式加载。 */
const HISTORY_PAGE_SIZE = 50;
const APPROVALS_PAGE_SIZE = 50;
const SEARCH_PAGE_SIZE = 30;

const CATEGORY_LABELS: Record<string, string> = {
  character_state: "角色状态",
  relationship: "关系",
  hook: "伏笔",
  timeline: "时间线",
  location: "地点",
  world_fact: "世界事实",
  conflict: "矛盾",
};

const EVENT_CATEGORY_BY_TYPE: Record<string, string> = {
  character_state_changed: "character_state",
  relationship_changed: "relationship",
  hook_planted: "hook",
  hook_progressed: "hook",
  hook_triggered: "hook",
  hook_resolved: "hook",
  hook_paid_off: "hook",
  timeline_advanced: "timeline",
  location_changed: "location",
  world_fact_changed: "world_fact",
  world_fact_introduced: "world_fact",
  conflict_changed: "conflict",
};

const ENTRY_KIND_LABELS: Record<MemoryEntry["kind"], string> = {
  fact: "事实",
  event: "事件",
  log: "记录",
  vector: "联想",
};

function entryKindLabel(kind: MemoryEntry["kind"]): string {
  return ENTRY_KIND_LABELS[kind] ?? kind;
}

const DIAGNOSTICS_PURPOSE_LABELS: Record<string, string> = {
  write_chapter: "写章资料准备",
  write: "写章资料准备",
  blueprint: "写作蓝图规划",
  audit: "章节质检",
  revise: "正文修订",
  settle: "章后记账",
};

function formatDiagnosticsPurpose(purpose: string): string {
  return DIAGNOSTICS_PURPOSE_LABELS[purpose] ?? purpose;
}

const CHANNEL_STATUS_LABELS: Record<string, string> = {
  ok: "正常",
  skipped: "已关闭",
  error: "出错",
  degraded: "已精简",
  empty: "无内容",
};

function formatChannelStatus(status: string): string {
  return CHANNEL_STATUS_LABELS[status] ?? status;
}

function entryCategory(entry: MemoryEntry): string | undefined {
  return entry.category ?? (entry.eventType ? EVENT_CATEGORY_BY_TYPE[entry.eventType] : undefined);
}

function entryCategoryLabel(entry: MemoryEntry): string {
  const category = entryCategory(entry);
  return category ? (CATEGORY_LABELS[category] ?? category) : entry.kind;
}

function formatMs(value?: number) {
  return typeof value === "number" ? `${Math.round(value)}ms` : "—";
}

function formatNumber(value?: number) {
  return typeof value === "number" ? String(value) : "—";
}

function entryTitle(entry: MemoryEntry): string {
  if (entry.title?.trim()) return entry.title.trim();
  const triple = `${entry.subject ?? ""} ${entry.predicate ?? ""} ${entry.object ?? ""}`.trim();
  return triple || entry.id;
}

function entryPredicateText(entry: MemoryEntry): string {
  return `${entry.predicate ?? ""} ${entry.object ?? ""}`.trim();
}

function WaveSummary({ wave }: { wave?: Record<string, unknown> | null }) {
  if (!wave) return null;
  const entries = Object.entries(wave).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return null;
  return (
    <div className="space-y-1 text-2xs">
      {entries.slice(0, 8).map(([key, value]) => (
        <div key={key} className="flex justify-between gap-2">
          <span className="text-muted-foreground">{key}</span>
          <span className="truncate text-right">{Array.isArray(value) ? value.join(", ") : String(value)}</span>
        </div>
      ))}
    </div>
  );
}

function MemoryNodeTree({ nodes, selectedNodeId, onOpen, onOpenEntityDetail }: {
  nodes: WorkbenchResourceNode[];
  selectedNodeId?: string | null;
  onOpen?: (node: WorkbenchResourceNode) => void;
  onOpenEntityDetail?: (entity: string, entryId?: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(nodes.map((node) => node.id)));
  useEffect(() => {
    setExpanded(new Set(nodes.map((node) => node.id)));
  }, [nodes]);
  const toggle = (node: WorkbenchResourceNode) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
  };
  const renderNode = (node: WorkbenchResourceNode, depth = 0): ReactNode => {
    const hasChildren = (node.children?.length ?? 0) > 0;
    const isExpanded = expanded.has(node.id);
    const selected = selectedNodeId === node.id;
    return (
      <div key={node.id}>
        <button
          type="button"
          className={`flex w-full items-center gap-1 rounded px-2 py-1 text-left text-xs hover:bg-muted ${selected ? "bg-primary/10 text-primary" : ""}`}
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
          onClick={() => {
            if (hasChildren) toggle(node);
            else if (node.metadata?.isNarrativeMemoryEntry && typeof node.title === "string" && onOpenEntityDetail) {
              onOpenEntityDetail(node.title);
            }
            else onOpen?.(node);
          }}
        >
          {hasChildren ? (isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />) : <span className="w-3" />}
          <span className="truncate">{node.title}</span>
          {node.capabilities.readonly ? <span className="ml-auto rounded bg-muted px-1 text-2xs text-muted-foreground">只读</span> : null}
        </button>
        {hasChildren && isExpanded ? node.children!.map((child) => renderNode(child, depth + 1)) : null}
      </div>
    );
  };
  return <div className="space-y-0.5">{nodes.map((node) => renderNode(node))}</div>;
}

function StoryStatusSummary({
  bookId,
  stateFacts,
  events,
  historyEvents,
  entityGroups = [],
  factEditingId,
  factEditError,
  currentChapter,
  onOpenFact,
  onOpenEntityDetail,
  onCorrectFact,
  onRetireFact,
  onOpenChapter,
  onRefresh,
}: {
  bookId: string;
  stateFacts: MemoryEntry[];
  events: PendingEvent[];
  historyEvents: MemoryEntry[];
  entityGroups?: EntityFactsGroup[];
  factEditingId?: string | null;
  factEditError?: string | null;
  currentChapter?: number;
  onOpenFact?: (entry: MemoryEntry) => void;
  onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  onCorrectFact?: (fact: EntityFact, newObject: string) => void;
  onRetireFact?: (fact: EntityFact) => void;
  onOpenChapter?: (chapterNumber: number) => void;
  onRefresh?: () => void;
}) {
  const highRiskCount = events.filter((event) => event.risk === "high").length;
  const factPreview = stateFacts.slice(0, 8);
  const grouped = useMemo(() => {
    const buckets = new Map<string, MemoryEntry[]>();
    for (const fact of factPreview) {
      const key = fact.category ?? "other";
      const list = buckets.get(key) ?? [];
      list.push(fact);
      buckets.set(key, list);
    }
    return [...buckets.entries()];
  }, [factPreview]);

  return (
    <section className="nf-surface-card p-3 space-y-3" data-testid="narrative-memory-story-status">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold">当前故事状态</h3>
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-muted-foreground">写完一章自动记账（结算）· 作者可纠错</span>
          <ManualFactForm bookId={bookId} currentChapter={currentChapter} onCreated={onRefresh} />
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="nf-surface-sub p-2">
          <div className="text-sm font-semibold tabular-nums">{stateFacts.length}</div>
          <div className="text-2xs text-muted-foreground">当前事实</div>
        </div>
        <div className="nf-surface-sub p-2">
          <div className="text-sm font-semibold tabular-nums">{historyEvents.length}</div>
          <div className="text-2xs text-muted-foreground">已结算</div>
        </div>
        <div className="nf-surface-sub p-2">
          <div className={`text-sm font-semibold tabular-nums ${highRiskCount > 0 ? "text-warning" : ""}`}>{highRiskCount}</div>
          <div className="text-2xs text-muted-foreground">高风险待确认</div>
        </div>
      </div>

      {factEditError ? <div className="rounded border border-destructive/30 bg-destructive/10 p-2 text-destructive">{factEditError}</div> : null}

      {factPreview.length === 0 ? (
        <p className="text-xs text-muted-foreground">还没有章后事实，写完一章后会自动出现。</p>
      ) : entityGroups.length > 0 ? (
        <EntityStatusBoard
          bookId={bookId}
          groups={entityGroups}
          editingId={factEditingId}
          onCorrect={onCorrectFact}
          onRetire={onRetireFact}
          onOpen={onOpenFact}
          onOpenEntityDetail={onOpenEntityDetail}
          onOpenChapter={onOpenChapter}
        />
      ) : (
        <div className="space-y-2">
          {grouped.map(([category, items]) => (
            <div key={category} className="space-y-1">
              <div className="text-2xs font-medium text-muted-foreground">{CATEGORY_LABELS[category] ?? category}</div>
              {items.map((fact) => (
                <button
                  key={fact.id}
                  type="button"
                  onClick={() => onOpenFact?.(fact)}
                  className="nf-surface-sub nf-card-transition block w-full px-2 py-1.5 text-left hover:bg-muted/80"
                >
                  <div className="truncate text-2xs font-medium">{entryTitle(fact)}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
                    <OpenSourceChapterButton chapterNumber={fact.sourceChapter ?? fact.validFromChapter} onOpenChapter={onOpenChapter} nested />
                    {typeof fact.confidence === "number" ? <span className="tabular-nums">置信 {fact.confidence.toFixed(2)}</span> : null}
                  </div>
                  {fact.evidenceText ? <div className="mt-0.5 truncate text-2xs text-muted-foreground">{fact.evidenceText}</div> : null}
                  {fact.summary ? <div className="truncate text-2xs text-muted-foreground">{fact.summary}</div> : null}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * 人物状态板：按实体聚合当前 open fact，每条 fact 支持内联纠正与作废。
 * 长篇后期事实数以百计时，按实体卡片墙比平铺列表更可读，也更容易定位
 * 「某个角色的当前状态」。
 */
function EntityStatusBoard({
  bookId,
  groups,
  editingId,
  onCorrect,
  onRetire,
  onOpen,
  onOpenEntityDetail,
  onOpenChapter,
}: {
  bookId: string;
  groups: EntityFactsGroup[];
  editingId?: string | null;
  onCorrect?: (fact: EntityFact, newObject: string) => void;
  onRetire?: (fact: EntityFact) => void;
  onOpen?: (entry: MemoryEntry) => void;
  onOpenEntityDetail?: (entity: string, entryId?: string) => void;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  return (
    <div className="space-y-3">
      {groups.map((group) => (
        <div key={group.entity} className="nf-surface-sub p-2.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                if (onOpenEntityDetail) {
                  onOpenEntityDetail(group.entity);
                  return;
                }
                onOpen?.({
                  kind: "fact",
                  id: `entity:${group.entity}`,
                  subject: group.entity,
                  summary: `${group.facts.length} 条当前状态`,
                } as MemoryEntry);
              }}
              className="text-2xs font-semibold hover:underline"
            >
              {group.entity}
            </button>
            <span className="text-2xs text-muted-foreground tabular-nums">{group.facts.length} 条</span>
          </div>
          <div className="space-y-1">
            {group.facts.map((fact) => (
              <EditableFactRow
                key={fact.id}
                bookId={bookId}
                fact={fact}
                editing={editingId === fact.id}
                onCorrect={onCorrect}
                onRetire={onRetire}
                onOpenChapter={onOpenChapter}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function factSourceChapter(fact: Pick<EntityFact, "sourceChapter" | "validFromChapter">): number | undefined {
  return fact.sourceChapter ?? fact.validFromChapter;
}

function factConflictLabel(fact: EntityFact): string | null {
  if (fact.validUntilChapter !== undefined && fact.validUntilChapter !== null) {
    return fact.sourceType === "manual" ? "已纠正/关闭" : "已关闭";
  }
  if (fact.sourceType === "manual") return "作者纠正";
  return null;
}

function OpenSourceChapterButton({
  chapterNumber,
  onOpenChapter,
  nested = false,
}: {
  chapterNumber?: number;
  onOpenChapter?: (chapterNumber: number) => void;
  nested?: boolean;
}) {
  if (!chapterNumber) return null;
  if (!onOpenChapter) return <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">第 {chapterNumber} 章</span>;
  if (nested) {
    return (
      <span
        role="link"
        tabIndex={0}
        onClick={(event) => {
          event.stopPropagation();
          onOpenChapter(chapterNumber);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          onOpenChapter(chapterNumber);
        }}
        className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-2xs text-primary tabular-nums hover:bg-muted"
        title={`打开来源第 ${chapterNumber} 章`}
      >
        第 {chapterNumber} 章
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpenChapter(chapterNumber)}
      className="shrink-0 rounded px-1.5 py-0.5 text-xs text-primary tabular-nums hover:bg-muted"
      title={`打开来源第 ${chapterNumber} 章`}
    >
      第 {chapterNumber} 章
    </button>
  );
}

function EditableFactRow({
  bookId,
  fact,
  editing,
  onCorrect,
  onRetire,
  onOpenChapter,
}: {
  bookId: string;
  fact: EntityFact;
  editing: boolean;
  onCorrect?: (fact: EntityFact, newObject: string) => void;
  onRetire?: (fact: EntityFact) => void;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  const [draft, setDraft] = useState(fact.object);
  const [open, setOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(fact.object);
  }, [editing, fact.object]);

  if (open) {
    return (
      <div className="rounded border border-primary/40 bg-primary/5 p-2 space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-2xs font-medium">{fact.predicate}</span>
          <span className="text-2xs text-muted-foreground">{fact.category ? (CATEGORY_LABELS[fact.category] ?? fact.category) : ""}</span>
        </div>
        <input
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          className="h-7 w-full rounded border border-border bg-background px-2 text-xs outline-none"
          placeholder={fact.object}
        />
        <div className="flex justify-end gap-1.5">
          <button type="button" onClick={() => setOpen(false)} className="rounded border border-border px-2 py-1 text-xs hover:bg-muted">取消</button>
          <button
            type="button"
            disabled={!draft.trim() || draft.trim() === fact.object}
            onClick={() => { onCorrect?.(fact, draft.trim()); setOpen(false); }}
            className="rounded bg-primary px-2 py-1 text-2xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            保存纠正
          </button>
        </div>
      </div>
    );
  }

  const sourceChapter = factSourceChapter(fact);
  const conflictLabel = factConflictLabel(fact);
  return (
    <div className="space-y-1" data-testid={`memory-fact-row-${fact.id}`}>
      <div className="nf-card-transition flex items-center gap-1.5 rounded-[var(--nf-control-radius,var(--radius-md))] bg-background/65 px-2 py-1">
        <span className="shrink-0 text-2xs text-muted-foreground">{fact.predicate}</span>
        <span className="min-w-0 flex-1 truncate text-2xs font-medium">{fact.object}</span>
        {conflictLabel ? <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{conflictLabel}</span> : null}
        {typeof fact.confidence === "number" ? <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">置信 {fact.confidence.toFixed(2)}</span> : null}
        <OpenSourceChapterButton chapterNumber={sourceChapter} onOpenChapter={onOpenChapter} />
        <button type="button" onClick={() => setShowHistory((value) => !value)} className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted" title="查看变迁史">
          历史
        </button>
        {onCorrect ? (
          <button type="button" onClick={() => setOpen(true)} className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted" title="纠正">
            纠正
          </button>
        ) : null}
        {onRetire ? (
          <button type="button" onClick={() => onRetire(fact)} className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted" title="作废">
            作废
          </button>
        ) : null}
      </div>
      {fact.evidenceText ? <div className="px-2 text-2xs text-muted-foreground" data-testid={`memory-fact-evidence-${fact.id}`}>{fact.evidenceText}</div> : null}
      {showHistory ? <FactHistoryPanel bookId={bookId} fact={fact} onClose={() => setShowHistory(false)} onOpenChapter={onOpenChapter} /> : null}
    </div>
  );
}

function SearchResults({
  results,
  query,
  loading,
  hasMore,
  onLoadMore,
  onOpen,
  onOpenChapter,
}: {
  results: MemoryEntry[];
  query: string;
  loading?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onOpen?: (entry: MemoryEntry) => void;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  if (!query) return null;
  return (
    <section className="nf-surface-card p-3 space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold text-muted-foreground">搜索结果</h3>
        {loading ? <Loader2 className="size-3 animate-spin" /> : <span className="text-2xs text-muted-foreground tabular-nums">{results.length} 条</span>}
      </div>
      {results.length === 0 && !loading ? (
        <p className="text-xs text-muted-foreground">没有匹配的章后事实。</p>
      ) : results.map((entry) => (
        <button key={`${entry.kind}:${entry.id}`} type="button" onClick={() => onOpen?.(entry)} className="nf-surface-sub nf-card-transition block w-full p-2 text-left hover:bg-muted/80">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{entryTitle(entry)}</span>
            <span className="text-2xs text-muted-foreground">{entryKindLabel(entry.kind)}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 truncate text-2xs text-muted-foreground tabular-nums">
            <OpenSourceChapterButton chapterNumber={entry.sourceChapter ?? entry.chapterNumber} onOpenChapter={onOpenChapter} nested />
            {typeof entry.confidence === "number" ? <span className="tabular-nums">· 置信 {entry.confidence.toFixed(2)}</span> : null}
            {entry.summary || entryPredicateText(entry) ? <span>· {entry.summary ?? entryPredicateText(entry)}</span> : null}
          </div>
          {entry.evidenceText ? <div className="mt-0.5 truncate text-2xs text-muted-foreground">{entry.evidenceText}</div> : null}
        </button>
      ))}
      {hasMore && (
        <button
          type="button"
          disabled={loading}
          onClick={onLoadMore}
          className="w-full rounded border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          {loading ? "加载中…" : "加载更多结果"}
        </button>
      )}
    </section>
  );
}

function DiagnosticsAdvanced({ diagnostics }: { diagnostics: DiagnosticsSummary }) {
  const [open, setOpen] = useState(false);
  const channelLabels: Record<string, string> = {
    hard: "硬性设定规则",
    state: "角色与世界状态",
    hooks: "活跃伏笔",
    timeline: "时间线动态",
    facts: "叙事事实",
    style: "文风与声线",
    semantic: "语义联想",
  };
  return (
    <section className="rounded-lg border border-dashed border-border bg-card/50 p-3 space-y-2" data-testid="narrative-memory-diagnostics">
      <button type="button" className="flex w-full items-center justify-between text-left" onClick={() => setOpen((value) => !value)}>
        <span className="text-xs font-semibold text-muted-foreground">高级：资料准备明细</span>
        <span className="text-2xs text-muted-foreground">{open ? "收起" : "展开"}</span>
      </button>
      {!open ? (
        <p className="text-xs text-muted-foreground tabular-nums">
          最近资料准备 · {formatDiagnosticsPurpose(diagnostics.purpose)} · 第 {formatNumber(diagnostics.chapterNumber)} 章 · {formatMs(diagnostics.totalMs)} · 约 {formatNumber(diagnostics.totalEstimatedTokens)} 字
          {(diagnostics.warnings?.length ?? 0) > 0 ? ` · ${diagnostics.warnings!.length} 条提醒` : ""}
        </p>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2 text-2xs tabular-nums">
            <span>用途：{formatDiagnosticsPurpose(diagnostics.purpose)}</span>
            <span>章节：{formatNumber(diagnostics.chapterNumber)}</span>
            <span>耗时：{formatMs(diagnostics.totalMs)}</span>
            <span>篇幅：约 {formatNumber(diagnostics.totalEstimatedTokens)} 字</span>
          </div>
          {(diagnostics.warnings?.length ?? 0) > 0 && (
            <div className="space-y-1 text-warning">
              {diagnostics.warnings!.map((warning, index) => (
                <div key={index} className="flex gap-1 text-2xs">
                  <AlertTriangle className="size-3 shrink-0" />
                  {warning}
                </div>
              ))}
            </div>
          )}
          <div className="space-y-1">
            {(diagnostics.channels ?? []).map((channel) => (
              <div key={channel.channel} className="nf-surface-sub p-2">
                <div className="flex items-center justify-between text-2xs">
                  <span className="font-medium">{channelLabels[channel.channel] ?? channel.channel}</span>
                  <span className="text-muted-foreground">{formatChannelStatus(channel.status)}</span>
                </div>
                <div className="mt-1 grid grid-cols-3 gap-1 text-2xs text-muted-foreground tabular-nums">
                  <span>{formatMs(channel.latencyMs)}</span>
                  <span>初筛 {formatNumber(channel.candidateCount)}</span>
                  <span>采用 {formatNumber(channel.returnedCount)}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="flex gap-3 text-2xs tabular-nums">
            <span>压缩后带上 {formatNumber(diagnostics.degradedCount)}</span>
            <span>没带上 {formatNumber(diagnostics.droppedCount)}</span>
          </div>
          <WaveSummary wave={diagnostics.wave} />
        </div>
      )}
    </section>
  );
}

/**
 * 待确认事件卡片：支持直接批准/驳回，或「改后批准」——展开编辑 subject/predicate/object
 * 再应用，机器抽错一个字不用整章重结。
 *
 * selectable=true 时出现批量选择框；无 id 的事件不可选（批量操作以 id 为键）。
 */
function PendingEventCard({
  event,
  loading,
  selectable = false,
  selected = false,
  onToggleSelect,
  onApprove,
  onReject,
  onOpenChapter,
}: {
  event: PendingEvent;
  loading: boolean;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (event: PendingEvent) => void;
  onApprove?: (event: PendingEvent, edit?: PendingEventEdit) => void;
  onReject?: (event: PendingEvent) => void;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<PendingEventEdit>(() => ({
    subject: event.subject ?? event.entity ?? "",
    predicate: event.predicate ?? "",
    object: event.object ?? "",
    evidenceText: event.evidence ?? "",
  }));

  if (editing) {
    return (
      <div className="rounded border border-primary/40 bg-primary/5 p-2 space-y-1.5">
        <div className="flex justify-between gap-2">
          <span className="font-medium">{pendingEventSemanticLabel(event)}</span>
          <button type="button" onClick={() => setEditing(false)} className="text-xs text-muted-foreground hover:text-foreground">取消编辑</button>
        </div>
        <EditField label="人物/对象" value={draft.subject ?? ""} onChange={(value) => setDraft((prev) => ({ ...prev, subject: value }))} />
        <EditField label="变化/关系" value={draft.predicate ?? ""} onChange={(value) => setDraft((prev) => ({ ...prev, predicate: value }))} />
        <EditField label="结果/值" value={draft.object ?? ""} onChange={(value) => setDraft((prev) => ({ ...prev, object: value }))} />
        <div className="flex justify-end gap-1.5 pt-1">
          <button
            type="button"
            disabled={loading}
            onClick={() => onReject?.(event)}
            className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            驳回
          </button>
          <button
            type="button"
            disabled={loading || !draft.object?.trim()}
            onClick={() => onApprove?.(event, draft)}
            className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {loading ? "处理中…" : "保存修正并批准"}
          </button>
        </div>
      </div>
    );
  }

  const semanticLabel = pendingEventSemanticLabel(event);
  const displayHeadline = [event.subject ?? event.entity, event.predicate, event.object]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join(" · ") || event.eventType || "待确认记忆";

  return (
    <div className="nf-surface-sub p-2.5 space-y-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-1.5">
          {selectable && event.id && (
            <input
              type="checkbox"
              checked={selected}
              onChange={() => onToggleSelect?.(event)}
              aria-label={`选择事件 ${event.entity ?? event.id}`}
              className="mt-0.5 size-3.5 shrink-0 accent-primary"
            />
          )}
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary" className="h-4 px-1.5 text-2xs font-normal">{semanticLabel}</Badge>
              <span className="min-w-0 truncate font-medium text-foreground">{displayHeadline}</span>
            </div>
            {event.eventType && displayHeadline !== event.eventType ? (
              <span className="sr-only">{event.eventType}</span>
            ) : null}
          </div>
        </div>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-2xs ${event.risk === "high" ? "bg-warning/15 font-medium text-warning" : "text-muted-foreground"}`}>{riskLabel(event.risk)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        <span>{event.entity ?? event.subject ?? "未命名实体"} · 置信度 {event.confidence ?? "—"}</span>
        <OpenSourceChapterButton chapterNumber={event.chapterNumber} onOpenChapter={onOpenChapter} />
        {!event.chapterNumber ? <span className="tabular-nums">第 — 章</span> : null}
      </div>
      {event.predicate || event.object ? (
        <div className="text-xs text-foreground/90">
          {event.predicate ? `${event.predicate} ` : ""}{event.object ?? ""}
        </div>
      ) : null}
      {event.evidence ? <div className="rounded bg-muted/40 px-2 py-1 text-2xs text-muted-foreground">{event.evidence}</div> : null}
      {event.id ? (
        <div className="flex justify-end gap-1.5 pt-1">
          <button
            type="button"
            disabled={loading}
            onClick={() => onReject?.(event)}
            className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            驳回
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => setEditing(true)}
            className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            改后批准
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => onApprove?.(event)}
            className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {loading ? "处理中…" : "批准"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function EditField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="flex items-center gap-2">
      <span className="w-14 shrink-0 text-2xs text-muted-foreground">{label}</span>
      <input
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs outline-none"
      />
    </label>
  );
}

/**
 * 关系矩阵：把 category=relationship 的当前 open fact 排成（主体 × 客体）矩阵。
 * 长篇后期关系成百上千时，矩阵比平铺列表更能一眼看清「谁和谁是什么关系」。
 */
function RelationshipMatrix({ facts }: { facts: EntityFact[] }) {
  const rows = useMemo(() => {
    const rels = facts.filter((fact) => fact.category === "relationship");
    const subjects = [...new Set(rels.map((fact) => fact.subject))].sort();
    const objects = [...new Set(rels.map((fact) => fact.object))].sort();
    const index = new Map<string, string>();
    for (const fact of rels) index.set(`${fact.subject}\u0000${fact.object}`, fact.predicate);
    return { rels, subjects, objects, index };
  }, [facts]);

  if (rows.rels.length === 0) {
    return <p className="text-xs text-muted-foreground">还没有关系事实，写完一章后会自动出现。</p>;
  }
  if (rows.subjects.length > 30 || rows.objects.length > 30) {
    return <p className="text-xs text-muted-foreground">关系实体超过 30 个，建议切到「发展历程 › 骨架关系层」查看。</p>;
  }

  return (
    <div className="nf-surface-sub overflow-x-auto">
      <table className="w-full border-collapse text-2xs">
        <thead>
          <tr>
            <th className="sticky left-0 bg-card p-1.5 text-left font-medium text-muted-foreground">人物 \ 关联对象</th>
            {rows.objects.map((object) => (
              <th key={object} className="max-w-24 truncate bg-card p-1.5 text-left font-medium text-muted-foreground">{object}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.subjects.map((subject) => (
            <tr key={subject}>
              <th className="sticky left-0 max-w-24 truncate bg-card p-1.5 text-left font-medium">{subject}</th>
              {rows.objects.map((object) => {
                const value = rows.index.get(`${subject}\u0000${object}`);
                return (
                  <td key={object} className="border-t border-border/50 p-1.5">
                    {value ? <span className="inline-block max-w-24 truncate rounded bg-muted px-1.5 py-0.5">{value}</span> : <span className="text-muted-foreground/40">—</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 伏笔板：category=hook 的当前 open fact，按 object 分组。
 * 用 sourceChapter 判断「距今多久没推进」，达到本书节奏档案「伏笔逾期线」换算的章数自动标黄。
 */
function HookBoard({ bookId, facts, currentChapter, onOpenChapter }: { bookId: string; facts: EntityFact[]; currentChapter?: number; onOpenChapter?: (chapterNumber: number) => void }) {
  const { profile: pacingProfile } = usePacingProfile(bookId);
  const overdueChapters = foreshadowDebtThresholdsFromProfile(pacingProfile).overdueChapters;
  const hooks = useMemo(() => {
    const list = facts.filter((fact) => fact.category === "hook");
    return list.sort((a, b) => (a.sourceChapter ?? a.validFromChapter ?? 0) - (b.sourceChapter ?? b.validFromChapter ?? 0));
  }, [facts]);

  if (hooks.length === 0) {
    return <p className="text-xs text-muted-foreground">还没有伏笔事实，写完一章后会自动出现。</p>;
  }

  return (
    <div className="space-y-1.5" data-testid="narrative-memory-hook-board">
      {hooks.map((hook) => {
        const planted = hook.sourceChapter ?? hook.validFromChapter;
        const stale = currentChapter !== undefined && planted !== undefined && currentChapter - planted >= overdueChapters;
        return (
          <div key={hook.id} className={`flex items-center gap-2 p-2 ${stale ? "rounded-[var(--nf-sub-radius,var(--nf-control-radius))] border border-warning/60 bg-warning/10" : "nf-surface-sub"}`}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-2xs font-medium">{hook.object}</div>
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
                <span>{hook.subject} · {hook.predicate} · 埋于</span>
                <OpenSourceChapterButton chapterNumber={planted} onOpenChapter={onOpenChapter} />
                {!planted ? <span className="tabular-nums">第 — 章</span> : null}
                {typeof hook.confidence === "number" ? <span className="tabular-nums">· 置信 {hook.confidence.toFixed(2)}</span> : null}
              </div>
              {hook.evidenceText ? <div className="truncate text-2xs text-muted-foreground">{hook.evidenceText}</div> : null}
            </div>
            {stale ? (
              <span className="shrink-0 rounded bg-warning/20 px-1.5 py-0.5 text-2xs text-warning">
                超期未推进
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * 变迁史：某 slot 的完整变迁轨迹（含已关闭值），点击事实后按章节升序展示。
 * 复用后端 /facts/:id/history，作者能回溯「这条状态从第几章变成了什么」。
 */
function FactHistoryPanel({ bookId, fact, onClose, onOpenChapter }: { bookId: string; fact: EntityFact; onClose: () => void; onOpenChapter?: (chapterNumber: number) => void }) {
  const [items, setItems] = useState<EntityFact[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetchJson<{ items?: EntityFact[] }>(`/api/books/${encodeURIComponent(bookId)}/narrative-memory/facts/${encodeURIComponent(fact.id)}/history`)
      .then((payload) => { if (alive) setItems(payload.items ?? []); })
      .catch((cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : "加载变迁史失败"); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [bookId, fact.id]);

  return (
    <div className="nf-surface-sub p-2.5 space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-2xs font-medium">{fact.subject} / {fact.predicate} 变迁史</span>
        <button type="button" onClick={onClose} className="text-xs text-muted-foreground hover:text-foreground">收起</button>
      </div>
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : error ? <p className="text-xs text-destructive">{error}</p> : items.length === 0 ? <p className="text-xs text-muted-foreground">暂无变迁记录。</p> : (
        <div className="space-y-1">
          {items.map((item, index) => {
            const chapter = factSourceChapter(item);
            const closed = item.validUntilChapter !== undefined && item.validUntilChapter !== null;
            return (
              <div key={item.id ?? index} className="flex flex-wrap items-center gap-2 text-2xs tabular-nums">
                <OpenSourceChapterButton chapterNumber={chapter} onOpenChapter={onOpenChapter} />
                {!chapter ? <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">第 — 章</span> : null}
                <span>{item.object}</span>
                {typeof item.confidence === "number" ? <span className="text-2xs text-muted-foreground tabular-nums">置信 {item.confidence.toFixed(2)}</span> : null}
                {closed ? <span className="text-2xs text-muted-foreground tabular-nums">{item.sourceType === "manual" ? "已纠正" : "已关闭"} → 第 {item.validUntilChapter} 章</span> : <span className="text-2xs text-success">当前</span>}
                {item.evidenceText ? <span className="w-full text-2xs text-muted-foreground">{item.evidenceText}</span> : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 作者手动补录：新增事实 / 补记事件
//
// 章后结算会漏记、抽错，也常在一章改完后才发现某个变化没进记忆。此前面板只能纠错和
// 作废，不能补写，作者只能去开叙述者对话。这里给出两条最小直写通道：
//   - 新增事实 → narrative-fact-edits 的 createFact（manual 来源，享结算覆盖保护）；
//   - 补记事件 → POST …/narrative-memory/events（manual 来源，一律进待确认队列）。
// 两者都不自己拼请求语义，避免与散落的 fetch 漂移。
// ---------------------------------------------------------------------------

/** 事件类型的中文说法；与 NarrativeEventTypeSchema 的取值一一对应。 */
const NARRATIVE_EVENT_TYPE_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "character_state_changed", label: "角色状态变化" },
  { value: "relationship_changed", label: "关系变化" },
  { value: "location_changed", label: "位置变化" },
  { value: "hook_planted", label: "伏笔埋设" },
  { value: "hook_progressed", label: "伏笔推进" },
  { value: "hook_triggered", label: "伏笔触发" },
  { value: "hook_resolved", label: "伏笔回收" },
  { value: "world_fact_introduced", label: "世界设定" },
  { value: "timeline_advanced", label: "时间推进" },
];

interface MemoryNotice {
  readonly tone: "ok" | "error";
  readonly text: string;
}

function MemoryNoticeLine({ notice }: { notice: MemoryNotice | null }) {
  if (!notice) return null;
  return (
    <p
      role={notice.tone === "error" ? "alert" : "status"}
      className={`text-2xs ${notice.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
    >
      {notice.text}
    </p>
  );
}

const DEFAULT_FACT_CATEGORY = MEMORY_FACT_CATEGORY_OPTIONS[0]?.value ?? "state";

/** 手动新增一条叙事事实（折叠表单）。 */
function ManualFactForm({
  bookId,
  currentChapter,
  onCreated,
}: {
  bookId: string;
  currentChapter?: number;
  onCreated?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [predicate, setPredicate] = useState("");
  const [factObject, setFactObject] = useState("");
  const [category, setCategory] = useState(DEFAULT_FACT_CATEGORY);
  const [validFromChapter, setValidFromChapter] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);

  const submit = async () => {
    if (busy) return;
    if (!subject.trim() || !predicate.trim() || !factObject.trim()) {
      setNotice({ tone: "error", text: "主体、属性、值都必须填写。" });
      return;
    }
    const chapter = Number(validFromChapter);
    setBusy(true);
    setNotice(null);
    try {
      const result = await createFact(bookId, {
        subject: subject.trim(),
        predicate: predicate.trim(),
        object: factObject.trim(),
        category,
        ...(Number.isInteger(chapter) && chapter > 0
          ? { validFromChapter: chapter }
          : currentChapter && currentChapter > 0 ? { validFromChapter: currentChapter } : {}),
      });
      setNotice({ tone: "ok", text: result.summary ?? "已新增叙事事实。" });
      setSubject("");
      setPredicate("");
      setFactObject("");
      setValidFromChapter("");
      onCreated?.();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "新增事实失败。" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1.5" data-testid="memory-manual-fact">
      <button
        type="button"
        aria-expanded={open}
        data-testid="memory-manual-fact-toggle"
        onClick={() => setOpen((value) => !value)}
        className="rounded px-1.5 py-0.5 text-2xs text-primary hover:bg-muted"
      >
        {open ? "收起新增事实" : "新增事实"}
      </button>
      {open ? (
        <div className="space-y-1.5 rounded border border-primary/30 bg-primary/5 p-2" data-testid="memory-manual-fact-form">
          <div className="grid grid-cols-2 gap-1">
            <input
              value={subject}
              onChange={(event) => setSubject(event.currentTarget.value)}
              placeholder="主体（如：韩立）"
              aria-label="新事实主体"
              className="h-6 min-w-0 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <input
              value={predicate}
              onChange={(event) => setPredicate(event.currentTarget.value)}
              placeholder="属性（如：境界）"
              aria-label="新事实属性"
              className="h-6 min-w-0 rounded border border-border bg-background px-1.5 text-2xs"
            />
          </div>
          <input
            value={factObject}
            onChange={(event) => setFactObject(event.currentTarget.value)}
            placeholder="值（如：筑基初期）"
            aria-label="新事实的值"
            className="h-6 w-full rounded border border-border bg-background px-1.5 text-2xs"
          />
          <div className="flex flex-wrap items-center gap-1">
            <select
              value={category}
              onChange={(event) => setCategory(event.currentTarget.value)}
              aria-label="新事实类别"
              className="h-6 rounded border border-border bg-background px-1.5 text-2xs"
            >
              {MEMORY_FACT_CATEGORY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
            <input
              value={validFromChapter}
              onChange={(event) => setValidFromChapter(event.currentTarget.value)}
              type="number"
              min={1}
              placeholder={currentChapter && currentChapter > 0 ? `生效章（默认 ${currentChapter}）` : "生效章号（可选）"}
              aria-label="新事实生效章号"
              className="h-6 w-32 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <Button
              type="button"
              size="xs"
              className="h-6 gap-1 px-2 text-2xs"
              disabled={busy}
              onClick={() => void submit()}
              data-testid="memory-manual-fact-submit"
            >
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3" />}
              保存事实
            </Button>
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
              onClick={() => setOpen(false)}
            >
              取消
            </button>
          </div>
          <p className="text-2xs text-muted-foreground">
            新增的事实记为「作者手写」，章后重新结算不会覆盖它；同类属性被顶替的旧值会自动关闭。
          </p>
          <MemoryNoticeLine notice={notice} />
        </div>
      ) : null}
    </div>
  );
}

/** 手动补记一条叙事事件（折叠表单）。补记的事件进入待确认队列，不直接生效。 */
function ManualEventForm({
  bookId,
  currentChapter,
  onCreated,
}: {
  bookId: string;
  currentChapter?: number;
  onCreated?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [chapterValue, setChapterValue] = useState(currentChapter && currentChapter > 0 ? String(currentChapter) : "");
  const [eventType, setEventType] = useState(NARRATIVE_EVENT_TYPE_OPTIONS[0]!.value);
  const [subject, setSubject] = useState("");
  const [predicate, setPredicate] = useState("");
  const [eventObject, setEventObject] = useState("");
  const [evidence, setEvidence] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);

  const submit = async () => {
    if (busy) return;
    const chapter = Number(chapterValue);
    if (!Number.isInteger(chapter) || chapter <= 0) {
      setNotice({ tone: "error", text: "章号必须是正整数。" });
      return;
    }
    if (!subject.trim() || !predicate.trim() || !eventObject.trim() || !evidence.trim()) {
      setNotice({ tone: "error", text: "主体、谓词、客体与正文依据都必须填写。" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const result = await fetchJson<{ summary?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/events`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chapterNumber: chapter,
            eventType,
            subject: subject.trim(),
            predicate: predicate.trim(),
            object: eventObject.trim(),
            evidenceText: evidence.trim(),
            confidence: 1,
          }),
        },
      );
      setNotice({ tone: "ok", text: result?.summary ?? "已补记这条事件，等待你在待确认队列里裁决。" });
      setSubject("");
      setPredicate("");
      setEventObject("");
      setEvidence("");
      onCreated?.();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "补记事件失败。" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1.5" data-testid="memory-manual-event">
      <button
        type="button"
        aria-expanded={open}
        data-testid="memory-manual-event-toggle"
        onClick={() => setOpen((value) => !value)}
        className="rounded px-1.5 py-0.5 text-2xs text-primary hover:bg-muted"
      >
        {open ? "收起补记事件" : "补记事件"}
      </button>
      {open ? (
        <div className="space-y-1.5 rounded border border-primary/30 bg-primary/5 p-2" data-testid="memory-manual-event-form">
          <div className="flex flex-wrap items-center gap-1">
            <input
              value={chapterValue}
              onChange={(event) => setChapterValue(event.currentTarget.value)}
              type="number"
              min={1}
              placeholder="章号"
              aria-label="补记事件章号"
              className="h-6 w-20 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <select
              value={eventType}
              onChange={(event) => setEventType(event.currentTarget.value)}
              aria-label="补记事件类型"
              className="h-6 rounded border border-border bg-background px-1.5 text-2xs"
            >
              {NARRATIVE_EVENT_TYPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-3 gap-1">
            <input
              value={subject}
              onChange={(event) => setSubject(event.currentTarget.value)}
              placeholder="主体"
              aria-label="补记事件主体"
              className="h-6 min-w-0 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <input
              value={predicate}
              onChange={(event) => setPredicate(event.currentTarget.value)}
              placeholder="谓词"
              aria-label="补记事件谓词"
              className="h-6 min-w-0 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <input
              value={eventObject}
              onChange={(event) => setEventObject(event.currentTarget.value)}
              placeholder="客体"
              aria-label="补记事件客体"
              className="h-6 min-w-0 rounded border border-border bg-background px-1.5 text-2xs"
            />
          </div>
          <input
            value={evidence}
            onChange={(event) => setEvidence(event.currentTarget.value)}
            placeholder="正文依据摘录（必填，裁决时要能回查原文）"
            aria-label="补记事件正文依据"
            className="h-6 w-full rounded border border-border bg-background px-1.5 text-2xs"
          />
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              className="h-6 gap-1 px-2 text-2xs"
              disabled={busy}
              onClick={() => void submit()}
              data-testid="memory-manual-event-submit"
            >
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3" />}
              记入待确认
            </Button>
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
              onClick={() => setOpen(false)}
            >
              取消
            </button>
          </div>
          <MemoryNoticeLine notice={notice} />
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 待确认回收站（30 天）
//
// 丢弃是软删除：事件搬进回收站保留 30 天。此前界面上只有「刚丢弃」那一次的撤销入口，
// 刷新页面后就再也找不到回收站——作者会以为数据被删了。这里给出常驻入口，
// 支持单条与批量恢复，取数与恢复都复用 narrative-pending-events 的既有通道。
// ---------------------------------------------------------------------------

const TRASH_RETENTION_DAYS = 30;

function PendingTrashBin({ bookId, onRestored }: { bookId: string; onRestored?: () => void }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<TrashedPendingEvent[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const items = await fetchTrashedPendingEvents(bookId);
      setEntries(items);
      setSelected(new Set());
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "读取回收站失败。" });
    } finally {
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  const restore = async (eventIds: readonly string[]) => {
    if (eventIds.length === 0 || busyKey) return;
    setBusyKey(eventIds.length === 1 ? eventIds[0]! : "bulk");
    setNotice(null);
    try {
      const result = await restoreTrashedPendingEvents(bookId, eventIds);
      setNotice({ tone: "ok", text: result.summary ?? `已恢复 ${result.restored?.length ?? 0} 条丢弃记录。` });
      await load();
      onRestored?.();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "恢复失败。" });
    } finally {
      setBusyKey(null);
    }
  };

  const toggle = (eventId: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  };

  return (
    <div className="space-y-1.5" data-testid="memory-pending-trash">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          data-testid="memory-pending-trash-toggle"
          onClick={() => setOpen((value) => !value)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
          title={`丢弃的待确认事件会保留 ${TRASH_RETENTION_DAYS} 天，随时可以恢复`}
        >
          <Trash2 className="size-3" />
          回收站
          {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button>
        {open ? (
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="nf-surface-sub space-y-1.5 p-2" data-testid="memory-pending-trash-list">
          <p className="text-2xs text-muted-foreground tabular-nums">
            丢弃的草案在这里保留 {TRASH_RETENTION_DAYS} 天，恢复后会回到待确认队列。
          </p>
          {loading && entries.length === 0 ? (
            <p className="flex items-center gap-1 text-2xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" /> 正在读取回收站…
            </p>
          ) : entries.length === 0 ? (
            <p className="text-2xs text-muted-foreground">回收站是空的。</p>
          ) : (
            <>
              <ul className="space-y-1">
                {entries.map((entry, index) => {
                  const id = entry.id ?? `trash-${index}`;
                  const selectable = Boolean(entry.id);
                  return (
                    <li
                      key={id}
                      className="flex items-start gap-1.5 rounded-[var(--nf-control-radius,var(--radius-md))] bg-background/70 px-2 py-1 text-2xs"
                    >
                      {selectable ? (
                        <input
                          type="checkbox"
                          checked={selected.has(entry.id!)}
                          onChange={() => toggle(entry.id!)}
                          aria-label={`选择回收站事件 ${entry.entity ?? entry.subject ?? id}`}
                          className="mt-0.5 size-3.5 shrink-0 accent-primary"
                        />
                      ) : null}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-foreground">
                          {[entry.entity ?? entry.subject, entry.predicate, entry.object].filter(Boolean).join(" · ") || entry.eventType || "丢弃的记忆草案"}
                        </span>
                        <span className="mt-0.5 block text-muted-foreground tabular-nums">
                          {typeof entry.chapterNumber === "number" ? `第 ${entry.chapterNumber} 章 · ` : ""}
                          {entry.deletedAt ? `丢弃于 ${formatApprovalTime(entry.deletedAt)}` : "丢弃时间未知"}
                          {entry.deletedReason ? ` · ${entry.deletedReason}` : ""}
                        </span>
                      </span>
                      {entry.id ? (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void restore([entry.id!])}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                        >
                          {busyKey === entry.id ? <Loader2 className="size-2.5 animate-spin" /> : <Undo2 className="size-2.5" />}
                          恢复
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyKey !== null || selected.size === 0}
                  onClick={() => void restore([...selected])}
                  className="rounded border border-border px-2 py-0.5 text-2xs tabular-nums hover:bg-muted disabled:opacity-50"
                >
                  {busyKey === "bulk" ? "恢复中…" : `恢复选中 ${selected.size} 条`}
                </button>
                {selected.size > 0 ? (
                  <button
                    type="button"
                    onClick={() => setSelected(new Set())}
                    className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                  >
                    取消选择
                  </button>
                ) : null}
              </div>
            </>
          )}
          <MemoryNoticeLine notice={notice} />
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 卷 / 阶段摘要
//
// 卷摘要与全书梗概由模型从章摘要归纳，落盘为 needs-review；章摘要后来改过 → 过期。
// 数据结构里早有 freshness 与确认/回填接口，界面一直没有入口，作者只能看章摘要拼接。
// 这里给出列表 + 新鲜度 + 逐条确认 + 一键回填。
// ---------------------------------------------------------------------------

interface ArcSummaryView {
  readonly id: string;
  readonly kind: string;
  readonly segmentId: string;
  readonly segmentTitle: string;
  readonly chapterFrom: number;
  readonly chapterTo: number;
  readonly status: string;
  readonly fresh?: boolean;
  readonly content?: { readonly text?: string; readonly gist?: string };
}

interface ArcSummariesResponse {
  readonly ok?: boolean;
  readonly records?: readonly ArcSummaryView[];
  readonly summary?: string;
  readonly latestChapter?: number;
  readonly error?: string;
}

const ARC_SUMMARY_STATUS_LABELS: Record<string, string> = {
  "needs-review": "待确认",
  confirmed: "已确认",
  stale: "已过期",
};

function ArcSummaryCard({
  bookId,
  onOpenChapter,
}: {
  bookId: string;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [records, setRecords] = useState<readonly ArcSummaryView[]>([]);
  const [summaryText, setSummaryText] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);
  const base = `/api/books/${encodeURIComponent(bookId)}/narrative-memory`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const payload = await fetchJson<ArcSummariesResponse>(`${base}/arc-summaries`);
      setRecords(payload.records ?? []);
      setSummaryText(payload.summary ?? null);
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "读取卷摘要失败。" });
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  const confirm = async (record: ArcSummaryView) => {
    if (busyKey) return;
    setBusyKey(record.id);
    setNotice(null);
    try {
      const payload = await fetchJson<{ summary?: string }>(`${base}/arc-summaries/${encodeURIComponent(record.id)}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setNotice({ tone: "ok", text: payload?.summary ?? `已确认「${record.segmentTitle}」的摘要。` });
      await load();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "确认摘要失败。" });
    } finally {
      setBusyKey(null);
    }
  };

  const backfill = async () => {
    if (busyKey) return;
    setBusyKey("backfill");
    setNotice(null);
    try {
      const payload = await fetchJson<{ summary?: string }>(`${base}/arc-summaries/backfill`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setNotice({ tone: "ok", text: payload?.summary ?? "回填完成。" });
      await load();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "回填摘要失败。" });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-arc-summaries">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          data-testid="memory-arc-summaries-toggle"
          onClick={() => setOpen((value) => !value)}
          className="inline-flex items-center gap-1 text-xs font-semibold text-foreground"
        >
          {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
          卷 / 阶段摘要
        </button>
        <span className="text-2xs text-muted-foreground">模型据章摘要归纳 · 章摘要改过后过期</span>
      </div>
      {open ? (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 gap-1 px-2 text-2xs"
              disabled={busyKey !== null}
              onClick={() => void backfill()}
              data-testid="memory-arc-summaries-backfill"
            >
              {busyKey === "backfill" ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
              一键回填摘要
            </Button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void load()}
              className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {loading ? "刷新中…" : "刷新"}
            </button>
          </div>
          {summaryText ? <p className="text-2xs text-muted-foreground">{summaryText}</p> : null}
          {loading && records.length === 0 ? (
            <p className="flex items-center gap-1 text-2xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" /> 正在读取卷摘要…
            </p>
          ) : records.length === 0 ? (
            <p className="text-2xs text-muted-foreground">还没有卷摘要或全书梗概。点「一键回填摘要」按章摘要生成一轮。</p>
          ) : (
            <ul className="space-y-1">
              {records.map((record) => {
                const stale = record.fresh === false;
                return (
                  <li key={record.id} className="nf-surface-sub px-2 py-1.5 text-2xs space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{record.segmentTitle || record.segmentId}</span>
                      <Badge variant="outline" className="h-4 px-1 text-2xs">
                        {record.kind === "synopsis" ? "全书梗概" : "卷摘要"}
                      </Badge>
                      <Badge
                        variant="outline"
                        className={`h-4 px-1 text-2xs ${stale ? "border-warning/40 text-warning" : ""}`}
                      >
                        {stale ? "已过期" : (ARC_SUMMARY_STATUS_LABELS[record.status] ?? record.status)}
                      </Badge>
                      <span className="text-muted-foreground tabular-nums">
                        第 {record.chapterFrom}–{record.chapterTo} 章
                      </span>
                      {onOpenChapter ? (
                        <button
                          type="button"
                          onClick={() => onOpenChapter(record.chapterTo)}
                          className="text-primary hover:underline"
                          title={`打开第 ${record.chapterTo} 章`}
                        >
                          打开末章
                        </button>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="ml-auto h-5 px-1.5 text-2xs"
                        disabled={busyKey !== null || stale || record.status === "confirmed"}
                        title={stale ? "摘要按旧章摘要写的，先回填再确认" : undefined}
                        onClick={() => void confirm(record)}
                        data-testid={`memory-arc-summary-confirm-${record.id}`}
                      >
                        {busyKey === record.id ? <Loader2 className="size-2.5 animate-spin" /> : "确认摘要"}
                      </Button>
                    </div>
                    {record.content?.gist || record.content?.text ? (
                      <p className="line-clamp-2 text-muted-foreground">{record.content.gist ?? record.content.text}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          <MemoryNoticeLine notice={notice} />
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 记忆诊断与修复工具箱
//
// 记忆链路上的维护接口全部存在，但都散在叙述者工具与运维脚本里；作者遇到
// 「状态槽有重复当前值」「检索索引落后」「台账里躺着已删章节」时无从下手。
// 这里把只读诊断（过期事实）与 5 个幂等修复动作收到一处，每个动作如实回显服务端结果。
// ---------------------------------------------------------------------------

interface MaintenanceAction {
  readonly key: string;
  readonly label: string;
  readonly path: string;
  readonly hint: string;
}

const MAINTENANCE_ACTIONS: readonly MaintenanceAction[] = [
  { key: "state-slots", label: "整理重复状态", path: "state-slots/recompute", hint: "同一项设定同时挂着多个当前状态时，只留最新一条、关闭旧值" },
  { key: "causal-links", label: "补全伏笔因果线", path: "backfill-causal-links", hint: "为历史伏笔补上前因关联，脉络图才会连成线" },
  { key: "passages", label: "重建正文搜索索引", path: "chapter-passages/reindex", hint: "正文搜不到新改动或漏章节时点这里重扫" },
  { key: "ledger", label: "核对章后记账记录", path: "settlement-ledger/reconcile", hint: "清掉已删章节的残留记录，并把记录被清空的章标为需要重新记账" },
  { key: "entity-ids", label: "关联旧记录到角色卡", path: "backfill-entity-ids", hint: "把早期事件里的出场人物挂回对应的角色设定条目" },
  { key: "entity-embeddings", label: "补全相关联想索引", path: "backfill-entity-embeddings", hint: "为人物与设定补齐语义联想索引，写章时更准确带出相关资料" },
];

interface StaleFactView {
  readonly id?: string;
  readonly subject?: string;
  readonly predicate?: string;
  readonly object?: string;
  readonly staleness?: {
    readonly level?: string;
    readonly staleChapters?: number | null;
    readonly label?: string;
    readonly explanation?: { readonly whatHappened?: string; readonly whyItMatters?: string; readonly suggestedAction?: string };
  };
}

interface StaleFactsResponse {
  readonly staleCount?: number;
  readonly thresholdChapters?: number;
  readonly items?: readonly StaleFactView[];
  readonly summary?: string;
}

function MemoryMaintenanceCard({ bookId, currentChapter }: { bookId: string; currentChapter?: number }) {
  const [open, setOpen] = useState(false);
  const [chapterInput, setChapterInput] = useState(currentChapter && currentChapter > 0 ? String(currentChapter) : "");
  const [staleLoading, setStaleLoading] = useState(false);
  const [stale, setStale] = useState<StaleFactsResponse | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);
  const base = `/api/books/${encodeURIComponent(bookId)}/narrative-memory`;

  const loadStale = useCallback(async () => {
    const chapter = Number(chapterInput);
    const suffix = Number.isInteger(chapter) && chapter > 0 ? `?currentChapter=${chapter}` : "";
    setStaleLoading(true);
    try {
      setStale(await fetchJson<StaleFactsResponse>(`${base}/stale-facts${suffix}`));
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : "读取过期事实失败。" });
    } finally {
      setStaleLoading(false);
    }
  }, [base, chapterInput]);

  useEffect(() => {
    if (!open) return;
    void loadStale();
  }, [open, loadStale]);

  const run = async (action: MaintenanceAction) => {
    if (busyKey) return;
    setBusyKey(action.key);
    setNotice(null);
    try {
      const payload = await fetchJson<{ summary?: string }>(`${base}/${action.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setNotice({ tone: "ok", text: payload?.summary ?? `${action.label}已完成。` });
      await loadStale();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : `${action.label}失败。` });
    } finally {
      setBusyKey(null);
    }
  };

  const staleItems = stale?.items ?? [];

  return (
    <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-maintenance">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          data-testid="memory-maintenance-toggle"
          onClick={() => setOpen((value) => !value)}
          className="inline-flex items-center gap-1 text-xs font-semibold text-foreground"
        >
          {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
          <Wrench className="size-3 text-muted-foreground" />
          记忆维护与修复
        </button>
        <span className="text-2xs text-muted-foreground">检查过期状态 + 一键整理修复</span>
      </div>
      {open ? (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              value={chapterInput}
              onChange={(event) => setChapterInput(event.currentTarget.value)}
              type="number"
              min={0}
              placeholder="当前章号"
              aria-label="诊断用当前章号"
              className="h-6 w-24 rounded border border-border bg-background px-1.5 text-2xs"
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 gap-1 px-2 text-2xs"
              disabled={staleLoading}
              onClick={() => void loadStale()}
              data-testid="memory-maintenance-scan-stale"
            >
              {staleLoading ? <Loader2 className="size-3 animate-spin" /> : <Search className="size-3" />}
              扫描过期事实
            </Button>
            {typeof stale?.staleCount === "number" ? (
              <Badge variant="outline" className={`h-4 px-1.5 text-2xs tabular-nums ${stale.staleCount > 0 ? "border-warning/40 text-warning" : ""}`}>
                过期 {stale.staleCount}
              </Badge>
            ) : null}
          </div>
          {stale?.summary ? <p className="text-2xs text-muted-foreground">{stale.summary}</p> : null}
          {staleItems.length > 0 ? (
            <ul className="space-y-1" data-testid="memory-maintenance-stale-list">
              {staleItems.slice(0, 20).map((item, index) => (
                <li key={item.id ?? index} className="rounded border border-warning/30 bg-warning/5 px-2 py-1 text-2xs">
                  <span className="block truncate text-foreground">
                    {[item.subject, item.predicate, item.object].filter(Boolean).join(" · ") || "未命名状态"}
                  </span>
                  <span className="mt-0.5 block text-muted-foreground">
                    {item.staleness?.label ?? "可能已过时"}
                    {typeof item.staleness?.staleChapters === "number" ? ` · 已 ${item.staleness.staleChapters} 章未变动` : ""}
                  </span>
                  {item.staleness?.explanation?.suggestedAction ? (
                    <span className="mt-0.5 block text-muted-foreground">{item.staleness.explanation.suggestedAction}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="grid gap-1.5 border-t border-border/40 pt-2 sm:grid-cols-2">
            {MAINTENANCE_ACTIONS.map((action) => (
              <div key={action.key} className="flex items-start gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-6 shrink-0 gap-1 px-2 text-2xs"
                  disabled={busyKey !== null}
                  onClick={() => void run(action)}
                  data-testid={`memory-maintenance-${action.key}`}
                >
                  {busyKey === action.key ? <Loader2 className="size-3 animate-spin" /> : <Wrench className="size-3" />}
                  {action.label}
                </Button>
                <span className="pt-0.5 text-2xs text-muted-foreground">{action.hint}</span>
              </div>
            ))}
          </div>
          <MemoryNoticeLine notice={notice} />
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 已否决的 AI 建议（查看与一键撤销）
//
// 作者在对话或结算提醒里对 AI 说过「不要」的建议会记入否决记忆，
// 后续不再反复打扰；如果后来改变主意，在这里可随时撤回。
// ---------------------------------------------------------------------------

type RejectedSuggestionFilter = "all" | RejectedSuggestionKind;

const REJECTED_SUGGESTION_FILTERS: readonly {
  readonly value: RejectedSuggestionFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "全部" },
  { value: "foreshadow-suggestion", label: "伏笔建议" },
  { value: "story-decision", label: "故事走向" },
  { value: "writing-suggestion", label: "写作建议" },
] as const;

const REJECTED_SUGGESTION_KIND_LABELS: Readonly<Record<RejectedSuggestionKind, string>> = {
  "foreshadow-suggestion": "伏笔建议",
  "story-decision": "故事走向",
  "writing-suggestion": "写作建议",
};

function rejectedSuggestionKindLabel(kind: RejectedSuggestionKind | string): string {
  return (REJECTED_SUGGESTION_KIND_LABELS as Record<string, string>)[kind] ?? "其他建议";
}

function RejectedSuggestionsSection({
  items,
  loading = false,
  unavailable = false,
  loadNotice = null,
  onReload,
  onRevoke,
  onOpenChapter,
}: {
  items: readonly RejectedSuggestionItem[];
  loading?: boolean;
  unavailable?: boolean;
  loadNotice?: string | null;
  onReload?: () => void;
  onRevoke?: (item: RejectedSuggestionItem) => Promise<{ ok?: boolean; summary?: string } | void>;
  onOpenChapter?: (chapterNumber: number) => void;
}) {
  const [kindFilter, setKindFilter] = useState<RejectedSuggestionFilter>("all");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<MemoryNotice | null>(null);

  const counts = useMemo(() => {
    const map = new Map<RejectedSuggestionFilter, number>();
    map.set("all", items.length);
    map.set("foreshadow-suggestion", 0);
    map.set("story-decision", 0);
    map.set("writing-suggestion", 0);
    for (const item of items) {
      map.set(item.kind, (map.get(item.kind) ?? 0) + 1);
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(
    () => (kindFilter === "all" ? items : items.filter((item) => item.kind === kindFilter)),
    [items, kindFilter],
  );

  const confirmRevoke = async (item: RejectedSuggestionItem) => {
    if (!onRevoke || revokingId) return;
    setRevokingId(item.id);
    setNotice(null);
    try {
      const result = await onRevoke(item);
      setConfirmingId(null);
      setNotice({
        tone: "ok",
        text: result?.summary ?? "已撤销这条否决，AI 后续可以再次向你提出类似建议。",
      });
    } catch (cause) {
      setNotice({
        tone: "error",
        text: cause instanceof Error ? cause.message : "撤销否决失败，请稍后重试。",
      });
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <section
      className="nf-surface-card space-y-2.5 p-3"
      data-testid="narrative-memory-rejected-suggestions"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Ban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground tabular-nums">
            已否决的 AI 建议 ({items.length})
          </h3>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-muted-foreground">说过「不要」的建议不会反复打扰</span>
          {onReload ? (
            <button
              type="button"
              disabled={loading}
              onClick={onReload}
              className="inline-flex min-h-8 items-center gap-1 rounded px-2 text-2xs text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground disabled:opacity-50"
              aria-label="刷新已否决的 AI 建议"
            >
              {loading ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : <RefreshCw className="size-3" />}
              <span>{loading ? "读取中…" : "刷新"}</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* 分类筛选胶囊：热区 ≥ 32px，支持左右方向键切换 */}
      <div
        className="flex flex-wrap items-center gap-1"
        role="tablist"
        aria-label="已否决建议分类筛选"
      >
        {REJECTED_SUGGESTION_FILTERS.map((filter, index) => {
          const count = counts.get(filter.value) ?? 0;
          const active = kindFilter === filter.value;
          const dimmed = filter.value !== "all" && count === 0;
          return (
            <button
              key={filter.value}
              type="button"
              role="tab"
              tabIndex={active ? 0 : -1}
              aria-selected={active}
              data-testid={`memory-rejected-filter-${filter.value}`}
              onClick={() => setKindFilter(filter.value)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const nextIndex = (index + (event.key === "ArrowRight" ? 1 : REJECTED_SUGGESTION_FILTERS.length - 1)) % REJECTED_SUGGESTION_FILTERS.length;
                const nextFilter = REJECTED_SUGGESTION_FILTERS[nextIndex]!;
                setKindFilter(nextFilter.value);
                const list = event.currentTarget.closest("[role='tablist']");
                const tabs = list ? Array.from(list.querySelectorAll<HTMLElement>("[role='tab']")) : [];
                tabs[nextIndex]?.focus();
              }}
              className={`nf-tab-pill nf-card-transition inline-flex min-h-8 items-center gap-1 px-2.5 py-1 text-2xs motion-reduce:transition-none ${
                active
                  ? "bg-primary/14 font-medium text-primary shadow-2xs"
                  : dimmed
                    ? "bg-transparent text-muted-foreground/50 hover:text-muted-foreground"
                    : "nf-surface-sub text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              <span>{filter.label}</span>
              <span className="tabular-nums opacity-85">{count}</span>
            </button>
          );
        })}
      </div>

      {unavailable ? (
        <div
          className="nf-surface-sub p-2.5 text-2xs text-muted-foreground"
          role="status"
          data-testid="memory-rejected-unavailable"
        >
          {loadNotice ?? "当前服务暂未开启「已否决建议」记录查询，不影响其他章后事实功能。"}
        </div>
      ) : loading && items.length === 0 ? (
        <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
          <span>正在读取已否决的建议…</span>
        </p>
      ) : items.length === 0 ? (
        <p className="nf-surface-sub p-2.5 text-2xs leading-relaxed text-muted-foreground" data-testid="memory-rejected-empty">
          你对 AI 说过「不要」的建议会记在这里，之后不会反复打扰你；反悔了可随时撤回。
        </p>
      ) : filteredItems.length === 0 ? (
        <p className="text-2xs text-muted-foreground" data-testid="memory-rejected-filter-empty">
          当前分类下暂无已否决的建议。
        </p>
      ) : (
        <ul className="space-y-1.5" data-testid="memory-rejected-list">
          {filteredItems.map((item) => {
            const isConfirming = confirmingId === item.id;
            const isRevoking = revokingId === item.id;
            return (
              <li
                key={item.id}
                data-testid={`memory-rejected-item-${item.id}`}
                className="nf-surface-sub space-y-1.5 p-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="h-5 px-1.5 text-2xs font-normal">
                        {rejectedSuggestionKindLabel(item.kind)}
                      </Badge>
                      {typeof item.chapterNumber === "number" && item.chapterNumber > 0 ? (
                        <OpenSourceChapterButton chapterNumber={item.chapterNumber} onOpenChapter={onOpenChapter} />
                      ) : null}
                      <span className="text-2xs text-muted-foreground tabular-nums">
                        {formatApprovalTime(item.createdAt)}
                      </span>
                    </div>
                    <p className="break-words text-xs leading-relaxed text-foreground">
                      {item.text || item.key}
                    </p>
                  </div>

                  {onRevoke && !isConfirming ? (
                    <button
                      type="button"
                      disabled={revokingId !== null}
                      data-testid={`memory-rejected-revoke-${item.id}`}
                      onClick={() => {
                        setNotice(null);
                        setConfirmingId(item.id);
                      }}
                      className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md border border-border bg-background/80 px-2.5 text-2xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted disabled:opacity-50"
                    >
                      <Undo2 className="size-3" aria-hidden="true" />
                      <span>撤销否决</span>
                    </button>
                  ) : null}
                </div>

                {onRevoke && isConfirming ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/8 px-2.5 py-1.5"
                    data-testid={`memory-rejected-confirm-${item.id}`}
                  >
                    <span className="text-2xs text-foreground/90">
                      撤回后，AI 下次遇到相似剧情可再次提出这条建议。
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isRevoking}
                        data-testid={`memory-rejected-confirm-cancel-${item.id}`}
                        onClick={() => setConfirmingId(null)}
                        className="inline-flex min-h-8 items-center rounded-md border border-border bg-background px-2.5 text-2xs text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground disabled:opacity-50"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={isRevoking}
                        data-testid={`memory-rejected-confirm-submit-${item.id}`}
                        onClick={() => void confirmRevoke(item)}
                        className="inline-flex min-h-8 items-center gap-1 rounded-md bg-primary px-2.5 text-2xs font-medium text-primary-foreground transition-colors motion-reduce:transition-none hover:bg-primary/90 disabled:opacity-50"
                      >
                        {isRevoking ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : null}
                        <span>{isRevoking ? "撤销中…" : "确认撤销"}</span>
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {loadNotice && !unavailable ? (
        <p role="alert" className="text-2xs text-destructive">
          {loadNotice}
        </p>
      ) : null}
      <MemoryNoticeLine notice={notice} />
    </section>
  );
}

export function NarrativeMemoryPanel({ bookId, memoryNodes, selectedNodeId, currentChapter, onOpen, onAction, onOpenEntityDetail, onOpenDevelopmentTimeline, onOpenChapter }: NarrativeMemoryPanelProps) {
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSummary | null>(null);
  const [events, setEvents] = useState<PendingEvent[]>([]);
  const [historyEvents, setHistoryEvents] = useState<MemoryEntry[]>([]);
  const [lineApprovals, setLineApprovals] = useState<readonly NarrativeLineApproval[]>([]);
  const [stateFacts, setStateFacts] = useState<MemoryEntry[]>([]);
  const [entityGroups, setEntityGroups] = useState<EntityFactsGroup[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<MemoryEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [factEditingId, setFactEditingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [factEditError, setFactEditError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [empty, setEmpty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 真分页状态：结算历史 / 审批台账 / 搜索各自维护 offset 与「还有更多」。
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [approvalsOffset, setApprovalsOffset] = useState(0);
  const [approvalsHasMore, setApprovalsHasMore] = useState(false);
  const [approvalsLoadingMore, setApprovalsLoadingMore] = useState(false);
  const [searchOffset, setSearchOffset] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [rejectedSuggestions, setRejectedSuggestions] = useState<readonly RejectedSuggestionItem[]>([]);
  const [rejectedSuggestionsLoading, setRejectedSuggestionsLoading] = useState(false);
  const [rejectedSuggestionsUnavailable, setRejectedSuggestionsUnavailable] = useState(false);
  const [rejectedSuggestionsNotice, setRejectedSuggestionsNotice] = useState<string | null>(null);
  // load 与 search 各用各的 generation 计数器。共用一个计数器时，搜索提交会自增
  // generation，使仍在途的 load 守卫失效（结果丢弃），finally 里的条件清锁也会跟着
  // 失效 —— setLoading(false) 被跳过，面板永久卡在「加载中」。拆开之后两条链路互不
  // 干扰，各自只取消「自己上一代」的请求。
  const loadGenerationRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const rejectionsGenerationRef = useRef(0);
  useEffect(() => () => {
    loadGenerationRef.current += 1;
    searchGenerationRef.current += 1;
    rejectionsGenerationRef.current += 1;
  }, []);

  const loadRejections = useCallback(async () => {
    const generation = ++rejectionsGenerationRef.current;
    setRejectedSuggestionsLoading(true);
    setRejectedSuggestionsNotice(null);
    try {
      const payload = await fetchJson<RejectedSuggestionsResponse>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/rejections`,
      );
      if (generation !== rejectionsGenerationRef.current) return;
      setRejectedSuggestionsUnavailable(false);
      setRejectedSuggestions(Array.isArray(payload?.items) ? payload.items : []);
    } catch (cause) {
      if (generation !== rejectionsGenerationRef.current) return;
      if (cause instanceof ApiRequestError && (cause.status === 404 || cause.status === 501)) {
        setRejectedSuggestionsUnavailable(true);
        setRejectedSuggestions([]);
        setRejectedSuggestionsNotice("当前服务暂未开启「已否决建议」查询接口，不影响其他章后事实功能。");
      } else {
        setRejectedSuggestionsUnavailable(false);
        setRejectedSuggestionsNotice(cause instanceof Error ? cause.message : "读取已否决的 AI 建议失败。");
      }
    } finally {
      setRejectedSuggestionsLoading(false);
    }
  }, [bookId]);

  const revokeRejectedSuggestion = useCallback(async (item: RejectedSuggestionItem) => {
    const payload = await fetchJson<DeleteRejectedSuggestionResponse>(
      `/api/books/${encodeURIComponent(bookId)}/narrative-memory/rejections/${encodeURIComponent(item.id)}`,
      { method: "DELETE" },
    );
    if (payload && payload.ok === false) {
      throw new Error(payload.summary ?? "撤销否决失败，请稍后重试。");
    }
    setRejectedSuggestions((previous) => previous.filter((row) => row.id !== item.id));
    return payload;
  }, [bookId]);

  const load = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    setLoading(true);
    setError(null);
    setActionError(null);
    try {
      const base = `/api/books/${encodeURIComponent(bookId)}/narrative-memory`;
      // 404 语义是「还没有数据」而非错误；其余失败按原语义抛出或降级为空列表。
      const tolerate404 = <T,>(request: Promise<T>): Promise<T | null> =>
        request.catch((cause: unknown) => {
          if (cause instanceof ApiRequestError && cause.status === 404) return null;
          throw cause;
        });
      const [diag, eventsPayload, statsPayload, historyPayload, factsPayload, entityGroupsPayload] = await Promise.all([
        tolerate404(fetchJson<DiagnosticsResponse>(`${base}/diagnostics/latest`)),
        fetchJson<{ events?: PendingEvent[] }>(`${base}/events/pending`),
        tolerate404(fetchJson<MemoryStatsResponse>(`${base}/stats`)),
        fetchJson<MemoryListResponse>(`${base}/list?kind=event&limit=${HISTORY_PAGE_SIZE}`).catch(() => null),
        // Story status intentionally reads the same current ledger as memory.read,
        // rather than the historical fact administration list.
        // 不传 limit：让服务端按本书 ledger.currentViewLimit 配置取数。
        fetchJson<CurrentLedgerResponse>(`${base}/current`).catch(() => null),
        fetchFactsByEntity(bookId).catch(() => []),
      ]);
      if (generation !== loadGenerationRef.current) return;

      const nextDiagnostics = diag?.summary ?? null;
      setDiagnostics(nextDiagnostics);

      const nextEvents = eventsPayload.events ?? [];
      setEvents(nextEvents);

      const nextStats = statsPayload?.stats ?? null;
      setStats(nextStats);

      const rawHistory = historyPayload?.entries ?? [];
      const nextHistory = rawHistory
        .filter((entry) => entry.status === "applied" || entry.status === "rejected");
      setHistoryEvents(nextHistory);
      setHistoryOffset(rawHistory.length);
      setHistoryHasMore(rawHistory.length >= HISTORY_PAGE_SIZE);

      const nextFacts = factsPayload?.items ?? factsPayload?.facts ?? [];
      setStateFacts(nextFacts);
      setEntityGroups(entityGroupsPayload);

      // 审批台账是附加视图：读不到不应让整个叙事记忆面板报错。
      const nextApprovals = await fetchNarrativeLineApprovals(bookId, { limit: APPROVALS_PAGE_SIZE }).catch(() => []);
      if (generation !== loadGenerationRef.current) return;
      setLineApprovals(nextApprovals);
      setApprovalsOffset(nextApprovals.length);
      setApprovalsHasMore(nextApprovals.length >= APPROVALS_PAGE_SIZE);

      setEmpty(
        nextEvents.length === 0
        && nextHistory.length === 0
        && nextFacts.length === 0
        && nextApprovals.length === 0
        && !nextDiagnostics
        && (nextStats?.total ?? 0) === 0,
      );
    } catch (cause) {
      if (generation !== loadGenerationRef.current) return;
      setError(cause instanceof Error ? cause.message : "加载叙事记忆失败");
    } finally {
      // 无条件清锁：load 结束（成功/失败/被新一代取代）都必须退出「加载中」。
      // 被取代时结果已被守卫丢弃，这里只负责不留下转圈；若在 finally 里再守
      // generation，被取代的那一代会漏掉清锁，loading 卡死。
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadRejections();
  }, [loadRejections]);

  /** 结算历史追加式分页：offset 递增，追加而非替换。 */
  const loadMoreHistory = useCallback(async () => {
    if (historyLoadingMore) return;
    setHistoryLoadingMore(true);
    try {
      const payload = await fetchJson<MemoryListResponse>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/list?kind=event&limit=${HISTORY_PAGE_SIZE}&offset=${historyOffset}`,
      );
      const raw = payload.entries ?? [];
      const more = raw.filter((entry) => entry.status === "applied" || entry.status === "rejected");
      setHistoryEvents((previous) => [...previous, ...more]);
      setHistoryOffset((previous) => previous + raw.length);
      setHistoryHasMore(raw.length >= HISTORY_PAGE_SIZE);
    } catch {
      // 加载更多失败不破坏已有列表；下次点击重试。
    } finally {
      setHistoryLoadingMore(false);
    }
  }, [bookId, historyOffset, historyLoadingMore]);

  /** 审批台账追加式分页。 */
  const loadMoreApprovals = useCallback(async () => {
    if (approvalsLoadingMore) return;
    setApprovalsLoadingMore(true);
    try {
      const more = await fetchNarrativeLineApprovals(bookId, {
        limit: APPROVALS_PAGE_SIZE,
        offset: approvalsOffset,
      });
      setLineApprovals((previous) => [...previous, ...more]);
      setApprovalsOffset((previous) => previous + more.length);
      setApprovalsHasMore(more.length >= APPROVALS_PAGE_SIZE);
    } catch {
      // 加载更多失败不破坏已有列表；下次点击重试。
    } finally {
      setApprovalsLoadingMore(false);
    }
  }, [bookId, approvalsOffset, approvalsLoadingMore]);

  const search = useCallback(async (query: string) => {
    const normalized = query.trim();
    setSearchQuery(normalized);
    setSearchOffset(0);
    setSearchHasMore(false);
    if (!normalized) {
      setSearchResults([]);
      return;
    }
    // 搜索链路用独立的 searchGenerationRef：自增只取消上一代搜索/搜索分页，
    // 不会波及在途的 load（反之亦然）。
    const generation = ++searchGenerationRef.current;
    setSearchLoading(true);
    try {
      const payload = await fetchJson<MemorySearchResponse>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/search?q=${encodeURIComponent(normalized)}&limit=${SEARCH_PAGE_SIZE}`,
      );
      if (generation !== searchGenerationRef.current) return;
      setSearchResults(payload.entries ?? []);
      setSearchOffset((payload.entries ?? []).length);
      setSearchHasMore((payload.entries ?? []).length >= SEARCH_PAGE_SIZE);
    } catch {
      if (generation === searchGenerationRef.current) setSearchResults([]);
    } finally {
      if (generation === searchGenerationRef.current) setSearchLoading(false);
    }
  }, [bookId]);

  /** 搜索结果追加式分页。 */
  const loadMoreSearch = useCallback(async () => {
    if (!searchQuery.trim() || searchLoading) return;
    const generation = ++searchGenerationRef.current;
    setSearchLoading(true);
    try {
      const payload = await fetchJson<MemorySearchResponse>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/search?q=${encodeURIComponent(searchQuery)}&limit=${SEARCH_PAGE_SIZE}&offset=${searchOffset}`,
      );
      if (generation !== searchGenerationRef.current) return;
      setSearchResults((previous) => [...previous, ...(payload.entries ?? [])]);
      setSearchOffset((previous) => previous + (payload.entries ?? []).length);
      setSearchHasMore((payload.entries ?? []).length >= SEARCH_PAGE_SIZE);
    } catch {
      // 加载更多失败保留已有结果；下次点击重试。
    } finally {
      if (generation === searchGenerationRef.current) setSearchLoading(false);
    }
  }, [bookId, searchQuery, searchOffset, searchLoading]);

  const mutateEvent = useCallback(async (event: PendingEvent, action: "approve" | "reject", edit?: PendingEventEdit) => {
    if (!event.id) return;
    setActionLoadingId(event.id);
    setActionError(null);
    try {
      await mutatePendingEventRequest(bookId, event.id, action, { edit });
      await load();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "事件操作失败");
    } finally {
      setActionLoadingId(null);
    }
  }, [bookId, load]);

  const correctFactRow = useCallback(async (fact: EntityFact, newObject: string) => {
    setFactEditingId(fact.id);
    setFactEditError(null);
    try {
      await correctFact(bookId, fact.id, { object: newObject, reason: "工作台纠正" });
      await load();
    } catch (cause) {
      setFactEditError(cause instanceof Error ? cause.message : "纠正失败");
    } finally {
      setFactEditingId(null);
    }
  }, [bookId, load]);

  const retireFactRow = useCallback(async (fact: EntityFact) => {
    setFactEditingId(fact.id);
    setFactEditError(null);
    try {
      await retireFact(bookId, fact.id, { reason: "工作台作废" });
      await load();
    } catch (cause) {
      setFactEditError(cause instanceof Error ? cause.message : "作废失败");
    } finally {
      setFactEditingId(null);
    }
  }, [bookId, load]);

  const openSearchEntry = useCallback(async (entry: MemoryEntry) => {
    let detailed = entry;
    let detailError: string | undefined;
    try {
      const payload = await fetchJson<{ entry?: MemoryEntry }>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/entries/${encodeURIComponent(entry.kind)}/${encodeURIComponent(entry.id)}`,
      );
      if (payload.entry) detailed = { ...entry, ...payload.entry, kind: entry.kind, id: entry.id };
    } catch (cause) {
      detailError = cause instanceof Error ? cause.message : "详情请求失败";
    }

    onOpen?.({
      id: `memory-${detailed.kind}:${detailed.id}`,
      kind: "file",
      title: entryTitle(detailed),
      content: detailed.summary ?? entryPredicateText(detailed),
      capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
      metadata: {
        ...detailed,
        isNarrativeMemoryEntry: true,
        entryKind: detailed.kind,
        entryId: detailed.id,
        displayCategory: entryCategory(detailed),
        ...(detailError ? { detailError } : {}),
      },
    });
  }, [bookId, onOpen]);

  // 批量批准/丢弃：成功后刷新整队列（Shell 负责清空选择集）。
  const bulkApprove = useCallback(async (eventIds: readonly string[]) => {
    await bulkMutatePendingEvents(bookId, "approve", eventIds, { reason: "工作台批量批准" });
    await load();
  }, [bookId, load]);

  const bulkDelete = useCallback(async (eventIds: readonly string[]) => {
    await bulkMutatePendingEvents(bookId, "delete", eventIds, { reason: "工作台批量丢弃" });
    await load();
  }, [bookId, load]);

  const restoreTrashed = useCallback(async (eventIds: readonly string[]) => {
    // 返回逐项结果而不是丢弃：撤销可能只成功一部分，调用方要能如实报告（D5）。
    const result = await restoreTrashedPendingEvents(bookId, eventIds);
    await load();
    return {
      restored: result.restored ?? [],
      skipped: result.skipped ?? [],
      missing: result.missing ?? [],
    };
  }, [bookId, load]);

  return (
    <NarrativeMemoryPanelShell
      bookId={bookId}
      diagnostics={diagnostics}
      events={events}
      historyEvents={historyEvents}
      lineApprovals={lineApprovals}
      stateFacts={stateFacts}
      entityGroups={entityGroups}
      stats={stats}
      searchResults={searchResults}
      searchQuery={searchQuery}
      searchLoading={searchLoading}
      actionLoadingId={actionLoadingId}
      factEditingId={factEditingId}
      actionError={actionError}
      factEditError={factEditError}
      loading={loading}
      empty={empty}
      error={error}
      memoryNodes={memoryNodes}
      selectedNodeId={selectedNodeId}
      currentChapter={currentChapter}
      onOpen={onOpen}
      onAction={onAction}
      onSearch={(query) => void search(query)}
      onApprove={(event, edit) => void mutateEvent(event, "approve", edit)}
      onReject={(event) => void mutateEvent(event, "reject")}
      onBulkApprove={bulkApprove}
      onBulkDelete={bulkDelete}
      onRestoreTrashed={restoreTrashed}
      onRefresh={() => {
        void load();
        void loadRejections();
      }}
      onSearchEntryOpen={openSearchEntry}
      onOpenEntityDetail={onOpenEntityDetail}
      onOpenDevelopmentTimeline={onOpenDevelopmentTimeline}
      onOpenChapter={onOpenChapter}
      onCorrectFact={(fact, newObject) => void correctFactRow(fact, newObject)}
      onRetireFact={(fact) => void retireFactRow(fact)}
      historyHasMore={historyHasMore}
      historyLoadingMore={historyLoadingMore}
      onLoadMoreHistory={() => void loadMoreHistory()}
      approvalsHasMore={approvalsHasMore}
      approvalsLoadingMore={approvalsLoadingMore}
      onLoadMoreApprovals={() => void loadMoreApprovals()}
      searchHasMore={searchHasMore}
      onLoadMoreSearch={() => void loadMoreSearch()}
      rejectedSuggestions={rejectedSuggestions}
      rejectedSuggestionsLoading={rejectedSuggestionsLoading}
      rejectedSuggestionsUnavailable={rejectedSuggestionsUnavailable}
      rejectedSuggestionsNotice={rejectedSuggestionsNotice}
      onReloadRejectedSuggestions={() => void loadRejections()}
      onRevokeRejectedSuggestion={revokeRejectedSuggestion}
    />
  );
}

export function NarrativeMemoryPanelShell({
  bookId,
  diagnostics,
  events,
  historyEvents = [],
  lineApprovals = [],
  stateFacts = [],
  entityGroups = [],
  stats,
  searchResults = [],
  searchQuery = "",
  searchLoading,
  actionLoadingId,
  factEditingId,
  actionError,
  factEditError,
  loading,
  empty,
  error,
  memoryNodes = [],
  selectedNodeId = null,
  currentChapter,
  onOpen,
  onSearch,
  onApprove,
  onReject,
  onBulkApprove,
  onBulkDelete,
  onRestoreTrashed,
  onRefresh,
  onSearchEntryOpen,
  onOpenEntityDetail,
  onCorrectFact,
  onRetireFact,
  onOpenDevelopmentTimeline,
  onOpenChapter,
  historyHasMore = false,
  historyLoadingMore = false,
  onLoadMoreHistory,
  approvalsHasMore = false,
  approvalsLoadingMore = false,
  onLoadMoreApprovals,
  searchHasMore = false,
  onLoadMoreSearch,
  rejectedSuggestions = [],
  rejectedSuggestionsLoading = false,
  rejectedSuggestionsUnavailable = false,
  rejectedSuggestionsNotice = null,
  onReloadRejectedSuggestions,
  onRevokeRejectedSuggestion,
}: NarrativeMemoryPanelShellProps) {
  const [queryInput, setQueryInput] = useState(searchQuery);
  const [pendingOpen, setPendingOpen] = useState(false);

  // 待确认队列多维筛选状态：语义类别 + 来源章节 + 风险等级 + 置信度 + 按章分组开关 + 多选。
  const [semanticFilter, setSemanticFilter] = useState<PendingSemanticCategory>("all");
  const [chapterFilter, setChapterFilter] = useState<number | "all">("all");
  const [riskFilter, setRiskFilter] = useState<PendingRiskFilter>("all");
  const [groupByChapter, setGroupByChapter] = useState(false);
  const [collapsedPendingChapters, setCollapsedPendingChapters] = useState<Set<string>>(() => new Set());
  const [confidenceFilter, setConfidenceFilter] = useState<PendingConfidenceFilter>("all");
  const [selectedEventIds, setSelectedEventIds] = useState<Set<string>>(new Set());
  const [bulkLoading, setBulkLoading] = useState<"approve" | "delete" | "restore" | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  // 批量丢弃的二次确认：不用原生 confirm（样式脱节、EXE 里表现不一致），
  // 就地变成「确认丢弃 N 条」+「取消」两步。
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // 刚丢弃的一批：留在原位给一个「撤销」，避免作者误点后要去别处找。
  const [lastDiscarded, setLastDiscarded] = useState<readonly string[]>([]);

  const highRiskEvents = events.filter((event) => event.risk === "high");
  const otherPending = events.filter((event) => event.risk !== "high");
  const allEntityFacts = useMemo(() => entityGroups.flatMap((group) => group.facts), [entityGroups]);
  const hookFacts = useMemo(() => stateFacts.filter((fact) => entryCategory(fact) === "hook"), [stateFacts]);
  const hookHistory = useMemo(() => historyEvents.filter((entry) => entryCategory(entry) === "hook"), [historyEvents]);

  // 语义类别计数（基于全量 events，让作者一眼看清每类有几条未确认）
  const semanticCategoryCounts = useMemo(() => {
    const counts = new Map<PendingSemanticCategory, number>();
    counts.set("all", events.length);
    for (const cat of PENDING_SEMANTIC_CATEGORIES) {
      if (cat.value !== "all") counts.set(cat.value, 0);
    }
    for (const event of events) {
      const bucket = classifyPendingEventSemantic(event);
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    return counts;
  }, [events]);

  // 可选来源章节列表（升序 + 每章计数）
  const pendingChapterOptions = useMemo(() => {
    const counts = new Map<number, number>();
    for (const event of events) {
      if (typeof event.chapterNumber === "number" && Number.isFinite(event.chapterNumber) && event.chapterNumber > 0) {
        counts.set(event.chapterNumber, (counts.get(event.chapterNumber) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([chapter, count]) => ({ chapter, count }));
  }, [events]);

  const hasActivePendingFilter =
    semanticFilter !== "all" || chapterFilter !== "all" || riskFilter !== "all" || confidenceFilter !== "all";

  // 待确认队列：语义类别 + 来源章节 + 风险等级 + 置信度筛选；高风险靠前、同风险按低置信靠前排序。
  const selectableEvents = useMemo(() => {
    const riskRank = (risk?: string): number => {
      if (risk === "high") return 0;
      if (risk === "medium") return 1;
      if (risk === "low") return 2;
      return 3;
    };
    const byPriority = (a: PendingEvent, b: PendingEvent) => {
      const rDiff = riskRank(a.risk) - riskRank(b.risk);
      if (rDiff !== 0) return rDiff;
      if (a.confidence === undefined && b.confidence === undefined) return 0;
      if (a.confidence === undefined) return 1;
      if (b.confidence === undefined) return -1;
      return a.confidence - b.confidence;
    };
    const confidencePredicate: Record<Exclude<PendingConfidenceFilter, "all">, (event: PendingEvent) => boolean> = {
      low: (event) => event.confidence !== undefined && event.confidence < 0.6,
      medium: (event) => event.confidence !== undefined && event.confidence >= 0.6 && event.confidence < 0.75,
      high: (event) => event.confidence !== undefined && event.confidence >= 0.75,
    };
    return events
      .filter((event) => (semanticFilter === "all" ? true : classifyPendingEventSemantic(event) === semanticFilter))
      .filter((event) => (chapterFilter === "all" ? true : event.chapterNumber === chapterFilter))
      .filter((event) => (riskFilter === "all" ? true : event.risk === riskFilter))
      .filter((event) => (confidenceFilter === "all" ? true : confidencePredicate[confidenceFilter](event)))
      .sort(byPriority);
  }, [events, semanticFilter, chapterFilter, riskFilter, confidenceFilter]);

  const selectableIds = useMemo(() => new Set(selectableEvents.map((event) => event.id).filter((id): id is string => Boolean(id))), [selectableEvents]);
  const allSelected = selectableIds.size > 0 && [...selectableIds].every((id) => selectedEventIds.has(id));
  const pendingToShow = pendingOpen || hasActivePendingFilter || groupByChapter
    ? selectableEvents
    : (highRiskEvents.length > 0 ? highRiskEvents : selectableEvents.slice(0, 5));

  const pendingChapterBuckets = useMemo(() => {
    if (!groupByChapter) return [];
    const buckets = new Map<string, { id: string; label: string; chapter?: number; items: PendingEvent[] }>();
    const orderedKeys: string[] = [];
    const sorted = [...pendingToShow].sort((a, b) => (a.chapterNumber ?? 999999) - (b.chapterNumber ?? 999999));
    for (const event of sorted) {
      const ch = typeof event.chapterNumber === "number" && event.chapterNumber > 0 ? event.chapterNumber : undefined;
      const key = ch ? `ch:${ch}` : "ch:unknown";
      if (!buckets.has(key)) {
        buckets.set(key, { id: key, label: ch ? `第 ${ch} 章` : "未标章号", ...(ch ? { chapter: ch } : {}), items: [] });
        orderedKeys.push(key);
      }
      buckets.get(key)!.items.push(event);
    }
    return orderedKeys.map((key) => buckets.get(key)!);
  }, [groupByChapter, pendingToShow]);

  const togglePendingChapterCollapse = useCallback((bucketId: string) => {
    setCollapsedPendingChapters((prev) => {
      const next = new Set(prev);
      if (next.has(bucketId)) next.delete(bucketId);
      else next.add(bucketId);
      return next;
    });
  }, []);

  const toggleSelect = useCallback((event: PendingEvent) => {
    if (!event.id) return;
    setSelectedEventIds((previous) => {
      const next = new Set(previous);
      if (next.has(event.id!)) next.delete(event.id!);
      else next.add(event.id!);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setSelectedEventIds((previous) => {
      const next = new Set(previous);
      if (allSelected) {
        for (const id of selectableIds) next.delete(id);
      } else {
        for (const id of selectableIds) next.add(id);
      }
      return next;
    });
  }, [allSelected, selectableIds]);

  const runBulk = useCallback(async (action: "approve" | "delete") => {
    const ids = selectableEvents
      .map((event) => event.id)
      .filter((id): id is string => id != null && selectedEventIds.has(id));
    if (ids.length === 0) return;
    setBulkLoading(action);
    setBulkError(null);
    try {
      if (action === "approve") await onBulkApprove?.(ids);
      else await onBulkDelete?.(ids);
      setSelectedEventIds(new Set());
      setConfirmingDiscard(false);
      // 丢弃是可以后悔的操作：留一条撤销入口，而不是让作者去别处找回收站。
      setLastDiscarded(action === "delete" ? ids : []);
    } catch (cause) {
      setBulkError(cause instanceof Error ? cause.message : "批量操作失败");
    } finally {
      setBulkLoading(null);
    }
  }, [selectableEvents, selectedEventIds, onBulkApprove, onBulkDelete]);

  const undoDiscard = useCallback(async () => {
    if (lastDiscarded.length === 0) return;
    if (!onRestoreTrashed) {
      // 生产入口必传该回调；缺回调说明宿主接线不完整，不能当成功处理。
      setBulkError("当前界面未接入撤销能力，无法把丢弃的事件搬回待确认队列。");
      return;
    }
    setBulkLoading("restore");
    setBulkError(null);
    try {
      const { restored, skipped, missing } = await onRestoreTrashed(lastDiscarded);
      // D5：服务端逐条返回 restored/skipped/missing。skipped 表示同 id 活跃行已存在，
      // 即事件已经在待确认队列里，等价成功；missing 表示不在回收站，重试永远失败。
      // 因此只要请求成功返回就撤掉撤销入口，只有 missing 需要如实告知且不可重试。
      setLastDiscarded([]);
      if (missing.length === 0) return;
      setBulkError(
        `${restored.length} 条已回到待确认队列，${skipped.length} 条已在待确认队列中，${missing.length} 条已不在回收站（可能超过保留期或被彻底删除），无法恢复。`,
      );
    } catch (cause) {
      // 请求本身失败（网络/服务端错误）：作者仍可再点一次撤销。
      setBulkError(cause instanceof Error ? cause.message : "撤销丢弃失败");
    } finally {
      setBulkLoading(null);
    }
  }, [lastDiscarded, onRestoreTrashed]);

  if (loading && stateFacts.length === 0 && events.length === 0 && historyEvents.length === 0) {
    return (
      <div className="flex h-full flex-col gap-3 p-3 text-xs text-muted-foreground" data-testid="narrative-memory-skeleton">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">加载故事状态...</span>
        </div>
        <div className="space-y-2.5" aria-hidden="true">
          <div className="nf-surface-card space-y-2 p-3">
            <div className="nf-skeleton-pulse h-3.5 w-1/3" />
            <div className="nf-skeleton-pulse h-8 w-full" />
          </div>
          <div className="nf-surface-card space-y-2 p-3">
            <div className="nf-skeleton-pulse h-3.5 w-1/2" />
            <div className="nf-skeleton-pulse h-12 w-full" />
          </div>
          <div className="nf-surface-card space-y-2 p-3">
            <div className="nf-skeleton-pulse h-3.5 w-2/5" />
            <div className="nf-skeleton-pulse h-10 w-full" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background/40 text-xs" data-testid="narrative-memory-panel">
      <div className="nf-sidebar-head flex items-center justify-between gap-2 border-b border-border px-3 py-2.5 shrink-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="nf-sidebar-head-icon flex size-8 shrink-0 items-center justify-center text-primary">
            <Brain className="size-4" strokeWidth={1.8} />
          </span>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold tracking-tight text-foreground">章后事实与故事状态</div>
            <p className="mt-0.5 truncate text-2xs text-muted-foreground">查看当前故事状态与章后记账（结算历史）；不改「立书 · 设定与地图」里的设定。</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenDevelopmentTimeline && (
            <div className="flex items-center" data-testid="narrative-memory-jump-links">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onOpenDevelopmentTimeline}
                className="h-6 gap-1 text-2xs"
              >
                <ExternalLink className="size-3" />
                发展历程
              </Button>
            </div>
          )}
          <Button type="button" variant="ghost" size="icon-xs" onClick={onRefresh} title="刷新" aria-label="刷新叙事记忆">
            <RefreshCw className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
      {error && <div className="rounded-[var(--nf-control-radius,var(--radius-md))] border border-destructive/30 bg-destructive/10 p-3 text-destructive">加载失败：{error}</div>}
      {empty && (
        <div className="nf-surface-card border-dashed p-4 text-muted-foreground">
          还没有章后事实，写完一章后会自动出现。
        </div>
      )}

      {/* 章后事实本体：故事状态 / 关系矩阵 / 结算历史 / 待确认队列全部平铺。 */}
      <>
          <section className="nf-surface-card p-3 space-y-2">
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                onSearch?.(queryInput);
              }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[var(--nf-control-radius,var(--radius-md))] border border-input bg-background px-2 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/40 transition-colors">
                <Search className="size-3 text-muted-foreground shrink-0" />
                <input
                  value={queryInput}
                  onChange={(event) => setQueryInput(event.currentTarget.value)}
                  placeholder="搜索角色、关系、伏笔、证据..."
                  className="h-7 min-w-0 flex-1 bg-transparent text-xs outline-none"
                />
              </div>
              <Button type="submit" size="sm" className="h-7 px-3 text-xs">搜索</Button>
            </form>
          </section>
          <SearchResults
            results={searchResults}
            query={searchQuery}
            loading={searchLoading}
            hasMore={searchHasMore}
            onLoadMore={onLoadMoreSearch}
            onOpen={onSearchEntryOpen}
            onOpenChapter={onOpenChapter}
          />

          <StoryStatusSummary
            bookId={bookId}
            stateFacts={stateFacts}
            events={events}
            historyEvents={historyEvents}
            entityGroups={entityGroups}
            factEditingId={factEditingId}
            factEditError={factEditError}
            currentChapter={currentChapter}
            onOpenFact={onSearchEntryOpen}
            onOpenEntityDetail={onOpenEntityDetail}
            onCorrectFact={onCorrectFact}
            onRetireFact={onRetireFact}
            onOpenChapter={onOpenChapter}
            onRefresh={onRefresh}
          />

          {memoryNodes.length > 0 && (
            <section className="nf-surface-card p-2.5 space-y-2">
              <h3 className="px-1 text-xs font-semibold text-muted-foreground">状态树（只读）</h3>
              <MemoryNodeTree nodes={memoryNodes} selectedNodeId={selectedNodeId} onOpen={onOpen} onOpenEntityDetail={onOpenEntityDetail} />
            </section>
          )}

          <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-history">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold">最近章后记账（结算）</h3>
              <span className="text-2xs text-muted-foreground">完整历史见下方</span>
            </div>
            {historyEvents.length === 0 ? (
              <p className="text-xs text-muted-foreground">暂无章后记账记录。</p>
            ) : historyEvents.slice(0, 5).map((entry) => (
              <button
                key={`${entry.kind}:${entry.id}`}
                type="button"
                onClick={() => onSearchEntryOpen?.(entry)}
                className="nf-surface-sub nf-card-transition block w-full p-2 text-left hover:bg-muted/80"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{entryTitle(entry)}</span>
                  <span className="text-2xs text-muted-foreground">{entry.status === "applied" ? "已应用" : entry.status === "rejected" ? "已驳回" : entry.status}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 truncate text-2xs text-muted-foreground tabular-nums">
                  <OpenSourceChapterButton chapterNumber={entry.chapterNumber} onOpenChapter={onOpenChapter} nested />
                  <span>· {entryCategoryLabel(entry)}</span>
                  {typeof entry.confidence === "number" ? <span className="tabular-nums">· 置信 {entry.confidence.toFixed(2)}</span> : null}
                </div>
                {entry.evidenceText ? <div className="mt-0.5 truncate text-2xs text-muted-foreground">{entry.evidenceText}</div> : null}
              </button>
            ))}
          </section>

          <section className="nf-surface-card p-3 space-y-2.5" data-testid="narrative-memory-pending">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground tabular-nums">
                待确认 ({events.length})
                {highRiskEvents.length > 0 ? <span className="ml-1.5 font-medium text-warning tabular-nums">· 高风险 {highRiskEvents.length}</span> : ""}
              </h3>
              <div className="flex items-center gap-2">
                {hasActivePendingFilter && (
                  <button
                    type="button"
                    className="text-2xs text-primary hover:underline"
                    onClick={() => {
                      setSemanticFilter("all");
                      setChapterFilter("all");
                      setRiskFilter("all");
                      setConfidenceFilter("all");
                    }}
                  >
                    重置筛选
                  </button>
                )}
                {events.length > 5 && !hasActivePendingFilter && !groupByChapter && (
                  <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setPendingOpen((value) => !value)}>
                    {pendingOpen ? "收起" : "展开全部"}
                  </button>
                )}
                {/* 回收站是常驻入口：丢弃的草案保留 30 天，刷新页面后也要找得到。 */}
                <PendingTrashBin bookId={bookId} onRestored={onRefresh} />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">写完一章默认自动记账（结算），这里只剩没把握的变化，可按类别、章节与风险分级批阅。</p>
              <ManualEventForm bookId={bookId} currentChapter={currentChapter} onCreated={onRefresh} />
            </div>

            {/* 语义类别筛选胶囊（带每类计数） */}
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="待确认语义类别筛选">
              {PENDING_SEMANTIC_CATEGORIES.map((cat) => {
                const count = semanticCategoryCounts.get(cat.value) ?? 0;
                const active = semanticFilter === cat.value;
                const dimmed = cat.value !== "all" && count === 0;
                return (
                  <button
                    key={cat.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-testid={`memory-pending-cat-${cat.value}`}
                    onClick={() => setSemanticFilter(cat.value)}
                    className={`nf-tab-pill nf-card-transition inline-flex min-h-7 items-center gap-1 px-2.5 py-1 text-2xs ${
                      active
                        ? "bg-primary font-medium text-primary-foreground shadow-2xs"
                        : dimmed
                          ? "bg-transparent text-muted-foreground/45 hover:text-muted-foreground"
                          : "nf-surface-sub text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span>{cat.label}</span>
                    <span className="tabular-nums opacity-85">{count}</span>
                  </button>
                );
              })}
            </div>

            {/* 来源章节筛选下拉 + 按章分组 + 风险等级筛选胶囊 */}
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border/40 pt-2">
              <div className="flex flex-wrap items-center gap-1" aria-label="待确认风险等级筛选">
                {PENDING_RISK_FILTERS.map((rf) => {
                  const active = riskFilter === rf.value;
                  return (
                    <button
                      key={rf.value}
                      type="button"
                      aria-pressed={active}
                      data-testid={`memory-pending-risk-${rf.value}`}
                      onClick={() => setRiskFilter(rf.value)}
                      className={`nf-card-transition inline-flex min-h-7 items-center rounded-md px-2.5 py-1 text-2xs ${
                        active
                          ? rf.value === "high"
                            ? "bg-warning/20 font-medium text-warning ring-1 ring-warning/40"
                            : "bg-secondary font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      {rf.label}
                    </button>
                  );
                })}
              </div>

              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                <select
                  aria-label="按来源章节筛选待确认"
                  data-testid="memory-pending-chapter-select"
                  value={chapterFilter === "all" ? "all" : String(chapterFilter)}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    setChapterFilter(val === "all" ? "all" : Number(val));
                  }}
                  className="h-7 rounded-md border border-border/80 bg-background px-2 text-2xs text-foreground tabular-nums outline-none"
                >
                  <option value="all">全部章节</option>
                  {pendingChapterOptions.map((opt) => (
                    <option key={opt.chapter} value={opt.chapter}>
                      第 {opt.chapter} 章（{opt.count}）
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  aria-pressed={groupByChapter}
                  data-testid="memory-pending-group-by-chapter"
                  onClick={() => setGroupByChapter((v) => !v)}
                  className={`nf-card-transition inline-flex min-h-7 items-center rounded-md border px-2.5 py-1 text-2xs ${
                    groupByChapter
                      ? "border-primary/40 bg-primary/10 font-medium text-primary"
                      : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
                  }`}
                >
                  按章分组
                </button>
              </div>
            </div>

            {/* 置信度筛选 + 全选：批量处理低置信抽取时先筛再选。 */}
            <div className="flex flex-wrap items-center gap-1" aria-label="待确认置信度筛选">
              {PENDING_CONFIDENCE_FILTERS.map((filter) => (
                <button
                  key={filter.value}
                  type="button"
                  aria-pressed={confidenceFilter === filter.value}
                  onClick={() => setConfidenceFilter(filter.value)}
                  className={`nf-tab-pill nf-card-transition inline-flex min-h-7 items-center px-2.5 py-1 text-2xs tabular-nums ${
                    confidenceFilter === filter.value ? "bg-primary text-primary-foreground shadow-2xs" : "bg-muted text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {filter.label}
                </button>
              ))}
              {selectableIds.size > 0 && (
                <label className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleSelectAll}
                    aria-label="全选当前筛选下的待确认事件"
                    className="size-3.5 accent-primary"
                  />
                  全选
                </label>
              )}
            </div>

            {selectedEventIds.size > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 rounded border border-primary/30 bg-primary/5 p-2">
                <span className="text-2xs text-muted-foreground tabular-nums">已选 {selectedEventIds.size} 条</span>
                {confirmingDiscard ? (
                  <>
                    <span className="text-2xs text-muted-foreground">
                      丢弃后这些草案会离开待确认队列，进入回收站保留 30 天。
                    </span>
                    <button
                      type="button"
                      disabled={bulkLoading !== null}
                      onClick={() => void runBulk("delete")}
                      className="ml-auto rounded bg-destructive px-2 py-1 text-xs text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                    >
                      {bulkLoading === "delete" ? "丢弃中…" : `确认丢弃 ${selectedEventIds.size} 条`}
                    </button>
                    <button
                      type="button"
                      disabled={bulkLoading !== null}
                      onClick={() => setConfirmingDiscard(false)}
                      className="rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={bulkLoading !== null}
                      onClick={() => void runBulk("approve")}
                      className="ml-auto rounded bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                    >
                      {bulkLoading === "approve" ? "批准中…" : "批量批准"}
                    </button>
                    <button
                      type="button"
                      disabled={bulkLoading !== null}
                      onClick={() => setConfirmingDiscard(true)}
                      className="rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                      title="把这些草案移出待确认队列（不作裁决）；进入回收站后可以撤销。"
                    >
                      批量丢弃
                    </button>
                    <button
                      type="button"
                      disabled={bulkLoading !== null}
                      onClick={() => setSelectedEventIds(new Set())}
                      className="rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                    >
                      取消选择
                    </button>
                  </>
                )}
              </div>
            )}
            {lastDiscarded.length > 0 && (
              <div className="nf-surface-sub flex flex-wrap items-center gap-1.5 p-2">
                <span className="text-2xs text-muted-foreground tabular-nums">已丢弃 {lastDiscarded.length} 条 · 回收站保留 30 天</span>
                <button
                  type="button"
                  disabled={bulkLoading !== null}
                  onClick={() => void undoDiscard()}
                  className="ml-auto rounded border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
                >
                  {bulkLoading === "restore" ? "撤销中…" : "撤销"}
                </button>
              </div>
            )}
            {bulkError && <div className="rounded border border-destructive/30 bg-destructive/10 p-2 text-destructive">{bulkError}</div>}

            {actionError && <div className="rounded border border-destructive/30 bg-destructive/10 p-2 text-destructive">{actionError}</div>}
            {events.length === 0 ? (
              <p className="text-xs text-muted-foreground">没有待确认事件。</p>
            ) : pendingToShow.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {confidenceFilter !== "all" ? "当前置信度筛选下没有待确认事件。" : "当前筛选条件下没有待确认事件。"}
              </p>
            ) : groupByChapter ? (
              <div className="space-y-2" data-testid="memory-pending-chapter-groups">
                {pendingChapterBuckets.map((bucket) => {
                  const collapsed = collapsedPendingChapters.has(bucket.id);
                  return (
                    <div key={bucket.id} className="nf-surface-sub">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => togglePendingChapterCollapse(bucket.id)}
                        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-xs font-medium hover:bg-muted/40"
                      >
                        <span className="flex items-center gap-1 tabular-nums">
                          {collapsed ? <ChevronRight className="size-3.5 text-muted-foreground" /> : <ChevronDown className="size-3.5 text-muted-foreground" />}
                          <span>{bucket.label}</span>
                        </span>
                        <Badge variant="outline" className="h-4 px-1.5 text-2xs tabular-nums">{bucket.items.length}</Badge>
                      </button>
                      {!collapsed && (
                        <div className="space-y-1.5 border-t border-border/40 p-2">
                          {bucket.items.map((event, index) => (
                            <PendingEventCard
                              key={event.id ?? index}
                              event={event}
                              loading={actionLoadingId === event.id}
                              selectable
                              selected={Boolean(event.id && selectedEventIds.has(event.id))}
                              onToggleSelect={toggleSelect}
                              onApprove={onApprove}
                              onReject={onReject}
                              onOpenChapter={onOpenChapter}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : pendingToShow.map((event, index) => (
              <PendingEventCard
                key={event.id ?? index}
                event={event}
                loading={actionLoadingId === event.id}
                selectable
                selected={Boolean(event.id && selectedEventIds.has(event.id))}
                onToggleSelect={toggleSelect}
                onApprove={onApprove}
                onReject={onReject}
                onOpenChapter={onOpenChapter}
              />
            ))}
            {!pendingOpen && !hasActivePendingFilter && !groupByChapter && otherPending.length > 0 && highRiskEvents.length > 0 && (
              <p className="text-xs text-muted-foreground tabular-nums">另有 {otherPending.length} 条非高风险待确认，已折叠。</p>
            )}
          </section>

          <RejectedSuggestionsSection
            items={rejectedSuggestions}
            loading={rejectedSuggestionsLoading}
            unavailable={rejectedSuggestionsUnavailable}
            loadNotice={rejectedSuggestionsNotice}
            onReload={onReloadRejectedSuggestions}
            onRevoke={onRevokeRejectedSuggestion}
            onOpenChapter={onOpenChapter}
          />

          <ArcSummaryCard bookId={bookId} onOpenChapter={onOpenChapter} />

          <MemoryMaintenanceCard bookId={bookId} currentChapter={currentChapter} />

          {diagnostics && <DiagnosticsAdvanced diagnostics={diagnostics} />}

          <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-relationship-matrix">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold">关系矩阵</h3>
              <span className="text-2xs text-muted-foreground">当前关系值 · 点击故事状态里的「历史」回溯变迁</span>
            </div>
            <RelationshipMatrix facts={allEntityFacts} />
          </section>

          <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-hook-section">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold tabular-nums">伏笔事实 ({allEntityFacts.filter((f) => f.category === "hook").length})</h3>
              <span className="text-2xs text-muted-foreground">伏笔的埋设与推进</span>
            </div>
            <HookBoard bookId={bookId} facts={allEntityFacts} currentChapter={currentChapter} onOpenChapter={onOpenChapter} />
          </section>

          <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-history-full">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold tabular-nums">章后记账历史（结算 · {historyEvents.length}）</h3>
            <EvidenceChainLookup bookId={bookId} />
          </div>
                    {historyEvents.length === 0 ? (
            <p className="text-xs text-muted-foreground">暂无章后记账记录。</p>
            ) : historyEvents.map((entry) => (
            <button
              key={`${entry.kind}:${entry.id}`}
              type="button"
              onClick={() => onSearchEntryOpen?.(entry)}
              className="nf-surface-sub nf-card-transition block w-full p-2 text-left hover:bg-muted/80"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{entryTitle(entry)}</span>
                <span className="text-2xs text-muted-foreground">
                  {entry.status === "applied" ? "已应用" : entry.status === "rejected" ? "已驳回" : entry.status ?? "history"}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
                <OpenSourceChapterButton chapterNumber={entry.chapterNumber} onOpenChapter={onOpenChapter} nested />
                <span>· {entryCategoryLabel(entry)}</span>
                {typeof entry.confidence === "number" ? <span className="tabular-nums">· 置信 {entry.confidence.toFixed(2)}</span> : null}
                {entry.summary ? <span>· {entry.summary}</span> : null}
              </div>
              {entry.evidenceText ? <div className="mt-0.5 text-2xs text-muted-foreground">{entry.evidenceText}</div> : null}
            </button>
          ))}
          {historyHasMore && (
            <button
              type="button"
              disabled={historyLoadingMore}
              onClick={onLoadMoreHistory}
              className="w-full rounded border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {historyLoadingMore ? "加载中…" : "加载更多历史"}
            </button>
          )}
        </section>

          {/* W6 写作可见：按章还原「写这一章时上下文里注入了什么」。 */}
          <WriteInjectionSection bookId={bookId} currentChapter={currentChapter} />

          {/*
            叙事线审批台账。
            服务端从 propose → apply 起就在记录每次批准与驳回，但此前界面上没有
            任何入口 —— 作者无法回答「这个节点是谁改的、什么时候批的、理由是什么」。
            与章后结算历史并列，因为两者回答的是同一类问题。
          */}
          <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-line-approvals">
          <h3 className="text-xs font-semibold tabular-nums">叙事线审批 ({lineApprovals.length})</h3>
                    {lineApprovals.length === 0 ? (
            <p className="text-xs text-muted-foreground">暂无叙事线修改记录。</p>
          ) : lineApprovals.map((approval) => (
            <div
              key={approval.previewId}
              className="nf-surface-sub p-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 flex-1 truncate font-medium">{approval.summary}</span>
                <span className={`shrink-0 text-2xs ${approval.decision === "rejected" ? "text-muted-foreground" : "text-primary"}`}>
                  {approval.decision === "rejected" ? "已驳回" : "已批准"}
                </span>
              </div>
              <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
                {formatApprovalTime(approval.approvedAt)}
                {approvalScopeText(approval)}
              </div>
              {approval.reason && (
                <p className="mt-0.5 text-xs text-muted-foreground">理由：{approval.reason}</p>
              )}
            </div>
          ))}
          {approvalsHasMore && (
            <button
              type="button"
              disabled={approvalsLoadingMore}
              onClick={onLoadMoreApprovals}
              className="w-full rounded border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              {approvalsLoadingMore ? "加载中…" : "加载更多审批"}
            </button>
          )}
        </section>
      </>
      </div>
    </div>
  );
}

function formatApprovalTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

/** 用「新增/删除了几个节点或边」描述这次审批的范围。 */
function approvalScopeText(approval: NarrativeLineApproval): string {
  const parts = [
    (approval.targetNodeIds?.length ?? 0) > 0 ? `节点 ${approval.targetNodeIds!.length}` : "",
    (approval.targetEdgeIds?.length ?? 0) > 0 ? `关系 ${approval.targetEdgeIds!.length}` : "",
    (approval.removedNodeIds?.length ?? 0) > 0 ? `删除节点 ${approval.removedNodeIds!.length}` : "",
    (approval.removedEdgeIds?.length ?? 0) > 0 ? `删除关系 ${approval.removedEdgeIds!.length}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? ` · ${parts.join(" / ")}` : "";
}

// ---------------------------------------------------------------------------
// T4 证据链查询（结算历史头部）：按章号拉取最新结算 artifact 并渲染草案+决策。
// ---------------------------------------------------------------------------

interface SettlementArtifactPayload {
  chapterNumber: number;
  fingerprint: string;
  createdAt: string;
  artifact: {
    sandboxIntercepted?: number;
    drafts?: ReadonlyArray<{
      eventType?: string;
      subject?: string;
      predicate?: string;
      object?: string;
      outcome?: string;
      reason?: string;
      riskLevel?: string;
      eventStatus?: string;
    }>;
  };
}

const OUTCOME_LABELS: Record<string, string> = {
  "auto-apply": "自动应用",
  "pending-review": "进入待确认",
  rejected: "已驳回",
  "intercepted-by-convergence": "沙漏拦截",
  "suggested-to-author": "伏笔建议",
};

export function EvidenceChainLookup({ bookId }: { bookId: string }) {
  const [chapterInput, setChapterInput] = useState("");
  const [payload, setPayload] = useState<SettlementArtifactPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const lookup = async () => {
    const chapter = Number(chapterInput);
    if (!Number.isInteger(chapter) || chapter <= 0) {
      setError("请输入有效章号");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<SettlementArtifactPayload & { ok?: boolean }>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/settlement-artifact?chapter=${chapter}`,
      );
      setPayload(data);
    } catch (cause) {
      setPayload(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-1.5" data-testid="evidence-chain-lookup">
      <div className="flex items-center gap-1">
        <input
          type="number"
          min={1}
          value={chapterInput}
          onChange={(event) => setChapterInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void lookup();
          }}
          placeholder="章号"
          aria-label="证据链查询章号"
          className="h-6 w-16 rounded border border-border bg-background px-1 text-2xs"
        />
        <Button type="button" size="xs" variant="outline" className="h-6 text-2xs" onClick={() => void lookup()} disabled={loading}>
          {loading ? <Loader2 className="size-3 animate-spin" /> : <Search className="size-3" />}
          查证据链
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {payload && (
        <div className="nf-surface-sub p-2 text-2xs space-y-1" data-testid="evidence-chain-result">
          <p className="font-medium text-foreground tabular-nums">
            第 {payload.chapterNumber} 章证据链
            <span className="ml-1 font-normal text-muted-foreground">指纹 {payload.fingerprint.slice(0, 8)}…</span>
          </p>
          {(payload.artifact.sandboxIntercepted ?? 0) > 0 && (
            <p className="text-warning tabular-nums">收敛沙漏拦截 {payload.artifact.sandboxIntercepted} 条</p>
          )}
          {(payload.artifact.drafts ?? []).map((draft, index) => (
            <div key={index} className="flex items-start gap-1.5">
              <Badge variant="outline" className="shrink-0 text-2xs px-1 py-0 h-4">
                {OUTCOME_LABELS[draft.outcome ?? ""] ?? draft.outcome}
              </Badge>
              <span className="min-w-0 flex-1 truncate">
                {draft.subject} {draft.predicate} {draft.object}
                {draft.eventStatus ? <span className="text-muted-foreground"> · {draft.eventStatus}</span> : null}
                {draft.reason ? <span className="text-muted-foreground"> · {draft.reason}</span> : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// W6 写作注入（按章）：还原某章最近一次写作的上下文注入清单。
// 数据来自 narrative_retrieval_log；技能是「当前启用状态」，语义在界面文案里说清。
// ---------------------------------------------------------------------------

const TRIM_REASON_DISPLAY_LIMIT = 10;

function formatInjectionTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function InjectionExplanation({ explanation }: { explanation: { whatHappened: string; whyItMatters: string; suggestedAction: string } }) {
  return (
    <div className="space-y-0.5 text-2xs text-muted-foreground">
      <p>发生了什么：{explanation.whatHappened}</p>
      <p>为什么要看：{explanation.whyItMatters}</p>
      <p>建议怎么做：{explanation.suggestedAction}</p>
    </div>
  );
}

function InjectionReportView({ report }: { report: WriteInjectionReport }) {
  const [showAllTrims, setShowAllTrims] = useState(false);
  const trimReasons = report.trimming.reasons.filter((item) => item.kind !== "named-keep");
  const visibleTrims = showAllTrims ? trimReasons : trimReasons.slice(0, TRIM_REASON_DISPLAY_LIMIT);
  const samples = report.style.samples;
  return (
    <div className="nf-surface-sub space-y-3 p-2 text-2xs" data-testid="write-injection-report">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground tabular-nums">
        <span className="font-medium text-foreground">
          {report.purposeLabel} · 第 {report.chapterNumber ?? "—"} 章
        </span>
        <span>{formatInjectionTime(report.createdAt)}</span>
        <span>共约 {report.totalEstimatedTokens} 字 · {Math.round(report.totalMs)}ms</span>
      </div>

      {/* 写作技能：当前启用状态，正文由模型按需加载，不进检索日志。 */}
      <div className="space-y-1" data-testid="write-injection-skills">
        <div className="font-medium tabular-nums">写作技能（{report.skills.items.length}）</div>
        {report.skills.items.length === 0 ? (
          <p className="text-muted-foreground">{report.skills.source === "unavailable" ? "读不到启用清单。" : "当前没有启用任何写作技能。"}</p>
        ) : (
          <ul className="space-y-0.5">
            {report.skills.items.map((skill) => (
              <li key={skill.slug} className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{skill.name}</span>
                {skill.entry ? <span className="rounded bg-muted px-1 py-px text-muted-foreground">入口·{skill.entry}</span> : null}
                <span className="text-muted-foreground">约 {skill.estimatedTokens} 字</span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-muted-foreground/80">{report.skills.note}</p>
      </div>

      {/* 文风：非范文卡片 + 角色声线 + 范文。 */}
      <div className="space-y-1.5" data-testid="write-injection-style">
        <div className="font-medium">文风注入</div>
        {!report.style.recorded ? (
          <p className="text-muted-foreground">这次资料准备没有走到文风这一项。</p>
        ) : report.style.status === "skipped" ? (
          <p className="text-muted-foreground">本书设置里关掉了文风这一项。</p>
        ) : (
          <>
            {report.style.fixedCardsRecorded ? (
              report.style.fixedCards.length > 0 ? (
                <ul className="space-y-0.5">
                  {report.style.fixedCards.map((card) => (
                    <li key={card.id} className="flex flex-wrap items-center gap-1.5">
                      <span>{card.title}</span>
                      <span className="text-muted-foreground">约 {card.estimatedTokens} 字</span>
                      {card.droppedInPacking ? <span className="rounded bg-warning/20 px-1 py-px text-warning">篇幅超限，未带上</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">这次没有带上文风指南、声线或本书设计。</p>
              )
            ) : null}

            {report.style.voices.provided ? (
              report.style.voices.characters.length > 0 ? (
                <div className="space-y-0.5" data-testid="write-injection-voices">
                  <div className="text-muted-foreground">角色声线（作者已确认字段）：</div>
                  <ul className="space-y-0.5">
                    {report.style.voices.characters.map((character) => (
                      <li key={character.name} className="flex flex-wrap items-center gap-1">
                        <span className="font-medium">{character.name}</span>
                        {character.confirmedFields.map((field) => (
                          <span key={field} className="rounded bg-muted px-1 py-px text-muted-foreground">{field}</span>
                        ))}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-muted-foreground">带上了角色声线约束。</p>
              )
            ) : (
              <p className="text-muted-foreground">本章没有带上角色声线：出场角色还没有确认过声线。</p>
            )}

            {samples ? (
              <div className="space-y-1" data-testid="write-injection-samples">
                <div className="text-muted-foreground">
                  范文（选中 {samples.selected.length} / 确认可用 {samples.totals.confirmedSamples}）
                  {samples.sceneTypes.labels.length > 0
                    ? ` · 场景类型 ${samples.sceneTypes.labels.join(" / ")}（判定来源：${samples.sceneTypes.sourceLabel}）`
                    : ` · ${samples.sceneTypes.sourceLabel}，按通用范文处理`}
                </div>
                {samples.selected.length === 0 && samples.trimmed.length === 0 ? (
                  <p className="text-muted-foreground">本章没有选中任何范文。</p>
                ) : null}
                <ul className="space-y-1">
                  {samples.selected.map((sample) => (
                    <li key={sample.key} className="rounded-[var(--nf-control-radius,var(--radius-md))] bg-background/65 p-1.5">
                      <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                        <span className="font-medium">第{sample.rank}名 · {sample.key}</span>
                        <span className="rounded bg-muted px-1 py-px text-muted-foreground">{sample.sceneTypeLabel}</span>
                        <span className="rounded bg-muted px-1 py-px text-muted-foreground">{sample.matchLabel}</span>
                        <span className="text-muted-foreground">约 {sample.estimatedTokens} 字</span>
                        {sample.droppedInPacking ? <span className="rounded bg-warning/20 px-1 py-px text-warning">全局打包时被裁</span> : null}
                      </div>
                      <div className="mt-0.5 text-muted-foreground">{sample.sourceTitle} · {sample.transferLabel}</div>
                      <div className="mt-0.5 text-muted-foreground/80">{sample.reason}</div>
                    </li>
                  ))}
                </ul>
                {samples.trimmed.length > 0 ? (
                  <ul className="space-y-0.5">
                    {samples.trimmed.map((sample) => (
                      <li key={sample.key} className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                        <span className="rounded bg-muted px-1 py-px">被裁·{sample.kindLabel}</span>
                        <span>第{sample.rank}名 · {sample.key}（{sample.sceneTypeLabel}）</span>
                        <span className="basis-full text-muted-foreground/80">{sample.reason}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {samples.budget.channelBudgetTokens !== null || samples.budget.availableTokens !== null ? (
                  <div className="text-muted-foreground/80">
                    文风容量上限 {samples.budget.channelBudgetTokens ?? "不限"} 字
                    {samples.budget.reservedTokens !== null ? ` · 固定内容占 ${samples.budget.reservedTokens}` : ""}
                    {samples.budget.availableTokens !== null ? ` · 范文可用 ${samples.budget.availableTokens}` : ""}
                    {samples.budget.usedTokens !== null ? ` · 范文实际带上 ${samples.budget.usedTokens}` : ""}
                  </div>
                ) : null}
                {samples.sceneTypes.evidence.length > 0 ? (
                  <ul className="space-y-0.5 text-muted-foreground/80">
                    {samples.sceneTypes.evidence.map((line, index) => <li key={index}>判定依据：{line}</li>)}
                  </ul>
                ) : null}
                {samples.explanations.map((explanation, index) => (
                  <InjectionExplanation key={index} explanation={explanation} />
                ))}
                {/* 场景类型判定的解释与 explanations 列表可能同一条，只在没有重复时单独补显。 */}
                {samples.sceneTypes.explanation
                  && !samples.explanations.some((item) => item.whatHappened === samples.sceneTypes.explanation!.whatHappened) ? (
                    <InjectionExplanation explanation={samples.sceneTypes.explanation} />
                  ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 各项资料用量。 */}
      <div className="space-y-1" data-testid="write-injection-channels">
        <div className="font-medium">各项资料用量</div>
        <div className="flex flex-wrap gap-1">
          {report.channels.map((channel) => (
            <span key={channel.channel} className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground" title={`初筛 ${channel.candidateCount} → 采用 ${channel.returnedCount} · ${Math.round(channel.latencyMs)}ms`}>
              {channel.channelLabel}
              {channel.status === "skipped" ? "·已关闭" : channel.status === "error" ? "·出错" : ` 约 ${channel.injectedTokens} 字`}
            </span>
          ))}
        </div>
      </div>

      {/* 受保护与容量超限。 */}
      <div className="space-y-1" data-testid="write-injection-trimming">
        <div className="font-medium">受保护与容量超限</div>
        {report.protection.namedKeeps.length === 0 && report.protection.namedEntities.length === 0 && trimReasons.length === 0 && report.trimming.degradedCards.length === 0 && report.trimming.droppedCardIds.length === 0 ? (
          <p className="text-muted-foreground">这次资料没有触发任何放不下或点名保留。</p>
        ) : (
          <>
            {report.protection.namedEntities.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-muted-foreground">点名实体（超上限仍保留）：</span>
                {report.protection.namedEntities.map((name) => (
                  <span key={name} className="rounded bg-primary/10 px-1 py-px text-primary">{name}</span>
                ))}
              </div>
            ) : null}
            {report.protection.namedKeeps.map((keep, index) => (
              <div key={`keep-${index}`} className="flex items-center gap-1.5">
                <span className="rounded bg-primary/10 px-1 py-px text-primary">{keep.kindLabel}</span>
                <span className="text-muted-foreground">{keep.reason}</span>
              </div>
            ))}
            {visibleTrims.map((trim, index) => (
              <div key={`trim-${index}`} className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-muted px-1 py-px text-muted-foreground">{trim.kindLabel}</span>
                <span className="text-muted-foreground">{trim.id}</span>
                <span className="basis-full text-muted-foreground/80">{trim.reason}</span>
              </div>
            ))}
            {trimReasons.length > TRIM_REASON_DISPLAY_LIMIT && !showAllTrims ? (
              <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setShowAllTrims(true)}>
                展开其余 {trimReasons.length - TRIM_REASON_DISPLAY_LIMIT} 条放不下的资料
              </button>
            ) : null}
            {report.trimming.degradedCards.length > 0 ? (
              <p className="text-muted-foreground">另有 {report.trimming.degradedCards.length} 张资料卡因容量超限被压缩（压缩后仍带上）。</p>
            ) : null}
          </>
        )}
      </div>

      {report.notes.length > 0 ? (
        <div className="space-y-0.5 border-t border-border/50 pt-1.5 text-muted-foreground/80" data-testid="write-injection-notes">
          {report.notes.map((note, index) => <p key={index}>{note}</p>)}
        </div>
      ) : null}
    </div>
  );
}

export function WriteInjectionSection({ bookId, currentChapter }: { bookId: string; currentChapter?: number }) {
  const [chapterInput, setChapterInput] = useState(currentChapter ? String(currentChapter) : "");
  const [inputError, setInputError] = useState<string | null>(null);
  const { data, loading, error, lookup } = useWriteInjection(bookId);

  const submit = () => {
    const chapter = Number(chapterInput);
    if (!Number.isInteger(chapter) || chapter <= 0) {
      setInputError("请输入有效章号");
      return;
    }
    setInputError(null);
    void lookup(chapter);
  };

  return (
    <section className="nf-surface-card p-3 space-y-2" data-testid="narrative-memory-write-injection">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold">写作资料回顾</h3>
        <span className="text-2xs text-muted-foreground">写这一章时实际给 AI 带上了哪些资料</span>
      </div>
      <div className="flex items-center gap-1">
        <input
          type="number"
          min={1}
          value={chapterInput}
          onChange={(event) => setChapterInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") submit();
          }}
          placeholder="章号"
          aria-label="写作资料查询章号"
          className="h-6 w-16 rounded border border-border bg-background px-1 text-2xs"
        />
        <Button type="button" size="xs" variant="outline" className="h-6 text-2xs" onClick={submit} disabled={loading}>
          {loading ? <Loader2 className="size-3 animate-spin" /> : <Search className="size-3" />}
          查看资料
        </Button>
        {currentChapter ? (
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums hover:bg-muted"
            onClick={() => setChapterInput(String(currentChapter))}
          >
            填入当前章（第 {currentChapter} 章）
          </button>
        ) : null}
      </div>
      {inputError ? <p className="text-xs text-destructive">{inputError}</p> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      {data && !data.exists ? (
        <div className="nf-surface-sub space-y-1 p-2 text-2xs" data-testid="write-injection-empty">
          <p className="font-medium">{data.summary}</p>
          <InjectionExplanation explanation={data.explanation} />
        </div>
      ) : null}
      {data?.exists ? <InjectionReportView report={data} /> : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// NarrativeMemorySummary — 侧栏轻量摘要卡
//
// IA 收敛后的分工：完整的故事状态/关系矩阵/结算历史/待确认队列只在中央「章后事实」
// Tab 呈现；侧栏这里只做两件事——给作者看得到的关键计数（待确认/高风险/实体事实），
// 以及一个直达中央面板的入口。不重复渲染任何明细列表。
// ---------------------------------------------------------------------------

export interface NarrativeMemorySummaryProps {
  bookId: string;
  /** 打开中央「章后事实」Tab（宿主注入 handleOpen(memoryCenterNode)）。 */
  onOpenCenter?: () => void;
}

export function NarrativeMemorySummary({ bookId, onOpenCenter }: NarrativeMemorySummaryProps) {
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [highRiskCount, setHighRiskCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const base = `/api/books/${encodeURIComponent(bookId)}/narrative-memory`;
      // 与完整面板同一纪律：404 语义是「还没有数据」，不是错误。
      const tolerate404 = <T,>(request: Promise<T>): Promise<T | null> =>
        request.catch((cause: unknown) => {
          if (cause instanceof ApiRequestError && cause.status === 404) return null;
          throw cause;
        });
      const [statsPayload, eventsPayload] = await Promise.all([
        tolerate404(fetchJson<MemoryStatsResponse>(`${base}/stats`)),
        fetchJson<{ events?: PendingEvent[] }>(`${base}/events/pending`),
      ]);
      setStats(statsPayload?.stats ?? null);
      const events = eventsPayload.events ?? [];
      // 计数用服务端全量 pendingEvents；列表只用于高风险筛选，且默认只取 50 条，不能拿来计数。
      setPendingCount(statsPayload?.stats?.pendingEvents ?? events.length);
      setHighRiskCount(events.filter((event) => event.risk === "high").length);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载章后事实摘要失败");
    } finally {
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-2" data-testid="narrative-memory-summary">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-2xs font-semibold">
          <Brain className="size-3.5 text-primary" />
          <span>章后事实与故事状态</span>
        </div>
        <button type="button" onClick={() => void load()} className="rounded p-1 hover:bg-muted" title="刷新摘要" aria-label="刷新章后事实摘要">
          <RefreshCw className="size-3" />
        </button>
      </div>

      {loading ? (
        <p className="flex items-center gap-1.5 px-1 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" /> 正在加载摘要…
        </p>
      ) : error ? (
        <p className="flex items-start gap-1 px-1 py-2 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" /> {error}
        </p>
      ) : (
        <div className="nf-surface-card space-y-1 p-2 text-2xs" data-testid="narrative-memory-summary-body">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">待确认</span>
            <span className="tabular-nums">
              {pendingCount} 条
              {highRiskCount > 0 ? <span className="ml-1 text-destructive tabular-nums">· 高风险 {highRiskCount}</span> : null}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">已结算记忆</span>
            <span className="tabular-nums">{stats?.total ?? 0} 条</span>
          </div>
          {pendingCount === 0 && (
            <p className="pt-0.5 text-xs text-muted-foreground">写完一章默认自动记账（结算），当前没有需要你处理的事项。</p>
          )}
        </div>
      )}

      {onOpenCenter && (
        <Button size="xs" variant="outline" className="h-7 w-full justify-center text-2xs" onClick={onOpenCenter}>
          在中央打开章后事实
        </Button>
      )}
      <p className="px-1 text-xs leading-relaxed text-muted-foreground">
        在中央面板查看完整的故事状态与待确认项。
      </p>
    </div>
  );
}
