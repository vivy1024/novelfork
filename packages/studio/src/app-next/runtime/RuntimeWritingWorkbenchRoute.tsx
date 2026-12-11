import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  IdeWorkbench,
  parseStorylineViewArtifact,
  type StudioWorkbenchZone,
  type WorkbenchFocusRequest,
  type WorkbenchOpenRequest,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/ide";
import type {
  ResourceSaveBaseline,
  ResourceSaveResult,
  SelectionCandidate,
  WorkbenchActiveFocus,
  WorkbenchCanvasContext,
  WorkbenchResourceNode,
} from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";
import { dispatchWritingProgress, WRITING_PROGRESS_EVENT, writingProgressBookId } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench/writing-progress-event";
import { resolveWorkbenchDeepLink, type WorkbenchDeepLinkTarget } from "@vivy1024/novelfork-novel-plugin/pages/writing-workbench";

import { runtimeJson } from "./auth";
import {
  createRuntimeProductClient,
  type RuntimeBookSummary,
  type RuntimeProductClient,
  type RuntimeWorkspaceResource,
} from "./product-contract";
import type { ToolResultArtifact } from "../tool-results/types";
import { RuntimeNarratorPanelMount } from "./RuntimeNarratorPanelMount";
import { useWorkbenchNavigationGuard } from "./use-workbench-navigation-guard";
import { useWorkbenchFocusSync } from "./use-workbench-focus-sync";
import { useChapterLiveStream, type LiveChapterStreamState } from "./use-chapter-live-stream";
import type { CompletedDomainToolSyncEvent } from "./domain-tool-sync";
import { narratorCannotSend, NarratorModelNotConfiguredError } from "./model-availability";
import { formatHumanReadableModelError } from "./human-model-errors";

const LIVE_CHAPTER_REFRESH_REASON = "narrator-chapter-write";

export interface RuntimeWritingWorkbenchRouteProps {
  readonly bookId: string;
  readonly activeZone?: StudioWorkbenchZone;
  readonly onZoneChange?: (zone: StudioWorkbenchZone) => void;
  readonly onCanvasContextChange: (context: WorkbenchCanvasContext) => void;
  readonly onNavigateToConversation: (narratorId: string) => void;
  readonly onChanged?: () => void | Promise<void>;
  readonly client?: RuntimeProductClient;
  /** 本书设置里跳到「工作流画布」。 */
  readonly onOpenWorkflows?: () => void;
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
  return `第${number}章 ${resource.title || match[2].replaceAll("_", " ")}`;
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
export function RuntimeWritingWorkbenchRoute({
  bookId,
  activeZone,
  onZoneChange,
  onCanvasContextChange,
  onNavigateToConversation,
  onChanged,
  client: suppliedClient,
  onOpenWorkflows,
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
  const [loading, setLoading] = useState(true);
  const [creatingSession, setCreatingSession] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 「在画布打开」没能打开时的一句说明（不像加载失败那样挡住整个工作台）。
  const [openNotice, setOpenNotice] = useState<string | null>(null);
  const nodesRef = useRef<WorkbenchResourceNode[]>([]);
  nodesRef.current = nodes;
  const reloadGenerationRef = useRef(0);
  const reloadAbortRef = useRef<AbortController | null>(null);
  const probeGenerationRef = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);
  const latestChapterFingerprintRef = useRef<string | null>(null);
  const actionGenerationRef = useRef(0);
  const actionControllersRef = useRef(new Set<AbortController>());
  const currentBookIdRef = useRef(bookId);
  currentBookIdRef.current = bookId;

  const abortActions = useCallback(() => {
    actionGenerationRef.current += 1;
    for (const controller of actionControllersRef.current) controller.abort();
    actionControllersRef.current.clear();
  }, []);

  useEffect(() => abortActions, [abortActions, bookId]);
  useEffect(() => {
    setCreatingSession(false);
    setOpenNotice(null);
  }, [bookId]);

  const reload = useCallback(async (options?: { readonly silent?: boolean }): Promise<WorkbenchResourceNode[] | null> => {
    const generation = ++reloadGenerationRef.current;
    reloadAbortRef.current?.abort();
    const controller = new AbortController();
    reloadAbortRef.current = controller;
    const silent = options?.silent === true;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const [workspace, narrators] = await Promise.all([
        client.getWorkspace(bookId, { signal: controller.signal }),
        client.listNarrators(bookId, { signal: controller.signal }),
      ]);
      if (controller.signal.aborted || generation !== reloadGenerationRef.current) return null;
      const nextNodes = mapRuntimeWorkspaceToWorkbenchNodes(bookId, workspace.resources, workspace.book);
      const readableNarrators = narrators.filter((candidate) => candidate.bookId === bookId && candidate.capabilities.read === true);
      const defaultNarrator = readableNarrators.find((candidate) => candidate.status !== "archived") ?? readableNarrators[0];
      setNodes(nextNodes);
      setNarrators(readableNarrators);
      setActiveNarratorId((current) =>
        current && readableNarrators.some((candidate) => candidate.id === current)
          ? current
          : defaultNarrator?.id ?? null,
      );
      setSelectedNode((current) => {
        if (!current) return null;
        const flatten = (items: readonly WorkbenchResourceNode[]): WorkbenchResourceNode | null => {
          for (const item of items) {
            if (item.id === current.id) return item;
            const nested = item.children ? flatten(item.children) : null;
            if (nested) return nested;
          }
          return null;
        };
        return flatten(nextNodes);
      });
      latestChapterFingerprintRef.current = [
        workspace.resources.length,
        ...workspace.resources.slice(-3).map((r) => `${r.id}:${typeof r.metadata?.updatedAt === "string" ? r.metadata.updatedAt : ""}`),
      ].join("|");
      return nextNodes;
    } catch (cause) {
      if (controller.signal.aborted || generation !== reloadGenerationRef.current) return null;
      if (silent) return null;
      setNodes([]);
      setNarrators([]);
      setActiveNarratorId(null);
      setSelectedNode(null);
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      if (generation === reloadGenerationRef.current && reloadAbortRef.current === controller) {
        reloadAbortRef.current = null;
        if (!controller.signal.aborted && !silent) setLoading(false);
      }
    }
  }, [bookId, client]);

  useEffect(() => {
    latestChapterFingerprintRef.current = null;
    void reload();
    return () => {
      reloadGenerationRef.current += 1;
      reloadAbortRef.current?.abort();
    };
  }, [reload]);

  // ── 写作完成后自动刷新（免 F5）────────────────────────────────
  // pipeline.write / chapter.write / rewrite.apply 等落盘动作在 Runtime 侧
  // 完成后，前端没有事件推送，只能靠轮询感知。这里用「tab 可见 + 轻量探测」：
  // 每 5 秒查一次最新章号/资源指纹，有变化才触发完整 reload，避免无谓开销。
  const probeWorkspaceChange = useCallback(async () => {
    const generation = ++probeGenerationRef.current;
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    try {
      const workspace = await client.getWorkspace(bookId, { signal: controller.signal });
      if (controller.signal.aborted || generation !== probeGenerationRef.current) return;
      // updatedAt 在服务端载荷的 metadata 里（见 book-provision toWorkspaceWritingResource），不在资源顶层。
      const fingerprint = [
        workspace.resources.length,
        ...workspace.resources.slice(-3).map((r) => `${r.id}:${typeof r.metadata?.updatedAt === "string" ? r.metadata.updatedAt : ""}`),
      ].join("|");
      if (latestChapterFingerprintRef.current === null) {
        latestChapterFingerprintRef.current = fingerprint;
        return;
      }
      if (fingerprint !== latestChapterFingerprintRef.current) {
        latestChapterFingerprintRef.current = fingerprint;
        void reload({ silent: true });
      }
    } catch {
      // 探测失败静默跳过——下一轮再试，不影响主流程。
    } finally {
      if (probeAbortRef.current === controller) probeAbortRef.current = null;
    }
  }, [bookId, client, reload]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void probeWorkspaceChange();
    }, 5_000);
    return () => {
      window.clearInterval(interval);
      probeGenerationRef.current += 1;
      probeAbortRef.current?.abort();
    };
  }, [probeWorkspaceChange]);

  // 叙述者结果卡「在画布打开」：打开对应章节。刚写完的章可能还没进资源树，先静默重载再找。
  // 选区候选额外把候选对象带进工作台，候选章打开的编辑器会出现对照与采用入口。
  const handleOpenArtifact = useCallback(async (artifact: ToolResultArtifact) => {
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
    const node = findWorkbenchNode(nodesRef.current, id) ?? findWorkbenchNode((await reload({ silent: true })) ?? [], id);
    if (currentBookIdRef.current !== bookAtStart) return;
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
        window.dispatchEvent(new CustomEvent("novelfork:locate-in-editor", { detail: { quote: locateQuote } }));
      }, 120);
    }
  }, [reload]);

  useEffect(() => {
    const handler = (event: Event) => {
      if ((event as CustomEvent<{ reason?: string }>).detail?.reason === LIVE_CHAPTER_REFRESH_REASON) return;
      const eventBookId = writingProgressBookId(event);
      if (eventBookId && eventBookId !== bookId) return;
      void reload({ silent: true });
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, handler);
    return () => window.removeEventListener(WRITING_PROGRESS_EVENT, handler);
  }, [bookId, reload]);

  // 换书丢弃未审阅的选区候选，避免漏带到另一本书的同章号章节。
  useEffect(() => {
    setSelectionCandidate(null);
  }, [bookId]);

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
          ?? findWritableChapterByPath((await reload({ silent: true })) ?? [], path);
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
      });
      if (controller.signal.aborted || generation !== actionGenerationRef.current || currentBookIdRef.current !== bookId) return;
      const saved = toNode(bookId, result.resource);
      setNodes((current) => replaceNode(current, saved));
      setSelectedNode((current) => current?.id === saved.id ? saved : current);
      const contentHash = saved.metadata?.chapterContentHash;
      return typeof contentHash === "string" ? { contentHash } : undefined;
    } finally {
      actionControllersRef.current.delete(controller);
    }
  }, [bookId, client, reload]);

  const handleCreateSession = useCallback(async (title = "新建对话") => {
    if (creatingSession) return;
    const generation = actionGenerationRef.current;
    const controller = new AbortController();
    actionControllersRef.current.add(controller);
    setCreatingSession(true);
    setError(null);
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
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      actionControllersRef.current.delete(controller);
      if (generation === actionGenerationRef.current && currentBookIdRef.current === bookId) {
        setCreatingSession(false);
      }
    }
  }, [bookId, client, creatingSession, onChanged]);

  const activeNarrator = narrators.find((candidate) => candidate.id === activeNarratorId) ?? null;
  const boundNarrator = activeNarrator?.bookId === bookId && activeNarrator.capabilities.read ? activeNarrator : null;
  const bookRoot = boundNarrator?.cwd;
  const narratorId = boundNarrator?.id;
  const liveStreamRef = useRef<LiveChapterStreamState | null>(null);
  const [finishingWrite, setFinishingWrite] = useState<{ narratorId: string; stream: LiveChapterStreamState } | null>(null);
  // 叙述者/写手完成写类领域工具（经纬/大纲/伏笔/记忆/文风/拆书等）后：按需静默重拉工作区，
  // 并按精确业务域派发全局热同步广播，让左中栏对应面板无刷新实时吃到最新状态。
  const handleDomainToolCompleted = useCallback((event: CompletedDomainToolSyncEvent) => {
    const publish = () => {
      dispatchWritingProgress({
        bookId,
        reason: `narrator-tool:${event.canonicalToolName}`,
        scopes: event.scopes,
        toolName: event.toolName,
      });
    };
    if (event.reloadWorkspace) {
      void reload({ silent: true }).finally(publish);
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
    void reload({ silent: true }).then((next) => {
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
      {loading ? <p className="p-4 text-sm text-muted-foreground" role="status">正在加载工作台…</p> : null}
      {error ? <p className="p-4 text-sm text-destructive" role="alert">工作台加载失败：{error}</p> : null}
      {!loading && !error ? (
        <IdeWorkbench
          bookId={bookId}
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
          onResourceCreated={() => reload({ silent: true }).then(() => undefined)}
          {...(onOpenWorkflows ? { onOpenWorkflows } : {})}
          {...(onBackToShelf ? { onBackToShelf } : {})}
          {...(dissectMode ? { dissectMode } : {})}
          {...(dissectDocPath ? { dissectDocPath } : {})}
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
