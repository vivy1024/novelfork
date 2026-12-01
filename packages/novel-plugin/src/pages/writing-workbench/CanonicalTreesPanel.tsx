/**
 * 正图面板：世界观 / 人物关系 / 章节 / 因果 / 发展历程 / 章节脉络 / 总图。
 *
 * 树的数据只读经纬条目 + memory.graph 共现与事件。不写 Lore，不碰真实库回填。
 * 「人物关系」不是树：交给 RelationNetworkPanel 按实体 id 画焦点人物网络（自己取数）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, FolderTree, Loader2, RefreshCw, Search, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiRequestError, fetchJson } from "@/hooks/use-api";

import {
  buildCanonicalTrees,
  CANONICAL_TREE_VIEWS,
  collectDefaultExpanded,
  indexCanonicalTree,
  type CanonicalForest,
  type CanonicalForestKind,
  type CanonicalTreeKind,
  type CanonicalTreeNode,
  type CanonicalTrees,
  type CooccurrenceEdgeInput,
  type TimelineEventInput,
  type VolumeTreeInput,
  type WrittenChapterInput,
} from "../../engine/narrative-taxonomy/canonical-trees";
import type { TreeEntryInput } from "../../engine/narrative-taxonomy/story-tree";
import type { NarrativeStructurePayload } from "../../engine/narrative-taxonomy/narrative-structure";
import { pacingChapters } from "../../engine/pacing-profile/profile";
import { usePacingProfile } from "./usePacingProfile";
import { ChronicleEditorialTimeline } from "./ChronicleEditorialTimeline";
import { RelationNetworkPanel } from "./relation-network/RelationNetworkPanel";
import { TidyTreeCanvas } from "./TidyTreeCanvas";
import { WorldMapStudio } from "./world-studio/WorldMapStudio";

export interface CanonicalTreesPanelProps {
  readonly bookId: string;
  readonly onOpenEntry?: (entryId: string, label: string) => void;
  /** 人物关系网里打开实体资料卡（实体抽屉，按经纬条目 id 读关系）。 */
  readonly onOpenEntity?: (name: string, entryId?: string) => void;
  readonly onOpenChapter?: (chapterNumber: number) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
  readonly initialKind?: CanonicalTreeKind | "world-map";
  /** 打开世界地图页签后要自动聚焦的经纬条目 ID（来自设定页「在世界地图定位」）。 */
  readonly focusMapEntryId?: string | null;
  /** 只展示指定的子视图集合（如理镜头传 worldview+relations，推镜头传 chapters+causal+chronicle+timeline）。 */
  readonly kinds?: readonly CanonicalTreeKind[];
  /** false 时只画这一张树，给发展历程 / 章节脉络 / 关系网当独立入口。 */
  readonly showSwitcher?: boolean;
}

interface RawEntry {
  readonly id: string;
  readonly title?: string;
  readonly category?: string;
  readonly summaryMd?: string | null;
  readonly contentMd?: string;
  readonly fields?: Record<string, unknown>;
  readonly lifecycle?: string;
  readonly status?: string;
}

interface GraphPayload {
  readonly facts?: ReadonlyArray<{
    readonly subject?: string;
    readonly object?: string;
    readonly predicate?: string;
    readonly category?: string;
    readonly sourceChapter?: number;
  }>;
  readonly events?: readonly TimelineEventInput[];
  readonly cooccurrence?: {
    readonly edges?: readonly CooccurrenceEdgeInput[];
  };
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      trees: CanonicalTrees;
      degraded: boolean;
      entries: readonly TreeEntryInput[];
      events: readonly TimelineEventInput[];
      writtenChapters: readonly WrittenChapterInput[];
      /** 叙事结构快照：因果树页签用它画因果画布（剧情线 × 场景是图，不是树）。 */
      structure?: NarrativeStructurePayload;
    };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toTreeEntry(row: RawEntry): TreeEntryInput {
  return {
    id: row.id,
    ...(row.title ? { title: row.title } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.summaryMd !== undefined ? { summaryMd: row.summaryMd } : {}),
    ...(row.contentMd ? { contentMd: row.contentMd } : {}),
    ...(row.fields ? { fields: row.fields } : {}),
    ...(row.lifecycle ? { lifecycle: row.lifecycle } : {}),
    ...(row.status ? { status: row.status } : {}),
  };
}

interface MemoryInputs {
  readonly entries: TreeEntryInput[];
  readonly cooccurrence: CooccurrenceEdgeInput[];
  readonly events: TimelineEventInput[];
  /** 经纬条目读取失败的原因；没有快照时这是致命错误，有快照时降级。 */
  readonly entriesError: unknown;
  readonly graphFailed: boolean;
}

/**
 * 树要的经纬条目（世界观、章摘要、卷纲）与动态记忆（事件、共现）。
 * 叙事结构快照只装结构（卷 / 章 / 场景 / 剧情线），不带这些——此前快照路径只把卷传给建树，
 * 世界观、发展历程、章节脉络永远是空树，章节树每章都显示「尚无摘要」。两条路径共用这一份取数。
 */
async function loadMemoryInputs(base: string): Promise<MemoryInputs> {
  const [entriesResult, relationshipResult, eventResult] = await Promise.allSettled([
    fetchJson<{ entries?: RawEntry[] } | RawEntry[]>(`${base}/jingwei/entries`),
    fetchJson<GraphPayload>(`${base}/narrative-memory/graph?view=relationship&limit=0`),
    fetchJson<GraphPayload>(`${base}/narrative-memory/graph?view=event_chain&limit=0`),
  ]);
  const rows = entriesResult.status === "fulfilled"
    ? (Array.isArray(entriesResult.value) ? entriesResult.value : entriesResult.value.entries ?? [])
    : [];
  const entries = rows.map(toTreeEntry);

  const cooccurrence: CooccurrenceEdgeInput[] = [];
  if (relationshipResult.status === "fulfilled") {
    cooccurrence.push(...(relationshipResult.value.cooccurrence?.edges ?? []));
    if (cooccurrence.length === 0) {
      for (const fact of relationshipResult.value.facts ?? []) {
        if (fact.category !== "relationship") continue;
        const source = text(fact.subject);
        const target = text(fact.object);
        if (!source || !target) continue;
        cooccurrence.push({ source, target, weight: 1, coCount: 1 });
      }
    }
  }
  if (cooccurrence.length === 0) {
    for (const entry of entries) {
      if (entry.category !== "relationships") continue;
      const source = text(entry.fields?.source) || text(entry.fields?.sourceName);
      const target = text(entry.fields?.target) || text(entry.fields?.targetName);
      if (!source || !target) continue;
      cooccurrence.push({ source, target, weight: 1, coCount: 1 });
    }
  }

  return {
    entries,
    cooccurrence,
    events: eventResult.status === "fulfilled" ? [...(eventResult.value.events ?? [])] : [],
    entriesError: entriesResult.status === "rejected" ? entriesResult.reason : null,
    graphFailed: relationshipResult.status === "rejected" || eventResult.status === "rejected",
  };
}

function readVolumes(entries: readonly TreeEntryInput[]): VolumeTreeInput[] {
  for (const entry of entries) {
    if (entry.category !== "outline") continue;
    const volumes = entry.fields?.volumes;
    if (Array.isArray(volumes) && volumes.length > 0) return volumes as VolumeTreeInput[];
  }
  return [];
}

function matchingIds(node: CanonicalTreeNode, query: string): Set<string> {
  const result = new Set<string>();
  const needle = query.trim().toLowerCase();
  if (!needle) return result;
  const walk = (current: CanonicalTreeNode, chain: readonly string[]) => {
    const hit = current.label.toLowerCase().includes(needle)
      || (current.detail?.toLowerCase().includes(needle) ?? false);
    if (hit) {
      for (const id of chain) result.add(id);
      result.add(current.id);
    }
    for (const child of current.children) walk(child, [...chain, current.id]);
  };
  walk(node, []);
  return result;
}

const NODE_KIND_LABELS: Record<CanonicalTreeNode["kind"], string> = {
  root: "总览",
  group: "分组",
  dimension: "维度",
  feature: "门类",
  category: "设定分类",
  entry: "设定条目",
  entity: "角色实体",
  character: "角色",
  volume: "分卷",
  chapter: "章节",
  beat: "节拍",
  event: "事件",
  storyline: "剧情线",
  scene: "场景",
};

const NODE_STATUS_LABELS: Record<string, string> = {
  confirmed: "已确认",
  "needs-review": "待确认",
  draft: "草稿",
  active: "进行中",
  done: "已完成",
  planted: "已埋设",
  resolved: "已回收",
  high: "高风险",
};

function collectExpandableNodeIds(node: CanonicalTreeNode, into: Set<string> = new Set()): Set<string> {
  if (node.children.length > 0) {
    into.add(node.id);
    for (const child of node.children) collectExpandableNodeIds(child, into);
  }
  return into;
}

function NodeInspector({
  node,
  onSelectChild,
  onOpenEntry,
}: {
  node: CanonicalTreeNode | null;
  onSelectChild?: (child: CanonicalTreeNode) => void;
  onOpenEntry?: (entryId: string, label: string) => void;
}) {
  if (!node) {
    return (
      <p className="p-3 text-xs text-muted-foreground" data-testid="canonical-tree-inspector-empty">
        点树上任一节点查看详情或分类目录。
      </p>
    );
  }
  const kindLabel = NODE_KIND_LABELS[node.kind] ?? node.kind;
  const statusLabel = node.status ? (NODE_STATUS_LABELS[node.status] ?? node.status) : null;

  return (
    <div className="space-y-2.5 p-3" data-testid="canonical-tree-inspector">
      <div>
        <div className="flex items-start justify-between gap-2">
          <p className="text-xs font-semibold text-foreground">{node.label}</p>
          {node.entryId && onOpenEntry ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 shrink-0 px-2 text-2xs"
              onClick={() => onOpenEntry(node.entryId!, node.label)}
            >
              打开设定卡
            </Button>
          ) : null}
        </div>
        {node.subtitle ? <p className="mt-0.5 text-2xs text-muted-foreground">{node.subtitle}</p> : null}
      </div>
      <div className="flex flex-wrap gap-1">
        <Badge variant="outline" className="h-4 px-1.5 text-2xs">{kindLabel}</Badge>
        {node.count > 0 && node.kind !== "entry" ? (
          <Badge variant="outline" className="h-4 px-1.5 text-2xs">{node.count} 项</Badge>
        ) : null}
        {statusLabel ? <Badge variant="secondary" className="h-4 px-1.5 text-2xs">{statusLabel}</Badge> : null}
        {node.degree ? <Badge variant="outline" className="h-4 px-1.5 text-2xs">{node.degree} 共现</Badge> : null}
      </div>
      {node.detail ? (
        <p className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded bg-muted/35 p-2 text-xs leading-relaxed text-foreground">
          {node.detail}
        </p>
      ) : node.children.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-2xs font-medium text-muted-foreground">
            下属内容（{node.children.length} 项，点击可直达）：
          </p>
          <ul className="max-h-72 space-y-1 overflow-y-auto pr-0.5">
            {node.children.map((child) => (
              <li key={child.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (child.entryId && onOpenEntry) {
                      onOpenEntry(child.entryId, child.label);
                    } else {
                      onSelectChild?.(child);
                    }
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded border border-border/70 bg-background/70 px-2 py-1.5 text-left text-xs transition-colors hover:border-primary/40 hover:bg-muted/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{child.label}</div>
                    {child.subtitle || child.detail ? (
                      <div className="truncate text-2xs text-muted-foreground">
                        {child.subtitle ?? child.detail}
                      </div>
                    ) : null}
                  </div>
                  {child.kind !== "entry" && child.count > 0 ? (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                      {child.count}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">该条目暂无详细描述，可打开设定卡补充内容。</p>
      )}
    </div>
  );
}

export function CanonicalTreesPanel({
  bookId,
  onOpenEntry,
  onOpenEntity,
  onOpenChapter,
  onSendToNarrator,
  initialKind = "worldview",
  focusMapEntryId = null,
  kinds,
  showSwitcher = true,
}: CanonicalTreesPanelProps) {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  const availableViews = useMemo(() => {
    if (!kinds || kinds.length === 0) return CANONICAL_TREE_VIEWS;
    const allowed = new Set(kinds);
    return CANONICAL_TREE_VIEWS.filter((view) => allowed.has(view.id));
  }, [kinds]);

  const supportsWorldMap = availableViews.some((v) => v.id === "worldview") && availableViews.some((v) => v.id === "relations");
  const showWorldMapTab = showSwitcher && supportsWorldMap;

  const defaultKind = useMemo<CanonicalTreeKind | "world-map">(() => {
    if (initialKind === "world-map" && supportsWorldMap) return "world-map";
    const normalizedInitial = initialKind === "timeline" || initialKind === "chapters" ? "chronicle" : initialKind;
    if (normalizedInitial && normalizedInitial !== "world-map" && availableViews.some((v) => v.id === normalizedInitial)) return normalizedInitial;
    if (initialKind === "timeline" && availableViews.some((v) => v.id === "timeline")) return "timeline";
    return availableViews[0]?.id ?? "worldview";
  }, [initialKind, availableViews, supportsWorldMap]);

  const [kind, setKind] = useState<CanonicalTreeKind | "world-map">(defaultKind);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedByKind, setExpandedByKind] = useState<Partial<Record<CanonicalTreeKind, Set<string>>>>({});
  const [nonce, setNonce] = useState(0);
  const generationRef = useRef(0);
  const worldMapView = kind === "world-map";
  // 故事树每卷最多展示章数按本书节奏档案（工程参数 treeDisplayMaxChapters）；只依赖换算后的数字，档案读回同值时不重拉。
  const { profile: pacingProfile } = usePacingProfile(bookId);
  const maxChaptersPerVolume = pacingChapters(pacingProfile, "treeDisplayMaxChapters");

  useEffect(() => {
    setKind(defaultKind);
  }, [defaultKind]);

  useEffect(() => {
    if (focusMapEntryId && supportsWorldMap) {
      setKind("world-map");
    }
  }, [focusMapEntryId, supportsWorldMap]);

  useEffect(() => {
    if (!bookId.trim()) {
      setState({
        status: "ready",
        trees: buildCanonicalTrees({}),
        degraded: false,
        entries: [],
        events: [],
        writtenChapters: [],
      });
      return;
    }
    const generation = ++generationRef.current;
    setState({ status: "loading" });
    const base = `/api/books/${encodeURIComponent(bookId)}`;

    void (async () => {
      // 任务 4 优先路径：单次快照给结构（卷 / 已写章 / 场景 / 剧情线）；取不到时只靠经纬条目建树。
      let struct: NarrativeStructurePayload | null = null;
      try {
        const payload = await fetchJson<NarrativeStructurePayload>(`${base}/narrative-structure`);
        if (payload && payload.ok) struct = payload;
      } catch {
        // 回退：没有快照就没有场景与剧情线，其余树照常用经纬条目建。
      }
      if (generation !== generationRef.current) return;

      const memory = await loadMemoryInputs(base);
      if (generation !== generationRef.current) return;

      if (!struct && memory.entriesError) {
        const cause = memory.entriesError;
        setState({
          status: "error",
          message: cause instanceof ApiRequestError
            ? `条目读取失败（HTTP ${cause.status ?? "?"}）。`
            : "条目读取失败，请刷新后重试。",
        });
        return;
      }

      const volumes: VolumeTreeInput[] = struct
        ? struct.volumes.map((v) => ({
            id: v.id,
            title: v.title,
            chapterRange: v.chapterRange,
            status: v.status,
            goal: v.goal,
            mainlineBeats: (v.mainlineBeats ?? []).map((title, index) => ({ id: String(index), title })),
          }))
        : readVolumes(memory.entries);
      const writtenChapters: WrittenChapterInput[] = struct
        ? struct.chapters.map((chapter) => ({ number: chapter.number, title: chapter.title }))
        : [];
      const trees = buildCanonicalTrees({
        entries: memory.entries,
        cooccurrence: memory.cooccurrence,
        events: memory.events,
        volumes,
        ...(writtenChapters.length > 0 ? { writtenChapters } : {}),
        maxChaptersPerVolume,
      });

      if (!struct) {
        setState({
          status: "ready",
          trees: {
            ...trees,
            // 没有快照就没有场景与剧情线，别把「读取失败」说成「还没有剧情线」。
            causal: { ...trees.causal, emptyReason: "叙事结构快照没读到，因果画布暂时画不出来；点刷新重试。" },
          },
          degraded: memory.graphFailed,
          entries: memory.entries,
          events: memory.events,
          writtenChapters: [],
        });
        return;
      }

      setState({
        status: "ready",
        trees,
        // 有快照时经纬条目读不到也不挡结构：世界观、章摘要、事件缺失，按降级提示。
        degraded: memory.graphFailed || Boolean(memory.entriesError),
        entries: memory.entries,
        events: memory.events,
        writtenChapters,
        structure: struct,
      });
    })();

    return () => {
      generationRef.current += 1;
    };
  }, [bookId, nonce, maxChaptersPerVolume]);

  const networkView = kind === "relations";
  const selfFetchingView = networkView || worldMapView;
  const forest: CanonicalForest | null = state.status === "ready" && !selfFetchingView ? state.trees[kind as CanonicalForestKind] : null;

  const expanded = useMemo(() => {
    if (!forest || worldMapView) return new Set<string>();
    return expandedByKind[kind] ?? collectDefaultExpanded(forest.root);
  }, [expandedByKind, forest, kind, worldMapView]);

  const matched = useMemo(
    () => (forest ? matchingIds(forest.root, query) : new Set<string>()),
    [forest, query],
  );

  const effectiveExpanded = useMemo(() => {
    if (matched.size === 0) return expanded;
    return new Set([...expanded, ...matched]);
  }, [expanded, matched]);

  const selected = useMemo(() => {
    if (!forest) return null;
    if (!selectedId) return forest.root;
    return indexCanonicalTree(forest.root).get(selectedId) ?? forest.root;
  }, [forest, selectedId]);

  const allExpandableIds = useMemo(
    () => (forest ? collectExpandableNodeIds(forest.root) : new Set<string>()),
    [forest],
  );
  const allExpanded = useMemo(() => {
    if (allExpandableIds.size === 0) return false;
    for (const id of allExpandableIds) {
      if (!effectiveExpanded.has(id)) return false;
    }
    return true;
  }, [allExpandableIds, effectiveExpanded]);

  const toggleExpandAll = useCallback(() => {
    if (!forest || worldMapView) return;
    setExpandedByKind((current) => ({
      ...current,
      [kind]: allExpanded ? collectDefaultExpanded(forest.root) : collectExpandableNodeIds(forest.root),
    }));
  }, [allExpanded, forest, kind, worldMapView]);

  const focusAndExpandNode = useCallback(
    (target: CanonicalTreeNode) => {
      if (!forest || worldMapView) return;
      setSelectedId(target.id);
      setExpandedByKind((current) => {
        const baseline = current[kind] ?? collectDefaultExpanded(forest.root);
        const next = new Set(baseline);
        // 把从根到 target 的祖先链及 target 自身全部展开
        const walk = (cursor: CanonicalTreeNode, chain: readonly string[]): boolean => {
          if (cursor.id === target.id) {
            for (const ancestorId of chain) next.add(ancestorId);
            if (cursor.children.length > 0) next.add(cursor.id);
            return true;
          }
          for (const child of cursor.children) {
            if (walk(child, [...chain, cursor.id])) return true;
          }
          return false;
        };
        walk(forest.root, []);
        return { ...current, [kind]: next };
      });
    },
    [forest, kind, worldMapView],
  );

  const toggle = useCallback((id: string) => {
    if (worldMapView) return;
    setExpandedByKind((current) => {
      const baseline = forest
        ? (current[kind] ?? collectDefaultExpanded(forest.root))
        : new Set<string>();
      const next = new Set(baseline);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...current, [kind]: next };
    });
  }, [forest, kind, worldMapView]);

  const select = useCallback((node: CanonicalTreeNode) => {
    setSelectedId(node.id);
  }, []);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  // 人物关系网与世界地图自己取数，不等树数据。
  if (state.status === "loading" && !selfFetchingView) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground" data-testid="canonical-trees-loading">
        <Loader2 className="size-4 animate-spin" /> 正在加载视图…
      </div>
    );
  }

  if (state.status === "error" && !selfFetchingView) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-testid="canonical-trees-error">
        <AlertCircle className="size-6 text-destructive" />
        <p className="max-w-sm text-xs text-muted-foreground">{state.message}</p>
        <Button size="xs" variant="outline" className="h-7 gap-1 text-xs" onClick={reload}>
          <RefreshCw className="size-3" /> 重试
        </Button>
      </div>
    );
  }

  if (!forest && !selfFetchingView) return null;

  const editorialTimelineView = kind === "chronicle" || kind === "timeline" || kind === "causal";
  const treeView = !selfFetchingView && !editorialTimelineView;
  const activeForestForEmpty = editorialTimelineView && state.status === "ready"
    ? state.trees.timeline
    : forest;
  const emptyPrompt = (treeView || editorialTimelineView) && activeForestForEmpty?.emptyReason
    ? `「${editorialTimelineView ? "编年史时间线" : activeForestForEmpty.root.label}」目前为空。${activeForestForEmpty.emptyReason}请基于已有正文补齐对应设定条目，并保持待确认状态。`
    : undefined;

  const showHeaderBar = showSwitcher || treeView;

  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5" data-testid="canonical-trees-panel">
      {state.status === "ready" && state.degraded && !selfFetchingView ? (
        <p className="rounded-md border border-warning/40 bg-warning/[0.06] px-2 py-1 text-xs text-warning" data-testid="canonical-trees-degraded">
          部分动态数据未读到，时间线可能缺少近期事件；基础结构仍可正常查看。
        </p>
      ) : null}

      {showHeaderBar ? (
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <FolderTree className="size-3.5 text-primary" strokeWidth={1.65} />
        <span className="text-xs font-semibold">
          {showSwitcher && availableViews.length > 1
            ? "设定图谱"
            : (availableViews.find((view) => view.id === kind)?.label ?? "设定图谱")}
        </span>
        {showSwitcher && availableViews.length > 1 ? (
        <nav className="flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5" role="tablist" aria-label="图谱视图切换">
          {availableViews.map((view) => {
            const active = kind === view.id;
            return (
              <button
                key={view.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={view.description}
                data-testid={`canonical-tree-tab-${view.id}`}
                onClick={() => {
                  setKind(view.id);
                  setSelectedId(null);
                  setQuery("");
                }}
                className={
                  "shrink-0 whitespace-nowrap rounded px-2 py-1 text-2xs transition-colors "
                  + (active ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground")
                }
              >
                {view.label}
              </button>
            );
          })}
          {showWorldMapTab ? (
            <button
              type="button"
              role="tab"
              aria-selected={worldMapView}
              title="地理舆图、阵营关系、测距寻路与空间一致性检查"
              data-testid="canonical-tree-tab-world-map"
              onClick={() => {
                setKind("world-map");
                setSelectedId(null);
                setQuery("");
              }}
              className={
                "shrink-0 whitespace-nowrap rounded px-2 py-1 text-2xs transition-colors "
                + (worldMapView ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground")
              }
            >
              世界地图与阵营
            </button>
          ) : null}
        </nav>
        ) : null}
        {treeView && forest ? <span className="text-2xs text-muted-foreground">{forest.root.count} 项</span> : null}
        {treeView && forest && forest.root.children.length > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-6 px-2 text-2xs"
            data-testid="canonical-tree-toggle-all"
            onClick={toggleExpandAll}
          >
            {allExpanded ? "收起分类" : "展开全部条目"}
          </Button>
        ) : null}
        {selfFetchingView || editorialTimelineView ? null : (
        <div className="ml-auto flex items-center gap-1">
          <div className="relative">
            <Search className="pointer-events-none absolute left-1.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索节点"
              aria-label="搜索节点"
              className="h-6 w-32 pl-6 text-xs"
            />
          </div>
          {query ? (
            <Button size="xs" variant="ghost" className="h-6 px-1 text-2xs" aria-label="清空搜索" onClick={() => setQuery("")}>
              <X className="size-3" />
            </Button>
          ) : null}
        </div>
        )}
      </div>
      ) : null}

      {query && treeView && matched.size === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">没有匹配「{query}」的节点。</p>
      ) : null}

      {worldMapView ? (
        <WorldMapStudio
          bookId={bookId}
          className="min-h-0 flex-1"
          {...(focusMapEntryId ? { focusEntryId: focusMapEntryId } : {})}
          {...(onOpenEntry ? { onOpenEntry } : {})}
        />
      ) : networkView ? (
        <RelationNetworkPanel
          bookId={bookId}
          className="flex min-h-0 flex-1 flex-col gap-1.5"
          {...(onOpenEntry ? { onOpenEntry } : {})}
          {...(onOpenEntity ? { onOpenEntity } : {})}
          {...(onOpenChapter ? { onOpenChapter } : {})}
        />
      ) : editorialTimelineView && state.status === "ready" ? (
        <ChronicleEditorialTimeline
          events={state.events}
          entries={state.entries}
          writtenChapters={state.writtenChapters}
          {...(onOpenChapter ? { onOpenChapter } : {})}
          {...(onOpenEntry ? { onOpenEntry } : {})}
          className="min-h-0 flex-1"
        />
      ) : forest ? (
      <div className="flex min-h-0 flex-1 gap-2">
        <div className="min-w-0 flex-1 overflow-hidden rounded-md border">
          <TidyTreeCanvas
            forest={forest}
            viewportKey={`${bookId}:${kind}`}
            expanded={effectiveExpanded}
            selectedId={selectedId}
            matchedIds={query ? matched : undefined}
            onToggle={toggle}
            onSelect={select}
            {...(onOpenEntry ? { onOpenEntry } : {})}
            {...(onOpenChapter ? { onOpenChapter } : {})}
          />
        </div>
        <div className="w-64 shrink-0 overflow-y-auto rounded-md border bg-card/50">
          <NodeInspector
            node={selected}
            onSelectChild={focusAndExpandNode}
            {...(onOpenEntry ? { onOpenEntry } : {})}
          />
        </div>
      </div>
      ) : null}

      {emptyPrompt && onSendToNarrator && activeForestForEmpty ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed px-2 py-1.5">
          <span className="text-2xs text-muted-foreground">{activeForestForEmpty.emptyReason}</span>
          <Button
            size="xs"
            variant="ghost"
            className="ml-auto h-6 px-1.5 text-2xs"
            data-testid="canonical-tree-fill-gap"
            onClick={() => void onSendToNarrator(emptyPrompt)}
          >
            让叙述者补
          </Button>
        </div>
      ) : treeView && forest?.emptyReason ? (
        <p className="px-1 text-xs text-muted-foreground">{forest.emptyReason}</p>
      ) : null}
    </div>
  );
}

export default CanonicalTreesPanel;
