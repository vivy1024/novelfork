import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  IdeWorkbench,
  parseStorylineViewArtifact,
  type StudioWorkbenchZone,
  type WorkbenchFocusRequest,
  type WorkbenchOpenRequest,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/ide";
import type {
  DissectChapterTarget,
  ResourceSaveBaseline,
  ResourceSaveResult,
  SelectionCandidate,
  WorkbenchActiveFocus,
  WorkbenchCanvasContext,
  WorkbenchResourceNode,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";
import { dispatchWritingProgress, WRITING_PROGRESS_EVENT } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { resolveWorkbenchDeepLink, type WorkbenchDeepLinkTarget } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

import { requestComposerAppend } from "@vivy1024/narrafork-runtime-bridge/frontend/composer-append";
import { runtimeJson } from "./auth";
import {
  createRuntimeProductClient,
  type RuntimeBookSummary,
  type RuntimeProductClient,
  type RuntimeWorkspaceResource,
  type RuntimeWorkspaceSnapshot,
} from "./product-contract";
import type { ShellSessionItem } from "../shell/shell-route";
import type { ToolResultArtifact } from "../tool-results/types";
import { RuntimeNarratorPanelMount } from "./RuntimeNarratorPanelMount";
import { RuntimeProjectSettingsMount } from "./RuntimeProjectSettingsMount";
import { useWorkbenchNavigationGuard } from "./use-workbench-navigation-guard";
import { useWorkbenchFocusSync } from "./use-workbench-focus-sync";
import { useChapterLiveStream, type LiveChapterStreamState } from "./use-chapter-live-stream";
import { LIVE_CHAPTER_REFRESH_REASON, shouldReloadWorkspaceForProgress, type CompletedDomainToolSyncEvent } from "./domain-tool-sync";
import { narratorCannotSend, NarratorModelNotConfiguredError } from "./model-availability";
import { formatHumanReadableModelError } from "./human-model-errors";

export interface RuntimeWritingWorkbenchRouteProps {
  readonly bookId: string;
  readonly activeZone?: StudioWorkbenchZone;
  readonly onZoneChange?: (zone: StudioWorkbenchZone) => void;
  readonly onCanvasContextChange: (context: WorkbenchCanvasContext) => void;
  readonly onNavigateToConversation: (narratorId: string) => void;
  readonly modelSetupRequired?: boolean;
  readonly shellSessions?: readonly ShellSessionItem[];
  readonly onConfigureModel?: () => void;
  readonly onChanged?: () => void | Promise<void>;
  readonly client?: RuntimeProductClient;
  /** 本书设置里跳到「工作流画布」。 */
  readonly onOpenWorkflows?: () => void;
  readonly onOpenGlobalDissect?: (target: DissectChapterTarget) => void;
  readonly onBackToShelf?: () => void;
  readonly dissectMode?: "practice";
  readonly dissectDocPath?: string;
}

function toNode(bookId: string, resource: RuntimeWorkspaceResource, title?: string): WorkbenchResourceNode {
  const isChapter = resource.kind === "chapter";
  const isReadableReference = resource.kind === "story"
    || resource.kind === "story-markdown"
    || resource.kind === "jingwei"
    || resource.kind === "book-config"
    || resource.kind === "chapter-index";
  const kind: WorkbenchResourceNode["kind"] = isChapter
    ? "chapter"
    : isReadableReference
      ? "story"
      : "unsupported";
  const supported = isChapter || isReadableReference;
  const canRead = resource.capabilities.read === true;
  const canEdit = resource.capabilities.update === true && isChapter;
  const unsupportedReason = !supported
    ? `资源类型「${resource.kind}」当前没有接入 NovelFork 工作台查看器；文件仍保留在工作区，可用外部编辑器打开。`
    : undefined;
  return {
    id: resource.id,
    kind,
    title: title ?? resource.title,
    ...(resource.content !== undefined && resource.content !== null ? { content: resource.content } : {}),
    ...(resource.path ? { path: resource.path } : {}),
    metadata: {
      bookId,
      ...(resource.path ? { filePath: resource.path, isFile: true } : {}),
      ...(isChapter ? { isChapter: true } : {}),
      ...(typeof resource.content === "string" ? { detailSource: "detail" } : {}),
      ...(unsupportedReason ? { unsupportedReason } : {}),
      ...(resource.metadata ?? {}),
    },
    capabilities: {
      open: canRead,
      readonly: !canEdit,
      unsupported: !supported,
      edit: canEdit,
      delete: resource.capabilities.delete === true,
      apply: false,
    },
  };
}

function fileName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

function chapterFileTitle(resource: RuntimeWorkspaceResource, name: string): string {
  if (resource.kind !== "chapter") return name;
  const match = name.match(/^(\d{1,9})[_-](.+)\.md$/u);
  if (!match) return resource.title || name;
  const number = Number(match[1]);
  const title = resource.title?.trim() || match[2].replaceAll("_", " ");
  const prefix = /^第\s*(\d+)\s*章\s*/u.exec(title);
  const bareTitle = prefix && Number(prefix[1]) === number ? title.slice(prefix[0].length) : title;
  return `第${number}章 ${bareTitle}`.trimEnd();
}

/** Build the Explorer from the same path-shaped tree used by the IDE file view. */
function mapResourcesToFileTree(bookId: string, resources: readonly RuntimeWorkspaceResource[]): WorkbenchResourceNode[] {
  type MutableDir = WorkbenchResourceNode & { children: WorkbenchResourceNode[] };
  const roots: MutableDir[] = [];
  const ensureDir = (parts: string[]): MutableDir => {
    let siblings = roots;
    let currentPath = "";
    let current: MutableDir | undefined;
    for (let index = 0; index < parts.length; index += 1) {
      currentPath = currentPath ? `${currentPath}/${parts[index]}` : parts[index];
      let next = siblings.find((node) => node.metadata?.filePath === currentPath) as MutableDir | undefined;
      if (!next) {
        next = {
          id: `file-dir:${currentPath}`,
          kind: "group",
          title: index === 0 ? ({ chapters: "正文", story: "设定", jingwei: "经纬文件" }[parts[0]] ?? parts[0]) : parts[index],
          capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
          metadata: { bookId, filePath: currentPath, isDirectory: true },
          children: [],
        };
        siblings.push(next);
      }
      current = next;
      siblings = next.children as MutableDir[];
    }
    return current!;
  };

  for (const resource of resources) {
    const rawPath = resource.path
      ?? (typeof resource.metadata?.chapterPath === "string" ? resource.metadata.chapterPath : undefined)
      ?? (typeof resource.metadata?.filePath === "string" ? resource.metadata.filePath : undefined);
    const path = rawPath?.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
    if (!path) continue;
    const parts = path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    const parent = parts.length === 1 ? null : ensureDir(parts.slice(0, -1));
    const name = fileName(path);
    const leaf = toNode(bookId, resource, chapterFileTitle(resource, name));
    if (parent) parent.children.push(leaf);
    else roots.push(leaf as MutableDir);
  }
  // 章节标题是「第N章 …」，纯 localeCompare 会把第 10 章排到第 1 章前面，
  // 十章以上的书目录顺序全是乱的。numeric 让数字段按数值比较。
  const sort = (nodes: readonly WorkbenchResourceNode[]): WorkbenchResourceNode[] => [...nodes]
    .sort((a, b) => a.title.localeCompare(b.title, "zh", { numeric: true }))
    .map((node) => node.children ? { ...node, children: sort(node.children) } : node);
  return sort([...roots.values()]);
}

/** Maps the trusted Runtime snapshot into the retained NovelFork workbench. */
export function mapRuntimeWorkspaceToWorkbenchNodes(
  bookId: string,
  resources: readonly RuntimeWorkspaceResource[],
  book?: RuntimeBookSummary,
): WorkbenchResourceNode[] {
  const activeResources = resources.filter((resource) => {
    const status = resource.metadata?.status;
    return status !== "archived" && status !== "rejected";
  });
  const fileTree = mapResourcesToFileTree(bookId, activeResources);
  if (!book) return fileTree;
  return [{
    id: `book:${book.id}`,
    kind: "book",
    title: book.title,
    // 画布状态栏通过 metadata.book.chapterWordCount 读取作者配置的单章目标字数，
    // 之前这里只塞 bookId/status，导致编辑器目标字数恒显示"未设置"。
    metadata: {
      bookId,
      status: book.status,
      book: {
        id: book.id,
        title: book.title,
        ...(book.platform ? { platform: book.platform } : {}),
        ...(typeof book.chapterWordCount === "number" ? { chapterWordCount: book.chapterWordCount } : {}),
        ...(book.language === "zh" || book.language === "en" ? { language: book.language } : {}),
      },
    },
    capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
    children: fileTree,
  }];
}

/**
 * 结果卡产物 → 工作台资源 id。目前能在画布（工作台中间栏）打开的只有章节：
 * 产物带 resourceRef（章号）或本身就是 `chapter:N`。别的书的产物一律不认——叙述者面板
 * 已按书绑定，这里再核一次，防止串书打开。
 */
export function artifactResourceId(artifact: ToolResultArtifact, bookId: string): string | null {
  const ref = artifact.resourceRef && typeof artifact.resourceRef === "object" ? artifact.resourceRef as Record<string, unknown> : null;
  const refBook = typeof ref?.bookId === "string" ? ref.bookId : undefined;
  const metaBook = artifact.metadata && typeof artifact.metadata === "object" ? (artifact.metadata as Record<string, unknown>).bookId : undefined;
  if ((refBook && refBook !== bookId) || (typeof metaBook === "string" && metaBook && metaBook !== bookId)) return null;
  const chapterNumber = typeof ref?.chapterNumber === "number" ? ref.chapterNumber : undefined;
  if (Number.isInteger(chapterNumber) && chapterNumber! > 0) return `chapter:${chapterNumber}`;
  if (artifact.kind === "chapter" && /^chapter:\d+$/u.test(artifact.id)) return artifact.id;
  return null;
}

const SELECTION_ACTIONS = new Set(["continue", "polish", "rewrite", "expand", "compress"]);

/**
 * 选区候选 artifact → 编辑器候选。字段由 chapter.propose_selection 工具产出；
 * 长度上限在工具侧已校验（原文 1 万、候选 2 万字），这里只验形状与归属。
 */
export function parseSelectionCandidate(artifact: ToolResultArtifact, bookId: string): SelectionCandidate | null {
  if (artifact.kind !== "selection-candidate") return null;
  if (artifact.bookId !== bookId) return null;
  const { requestId, chapterNumber, from, to, sourceText, candidateText, action } = artifact;
  const hasFrom = from !== undefined && from !== null;
  const hasTo = to !== undefined && to !== null;
  const rangeValid = !hasFrom && !hasTo
    ? true
    : hasFrom && hasTo &&
      typeof from === "number" && Number.isSafeInteger(from) &&
      typeof to === "number" && Number.isSafeInteger(to) && to > from;
  if (
    typeof requestId !== "string" || requestId.length === 0
    || typeof chapterNumber !== "number" || !Number.isSafeInteger(chapterNumber) || chapterNumber <= 0
    || !rangeValid
    || typeof sourceText !== "string" || sourceText.trim() === ""
    || typeof candidateText !== "string" || candidateText.trim() === ""
    || typeof action !== "string"
    || !SELECTION_ACTIONS.has(action)
  ) return null;
  return {
    kind: "selection-candidate",
    id: typeof artifact.id === "string" && artifact.id ? artifact.id : requestId,
    requestId,
    bookId,
    chapterNumber,
    ...(hasFrom ? { from: from as number, to: to as number } : {}),
    sourceText,
    candidateText,
    action: action as SelectionCandidate["action"],
  };
}

export function findWorkbenchNode(nodes: readonly WorkbenchResourceNode[], id: string): WorkbenchResourceNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    const nested = node.children ? findWorkbenchNode(node.children, id) : null;
    if (nested) return nested;
  }
  return null;
}

function replaceNode(nodes: readonly WorkbenchResourceNode[], replacement: WorkbenchResourceNode): WorkbenchResourceNode[] {
  return nodes.map((node) => {
    if (node.id === replacement.id) return replacement;
    return node.children?.length ? { ...node, children: replaceNode(node.children, replacement) } : node;
  });
}

function liveChapterPath(filePath: string, bookRoot: string | null | undefined): string {
  const path = filePath.replaceAll("\\", "/").replace(/\/+/gu, "/");
  // 上游已使用 bookRoot 验证绝对路径属于本书；树节点只用工作区相对路径。
  if (bookRoot && /^(?:[a-z]:\/|\/)/iu.test(path)) {
    const root = bookRoot.replaceAll("\\", "/").replace(/\/+/gu, "/").replace(/\/$/u, "");
    return path.slice(root.length + 1);
  }
  return path.replace(/^\.\//u, "");
}

function overlayLiveChapter(
  nodes: WorkbenchResourceNode[], bookId: string, chapterNumber: number, title: string, path: string, liveStreaming: boolean,
): { nodes: WorkbenchResourceNode[]; node: WorkbenchResourceNode } {
  const id = `chapter:${chapterNumber}`;
  const existing = findWorkbenchNode(nodes, id);
  const liveMetadata = { chapterNumber, liveStreaming, livePreview: true, isChapter: true };
  if (existing) {
    const node = { ...existing, metadata: { ...existing.metadata, ...liveMetadata } };
    return { nodes: replaceNode(nodes, node), node };
  }
  const node: WorkbenchResourceNode = {
    id, kind: "chapter", title, path, content: "",
    metadata: { bookId, filePath: path, detailSource: "detail", ...liveMetadata },
    capabilities: { open: true, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
  };
  const parent = findWorkbenchNode(nodes, `file-dir:${path.slice(0, path.lastIndexOf("/"))}`)
    ?? findWorkbenchNode(nodes, "file-dir:chapters")
    ?? findWorkbenchNode(nodes, `book:${bookId}`);
  return {
    nodes: parent ? replaceNode(nodes, { ...parent, children: [...(parent.children ?? []), node] }) : [...nodes, node],
    node,
  };
}

/** 文件树的 file:… 是界面身份；保存必须匹配服务端工作区返回的正式章节身份。 */
export function findWritableChapterByPath(nodes: readonly WorkbenchResourceNode[], path: string): WorkbenchResourceNode | null {
  const normalized = path.replaceAll("\\", "/");
  for (const node of nodes) {
    if (node.kind === "chapter" && node.capabilities.edit && !node.id.startsWith("file:")
      && node.path?.replaceAll("\\", "/") === normalized) return node;
    const nested = node.children ? findWritableChapterByPath(node.children, path) : null;
    if (nested) return nested;
  }
  return null;
}

/**
 * Runtime workspace facade for the preserved IDE shell. The book ID is only a
 * semantic product identifier; every `/api/books/*` request is authenticated and
 * revalidated against the server-owned binding before novel-plugin can use it.
 */
export function RuntimeWritingWorkbenchRoute(props: RuntimeWritingWorkbenchRouteProps) {
  // 换书时一起隔离编辑目标、对账游标和加载队列；同书切换分区或刷新不重挂稿纸。
  return <BookWritingWorkbench key={props.bookId} {...props} />;
}

function BookWritingWorkbench({
  bookId,
  activeZone,
  onZoneChange,
  onCanvasContextChange,
  onNavigateToConversation,
  modelSetupRequired,
  shellSessions,
  onConfigureModel,
  onChanged,
  client: suppliedClient,
  onOpenWorkflows,
  onOpenGlobalDissect,
  onBackToShelf,
  dissectMode,
  dissectDocPath,
}: RuntimeWritingWorkbenchRouteProps) {
  const registerBeforeLeave = useWorkbenchNavigationGuard(bookId);
  const defaultClient = useMemo(() => createRuntimeProductClient(), []);
  const client = suppliedClient ?? defaultClient;
  const [nodes, setNodes] = useState<WorkbenchResourceNode[]>([]);
  const [selectedNode, setSelectedNode] = useState<WorkbenchResourceNode | null>(null);
  const [openRequest, setOpenRequest] = useState<WorkbenchOpenRequest | null>(null);
  const [focusRequest, setFocusRequest] = useState<WorkbenchFocusRequest | null>(null);
  const [deepLinkRequest, setDeepLinkRequest] = useState<{ bookId: string; target: WorkbenchDeepLinkTarget; seq: number } | null>(null);
  const [selectionCandidate, setSelectionCandidate] = useState<SelectionCandidate | null>(null);
  const [activeFocus, setActiveFocus] = useState<WorkbenchActiveFocus | null>(null);
  const [focusPaused, setFocusPaused] = useState(false);
  useWorkbenchFocusSync({ bookId, focus: activeFocus, paused: focusPaused });
  const [narrators, setNarrators] = useState<Awaited<ReturnType<RuntimeProductClient["listNarrators"]>>>([]);
  const [activeNarratorId, setActiveNarratorId] = useState<string | null>(null);
  const [workspaceContext, setWorkspaceContext] = useState<Pick<RuntimeWorkspaceSnapshot, "draftOwnerId" | "chapterCursor" | "book"> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creatingSession, setCreatingSession] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [openNotice, setOpenNotice] = useState<string | null>(null);
  const nodesRef = useRef<WorkbenchResourceNode[]>([]);
  nodesRef.current = nodes;
  type WorkspaceRead = Promise<WorkbenchResourceNode[] | null>;
  const queueRef = useRef<{ request: () => WorkspaceRead; readonly running: WorkspaceRead | null } | null>(null);
  const reload = useCallback(() => queueRef.current?.request() ?? Promise.resolve(null), []);
  const resolveMissingNode = useCallback(async (find: (items: WorkbenchResourceNode[]) => WorkbenchResourceNode | null) => {
    // 单纯查找不代表发生了写入。先复用已经在途的目录，仍未找到才补一次读取。
    const running = queueRef.current?.running;
    if (running) {
      const snapshot = await running;
      if (!snapshot) return null;
      const found = find(snapshot);
      if (found) return found;
    }
    return find((await reload()) ?? []);
  }, [reload]);
  const openSequence = useRef(0);
  const actionGenerationRef = useRef(0);
  const actionControllersRef = useRef(new Set<AbortController>());
  const currentBookIdRef = useRef(bookId);
  currentBookIdRef.current = bookId;

  const abortActions = useCallback(() => {
    actionGenerationRef.current += 1;
    openSequence.current += 1;
    for (const controller of actionControllersRef.current) controller.abort();
    actionControllersRef.current.clear();
  }, []);

  useEffect(() => abortActions, [abortActions, bookId]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let ready = false;
    let pending = false;
    let running: WorkspaceRead | null = null;

    const drain = async () => {
      let result: WorkbenchResourceNode[] | null = null;
      while (pending && !signal.aborted) {
        pending = false;
        try {
          const [workspace, sessions] = await Promise.all([
            client.getWorkspace(bookId, { signal, chapters: "metadata" }),
            ready ? undefined : client.listNarrators(bookId, { signal }),
          ]);
          // 首屏先交给作者。已在写作时则跳过过时的中间快照，不能覆盖刚保存的版本。
          if (signal.aborted || (ready && pending)) continue;
          if (workspace.book.id !== bookId) throw new Error("工作台与当前书籍不匹配，请重新加载。");
          const nextNodes = mapRuntimeWorkspaceToWorkbenchNodes(bookId, workspace.resources, workspace.book);
          if (sessions) {
            const readable = sessions.filter((candidate) => candidate.bookId === bookId && candidate.capabilities.read === true);
            const preferred = readable.find((candidate) => candidate.status !== "archived") ?? readable[0];
            setNarrators(readable);
            setActiveNarratorId((current) => current && readable.some((candidate) => candidate.id === current)
              ? current : preferred?.id ?? null);
          }
          // 等待目录的调用方可能在 React 下一次提交前就要定位新建章节。
          nodesRef.current = nextNodes;
          setNodes(nextNodes);
          setSelectedNode((current) => current ? findWorkbenchNode(nextNodes, current.id) : null);
          setWorkspaceContext({ book: workspace.book, draftOwnerId: workspace.draftOwnerId, chapterCursor: workspace.chapterCursor });
          ready = true;
          result = nextNodes;
        } catch (cause) {
          if (signal.aborted || pending) continue;
          setLoadError(cause instanceof Error && cause.message ? cause.message : "暂时无法读取书籍。");
          result = null;
        }
      }
      running = null;
      return signal.aborted ? null : result;
    };

    // 同步发出的资源回调和进度事件合为一次。请求中出现的新变更放到下一轮，
    // 所有等待者拿到最后一轮目录，避免「在画布打开」找不到刚创建的章。
    const request = () => {
      pending = true;
      if (!running) {
        setLoadError(null);
        running = Promise.resolve().then(drain);
      }
      return running;
    };
    queueRef.current = { request, get running() { return running; } };
    void request();
    return () => {
      queueRef.current = null;
      controller.abort();
    };
  }, [bookId, client]);

  // 叙述者结果卡「在画布打开」：打开对应章节。刚写完的章可能还没进资源树，先静默重载再找。
  // 选区候选额外把候选对象带进工作台，候选章打开的编辑器会出现对照与采用入口。
  const handleOpenArtifact = useCallback(async (artifact: ToolResultArtifact) => {
    const sequence = ++openSequence.current;
    const bookAtStart = currentBookIdRef.current;
    // 统一深链协议（T2.3）：结果卡的 workbench-deep-link artifact 直接派发给工作台定位。
    const deepLink = resolveWorkbenchDeepLink(artifact);
    if (deepLink) {
      setOpenNotice(null);
      setDeepLinkRequest((previous) => ({ bookId: bookAtStart, target: deepLink.target, seq: (previous?.seq ?? 0) + 1 }));
      return;
    }
    // 结果卡「去故事推进看」：不是资源，只是把侧栏切到故事推进的某一页。
    const storylineTab = parseStorylineViewArtifact(artifact);
    if (storylineTab) {
      setOpenNotice(null);
      setFocusRequest((previous) => ({ bookId: bookAtStart, tab: storylineTab, seq: (previous?.seq ?? 0) + 1 }));
      return;
    }
    const candidate = parseSelectionCandidate(artifact, bookAtStart);
    if (artifact.kind === "selection-candidate" && !candidate) {
      setOpenNotice("这条选区候选来自别的书或数据不完整，没法送回编辑器；请在对话里查看候选正文。");
      return;
    }
    const id = candidate ? `chapter:${candidate.chapterNumber}` : artifactResourceId(artifact, bookAtStart);
    if (!id) {
      setOpenNotice(`「${artifact.title ?? artifact.id}」不是本书的章节，工作台暂时打不开这类结果。`);
      return;
    }
    setOpenNotice(null);
    const node = findWorkbenchNode(nodesRef.current, id) ?? await resolveMissingNode((items) => findWorkbenchNode(items, id));
    if (sequence !== openSequence.current) return;
    if (!node) {
      setOpenNotice(`没在资源树里找到「${artifact.title ?? id}」：章节文件可能已被移动或删除，刷新后再试。`);
      return;
    }
    setSelectedNode(node);
    setOpenRequest((previous) => ({ bookId: bookAtStart, node, seq: (previous?.seq ?? 0) + 1 }));
    if (candidate) setSelectionCandidate(candidate);
    const locateQuote = typeof artifact.locateQuote === "string" ? artifact.locateQuote.trim() : "";
    if (locateQuote) {
      window.setTimeout(() => {
        if (sequence !== openSequence.current) return;
        window.dispatchEvent(new CustomEvent("novelfork:locate-in-editor", { detail: { quote: locateQuote } }));
      }, 120);
    }
  }, [resolveMissingNode]);

  // 外部改动由工作台的章节增量对账通知，不再另起整书轮询。
  useEffect(() => {
    const handler = (event: Event) => {
      if (shouldReloadWorkspaceForProgress(event, bookId)) void reload();
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, handler);
    return () => window.removeEventListener(WRITING_PROGRESS_EVENT, handler);
  }, [bookId, reload]);

  const handleSave = useCallback(async (node: WorkbenchResourceNode, content: string, baseline?: ResourceSaveBaseline): Promise<void | ResourceSaveResult> => {
    if (!node.capabilities.edit) throw new Error("这个文件不能编辑");
    const generation = actionGenerationRef.current;
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    try {
      let resourceId = node.id;
      if (node.id.startsWith("file:") && (node.kind === "chapter" || node.metadata?.isChapter === true)) {
        const path = typeof node.metadata?.filePath === "string" ? node.metadata.filePath : node.path;
        if (!path) throw new Error("章节缺少文件路径，无法确认保存目标，请重新打开章节。");
        const target = findWritableChapterByPath(nodesRef.current, path)
          ?? await resolveMissingNode((items) => findWritableChapterByPath(items, path));
        if (!target) throw new Error("此文件尚未关联到正式章节，请先接纳或导入为章节后保存；你的修改仍保留在编辑器中。");
        resourceId = target.id;
      }
      if (controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId) {
        throw new Error("书籍已切换，本次保存未执行。");
      }
      const isChapter = node.kind === "chapter" || node.metadata?.isChapter === true || resourceId.startsWith("chapter:");
      const expectedHash = baseline?.expectedHash;
      if (isChapter && !expectedHash) {
        throw new Error("缺少章节的编辑版本，本次没有写入。请先复制本地改动，再重新打开章节。");
      }
      const result = await client.saveWorkspaceResource(bookId, resourceId, content, {
        signal: controller.signal,
        ...(expectedHash ? { expectedHash } : {}),
        ...(isChapter && (typeof node.metadata?.manuscriptId === "string" || node.metadata?.manuscriptId === null)
          ? { expectedManuscriptId: node.metadata.manuscriptId } : {}),
      });
      if (controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId) return;
      // 保存不重拉目录；仅当已有读请求可能带回保存前的旧版本时令该轮失效。
      if (queueRef.current?.running) void reload();
      const saved = toNode(bookId, result.resource);
      setNodes((current) => replaceNode(current, saved));
      setSelectedNode((current) => current?.id === saved.id ? saved : current);
      const contentHash = saved.metadata?.chapterContentHash;
      return typeof contentHash === "string" ? { contentHash } : undefined;
    } finally {
      actionControllersRef.current.delete(controller);
    }
  }, [bookId, client, reload, resolveMissingNode]);

  const handleCreateSession = useCallback(async (title = "新建对话") => {
    if (creatingSession) return;
    const generation = actionGenerationRef.current;
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    setCreatingSession(true);
    setSessionError(null);
    try {
      const created = await client.createNarrator(bookId, { title }, { signal: controller.signal });
      if (controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId) return;
      setNarrators((current) => [
        ...current.filter((candidate) => candidate.id !== created.id),
        created,
      ]);
      setActiveNarratorId(created.id);
      if (generation === actionGenerationRef.current && currentBookIdRef.current === bookId) {
        await onChanged?.();
      }
    } catch (cause) {
      if (controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId) return;
      setSessionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      actionControllersRef.current.delete(controller);
      if (generation === actionGenerationRef.current && currentBookIdRef.current === bookId) {
        setCreatingSession(false);
      }
    }
  }, [bookId, client, creatingSession, onChanged]);

  // 原生面板里换模型不会重载工作台。复用外壳定期刷新的同书会话能力，不另开轮询，也不改会话绑定。
  useEffect(() => {
    if (!shellSessions) return;
    const updates = new Map(shellSessions.filter((session) => session.projectId === bookId)
      .map((session) => [session.id, session.canSend]));
    setNarrators((current) => {
      let changed = false;
      const next = current.map((candidate) => {
        const send = updates.get(candidate.id);
        if (send === undefined || send === candidate.capabilities.send) return candidate;
        changed = true;
        return { ...candidate, capabilities: { ...candidate.capabilities, send } };
      });
      return changed ? next : current;
    });
  }, [bookId, shellSessions]);

  const activeNarrator = narrators.find((candidate) => candidate.id === activeNarratorId) ?? null;
  const boundNarrator = activeNarrator?.bookId === bookId && activeNarrator.capabilities.read ? activeNarrator : null;
  // 叙述者可能使用自己的模型或继承全局默认。优先采用服务端对当前会话的判断。
  const needsModel = boundNarrator?.capabilities.send === undefined ? modelSetupRequired : narratorCannotSend(boundNarrator);
  const bookRoot = boundNarrator?.cwd;
  const narratorId = boundNarrator?.id;
  const liveStreamRef = useRef<LiveChapterStreamState | null>(null);
  const [finishingWrite, setFinishingWrite] = useState<{ narratorId: string; stream: LiveChapterStreamState } | null>(null);
  // 叙述者/写手完成写类领域工具（经纬/大纲/伏笔/记忆/文风/拆书等）后：按需静默重拉工作区，
  // 并按精确业务域派发全局热同步广播，让左中栏对应面板无刷新实时吃到最新状态。
  const handleDomainToolCompleted = useCallback((event: CompletedDomainToolSyncEvent) => {
    const publish = () => {
      if (!queueRef.current) return;
      dispatchWritingProgress({
        bookId,
        reason: `narrator-tool:${event.canonicalToolName}`,
        scopes: event.scopes,
        toolName: event.toolName,
        ...(event.practice ? { practice: event.practice } : {}),
      });
    };
    if (event.reloadWorkspace) {
      void reload().finally(publish);
      return;
    }
    publish();
  }, [bookId, reload]);
  const handleChapterWriteCompleted = useCallback((chapterNumber: number) => {
    const previous = liveStreamRef.current;
    // 新章还没出现在工作区快照时，保留当前视图直到刷新完成，避免标签闪回空白画布。
    const finishing = narratorId && previous?.bookId === bookId && previous.chapterNumber === chapterNumber
      ? { narratorId, stream: { ...previous, status: "completing" as const } }
      : null;
    if (finishing) setFinishingWrite(finishing);
    void reload().then((next) => {
      if (next && currentBookIdRef.current === bookId) {
        // reload 在服务端完成章节对账，再通知独立的文件树缓存和伴随面板刷新。
        dispatchWritingProgress({ bookId, reason: LIVE_CHAPTER_REFRESH_REASON, scopes: ["chapter", "memory"] });
      }
    }).finally(() => {
      if (finishing) setFinishingWrite((current) => current === finishing ? null : current);
    });
  }, [bookId, narratorId, reload]);
  const liveStream = useChapterLiveStream({
    bookId, narratorId, bookRoot,
    // 工作流领导者等其他本书叙述者的频道也要看:其写手子代理的帧不送绑定频道。
    watchedNarratorIds: narrators.map((candidate) => candidate.id),
    onChapterWriteCompleted: handleChapterWriteCompleted,
    onDomainToolCompleted: handleDomainToolCompleted,
  });
  liveStreamRef.current = liveStream;
  const liveChapterStream = liveStream ?? (
    finishingWrite && finishingWrite.narratorId === narratorId && finishingWrite.stream.bookId === bookId ? finishingWrite.stream : null
  );
  const liveChapterNumber = liveChapterStream?.chapterNumber;
  const liveChapterTitle = liveChapterStream?.title;
  const liveFilePath = liveChapterStream?.filePath;
  const isStreaming = liveStream !== null;
  const liveOverlay = useMemo(() => liveChapterNumber !== undefined && liveChapterTitle && liveFilePath
    ? overlayLiveChapter(nodes, bookId, liveChapterNumber, liveChapterTitle, liveChapterPath(liveFilePath, bookRoot), isStreaming)
    : null, [nodes, bookId, bookRoot, liveChapterNumber, liveChapterTitle, liveFilePath, isStreaming]);
  const liveToolUseId = liveStream?.toolUseId;
  const lastAutoOpenedTool = useRef<string | null>(null);
  useEffect(() => {
    if (!liveToolUseId || !liveOverlay) return;
    const key = JSON.stringify([bookId, narratorId, liveToolUseId]);
    if (lastAutoOpenedTool.current === key) return;
    lastAutoOpenedTool.current = key;
    const { node } = liveOverlay;
    setOpenNotice(null);
    setSelectedNode(node);
    setOpenRequest((previous) => ({ bookId, node, seq: (previous?.seq ?? 0) + 1 }));
    if (activeZone && activeZone !== "write") onZoneChange?.("write");
  }, [bookId, narratorId, liveToolUseId, liveOverlay, activeZone, onZoneChange]);

  // 原生输入框在恢复草稿后追加内容。队列最多暂存 4 条、每条 4000 个 UTF-16 单元，
  // 优先沿换行切分长引文；超过队列容量时不把残缺内容当成完整草稿交给作者。
  const handlePrefillNarrator = useCallback((text: string) => {
    if (!boundNarrator || currentBookIdRef.current !== bookId || !text.trim()) return;
    const parts: string[] = [];
    let rest = text;
    while (rest.length > 4000 && parts.length < 4) {
      const newline = rest.lastIndexOf("\n", 4000);
      const cut = newline >= 2000 ? newline : /[\uD800-\uDBFF]/.test(rest.charAt(3999)) ? 3999 : 4000;
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut + (rest[cut] === "\n" ? 1 : 0));
    }
    if (rest) parts.push(rest);
    if (parts.length > 4) {
      setOpenNotice("内容太长，未填入对话。请缩短选段或分次引用。");
      return;
    }
    for (const part of parts) requestComposerAppend(boundNarrator.id, part);
  }, [boundNarrator, bookId]);

  /**
   * 写作视图的动作按钮：把已确认的写章请求交给当前书籍已授权的叙述者。
   * 消息发送走 Runtime 的 canonical narrator API；bookId 只用于前端绑定校验，工具执行与权限确认仍在 Runtime 侧。
   */
  const handleSendToNarrator = useCallback(async (message: string) => {
    if (!boundNarrator) {
      throw new Error("当前没有属于此书的可用叙述者会话。");
    }
    const generation = actionGenerationRef.current;
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    const stale = () => controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId;
    try {
      // 没有可用模型时不发：否则 Runtime 照收（202）后只在「完成后继续」队列里静默排着。
      if (narratorCannotSend(boundNarrator)) {
        // 手里的叙述者状态可能过时（作者刚去设置里配好模型）：按服务端最新状态再确认一次。
        const latest = await client.listNarrators(bookId, { signal: controller.signal })
          .then((fresh) => fresh.find((candidate) => candidate.id === boundNarrator.id
            && candidate.bookId === bookId && candidate.capabilities.read === true) ?? null)
          .catch(() => null);
        if (stale()) return;
        if (latest) setNarrators((current) => current.map((candidate) => candidate.id === latest.id ? latest : candidate));
        if (!latest || narratorCannotSend(latest)) throw new NarratorModelNotConfiguredError();
      }
      await runtimeJson(`/api/narrators/${encodeURIComponent(boundNarrator.id)}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
        signal: controller.signal,
      });
    } catch (cause) {
      if (stale()) return;
      // 只有发起该动作的控件提示请求错误；提交成功后的异步错误由 Runtime 面板显示。
      if (cause instanceof NarratorModelNotConfiguredError) throw cause;
      const { title, advice } = formatHumanReadableModelError(cause);
      throw new Error(`${title}。${advice}`);
    } finally {
      actionControllersRef.current.delete(controller);
    }
  }, [boundNarrator, bookId, client]);

  /**
   * 建书十一问完成 → 刷新工作台资源。
   *
   * 编排消息由 novel-plugin 的 IdeWorkbench 构造后经 onSendToNarrator 发出：
   * 消息模板与十一问同属小说领域，放在产品壳里会让 Studio 值依赖 novel-plugin
   * 的 node 侧模块链（writing-skills loader 用 node:os），打不出浏览器包。
   */
  const handleGuideComplete = useCallback(() => {
    void reload();
  }, [reload]);

  const handleRuntimeFetch = useCallback(
    (input: string, init?: RequestInit) => runtimeJson<unknown>(input, init),
    [],
  );

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col" data-testid="runtime-writing-workbench">
      {openNotice ? (
        <div className="flex items-center gap-3 border-b border-border px-4 py-2">
          <p className="ml-auto flex items-center gap-2 text-xs text-warning" role="status" data-testid="workbench-open-notice">
            {openNotice}
            <button type="button" className="underline-offset-2 hover:underline" onClick={() => setOpenNotice(null)}>知道了</button>
          </p>
        </div>
      ) : null}
      {!workspaceContext && !loadError ? <p className="p-4 text-sm text-muted-foreground" role="status">正在加载工作台…</p> : null}
      {loadError ? (
        <Alert className="flex items-center justify-between gap-3">
          <span className="min-w-0 break-words">{workspaceContext ? "工作台刷新失败" : "工作台加载失败"}：{loadError}</span>
          <Button type="button" variant="outline" onClick={() => void reload()}>重试</Button>
        </Alert>
      ) : null}
      {sessionError ? <Alert>创建会话失败：{sessionError}</Alert> : null}
      {workspaceContext ? (
        <IdeWorkbench
          bookId={bookId}
          draftOwnerId={workspaceContext.draftOwnerId}
          chapterCursor={workspaceContext.chapterCursor}
          projectSettingsSlot={workspaceContext.book.runtimeProjectId?.trim() ? (
            <RuntimeProjectSettingsMount
              key={workspaceContext.book.runtimeProjectId}
              projectId={workspaceContext.book.runtimeProjectId}
            />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">本书尚未绑定运行环境，请稍后重新打开本书。</p>
          )}
          {...(activeZone ? { activeZone } : {})}
          {...(onZoneChange ? { onZoneChange } : {})}
          nodes={liveOverlay?.nodes ?? nodes}
          selectedNode={selectedNode}
          openRequest={openRequest}
          liveChapterStream={liveChapterStream}
          focusRequest={focusRequest}
          deepLinkRequest={deepLinkRequest}
          selectionCandidate={selectionCandidate}
          onDismissSelectionCandidate={() => setSelectionCandidate(null)}
          onOpen={setSelectedNode}
          onDeselectNode={() => setSelectedNode(null)}
          onSave={handleSave}
          onCanvasContextChange={onCanvasContextChange}
          onActiveFocusChange={setActiveFocus}
          onBeforeLeaveChange={registerBeforeLeave}
          runtimeProductMode
          runtimeFetch={handleRuntimeFetch}
          onResourceCreated={() => reload().then(() => undefined)}
          {...(onOpenWorkflows ? { onOpenWorkflows } : {})}
          {...(onOpenGlobalDissect ? { onOpenGlobalDissect } : {})}
          {...(onBackToShelf ? { onBackToShelf } : {})}
          {...(dissectMode ? { dissectMode } : {})}
          {...(dissectDocPath ? { dissectDocPath } : {})}
          chatNoticeSlot={needsModel ? (
            <div role="status" className="mx-2.5 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/25 bg-warning/8 px-2.5 py-1.5 text-2xs text-muted-foreground">
              <span className="min-w-0 flex-1 text-foreground/85">
                {boundNarrator ? "当前对话没有可用模型，AI 暂时无法回复。" : "还没有设置默认模型，AI 暂时无法回复。"}
              </span>
              {onConfigureModel ? (
                <Button type="button" size="xs" variant="outline" className="h-6 px-2 text-2xs" onClick={onConfigureModel}>去设置模型</Button>
              ) : null}
            </div>
          ) : null}
          chatSlot={boundNarrator ? (
            <RuntimeNarratorPanelMount
              key={boundNarrator.id}
              bookId={bookId}
              narrator={boundNarrator}
              hideDockTabs
              activeFocus={activeFocus}
              focusPaused={focusPaused}
              onToggleFocusPaused={() => setFocusPaused((prev) => !prev)}
              onOpenArtifact={(artifact) => void handleOpenArtifact(artifact)}
              onOpenChapter={(chapterNumber) => void handleOpenArtifact({ kind: "chapter", id: `chapter:${chapterNumber}` })}
            />
          ) : undefined}
          onSwitchToAgent={boundNarrator ? () => onNavigateToConversation(boundNarrator.id) : undefined}
          onPrefillNarrator={boundNarrator ? handlePrefillNarrator : undefined}
          onSendToNarrator={boundNarrator ? handleSendToNarrator : undefined}
          onGuideComplete={handleGuideComplete}
          bookSessions={narrators.map((narrator) => ({
            id: narrator.id,
            title: narrator.title,
            updatedAt: narrator.updatedAt,
          }))}
          activeSessionId={activeNarrator?.id ?? null}
          onSwitchSession={setActiveNarratorId}
          // 始终允许新建（即使当前没有活跃会话），且显式绑定 bookId——
          // 修复右侧面板新建会话不绑书、变成全局游离会话的 bug。
          onCreateSession={creatingSession ? undefined : () => void handleCreateSession()}
        />
      ) : null}
    </section>
  );
}
