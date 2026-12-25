/**
 * IdeWorkbench — 书房写作工作台
 *
 * 单书工作台：左栏章节目录、中栏稿纸、右栏叙述者对话。
 * 世界地图、大纲、角色设定、工作流、拆书库与本书设置通过中栏浮层打开，
 * 「← 回到稿纸」一键回写。内层章节目录栏底部固定工作流与本书设置入口。
 */
import { Component, Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  deriveWorkbenchActiveFocus,
  workbenchFocusKey,
  type WorkbenchActiveFocus,
} from "../workbench-focus";
import { Allotment, type AllotmentHandle } from "allotment";
import "allotment/dist/style.css";
import {
  FolderTree, X,
  Clock, PlusCircle, Search, Feather, Lightbulb, MessageSquare, PenLine,
  BookOpen, Route, TriangleAlert, Maximize2, Minimize2,
  ArrowLeft, Clapperboard, Settings2, PanelLeftClose, PanelLeftOpen,
  type LucideIcon,
} from "lucide-react";
import { ChapterLocationContext, RETURN_TO_MANUSCRIPT_EVENT, type ChapterLocation } from "./chapter-location";
import { WorkbenchCanvas, type WorkbenchCanvasContext } from "../WorkbenchCanvas";
import { WorkbenchResourceTree, type ChapterAuditBadgeInfo } from "../WorkbenchResourceTree";
import type { WorkbenchResourceNode } from "../useWorkbenchResources";
import { createLoreTreesNode, createMemoryCenterNode, createStoryProgressionNode, createToolSectionNodes, createWorkflowNode } from "../useWorkbenchResources";
import { groupEntriesByCategory, memoryFactLabel } from "../lore-workspace-split";
import type { ChapterActionHandlers } from "../WorkbenchCanvas";
import type { LiveChapterStreamInfo, SelectionCandidate } from "../resource-viewers/ChapterEditor";
import type { JingweiEntrySavePayload } from "../JingweiEntryEditor";
import { EditorTabs } from "./EditorTabs";
import { useIdeTabs, type TabKind, type TabView } from "./use-ide-tabs";
import { mapBookFileEntryToNode, useBookFileTree } from "./use-book-file-tree";
import type { BookWritingStateSummary } from "../../../handlers/writing-state-shared";
import type { BookSettingsSection } from "../panels/BookSettingsPanel";
import type { DissectChapterTarget } from "../DissectLibraryPanel";
import { ChapterDirectorySidebar, chapterNodePath, normalizeChapterDirectoryPath, type ChapterDirectoryMutation, type ChapterDirectoryChange, type ChapterStageStatus, type PlannedOutlineChapterItem, type VolumeGroupMeta } from "../ChapterDirectorySidebar";
import type { ResourceSaveBaseline, ResourceSaveResult, SaveResource } from "../use-resource-autosave";
import { useNarrativeStructure } from "../useNarrativeStructure";
import { emitDeepLinkFocus } from "../deep-link-focus";
import { storylineTabForCategory, type StorylineSubTab } from "./sidebar-tabs-model";
import type { StoryProgressionView } from "../StoryProgressionCanvas";
import { CompanionRail } from "../CompanionRail";
import type { LoreCardOpenRequest } from "../LoreCompanion";
import { QualityCenterPanel } from "../panels/QualityCenterPanel";
import { BookCreationReminderBar } from "../book-creation/BookCreationReminderBar";
import { notifyBookCreationChanged } from "../book-creation/book-creation-client";
import { ChapterRippleNotice } from "../book-creation/ChapterRippleNotice";
import { fetchChapterRipplePreview, type ChapterRippleBlueprint } from "../continuity-check-client";
// 只取宽度常量（纯数据模块，不带地图包体）：浮层判断中栏是否摆得下地图三栏。
import { ATLAS_COMFORTABLE_WIDTH } from "../world-studio/atlas-layout";
import { dispatchWritingProgress } from "../writing-progress-event";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";
import type { WorkbenchDeepLinkTarget } from "../deep-link";
import { useChapterReconcile, type ChapterCursor } from "../use-chapter-reconcile";
import type { GuidedSetupOutcome } from "../NewBookGuide";
import { resourceDisplayTitle } from "../chapter-display-title";
import { buildOnboardingRequestMessage } from "../onboarding-request";
import { useIdeKeybindings } from "./use-ide-keybindings";
import { usePanelManager, VIEW_IDS, type ViewId } from "./use-panel-manager";
import { UnifiedSearchDialog, SearchReturnBanner, type UnifiedSearchMode } from "./search";
import { useWorkbenchSearch } from "./use-workbench-search";
import { SearchReference } from "./SearchReference";
import { useIdeCommands } from "./use-ide-commands";
import { clearAllEditorStates, clearEditorState } from "./editor-state-cache";
import { useWorkbenchDialogs } from "./use-workbench-dialogs";
import { useWorkbenchLeaveGuard } from "../use-workbench-leave-guard";
import { toast } from "@/components/ui/toast";
import {
  IDE_DRAFT_COMFORTABLE_MIN_WIDTH,
  IDE_EDITOR_MIN_WIDTH,
  IDE_SIDEBAR_DEFAULT_WIDTH,
  IDE_SIDEBAR_MIN_WIDTH,
  ideLayoutModeFromWidth,
  ideOuterLayoutSizesToArray,
  idePanesUseOverlay,
  initialIdeLayoutMode,
  loadIdeLayoutSizes,
  loadIdePanePreferences,
  mergeIdeLayoutSizes,
  resolveIdePaneVisibility,
  resolveOuterPaneSizes,
  saveIdeLayoutSizes,
  saveIdePanePreferences,
  type IdeLayoutMode,
  type IdePanePreferences,
} from "./ide-layout-state";
import { IdePaneResizeHandle } from "./IdePaneResizeHandle";
import { enterFocusMode, exitFocusMode, FOCUS_MODE_IDLE, type FocusModeState } from "./focus-mode";

// 重型中栏浮层全部按需懒加载，减轻首屏写作台包体压力。
const LazyWorldMapStudio = lazy(() => import("../world-studio/WorldMapStudio").then(({ WorldMapStudio }) => ({ default: WorldMapStudio })));
const LazyBookWorkflowStudio = lazy(() => import("../BookWorkflowStudio").then(({ BookWorkflowStudio }) => ({ default: BookWorkflowStudio })));
const LazyDissectLibraryPanel = lazy(() => import("../DissectLibraryPanel").then(({ DissectLibraryPanel }) => ({ default: DissectLibraryPanel })));
const LazyPracticeWorkshopPanel = lazy(() => import("../practice/PracticeWorkshopPanel").then(({ PracticeWorkshopPanel }) => ({ default: PracticeWorkshopPanel })));
const LazyStoryProgressionCanvas = lazy(() => import("../StoryProgressionCanvas").then(({ StoryProgressionCanvas }) => ({ default: StoryProgressionCanvas })));
const LazyLoreCompanion = lazy(() => import("../LoreCompanion").then(({ LoreCompanion }) => ({ default: LoreCompanion })));
const LazyBookSettingsPanel = lazy(() => import("../panels/BookSettingsPanel").then(({ BookSettingsPanel }) => ({ default: BookSettingsPanel })));
const LazyNewBookGuide = lazy(() => import("../NewBookGuide").then(({ NewBookGuide }) => ({ default: NewBookGuide })));

/**
 * T3 · 提拔回写的大纲 fields 合并：保留 volumeNumber/goal 等既有字段，
 * 仅写入 targetChapterNumber。纯函数，供回写链路与单测共用。
 */
export function buildTargetChapterFields(
  existing: Record<string, unknown> | undefined,
  chapterNumber: number,
): Record<string, unknown> {
  return { ...(existing ?? {}), targetChapterNumber: chapterNumber };
}

/** WorkbenchResourceNode.kind → Tab 图标用的 TabKind（导出仅供测试核对映射表） */export function toTabKind(node: WorkbenchResourceNode): TabKind {
  if (node.kind === "story-progression" || node.metadata?.isStoryProgression) return "story-map";
  if (node.metadata?.isWorkflowRun) return "tool";
  if (node.metadata?.isNarrativeMemoryEntry) return "memory-entry";
  if (node.metadata?.isFile && !node.metadata?.isChapter) return "file";
  switch (node.kind) {
    case "chapter": return "chapter";
    case "jingwei":
    case "jingwei-section":
    case "jingwei-entry": return "jingwei-entry";
    // 大纲/设定 markdown 按文档呈现
    case "story": return "file";
    // 叙事线/故事脉络类挂到 story-map 图谱图标
    case "narrative-line":
    case "storyline": return "story-map";
    case "tool":
    case "tool-group": return "tool";
    default: return "other";
  }
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || target.isContentEditable || target.closest("[contenteditable='true'], .ProseMirror") !== null;
}

// 静态设定 vs 章后推进的切分由 CATEGORY_META.defaultLayer 单一表态，
// 见 ../lore-workspace-split.ts；此处不再维护第二份分类名单或标题黑名单。

function isImageFilePath(path: string): boolean {
  return /\.(png|jpe?g|gif|svg|webp)$/i.test(path);
}

async function ensureOk(response: Response, fallback: string): Promise<Response> {
  if (response.ok) return response;
  let message = fallback;
  try {
    const payload = await response.json() as { error?: string; message?: string };
    message = payload.error ?? payload.message ?? message;
  } catch {
    message = `${fallback} (${response.status})`;
  }
  throw new Error(message);
}

function copyDestinationFor(sourcePath: string, targetDir: string): string {
  const sourceName = sourcePath.split(/[\\/]/).pop() ?? "copy";
  const baseDestination = targetDir ? `${targetDir}/${sourceName}` : sourceName;
  if (baseDestination !== sourcePath) return baseDestination;
  const dot = sourceName.lastIndexOf(".");
  const stem = dot > 0 ? sourceName.slice(0, dot) : sourceName;
  const ext = dot > 0 ? sourceName.slice(dot) : "";
  return targetDir ? `${targetDir}/${stem} copy${ext}` : `${stem} copy${ext}`;
}

// ── Types ──────────────────────────────────────────────

export type SidebarView = ViewId;
export type StudioWorkbenchZone = "lore" | "outline" | "write" | "workflow" | "dissect" | "settings";

const STUDIO_ZONE_TITLES: Readonly<Record<StudioWorkbenchZone, string>> = {
  lore: "立书 · 设定与地图",
  outline: "谋篇 · 大纲与脉络",
  write: "写章",
  workflow: "流水线",
  dissect: "养料 · 拆书与文风",
  settings: "本书设置",
};

export interface WorkbenchOpenRequest {
  readonly bookId: string;
  readonly node: WorkbenchResourceNode;
  readonly seq: number;
}

export interface WorkbenchFocusRequest {
  readonly bookId: string;
  readonly tab: StorylineSubTab;
  readonly seq: number;
}

/** 统一深链请求（T2.3）：结果卡跳转五步流程页面并定位条目。每个 seq 只消费一次。 */
export interface WorkbenchDeepLinkRequest {
  readonly bookId: string;
  readonly target: WorkbenchDeepLinkTarget;
  readonly seq: number;
}

export interface IdeWorkbenchProps {
  bookId?: string;
  draftOwnerId?: string;
  chapterCursor?: ChapterCursor;
  repositoryPath?: string;
  nodes: readonly WorkbenchResourceNode[];
  selectedNode: WorkbenchResourceNode | null;
  /**
   * 宿主要求打开的资源（叙述者结果卡「在画布打开」、叙述者面板里点开的章节）。
   * 每个 seq 只处理一次；bookId 与当前书不同的请求忽略。
   */
  openRequest?: WorkbenchOpenRequest | null;
  /** 宿主要求切到「大纲与脉络」画布的某一页（如对话结果卡「在大纲与脉络打开时间线」）；seq 变化才生效。 */
  focusRequest?: WorkbenchFocusRequest | null;
  /** 统一深链跳转请求（结果卡定位章节/设定/大纲/伏笔/文风/拆书文档）；seq 变化才生效。 */
  deepLinkRequest?: WorkbenchDeepLinkRequest | null;
  onOpen: (node: WorkbenchResourceNode) => void;
  onDeselectNode?: () => void;
  onSave: SaveResource;
  onCanvasContextChange?: (context: WorkbenchCanvasContext) => void;
  /** 左中栏画布焦点变化时同步给宿主（T2.4），用于右栏跟随胶囊与轻量焦点上下文。 */
  onActiveFocusChange?: (focus: WorkbenchActiveFocus | null) => void;
  /** 注册宿主导航前的未保存确认；true 放行，false 阻止，卸载时传 null。 */
  onBeforeLeaveChange?: (guard: (() => Promise<boolean>) | null) => void;
  onCreateChapter?: () => void;
  onGuideComplete?: (outcome?: GuidedSetupOutcome) => void;
  chapterActions?: ChapterActionHandlers;
  /** 固定在陪写栏标题下，空会话也保留新建对话入口。 */
  chatNoticeSlot?: ReactNode;
  chatSlot?: ReactNode;
  /** 宿主按当前书籍可信绑定提供的原生项目设置。 */
  projectSettingsSlot?: ReactNode;
  /** 本书设置里「去『套路 › 工作流』修改」：由宿主决定怎么跳转。 */
  onOpenWorkflows?: () => void;
  onOpenGlobalDissect?: (target: DissectChapterTarget) => void;
  onBackToShelf?: () => void;
  onSwitchToAgent?: () => void;
  /** 写作视图的「生成蓝图 / 直接写章」：把已确认的指示交给当前叙述者执行。 */
  onSendToNarrator?: (message: string) => Promise<void> | void;
  /** 只追加到当前会话草稿，不发送。 */
  onPrefillNarrator?: (text: string) => void;
  bookSessions?: readonly { id: string; title: string; updatedAt?: string }[];
  activeSessionId?: string | null;
  onSwitchSession?: (sessionId: string) => void;
  onCreateSession?: () => void;
  /** Runtime facade only provides semantic workspace resources, not legacy file APIs. */
  runtimeProductMode?: boolean;
  /** Authenticated product fetch for book-scoped auxiliary panels. */
  runtimeFetch?: (input: string, init?: RequestInit) => Promise<unknown>;
  /** 叙述者结果卡送回的选区改写候选；经 Canvas 传给候选章打开的编辑器。 */
  selectionCandidate?: SelectionCandidate | null;
  onDismissSelectionCandidate?: () => void;
  liveChapterStream?: LiveChapterStreamInfo | null;
  /** 外层书房侧栏当前选中的创作分区（缺省为「写正文」）。 */
  activeZone?: StudioWorkbenchZone;
  dissectMode?: "practice";
  dissectDocPath?: string;
  onZoneChange?: (zone: StudioWorkbenchZone) => void;
  /** 新建章节等资源落盘后通知上层静默重载工作区。 */
  onResourceCreated?: () => void | Promise<void>;
}

// ── ViewContainer 定义（VS Code 风格：每个 Sidebar 视图的元数据） ──

const SIDEBAR_VIEWS: { id: SidebarView; icon: LucideIcon; label: string; title: string }[] = [
  // resources 是唯一仍可见的内层面板：写章分区的章节目录（含原始文件），章节/文件/工具标签都落在这里。
  { id: "resources", icon: FolderTree, label: "资源", title: "章节目录" },
  // 以下三项是历史视图名：内层窄侧栏面板已下线，label/title 改为对应的真实外层创作分区，
  // 仅用于空态兜底文案与覆盖层标题（这些视图实际由分区全屏工作区承载）。
  { id: "characters-lore", icon: BookOpen, label: "立书 · 设定与地图", title: "角色册、人物表与设定条目" },
  { id: "storyline", icon: Route, label: "谋篇 · 大纲与脉络", title: "章节、语境与故事演进" },
  { id: "skills-style", icon: Feather, label: "养料 · 拆书与文风", title: "写作技能与文风" },
];

function filePathOf(node: WorkbenchResourceNode): string {
  return String(node.metadata?.filePath ?? node.metadata?.chapterPath ?? node.path ?? "").replace(/\\/g, "/");
}

export function loadedFileKey(bookId: string | undefined, nodeId: string): string {
  return `${bookId ?? "global"}:${nodeId}`;
}

type ChapterIdentity = Omit<ChapterDirectoryMutation, "action">;

function chapterIdentity(node: WorkbenchResourceNode): ChapterIdentity | undefined {
  if (node.kind !== "chapter") return undefined;
  const relativePath = chapterNodePath(node);
  const chapterNumber = typeof node.metadata?.chapterNumber === "number"
    ? node.metadata.chapterNumber
    : Number(/^chapter:(\d+)$/u.exec(node.id)?.[1] ?? /^(\d{1,9})[_-]/u.exec(relativePath?.split("/").at(-1) ?? "")?.[1]);
  return { relativePath, chapterNumber: chapterNumber > 0 ? chapterNumber : undefined };
}

function sameChapter(left: ChapterIdentity, right: ChapterIdentity): boolean {
  return left.relativePath && right.relativePath
    ? left.relativePath === right.relativePath
    : left.chapterNumber !== undefined && left.chapterNumber === right.chapterNumber;
}

type WorkspaceFileRead = { manuscriptId?: string | null; content?: string; chapterContentHash?: string };

function withFileContent(node: WorkbenchResourceNode, content: string, chapterContentHash?: string, manuscriptId?: string | null): WorkbenchResourceNode {
  const metadata: NonNullable<WorkbenchResourceNode["metadata"]> = { ...node.metadata, detailSource: "detail" };
  // 正文与修订标识来自同一个响应，不能沿用旧正文的标识。
  delete metadata.detailError;
  delete metadata.chapterContentHash;
  if (chapterContentHash !== undefined) metadata.chapterContentHash = chapterContentHash;
  if (manuscriptId !== undefined) metadata.manuscriptId = manuscriptId;
  return { ...node, content, metadata };
}

/** 从文件树采集 chapters/ 下的附注/作者说/章节说文件（已与正文章号章节隔离，排除 index.json 等元数据文件）。 */
function collectChapterNoteNodes(
  nodes: readonly WorkbenchResourceNode[],
  withinChapters = false,
): WorkbenchResourceNode[] {
  const result: WorkbenchResourceNode[] = [];
  for (const node of nodes) {
    const path = filePathOf(node);
    const inChapters = withinChapters || path === "chapters" || path.startsWith("chapters/");
    if (inChapters && node.kind === "file" && !node.metadata?.isDirectory) {
      const fileName = (path.split("/").pop() ?? node.title).toLowerCase();
      if (/\.(?:md|txt)$/u.test(fileName) && !fileName.startsWith(".")) {
        result.push(node);
      }
    }
    if (node.children) {
      result.push(...collectChapterNoteNodes(node.children, inChapters));
    }
  }
  return result;
}
/** 从文件树或工作区资源树采集正文章节节点，不读取正文，也不带入其它目录。 */
export function collectChapterTreeNodes(
  nodes: readonly WorkbenchResourceNode[],
  withinChapters = false,
): WorkbenchResourceNode[] {
  const result: WorkbenchResourceNode[] = [];
  for (const node of nodes) {
    const path = filePathOf(node);
    const inChapters = withinChapters || path === "chapters" || path.startsWith("chapters/");
    const children = node.children ? collectChapterTreeNodes(node.children, inChapters) : [];
    if (node.kind === "chapter") {
      result.push(children.length > 0 ? { ...node, children } : node);
      continue;
    }
    if (!inChapters && children.length === 0) continue;
    if (node.metadata?.isDirectory === true || children.length > 0) {
      result.push(children.length > 0 ? { ...node, children } : node);
    }
  }
  return result;
}

function collectCategoryNodes(
  nodes: readonly WorkbenchResourceNode[],
  category: string,
): WorkbenchResourceNode[] {
  const result: WorkbenchResourceNode[] = [];
  for (const node of nodes) {
    if (node.metadata?.category === category) {
      result.push(node);
      continue;
    }
    if (node.children) result.push(...collectCategoryNodes(node.children, category));
  }
  return result;
}

// ── Main Component ──────────────────────────────────────

/**
 * 经纬条目保存的请求体（从 IdeWorkbench 的 onSave 抽出，便于单测）。
 * 字段规则与抽出前逐行一致；expectedVersion（T-24）随保存回传，服务端据此拒绝覆盖别处的修改。
 */
export function buildJingweiEntryBody(payload: JingweiEntrySavePayload): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: payload.title,
    contentMd: payload.contentMd,
  };
  if (payload.priorityTier !== undefined) body.priorityTier = payload.priorityTier;
  if (payload.layer !== undefined) body.layer = payload.layer;
  if (payload.status !== undefined) body.status = payload.status;
  if (payload.category !== undefined) body.category = payload.category;
  if (payload.aliases !== undefined) body.aliases = payload.aliases;
  if (payload.relatedEntryIds !== undefined) body.relatedEntryIds = payload.relatedEntryIds;
  if (payload.fields !== undefined) body.fields = payload.fields;
  if (payload.visibility !== undefined || payload.visibleAfterChapter !== undefined || payload.visibleUntilChapter !== undefined) {
    body.visibilityRule = {
      type: payload.visibility ?? "tracked",
      ...(payload.visibleAfterChapter != null ? { visibleAfterChapter: payload.visibleAfterChapter } : {}),
      ...(payload.visibleUntilChapter != null ? { visibleUntilChapter: payload.visibleUntilChapter } : {}),
    };
  }
  if (payload.expectedVersion !== undefined) body.expectedVersion = payload.expectedVersion;
  return body;
}

export function IdeWorkbench({
  bookId,
  draftOwnerId,
  chapterCursor,
  repositoryPath,
  nodes,
  selectedNode,
  openRequest,
  focusRequest,
  deepLinkRequest,
  onOpen,
  onSave,
  onCanvasContextChange,
  onActiveFocusChange,
  onBeforeLeaveChange,
  onGuideComplete,
  chapterActions,
  chatNoticeSlot,
  chatSlot,
  projectSettingsSlot,
  onOpenWorkflows,
  onOpenGlobalDissect,
  onBackToShelf,
  onSwitchToAgent,
  onSendToNarrator,
  onPrefillNarrator,
  bookSessions,
  activeSessionId,
  onSwitchSession,
  onCreateSession,
  runtimeProductMode = false,
  runtimeFetch,
  selectionCandidate,
  onDismissSelectionCandidate,
  liveChapterStream,
  activeZone,
  dissectMode,
  dissectDocPath,
  onZoneChange,
  onResourceCreated,
}: IdeWorkbenchProps) {
  const [creatingChapter, setCreatingChapter] = useState(false);
  const [creatingNote, setCreatingNote] = useState(false);
  // 写正文分区中间全宽两态：写正文（和纸信纸） / 事实核对（写章筹备整页已随表单后台下线）
  const [writeCenterMode, setWriteCenterMode] = useState<"draft" | "quality">("draft");
  const draftVisible = writeCenterMode !== "quality" || !bookId;
  // --- Layout state ---
  const directoryPaneId = useId();
  const layoutStorageId = bookId ?? "global";
  const initialLayoutSizes = useMemo(() => loadIdeLayoutSizes(layoutStorageId), [layoutStorageId]);
  const initialPanePrefs = useMemo(() => loadIdePanePreferences(layoutStorageId), [layoutStorageId]);
  const initialMode = typeof window === "undefined"
    ? "comfortable"
    : initialIdeLayoutMode(window.innerWidth, 0);
  const [layoutMode, setLayoutMode] = useState<IdeLayoutMode>(initialMode);
  const [sidebarVisible, setSidebarVisible] = useState(() => resolveIdePaneVisibility(initialMode, initialPanePrefs).sidebar);
  const [chatVisible, setChatVisible] = useState(() => resolveIdePaneVisibility(initialMode, initialPanePrefs).chat);
  const sidebarVisibleRef = useRef(sidebarVisible);
  sidebarVisibleRef.current = sidebarVisible;
  const chatVisibleRef = useRef(chatVisible);
  chatVisibleRef.current = chatVisible;
  // 抽屉整体折叠成窄边条（宽屏）/覆盖层收起（窄屏）——chatVisible 管显隐，本状态管折叠。
  const [railCollapsed, setRailCollapsed] = useState(() => initialPanePrefs.railCollapsed ?? false);
  const railAutoCollapsedRef = useRef(false);
  const railCollapsedRef = useRef(railCollapsed);
  railCollapsedRef.current = railCollapsed;
  const [focusMode, setFocusMode] = useState<FocusModeState>(FOCUS_MODE_IDLE);
  const focusModeRef = useRef(focusMode);
  focusModeRef.current = focusMode;
  // 地图和其它中栏视图互斥；按书及当前分区限定地图请求，旧书不会继承定位。
  const [centerOverlay, setBaseCenterOverlay] = useState<"outline-fullscreen" | "lore" | "workflow" | "dissect" | "settings" | "new-book-guide" | null>(null);
  const [worldMapRequest, setWorldMapRequest] = useState<{ bookId: string; zone: StudioWorkbenchZone; entryId: string | null; seq: number } | null>(null);
  const worldMapSeqRef = useRef(0);
  const setCenterOverlay = useCallback((kind: typeof centerOverlay) => {
    setWorldMapRequest(null);
    setBaseCenterOverlay(kind);
  }, []);
  // 右栏设定卡外部打开请求（深链 / 图谱实体 / 世界地图点条目）；seq 递增保真重复跳转。
  const [loreCardRequest, setLoreCardRequest] = useState<LoreCardOpenRequest | null>(null);
  const loreCardSeqRef = useRef(0);
  const requestLoreCard = useCallback((entryId: string) => {
    loreCardSeqRef.current += 1;
    setLoreCardRequest({ entryId, seq: loreCardSeqRef.current });
  }, []);
  const [showSettings, updateShowSettings] = useState(false);
  const layoutSizesRef = useRef(initialLayoutSizes);
  const desktopPanePrefsRef = useRef<IdePanePreferences>(initialPanePrefs);
  const updateDesktopPanePrefs = useCallback((patch: IdePanePreferences) => {
    const next: IdePanePreferences = { ...desktopPanePrefsRef.current, ...patch };
    desktopPanePrefsRef.current = next;
    saveIdePanePreferences(layoutStorageId, next);
  }, [layoutStorageId]);
  const layoutHostRef = useRef<HTMLDivElement>(null);
  const outerSplitHostRef = useRef<HTMLDivElement>(null);
  const outerAllotmentRef = useRef<AllotmentHandle>(null);
  const directoryPaneRef = useRef<HTMLDivElement>(null);
  const [outerSplitWidth, setOuterSplitWidth] = useState<number | null>(null);
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState(() => initialLayoutSizes.sidebar);
  const [previewSidebarWidth, setPreviewSidebarWidth] = useState<number | null>(null);
  const manualSidebarOverrideRef = useRef<{ storageId: string; outerWidth: number | null; sidebar: number } | null>(null);
  const layoutModeRef = useRef(layoutMode);
  layoutModeRef.current = layoutMode;
  const prevLayoutStorageIdRef = useRef(layoutStorageId);
  useLayoutEffect(() => {
    layoutSizesRef.current = initialLayoutSizes;
    desktopPanePrefsRef.current = initialPanePrefs;
    if (prevLayoutStorageIdRef.current !== layoutStorageId) {
      prevLayoutStorageIdRef.current = layoutStorageId;
      manualSidebarOverrideRef.current = null;
      setPreviewSidebarWidth(null);
      setPreferredSidebarWidth(initialLayoutSizes.sidebar);
      if (!focusModeRef.current.active) {
        const visibility = resolveIdePaneVisibility(layoutModeRef.current, initialPanePrefs);
        setSidebarVisible(visibility.sidebar);
        setChatVisible(visibility.chat);
        setRailCollapsed(initialPanePrefs.railCollapsed ?? false);
      }
    }
  }, [initialLayoutSizes, initialPanePrefs, layoutStorageId]);

  useLayoutEffect(() => {
    const host = outerSplitHostRef.current;
    if (!host) return;
    const measure = () => {
      const width = host.getBoundingClientRect().width;
      setOuterSplitWidth(width > 0 ? Math.floor(width) : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const activeManualSidebarWidth =
    manualSidebarOverrideRef.current
    && manualSidebarOverrideRef.current.storageId === layoutStorageId
    && manualSidebarOverrideRef.current.outerWidth === outerSplitWidth
      ? manualSidebarOverrideRef.current.sidebar
      : null;

  const [resolvedSidebarWidth, resolvedEditorWidth] = useMemo(
    () =>
      resolveOuterPaneSizes(preferredSidebarWidth, outerSplitWidth, {
        manualSidebarWidth: previewSidebarWidth ?? activeManualSidebarWidth,
        fallbackEditor: layoutSizesRef.current.editor,
      }),
    [preferredSidebarWidth, outerSplitWidth, previewSidebarWidth, activeManualSidebarWidth],
  );

  const effectiveOuterTotal = outerSplitWidth ?? (preferredSidebarWidth + layoutSizesRef.current.editor);
  const sidebarMaxInteractiveWidth = Math.max(IDE_SIDEBAR_MIN_WIDTH, effectiveOuterTotal - IDE_EDITOR_MIN_WIDTH);

  const commitSidebarWidth = useCallback((nextSidebar: number, nextEditor?: number) => {
    manualSidebarOverrideRef.current = { storageId: layoutStorageId, outerWidth: outerSplitWidth, sidebar: nextSidebar };
    setPreviewSidebarWidth(null);
    setPreferredSidebarWidth(nextSidebar);
    const computedEditor = nextEditor ?? (outerSplitWidth ? Math.max(IDE_EDITOR_MIN_WIDTH, outerSplitWidth - nextSidebar) : layoutSizesRef.current.editor);
    const next = mergeIdeLayoutSizes([nextSidebar, computedEditor], layoutSizesRef.current);
    layoutSizesRef.current = next;
    saveIdeLayoutSizes(layoutStorageId, next);
  }, [layoutStorageId, outerSplitWidth]);

  const handleOuterLayoutDragEnd = useCallback((sizes: number[]) => {
    const next = mergeIdeLayoutSizes(sizes, layoutSizesRef.current);
    manualSidebarOverrideRef.current = { storageId: layoutStorageId, outerWidth: outerSplitWidth, sidebar: next.sidebar };
    setPreviewSidebarWidth(null);
    setPreferredSidebarWidth(next.sidebar);
    layoutSizesRef.current = next;
    saveIdeLayoutSizes(layoutStorageId, next);
  }, [layoutStorageId, outerSplitWidth]);

  const handleOuterLayoutReset = useCallback(() => {
    manualSidebarOverrideRef.current = null;
    setPreviewSidebarWidth(null);
    setPreferredSidebarWidth(IDE_SIDEBAR_DEFAULT_WIDTH);
    const [resetSidebar, resetEditor] = resolveOuterPaneSizes(IDE_SIDEBAR_DEFAULT_WIDTH, outerSplitWidth, {
      fallbackEditor: layoutSizesRef.current.editor,
    });
    const next = mergeIdeLayoutSizes([IDE_SIDEBAR_DEFAULT_WIDTH, resetEditor], layoutSizesRef.current);
    layoutSizesRef.current = next;
    saveIdeLayoutSizes(layoutStorageId, next);
    outerAllotmentRef.current?.resize([resetSidebar, resetEditor]);
  }, [layoutStorageId, outerSplitWidth]);

  useEffect(() => {
    const host = layoutHostRef.current;
    if (!host) return;
    const applyWidth = (width: number) => {
      const nextMode = ideLayoutModeFromWidth(width);
      if (nextMode === layoutModeRef.current) return;
      layoutModeRef.current = nextMode;
      setLayoutMode(nextMode);
      if (focusModeRef.current.active) return;
      const visibility = resolveIdePaneVisibility(nextMode, desktopPanePrefsRef.current);
      setSidebarVisible(visibility.sidebar);
      setChatVisible(visibility.chat);
    };
    applyWidth(host.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") applyWidth(width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  // 写作视图「一键修」跳设置时要落到具体分区（如 Writing Skills），不是只打开长表单。
  const [settingsSection, setSettingsSection] = useState<BookSettingsSection | undefined>(undefined);
  const [settingsFocusSeq, setSettingsFocusSeq] = useState(0);
  const [dissectOpen, setDissectOpen] = useState(false);
  // 拆书库浮层内的两种用途：读拆书笔记 / 刻意练笔（同属「养料」，共用一个全屏入口）。
  const [dissectOverlayMode, setDissectOverlayMode] = useState<"dissect" | "practice" | "personal">(
    activeZone === "dissect" && dissectMode ? dissectMode : "dissect",
  );
  const [dissectDocRequest, setDissectDocRequest] = useState<{ bookId: string; path: string } | null>(null);
  const requestedDissectPath = dissectDocRequest?.bookId === bookId
    ? dissectDocRequest?.path
    : activeZone === "dissect" ? dissectDocPath : undefined;
  const dissectOpenRef = useRef(dissectOpen); dissectOpenRef.current = dissectOpen;
  const dissectDirtyRef = useRef<string | null>(null);
  const handleDissectDirty = useCallback((title: string | null) => { dissectDirtyRef.current = title; }, []);
  const [splitNodeId, updateSplitNodeId] = useState<string | null>(null);
  const splitDraftRef = useRef<{ dirty: boolean; saving: boolean; title: string; forgetDraft?: () => void }>({ dirty: false, saving: false, title: "分屏正文" });
  const primaryDraftsRef = useRef(new Map<string, Pick<WorkbenchCanvasContext, "dirty" | "saving" | "forgetDraft" | "flushDraft">>());
  const writesInFlightRef = useRef(new Set<{ bookId?: string; node: WorkbenchResourceNode }>());
  const [chapterMutation, setChapterMutation] = useState<{ bookId?: string; matches: (node: WorkbenchResourceNode) => boolean } | null>(null);
  const chapterMutationRef = useRef(chapterMutation);
  const [fileClipboard, setFileClipboard] = useState<{ node: WorkbenchResourceNode; mode: "copy" | "cut" } | null>(null);

  // 拆书库的读文件走宿主 runtimeFetch（Runtime 权限链），缺省回退到直连 fetch。
  const dissectLibraryFetch = useCallback(async (input: string, init?: RequestInit): Promise<unknown> => {
    if (runtimeFetch) return runtimeFetch(input, init);
    const response = await fetch(input, init);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(typeof payload?.error === "string" ? payload.error : "拆书库请求失败"), { status: response.status });
    return payload;
  }, [runtimeFetch]);

  // 文件/条目操作的产品内弹层，取代浏览器原生 confirm/prompt/alert。
  // confirm/prompt/alert 由 useCallback 稳定，可安全进入依赖数组。
  const { confirm: confirmDialog, prompt: promptDialog, alert: alertDialog, element: dialogElement } = useWorkbenchDialogs();

  // --- Command Palette state ---
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMode, setPaletteMode] = useState<UnifiedSearchMode>("commands");

  // --- 命令式面板管理(纯 DOM 操作,学 VS Code CompositePart) ---
  const overlayPanes = idePanesUseOverlay(layoutMode);
  const { activeView, showPanel: revealPanel, hostRef, getContainer, ready: panelsReady } = usePanelManager("resources", overlayPanes ? "overlay" : "split");
  // handleOpen 需要在不重建 callback 链的前提下读取当前视图（它被 handleOpenJingweiEntry/
  // handleJumpToChapter/handleResourceAction 等层层引用，activeView 进依赖会全链路重建）。
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;

  // --- Tabs ---
  // activeView 本身就是当前七个 ActivityBar ViewId 之一，直接作为 Tab 归属值。
  const tabView: TabView = activeView;
  const ideTabs = useIdeTabs(bookId, tabView);
  const ideTabsRef = useRef(ideTabs);
  ideTabsRef.current = ideTabs;

  const guardLeave = useWorkbenchLeaveGuard(JSON.stringify([bookId, activeView]), confirmDialog);
  const dirtyTabTitles = useCallback(() => [...ideTabsRef.current.tabs.filter(tab => tab.dirty).map(tab => tab.title), ...(dissectDirtyRef.current ? [dissectDirtyRef.current] : [])], []);
  useLayoutEffect(() => {
    if (!onBeforeLeaveChange) return;
    let registered = true;
    onBeforeLeaveChange(async () => {
      if (!registered) return false;
      const titles = dirtyTabTitles();
      if (splitDraftRef.current.dirty) titles.push(splitDraftRef.current.title);
      let allowed = false;
      await guardLeave(titles, () => {
        if (!registered) return;
        if (titles.length) {
          for (const draft of primaryDraftsRef.current.values()) if (draft.dirty) draft.forgetDraft?.();
          if (splitDraftRef.current.dirty) splitDraftRef.current.forgetDraft?.();
        }
        allowed = true;
      });
      // 回调更换/撤销后，即使原弹窗确认同意，也不能替新宿主导航放行。
      return registered && allowed;
    });
    return () => {
      registered = false;
      onBeforeLeaveChange(null);
    };
  }, [dirtyTabTitles, guardLeave, onBeforeLeaveChange]);
  const showPanel = useCallback((view: SidebarView) => {
    // 稿纸常驻后，切侧栏视图或拆书浮层都不再卸载画布，无需再为切视图弹未保存确认。
    setDissectOpen(false);
    revealPanel(view);
  }, [revealPanel]);
  const setShowSettings = useCallback((value: boolean | ((current: boolean) => boolean)) => {
    // 设置以中栏浮层呈现，稿纸在其下保活，不存在「打开设置丢草稿」的场景。
    updateShowSettings(typeof value === "function" ? value(showSettings) : value);
  }, [showSettings]);
  const setSplitNodeId = useCallback((nodeId: string | null) => {
    void guardLeave(nodeId !== splitNodeId && splitDraftRef.current.dirty ? [splitDraftRef.current.title] : [], () => {
      if (nodeId !== splitNodeId && splitDraftRef.current.dirty) splitDraftRef.current.forgetDraft?.();
      if (nodeId !== splitNodeId) splitDraftRef.current = { dirty: false, saving: false, title: "分屏正文" };
      updateSplitNodeId(nodeId);
    });
  }, [guardLeave, splitNodeId]);

  // --- Portal container for toolbar (WorkbenchCanvas → EditorTabs) ---
  const toolbarSlotRef = useRef<HTMLDivElement>(null);

  // --- Lore / 叙事记忆分类树（始终加载,面板始终 mount） ---
  const [jingweiSections, setJingweiSections] = useState<WorkbenchResourceNode[]>([]);
  const [narrativeMemorySections, setNarrativeMemorySections] = useState<WorkbenchResourceNode[]>([]);
  const [serverWritingSummary, setServerWritingSummary] = useState<BookWritingStateSummary | null>(null);
  const loreLoadGenerationRef = useRef(0);
  const loreLoadAbortRef = useRef<AbortController | null>(null);
  const loadLoreSections = useCallback(async () => {
    if (!bookId) return;
    const generation = ++loreLoadGenerationRef.current;
    loreLoadAbortRef.current?.abort();
    const controller = new AbortController();
    loreLoadAbortRef.current = controller;
    try {
      const fetchJson = runtimeFetch ?? (async (input: string, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (!response.ok) throw new Error(`请求失败：${response.status}`);
        return response.json();
      });
      const [entRes, factsRes, writeStateRes] = await Promise.all([
        fetchJson(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries`, { signal: controller.signal }),
        fetchJson(`/api/books/${encodeURIComponent(bookId)}/narrative-memory/facts`, { signal: controller.signal }).catch((error) => {
          if (controller.signal.aborted) throw error;
          return { facts: [] };
        }),
        fetchJson(`/api/books/${encodeURIComponent(bookId)}/write/state`, { signal: controller.signal }).catch(() => null),
      ]);
      if (controller.signal.aborted || generation !== loreLoadGenerationRef.current) return;
      if (writeStateRes && typeof writeStateRes === "object" && "summary" in writeStateRes && writeStateRes.summary) {
        setServerWritingSummary(writeStateRes.summary as BookWritingStateSummary);
      }
      const entries: Array<{
        id: string;
        title: string;
        category?: string;
        contentMd?: string;
        sectionId?: string;
        fields?: Record<string, unknown>;
        priorityTier?: "auto" | "core" | "relevant" | "reference";
        relatedEntryIds?: string[];
        aliases?: string[];
        visibility?: "global" | "tracked" | "nested";
        visibleAfterChapter?: number | null;
        visibleUntilChapter?: number | null;
        parentId?: string | null;
        status?: string;
        layer?: string;
        version?: number;
        updatedAt?: string;
        conflictStatus?: string;
        conflictDetail?: string;
      }> = entRes?.entries ?? [];
      const memoryFacts: Array<{ id: string; subject: string; predicate: string; object: string; category: string; evidenceText?: string; sourceId?: string; sourceChapter?: number }> = factsRes?.facts ?? [];

      const toEntryNode = (e: typeof entries[number]): WorkbenchResourceNode => ({
        id: `jingwei-entry:${e.id}`,
        kind: "jingwei-entry" as const,
        title: e.title,
        content: e.contentMd ?? "",
        capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
        metadata: {
          entryId: e.id,
          sectionId: e.sectionId,
          isJingweiEntry: true,
          category: e.category,
          fields: e.fields,
          priorityTier: e.priorityTier,
          relatedEntryIds: e.relatedEntryIds,
          aliases: e.aliases,
          visibility: e.visibility,
          visibleAfterChapter: e.visibleAfterChapter,
          visibleUntilChapter: e.visibleUntilChapter,
          parentId: e.parentId,
          status: e.status,
          layer: e.layer,
          version: e.version,
          updatedAt: e.updatedAt,
          conflictStatus: e.conflictStatus,
          conflictDetail: e.conflictDetail,
        },
      });
      const toMemoryFactNode = (fact: typeof memoryFacts[number]): WorkbenchResourceNode => ({
        id: `memory-fact:${fact.id}`,
        kind: "file" as const,
        title: fact.subject,
        content: fact.object,
        capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        metadata: { isNarrativeMemoryEntry: true, category: fact.category, sourceId: fact.sourceId, predicate: fact.predicate, evidenceText: fact.evidenceText },
      });

      // 经纬树分「设定」+「推进」两分区：层级归属由 CATEGORY_META.defaultLayer
      // 表态（见 lore-workspace-split）。动态分类（卷纲/伏笔/章摘要等）进「推进」，
      // 不混叙事记忆；一键修跳 outline 也定位到这里。
      const toCategoryNode = (group: { category: string; name: string; entries: typeof entries }): WorkbenchResourceNode => ({
        id: `jingwei-cat:${group.category}`,
        kind: "group" as const,
        title: `${group.name} (${group.entries.length})`,
        capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        metadata: { category: group.category },
        children: group.entries.map((e) => toEntryNode(e)),
      });
      const settingsGroups = groupEntriesByCategory(entries, "settings");
      const progressGroups = groupEntriesByCategory(entries, "progress");
      const nodes: WorkbenchResourceNode[] = [
        ...(settingsGroups.length > 0 ? [{
          id: "jingwei-workspace-settings",
          kind: "group" as const,
          title: "设定",
          capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          metadata: { workspace: "settings" as const },
          children: settingsGroups.map((g) => toCategoryNode({ category: g.category, name: g.name, entries: g.entries as typeof entries })),
        } satisfies WorkbenchResourceNode] : []),
        ...(progressGroups.length > 0 ? [{
          id: "jingwei-workspace-progress",
          kind: "group" as const,
          title: "推进",
          capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          metadata: { workspace: "progress" as const },
          children: progressGroups.map((g) => toCategoryNode({ category: g.category, name: g.name, entries: g.entries as typeof entries })),
        } satisfies WorkbenchResourceNode] : []),
      ];
      const factsByCategory = new Map<string, typeof memoryFacts>();
      for (const fact of memoryFacts) {
        const bucket = factsByCategory.get(fact.category);
        if (bucket) bucket.push(fact);
        else factsByCategory.set(fact.category, [fact]);
      }
      const memoryNodes: WorkbenchResourceNode[] = [...factsByCategory.entries()]
        .sort(([a], [b]) => memoryFactLabel(a).localeCompare(memoryFactLabel(b), "zh-CN"))
        .map(([category, facts]) => ({
          id: `memory-cat:${category}`,
          kind: "group" as const,
          title: `${memoryFactLabel(category)} (${facts.length})`,
          capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          metadata: { category, isNarrativeMemoryEntry: true },
          children: facts.map((fact) => toMemoryFactNode(fact)),
        }));
      setJingweiSections(nodes);
      setNarrativeMemorySections(memoryNodes);
    } catch {
      if (controller.signal.aborted || generation !== loreLoadGenerationRef.current) return;
      setJingweiSections([]);
      setNarrativeMemorySections([]);
    } finally {
      if (loreLoadAbortRef.current === controller) loreLoadAbortRef.current = null;
    }
  }, [bookId, runtimeFetch]);

  useEffect(() => {
    void loadLoreSections();
    return () => {
      loreLoadGenerationRef.current += 1;
      loreLoadAbortRef.current?.abort();
    };
  }, [loadLoreSections]);

  // Runtime books use the same bound, server-authorized IDE filesystem gateway
  // as standalone books. The semantic workspace resources remain available to
  // auxiliary panels, but never replace the visible directory tree.
  const fileTree = useBookFileTree(bookId, Boolean(bookId));
  const refreshFileTree = fileTree.refresh;
  const resourceFileNodes = fileTree.nodes;
  const { state: narrativeStructureState, reload: reloadNarrativeStructure } = useNarrativeStructure(bookId);
  const [chapterAuditSummary, setChapterAuditSummary] = useState<Record<number, ChapterAuditBadgeInfo>>({});
  const [chapterStageSummary, setChapterStageSummary] = useState<Record<number, ChapterStageStatus>>({});

  const loadChapterAuditSummary = useCallback(async () => {
    if (!bookId) {
      setChapterAuditSummary({});
      setChapterStageSummary({});
      return;
    }
    const fetcher = runtimeFetch ?? (async (input: string) => {
      const res = await fetch(input);
      if (!res.ok) return {};
      return res.json();
    });
    const [auditRes, freshnessRes] = await Promise.allSettled([
      fetcher(`/api/books/${encodeURIComponent(bookId)}/narrative-memory/audit-issues/summary`),
      fetcher(`/api/books/${encodeURIComponent(bookId)}/narrative-memory/settlement-freshness`),
    ]);
    if (auditRes.status === "fulfilled") {
      const payload = auditRes.value as {
        chapters?: Array<{ chapterNumber?: unknown; issueCount?: unknown; criticalCount?: unknown; stale?: unknown }>;
      } | null;
      const next: Record<number, ChapterAuditBadgeInfo> = {};
      for (const item of payload?.chapters ?? []) {
        if (typeof item.chapterNumber === "number" && Number.isInteger(item.chapterNumber) && item.chapterNumber > 0) {
          next[item.chapterNumber] = {
            issueCount: typeof item.issueCount === "number" ? item.issueCount : 0,
            criticalCount: typeof item.criticalCount === "number" ? item.criticalCount : 0,
            stale: item.stale === true,
          };
        }
      }
      setChapterAuditSummary(next);
    }
    if (freshnessRes.status === "fulfilled") {
      const payload = freshnessRes.value as {
        chapters?: Array<{ chapterNumber?: unknown; status?: unknown }>;
      } | null;
      const nextStages: Record<number, ChapterStageStatus> = {};
      for (const item of payload?.chapters ?? []) {
        if (
          typeof item.chapterNumber === "number"
          && Number.isInteger(item.chapterNumber)
          && item.chapterNumber > 0
          && (item.status === "uncommitted" || item.status === "unsettled" || item.status === "stale" || item.status === "fresh" || item.status === "unknown")
        ) {
          nextStages[item.chapterNumber] = item.status;
        }
      }
      setChapterStageSummary(nextStages);
    }
  }, [bookId, runtimeFetch]);

  useEffect(() => {
    void loadChapterAuditSummary();
  }, [loadChapterAuditSummary]);

  // 工作台级领域热刷新（T2.2）：章节/记忆/大纲/伏笔/经纬变更后重拉文件树与结构；
  // 150ms 合并防抖。scope 过滤避免 style/mechanism 等无关域也触发全量重拉。
  useWritingProgressRefresh(bookId, () => {
    void loadLoreSections();
    refreshFileTree();
    reloadNarrativeStructure();
    void loadChapterAuditSummary();
  }, { scopes: ["chapter", "memory", "outline", "hooks", "jingwei", "world-map", "prep"], debounceMs: 150 });
  useWritingProgressRefresh(bookId, notifyBookCreationChanged, { scopes: ["outline", "jingwei"], debounceMs: 150 });

  // 有正文章节 → 自动跳过建书引导
  useEffect(() => {
    if (!bookId) return;
    // fileTree.nodes 里有 kind="chapter" 的子节点 = 有正文
    const hasChapters = fileTree.nodes.some(n =>
      n.children?.some(c => c.kind === "chapter")
    );
    if (hasChapters) {
      try { localStorage.setItem(`novelfork:guide-completed:${bookId}`, "true"); } catch { /* ignore */ }
    }
  }, [bookId, fileTree.nodes]);

  // --- Derived ---
  const bookRoot = useMemo(() => nodes.find(n => n.kind === "book"), [nodes]);

  /**
   * 作者配置的单章目标字数（book.json chapterWordCount）。
   * 只从 book 节点 metadata 里读真实值；读不到就是 0，由下游显示"未知"而不是编个默认值。
   */
  const bookChapterWordTarget = useMemo(() => {
    const book = bookRoot?.metadata?.book as { chapterWordCount?: unknown } | undefined;
    const target = Number(book?.chapterWordCount);
    return Number.isFinite(target) && target > 0 ? target : 0;
  }, [bookRoot]);

  const bookTargetChapters = useMemo(() => {
    const book = bookRoot?.metadata?.book as { targetChapters?: unknown } | undefined;
    const target = Number(book?.targetChapters);
    return Number.isFinite(target) && target > 0 ? target : undefined;
  }, [bookRoot]);

  // 分析工具节点（「资源」侧栏的分析工具分区 + Tab 解析都需要）
  const toolNodes = useMemo(() => {
    const root = createToolSectionNodes();
    return root.children ?? [];
  }, []);

  const outlineTreeNodes = useMemo(() => collectCategoryNodes(jingweiSections, "outline"), [jingweiSections]);
  // 外部（命令面板、写作视图一键修、对话结果卡）要求「大纲与脉络」全屏分区落在某一页：
  // 不再唤醒被隐藏的旧「故事推进」窄侧栏，而是以 seq 递增的请求驱动 StoryProgressionCanvas 切页签。
  const [outlineFocus, setOutlineFocus] = useState<{ view: StoryProgressionView; seq: number }>({ view: "overview", seq: 0 });
  // 章后事实中央面板节点（IA 收敛后的唯一权威入口；侧栏只放轻量摘要卡）。
  const memoryCenterNode = useMemo(() => (bookId ? createMemoryCenterNode(bookId) : null), [bookId]);
  // 故事推进大屏画布的默认节点（evolution 视图）；侧栏跳转会以带 preferredView 的节点覆盖缓存。
  const storyProgressionNode = useMemo(() => (bookId ? createStoryProgressionNode(bookId) : null), [bookId]);
  // 「设定图谱」合成节点：不在资源树里，登记进 resourceMap，Tab 才解析得到（含刷新后恢复的 Tab），否则画布停在书籍总览。
  const loreTreesNode = useMemo(() => (bookId ? createLoreTreesNode(bookId) : null), [bookId]);
  // 「工作流」合成节点（写作视图的中央标签）：同理登记进 resourceMap，刷新后恢复的标签才不会空白。
  const workflowNode = useMemo(() => (bookId ? createWorkflowNode(bookId) : null), [bookId]);

  const resourceMap = useMemo(() => {
    const map = new Map<string, WorkbenchResourceNode>();
    const walk = (n: WorkbenchResourceNode) => { map.set(n.id, n); n.children?.forEach(walk); };
    (nodes as WorkbenchResourceNode[]).forEach(walk);
    // 文件树节点也加入，使点击文件能解析 activeNode
    fileTree.nodes.forEach(walk);
    jingweiSections.forEach(walk);
    narrativeMemorySections.forEach(walk);
    // 工具节点也加入，使点击工具能解析 activeNode → 渲染真实工具面板
    toolNodes.forEach(walk);
    if (memoryCenterNode) map.set(memoryCenterNode.id, memoryCenterNode);
    if (storyProgressionNode) map.set(storyProgressionNode.id, storyProgressionNode);
    if (loreTreesNode) map.set(loreTreesNode.id, loreTreesNode);
    if (workflowNode) map.set(workflowNode.id, workflowNode);
    return map;
  }, [nodes, fileTree.nodes, jingweiSections, narrativeMemorySections, toolNodes, memoryCenterNode, storyProgressionNode, loreTreesNode, workflowNode]);

  // 文件树节点点击后加载的内容缓存；key 带 bookId，避免跨书复用同名资源。
  const [loadedFiles, setLoadedFiles] = useState<Map<string, WorkbenchResourceNode>>(new Map());
  const [rippleNotice, setRippleNotice] = useState<{
    bookId: string;
    generation: number;
    request: number;
    editedChapter: number;
    affectedBlueprints: readonly ChapterRippleBlueprint[];
  } | null>(null);
  const latestRippleRequestRef = useRef(0);
  const fileReadGenerationRef = useRef(0);
  const fileReadControllersRef = useRef(new Map<AbortController, WorkbenchResourceNode>());
  const restoredWorkspaceNodesRef = useRef(new Map<string, WorkbenchResourceNode | undefined>());
  const currentBookIdRef = useRef(bookId);
  currentBookIdRef.current = bookId;
  const bookScope = useMemo(() => ({ bookId }), [bookId]);
  const mountedBookScope = useRef<typeof bookScope | null>(null);
  const abortFileReads = useCallback(() => {
    fileReadGenerationRef.current += 1;
    for (const controller of fileReadControllersRef.current.keys()) controller.abort();
    fileReadControllersRef.current.clear();
  }, []);
  useLayoutEffect(() => {
    mountedBookScope.current = bookScope;
    abortFileReads();
    restoredWorkspaceNodesRef.current.clear();
    primaryDraftsRef.current.clear();
    chapterMutationRef.current = null;
    setChapterMutation(null);
    setLoadedFiles(new Map());
    setRippleNotice(null);
    setJingweiSections([]);
    setNarrativeMemorySections([]);
    setServerWritingSummary(null);
    setLoreCardRequest(null);
    setWorldMapRequest(null);
    setLocationRequest(null);
    clearAllEditorStates();
    return () => {
      mountedBookScope.current = null;
      abortFileReads();
    };
  }, [abortFileReads, bookScope]);

  const resolveTabNode = useCallback((id: string) => {
    const node = resourceMap.get(id);
    // Runtime 工作区刷新给出了已对账的正式正文，不能让早先的文件读取缓存覆盖它。
    const key = loadedFileKey(bookId, id);
    const restoredFrom = restoredWorkspaceNodesRef.current;
    if (runtimeProductMode && node?.kind === "chapter" && id.startsWith("chapter:") && typeof node.content === "string"
      && !(restoredFrom.has(key) && restoredFrom.get(key) === node)) return node;
    return loadedFiles.get(key) ?? node ?? null;
  }, [bookId, loadedFiles, resourceMap, runtimeProductMode]);
  const readWorkspaceFile = useCallback(async (path: string, signal: AbortSignal): Promise<WorkspaceFileRead> => {
    const url = `/api/books/${encodeURIComponent(bookId ?? "")}/files/read?path=${encodeURIComponent(path)}`;
    if (runtimeFetch) return await runtimeFetch(url, { signal }) as WorkspaceFileRead;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`请求失败：${response.status}`);
    return response.json() as Promise<WorkspaceFileRead>;
  }, [bookId, runtimeFetch]);
  const isChapterMutationPaused = (node: WorkbenchResourceNode | null) => Boolean(
    node && chapterMutation?.bookId === bookId && chapterMutation?.matches(node),
  );
  const activeNode = ideTabs.activeTabId ? resolveTabNode(ideTabs.activeTabId) : null;
  const [locationRequest, setLocationRequest] = useState<ChapterLocation | null>(null);
  const locationSeqRef = useRef(0);
  useEffect(() => {
    if (locationRequest && (locationRequest.bookId !== bookId || !draftVisible)) {
      setLocationRequest(null);
    }
  }, [bookId, draftVisible, locationRequest]);
  const splitNode = splitNodeId ? resolveTabNode(splitNodeId) : null;

  // 多实例条件渲染：收集所有需要保持 mount 的 Tab 节点
  const multiTabNodes = useMemo(() => {
    return ideTabs.tabs
      .map(tab => {
        const node = resolveTabNode(tab.id);
        if (!node) return null;
        return { tabId: tab.id, node };
      })
      .filter((x): x is { tabId: string; node: WorkbenchResourceNode } => x !== null);
  }, [ideTabs.tabs, resolveTabNode]);

  // 章节文件对账：叙述者的通用写工具、Runtime 编辑器、外部编辑器改过的章节，服务端补做附带动作后
  // 这里刷新面板；已打开且没有未保存修改的章节读到新正文后原地替换，有未保存修改的只提示，不覆盖作者的输入。
  const loadedFilesRef = useRef(loadedFiles);
  loadedFilesRef.current = loadedFiles;
  useChapterReconcile(bookId, (changes, { reset }) => {
    dispatchWritingProgress({ reason: "chapter-reconcile", ...(bookId ? { bookId } : {}) });
    // 变更不全（服务重启或落后太多）时只刷新面板，不动已打开的标签，避免误丢作者的输入。
    if (reset || !bookId) return;
    const changedPaths = new Set(changes.map((change) => normalizeChapterDirectoryPath(change.path)));
    const dirtyTitles: string[] = [];
    const openIds = new Set(ideTabsRef.current.tabs.map((tab) => tab.id));
    if (splitNodeId) openIds.add(splitNodeId);
    for (const id of openIds) {
      const key = loadedFileKey(bookId, id);
      const node = loadedFilesRef.current.get(key);
      const filePath = node && chapterNodePath(node);
      // 还没读入过内容的标签，激活时自然会读到新正文。
      if (!node || !filePath || !changedPaths.has(filePath) || isChapterMutationPaused(node)) continue;
      const isBusy = () => {
        const draft = primaryDraftsRef.current.get(key);
        return draft?.dirty || draft?.saving || ideTabsRef.current.tabs.find((tab) => tab.id === id)?.dirty
          || (splitNodeId === id && (splitDraftRef.current.dirty || splitDraftRef.current.saving));
      };
      if (isBusy()) {
        dirtyTitles.push(node.title);
        continue;
      }
      const generation = fileReadGenerationRef.current;
      const controller = new AbortController();
      fileReadControllersRef.current.set(controller, node);
      // 读到完整的新版本再替换，不能用暂时的空正文刷新编辑器。
      void readWorkspaceFile(filePath, controller.signal).then(({ content, chapterContentHash, manuscriptId }) => {
        if (typeof content !== "string" || controller.signal.aborted || generation !== fileReadGenerationRef.current || isBusy()) return;
        setLoadedFiles((previous) => previous.get(key) === node
          ? new Map(previous).set(key, withFileContent(node, content, chapterContentHash, manuscriptId))
          : previous);
      }).catch(() => { /* 下一次对账或重新打开时再读 */ })
        .finally(() => fileReadControllersRef.current.delete(controller));
    }
    if (dirtyTitles.length > 0) {
      toast(`「${dirtyTitles.join("」「")}」已在别处被修改；未保存的内容已保留，请先核对最新版本。`, "info");
    }
  }, undefined, chapterCursor);

  // 首次打开、恢复标签与分屏共用同一条详情读取路径。换书、关页、保存后丢弃迟到结果。
  const readTab = useCallback((node: WorkbenchResourceNode) => {
    const filePath = node.metadata?.filePath ?? (node.kind === "chapter" ? chapterNodePath(node) : undefined);
    if (!bookId || typeof filePath !== "string") return;
    const cacheKey = loadedFileKey(bookId, node.id);
    const previous = loadedFilesRef.current.get(cacheKey);
    const generation = fileReadGenerationRef.current;
    const controller = new AbortController();
    fileReadControllersRef.current.set(controller, node);
    const publish = (loaded: WorkbenchResourceNode) => {
      if (controller.signal.aborted || generation !== fileReadGenerationRef.current || currentBookIdRef.current !== bookId) return;
      setLoadedFiles(prev => prev.get(cacheKey) === previous ? new Map(prev).set(cacheKey, loaded) : prev);
    };
    void readWorkspaceFile(filePath, controller.signal).then(data => {
      if (typeof data?.content !== "string" || (node.metadata?.chapterStamp && !data.chapterContentHash)) {
        throw new Error("未读到完整正文和版本，请重试。");
      }
      publish(withFileContent(node, data.content, data.chapterContentHash, data.manuscriptId));
    }).catch(error => {
      if (previous?.metadata?.detailSource === "detail") return;
      publish({ ...node, metadata: { ...node.metadata, detailError: error instanceof Error ? error.message : String(error) } });
    }).finally(() => fileReadControllersRef.current.delete(controller));
    return () => controller.abort();
  }, [bookId, readWorkspaceFile]);

  useEffect(() => {
    const cancel: (() => void)[] = [];
    for (const id of new Set([ideTabs.activeTabId, splitNodeId, ...ideTabs.tabs.map(tab => tab.id)])) {
      if (!id) continue;
      const node = resourceMap.get(id);
      if (!node || node.metadata?.livePreview) continue;
      const key = loadedFileKey(bookId, id);
      const cached = loadedFiles.get(key);
      if (node.metadata?.chapterStamp) {
        if (cached?.metadata?.chapterStamp === node.metadata.chapterStamp || (!cached && id !== ideTabs.activeTabId && id !== splitNodeId)) continue;
        const draft = primaryDraftsRef.current.get(key);
        if (draft?.dirty || draft?.saving || (id === splitNodeId && (splitDraftRef.current.dirty || splitDraftRef.current.saving))) continue;
      } else if (cached || !node.metadata?.isFile || (id !== ideTabs.activeTabId && id !== splitNodeId)) continue;
      const abort = readTab(node);
      if (abort) cancel.push(abort);
    }
    return () => cancel.forEach(abort => abort());
  }, [bookId, ideTabs.activeTabId, ideTabs.tabs, splitNodeId, resourceMap, loadedFiles, readTab]);

  const acceptChapterSnapshot = useCallback((node: WorkbenchResourceNode, content: string, hash: string) => {
    if (currentBookIdRef.current !== bookId) return;
    const key = loadedFileKey(bookId, node.id);
    restoredWorkspaceNodesRef.current.set(key, resourceMap.get(node.id));
    setLoadedFiles(previous => new Map(previous).set(key, withFileContent(node, content, hash)));
    dispatchWritingProgress({ reason: "chapter-save", ...(bookId ? { bookId } : {}) });
  }, [bookId, resourceMap]);

  // 所有关闭入口共用确认；只关闭发起时的目标，不把等待弹窗期间新开的标签算进去。
  const handleCloseTabs = useCallback((tabIds: readonly string[]) => {
    const targets = ideTabsRef.current.tabs.filter(tab => tabIds.includes(tab.id));
    return guardLeave(targets.filter(tab => tab.dirty).map(tab => tab.title), () => {
      for (const tab of targets) {
        ideTabsRef.current.closeTab(tab.id);
        const key = loadedFileKey(bookId, tab.id);
        if (tab.dirty) primaryDraftsRef.current.get(key)?.forgetDraft?.();
        primaryDraftsRef.current.delete(key);
        clearEditorState(tab.id);
      }
      setLoadedFiles(previous => {
        const next = new Map(previous);
        for (const tab of targets) next.delete(loadedFileKey(bookId, tab.id));
        return next;
      });
    });
  }, [bookId, guardLeave]);
  const handleCloseTab = useCallback((tabId: string) => handleCloseTabs([tabId]), [handleCloseTabs]);
  const handleCloseAllTabs = useCallback(() => handleCloseTabs(
    ideTabsRef.current.tabs.filter(tab => !tab.pinned).map(tab => tab.id),
  ), [handleCloseTabs]);
  const handleCloseOthers = useCallback((tabId: string) => handleCloseTabs(
    ideTabsRef.current.tabs.filter(tab => tab.id !== tabId && !tab.pinned).map(tab => tab.id),
  ), [handleCloseTabs]);
  const handleCloseRight = useCallback((tabId: string) => {
    const tabs = ideTabsRef.current.tabs;
    const index = tabs.findIndex(tab => tab.id === tabId);
    if (index >= 0) void handleCloseTabs(tabs.slice(index + 1).filter(tab => !tab.pinned).map(tab => tab.id));
  }, [handleCloseTabs]);
  const handleCloseSaved = useCallback(() => handleCloseTabs(
    ideTabsRef.current.tabs.filter(tab => !tab.dirty && !tab.pinned).map(tab => tab.id),
  ), [handleCloseTabs]);

  const handleOpen = useCallback((rawNode: WorkbenchResourceNode) => {
    // 只合并同一份正文的正式章节与文件视图。同章号的异路径稿件仍是独立资源。
    const node = (() => {
      if (rawNode.kind === "chapter" && rawNode.id.startsWith("file:")) {
        const incoming = chapterIdentity(rawNode);
        const canonical = resourceMap.get(`chapter:${incoming?.chapterNumber}`);
        const identity = canonical && chapterIdentity(canonical);
        if (canonical && identity && incoming && sameChapter(identity, incoming)) return canonical;
      }
      return rawNode;
    })();
    const incomingChapterNumber = chapterIdentity(node)?.chapterNumber;
    setLocationRequest((prev) =>
      prev && (incomingChapterNumber === undefined || prev.chapterNumber !== incomingChapterNumber)
        ? null
        : prev,
    );
    // 核心不变量：标签落在「点开它的工作区」（跟随当前分区同步出的 activeView）。
    // 内层窄侧栏只剩「写正文」的章节目录，不再按节点类型把 activeView 拽去
    // 已下线的幽灵面板（characters-lore / storyline / skills-style）。
    const revealTab = (kind: TabKind, view: TabView) => {
      // 打开任何资源 = 回到稿纸：中栏浮层（地图/编排/工坊/拆书/设置）一律退场，
      // 否则作者点了章节却看见的还是全屏地图。
      setCenterOverlay(null);
      // 标签标题用作者语言：章节显示「第 N 章 标题」，「资源」的文件树里仍是真实文件名。
      ideTabsRef.current.openTab(node.id, resourceDisplayTitle(node), kind, view);
      if (idePanesUseOverlay(layoutModeRef.current)) {
        setSidebarVisible(false);
        setChatVisible(false);
      }
    };
    // Write 刚提取路径时文件还不存在，不能等文件读取后才打开流式稿纸。
    if (node.kind === "chapter" && node.metadata?.livePreview === true) {
      setWriteCenterMode("draft");
      revealTab("chapter", "resources");
      onOpen(node);
      return;
    }
    if (node.metadata?.chapterStamp) {
      revealTab("chapter", activeViewRef.current);
      onOpen(node);
      return;
    }
    // 文件树节点：先加载内容
    if (node.metadata?.isFile && bookId && typeof node.metadata.filePath === "string") {
      const filePath = node.metadata.filePath;
      if (isImageFilePath(filePath)) {
        revealTab("file", "resources");
        onOpen(node);
        return;
      }
      const generation = fileReadGenerationRef.current;
      const controller = new AbortController();
      fileReadControllersRef.current.set(controller, node);
      void readWorkspaceFile(filePath, controller.signal)
        .then((data) => {
          if (controller.signal.aborted || generation !== fileReadGenerationRef.current || currentBookIdRef.current !== bookId) return;
          let content = data?.content ?? "";
          // 性能保护:超过 500KB 的文件截断显示,避免 TipTap 卡死
          const MAX_CHARS = 500_000;
          if (content.length > MAX_CHARS) {
            content = content.slice(0, MAX_CHARS) + `\n\n---\n注意：文件过大（${(content.length / 1000).toFixed(0)}K 字符），仅显示前 ${MAX_CHARS / 1000}K。请使用外部编辑器打开完整文件。`;
          }
          const loaded = withFileContent(node, content, content === data?.content ? data.chapterContentHash : undefined, data.manuscriptId);
          const cacheKey = loadedFileKey(bookId, node.id);
          setLoadedFiles(prev => new Map(prev).set(cacheKey, loaded));
          // 章节是全书主对象：从哪个工作区点开，tab 就落在哪个工作区，
          // 不再把活动栏拽去资源（reducer 会把旧视图里的同章 tab 搬过来，不会重影）。
          if (node.kind === "chapter") revealTab(toTabKind(node), activeViewRef.current);
          else revealTab("file", "resources");
          onOpen(loaded);
        })
        .catch(() => {
          if (controller.signal.aborted || generation !== fileReadGenerationRef.current || currentBookIdRef.current !== bookId) return;
          if (node.kind === "chapter") revealTab(toTabKind(node), activeViewRef.current);
          else revealTab("file", "resources");
          onOpen(node);
        })
        .finally(() => fileReadControllersRef.current.delete(controller));
      return;
    }
    // 搜索/结算历史生成的叙事记忆详情节点不在静态资源树中；缓存完整节点，
    // 否则 Tab 虽会激活，但 activeNode 无法解析，画布仍停留在旧面板而显示空白。
    if (
      node.metadata?.isNarrativeMemoryEntry === true ||
      node.kind === "jingwei-entry" ||
      // 故事画布节点不在静态资源树中（preferredView 随点击变化），必须缓存完整节点：
      // 否则同一 tab 二次跳转时 activeNode 解析回 resourceMap 默认视图，视图切换失效。
      node.metadata?.isStoryProgression === true ||
      // 设定图谱节点带 initialKind / focusMapEntryId，同样需要缓存以保留从「世界地图」或「定位」带来的目标视角。
      node.metadata?.isLoreTrees === true
    ) {
      setLoadedFiles((previous) => new Map(previous).set(loadedFileKey(bookId, node.id), node));
    }
    // 所有标签都落在点开它的工作区：activeView 已由分区同步效果按当前创作分区表态。
    if (node.capabilities.open) revealTab(toTabKind(node), activeViewRef.current);
    onOpen(node);
  }, [onOpen, bookId, resourceMap, readWorkspaceFile]);

  // 不看 selectedNode：它在后台刷新、保存后都会换成新对象，据它重开会把侧栏拽回资源所在视图。
  const handledOpenRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!openRequest || openRequest.bookId !== bookId || handledOpenRequestRef.current === openRequest.seq) return;
    handledOpenRequestRef.current = openRequest.seq;
    handleOpen(openRequest.node);
  }, [openRequest, bookId, handleOpen]);

  const loreFlatNodes = useMemo(() => {
    const flat: WorkbenchResourceNode[] = [];
    const walk = (items: readonly WorkbenchResourceNode[]) => {
      for (const item of items) {
        if (item.kind === "jingwei-entry") flat.push(item);
        if (item.children) walk(item.children);
      }
    };
    walk(jingweiSections);
    return flat;
  }, [jingweiSections]);

  // 稿纸保活，设定卡在中栏「角色与设定」打开，不挤占原生对话；绝不把叙事实体 ID（ent:...）当作经纬条目 ID。
  const handleOpenJingweiEntry = useCallback((entryId: string): boolean => {
    if (!entryId || entryId.startsWith("ent:")) return false;
    setCenterOverlay("lore");
    onZoneChange?.("lore");
    if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
    requestLoreCard(entryId);
    return true;
  }, [requestLoreCard, setCenterOverlay, onZoneChange]);
  // 图谱和正文共用已挂载的设定卡；同名条目不能凭顺序猜测身份。
  const handleOpenEntityFromGraph = useCallback((entity: string, entryId?: string) => {
    if (entryId && !entryId.startsWith("ent:") && handleOpenJingweiEntry(entryId)) return;
    const matches = loreFlatNodes.filter(({ title, metadata }) => title.trim() === entity.trim() ||
      (Array.isArray(metadata?.aliases) && metadata.aliases.includes(entity)));
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match && handleOpenJingweiEntry(String(match.metadata?.entryId ?? match.id.replace(/^jingwei-entry:/, "")))) return;
    toast(matches.length ? `「${entity}」匹配多条设定，请在角色与设定中选择。` : `找不到「${entity}」对应的设定卡。`, "info");
  }, [handleOpenJingweiEntry, loreFlatNodes]);

  const handleOpenWorldMap = useCallback((entryId: string | null = null) => {
    if (!bookId) return;
    const safeEntryId = typeof entryId === "string" && entryId.trim() ? entryId.trim() : null;
    setWriteCenterMode("draft");
    worldMapSeqRef.current += 1;
    setWorldMapRequest({ bookId, zone: activeZone ?? "write", entryId: safeEntryId, seq: worldMapSeqRef.current });
  }, [activeZone, bookId]);
  const handleOpenMapEntry = useCallback((entryId: string) => {
    if (!entryId || entryId.startsWith("ent:")) return;
    requestLoreCard(entryId);
    setCenterOverlay("lore");
    onZoneChange?.("lore");
  }, [onZoneChange, requestLoreCard, setCenterOverlay]);

  /** 「去写正文」入口：写章筹备整页已下线，统一落到写正文分区的正文稿纸。 */
  const handleOpenWriteView = useCallback(() => {
    setCenterOverlay(null);
    setShowSettings(false);
    setWriteCenterMode("draft");
    onZoneChange?.("write");
  }, [onZoneChange, setShowSettings]);

  /** 事实核对入口：写正文分区的事实核对。 */
  const handleOpenQualityDashboard = useCallback(() => {
    setCenterOverlay(null);
    setWriteCenterMode("quality");
    if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
    onZoneChange?.("write");
  }, [onZoneChange]);

  /**
   * 打开中栏全屏浮层。workflow/dissect/settings 与 ?zone= 同步：
   * 宿主接线时走 onZoneChange 由分区副作用摆位；未接线（独立运行/测试）退回内部浮层态。
   */
  const openOverlay = useCallback((kind: "workflow" | "dissect" | "settings") => {
    if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
    if (onZoneChange) {
      onZoneChange(kind);
      return;
    }
    setCenterOverlay(kind);
  }, [onZoneChange]);

  const changeDissectMode = useCallback((mode: "dissect" | "practice" | "personal") => {
    if (mode === dissectOverlayMode) return;
    const dirty = dissectDirtyRef.current;
    void guardLeave(dirty ? [dirty] : [], () => setDissectOverlayMode(mode));
  }, [dissectOverlayMode, guardLeave]);

  /** 草稿会保活；拆书编辑器离开前沿用未保存确认。回到稿纸时恢复原选区与滚动位置，不触发跳章。 */
  const closeCenterOverlay = useCallback(() => {
    const dirty = dissectDirtyRef.current;
    void guardLeave(dirty ? [dirty] : [], () => {
      setCenterOverlay(null);
      setSettingsSection(undefined);
      updateShowSettings(false);
      setDissectOpen(false);
      setDissectDocRequest(null);
      onZoneChange?.("write");
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent(RETURN_TO_MANUSCRIPT_EVENT));
        });
      }
    });
  }, [guardLeave, onZoneChange, setCenterOverlay]);

  // 按章节号跳转（地图/设定卡/伏笔证据等的查看原文）：跨章时先保护并保存当前脏稿，保存失败留在原处。
  const handleJumpToChapter = useCallback((chapterNumber: number, quote?: string) => {
    const bookAtStart = bookId;
    // 章节节点来源有三：资源树（metadata.chapterNumber）、文件树（含分卷目录 chapters/卷01/NNNN_*.md）与服务端磁盘摘要
    const findChapterNode = (ns: readonly WorkbenchResourceNode[]): WorkbenchResourceNode | null => {
      for (const n of ns) {
        if (n.kind === "chapter") {
          if (typeof n.metadata?.chapterNumber === "number" && n.metadata.chapterNumber === chapterNumber) {
            return n;
          }
          const filePath = typeof n.metadata?.filePath === "string" ? n.metadata.filePath : n.path;
          if (typeof filePath === "string") {
            const m = filePath.match(/chapters[\\/](?:[^\\/]+[\\/])*(\d{4})_/);
            if (m && parseInt(m[1], 10) === chapterNumber) return n;
          }
        }
        if (n.children) {
          const found = findChapterNode(n.children);
          if (found) return found;
        }
      }
      return null;
    };

    const fallbackServerChapter = bookId && serverWritingSummary?.bookId === bookId
      ? serverWritingSummary.chapters.find((ch) => ch.chapterNumber === chapterNumber)
      : undefined;
    const fallbackNode = fallbackServerChapter && bookId
      ? mapBookFileEntryToNode(
          {
            name: fallbackServerChapter.chapterPath.split("/").pop() || `第${chapterNumber}章.md`,
            path: fallbackServerChapter.chapterPath,
            type: "file",
          },
          bookId,
        )
      : null;

    const target = findChapterNode(nodes) ?? findChapterNode(fileTree.nodes) ?? fallbackNode;
    if (!target) {
      toast(`找不到第 ${chapterNumber} 章的章文件`, "warning");
      return;
    }

    const canonicalTarget = (() => {
      if (target.kind === "chapter" && target.id.startsWith("file:")) {
        const incoming = chapterIdentity(target);
        const canonical = resourceMap.get(`chapter:${incoming?.chapterNumber}`);
        const identity = canonical && chapterIdentity(canonical);
        if (canonical && identity && incoming && sameChapter(identity, incoming)) return canonical;
      }
      return target;
    })();

    const completeJump = () => {
      if (currentBookIdRef.current !== bookAtStart) return;
      setCenterOverlay(null);
      setSettingsSection(undefined);
      updateShowSettings(false);
      setDissectOpen(false);
      setDissectDocRequest(null);
      setWriteCenterMode("draft");
      onZoneChange?.("write");
      handleOpen(canonicalTarget);
      const trimmedQuote = quote?.trim();
      if (trimmedQuote && bookAtStart) {
        locationSeqRef.current += 1;
        const request: ChapterLocation = {
          bookId: bookAtStart,
          chapterNumber,
          quote: trimmedQuote,
          seq: locationSeqRef.current,
          consumed: () => setLocationRequest((current) => (current === request ? null : current)),
        };
        setLocationRequest(request);
      } else {
        setLocationRequest(null);
      }
    };

    const activeTabId = ideTabsRef.current.activeTabId;
    const activeTab = activeTabId ? ideTabsRef.current.tabs.find((t) => t.id === activeTabId) : undefined;
    const activeTabNode = activeTabId ? resolveTabNode(activeTabId) : null;
    const activeChapterNum = activeTabNode ? chapterIdentity(activeTabNode)?.chapterNumber : undefined;
    const isCrossChapter = Boolean(
      activeTabId
      && activeTabId !== canonicalTarget.id
      && (activeChapterNum === undefined || activeChapterNum !== chapterNumber),
    );
    const activeKey = activeTabId ? loadedFileKey(bookId, activeTabId) : null;
    const activeDraft = activeKey ? primaryDraftsRef.current.get(activeKey) : undefined;
    const isDirty = Boolean(activeDraft?.dirty || activeDraft?.saving || activeTab?.dirty);

    if (isCrossChapter && isDirty) {
      if (activeDraft?.flushDraft) {
        void activeDraft.flushDraft().then((savedOk) => {
          if (currentBookIdRef.current !== bookAtStart) return;
          if (!savedOk) {
            toast(`「${activeTab?.title ?? "当前章节"}」未保存修改自动保存失败，已留在原处保护草稿。`, "error");
            return;
          }
          completeJump();
        });
        return;
      }
      void guardLeave([activeTab?.title ?? "当前章节"], () => {
        if (activeTab?.dirty) activeDraft?.forgetDraft?.();
        completeJump();
      });
      return;
    }

    completeJump();
  }, [nodes, fileTree.nodes, bookId, serverWritingSummary, resourceMap, resolveTabNode, guardLeave, setCenterOverlay, onZoneChange, handleOpen]);

  // --- URL 参数驱动面板（?panel=foreshadowing 或 ?panel=settings） ---
  const urlPanelConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!bookId) return;
    let panelId: string | null = null;
    try {
      panelId = new URLSearchParams(window.location.search).get("panel");
    } catch { /* non-URL env */ }
    if (!panelId) {
      urlPanelConsumedRef.current = null;
      return;
    }
    const requestKey = `${bookId}:${panelId}`;
    if (urlPanelConsumedRef.current === requestKey) return;
    if (panelId === "quality" || panelId === "quality-center") {
      urlPanelConsumedRef.current = requestKey;
      handleOpenQualityDashboard();
    } else if (panelId === "settings") {
      urlPanelConsumedRef.current = requestKey;
      setSettingsSection(undefined);
      updateShowSettings(true);
    } else {
      const nodeId = `tool:${panelId}`;
      const toolNode = resourceMap.get(nodeId);
      if (!toolNode) return;
      urlPanelConsumedRef.current = requestKey;
      handleOpen(toolNode);
    }
    // Clean up the URL parameter without triggering a page reload
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("panel");
      window.history.replaceState(null, "", url.toString());
    } catch { /* ignore */ }
  }, [bookId, resourceMap, handleOpen, handleOpenQualityDashboard]);

  const [latestCanvasContext, setLatestCanvasContext] = useState<WorkbenchCanvasContext | null>(null);
  const lastFocusKeyRef = useRef<string>("");

  const handleCanvasContextChange = useCallback((ctx: WorkbenchCanvasContext) => {
    const { activeTabId, setDirty } = ideTabsRef.current;
    const tabId = ctx.activeTabId;
    if (tabId) {
      primaryDraftsRef.current.set(loadedFileKey(bookId, tabId), {
        dirty: ctx.dirty,
        saving: ctx.saving,
        forgetDraft: ctx.forgetDraft,
        flushDraft: ctx.flushDraft,
      });
      setDirty(tabId, ctx.dirty);
    }
    if (tabId === activeTabId || !tabId) {
      setLatestCanvasContext(ctx);
      onCanvasContextChange?.(ctx);
    }
    // 切换已挂载的 Tab 时也让画布重新上报上下文，后台保存只更新自身 dirty。
  }, [bookId, onCanvasContextChange, ideTabs.activeTabId]);

  useEffect(() => {
    if (!onActiveFocusChange) return;
    const nextFocus = deriveWorkbenchActiveFocus({
      activeZone,
      selectedNode: selectedNode
        ? {
            id: selectedNode.id,
            title: selectedNode.title,
            kind: selectedNode.kind,
            ...(typeof selectedNode.metadata?.chapterNumber === "number"
              ? { chapterNumber: selectedNode.metadata.chapterNumber }
              : {}),
          }
        : null,
      canvasContext: latestCanvasContext,
    });
    const nextKey = workbenchFocusKey(nextFocus);
    if (nextKey === lastFocusKeyRef.current) return;
    lastFocusKeyRef.current = nextKey;
    onActiveFocusChange(nextFocus);
  }, [activeZone, selectedNode, latestCanvasContext, onActiveFocusChange]);

  // 经纬条目保存/删除（调 API），供 WorkbenchCanvas 的 JingweiEntryEditor 使用
  const jingweiActions = useMemo(() => {
    if (!bookId) return undefined;
    return {
      onSave: async (entryId: string, payload: JingweiEntrySavePayload) => {
        const body = buildJingweiEntryBody(payload);
        const response = await fetch(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodeURIComponent(entryId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => null) as { error?: { message?: string } } | null;
          throw new Error(data?.error?.message ?? `经纬保存失败（${response.status}）`);
        }
        // 保存后刷新侧栏树，避免改分类/状态/层级后树漂移
        void loadLoreSections();
        // 确认人物条目会顺带回填出场并重建实体索引；那一步失败时条目已保存，只是图谱没同步——
        // 服务端用 entityLink.ok=false 带回说明，这里交给编辑器作为提示显示，不然作者以为已经进了图谱。
        const saved = await response.json().catch(() => null) as {
          entityLink?: { ok?: boolean; explanation?: string };
          bookCreationEdit?: { ok: boolean; explanation?: string };
        } | null;
        const notices: string[] = [];
        if (saved?.bookCreationEdit?.ok) notifyBookCreationChanged();
        if (saved?.bookCreationEdit?.ok === false && saved.bookCreationEdit.explanation) notices.push(saved.bookCreationEdit.explanation);
        if (saved?.entityLink?.ok === false) {
          notices.push(saved.entityLink.explanation ?? "条目已保存，但实体图谱没能同步；可在「章后事实」里手动重建实体索引。");
        }
        return notices.length > 0 ? { notice: notices.join("\n") } : undefined;
      },
      onDelete: async (entryId: string) => {
        const response = await fetch(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodeURIComponent(entryId)}`, {
          method: "DELETE",
        });
        if (!response.ok) throw new Error(`经纬删除失败（${response.status}）`);
        const deleted = await response.json().catch(() => null) as { bookCreationEdit?: { ok: boolean; explanation?: string } } | null;
        if (deleted?.bookCreationEdit?.ok) notifyBookCreationChanged();
        if (deleted?.bookCreationEdit?.ok === false && deleted.bookCreationEdit.explanation) toast(deleted.bookCreationEdit.explanation, "error");
        void loadLoreSections();
      },
      onReverted: () => {
        notifyBookCreationChanged();
        void loadLoreSections();
      },
    };
  }, [bookId, loadLoreSections]);

  // 空态「展开左侧栏」：同一视图再点折叠，不同视图切换
  const handleViewClick = useCallback((view: SidebarView) => {
    if (activeView === view && sidebarVisible && !dissectOpenRef.current) {
      setSidebarVisible(false);
      if (!idePanesUseOverlay(layoutModeRef.current)) updateDesktopPanePrefs({ sidebar: false });
      return;
    }
    showPanel(view);
    setSidebarVisible(true);
    if (idePanesUseOverlay(layoutModeRef.current)) setChatVisible(false);
    else updateDesktopPanePrefs({ sidebar: true });
  }, [activeView, sidebarVisible, showPanel, updateDesktopPanePrefs]);
  // 专注模式：只留稿面；再按一次恢复进入前的开合（不碰存好的三栏宽度）。
  // 专注中作者自己点开某栏，就算退出专注：以作者当下的操作为准，不再强行恢复。
  const toggleFocusMode = useCallback(() => {
    const current = focusModeRef.current;
    if (current.active) {
      const exited = exitFocusMode(current);
      setFocusMode(exited.state);
      if (exited.panes) {
        setSidebarVisible(exited.panes.sidebar);
        setChatVisible(exited.panes.chat);
      }
      return;
    }
    const entered = enterFocusMode(current, { sidebar: sidebarVisibleRef.current, chat: chatVisibleRef.current });
    setFocusMode(entered.state);
    setSidebarVisible(entered.panes.sidebar);
    setChatVisible(entered.panes.chat);
  }, []);
  const leaveFocusModeWithoutRestore = useCallback(() => {
    if (focusModeRef.current.active) setFocusMode(FOCUS_MODE_IDLE);
  }, []);
  const handleSidebarToggle = useCallback(() => {
    leaveFocusModeWithoutRestore();
    const overlay = idePanesUseOverlay(layoutModeRef.current);
    const next = !sidebarVisibleRef.current;
    if (next && overlay && activeViewRef.current !== "resources") {
      revealPanel("resources");
    }
    if (next && overlay) {
      setChatVisible(false);
    }
    if (!overlay) {
      updateDesktopPanePrefs({ sidebar: next });
    }
    setSidebarVisible(next);
  }, [leaveFocusModeWithoutRestore, revealPanel, updateDesktopPanePrefs]);
  const handleChatToggle = useCallback(() => {
    leaveFocusModeWithoutRestore();
    const overlay = idePanesUseOverlay(layoutModeRef.current);
    // 宽屏若处于窄条折叠态，点顶栏「陪写」一步展开并清除折叠标记。
    if (!overlay && chatVisibleRef.current && railCollapsedRef.current) {
      railAutoCollapsedRef.current = false;
      setRailCollapsed(false);
      updateDesktopPanePrefs({ chat: true, railCollapsed: false });
      return;
    }
    const next = !chatVisibleRef.current;
    if (next) {
      railAutoCollapsedRef.current = false;
      setRailCollapsed(false);
      if (overlay) setSidebarVisible(false);
    }
    if (!overlay) {
      if (layoutModeRef.current === "comfortable") {
        updateDesktopPanePrefs({ chat: next, ...(next ? { railCollapsed: false } : {}) });
      } else if (next) {
        updateDesktopPanePrefs({ railCollapsed: false });
      }
    }
    setChatVisible(next);
  }, [leaveFocusModeWithoutRestore, updateDesktopPanePrefs]);

  useLayoutEffect(() => {
    if (overlayPanes || !sidebarVisible) return;
    outerAllotmentRef.current?.resize([resolvedSidebarWidth, resolvedEditorWidth]);
  }, [overlayPanes, sidebarVisible, resolvedSidebarWidth, resolvedEditorWidth, layoutStorageId]);

  /**
   * 章节保存包装：保存落盘后派发写作进度事件，进度面板据此自动刷新，去掉「保存后必须手动点刷新」。
   * 用一次性 DOM 事件而非轮询定时器：只在真正保存成功时触发一次。
   */
  const handleSaveWithProgress = useCallback(async (node: WorkbenchResourceNode, content: string, options?: ResourceSaveBaseline): Promise<void | ResourceSaveResult> => {
    const mutation = chapterMutationRef.current;
    if (mutation?.bookId === bookId && mutation?.matches(node)) {
      throw new Error("回收站正在处理本章，未保存的内容已保留，请稍后重试。");
    }
    const generation = fileReadGenerationRef.current;
    const previousText = options?.previousText ?? loadedFilesRef.current.get(loadedFileKey(bookId, node.id))?.content ?? node.content;
    const write = { bookId, node };
    writesInFlightRef.current.add(write);
    let result: void | ResourceSaveResult;
    try {
      result = await (options ? onSave(node, content, options) : onSave(node, content));
    } finally {
      writesInFlightRef.current.delete(write);
    }
    if (currentBookIdRef.current !== bookId || generation !== fileReadGenerationRef.current) return result;
    // 文件 Tab 优先读取 loadedFiles；成功后同步这份缓存，避免重挂载时显示保存前的正文。
    setLoadedFiles((previous) => {
      const key = loadedFileKey(bookId, node.id);
      const cached = previous.get(key);
      if (!cached) return previous;
      return new Map(previous).set(key, withFileContent(cached, content, result?.contentHash));
    });
    dispatchWritingProgress({ reason: "chapter-save", ...(bookId ? { bookId } : {}) });
    const editedChapter = chapterIdentity(node)?.chapterNumber;
    if (bookId && editedChapter && Number.isInteger(editedChapter)) {
      const request = ++latestRippleRequestRef.current;
      if (typeof previousText !== "string" || previousText === content) {
        setRippleNotice(null);
        return result;
      }
      void fetchChapterRipplePreview(bookId, { editedChapter, previousText, updatedText: content })
        .then(({ affectedBlueprints }) => {
          if (currentBookIdRef.current !== bookId || generation !== fileReadGenerationRef.current || request !== latestRippleRequestRef.current) return;
          setRippleNotice(affectedBlueprints.length > 0 ? { bookId, generation, request, editedChapter, affectedBlueprints } : null);
        })
        .catch(() => { /* 只读涟漪检测失败不打断保存体验 */ });
    }
    return result;
  }, [bookId, onSave]);

  /**
   * 建书十一问完成 → 把 Skills 启用确认与深追问交给叙述者。
   *
   * 消息模板留在小说领域侧；工具执行、权限确认与 AskUserQuestion 渲染全在
   * Runtime。没有可用叙述者时只刷新工作台，不静默丢步骤。
   */
  const handleGuideCompleteWithOnboarding = useCallback((outcome?: GuidedSetupOutcome) => {
    onGuideComplete?.(outcome);
    if (!onSendToNarrator) return;
    // D6：发送失败必须让作者看见。此前是 `.catch(() => undefined)`——建书收尾的四步编排
    // （推荐技能、确认启用、追问设定、写入经纬）会被静默丢弃，作者以为已经交给叙述者，
    // 实际什么都没发生，而且没有任何地方能看出区别。
    // 此刻工作台已刷新、设定已落库，所以只报「这一步没发出去」，并说明去哪补。
    void Promise.resolve(onSendToNarrator(buildOnboardingRequestMessage({
      ...(bookRoot?.title ? { bookTitle: bookRoot.title } : {}),
      ...(outcome?.recommendedWritingSkills
        ? { recommendedWritingSkills: outcome.recommendedWritingSkills.map((skill) => ({ name: skill.name, reason: skill.reason })) }
        : {}),
      ...(outcome?.matchedGenreCluster !== undefined ? { matchedGenreCluster: outcome.matchedGenreCluster } : {}),
    }))).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      toast(`建书设定已保存，但收尾步骤没能发给叙述者：${detail}。请在会话里手动让它接着做（推荐并确认写作技能、追问设定）。`, "error");
    });
  }, [bookRoot?.title, onGuideComplete, onSendToNarrator]);

  // 章后事实定位到中栏事实核对；大纲、伏笔与时间线定位到中栏编排。
  const handleOpenStorylineTab = useCallback((tab: StorylineSubTab) => {
    const overlay = idePanesUseOverlay(layoutModeRef.current);
    if (tab === "memory") {
      setCenterOverlay(null);
      setWriteCenterMode("quality");
      if (overlay) setSidebarVisible(false);
      onZoneChange?.("write");
      if (!onZoneChange) {
        showPanel("resources");
        if (!overlay && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
      }
      return;
    }
    const view: StoryProgressionView =
      tab === "timeline" ? "timeline"
        : tab === "outline" ? "overview"
          : "clues";
    setOutlineFocus((previous) => ({ view, seq: previous.seq + 1 }));
    setCenterOverlay("outline-fullscreen");
    if (overlay) setSidebarVisible(false);
    onZoneChange?.("outline");
    if (!onZoneChange) {
      showPanel("storyline");
      if (!overlay && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
    }
  }, [showPanel, onZoneChange]);

  const handleOpenForeshadow = useCallback((entryId?: string) => {
    if (!bookId || currentBookIdRef.current !== bookId) return;
    // 地图跳转只换中栏；切换左侧面板会更改稿纸标签的归属视图。
    setOutlineFocus((previous) => ({ view: "clues", seq: previous.seq + 1 }));
    setCenterOverlay("outline-fullscreen");
    if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
    onZoneChange?.("outline");
    emitDeepLinkFocus({ type: "foreshadow", bookId, entryId });
  }, [bookId, onZoneChange, setCenterOverlay]);

  const handleOpenLorePanel = useCallback((category?: string) => {
    const storylineTab = category ? storylineTabForCategory(category) : undefined;
    if (storylineTab) {
      handleOpenStorylineTab(storylineTab);
      return;
    }
    const overlay = idePanesUseOverlay(layoutModeRef.current);
    setCenterOverlay("lore");
    if (overlay) setSidebarVisible(false);
    onZoneChange?.("lore");
    if (!onZoneChange) {
      showPanel("characters-lore");
      if (!overlay && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
    }
  }, [showPanel, handleOpenStorylineTab, onZoneChange]);

  // 宿主（对话结果卡「去大纲与脉络看」）要求切到大纲与脉络画布的某一页。
  const handledFocusRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRequest || focusRequest.bookId !== bookId || handledFocusRequestRef.current === focusRequest.seq) return;
    handledFocusRequestRef.current = focusRequest.seq;
    handleOpenStorylineTab(focusRequest.tab);
  }, [focusRequest, bookId, handleOpenStorylineTab]);

  // 统一深链消费（T2.3）：结果卡跳到五步对应页面并定位。
  const handledDeepLinkRef = useRef<number | null>(null);
  useEffect(() => {
    if (!deepLinkRequest || deepLinkRequest.bookId !== bookId || handledDeepLinkRef.current === deepLinkRequest.seq) return;
    handledDeepLinkRef.current = deepLinkRequest.seq;
    const target = deepLinkRequest.target;
    switch (target.type) {
      case "chapter":
        setCenterOverlay(null);
        updateShowSettings(false);
        handleJumpToChapter(target.chapterNumber);
        return;
      case "world-map":
        handleOpenWorldMap(target.entryId);
        return;
      case "jingwei-entry":
        handleOpenJingweiEntry(target.entryId);
        return;
      case "outline-volume":
        handleOpenStorylineTab("outline");
        emitDeepLinkFocus({ type: "outline-volume", volumeIndex: target.volumeIndex });
        return;
      case "foreshadow":
        handleOpenForeshadow(target.entryId);
        return;
      case "memory-chapter":
        handleOpenStorylineTab("memory");
        if (typeof target.chapterNumber === "number" && Number.isInteger(target.chapterNumber) && target.chapterNumber > 0) {
          handleJumpToChapter(target.chapterNumber);
        }
        emitDeepLinkFocus({ type: "memory-chapter", chapterNumber: target.chapterNumber });
        return;
      case "style-preset":
        setSettingsSection("style");
        setSettingsFocusSeq((current) => current + 1);
        openOverlay("settings");
        return;
      case "mechanism":
        changeDissectMode("dissect");
        openOverlay("dissect");
        return;
      case "dissect-doc":
        if (!bookId) return;
        setDissectOverlayMode("dissect");
        if (requestedDissectPath === target.path && dissectOverlayMode === "dissect" && dissectOpen) {
          window.dispatchEvent(new CustomEvent("novelfork:open-dissect-doc", { detail: { path: target.path } }));
        } else {
          setDissectDocRequest({ bookId, path: target.path });
        }
        openOverlay("dissect");
        return;
      case "workflow-proposal":
        // 聊天结果卡「打开差异预览」：打开工作流浮层，由工作流面板领取焦点并进入差异审阅。
        emitDeepLinkFocus({ type: "workflow-proposal", bookId, recipeId: target.recipeId });
        openOverlay("workflow");
        return;
    }
  }, [deepLinkRequest, bookId, changeDissectMode, dissectOpen, dissectOverlayMode, requestedDissectPath, handleJumpToChapter, handleOpenWorldMap, handleOpenJingweiEntry, handleOpenForeshadow, handleOpenStorylineTab, onZoneChange, openOverlay]);

  // ── 快捷键系统 ──
  const keybindingActions = useMemo(() => ({
    save: () => {
      if (draftVisible) window.dispatchEvent(new CustomEvent("ide:save"));
    },
    closeTab: () => {
      if (!draftVisible) return;
      const tabId = ideTabsRef.current.activeTabId;
      if (tabId) void handleCloseTab(tabId);
    },
    toggleSidebar: handleSidebarToggle,
    toggleChat: handleChatToggle,
    toggleFocusMode,
    nextTab: () => {
      if (!draftVisible) return;
      const { tabs, activeTabId, activateTab } = ideTabsRef.current;
      if (tabs.length <= 1) return;
      const idx = tabs.findIndex(t => t.id === activeTabId);
      activateTab(tabs[(idx + 1) % tabs.length].id);
    },
    prevTab: () => {
      if (!draftVisible) return;
      const { tabs, activeTabId, activateTab } = ideTabsRef.current;
      if (tabs.length <= 1) return;
      const idx = tabs.findIndex(t => t.id === activeTabId);
      activateTab(tabs[(idx - 1 + tabs.length) % tabs.length].id);
    },
    switchView: (view: SidebarView) => {
      // Ctrl+1/2/3 与命令面板统一落到真实可见的目标：资源→写正文稿纸，作品基础→右栏「设定与地图」，
      // 故事推进→右栏「大纲与伏笔」，技能文风→拆书库浮层。
      if (view === "skills-style") {
        openOverlay("dissect");
        return;
      }
      if (view === "resources") {
        handleOpenWriteView();
        return;
      }
      if (view === "characters-lore") {
        handleOpenLorePanel();
        return;
      }
      handleOpenStorylineTab("outline");
    },
    openCommandPalette: () => {
      setPaletteMode("commands");
      setPaletteOpen(true);
    },
    openQuickOpen: () => {
      setPaletteMode("files");
      setPaletteOpen(true);
    },
  }), [draftVisible, handleChatToggle, handleCloseTab, leaveFocusModeWithoutRestore, handleOpenWriteView, handleOpenLorePanel, handleOpenStorylineTab, openOverlay, toggleFocusMode]);
  useIdeKeybindings(keybindingActions);

  const prefillNarrator = useMemo(() => onPrefillNarrator ? (text: string) => {
    if (!chatVisibleRef.current || (!idePanesUseOverlay(layoutModeRef.current) && railCollapsedRef.current)) {
      handleChatToggle();
    }
    onPrefillNarrator(text);
  } : undefined, [handleChatToggle, onPrefillNarrator]);

  // ── 命令面板 ──
  const ideCommandOptions = useMemo(() => ({
    switchView: keybindingActions.switchView,
    toggleSidebar: keybindingActions.toggleSidebar,
    toggleChat: keybindingActions.toggleChat,
    setShowSettings,
    closeTab: keybindingActions.closeTab,
    closeAllTabs: handleCloseAllTabs,
    openStorylineTab: handleOpenStorylineTab,
  }), [keybindingActions, setShowSettings, handleCloseAllTabs, handleOpenStorylineTab]);
  const ideCommands = useIdeCommands(ideCommandOptions);

  // Quick Open: flatten file tree + jingwei entries into palette commands
  const quickOpenCommands = useMemo(() => {
    const items: import("./command-palette").PaletteCommand[] = [];
    const walkFiles = (nodes: readonly WorkbenchResourceNode[]) => {
      for (const n of nodes) {
        if (n.metadata?.isFile) {
          items.push({
            id: `qo:${n.id}`,
            label: n.title,
            category: "文件",
            execute: () => handleOpen(n),
          });
        }
        if (n.children) walkFiles(n.children);
      }
    };
    walkFiles(fileTree.nodes);
    // Jingwei entries
    for (const section of jingweiSections) {
      if (section.children) {
        for (const entry of section.children) {
          items.push({
            id: `qo:${entry.id}`,
            label: entry.title,
            category: "作品基础",
            execute: () => handleOpen(entry),
          });
        }
      }
    }
    return items;
  }, [fileTree.nodes, jingweiSections, handleOpen]);

  // ── 文件树右键菜单操作 ──
  const handleResourceAction = useCallback(async (action: import("../WorkbenchResourceTree").ResourceTreeAction) => {
    if (!bookId) return;
    const { type, node } = action;
    const filePath = node.metadata?.filePath;
    if (type === "delete" && typeof filePath === "string") {
      const isDir = node.metadata?.isDirectory === true;
      const warning = isDir ? "此文件夹及其所有内容将被递归删除，" : "";
      const confirmed = await confirmDialog({
        title: `确认删除 "${node.title}"？`,
        description: `${warning}此操作不可撤销。`,
        confirmLabel: "删除",
        destructive: true,
      });
      if (!confirmed) return;
      try {
        await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/delete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: filePath }),
        }), "删除文件失败");
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "rename" && typeof filePath === "string") {
      const newName = action.newName ?? await promptDialog({ title: "重命名", defaultValue: node.title, confirmLabel: "重命名" });
      if (!newName || newName === node.title) return;
      const dir = filePath.replace(/[/\\][^/\\]+$/, "");
      const newPath = dir ? `${dir}/${newName}` : newName;
      try {
        await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/rename`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: filePath, to: newPath }),
        }), "重命名文件失败");
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "create") {
      // 经纬条目创建
      if (node.kind === "jingwei-section" && bookId) {
        const title = await promptDialog({ title: "新建设定条目", placeholder: "条目标题", confirmLabel: "创建" });
        if (!title) return;
        const category = node.metadata?.category ?? node.id.replace("jingwei-section:", "");
        try {
          await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title, category, contentMd: "" }),
          }), "创建设定条目失败");
        } catch (err) {
          await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
        }
      }
    } else if (type === "create-file" && typeof filePath === "string") {
      const name = action.name ?? await promptDialog({ title: "新建文件", placeholder: "文件名", confirmLabel: "创建" });
      if (!name) return;
      const dir = node.metadata?.isDirectory ? filePath : filePath.replace(/[/\\][^/\\]+$/, "");
      try {
        await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          // create 意图：重名时服务端以 409 拒绝并给出说明，不清空已有文件。
          body: JSON.stringify({ path: dir ? `${dir}/${name}` : name, content: "", mode: "create" }),
        }), "创建文件失败");
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "create-folder" && typeof filePath === "string") {
      const name = action.name ?? await promptDialog({ title: "新建文件夹", placeholder: "文件夹名", confirmLabel: "创建" });
      if (!name) return;
      const dir = node.metadata?.isDirectory ? filePath : filePath.replace(/[/\\][^/\\]+$/, "");
      try {
        await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/mkdir`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: dir ? `${dir}/${name}` : name }),
        }), "创建文件夹失败");
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "copy-path" && typeof filePath === "string") {
      try {
        await navigator.clipboard?.writeText(filePath);
      } catch {
        // Clipboard may be unavailable in non-secure contexts; ignore silently.
      }
    } else if (type === "copy" && typeof filePath === "string") {
      setFileClipboard({ node, mode: "copy" });
    } else if (type === "cut" && typeof filePath === "string") {
      setFileClipboard({ node, mode: "cut" });
    } else if (type === "paste" && fileClipboard && typeof fileClipboard.node.metadata?.filePath === "string") {
      const targetPath = typeof filePath === "string" ? filePath : "";
      const targetDir = node.metadata?.isDirectory ? targetPath : targetPath.replace(/[/\\][^/\\]+$/, "");
      const sourcePath = fileClipboard.node.metadata.filePath;
      const sourceName = sourcePath.split(/[\\/]/).pop() ?? fileClipboard.node.title;
      const moveDestination = targetDir ? `${targetDir}/${sourceName}` : sourceName;
      const destination = fileClipboard.mode === "copy" ? copyDestinationFor(sourcePath, targetDir) : moveDestination;
      try {
        if (fileClipboard.mode === "cut") {
          await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/rename`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ from: sourcePath, to: destination }),
          }), "移动文件失败");
          setFileClipboard(null);
        } else {
          const readResponse = await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/read?path=${encodeURIComponent(sourcePath)}`), "读取源文件失败");
          const read = await readResponse.json();
          await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            // create 意图：目标已有同名文件时服务端拒绝，不覆盖。
            body: JSON.stringify({ path: destination, content: read.content ?? "", mode: "create" }),
          }), "复制文件失败");
        }
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "move" && action.targetNode && typeof filePath === "string") {
      const targetPath = action.targetNode.metadata?.filePath;
      if (typeof targetPath !== "string") return;
      const targetDir = action.targetNode.metadata?.isDirectory ? targetPath : targetPath.replace(/[/\\][^/\\]+$/, "");
      const sourceName = filePath.split(/[\\/]/).pop() ?? node.title;
      const destination = targetDir ? `${targetDir}/${sourceName}` : sourceName;
      try {
        await ensureOk(await fetch(`/api/books/${encodeURIComponent(bookId)}/files/rename`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: filePath, to: destination }),
        }), "移动文件失败");
        refreshFileTree();
      } catch (err) {
        await alertDialog({ title: "操作失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
      }
    } else if (type === "open-side") {
      // 文件树节点此时只解析到裸节点（正文尚未载入），直接开分屏会看到空白；
      // 与 handleOpen 同一链路：先读正文写入 loadedFiles，再开分屏。
      const alreadyLoaded = loadedFilesRef.current.has(loadedFileKey(bookId, node.id));
      if (node.metadata?.isFile && typeof node.metadata?.filePath === "string" && !alreadyLoaded) {
        const filePath = node.metadata.filePath;
        const generation = fileReadGenerationRef.current;
        const controller = new AbortController();
        fileReadControllersRef.current.set(controller, node);
        void readWorkspaceFile(filePath, controller.signal)
          .then((data) => {
            if (controller.signal.aborted || generation !== fileReadGenerationRef.current || currentBookIdRef.current !== bookId) return;
            const loaded = withFileContent(node, data.content ?? "", data.content === undefined ? undefined : data.chapterContentHash, data.manuscriptId);
            setLoadedFiles(prev => new Map(prev).set(loadedFileKey(bookId, node.id), loaded));
            setSplitNodeId(node.id);
          })
          .catch((err) => {
            if (controller.signal.aborted || generation !== fileReadGenerationRef.current || currentBookIdRef.current !== bookId) return;
            void alertDialog({ title: "在侧边打开失败", description: err instanceof Error ? err.message : "未知错误", destructive: true });
          })
          .finally(() => fileReadControllersRef.current.delete(controller));
        return;
      }
      setSplitNodeId(node.id);
    } else if (type === "generate-variant" || type === "scene-spec") {
      // 章节专属操作：打开章节文件，用户通过编辑器工具栏操作
      handleOpen(node);
    } else if (type === "promote-outline") {
      // 大纲节点一键提拔至手稿章节 (OpenWrite 风格)
      const outlineTitle = node.title.replace(/^第\s*\d+\s*[章卷节篇幕]\s*[:：\s]*/u, "").trim() || node.title;
      const targetTitle = await promptDialog({
        title: "将大纲提拔为新章节",
        description: `将大纲「${node.title}」作为新章节立项，内容将自动载入写作蓝图。`,
        defaultValue: outlineTitle,
        confirmLabel: "创建章节",
      });
      if (!targetTitle) return;

      try {
        const createRes = await ensureOk(
          await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: targetTitle }),
          }),
          "创建手稿章节失败",
        );
        const chapterData = await createRes.json() as {
          chapter?: {
            id: string;
            chapterNumber?: number;
            title?: string;
            path?: string;
            metadata?: { chapterNumber?: number; chapterContentHash?: string };
          };
        };
        const createdChapter = chapterData.chapter;
        const parsedNumber =
          typeof createdChapter?.chapterNumber === "number"
            ? createdChapter.chapterNumber
            : typeof createdChapter?.metadata?.chapterNumber === "number"
              ? createdChapter.metadata.chapterNumber
              : (() => {
                  const m = String(createdChapter?.id ?? "").match(/^chapter:(\d+)$/);
                  return m ? Number(m[1]) : undefined;
                })();
        if (node.content && typeof parsedNumber === "number" && parsedNumber > 0) {
          const expectedHash = createdChapter?.metadata?.chapterContentHash;
          if (!expectedHash) throw new Error("章节已创建，但未取得初始版本，未写入大纲。请重新打开本章核对。");
          await ensureOk(
            await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters/${parsedNumber}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ expectedHash, content: `# ${targetTitle}\n\n${node.content}` }),
            }),
            "写入提拔章节内容失败",
          );
        }
        toast("已提拔为手稿章节", "success");
        refreshFileTree();
        onResourceCreated?.();

        // T3 身份链回写：把新章号写进大纲条目 fields.targetChapterNumber，
        // 大纲与章节从此可互相推导（drafted 徽标、防重复提拔）。失败不阻断已建章节。
        const entryId = typeof node.metadata?.entryId === "string" ? node.metadata.entryId : undefined;
        const promotedChapterNumber = parsedNumber;
        if (entryId && typeof promotedChapterNumber === "number") {
          try {
            const encodedEntry = encodeURIComponent(entryId);
            const entryRes = await ensureOk(
              await fetch(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodedEntry}`),
              "读取大纲条目失败",
            );
            const entryPayload = await entryRes.json() as { entry?: { fields?: Record<string, unknown> } };
            const nextFields = buildTargetChapterFields(entryPayload.entry?.fields, promotedChapterNumber);
            await ensureOk(
              await fetch(`/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodedEntry}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  fields: nextFields,
                  source: "user",
                  revisionReason: "promote-outline",
                  // 自动回写目标章号不是冲突裁决：不要顺手清掉作者还没核对的机器写入冲突。
                  resolveConflict: false,
                }),
              }),
              "回写大纲目标章号失败",
            );
            void loadLoreSections();
          } catch (writeBackErr) {
            toast(`章节已创建，但大纲目标章号回写失败：${writeBackErr instanceof Error ? writeBackErr.message : String(writeBackErr)}`, "error");
          }
        }

        // 自动定位并切到写正文分区
        onZoneChange?.("write");
        showPanel("resources");
        setSidebarVisible(true);
        if (createdChapter?.id) {
          const normalizedId = createdChapter.id.startsWith("chapter:") ? createdChapter.id : `chapter:${createdChapter.id}`;
          handleOpen({
            id: normalizedId,
            kind: "chapter",
            title: createdChapter.title ?? targetTitle,
            ...(createdChapter.path ? { path: createdChapter.path } : {}),
            metadata: {
              bookId,
              isChapter: true,
              ...(typeof promotedChapterNumber === "number" ? { chapterNumber: promotedChapterNumber } : {}),
              ...(createdChapter.path ? { filePath: createdChapter.path } : {}),
            },
            capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
          });
        }
      } catch (err) {
        await alertDialog({
          title: "提拔章节失败",
          description: err instanceof Error ? err.message : "未知错误",
          destructive: true,
        });
      }
    }
  }, [bookId, fileClipboard, refreshFileTree, onResourceCreated, onZoneChange, setSplitNodeId, handleOpen, showPanel, confirmDialog, promptDialog, alertDialog, readWorkspaceFile]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!draftVisible || !activeNode || isTextEditingTarget(event.target)) return;
      const isModifier = event.ctrlKey || event.metaKey;
      if (isModifier && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void handleResourceAction({ type: "copy", node: activeNode });
      } else if (isModifier && event.key.toLowerCase() === "x") {
        event.preventDefault();
        void handleResourceAction({ type: "cut", node: activeNode });
      } else if (isModifier && event.key.toLowerCase() === "v") {
        event.preventDefault();
        void handleResourceAction({ type: "paste", node: activeNode });
      } else if (event.key === "Escape") {
        setFileClipboard(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeNode, draftVisible, handleResourceAction]);

  // 作品总览（新书时是书房起笔案头或建书十一问）：「资源」视图没有激活标签时显示。
  const effectiveStudioZone: StudioWorkbenchZone = activeZone ?? "write";

  const handleQuickCreateChapter = useCallback(async (overrideNumber?: number, overrideTitle?: string) => {
    if (!bookId || creatingChapter) return;
    setCreatingChapter(true);
    try {
      const nextNum = overrideNumber && overrideNumber > 0 ? overrideNumber : (() => {
        let maxNum = 0;
        const walk = (items: readonly WorkbenchResourceNode[]) => {
          for (const item of items) {
            if (item.kind === "chapter") {
              const num = typeof item.metadata?.chapterNumber === "number" ? item.metadata.chapterNumber : 0;
              if (num > maxNum) maxNum = num;
            }
            if (item.children) walk(item.children);
          }
        };
        walk(nodes);
        walk(fileTree.nodes);
        return maxNum + 1;
      })();
      const defaultTitle = overrideTitle?.trim() || (nextNum === 1 ? "起笔开篇" : "新章节");
      const createUrl = `/api/books/${encodeURIComponent(bookId)}/chapters`;
      const createInit: RequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: defaultTitle, ...(overrideNumber ? { chapterNumber: overrideNumber } : {}) }),
      };
      const payload = (runtimeFetch
        ? await runtimeFetch(createUrl, createInit)
        : await (await ensureOk(await fetch(createUrl, createInit), "新建章节失败")).json()) as {
        chapter?: {
          id: string;
          title?: string;
          content?: string;
          path?: string;
          chapterNumber?: number;
          metadata?: { chapterNumber?: number; chapterContentHash?: string; manuscriptId?: string | null };
        };
      };
      const created = payload.chapter;
      refreshFileTree();
      reloadNarrativeStructure();
      onResourceCreated?.();
      dispatchWritingProgress({ reason: "chapter-create", bookId });
      if (created?.id) {
        const normalizedId = created.id.startsWith("chapter:") ? created.id : `chapter:${created.id}`;
        const chapterNum =
          typeof created.chapterNumber === "number"
            ? created.chapterNumber
            : typeof created.metadata?.chapterNumber === "number"
              ? created.metadata.chapterNumber
              : nextNum;
        const cleanTitle = (created.title ?? defaultTitle).replace(/^第\s*\d+\s*章\s*/u, "").trim() || defaultTitle;
        const nextNode: WorkbenchResourceNode = {
          id: normalizedId,
          kind: "chapter",
          title: `第${chapterNum}章 ${cleanTitle}`,
          content: typeof created.content === "string" ? created.content : "",
          ...(created.path ? { path: created.path } : {}),
          metadata: {
            bookId,
            isChapter: true,
            detailSource: "detail",
            chapterNumber: chapterNum,
            manuscriptId: created.metadata?.manuscriptId,
            ...(typeof created.content === "string" && typeof created.metadata?.chapterContentHash === "string"
              ? { chapterContentHash: created.metadata.chapterContentHash } : {}),
            ...(created.path ? { filePath: created.path } : {}),
          },
          capabilities: {
            open: true,
            readonly: false,
            unsupported: false,
            edit: true,
            delete: true,
            apply: false,
          },
        };
        setLoadedFiles((prev) => new Map(prev).set(loadedFileKey(bookId, normalizedId), nextNode));
        setWriteCenterMode("draft");
        onZoneChange?.("write");
        showPanel("resources");
        handleOpen(nextNode);
      }
      toast("已新建章节并铺开稿纸", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "新建章节失败", "error");
    } finally {
      setCreatingChapter(false);
    }
  }, [bookId, creatingChapter, nodes, fileTree.nodes, runtimeFetch, refreshFileTree, reloadNarrativeStructure, onResourceCreated, onZoneChange, showPanel, handleOpen]);

  const handleQuickCreateNote = useCallback(async () => {
    if (!bookId || creatingNote) return;
    const rawName = await promptDialog({
      title: "新建附注 / 作者说 / 章节说",
      placeholder: "例如：第012章_章节说 或 上架感言",
      defaultValue: "作者说_备忘",
      confirmLabel: "创建附注",
    });
    if (!rawName?.trim()) return;
    const baseName = rawName.trim().replace(/\.md$/iu, "");
    const safeName = `${baseName.replace(/[/\\:*?"<>|]+/g, "_")}.md`;
    const filePath = `chapters/${safeName}`;
    setCreatingNote(true);
    try {
      const writeUrl = `/api/books/${encodeURIComponent(bookId)}/files`;
      const writeInit: RequestInit = {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: filePath,
          content: `# ${baseName}\n\n`,
          mode: "create",
        }),
      };
      if (runtimeFetch) {
        await runtimeFetch(writeUrl, writeInit);
      } else {
        await ensureOk(await fetch(writeUrl, writeInit), "创建附注失败");
      }
      refreshFileTree();
      const noteNode: WorkbenchResourceNode = {
        id: `file:${filePath}`,
        kind: "file",
        title: safeName,
        path: filePath,
        content: `# ${baseName}\n\n`,
        metadata: {
          bookId,
          isFile: true,
          isChapterNote: true,
          filePath,
        },
        capabilities: {
          open: true,
          readonly: false,
          unsupported: false,
          edit: true,
          delete: true,
          apply: false,
        },
      };
      setLoadedFiles((prev) => new Map(prev).set(loadedFileKey(bookId, noteNode.id), noteNode));
      setWriteCenterMode("draft");
      onZoneChange?.("write");
      showPanel("resources");
      handleOpen(noteNode);
      toast("已新建附注文档（不计入正文章数）", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "创建附注失败", "error");
    } finally {
      setCreatingNote(false);
    }
  }, [bookId, creatingNote, promptDialog, runtimeFetch, refreshFileTree, onZoneChange, showPanel, handleOpen]);

  const lastDissectLocationRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeZone !== "dissect") {
      if (lastDissectLocationRef.current !== null) setDissectDocRequest(null);
      lastDissectLocationRef.current = null;
      return;
    }
    const location = JSON.stringify([bookId, dissectMode, dissectDocPath]);
    if (lastDissectLocationRef.current === location) return;
    lastDissectLocationRef.current = location;
    if (dissectDocPath) setDissectDocRequest(null);
    if (dissectMode === "practice" && !dissectDocPath) {
      const dirty = dissectDirtyRef.current;
      void guardLeave(dirty ? [dirty] : [], () => setDissectOverlayMode("practice"));
    } else {
      setDissectOverlayMode("dissect");
    }
  }, [activeZone, bookId, dissectDocPath, dissectMode, guardLeave]);

  // 外层创作分区在中栏打开对应工作区，稿纸继续保活。
  const appliedZoneKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const zoneKey = `${bookId ?? "global"}:${effectiveStudioZone}`;
    if (appliedZoneKeyRef.current === zoneKey) return;
    appliedZoneKeyRef.current = zoneKey;
    setWorldMapRequest((request) => request && request.bookId === bookId && request.zone === effectiveStudioZone ? request : null);

    if (effectiveStudioZone === "settings") {
      setBaseCenterOverlay(null);
      setDissectOpen(false);
      updateShowSettings(true);
      return;
    }
    updateShowSettings(false);
    if (effectiveStudioZone === "workflow") {
      setBaseCenterOverlay(null);
      setDissectOpen(false);
      return;
    }
    if (effectiveStudioZone === "dissect") {
      setBaseCenterOverlay(null);
      // 文风提炼跑批表单已下线：养料分区只剩拆书库一个中栏浮层。
      setDissectOpen(true);
      if (!idePanesUseOverlay(layoutModeRef.current) && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
      return;
    }
    setDissectOpen(false);
    if (effectiveStudioZone === "outline") {
      // 极简三栏：outline 分区在中栏主舞台展开「大纲与伏笔」浮层，右栏保持纯 AI 对话。
      setBaseCenterOverlay("outline-fullscreen");
      revealPanel("resources");
      if (!idePanesUseOverlay(layoutModeRef.current) && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
      return;
    }
    if (effectiveStudioZone === "lore") {
      // 极简三栏：lore 分区在中栏主舞台展开「角色与设定」浮层，右栏保持纯 AI 对话。
      setBaseCenterOverlay("lore");
      revealPanel("resources");
      if (!idePanesUseOverlay(layoutModeRef.current) && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
      return;
    }
    // write 分区：右栏与左栏均尊重作者显隐偏好，只保证稿纸在场。
    setBaseCenterOverlay(null);
    revealPanel("resources");
    if (!idePanesUseOverlay(layoutModeRef.current) && desktopPanePrefsRef.current.sidebar === undefined) setSidebarVisible(true);
  }, [effectiveStudioZone, bookId, revealPanel]);

  const pureChapterNodes = useMemo(() => {
    const fromFileTree = collectChapterTreeNodes(fileTree.nodes);
    const fromWorkspace = collectChapterTreeNodes(nodes);
    if (!runtimeProductMode) return fromFileTree.length > 0 ? fromFileTree : fromWorkspace;
    // Studio 正文章节目录按章号合并两个来源。正式/虚拟节点取工作区身份，文件树缓存迟到也不会出现双份或闪空。
    const chapters = new Map<number | string, WorkbenchResourceNode>();
    const collect = (items: readonly WorkbenchResourceNode[]) => {
      for (const item of items) {
        if (item.kind === "chapter") {
          const number = item.metadata?.chapterNumber;
          chapters.set(typeof number === "number" ? number : item.id, item);
        }
        if (item.children) collect(item.children);
      }
    };
    collect(fromFileTree);
    collect(fromWorkspace);
    // 合并服务端 writingState 磁盘章节摘要：哪怕 index.json 未同步或文件树缓存迟到，左栏也不会误报「已写 0 章」
    if (bookId && serverWritingSummary && serverWritingSummary.bookId === bookId) {
      for (const ch of serverWritingSummary.chapters) {
        if (!chapters.has(ch.chapterNumber)) {
          const fileName = ch.chapterPath.split("/").pop() || `第${ch.chapterNumber}章.md`;
          chapters.set(
            ch.chapterNumber,
            mapBookFileEntryToNode({ name: fileName, path: ch.chapterPath, type: "file" }, bookId),
          );
        }
      }
    }
    return [...chapters.values()];
  }, [nodes, fileTree.nodes, runtimeProductMode, bookId, serverWritingSummary]);

  const openChapterEditorsRef = useRef({ resolveTabNode, splitNodeId });
  openChapterEditorsRef.current = { resolveTabNode, splitNodeId };
  const getOpenChapterEditors = () => {
    const current = openChapterEditorsRef.current;
    const editors = ideTabsRef.current.tabs.flatMap((tab) => {
      const node = current.resolveTabNode(tab.id);
      const draft = primaryDraftsRef.current.get(loadedFileKey(bookId, tab.id));
      return node ? [{ node, split: false, busy: tab.dirty || draft?.dirty || draft?.saving }] : [];
    });
    const side = current.splitNodeId && current.resolveTabNode(current.splitNodeId);
    if (side) editors.push({ node: side, split: true, busy: splitDraftRef.current.dirty || splitDraftRef.current.saving });
    return editors;
  };

  const beginChapterDirectoryChange = (change: ChapterDirectoryMutation) => {
    if (chapterMutationRef.current?.bookId === bookId && chapterMutationRef.current) {
      throw new Error("回收站正在处理其他操作，请稍后重试。");
    }
    const editors = getOpenChapterEditors();
    // 覆盖恢复的原位置未必是现稿路径；服务端把占用原位置或同章号的现稿移走。
    const targets = [change];
    if (change.action === "overwrite") {
      for (const node of [...pureChapterNodes, ...editors.map(({ node }) => node)]) {
        const identity = chapterIdentity(node);
        if (identity?.chapterNumber === change.chapterNumber && identity) targets.push({ ...identity, action: change.action });
      }
    }
    const matches = (node: WorkbenchResourceNode) => {
      const identity = chapterIdentity(node);
      return Boolean(identity && targets.some(target => sameChapter(target, identity)));
    };
    const busy = editors.find(editor => editor.busy && matches(editor.node))?.node
      ?? [...writesInFlightRef.current].find(write => write.bookId === bookId && matches(write.node))?.node;
    if (busy) throw new Error(`「${busy.title}」有未保存的内容或正在保存。请先保存或处理版本冲突，再操作回收站。`);

    const mutation = { bookId, matches };
    chapterMutationRef.current = mutation;
    setChapterMutation(mutation);
    return () => {
      if (chapterMutationRef.current !== mutation) return;
      chapterMutationRef.current = null;
      setChapterMutation(null);
    };
  };

  const handleChapterDirectoryChanged = async (change: ChapterDirectoryChange) => {
    if (change.action === "purge" || mountedBookScope.current !== bookScope) return;
    const destination = { chapterNumber: change.chapterNumber, relativePath: normalizeChapterDirectoryPath(change.relativePath) };
    const displacedPath = normalizeChapterDirectoryPath(change.displacedRelativePath);
    const mutation = chapterMutationRef.current;
    const matches = (node: WorkbenchResourceNode) => {
      const identity = chapterIdentity(node);
      if (!identity) return false;
      if (sameChapter(destination, identity)) return true;
      if (change.action !== "overwrite") return false;
      return displacedPath ? sameChapter({ ...destination, relativePath: displacedPath }, identity) : Boolean(mutation?.matches(node));
    };
    const affected = getOpenChapterEditors().filter(({ node }) => matches(node));
    if (change.action === "trash" || change.action === "overwrite") {
      // 已成功落盘，旧路径的在途读取不得重新打开被移走的稿件，或覆盖恢复后的缓存。
      for (const [controller, node] of fileReadControllersRef.current) if (matches(node)) controller.abort();
    }
    if (change.action === "trash") {
      const closedIds = new Set<string>();
      for (const { node, split } of affected) {
        if (split) {
          updateSplitNodeId(null);
          splitDraftRef.current = { dirty: false, saving: false, title: "分屏正文" };
        } else {
          ideTabsRef.current.closeTab(node.id);
        }
        closedIds.add(node.id);
        primaryDraftsRef.current.delete(loadedFileKey(bookId, node.id));
        clearEditorState(node.id);
      }
      setLoadedFiles((previous) => {
        const next = new Map(previous);
        for (const [key, node] of previous) {
          if (key === loadedFileKey(bookId, node.id) && (closedIds.has(node.id) || matches(node))) next.delete(key);
        }
        return next.size === previous.size ? previous : next;
      });
    }
    refreshFileTree();
    reloadNarrativeStructure();
    const reloading = onResourceCreated?.();
    if (change.action !== "overwrite" || !destination.relativePath || affected.length === 0) {
      await reloading;
      return;
    }

    const path = destination.relativePath;
    const generation = fileReadGenerationRef.current;
    const controller = new AbortController();
    fileReadControllersRef.current.set(controller, affected[0]!.node);
    try {
      const [{ content, chapterContentHash, manuscriptId }] = await Promise.all([readWorkspaceFile(path, controller.signal), reloading]);
      if (controller.signal.aborted || fileReadGenerationRef.current !== generation) return;
      if (typeof content !== "string") throw new Error("服务端未返回恢复后的正文。");
      const opened = getOpenChapterEditors();
      const updates = new Map<string, WorkbenchResourceNode>();
      for (const { node } of affected) {
        const sameId = opened.filter(editor => editor.node.id === node.id);
        if (!sameId.length || sameId.some(editor => editor.busy || !matches(editor.node))) continue;
        const key = loadedFileKey(bookId, node.id);
        restoredWorkspaceNodesRef.current.set(key, resourceMap.get(node.id));
        const restored = withFileContent({
          ...node, path, metadata: { ...node.metadata, filePath: path, chapterPath: path, chapterNumber: change.chapterNumber },
        }, content, chapterContentHash, manuscriptId);
        updates.set(key, restored);
      }
      if (updates.size) setLoadedFiles(previous => new Map([...previous, ...updates]));
    } catch (error) {
      if (!controller.signal.aborted && fileReadGenerationRef.current === generation) {
        toast(`章节已恢复，但未能刷新稿纸：${error instanceof Error ? error.message : String(error)} 请重新打开章节核对。`, "error");
      }
    } finally {
      fileReadControllersRef.current.delete(controller);
    }
  };

  const chapterNoteNodes = useMemo(
    () => collectChapterNoteNodes(fileTree.nodes),
    [fileTree.nodes],
  );

  // 由全书叙事结构 + 经纬大纲条目聚合卷分组、真实字数与大纲待写章
  const { volumeGroups, plannedOutlineChapters, chapterWordCounts } = useMemo(() => {
    const counts: Record<number, number> = {};
    const vols: VolumeGroupMeta[] = [];
    const plannedMap = new Map<number, PlannedOutlineChapterItem>();

    if (bookId && serverWritingSummary && serverWritingSummary.bookId === bookId) {
      for (const ch of serverWritingSummary.chapters) {
        if (typeof ch.wordCount === "number" && ch.wordCount > 0 && counts[ch.chapterNumber] === undefined) {
          counts[ch.chapterNumber] = ch.wordCount;
        }
      }
    }

    if (narrativeStructureState.status === "ready") {
      const data = narrativeStructureState.data;
      for (const ch of data.chapters ?? []) {
        if (typeof ch.number === "number" && typeof ch.wordCount === "number") {
          counts[ch.number] = ch.wordCount;
        }
      }
      for (const v of data.volumes ?? []) {
        vols.push({
          id: v.id,
          title: v.title,
          from: v.chapterRange.from,
          to: v.chapterRange.to,
          goal: v.goal,
        });
      }
      // 从已挂载的场景反推大纲已规划的章号与摘要
      const scenesByChapter = new Map<number, string[]>();
      for (const sc of data.scenes ?? []) {
        if (typeof sc.chapterNumber === "number" && sc.chapterNumber > 0) {
          const list = scenesByChapter.get(sc.chapterNumber) ?? [];
          list.push(sc.summary ? `${sc.title}：${sc.summary}` : sc.title);
          scenesByChapter.set(sc.chapterNumber, list);
        }
      }
      for (const [chNum, lines] of scenesByChapter.entries()) {
        plannedMap.set(chNum, {
          chapterNumber: chNum,
          title: `大纲规划第${chNum}章`,
          summary: lines.join("；"),
        });
      }
    }

    // 同时读取经纬「大纲」条目中的章纲节点，补充章节标题与细纲
    const visitOutline = (items: readonly WorkbenchResourceNode[]) => {
      for (const item of items) {
        if (item.kind === "jingwei-entry") {
          const fields = item.metadata?.fields as Record<string, unknown> | undefined;
          const targetNumRaw = fields?.targetChapterNumber ?? fields?.chapterNumber ?? item.metadata?.chapterNumber;
          const titleNumMatch = item.title.match(/第\s*(\d{1,6})\s*章/u);
          const chNum = typeof targetNumRaw === "number" && Number.isInteger(targetNumRaw) && targetNumRaw > 0
            ? targetNumRaw
            : titleNumMatch
              ? Number(titleNumMatch[1])
              : null;
          if (chNum !== null) {
            const cleanTitle = item.title.replace(/^第\s*\d+\s*章\s*[:：\s-]*/u, "").trim() || item.title;
            const summary = typeof item.content === "string" && item.content.trim()
              ? item.content.trim().slice(0, 180)
              : plannedMap.get(chNum)?.summary;
            plannedMap.set(chNum, {
              chapterNumber: chNum,
              title: cleanTitle,
              ...(summary ? { summary } : {}),
              sourceNode: item,
            });
          }
        }
        if (item.children) visitOutline(item.children);
      }
    };
    visitOutline(outlineTreeNodes);

    return {
      volumeGroups: vols,
      plannedOutlineChapters: [...plannedMap.values()].sort((a, b) => a.chapterNumber - b.chapterNumber),
      chapterWordCounts: counts,
    };
  }, [narrativeStructureState, outlineTreeNodes, bookId, serverWritingSummary]);

  // 单书工作台不变量：左二栏章节目录与右栏陪写抽屉在所有分区常驻（仅窄屏改覆盖层），
  // 分区只决定右栏页签与中栏浮层，不再隐藏任何一栏。

  // 地图是当前分区中的临时视图：包括从工坊/设置打开的定位深链。
  const worldMapOverlayOpen = worldMapRequest !== null && worldMapRequest.bookId === bookId && worldMapRequest.zone === effectiveStudioZone;
  const overlayKind = worldMapOverlayOpen
    ? "world-map"
    : centerOverlay === "new-book-guide"
      ? "new-book-guide"
      : effectiveStudioZone === "workflow"
        ? "workflow"
        : effectiveStudioZone === "settings" && showSettings
          ? "settings"
          : dissectOpen
            ? "dissect"
            : centerOverlay;
  const centerOverlayRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!worldMapOverlayOpen) {
      if (railAutoCollapsedRef.current) {
        railAutoCollapsedRef.current = false;
        setRailCollapsed(false);
      }
      return;
    }
    if (overlayPanes || !chatVisible || railCollapsedRef.current) return;
    const centerWidth = centerOverlayRef.current?.getBoundingClientRect().width ?? 0;
    if (centerWidth >= ATLAS_COMFORTABLE_WIDTH) return;
    railAutoCollapsedRef.current = true;
    setRailCollapsed(true);
  }, [chatVisible, overlayPanes, worldMapOverlayOpen]);

  const derivedWorkflowChapter = useMemo(() => {
    const activeNum = activeNode?.metadata?.chapterNumber;
    if (typeof activeNum === "number" && Number.isInteger(activeNum) && activeNum > 0) {
      return activeNum;
    }
    const existingNums = Object.keys(chapterWordCounts)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (existingNums.length > 0) {
      return Math.max(...existingNums) + 1;
    }
    return 1;
  }, [activeNode, chapterWordCounts]);

  // 中栏编排、设定与事实核对跟随当前章节。
  const railChapterNumber = typeof activeNode?.metadata?.chapterNumber === "number" && activeNode.metadata.chapterNumber > 0
    ? activeNode.metadata.chapterNumber
    : derivedWorkflowChapter;
  const railChapterContent = typeof activeNode?.metadata?.chapterNumber === "number" && typeof activeNode.content === "string"
    ? activeNode.content
    : "";

  const search = useWorkbenchSearch({
    bookId, bookTitle: bookRoot?.title, sessionId: activeSessionId, tabId: ideTabs.activeTabId,
    title: activeNode ? resourceDisplayTitle(activeNode) : undefined,
    zone: effectiveStudioZone, overlay: overlayKind ?? (draftVisible ? null : "facts"), mapFocus: worldMapRequest?.entryId,
    referenceOnly: worldMapOverlayOpen || dissectOpen || overlayKind === "new-book-guide" || overlayKind === "workflow" || overlayKind === "settings",
    openChapter: handleJumpToChapter,
    openEntry: handleOpenJingweiEntry,
    openMap: handleOpenWorldMap,
    openSession: id => {
      if (!bookSessions?.some(session => session.id === id) || !onSwitchSession) {
        toast("会话不在当前作品的可用列表中，请刷新后再试。", "warning");
        return;
      }
      onSwitchSession(id);
      setChatVisible(true);
      setRailCollapsed(false);
      if (overlayPanes) setSidebarVisible(false);
    },
    restore: origin => {
      if (origin.activeSessionId && origin.activeSessionId !== activeSessionId && bookSessions?.some(s => s.id === origin.activeSessionId)) {
        onSwitchSession?.(origin.activeSessionId);
      }
      if (origin.activeTabId && ideTabs.tabs.some(tab => tab.id === origin.activeTabId)) ideTabs.activateTab(origin.activeTabId);
      else if (!origin.activeTabId) ideTabs.deactivateView("resources");
      setWriteCenterMode(origin.centerOverlay === "facts" ? "quality" : "draft");
      if (origin.centerOverlay === "lore" || origin.centerOverlay === "outline-fullscreen") {
        setCenterOverlay(origin.centerOverlay);
        onZoneChange?.(origin.centerOverlay === "lore" ? "lore" : "outline");
      } else if (!origin.centerOverlay || origin.centerOverlay === "facts") {
        setCenterOverlay(null);
        onZoneChange?.("write");
      }
    },
  });
  const bookOverviewCanvas = (
    <WorkbenchCanvas
      node={null}
      nodes={nodes}
      loreEntries={loreFlatNodes}
      bookId={bookId}
      repositoryPath={repositoryPath}
      runtimeFetch={runtimeFetch}
      onSave={handleSaveWithProgress}
      draftOwnerId={draftOwnerId}
      onChapterSnapshot={acceptChapterSnapshot}
      onRetryDetail={readTab}
      onCanvasContextChange={handleCanvasContextChange}
      onGuideComplete={handleGuideCompleteWithOnboarding}
      chapterActions={chapterActions}
      jingweiActions={jingweiActions}
      toolbarSlotRef={toolbarSlotRef}
      isActive={draftVisible && !worldMapOverlayOpen}
      onJumpToChapter={handleJumpToChapter}
      onOpenWriteView={handleOpenWriteView}
      onOpenJingweiEntry={handleOpenJingweiEntry}
      onOpenEntityDetail={handleOpenEntityFromGraph}
      onOpenEntityDrawer={handleOpenEntityFromGraph}
      onSendToNarrator={onSendToNarrator}
      onPrefillNarrator={prefillNarrator}
      {...(activeSessionId ? { narratorId: activeSessionId } : {})}
      selectionCandidate={selectionCandidate}
      onDismissSelectionCandidate={onDismissSelectionCandidate}
      liveChapterStream={liveChapterStream}
      chapterStageSummary={chapterStageSummary}
      studioCleanChrome
      {...(bookId ? { onCreateFirstChapter: () => void handleQuickCreateChapter() } : {})}
      onPromoteOutline={(outlineNode) => {
        void handleResourceAction({ type: "promote-outline", node: outlineNode });
      }}
    />
  );

  const chatHeaderActions = (
    <ChatHeaderActions
      sessions={bookSessions}
      activeSessionId={activeSessionId}
      onSwitchSession={onSwitchSession}
      onCreateSession={onCreateSession}
      onSwitchToAgent={onSwitchToAgent}
    />
  );

  const companionChat = (
    <div className="flex h-full min-h-0 flex-col" data-testid="ide-chat-pane">
      {chatNoticeSlot}
      <div className="min-h-0 flex-1 overflow-hidden">
        {chatSlot ?? (
          <div className="flex h-full min-h-0 flex-col items-center justify-center gap-4 p-6">
            <div className="flex size-10 items-center justify-center rounded-full bg-primary/10">
              <Feather className="size-5 text-primary" strokeWidth={1.65} />
            </div>
            <ChatEmptyTip />
            {onCreateSession ? (
              <button
                type="button"
                onClick={onCreateSession}
                className="mt-1 min-h-8 rounded-md bg-primary px-3 text-xs text-primary-foreground transition-colors hover:bg-primary/90 motion-reduce:transition-none"
              >
                新建对话
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
  return (
    <>
      <div
        className="nf-workbench-frame flex h-full w-full flex-col"
        style={{ minHeight: 0 }}
        data-testid="ide-workbench"
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || paletteOpen) return;
          const target = event.target as HTMLElement;
          if (!target.closest('[data-testid="studio-book-topbar"], .chapter-editor, [data-panel-id]')) return;
          if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === "KeyK") {
            event.preventDefault();
            setPaletteMode("search");
            setPaletteOpen(true);
          } else if (event.altKey && event.key === "ArrowLeft" && search.history.canReturn) {
            event.preventDefault();
            const origin = search.history.popOrigin();
            if (origin) search.onRestoreOrigin(origin);
          }
        }}
        data-layout-mode={layoutMode}
        data-pane-overlay={overlayPanes ? "true" : "false"}
        data-sidebar-visible={sidebarVisible ? "true" : "false"}
        data-chat-visible={chatVisible ? "true" : "false"}
        data-studio-unified="true"
        data-studio-zone={effectiveStudioZone}
      >
        <header
          className="relative flex h-10 min-h-10 shrink-0 items-center justify-between gap-3 bg-transparent px-3"
          data-testid="studio-book-topbar"
        >
          <div className="flex min-w-0 shrink items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              data-testid="topbar-directory-toggle"
              onClick={handleSidebarToggle}
              aria-pressed={sidebarVisible}
              className={`inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-md px-1.5 transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                sidebarVisible
                  ? "text-foreground hover:bg-background/55"
                  : "text-muted-foreground hover:bg-background/55 hover:text-foreground"
              }`}
              title={sidebarVisible ? "收起本书目录 (Ctrl+B)" : "展开本书目录 (Ctrl+B)"}
            >
              {sidebarVisible ? <PanelLeftClose className="size-4" strokeWidth={1.65} /> : <PanelLeftOpen className="size-4" strokeWidth={1.65} />}
              <span className="sr-only">目录</span>
            </button>
            <span className="nf-display truncate text-sm font-semibold text-foreground">
              《{bookRoot?.title ?? "未命名作品"}》
            </span>
            <span className={`shrink-0 whitespace-nowrap text-xs text-muted-foreground ${!worldMapOverlayOpen ? "hidden sm:inline" : ""}`}>
              · {STUDIO_ZONE_TITLES[effectiveStudioZone]}
            </span>
            {!draftVisible && !overlayKind ? (
              <button type="button" onClick={() => setWriteCenterMode("draft")} className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-background/55 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <ArrowLeft className="size-3.5" />回到稿纸
              </button>
            ) : null}
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end sm:justify-center">
            <button
              type="button"
              onClick={() => {
                setPaletteMode("search");
                setPaletteOpen(true);
              }}
              aria-label="全局搜索"
              className="inline-flex h-7 w-8 sm:w-64 md:w-80 lg:w-96 min-w-0 items-center justify-center sm:justify-between gap-2 rounded-lg border border-[var(--nf-hairline)] bg-card/55 px-2 sm:px-2.5 text-xs text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-card/85 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Search className="size-3.5 shrink-0" strokeWidth={1.65} />
                <span className="hidden truncate sm:inline">搜索本书、会话与知识库…</span>
              </span>
              <kbd className="hidden shrink-0 rounded border border-[var(--nf-hairline)] bg-background/60 px-1.5 py-0.5 font-mono text-2xs leading-none text-muted-foreground/85 sm:inline">
                Ctrl K
              </kbd>
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {bookId && overlayKind === null ? (
              <button
                type="button"
                aria-label="拆书与练笔"
                title="调阅个人拆书库、本书拆书笔记或刻意练笔"
                onClick={() => openOverlay("dissect")}
                className="inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-background/55 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <BookOpen aria-hidden="true" className="size-4" strokeWidth={1.65} />
                <span className="hidden lg:inline">拆书与练笔</span>
              </button>
            ) : null}

            {overlayKind === null ? (
              <button
                type="button"
                onClick={toggleFocusMode}
                aria-pressed={focusMode.active}
                className={`hidden sm:inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-xs transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  focusMode.active
                    ? "bg-background/65 font-medium text-primary"
                    : "text-muted-foreground hover:bg-background/55 hover:text-foreground"
                }`}
                title={focusMode.active ? "退出专注模式" : "进入专注模式"}
              >
                {focusMode.active ? <Minimize2 className="size-4" strokeWidth={1.65} /> : <Maximize2 className="size-4" strokeWidth={1.65} />}
                <span className="sr-only">{focusMode.active ? "退出专注" : "专注"}</span>
              </button>
            ) : worldMapOverlayOpen || overlayKind === "workflow" ? null : (
              <button
                type="button"
                onClick={closeCenterOverlay}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-2xs font-medium text-primary-foreground transition-colors motion-reduce:transition-none hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <PenLine className="size-3.5" />
                <span>回到稿纸</span>
              </button>
            )}
            {!worldMapOverlayOpen ? (
              <button
                type="button"
                data-testid="topbar-chat-toggle"
                onClick={handleChatToggle}
                aria-pressed={chatVisible && (overlayPanes || !railCollapsed)}
                className={`inline-flex min-h-8 min-w-8 items-center justify-center gap-1 rounded-md px-1.5 text-xs transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  chatVisible && (overlayPanes || !railCollapsed)
                    ? "text-foreground hover:bg-background/55"
                    : "text-muted-foreground hover:bg-background/55 hover:text-foreground"
                }`}
                title="展开或收起右侧陪写抽屉"
              >
                <MessageSquare className="size-4" strokeWidth={1.65} />
                <span className="sr-only">陪写</span>
              </button>
            ) : null}
          </div>
        </header>
        <SearchReturnBanner history={search.history} onRestore={search.onRestoreOrigin} />

      {/* ── Main Area（高反差哑光外框包裹一整张圆角主舞台：目录 + 稿纸 + 右栏陪写） ── */}
      <div className="flex min-h-0 flex-1 px-2 pb-2" style={{ minWidth: 0, minHeight: 0 }}>
      <div ref={layoutHostRef} className="nf-workbench-stage relative flex min-h-0 flex-1 flex-row" style={{ minWidth: 0, minHeight: 0 }}>
        <div ref={outerSplitHostRef} className="relative min-h-0 min-w-0 flex-1">
        <Allotment
          ref={outerAllotmentRef}
          key={`outer-layout:${layoutStorageId}`}
          proportionalLayout={false}
          separator={false}
          defaultSizes={ideOuterLayoutSizesToArray(initialLayoutSizes)}
          onReset={handleOuterLayoutReset}
          onDragEnd={handleOuterLayoutDragEnd}
        >
          {/* Sidebar — 纯 DOM 面板管理,React 通过 portal 渲染内容；章节目录在所有分区常驻。 */}
          <Allotment.Pane minSize={IDE_SIDEBAR_MIN_WIDTH} preferredSize={IDE_SIDEBAR_DEFAULT_WIDTH} visible={!overlayPanes && sidebarVisible}>
            <div ref={directoryPaneRef} id={directoryPaneId} data-sidebar-width={resolvedSidebarWidth} className="flex h-full flex-col border-r border-[var(--nf-hairline)] bg-muted/20">
              {/* PanelManager 宿主:面板容器由 React 渲染(归 React 所有),PanelManager 只切换显隐,React 通过 portal 往里渲染 */}
              <div ref={overlayPanes ? undefined : hostRef} className="flex-1 relative">
                {VIEW_IDS.map((id) => (
                  <div key={id} data-panel-id={id} style={{ position: "absolute", inset: 0, overflow: "auto", display: "none" }} aria-hidden="true" />
                ))}
              </div>
              {/* Portal 渲染各面板内容到上述 React 容器 */}
              {/* 资源：纯正文章节目录 ChapterDirectorySidebar（原始文件树收在其中），
                  底部固定「工作流 / 本书设置」入口——全屏接管走中栏浮层，稿纸不离场。 */}
              {panelsReady && getContainer("resources") && createPortal(
                  <div className="flex h-full min-h-0 flex-col">
                    <div className="min-h-0 flex-1 overflow-y-auto">
                      <ChapterDirectorySidebar
                        bookId={bookId}
                        bookTitle={bookRoot?.title}
                        onBackToShelf={onBackToShelf}
                        activeStage={
                          overlayKind === "outline-fullscreen"
                            ? "outline"
                            : overlayKind === "lore"
                              ? "lore"
                              : overlayKind === "workflow"
                                ? "workflow"
                                : overlayKind === "settings"
                                  ? "settings"
                                  : "draft"
                        }
                        onOpenOutline={() => {
                          if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
                          setCenterOverlay("outline-fullscreen");
                          onZoneChange?.("outline");
                        }}
                        onOpenLore={() => {
                          if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
                          setCenterOverlay("lore");
                          onZoneChange?.("lore");
                        }}
                        chapterNodes={pureChapterNodes}
                        noteNodes={chapterNoteNodes}
                        volumes={volumeGroups}
                        plannedChapters={plannedOutlineChapters}
                        chapterWordCounts={chapterWordCounts}
                        selectedNodeId={overlayKind === null && writeCenterMode === "draft" ? (activeNode?.id ?? null) : null}
                        chapterWordTarget={bookChapterWordTarget}
                        chapterAuditSummary={chapterAuditSummary}
                        chapterStageSummary={chapterStageSummary}
                        creatingChapter={creatingChapter}
                        creatingNote={creatingNote}
                        onOpenChapter={(chapterNode) => {
                          setCenterOverlay(null);
                          onZoneChange?.("write");
                          setWriteCenterMode("draft");
                          handleOpen(chapterNode);
                        }}
                        onOpenNote={(noteNode) => {
                          setCenterOverlay(null);
                          onZoneChange?.("write");
                          setWriteCenterMode("draft");
                          handleOpen(noteNode);
                        }}
                        onOpenPlannedChapter={() => {
                          if (idePanesUseOverlay(layoutModeRef.current)) setSidebarVisible(false);
                          setCenterOverlay("outline-fullscreen");
                          onZoneChange?.("outline");
                        }}
                        {...(bookId ? { onCreateChapter: () => void handleQuickCreateChapter() } : {})}
                        {...(bookId ? { onCreateNote: () => void handleQuickCreateNote() } : {})}
                        onBeforeChapterDirectoryChange={beginChapterDirectoryChange}
                        onChapterDirectoryChanged={handleChapterDirectoryChanged}
                        rawFilesSlot={
                          resourceFileNodes.length > 0 ? (
                            <WorkbenchResourceTree
                              nodes={resourceFileNodes}
                              selectedNodeId={activeNode?.id ?? null}
                              onOpen={(n) => {
                                if (effectiveStudioZone === "write") setWriteCenterMode("draft");
                                handleOpen(n);
                              }}
                              onAction={handleResourceAction}
                              cutNodeIds={fileClipboard?.mode === "cut" ? [fileClipboard.node.id] : []}
                              chapterAuditSummary={chapterAuditSummary}
                              sortStorageKey={`novelfork:resource-tree-sort:${bookId ?? "global"}:explorer`}
                            />
                          ) : null
                        }
                      />
                    </div>
                    {/* 立书五步待对齐提醒：上游改过时温和提醒核对下游，没有待对齐项时整块不渲染。 */}
                    <div className="shrink-0 px-2 pt-1.5">
                      <BookCreationReminderBar
                        bookId={bookId}
                        {...(runtimeFetch ? { fetchImpl: runtimeFetch } : {})}
                      />
                    </div>
                    {/* 底部固定入口：极简无副标题单行按钮。 */}
                    <div className="shrink-0 space-y-0.5 border-t border-[var(--nf-hairline)] px-2 py-1.5" data-testid="chapter-directory-footer">
                      {bookId ? (
                        <button
                          type="button"
                          className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted/60 hover:text-foreground"
                          onClick={handleOpenQualityDashboard}
                        >
                          <BookOpen className="size-4 shrink-0" strokeWidth={1.6} />
                          <span className="truncate">事实核对</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid="open-workflow-studio"
                        onClick={() => openOverlay("workflow")}
                        className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted/60 hover:text-foreground"
                      >
                        <Clapperboard className="size-4 shrink-0" strokeWidth={1.6} />
                        <span className="truncate">工作流</span>
                      </button>
                      <button
                        type="button"
                        data-testid="open-book-settings"
                        onClick={() => openOverlay("settings")}
                        className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted/60 hover:text-foreground"
                      >
                        <Settings2 className="size-4 shrink-0" strokeWidth={1.6} />
                        <span className="truncate">本书设置</span>
                      </button>
                    </div>
                  </div>,
                getContainer("resources")!
              )}
            </div>
          </Allotment.Pane>

          {/* Editor */}
          <Allotment.Pane minSize={220}>
            <Allotment proportionalLayout>
              {/* 主编辑区 */}
              <Allotment.Pane minSize={200}>
                <div className="relative flex h-full min-h-0 flex-1 flex-col bg-[var(--nf-paper,var(--card))]">
                  {/* 稿纸只切可见性，不退出正在运行的保存会话。 */}
                  <div className="h-full min-h-0 flex-col" style={{ display: draftVisible ? "flex" : "none" }} inert={!draftVisible || worldMapOverlayOpen}>
                  {draftVisible && (
                    <EditorTabs
                      tabs={ideTabs.tabs}
                      activeTabId={ideTabs.activeTabId}
                      activeView={tabView}
                      onActivate={ideTabs.activateTab}
                      onClose={handleCloseTab}
                      onCloseOthers={handleCloseOthers}
                      onCloseAll={handleCloseAllTabs}
                      onCloseSaved={handleCloseSaved}
                      onCloseRight={handleCloseRight}
                      onTogglePin={ideTabs.togglePin}
                      onReorder={ideTabs.reorderTabs}
                      actionsSlotRef={toolbarSlotRef}
                      onSplitRight={(tabId) => setSplitNodeId(tabId)}
                    />
                  )}
                  {draftVisible && bookId && rippleNotice && rippleNotice.bookId === bookId && rippleNotice.generation === fileReadGenerationRef.current && prefillNarrator ? (
                    <div className="shrink-0 border-b border-border/60 px-3 py-1.5">
                      <ChapterRippleNotice
                        key={rippleNotice.request}
                        bookId={bookId}
                        editedChapter={rippleNotice.editedChapter}
                        affectedBlueprints={rippleNotice.affectedBlueprints}
                        onPrefillNarrator={(prompt) => {
                          prefillNarrator(prompt);
                          setRippleNotice(current => current === rippleNotice ? null : current);
                        }}
                        onDismiss={() => setRippleNotice(current => current === rippleNotice ? null : current)}
                      />
                    </div>
                  ) : null}
                  <div className="flex-1 min-h-0">
                  <EditorErrorBoundary>
                    {activeNode || multiTabNodes.length > 0 || (activeView !== "resources" && ideTabs.tabs.length > 0) ? (
                      <>
                        {/* 多实例条件渲染：所有打开的 Tab 保持 mount，非 active 用 display:none 隐藏 */}
                        {multiTabNodes.map(({ tabId, node: tabNode }) => {
                          const resolvedNode = tabId === ideTabs.activeTabId ? activeNode : tabNode;
                          const locationReady =
                            tabId === ideTabs.activeTabId
                            && draftVisible
                            && !overlayKind
                            && Boolean(resolvedNode && (typeof resolvedNode.content === "string" || !resolvedNode.metadata?.isFile));
                          return (
                          <div key={tabId} style={{ display: tabId === ideTabs.activeTabId ? "contents" : "none" }} className="h-full">
                            <ChapterLocationContext.Provider value={locationReady ? locationRequest : null}>
                            <WorkbenchCanvas
                              node={resolvedNode}
                              nodes={nodes}
                              loreEntries={loreFlatNodes}
                              bookId={bookId}
                              repositoryPath={repositoryPath}
                              runtimeFetch={runtimeFetch}
                              onSave={handleSaveWithProgress}
                              draftOwnerId={draftOwnerId}
                              onChapterSnapshot={acceptChapterSnapshot}
                              onRetryDetail={readTab}
                              onCanvasContextChange={handleCanvasContextChange}
                              onGuideComplete={handleGuideCompleteWithOnboarding}
                              chapterActions={chapterActions}
                              jingweiActions={jingweiActions}
                              toolbarSlotRef={toolbarSlotRef}
                              isActive={draftVisible && !worldMapOverlayOpen && tabId === ideTabs.activeTabId}
                              mutationPaused={isChapterMutationPaused(tabNode)}
                              onJumpToChapter={handleJumpToChapter}
                              onOpenWriteView={handleOpenWriteView}
                              onOpenWorkflowStudio={() => openOverlay("workflow")}
                              onOpenJingweiEntry={handleOpenJingweiEntry}
                              onOpenEntityDetail={handleOpenEntityFromGraph}
                              onOpenEntityDrawer={handleOpenEntityFromGraph}
                              onLocateEntryOnWorldMap={handleOpenWorldMap}
                              worldMapFocusEntryId={worldMapRequest?.entryId}
                              onSendToNarrator={onSendToNarrator}
                              onPrefillNarrator={prefillNarrator}
                              {...(activeSessionId ? { narratorId: activeSessionId } : {})}
                              selectionCandidate={selectionCandidate}
                              onDismissSelectionCandidate={onDismissSelectionCandidate}
                              liveChapterStream={liveChapterStream}
                              chapterStageSummary={chapterStageSummary}
                              onOpenResourceNode={handleOpen}
                              studioCleanChrome
                              {...(bookId ? { onCreateFirstChapter: () => void handleQuickCreateChapter() } : {})}
                              onPromoteOutline={(outlineNode) => {
                                void handleResourceAction({ type: "promote-outline", node: outlineNode });
                              }}
                            />
                            </ChapterLocationContext.Provider>
                          </div>
                          );
                        })}
                        {/* 「资源」里有标签但都没激活（点了「作品总览」或起书引导卡要看十一问）：标签保持挂载，前面显示作品总览。 */}
                        {!ideTabs.activeTabId && activeView === "resources" ? bookOverviewCanvas : null}
                      </>
                    ) : activeView === "resources" ? (
                      bookOverviewCanvas
                    ) : (
                      <ViewEmptyState view={activeView} sidebarVisible={sidebarVisible} onShowSidebar={() => handleViewClick(activeView)} />
                    )}
                  </EditorErrorBoundary>
                  </div>
                  </div>
                  {!draftVisible && bookId ? (
                    <div className="min-h-0 flex-1">
                      <EditorErrorBoundary>
                        <QualityCenterPanel
                          bookId={bookId}
                          currentChapter={derivedWorkflowChapter}
                          chapterContent={railChapterContent}
                          onJumpToChapter={handleJumpToChapter}
                          onOpenJingweiEntry={handleOpenJingweiEntry}
                          {...(prefillNarrator ? { onPrefillNarrator: prefillNarrator } : {})}
                        />
                      </EditorErrorBoundary>
                    </div>
                  ) : null}

                  {/* ── 中栏主舞台切换：大纲与伏笔 / 角色与设定 / 世界地图 / 工作流 / 本书设置。
                      稿纸在下方保活（不卸载），点章节或「← 回到稿纸」一键回写。 ── */}
                  {overlayKind !== null ? (
                    <div
                      ref={centerOverlayRef}
                      className="absolute inset-0 z-30 flex min-w-0 flex-col bg-background"
                      data-testid="center-overlay"
                      data-overlay-kind={overlayKind}
                      onKeyDown={(event) => {
                        if (event.key !== "Escape" || event.defaultPrevented || paletteOpen) return;
                        if (isTextEditingTarget(event.target)) return;
                        if (event.target instanceof HTMLElement && event.target.closest('[role="dialog"]')) return;
                        if (overlayKind === "lore" || overlayKind === "outline-fullscreen") {
                          event.stopPropagation();
                          closeCenterOverlay();
                        }
                      }}
                    >
                      {overlayKind !== "settings" && overlayKind !== "workflow" && overlayKind !== "world-map" ? (
                        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-card/80 px-2">
                          <button
                            type="button"
                            data-testid="center-overlay-back"
                            onClick={closeCenterOverlay}
                            className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-foreground transition-colors duration-150 ease-out hover:bg-muted/70"
                          >
                            <ArrowLeft className="size-3.5" strokeWidth={1.8} />
                            回到稿纸
                          </button>
                          <span className="truncate text-xs font-semibold text-muted-foreground">
                            {overlayKind === "lore" ? "角色与设定"
                              : overlayKind === "outline-fullscreen" ? "大纲与伏笔"
                                : "拆书与练笔"}
                          </span>
                        </div>
                      ) : null}
                      <div className="min-h-0 min-w-0 flex-1 overflow-hidden" data-testid="center-overlay-body">
                        <EditorErrorBoundary>
                          <Suspense fallback={<div role="status" className="flex h-full items-center justify-center text-xs text-muted-foreground">正在载入工作区…</div>}>
                          {overlayKind === "world-map" && bookId ? (
                              <LazyWorldMapStudio
                                key={bookId}
                                bookId={bookId}
                                focusEntryId={worldMapRequest?.entryId}
                                focusEntrySeq={worldMapRequest?.seq}
                                onBackToWrite={closeCenterOverlay}
                                backButtonTestId="center-overlay-back"
                                onOpenEntry={handleOpenMapEntry}
                                onOpenForeshadow={handleOpenForeshadow}
                                onOpenChapter={(chapterNumber, quote) => {
                                  handleJumpToChapter(chapterNumber, quote);
                                }}
                              />
                          ) : overlayKind === "lore" && bookId ? (
                            <LazyLoreCompanion
                              key={bookId}
                              bookId={bookId}
                              nodes={loreFlatNodes}
                              currentChapter={railChapterNumber}
                              openCardRequest={loreCardRequest}
                              onSaveEntry={jingweiActions?.onSave ?? (async () => undefined)}
                              onDeleteEntry={jingweiActions?.onDelete}
                              onOpenWorldMap={(entryId) => handleOpenWorldMap(typeof entryId === "string" ? entryId : null)}
                              onOpenChapter={(chapterNumber, quote) => {
                                handleJumpToChapter(chapterNumber, quote);
                              }}
                              onSendToNarrator={onSendToNarrator}
                            />
                          ) : overlayKind === "outline-fullscreen" && bookId ? (
                            <LazyStoryProgressionCanvas
                              key={bookId}
                              bookId={bookId}
                              initialView={outlineFocus}
                              currentChapter={railChapterNumber}
                              loreEntries={loreFlatNodes}
                              onOpenChapter={(ch, quote) => {
                                handleJumpToChapter(ch, quote);
                              }}
                              onOpenWriteView={handleOpenWriteView}
                              onOpenEntityDetail={(entity, entryId) => {
                                if (entryId) {
                                  handleOpenJingweiEntry(entryId);
                                } else {
                                  handleOpenEntityFromGraph(entity);
                                }
                              }}
                              onOpenWorldMap={(entryId) => handleOpenWorldMap(typeof entryId === "string" ? entryId : null)}
                              onPrefillNarrator={prefillNarrator}
                            />
                          ) : overlayKind === "workflow" && bookId ? (
                            <LazyBookWorkflowStudio
                              bookId={bookId}
                              bookTitle={bookRoot?.title}
                              currentChapter={derivedWorkflowChapter}
                              {...(activeSessionId ? { narratorId: activeSessionId } : {})}
                              onSendToNarrator={onSendToNarrator}
                              onBackToWrite={closeCenterOverlay}
                              backButtonTestId="center-overlay-back"
                            />
                          ) : overlayKind === "dissect" && bookId ? (
                            <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card">
                              <div role="tablist" aria-label="拆书库用途" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--nf-hairline)] bg-card px-3 py-1.5">
                                {([
                                  ["dissect", "本书笔记"],
                                  ["personal", "个人拆书库"],
                                  ["practice", "刻意练笔"],
                                ] as const).map(([mode, label]) => (
                                  <button
                                    key={mode}
                                    type="button"
                                    role="tab"
                                    aria-selected={dissectOverlayMode === mode}
                                    data-testid={`dissect-overlay-mode-${mode}`}
                                    onClick={() => changeDissectMode(mode)}
                                    className={`min-h-7 shrink-0 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 motion-reduce:transition-none ${
                                      dissectOverlayMode === mode
                                        ? "bg-primary/10 text-primary"
                                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                                    }`}
                                  >
                                    {label}
                                  </button>
                                ))}
                                <span className="ml-auto hidden text-2xs text-muted-foreground sm:inline">
                                  {dissectOverlayMode === "personal"
                                    ? "与主页共用书架，引用会填入本书对话"
                                    : dissectOverlayMode === "dissect"
                                      ? "查看归属当前作品的拆书档案"
                                      : "针对单一技法进行隔离短篇练习"}
                                </span>
                              </div>
                              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                                {dissectOverlayMode === "practice" ? (
                                  <LazyPracticeWorkshopPanel
                                    key={`practice:${bookId}`}
                                    bookId={bookId}
                                    defaultSidebarCollapsed
                                    fetchJson={dissectLibraryFetch}
                                    onSendToNarrator={onSendToNarrator}
                                  />
                                ) : (
                                  <LazyDissectLibraryPanel
                                    key={`${bookId}:${dissectOverlayMode}`}
                                    personal={dissectOverlayMode === "personal"}
                                    onOpenGlobalDissect={onOpenGlobalDissect}
                                    onPrefillNarrator={prefillNarrator}
                                    bookId={bookId}
                                    defaultSidebarCollapsed
                                    fetchJson={dissectLibraryFetch}
                                    onSendToNarrator={onSendToNarrator}
                                    onDirtyChange={handleDissectDirty}
                                    {...(dissectOverlayMode === "dissect" && requestedDissectPath ? { openDocPath: requestedDissectPath } : {})}
                                  />
                                )}
                              </div>
                            </div>
                          ) : overlayKind === "settings" && bookId ? (
                            <div className="h-full overflow-y-auto">
                              <LazyBookSettingsPanel
                                key={bookId}
                                bookId={bookId}
                                projectSettingsSlot={projectSettingsSlot}
                                {...(repositoryPath ? { repositoryPath } : {})}
                                onBack={closeCenterOverlay}
                                {...(settingsSection ? { initialSection: settingsSection, sectionFocusSeq: settingsFocusSeq } : {})}
                                // 当前聚焦 / 本书规则各只有一处能改：设置页只显示，按钮跳到唯一的编辑处。
                                onOpenCompass={() => {
                                  setSettingsSection(undefined);
                                  closeCenterOverlay();
                                }}
                                onOpenBookRules={() => {
                                  setSettingsSection(undefined);
                                  handleOpenLorePanel("rules");
                                }}
                                onOpenNewBookGuide={() => setCenterOverlay("new-book-guide")}
                                {...(onOpenWorkflows ? { onOpenWorkflows } : {})}
                              />
                            </div>
                          ) : overlayKind === "new-book-guide" && bookId ? (
                            <div className="h-full overflow-y-auto">
                              <LazyNewBookGuide
                                bookId={bookId}
                                bookTitle={bookRoot?.title ?? "未命名作品"}
                                onComplete={(outcome) => {
                                  closeCenterOverlay();
                                  handleGuideCompleteWithOnboarding(outcome);
                                }}
                                {...(prefillNarrator ? { onPrefillNarrator: prefillNarrator } : {})}
                              />
                            </div>
                          ) : null}
                          </Suspense>
                        </EditorErrorBoundary>
                      </div>
                    </div>
                  ) : null}
                </div>
              </Allotment.Pane>

              {/* 分屏参考面板（VS Code "Open to the Side"） */}
              {splitNode && (
                <Allotment.Pane minSize={200} visible={draftVisible}>
                  <div className="h-full flex-col overflow-hidden border-l border-[var(--nf-hairline)]" style={{ display: draftVisible ? "flex" : "none" }} inert={!draftVisible || worldMapOverlayOpen}>
                    <div className="flex min-h-9 shrink-0 items-center justify-between border-b border-[var(--nf-hairline)] bg-muted/20 px-3">
                      <span className="text-xs text-foreground truncate">{splitNode.title}</span>
                      <button
                        type="button"
                        onClick={() => setSplitNodeId(null)}
                        className="flex size-8 min-h-8 min-w-8 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground"
                        aria-label="关闭分屏"
                        title="关闭分屏"
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                    <div className="flex-1 min-h-0 overflow-y-auto">
                      <WorkbenchCanvas
                        node={splitNode}
                        nodes={nodes}
                        loreEntries={loreFlatNodes}
                        bookId={bookId}
                        repositoryPath={repositoryPath}
                        runtimeFetch={runtimeFetch}
                        onSave={handleSaveWithProgress}
                        draftOwnerId={draftOwnerId}
                        draftPane="split"
                        onChapterSnapshot={acceptChapterSnapshot}
                        onRetryDetail={readTab}
                        onCanvasContextChange={(context) => {
                          splitDraftRef.current = { dirty: context.dirty, forgetDraft: context.forgetDraft, saving: context.saving ?? false, title: splitNode.title };
                        }}
                        isActive={draftVisible && !worldMapOverlayOpen}
                        mutationPaused={isChapterMutationPaused(splitNode)}
                        chapterActions={chapterActions}
                        jingweiActions={jingweiActions}
                        onJumpToChapter={handleJumpToChapter}
                        onOpenWriteView={handleOpenWriteView}
                                          onOpenJingweiEntry={handleOpenJingweiEntry}
                        onOpenEntityDetail={handleOpenEntityFromGraph}
                        onOpenEntityDrawer={handleOpenEntityFromGraph}
                        onLocateEntryOnWorldMap={handleOpenWorldMap}
                        worldMapFocusEntryId={worldMapRequest?.entryId}
                        onSendToNarrator={onSendToNarrator}
                        onPrefillNarrator={prefillNarrator}
                        {...(activeSessionId ? { narratorId: activeSessionId } : {})}
                        selectionCandidate={selectionCandidate}
                        onDismissSelectionCandidate={onDismissSelectionCandidate}
                        liveChapterStream={liveChapterStream}
                        chapterStageSummary={chapterStageSummary}
                        onOpenResourceNode={handleOpen}
                        onPromoteOutline={(outlineNode) => {
                          void handleResourceAction({ type: "promote-outline", node: outlineNode });
                        }}
                      />
                    </div>
                  </div>
                </Allotment.Pane>
              )}
            </Allotment>
          </Allotment.Pane>

        </Allotment>
        {!overlayPanes && sidebarVisible ? (
          <IdePaneResizeHandle
            side="left"
            label="调整章节目录宽度"
            controlsId={directoryPaneId}
            width={resolvedSidebarWidth}
            minWidth={IDE_SIDEBAR_MIN_WIDTH}
            maxWidth={sidebarMaxInteractiveWidth}
            defaultWidth={IDE_SIDEBAR_DEFAULT_WIDTH}
            positionLeft={resolvedSidebarWidth}
            onPreviewWidth={(nextWidth) => {
              setPreviewSidebarWidth(nextWidth);
              if (nextWidth !== null) {
                const nextEditor = Math.max(IDE_EDITOR_MIN_WIDTH, effectiveOuterTotal - nextWidth);
                outerAllotmentRef.current?.resize([nextWidth, nextEditor]);
              }
            }}
            onCommitWidth={(nextWidth) => {
              const nextEditor = Math.max(IDE_EDITOR_MIN_WIDTH, effectiveOuterTotal - nextWidth);
              commitSidebarWidth(nextWidth, nextEditor);
              outerAllotmentRef.current?.resize([nextWidth, nextEditor]);
            }}
            onResetWidth={handleOuterLayoutReset}
            testId="ide-directory-resize-handle"
          />
        ) : null}
        </div>

        {/* 宽屏的陪写栏只挂对话，折叠时保留原生会话。 */}
        {!overlayPanes ? (
          <div className="h-full shrink-0" style={{ display: chatVisible ? "flex" : "none" }}>
            <CompanionRail
              bookId={bookId}
              layoutRef={layoutHostRef}
              {...(sidebarVisible ? { directoryRef: directoryPaneRef } : {})}
              minimumDraftWidth={IDE_DRAFT_COMFORTABLE_MIN_WIDTH}
              open={!railCollapsed}
              headerActions={chatHeaderActions}
              onOpenChange={(open) => {
                railAutoCollapsedRef.current = false;
                setRailCollapsed(!open);
                if (open) setChatVisible(true);
                updateDesktopPanePrefs({ railCollapsed: !open, ...(open ? { chat: true } : {}) });
              }}
            >
              {companionChat}
            </CompanionRail>
          </div>
        ) : null}
        {overlayPanes && !worldMapOverlayOpen && (sidebarVisible || chatVisible) ? (
          <button
            type="button"
            className="absolute inset-0 z-20 bg-black/20"
            aria-label="关闭面板"
            data-testid="ide-overlay-backdrop"
            onClick={() => {
              setSidebarVisible(false);
              setChatVisible(false);
            }}
          />
        ) : null}
        {overlayPanes ? (
          <div
            className={`absolute inset-y-0 left-0 z-30 flex w-[min(20rem,calc(100%_-_3rem))] flex-col border-r border-[var(--nf-hairline)] bg-card shadow-overlay transition-transform duration-200 motion-reduce:transition-none ${sidebarVisible && !worldMapOverlayOpen ? "translate-x-0" : "invisible -translate-x-full"}`}
            data-testid="ide-sidebar-overlay"
            aria-hidden={!sidebarVisible || worldMapOverlayOpen}
            inert={!sidebarVisible || worldMapOverlayOpen}
          >
            <div className="flex min-h-10 shrink-0 items-center justify-between border-b border-[var(--nf-hairline)] px-2.5">
              <span className="pl-1 text-xs font-medium tracking-wide text-foreground">
                本书目录
              </span>
              <button type="button" className="flex size-8 min-h-8 min-w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="关闭侧栏" onClick={() => setSidebarVisible(false)}>
                <X className="size-3.5" />
              </button>
            </div>
            <div ref={hostRef} className="flex-1 relative min-h-0">
              {VIEW_IDS.map((id) => (
                <div key={id} data-panel-id={id} style={{ position: "absolute", inset: 0, overflow: "auto", display: "none" }} aria-hidden="true" />
              ))}
            </div>
          </div>
        ) : null}
        {overlayPanes && chatVisible ? (
          <div className="absolute inset-y-0 right-0 z-30 flex w-[min(22rem,calc(100%_-_3rem))] flex-col border-l border-[var(--nf-hairline)] bg-card shadow-overlay" data-testid="ide-chat-overlay"
            style={worldMapOverlayOpen ? { display: "none" } : undefined} inert={worldMapOverlayOpen}>
            <CompanionRail
              bookId={bookId}
              open
              headerActions={chatHeaderActions}
              onOpenChange={(open) => { if (!open) setChatVisible(false); }}
              fillWidth
            >
              {companionChat}
            </CompanionRail>
          </div>
        ) : null}
      </div>
      </div>
    </div>

    {paletteOpen ? (
      <UnifiedSearchDialog
        key={bookId} open onClose={() => setPaletteOpen(false)} bookId={bookId} bookTitle={bookRoot?.title}
        initialMode={paletteMode} fileCommands={quickOpenCommands} ideCommands={ideCommands}
        returnHistory={search.history} captureOrigin={search.captureOrigin}
        onNavigate={search.onNavigate} onRestoreOrigin={search.onRestoreOrigin}
        requestJson={runtimeFetch ? <T,>(url: string, init?: RequestInit) => runtimeFetch(url, init) as Promise<T> : undefined}
      />
    ) : null}
    {search.reference ? <SearchReference hit={search.reference} onClose={search.closeReference} /> : null}

    {/* 文件/条目操作弹层（confirm/prompt/alert 的产品内实现） */}
      {dialogElement}
    </>
  );
}

// ── ChatHeaderActions ───────────────────────────────────

function ChatHeaderActions({
  sessions,
  activeSessionId,
  onSwitchSession,
  onCreateSession,
  onSwitchToAgent,
}: {
  sessions?: readonly { id: string; title: string; updatedAt?: string }[];
  activeSessionId?: string | null;
  onSwitchSession?: (id: string) => void;
  onCreateSession?: () => void;
  onSwitchToAgent?: () => void;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const filtered = useMemo(() => {
    if (!sessions) return [];
    if (!searchQuery.trim()) return sessions;
    const q = searchQuery.toLowerCase();
    return sessions.filter((s) => s.title.toLowerCase().includes(q));
  }, [sessions, searchQuery]);

  return (
    <div className="relative flex shrink-0 items-center gap-0.5" data-testid="ide-chat-header">
      <button type="button" title="会话历史" aria-label="会话历史" onClick={() => { setShowHistory(v => !v); setSearchQuery(""); }}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground">
        <Clock className="size-3.5" strokeWidth={1.65} />
      </button>
      {onCreateSession && (
        <button type="button" title="新建对话" aria-label="新建对话" onClick={onCreateSession}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground">
          <PlusCircle className="size-3.5" strokeWidth={1.65} />
        </button>
      )}
      {onSwitchToAgent && (
        <button type="button" title="在独立页面打开对话" aria-label="在独立页面打开对话" onClick={onSwitchToAgent}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground">
          <MessageSquare className="size-3.5" strokeWidth={1.65} />
        </button>
      )}

      {showHistory && (
        <div className="absolute right-0 top-9 z-50 w-72 rounded-xl border border-[var(--nf-hairline)] bg-popover shadow-overlay">
          <div className="flex items-center gap-2 border-b border-[var(--nf-hairline)] px-3 py-2">
            <Search className="size-3.5 text-muted-foreground shrink-0" />
            <input type="text" placeholder="搜索会话..." value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none" autoFocus />
          </div>
          <div className="max-h-56 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">无匹配会话</p>
            ) : filtered.map((s) => (
              <button key={s.id} type="button"
                className={`flex w-full items-center justify-between px-3 py-1.5 text-xs transition-colors ${
                  s.id === activeSessionId ? "bg-success/10 text-foreground font-medium" : "text-foreground hover:bg-muted/50"
                }`}
                onClick={() => { onSwitchSession?.(s.id); setShowHistory(false); }}>
                <span className="truncate">{s.title || "Untitled"}</span>
                <span className="shrink-0 ml-2 text-2xs text-muted-foreground">
                  {s.updatedAt ? formatRelativeTime(s.updatedAt) : ""}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function formatRelativeTime(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 604_800_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(dateStr).toLocaleDateString();
}

// ── 空白态 Tips ──────────────────────────────────────────

const EMPTY_TIPS: { text: string }[] = [
  { text: "第一次使用？在「使用指南」看看教程" },
  { text: "先把核心设定录进「立书 · 设定与地图」，叙述者写得会更准" },
  { text: "试试说「帮我写下一章」，叙述者会按大纲和设定起草" },
  { text: "写好的章节可以在章节编辑器里继续修" },
  { text: "写作卡壳？说「给我三个推进方向」" },
  { text: "直接粘贴大纲，让叙述者拆成章节" },
  { text: "时间线、关系变化和伏笔推进在「谋篇 · 大纲与脉络」里看" },
  { text: "说「检查一致性」，让叙述者查前后矛盾" },
  { text: "一本书可以开多个对话，写作和讨论分开更清楚" },
  { text: "对话太长变慢时，新建一个对话" },
  { text: "在设置里可以给不同任务选不同模型" },
];

function ChatEmptyTip() {
  const [tip] = useState(() => EMPTY_TIPS[Math.floor(Math.random() * EMPTY_TIPS.length)]);
  return (
    <div className="flex items-start gap-2 max-w-[260px] rounded-md bg-muted/40 px-3 py-2">
      <Lightbulb className="size-3.5 shrink-0 mt-0.5 text-warning" />
      <p className="text-xs text-muted-foreground leading-relaxed">{tip.text}</p>
    </div>
  );
}

// ── ViewEmptyState（无激活 Tab 时的编辑区空态） ──
// 空态模板：只说第一步点哪；侧栏收起时给一个展开按钮，免得「看左侧」指向一块看不见的地方。

const VIEW_EMPTY_COPY: Record<SidebarView, { steps: readonly string[] }> = {
  resources: {
    steps: ["在左侧章节目录里点开一章继续写", "或点「新建章节」铺开新稿纸"],
  },
  // 旧内层侧栏已下线：角色设定、故事推进、技能文风各自的分区直接渲染全屏工作区，
  // 以下空态实际上不可达，保留仅为兜底文案（不再指向已删除的左侧窄侧栏）。
  "characters-lore": {
    steps: ["在「立书 · 设定与地图 › 角色与设定」点开角色卡或设定条目编辑"],
  },
  storyline: {
    steps: ["「谋篇 · 大纲与脉络」中央的画布汇总下一章建议与伏笔账本", "页签里可切换大纲总览、伏笔中心、编年史时间线与章后事实"],
  },
  "skills-style": {
    steps: ["在「养料 · 拆书与文风」的拆书库里查阅拆书产物", "要启用或调整文风预设，请在对话里直接告诉叙述者"],
  },
};

function ViewEmptyState({ view, sidebarVisible, onShowSidebar }: {
  view: SidebarView;
  sidebarVisible: boolean;
  onShowSidebar: () => void;
}) {
  const meta = SIDEBAR_VIEWS.find((item) => item.id === view) ?? SIDEBAR_VIEWS[0]!;
  const copy = VIEW_EMPTY_COPY[view];
  const Icon = meta.icon;
  return (
    <div className="flex h-full items-center justify-center bg-background p-8" data-testid="view-empty-state">
      <div className="flex max-w-sm flex-col items-start gap-3">
        <span className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Icon className="size-5" strokeWidth={1.8} />
        </span>
        <div className="flex flex-col gap-1">
          <p className="text-base font-semibold text-foreground">{meta.label}</p>
        </div>
        <ol className="flex flex-col gap-1.5 text-sm text-foreground">
          {copy.steps.map((step, index) => (
            <li key={step} className="flex gap-2">
              <span className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-semibold text-muted-foreground">{index + 1}</span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
        {!sidebarVisible ? (
          <button
            type="button"
            onClick={onShowSidebar}
            className="mt-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            展开左侧栏
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ── ErrorBoundary（防止 lazy 面板加载失败崩溃整个编辑器） ──

interface EBState { error: Error | null }
class EditorErrorBoundary extends Component<{ children: ReactNode }, EBState> {
  state: EBState = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center bg-background">
          <TriangleAlert className="size-7 text-destructive" strokeWidth={1.8} aria-hidden="true" />
          <p className="text-sm font-medium text-foreground">面板加载失败</p>
          <p className="text-xs text-muted-foreground max-w-sm">{this.state.error.message}</p>
          <button
            type="button"
            className="mt-2 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:bg-primary/90"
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
