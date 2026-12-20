import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import type { RefObject } from "react";
import {
  countChapterLength,
  resolveLengthCountingMode,
  type LengthLanguage,
} from "@vivy1024/novelfork-core/utils/length-metrics";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Save, FileText, AlertCircle, BookOpen, Loader2, GitCompare } from "lucide-react";
import { fetchJson } from "@/hooks/use-api";
import { resourceNeedsDetailHydration } from "./ResourceDetailLoader";
import { useResourceAutosave, type SaveResource } from "./use-resource-autosave";
import { ChapterLocationContext } from "./ide/chapter-location";
import { ChapterConflict } from "./ChapterConflict";
import type { AcceptSnapshot, ChapterSnapshot } from "./use-resource-autosave";
import { chapterNodePath } from "./ChapterDirectorySidebar";
import { ResourceViewer } from "./resource-viewers";
import type { LiveChapterStreamInfo, SelectionCandidate } from "./resource-viewers/ChapterEditor";
import { useNarrativeStructure } from "./useNarrativeStructure";
import type { MentionEntity } from "./ide/EntityMentionExtension";
import { isChapterWorkflowNode } from "./chapter-workflow-node";
import { ChapterActionsBar } from "./ChapterActionsBar";
import { ResourceHistoryPanel, type ResourceHistoryEntry } from "./ResourceHistoryPanel";
import { saveEditorState, getEditorState } from "./ide/editor-state-cache";

import { JingweiEntryEditor, type JingweiEntrySavePayload } from "./JingweiEntryEditor";
import { getChapterStageDisplay, resolveOverviewChapterStatus, type ChapterStageStatus } from "./chapter-stage-display";
import { NewBookGuide, type GuidedSetupOutcome } from "./NewBookGuide";
import { containsChapterNode, markNewBookGuideCompleted, useNewBookGuideCompleted } from "./new-book-guide-state";
import { StatusBar } from "./StatusBar";
import { ChapterToolbar } from "./ChapterToolbar";
import { QualityCenterPanel } from "./panels/QualityCenterPanel";
import type { ToolPanelId } from "./useWorkbenchResources";
// Lazy-loaded tool panels
const ChapterSettlementBanner = lazy(() => import("./ChapterSettlementBanner").then(m => ({ default: m.ChapterSettlementBanner })));
const CompliancePanel = lazy(() => import("./CompliancePanel").then(m => ({ default: m.CompliancePanel })));
const CollaborationVersionPanel = lazy(() => import("./CollaborationVersionPanel").then(m => ({ default: m.CollaborationVersionPanel })));
import { VariantsPanel } from "./VariantsPanel";
import { AuthorShareBadge } from "./AuthorShareBadge";
import type { CanvasContext, OpenResourceTab, WorkspaceResourceRef, WorkspaceResourceViewKind } from "@/shared/agent-native-workspace";
import { type WorkbenchResourceKind, type WorkbenchResourceNode } from "./useWorkbenchResources";
import { toWireToolName } from "../../engine/workflows/run-brief";
import { RESOURCE_TYPE_TONE, toneIconClass } from "./category-tones";
import { buildTabCompleteRequestBody } from "./tab-complete-request";

export interface WorkbenchCanvasContext extends CanvasContext {
  activeResourceId: string | null;
  activeKind: WorkbenchResourceKind | null;
  dirty: boolean;
  forgetDraft?: () => void;
  flushDraft?: () => Promise<boolean>;
  readonly saving?: boolean;
  contentPreview: string;
}

function toWorkspaceResourceRef(node: WorkbenchResourceNode): WorkspaceResourceRef {
  return {
    kind: node.kind,
    id: node.id,
    title: node.title,
    path: node.path,
    ...(typeof node.metadata?.bookId === "string" ? { bookId: node.metadata.bookId } : {}),
  };
}

function toResourceViewKind(kind: WorkbenchResourceKind): WorkspaceResourceViewKind {
  switch (kind) {
    case "chapter":
      return "chapter-editor";
    case "story":
    case "jingwei":
      return "markdown-viewer";
    case "jingwei-section":
      return "jingwei-category-view";
    case "jingwei-entry":
      return "jingwei-entry-editor";
    case "narrative-line":
    case "storyline":
      return "narrative-line";
    case "tool-result":
      return "tool-result";
    default:
      return "unsupported";
  }
}

function toOpenResourceTab(node: WorkbenchResourceNode, dirty: boolean): OpenResourceTab {
  return {
    id: node.id,
    nodeId: node.id,
    kind: toResourceViewKind(node.kind),
    title: node.title,
    dirty,
    source: "user",
  };
}

const resourceTypeLabels: Partial<Record<WorkbenchResourceKind, string>> = {
  chapter: "章节",
  story: "大纲与设定",
  jingwei: "设定资料",
  "jingwei-section": "设定分区",
  "jingwei-entry": "条目",
  "narrative-line": "叙事线",
  storyline: "叙事线",
  "tool-result": "工具结果",
  tool: "工具",
  unsupported: "不支持",
};

function resourceTypeLabel(kind: WorkbenchResourceKind): string {
  return resourceTypeLabels[kind] ?? kind;
}

function asFinitePositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function countEditorWords(text: string, language: LengthLanguage): number {
  return countChapterLength(text, resolveLengthCountingMode(language));
}

function resolveBookLanguage(nodes: readonly WorkbenchResourceNode[]): LengthLanguage {
  const book = asRecord(nodes.find((candidate) => candidate.kind === "book")?.metadata?.book);
  return book?.language === "en" ? "en" : "zh";
}

function resolveBookPlatform(nodes: readonly WorkbenchResourceNode[]): string | undefined {
  const book = asRecord(nodes.find((candidate) => candidate.kind === "book")?.metadata?.book);
  return typeof book?.platform === "string" ? book.platform : undefined;
}

function resolveChapterWordTarget(node: WorkbenchResourceNode, nodes: readonly WorkbenchResourceNode[]): number | undefined {
  const metadata = node.metadata ?? {};
  const telemetry = asRecord(metadata.lengthTelemetry);
  const book = asRecord(nodes.find((candidate) => candidate.kind === "book")?.metadata?.book);
  return asFinitePositiveNumber(metadata.wordTarget)
    ?? asFinitePositiveNumber(metadata.chapterTarget)
    ?? asFinitePositiveNumber(telemetry?.target)
    ?? asFinitePositiveNumber(book?.chapterWordCount);
}

async function sendNarratorRequest(send: (message: string) => Promise<void> | void, message: string) {
  try { await send(message); }
  catch (error) { toast(error instanceof Error ? error.message : "未能把请求发给叙述者，请重试。", "error"); }
}

function ChapterStatusBar({
  chapterNumber,
  showChapterNumber = true,
  content,
  targetWords,
  language,
  stage,
  onOpenMemoryTab,
  onSendToNarrator,
  bookId,
  revision,
}: {
  chapterNumber?: number;
  showChapterNumber?: boolean;
  content: string;
  targetWords?: number;
  language: LengthLanguage;
  stage?: ChapterStageStatus;
  onOpenMemoryTab?: () => void;
  onSendToNarrator?: (message: string) => Promise<void> | void;
  bookId?: string;
  revision?: string | number;
}) {
  const wordCount = countEditorWords(content, language);
  const unit = language === "en" ? "words" : "字";
  const delta = typeof targetWords === "number" ? wordCount - targetWords : undefined;
  const targetLabel = typeof targetWords === "number" ? `${targetWords.toLocaleString()} ${unit}` : "未设置";
  const progressLabel = typeof delta === "number"
    ? delta === 0 ? "正好达到目标" : delta > 0 ? `超出 ${delta.toLocaleString()} ${unit}` : `还差 ${Math.abs(delta).toLocaleString()} ${unit}`
    : "暂无目标字数";
  const stageDisplay = getChapterStageDisplay(stage);
  const stageBadge = stageDisplay?.badgeLabel && stageDisplay.badgeClassName
    ? { label: stageDisplay.badgeLabel, className: stageDisplay.badgeClassName }
    : null;

  return (
    <div data-testid="chapter-status-bar" className="shrink-0 bg-muted/20 px-3 py-1.5 tabular-nums">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
        {showChapterNumber && typeof chapterNumber === "number" ? <span>第 {chapterNumber} 章</span> : null}
        {stageBadge ? (
          <Badge variant="outline" className={`h-4 px-1.5 text-2xs ${stageBadge.className}`} data-testid="chapter-stage-badge">
            {stageBadge.label}
          </Badge>
        ) : null}
        {stage === "uncommitted" && typeof chapterNumber === "number" && onSendToNarrator ? (
          <button
            type="button"
            className="min-h-8 rounded px-1 font-medium text-primary hover:underline focus-visible:ring-2"
            data-testid="chapter-stage-commit-btn"
            onClick={() => {
              sendNarratorRequest(onSendToNarrator, `第 ${chapterNumber} 章正文已写入磁盘但尚未正式入库，请调用 ${toWireToolName("chapter.commit")} 完成审计校验、正式入库与章后记忆结算。`);
            }}
          >
            提交入库
          </button>
        ) : null}
        {(stage === "unsettled" || stage === "stale") && onOpenMemoryTab ? (
          <button
            type="button"
            className="min-h-8 rounded px-1 font-medium text-primary hover:underline focus-visible:ring-2"
            data-testid="chapter-stage-memory-btn"
            onClick={onOpenMemoryTab}
          >
            处理本章记忆
          </button>
        ) : null}
        <span>正文 {wordCount.toLocaleString()} / 目标 {targetLabel}</span>
        <Badge variant="outline" className="h-4 px-1.5 text-2xs">{progressLabel}</Badge>
        {bookId && typeof chapterNumber === "number" ? (
          <AuthorShareBadge bookId={bookId} chapterNumber={chapterNumber} content={content} revision={revision} />
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ToolPanelView — renders tool panel content in the canvas area
// ---------------------------------------------------------------------------

function ToolPanelLoading() {
  return <div className="flex items-center justify-center py-12"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
}

/**
 * 本书当前（最大已完成）章号。权威源是资源树：book 节点带后端算出的 nextChapter
 * （GET /api/books/:bookId 用最大章号 + 1），退化时用 chapter 节点的最大 chapterNumber。
 * 两者都拿不到时返回 undefined —— 下游面板按「章号未知」显示，不能编默认值。
 */
export function resolveCurrentChapter(nodes: readonly WorkbenchResourceNode[] | undefined): number | undefined {
  if (!nodes || nodes.length === 0) return undefined;
  let maxChapter = 0;
  let nextChapter: number | undefined;
  const walk = (node: WorkbenchResourceNode) => {
    if (node.kind === "book") {
      const raw = Number(node.metadata?.nextChapter);
      if (Number.isSafeInteger(raw) && raw > 0) nextChapter = raw;
    }
    const chapterNumber = Number(node.metadata?.chapterNumber);
    if (Number.isSafeInteger(chapterNumber) && chapterNumber > maxChapter) maxChapter = chapterNumber;
    node.children?.forEach(walk);
  };
  nodes.forEach(walk);
  if (maxChapter > 0) return maxChapter;
  // nextChapter = 最大章号 + 1；只有 nextChapter 时反推已完成章号。
  if (nextChapter !== undefined && nextChapter > 1) return nextChapter - 1;
  return undefined;
}

function ToolPanelView({ toolPanel, bookId, bookPlatform, repositoryPath, currentChapter, onJumpToChapter, onOpenJingweiEntry, onSendToNarrator }: { toolPanel: ToolPanelId; bookId: string; bookPlatform?: string; repositoryPath?: string; currentChapter?: number; onJumpToChapter?: (chapterNumber: number) => void; onOpenJingweiEntry?: (entryId: string) => boolean; onSendToNarrator?: (message: string) => Promise<void> | void }) {
  switch (toolPanel) {
    // 工作流不是工具面板：它的唯一入口是写作侧栏的「工作流：按工序写这一章」（写作 › 工作流）。
    case "quality":
      return (
        <Suspense fallback={<ToolPanelLoading />}>
          <QualityCenterPanel
            bookId={bookId}
            currentChapter={currentChapter}
            onJumpToChapter={onJumpToChapter}
            onOpenJingweiEntry={onOpenJingweiEntry}
          />
        </Suspense>
      );
    case "compliance":
      return <Suspense fallback={<ToolPanelLoading />}><CompliancePanel bookId={bookId} bookPlatform={bookPlatform} /></Suspense>;
    case "collaboration-version":
      return <Suspense fallback={<ToolPanelLoading />}><CollaborationVersionPanel bookId={bookId} repositoryPath={repositoryPath} /></Suspense>;
    default:
      return (
        <Suspense fallback={<ToolPanelLoading />}>
          <QualityCenterPanel
            bookId={bookId}
            currentChapter={currentChapter}
            onJumpToChapter={onJumpToChapter}
            onOpenJingweiEntry={onOpenJingweiEntry}
          />
        </Suspense>
      );
  }
}

export interface ChapterActionHandlers {
  onGetHistory: (resourceId: string) => Promise<ResourceHistoryEntry[]>;
  onDelete?: (resourceId: string) => Promise<void>;
}

export interface JingweiActionHandlers {
  /** 可返回 notice：保存成功但附带动作没做完（见 JingweiEntryEditor 的 onSave）。 */
  onSave: (entryId: string, payload: JingweiEntrySavePayload) => Promise<void | { readonly notice?: string }>;
  onDelete?: (entryId: string) => Promise<void>;
  /** 历史版本回滚成功后通知上层刷新条目列表与当前节点缓存。 */
  onReverted?: () => Promise<void> | void;
}

export interface WorkbenchCanvasProps {
  node: WorkbenchResourceNode | null;
  nodes?: readonly WorkbenchResourceNode[];
  loreEntries?: readonly WorkbenchResourceNode[];
  bookId?: string;
  repositoryPath?: string;
  runtimeFetch?: (input: string, init?: RequestInit) => Promise<unknown>;
  onSave: SaveResource;
  draftOwnerId?: string;
  draftPane?: "split";
  onChapterSnapshot?: AcceptSnapshot;
  onRetryDetail?: (node: WorkbenchResourceNode) => void;
  /** 章节移入回收站或覆盖恢复期间，暂停受影响稿纸的编辑与保存。 */
  mutationPaused?: boolean;
  onCanvasContextChange?: (context: WorkbenchCanvasContext) => void;
  onGuideComplete?: (outcome?: GuidedSetupOutcome) => void;
  chapterActions?: ChapterActionHandlers;
  jingweiActions?: JingweiActionHandlers;
  /** 外部容器 ref，操作按钮通过 portal 渲染到此处（IDE 模式用） */
  toolbarSlotRef?: RefObject<HTMLDivElement | null>;
  /** 当前 canvas 是否为激活状态（多实例模式下控制 portal 行为） */
  isActive?: boolean;
  /** 工具面板跳转到指定章节，由上层打开对应章节 Tab */
  onJumpToChapter?: (chapterNumber: number, quote?: string) => void;
  /** 「去写」入口：由上层切到写作视图（故事推进的下一章焦点用） */
  onOpenWriteView?: () => void;
  /** 关联条目跳转；返回 false 表示目标资源不存在。 */
  onOpenJingweiEntry?: (entryId: string) => boolean;
  /** 图谱节点打开实体详情抽屉。 */
  onOpenEntityDetail?: (entity: string) => void;
  /** 人物关系网打开实体资料卡：总是打开抽屉，并带上经纬条目 id（抽屉据此按实体 id 读关系）。 */
  onOpenEntityDrawer?: (entity: string, entryId?: string) => void;
  /** 大纲/规划节点一键提拔落稿为手稿章节 */
  onPromoteOutline?: (node: WorkbenchResourceNode) => void;
  /**
   * 章后事实面板的轻量跳转通道：打开发展历程（故事画布）/伏笔账本等合成节点。
   * 由宿主传入 handleOpen，保证跳转走统一的 Tab 打开链路。
   */
  onOpenResourceNode?: (node: WorkbenchResourceNode) => void;
  /**
   * 选段语义动作（续写/润色/改写/扩写/精简）的执行通道。
   * 产品 HTTP 适配层没有 Provider，这类动作必须由 Runtime 的叙述者执行。
   */
  onSendToNarrator?: (message: string) => Promise<void> | void;
  /** 当前打开的本书叙述者会话 id（供「写作 › 工作流」启动工作流）。 */
  narratorId?: string;
  /** 叙述者结果卡送回的待审阅选区候选；仅在 chapterNumber 与当前章节一致时显示。 */
  selectionCandidate?: SelectionCandidate | null;
  onDismissSelectionCandidate?: () => void;
  liveChapterStream?: LiveChapterStreamInfo | null;
  /** 按章号索引的章节生命周期阶段（未入库 / 未结算 / 记忆过期 / 已闭环）。 */
  chapterStageSummary?: Readonly<Record<number, ChapterStageStatus>>;
  /** 从内嵌工作流进度条跳转到完整工作流画布。 */
  onOpenWorkflowStudio?: () => void;
  /** 从设定详情页「在世界地图定位」跳转到设定图谱 › 世界地图并聚焦该条目。 */
  onLocateEntryOnWorldMap?: (entryId: string) => void;
  /** 外部请求聚焦的世界地图条目 ID（与设定图谱画布联动）。 */
  worldMapFocusEntryId?: string | null;
  /** 外部请求的设定图谱初始子视图（worldview / relations / world-map）。 */
  loreTreesPreferredKind?: "worldview" | "relations" | "world-map";
  /** 书房纯净外观：省去重复顶底栏，将伴随栏控制融入单层码字条，新书起笔案头不再全屏霸屏十问。 */
  studioCleanChrome?: boolean;
  /** 新书 0 章时在起笔案头一键新建第 1 章并铺开稿纸。 */
  onCreateFirstChapter?: () => void;
}

export function WorkbenchCanvas({ node, nodes = [], loreEntries, bookId, repositoryPath, runtimeFetch, onSave, draftOwnerId, draftPane, onChapterSnapshot, onRetryDetail, mutationPaused = false, onCanvasContextChange = () => undefined, onGuideComplete, chapterActions, jingweiActions, toolbarSlotRef, isActive = true, onJumpToChapter, onOpenWriteView, onOpenJingweiEntry, onOpenEntityDetail, onOpenEntityDrawer, onPromoteOutline, onSendToNarrator, onOpenResourceNode, narratorId, selectionCandidate, onDismissSelectionCandidate, liveChapterStream, chapterStageSummary, onOpenWorkflowStudio, onLocateEntryOnWorldMap, worldMapFocusEntryId, loreTreesPreferredKind, studioCleanChrome = false, onCreateFirstChapter }: WorkbenchCanvasProps) {
  const chapterStream = node?.kind === "chapter" && liveChapterStream?.chapterNumber === node.metadata?.chapterNumber ? liveChapterStream : null;
  const isLiveWrite = chapterStream?.toolName === "Write";
  // 执笔和章节目录变更期间，不允许编辑器再加入自动保存队列。
  const writesPaused = isLiveWrite || mutationPaused;
  const saveNode = useMemo(() => node && writesPaused
    ? { ...node, capabilities: { ...node.capabilities, readonly: true, edit: false } }
    : node, [node, writesPaused]);
  const manuscriptId = typeof node?.metadata?.manuscriptId === "string" || node?.metadata?.manuscriptId === null ? node.metadata.manuscriptId : undefined;
  const locationRequest = useContext(ChapterLocationContext);
  const { resourceKey, sourcePending, content, dirty, saving, saveError, saveConflict, setContent, save: handleSave, flushAndVerify, setSaveError,
    forgetDraft, recovered, backupError, externalRevision, restoreChapter, resolveConflict } = useResourceAutosave(saveNode, bookId, onSave, {
      ownerId: draftOwnerId, pane: draftPane, onSnapshot: onChapterSnapshot,
      restore: (commitSha, expectedHash) => fetchJson<ChapterSnapshot>(
        `/api/books/${encodeURIComponent(bookId ?? "")}/chapters/${node?.metadata?.chapterNumber}/restore`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ commitSha, expectedHash, expectedManuscriptId: manuscriptId }) },
      ),
    });
  const [historyEntries, setHistoryEntries] = useState<ResourceHistoryEntry[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [variantsOpen, setVariantsOpen] = useState(false);
  // 文风预设里作者确认的写法指南；统计指纹只作写后对照，不注入。
  const [styleProfileSummary, setStyleProfileSummary] = useState<string | undefined>(undefined);
  const isChapterNode = Boolean(node && isChapterWorkflowNode(node));
  // 经纬是本书已登记身份的来源；旧书的叙事快照可补充别名与未绑定实体。
  const { state: narrativeStructure } = useNarrativeStructure(isChapterNode ? bookId : undefined);
  const mentions = useMemo(() => {
    const byName = new Map<string, MentionEntity>();
    const ids = new Map<string, string | undefined>();
    const types: Record<string, string> = { characters: "character", locations: "location", factions: "faction", organizations: "organization", items: "item", props: "prop" };
    if (isChapterNode) for (const entry of loreEntries ?? []) {
      const meta = entry.metadata;
      const entityType = types[String(meta?.category)];
      const name = entry.title.trim();
      if (!entityType || !name || (meta?.status && meta.status !== "confirmed")) continue;
      const aliases = Array.isArray(meta?.aliases) ? meta.aliases.filter((a): a is string => typeof a === "string") : [];
      ids.set(name, ids.has(name) ? undefined : String(meta?.entryId ?? entry.id.replace(/^jingwei-entry:/, "")));
      byName.set(name, { name, entityType, aliases });
    }
    if (isChapterNode && narrativeStructure.status === "ready") {
      for (const entity of narrativeStructure.data.entities ?? []) {
        const name = entity.canonicalName;
        const entry = byName.get(name);
        byName.set(name, { name, entityType: entry?.entityType ?? entity.entityType,
          aliases: [...new Set([...(entry?.aliases ?? []), ...(entity.aliases ?? [])])] });
      }
    }
    return { entities: [...byName.values()], ids };
  }, [isChapterNode, loreEntries, narrativeStructure]);
  useEffect(() => {
    if (!bookId || !isChapterNode) {
      setStyleProfileSummary(undefined);
      return;
    }
    let cancelled = false;
    let requestId = 0;
    setStyleProfileSummary(undefined);
    const reloadStyle = () => {
      const currentRequest = ++requestId;
      void fetchJson<{ guideText?: string }>(`/api/books/${encodeURIComponent(bookId)}/style/preset`)
        .then((data) => {
          if (!cancelled && currentRequest === requestId) {
            setStyleProfileSummary(data?.guideText?.trim() || undefined);
          }
        })
        .catch(() => {
          if (!cancelled && currentRequest === requestId) setStyleProfileSummary(undefined);
        });
    };
    const handleStyleChange = (event: Event) => {
      if ((event as CustomEvent<{ bookId: string }>).detail?.bookId === bookId) reloadStyle();
    };
    reloadStyle();
    window.addEventListener("novelfork:style-preset-updated", handleStyleChange);
    return () => {
      cancelled = true;
      window.removeEventListener("novelfork:style-preset-updated", handleStyleChange);
    };
  }, [bookId, isChapterNode]);

  useEffect(() => {
    setHistoryEntries(null);
    setHistoryError(null);
  }, [resourceKey]);

  useEffect(() => {
    onCanvasContextChange({
      activeResourceId: node?.id ?? null,
      activeKind: node?.kind ?? null,
      activeTabId: node?.id,
      activeResource: node ? toWorkspaceResourceRef(node) : undefined,
      openTabs: node ? [toOpenResourceTab(node, dirty)] : [],
      dirty,
      saving,
      forgetDraft,
      flushDraft: flushAndVerify,
      contentPreview: content.slice(0, 500),
    });
  }, [content, dirty, saving, forgetDraft, flushAndVerify, node, onCanvasContextChange]);

  // ide:save 自定义事件监听（必须在所有 early return 之前声明，避免 hooks 数量变化）
  useEffect(() => {
    if (!isActive) return;
    const handler = () => { void handleSave(); };
    window.addEventListener("ide:save", handler);
    return () => window.removeEventListener("ide:save", handler);
  }, [handleSave, isActive]);

  // ── 编辑器状态缓存（Tab 切换时保存/恢复滚动位置） ──
  const containerRef = useRef<HTMLDivElement>(null);
  const prevIsActiveRef = useRef(isActive);

  // isActive 从 true → false：保存当前滚动位置
  useLayoutEffect(() => {
    if (prevIsActiveRef.current && !isActive && node) {
      const el = containerRef.current;
      if (el) {
        // 查找内层 TipTap 编辑器滚动容器（ChapterEditor 的 editorRef）
        const inner = el.querySelector<HTMLElement>(".chapter-editor-wrapper");
        saveEditorState(node.id, {
          scrollTop: el.scrollTop,
          scrollLeft: el.scrollLeft,
          innerScrollTop: inner?.scrollTop,
        });
      }
    }
    prevIsActiveRef.current = isActive;
  }, [isActive, node]);

  // isActive 从 false → true：恢复滚动位置（需等待 DOM 渲染完成）
  useEffect(() => {
    if (!prevIsActiveRef.current && isActive && node) {
      const el = containerRef.current;
      if (!el) return;
      const cached = getEditorState(node.id);
      if (!cached) return;
      // requestAnimationFrame 等 display:none → contents 布局完成
      const raf = requestAnimationFrame(() => {
        el.scrollTop = cached.scrollTop;
        el.scrollLeft = cached.scrollLeft;
        if (typeof cached.innerScrollTop === "number") {
          const inner = el.querySelector<HTMLElement>(".chapter-editor-wrapper");
          if (inner) inner.scrollTop = cached.innerScrollTop;
        }
      });
      return () => cancelAnimationFrame(raf);
    }
    // 注意：不更新 prevIsActiveRef，由上方 useLayoutEffect 统一管理
  }, [isActive, node]);
  if (!node) {
    if (bookId) {
      return (
        <DefaultCockpitViewWithGuide
          bookId={bookId}
          bookTitle={nodes.find(n => n.kind === "book")?.title ?? bookId}
          nodes={nodes}
          chapterStageSummary={chapterStageSummary}
          currentChapter={resolveCurrentChapter(nodes)}
          onGuideComplete={onGuideComplete}
          onJumpToChapter={onJumpToChapter}
          studioCleanChrome={studioCleanChrome}
          onCreateFirstChapter={onCreateFirstChapter}
          onSendToNarrator={onSendToNarrator}
        />
      );
    }
    return (
      // 空态模板（设计板 emptybox）：还没有 X。做 Y 即可 Z。
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center" data-testid="canvas-empty-state">
        <span className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <BookOpen className="size-5" strokeWidth={1.8} />
        </span>
        <p className="text-sm font-medium text-foreground">还没有打开的作品。</p>
        <p className="text-xs text-muted-foreground">在左侧「资源」里选一本书，作品总览和章节就会显示在这里。</p>
      </div>
    );
  }

  // Tool panel nodes — render tool panel content directly in canvas
  if (node.kind === "tool" && bookId) {
    const toolPanel = node.metadata?.toolPanel as ToolPanelId | undefined;
    if (toolPanel) {
      return (
        <div className="flex h-full flex-col min-h-0">
          <header className="shrink-0 flex items-center border-b border-border px-4 py-2">
            <h2 className="text-sm font-semibold">{node.title}</h2>
          </header>
          <div className="flex-1 min-h-0 overflow-y-auto p-3">
            <ToolPanelView
              toolPanel={toolPanel}
              bookId={bookId}
              bookPlatform={resolveBookPlatform(nodes)}
              repositoryPath={repositoryPath}
              currentChapter={resolveCurrentChapter(nodes)}
              onJumpToChapter={onJumpToChapter}
              onOpenJingweiEntry={onOpenJingweiEntry}
              onSendToNarrator={onSendToNarrator}
            />
          </div>
        </div>
      );
    }
  }


  // 中央只留稿纸：大纲/设定/记忆/流水线视图已迁入右栏与全屏接管层。
  if (bookId && (node.metadata?.isLoreTrees || node.metadata?.isMemoryCenter || node.metadata?.isWorkflowRun
    || node.kind === "story-progression" || node.id.startsWith("story-progression:") || node.metadata?.isStoryProgression)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center" data-testid="canvas-migrated-hint">
        <p className="text-sm font-medium text-foreground">这个视图已搬进右侧陪写抽屉。</p>
        <p className="text-xs text-muted-foreground">用右栏「大纲与伏笔」「设定与地图」「手机与体检」页签，或底部入口打开工作流与世界地图。</p>
      </div>
    );
  }

  const readonly = writesPaused || node.capabilities.readonly || !node.capabilities.edit || node.capabilities.unsupported;
  const needsHydration = resourceNeedsDetailHydration(node);
  const hydrateError = typeof node.metadata?.detailError === "string" ? node.metadata.detailError : null;

  // 工具栏按钮（可 portal 到外部容器，也可本地渲染）
  const toolbarButtons = (
    <div className="flex items-center gap-1.5">
      {saveError && !saveConflict && <span role="alert" className="text-xs text-destructive truncate max-w-48">保存失败：{saveError}</span>}
      {toolbarSlotRef && !readonly && !needsHydration && <span role="status" className="text-2xs text-muted-foreground">{saving ? "保存中" : saveConflict ? "待核对" : dirty ? "未保存" : "已保存"}</span>}
      <Button variant="ghost" aria-label="保存" title="保存" size="sm" className="min-h-8 min-w-8" disabled={readonly || needsHydration || !dirty || saving || saveConflict} onClick={handleSave}>
        {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
      </Button>
      {isChapterWorkflowNode(node) && (
        <Button size="sm" variant="ghost" className="min-h-8 min-w-8 gap-1" aria-label="生成变体" onClick={() => setVariantsOpen(true)} title="生成变体">
          <GitCompare className="size-3.5" />
        </Button>
      )}
    </div>
  );

  const contextChapterNumber = typeof node.metadata?.chapterNumber === "number" ? node.metadata.chapterNumber : undefined;

  return (
    <div data-draft-pane={draftPane} className="flex h-full flex-col min-h-0">
      {/* Header（IDE 模式下 toolbar 通过 portal 渲染到 EditorTabs 右侧） */}
      {!toolbarSlotRef && (
        <header data-testid="workbench-resource-header" className="shrink-0 border-b border-border px-4 py-2">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-semibold truncate">{node.title}</h2>
              <Badge variant="secondary" className="text-2xs shrink-0">{resourceTypeLabel(node.kind)}</Badge>
              {readonly && <Badge variant="outline" className="text-2xs shrink-0">只读</Badge>}
              {dirty && <Badge className="text-2xs shrink-0 bg-warning/10 text-warning border-warning/20">未保存</Badge>}
              {!dirty && !needsHydration && !readonly && <span className="text-2xs text-muted-foreground">已保存</span>}
            </div>
            {toolbarButtons}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
            <span>资源类型：{node.kind === "story" ? "Story" : resourceTypeLabel(node.kind)}</span>
            {node.path ? <span>真实路径：{node.path}</span> : null}
            <span>读写能力：{readonly ? "只读" : "可编辑"}</span>
            <span>保存状态：{needsHydration ? "待加载" : dirty ? "未保存" : "已保存"}</span>
          </div>
          {readonly && (
            <div className="mt-1 text-2xs text-muted-foreground">
              只读原因：当前资源由合同标记为只读，保存入口已禁用。
            </div>
          )}
        </header>
      )}
      {/* IDE 模式：portal 渲染操作按钮到 EditorTabs 右侧 */}
      {isActive && toolbarSlotRef && toolbarSlotRef.current && createPortal(toolbarButtons, toolbarSlotRef.current)}

      {/* Alerts */}
      {needsHydration && !hydrateError && (
        <div role="alert" className="shrink-0 flex items-center gap-2 bg-warning/10 px-4 py-2 text-xs text-warning">
          <Loader2 className="size-3.5 animate-spin" />
          章节详情未加载，正在加载内容...
        </div>
      )}
      {hydrateError && (
        <div className="shrink-0 flex items-center gap-2 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          <AlertCircle className="size-3.5" />
          加载失败：{hydrateError}
          {onRetryDetail && <Button variant="ghost" size="sm" onClick={() => onRetryDetail(node)}>重新读取</Button>}
        </div>
      )}

      {/* Chapter actions bar（书房纯净模式下不再叠压重复顶栏） */}
      {!studioCleanChrome && node.metadata?.isChapter === true && chapterActions && (
        <div className="shrink-0 border-b border-border px-4 py-2">
          <ChapterActionsBar
            resourceId={String(node.metadata?.resourceId ?? node.id.replace("chapter:", ""))}
            chapterNumber={typeof node.metadata?.chapterNumber === "number" ? node.metadata.chapterNumber : undefined}
            version={typeof node.metadata?.version === "number" ? node.metadata.version : undefined}
            wordCount={typeof node.metadata?.wordCount === "number" ? node.metadata.wordCount : undefined}
            status={typeof node.metadata?.status === "string" ? node.metadata.status : undefined}
            onDelete={chapterActions.onDelete}
            onToggleHistory={async (resourceId) => {
              if (historyEntries) { setHistoryEntries(null); return; }
              setHistoryLoading(true);
              setHistoryError(null);
              try {
                const entries = await chapterActions.onGetHistory(resourceId);
                setHistoryEntries(entries);
              } catch (cause) {
                setHistoryError(cause instanceof Error ? cause.message : "加载历史失败");
              } finally {
                setHistoryLoading(false);
              }
            }}
          />
        </div>
      )}

      {/* Version history panel */}
      {(historyEntries || historyLoading || historyError) && (
        <ResourceHistoryPanel
          entries={historyEntries ?? []}
          loading={historyLoading}
          error={historyError}
          onClose={() => { setHistoryEntries(null); setHistoryError(null); }}
        />
      )}

      {isChapterWorkflowNode(node) && (
        <ChapterStatusBar
          showChapterNumber={!toolbarSlotRef}
          chapterNumber={typeof node.metadata?.chapterNumber === "number" ? node.metadata.chapterNumber : undefined}
          content={content}
          targetWords={resolveChapterWordTarget(node, nodes)}
          language={resolveBookLanguage(nodes)}
          stage={typeof node.metadata?.chapterNumber === "number" ? chapterStageSummary?.[node.metadata.chapterNumber] : undefined}
          onSendToNarrator={onSendToNarrator}
          bookId={bookId}
          revision={typeof node.metadata?.updatedAt === "string" ? node.metadata.updatedAt : typeof node.metadata?.version === "number" ? node.metadata.version : undefined}
        />
      )}

      {backupError && <p role="alert" className="bg-warning/10 px-3 py-2 text-xs">浏览器无法管理临时稿，请在离开前保存或复制正文。</p>}
      {saveConflict && <ChapterConflict key={resourceKey} bookId={bookId} chapterNumber={contextChapterNumber}
        path={chapterNodePath(node)} manuscriptId={manuscriptId} content={content} notice={saveError} recovered={recovered}
        disabled={saving || readonly || writesPaused} onEdit={setContent} onResolve={resolveConflict} />}

      {/* Editor + 本章上下文侧栏 */}
      <div ref={containerRef} className="flex-1 min-h-0 overflow-y-auto">
        <ChapterLocationContext.Provider value={sourcePending ? null : locationRequest}>
          <div className="h-full">
          {needsHydration ? null : node.kind === "jingwei-entry" && jingweiActions && !node.metadata?.fileName ? (() => {
            // 角色类目 → 酒馆风格大屏角色卡（参考 SillyTavern）
            const entryCategory = typeof node.metadata?.category === "string" ? node.metadata.category : "";
            const rawPriorityTier = node.metadata?.priorityTier;
            const priorityTier: "core" | "relevant" | "reference" | "auto" =
              rawPriorityTier === "core" || rawPriorityTier === "relevant" || rawPriorityTier === "reference" ? rawPriorityTier : "auto";
            const entryData = {
              id: String(node.metadata?.entryId ?? node.id.replace("jingwei-entry:", "")),
              title: node.title,
              contentMd: content,
              sectionId: typeof node.metadata?.sectionId === "string" ? node.metadata.sectionId : undefined,
              updatedAt: typeof node.metadata?.updatedAt === "string" ? node.metadata.updatedAt : undefined,
              category: entryCategory || undefined,
              fields: asRecord(node.metadata?.fields),
              priorityTier,
              status: typeof node.metadata?.status === "string" ? node.metadata.status : undefined,
              layer: typeof node.metadata?.layer === "string" ? node.metadata.layer : undefined,
              version: typeof node.metadata?.version === "number" ? node.metadata.version : undefined,
              relatedEntryIds: Array.isArray(node.metadata?.relatedEntryIds) ? node.metadata.relatedEntryIds.filter((id): id is string => typeof id === "string") : undefined,
              aliases: Array.isArray(node.metadata?.aliases) ? node.metadata.aliases.filter((alias): alias is string => typeof alias === "string") : undefined,
              visibility: (node.metadata?.visibility === "global" || node.metadata?.visibility === "nested" ? node.metadata.visibility : "tracked") as "global" | "nested" | "tracked",
              visibleAfterChapter: typeof node.metadata?.visibleAfterChapter === "number" ? node.metadata.visibleAfterChapter : undefined,
              visibleUntilChapter: typeof node.metadata?.visibleUntilChapter === "number" ? node.metadata.visibleUntilChapter : undefined,
              parentId: typeof node.metadata?.parentId === "string" ? node.metadata.parentId : null,
              conflictStatus: (node.metadata?.conflictStatus === "pending" || node.metadata?.conflictStatus === "resolved" ? node.metadata.conflictStatus : "none") as "pending" | "resolved" | "none",
              conflictDetail: typeof node.metadata?.conflictDetail === "string" ? node.metadata.conflictDetail : undefined,
            };
            return (
              <div className="flex h-full min-h-0 flex-col">
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <JingweiEntryEditor
                    bookId={bookId}
                    entry={entryData}
                    sourceLabel={node.metadata?.isNarrativeMemoryEntry ? "大纲与脉络" : "设定与地图"}
                    onSave={jingweiActions.onSave}
                    onDelete={jingweiActions.onDelete}
                    onNavigateToEntry={(entryId) => {
                      if (!onOpenJingweiEntry?.(entryId)) setSaveError(`关联条目不存在或尚未载入：${entryId}`);
                    }}
                  />
                </div>
              </div>
            );
          })() : (
            <ResourceViewer key={resourceKey} node={{ ...(saveNode ?? node), content }} bookId={bookId} language={resolveBookLanguage(nodes)} onSendToNarrator={onSendToNarrator} styleProfileSummary={styleProfileSummary} mentionEntities={mentions.entities} onOpenEntity={onOpenEntityDrawer ? (name) => onOpenEntityDrawer(name, mentions.ids.get(name)) : onOpenEntityDetail} onContentChange={setContent}
              selectionCandidate={typeof node.metadata?.chapterNumber === "number" && selectionCandidate?.chapterNumber === node.metadata.chapterNumber ? selectionCandidate : null}
              onDismissSelectionCandidate={onDismissSelectionCandidate}
              liveChapterStream={chapterStream}
              draftOwnerId={draftOwnerId}
              externalRevision={externalRevision}
              onRestoreChapter={restoreChapter}
              studioCleanChrome={studioCleanChrome}
              onTabComplete={bookId && isChapterWorkflowNode(node) ? async (currentContent, cursorPosition) => {
              const chapterNumber = typeof node.metadata?.chapterNumber === "number" ? node.metadata.chapterNumber : undefined;
              try {
                const data = await fetchJson<{ text?: string; content?: string }>(
                  `/api/books/${encodeURIComponent(bookId)}/inline-write`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(buildTabCompleteRequestBody(currentContent, cursorPosition, chapterNumber)),
                  },
                );
                return data.text ?? data.content ?? null;
              } catch { return null; }
            } : undefined} />
          )}
        </div>
        </ChapterLocationContext.Provider>

      </div>

      {/* 变体面板（右侧抽屉） */}
      {isChapterWorkflowNode(node) && (
        <Sheet open={variantsOpen} onOpenChange={setVariantsOpen}>
          <SheetContent side="right" className="w-[400px] sm:w-[480px] overflow-y-auto">
            <SheetHeader>
              <SheetTitle>变体对比</SheetTitle>
            </SheetHeader>
            <div className="p-4">
              <VariantsPanel bookId={bookId ?? ""} onClose={() => setVariantsOpen(false)} />
            </div>
          </SheetContent>
        </Sheet>
      )}

      {/* T4b 改章 stale 横幅：dirty 时防抖比对指纹，提示重结算；没有叙述者通道时不装作能重结算 */}
      {isChapterWorkflowNode(node) && bookId && dirty && typeof node.metadata?.chapterNumber === "number" && content.trim() && (
        <Suspense fallback={null}>
          <ChapterSettlementBanner
            bookId={bookId}
            chapterNumber={node.metadata.chapterNumber}
            content={content}
            {...(onSendToNarrator
              ? { onAskResettle: () => { sendNarratorRequest(onSendToNarrator, `请对第 ${node.metadata?.chapterNumber} 章重新执行 ${toWireToolName("memory.settle")}（action=chapter，force=true），正文已修改需要刷新叙事记忆。`); } }
              : {})}
          />
        </Suspense>
      )}

      {/* 章节体检工具栏（书房纯净模式已整合至单层码字工具条与左下折叠抽屉，不再叠压底栏） */}
      {!studioCleanChrome && isChapterWorkflowNode(node) && bookId && (
        <ChapterToolbar
          bookId={bookId}
          chapterNumber={typeof node.metadata?.chapterNumber === "number" ? node.metadata.chapterNumber : undefined}
          content={content}
          bookPlatform={resolveBookPlatform(nodes)}
          onApplyContent={setContent}
          onSendToNarrator={onSendToNarrator}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// DefaultCockpitViewWithGuide — 新书显示引导或书房起笔案头，已完成引导显示 Cockpit
// ---------------------------------------------------------------------------

function DefaultCockpitViewWithGuide({
  bookId,
  bookTitle,
  nodes,
  chapterStageSummary,
  currentChapter,
  onGuideComplete,
  onJumpToChapter,
  studioCleanChrome = false,
  onCreateFirstChapter,
  onSendToNarrator,
}: {
  bookId: string;
  bookTitle: string;
  nodes?: readonly WorkbenchResourceNode[];
  chapterStageSummary?: Readonly<Record<number, ChapterStageStatus>>;
  currentChapter?: number;
  onGuideComplete?: (outcome?: GuidedSetupOutcome) => void;
  onJumpToChapter?: (chapterNumber: number, quote?: string) => void;
  studioCleanChrome?: boolean;
  onCreateFirstChapter?: () => void;
  onSendToNarrator?: (message: string) => Promise<void> | void;
}) {
  // 判据与写作侧栏的起书引导卡共用（new-book-guide-state），两处不会各说各话。
  const hasChapters = containsChapterNode(nodes);
  const guideCompleted = useNewBookGuideCompleted(bookId) || hasChapters;
  const [expandGuide, setExpandGuide] = useState(false);

  const handleGuideComplete = useCallback((outcome?: GuidedSetupOutcome) => {
    markNewBookGuideCompleted(bookId);
    setExpandGuide(false);
    // outcome 带着 Skills 推荐与题材簇，供上层交给叙述者做建书收尾编排。
    onGuideComplete?.(outcome);
  }, [bookId, onGuideComplete]);

  if (guideCompleted) {
    return <DefaultCockpitView bookId={bookId} chapterStageSummary={chapterStageSummary} currentChapter={currentChapter} onJumpToChapter={onJumpToChapter} />;
  }

  if (!studioCleanChrome) {
    return <NewBookGuide bookId={bookId} bookTitle={bookTitle} onComplete={handleGuideComplete} {...(onSendToNarrator ? { onSendToNarrator } : {})} />;
  }

  return (
    <div className="h-full overflow-y-auto bg-background p-6" data-testid="studio-newbook-desk">
      <div className="mx-auto max-w-[680px] space-y-5">
        {/* 和纸信纸起笔案头卡：不再用 10 问霸屏挡死书房 */}
        <div
          className="rounded-lg border border-border bg-[var(--nf-paper,var(--card))] p-6 shadow-xs"
          style={{
            backgroundImage:
              "repeating-linear-gradient(to bottom, transparent 0, transparent 31px, var(--nf-grid, rgba(46,107,80,0.12)) 31px, var(--nf-grid, rgba(46,107,80,0.12)) 32px)",
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge variant="outline" className="bg-card/80 text-primary border-primary/30">
              书房起笔案头
            </Badge>
            <span className="text-2xs text-muted-foreground">可直接铺纸开写，也可先定题材与大纲</span>
          </div>
          <h2 className="nf-display mt-3 text-xl font-bold text-foreground">《{bookTitle}》已备好笔墨</h2>
          <p className="mt-1.5 text-xs leading-6 text-muted-foreground">
            左侧是本书的章节目录，右侧是专属叙述者助手。选择最顺手的方式起笔：
          </p>

          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            {onCreateFirstChapter ? (
              <Button type="button" size="sm" onClick={onCreateFirstChapter} data-testid="desk-create-first-chapter">
                铺开稿纸 · 新建第 1 章
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setExpandGuide((v) => !v)}
              data-testid="desk-toggle-guide"
            >
              {expandGuide ? "收起创作十问向导" : "填写创作十问 & 扫榜选材（可选）"}
            </Button>
            {onSendToNarrator ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  sendNarratorRequest(onSendToNarrator,
                    `我刚创建新书《${bookTitle}》，请先结合本书设定帮我推演黄金三章开篇冲突、核心卖点与第 1 章镜头蓝图。`,
                  );
                }}
              >
                让右侧叙述者构思黄金三章
              </Button>
            ) : null}
          </div>
        </div>

        {expandGuide ? (
          <div className="rounded-lg border border-border bg-card p-4 shadow-xs">
            <NewBookGuide bookId={bookId} bookTitle={bookTitle} onComplete={handleGuideComplete} {...(onSendToNarrator ? { onSendToNarrator } : {})} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// DefaultCockpitView — 作品状态仪表盘 + 经纬浏览 + 可展开面板
// ---------------------------------------------------------------------------

interface OverviewStats {
  volumeProgress: { current: number; total: number; percent: number };
  foreshadowing: { planted: number; recovered: number; recoveryRate: number };
  activePlotLines: number;
  wordCount: { total: number };
  chapterCount: number;
}

function StatCard({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg bg-card p-3 tabular-nums">
      <div className="text-2xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-lg font-semibold">{value}</div>
      <div className="text-2xs text-muted-foreground">{sub}</div>
    </div>
  );
}

function DefaultCockpitView({ bookId, currentChapter, onJumpToChapter, chapterStageSummary }: { bookId: string; chapterStageSummary?: Readonly<Record<number, ChapterStageStatus>>; currentChapter?: number; onJumpToChapter?: (chapterNumber: number) => void }) {
  const [stats, setStats] = useState<OverviewStats | null>(null);

  // Fetch overview stats
  useEffect(() => {
    let active = true;
    fetchJson<OverviewStats>(`/api/books/${encodeURIComponent(bookId)}/overview-stats`)
      .then(data => { if (active && data) setStats(data); })
      .catch(() => {});
    return () => { active = false; };
  }, [bookId]);

  return (
    <div className="flex h-full flex-col min-h-0">
      {stats && (
        <div className="shrink-0 grid grid-cols-3 gap-2 px-3 pt-3 pb-2">
          <StatCard
            label="章节进度" value={`${stats.chapterCount} 章`}
            sub={`目标 ${stats.volumeProgress.total} · ${stats.volumeProgress.percent}%`}
          />
          <StatCard
            label="伏笔回收" value={`${stats.foreshadowing.recoveryRate}%`}
            sub={`埋 ${stats.foreshadowing.planted} / 收 ${stats.foreshadowing.recovered}`}
          />
          <StatCard
            label="总字数"
            value={stats.wordCount.total >= 10000 ? `${(stats.wordCount.total / 10000).toFixed(1)} 万字` : `${stats.wordCount.total.toLocaleString()} 字`}
            sub="作品累计正文"
          />
          <div className="col-span-3 rounded-lg border border-border bg-card px-3 py-2">
            <div className="flex items-center justify-between text-2xs text-muted-foreground mb-1">
              <span>卷进度</span>
              <span>{stats.volumeProgress.current} / {stats.volumeProgress.total}</span>
            </div>
            <div className="h-1.5 rounded-full bg-muted overflow-hidden">
              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.min(stats.volumeProgress.percent, 100)}%` }} />
            </div>
          </div>
        </div>
      )}

      {/* 主区域：驾驶舱概览（近期章节结果 + 待处理伏笔，与左侧经纬视图不重复） */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        <CockpitOverview bookId={bookId} chapterStageSummary={chapterStageSummary} />
      </div>

      {/* 底部状态条（纯信息展示，设置入口已移至 ActivityBar） */}
      <StatusBar bookId={bookId} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// CockpitOverview — 驾驶舱主区：近期章节结果 + 待处理伏笔（真实接口，不与经纬视图重复）
// ---------------------------------------------------------------------------

interface CockpitListItem {
  id: string;
  chapterNumber?: number;
  text?: string;
  title?: string;
  sourceChapter?: number;
  status?: string;
}

function CockpitOverview({ bookId, chapterStageSummary }: { bookId: string; chapterStageSummary?: Readonly<Record<number, ChapterStageStatus>> }) {
  const [chapterResults, setChapterResults] = useState<CockpitListItem[]>([]);
  const [hooks, setHooks] = useState<CockpitListItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      fetchJson<{ items?: CockpitListItem[] }>(`/api/books/${encodeURIComponent(bookId)}/cockpit/recent-chapter-results?limit=8`).catch(() => null),
      fetchJson<{ items?: CockpitListItem[] }>(`/api/books/${encodeURIComponent(bookId)}/cockpit/open-hooks?limit=8`).catch(() => null),
    ]).then(([chapters, hk]) => {
      if (!active) return;
      setChapterResults(Array.isArray(chapters?.items) ? chapters.items : []);
      setHooks(Array.isArray(hk?.items) ? hk.items : []);
      setLoading(false);
    });
    return () => { active = false; };
  }, [bookId]);

  if (loading) {
    return <div className="flex items-center justify-center py-12"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  }

  return (
    <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2">
      {/* 近期章节结果 */}
      <section className="rounded-lg border border-border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold text-foreground">近期章节结果</h3>
        {chapterResults.length === 0 ? (
          <p className="text-xs text-muted-foreground">还没有章节结果，写完一章后会出现。</p>
        ) : (
          <ul className="space-y-2">
            {chapterResults.map(item => (
              <li key={item.id} className="rounded-md bg-muted/40 p-2 text-xs">
                <div className="font-medium text-foreground">{item.title || item.id}</div>
                <div className="mt-1 text-2xs text-muted-foreground">状态：{resolveOverviewChapterStatus(item, chapterStageSummary)}</div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 待处理伏笔 */}
      <section className="rounded-lg border border-border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold text-foreground">待处理伏笔</h3>
        {hooks.length === 0 ? (
          <p className="text-xs text-muted-foreground">暂无待回收伏笔。</p>
        ) : (
          <ul className="space-y-1">
            {hooks.map((h) => (
              <li key={h.id} className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/40">
                <span className="mt-0.5 size-1.5 shrink-0 rounded-full bg-warning" />
                <span className="line-clamp-2 flex-1 text-muted-foreground">{(h.text || "").replace(/^pending hooks：/, "").trim() || "（空）"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function PenLineIcon() {
  return <FileText className={`size-3.5 shrink-0 ${toneIconClass(RESOURCE_TYPE_TONE.draft)}`} />;
}
