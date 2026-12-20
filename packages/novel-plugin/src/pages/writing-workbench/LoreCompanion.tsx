/**
 * LoreCompanion —— 右栏「设定与地图」统一轻量设定浏览器。
 *
 * 替代旧作品基础侧栏（角色册/人物表/设定条目三 tab）与中央三套重复设定详情页：
 * 分类筛选（全部 / 人物 / 地点 / 势力·物品 / 设定）+ 搜索 + 卡片流；
 * 点卡片就地滑入详情编辑（唯一一套清爽设定卡：JingweiEntryEditor），
 * 维护「← 返回」浏览栈；手改保存走既有经纬更新接口（作者权威）。
 * 顶部「展开 2D/3D 世界地图」交给宿主全屏 WorldAtlasShell。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Loader2, Map as MapIcon, MapPin, Search, Snowflake } from "lucide-react";

import { Button } from "@/components/ui/button";
import { fetchJson } from "@/hooks/use-api";
import { fetchCharacterKernels, type CharacterKernelSummary } from "./character-kernel-client";
import { CharacterMemoryDossier, type ExplicitMapJumpTarget } from "./CharacterMemoryDossier";
import { useNarrativeStructure } from "./useNarrativeStructure";
import { usePacingProfile } from "./usePacingProfile";
import { JingweiEntryEditor, type JingweiEntryData, type JingweiEntrySavePayload } from "./JingweiEntryEditor";
import { CharacterRenamePanel } from "./ide/CharactersAndLoreSidebarPanel";
import {
  deriveLoreCardFace,
  entryCategoryOf,
  entryNodeIdOf,
  factsForNodeOf,
  indexFacts,
  voiceTitleOf,
  type EntityFactLite,
  type LoreCardFace,
} from "./ide/lore-card-model";
import { workspaceForCategory } from "./lore-workspace-split";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";
import { normalizeCategory } from "../../engine/jingwei/unified-categories";

export type LoreFilter = "all" | "characters" | "locations" | "factions-items" | "settings";

const FILTER_TABS: ReadonlyArray<{ readonly id: LoreFilter; readonly label: string }> = [
  { id: "all", label: "全部" },
  { id: "characters", label: "人物" },
  { id: "locations", label: "地点" },
  { id: "factions-items", label: "势力·物品" },
  { id: "settings", label: "设定" },
];

function matchesFilter(node: WorkbenchResourceNode, filter: LoreFilter): boolean {
  if (filter === "all") return true;
  const category = entryCategoryOf(node);
  if (filter === "characters") return category === "characters" || category === "relationships";
  if (filter === "locations") return category === "locations";
  if (filter === "factions-items") return category === "factions" || category === "props";
  // 设定：静态设定工作区里不属于前三个筛子的其余分类
  return workspaceForCategory(category) === "settings"
    && category !== "characters"
    && category !== "locations"
    && category !== "factions"
    && category !== "props";
}

function matchesQuery(node: WorkbenchResourceNode, query: string): boolean {
  const needle = query.trim();
  if (!needle) return true;
  const lower = needle.toLowerCase();
  if (node.title.toLowerCase().includes(lower)) return true;
  const aliases = Array.isArray(node.metadata?.aliases) ? node.metadata.aliases : [];
  return aliases.some((alias) => typeof alias === "string" && alias.toLowerCase().includes(lower));
}

export interface LoreCardOpenRequest {
  readonly entryId?: string;
  readonly name?: string;
  /** 每次外部请求递增，避免重复打开同一张卡被吞掉。 */
  readonly seq: number;
}

export interface LoreCompanionProps {
  readonly bookId: string;
  readonly nodes: readonly WorkbenchResourceNode[];
  readonly currentChapter?: number;
  /** 外部打开指定设定卡的请求（提及圆片、ctrl+点击正文实体、世界地图点条目）。 */
  readonly openCardRequest?: LoreCardOpenRequest | null;
  /** 手改保存走宿主持有的既有经纬更新接口（作者权威）。 */
  readonly onSaveEntry: (entryId: string, payload: JingweiEntrySavePayload) => Promise<void | { readonly notice?: string }>;
  readonly onDeleteEntry?: (entryId: string) => Promise<void>;
  readonly onOpenWorldMap?: (entryId?: string | null) => void;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  readonly onSendToNarrator?: (message: string) => Promise<void> | void;
}

interface DetailFrame {
  readonly key: string;
  readonly entryId: string;
  readonly fallbackTitle: string;
}

interface MapBindingIndex {
  readonly boundLocationByEntryId: ReadonlyMap<string, { readonly locationId: string; readonly name: string }>;
  readonly characterPosByEntityId: ReadonlyMap<string, { readonly locationId: string; readonly locationName: string }>;
}

const EMPTY_MAP_BINDINGS: MapBindingIndex = {
  boundLocationByEntryId: new Map(),
  characterPosByEntityId: new Map(),
};

export function LoreCompanion({
  bookId,
  nodes,
  currentChapter,
  openCardRequest,
  onSaveEntry,
  onDeleteEntry,
  onOpenWorldMap,
  onOpenChapter,
}: LoreCompanionProps) {
  const [filter, setFilter] = useState<LoreFilter>("all");
  const [query, setQuery] = useState("");
  const [facts, setFacts] = useState<readonly EntityFactLite[]>([]);
  const [kernels, setKernels] = useState<readonly CharacterKernelSummary[]>([]);
  const [mapBindings, setMapBindings] = useState<MapBindingIndex>(EMPTY_MAP_BINDINGS);
  const [mapBindingFailed, setMapBindingFailed] = useState(false);
  const [stack, setStack] = useState<readonly DetailFrame[]>([]);
  const [detail, setDetail] = useState<JingweiEntryData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailReloadSeq, setDetailReloadSeq] = useState(0);
  const handledRequestSeqRef = useRef(0);
  const bookReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);

  const structure = useNarrativeStructure(bookId);
  const pacing = usePacingProfile(bookId);

  // 仅真实切书时清空，避免 StrictMode 重放挂载副作用时丢掉已消费的打开请求。
  const activeBookRef = useRef(bookId);
  useLayoutEffect(() => {
    if (activeBookRef.current === bookId) return;
    activeBookRef.current = bookId;
    bookReqSeqRef.current += 1;
    detailReqSeqRef.current += 1;
    setFacts([]);
    setKernels([]);
    setMapBindings(EMPTY_MAP_BINDINGS);
    setStack([]);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  }, [bookId]);

  // 事实、角色内核与世界地图显式绑定（整书卡片摘要用；按章历史回看由详情分区独立按章投影）
  useEffect(() => {
    const seq = bookReqSeqRef.current;
    const controller = new AbortController();
    void fetchJson<{ items?: EntityFactLite[]; facts?: EntityFactLite[] }>(
      `/api/books/${encodeURIComponent(bookId)}/narrative-memory/facts`,
    )
      .then((payload) => {
        if (seq === bookReqSeqRef.current) setFacts(payload.items ?? payload.facts ?? []);
      })
      .catch(() => { if (seq === bookReqSeqRef.current) setFacts([]); });
    void fetchCharacterKernels(bookId)
      .then((list) => { if (seq === bookReqSeqRef.current) setKernels(list); })
      .catch(() => { if (seq === bookReqSeqRef.current) setKernels([]); });

    // 读取本书已落位地图的明确 jingweiEntryId / entityId 绑定（绝不用字符串同名猜测）
    setMapBindings(EMPTY_MAP_BINDINGS);
    setMapBindingFailed(false);
    const mapQs = new URLSearchParams({ project: "1" });
    if (currentChapter !== undefined && Number.isSafeInteger(currentChapter) && currentChapter > 0) {
      mapQs.set("asOfChapter", String(currentChapter));
    }
    void fetch(`/api/books/${encodeURIComponent(bookId)}/world-map?${mapQs}`, { signal: controller.signal })
      .then(async (res) => (res.ok ? res.json() : null))
      .then((payload: {
        map?: { locations?: ReadonlyArray<{ id?: string; name?: string; jingweiEntryId?: string; placement?: { mapId?: string } }> };
        projection?: { characterPositions?: ReadonlyArray<{ entityId?: string; locationId?: string; locationName?: string; staleSinceChapter?: number }> };
      } | null) => {
        if (controller.signal.aborted || seq !== bookReqSeqRef.current) return;
        if (!payload?.map?.locations) {
          setMapBindingFailed(true);
          return;
        }
        const placedIds = new Set<string>();
        const byEntryId = new Map<string, { locationId: string; name: string }>();
        for (const loc of payload.map.locations) {
          if (typeof loc.id === "string" && loc.id && loc.placement?.mapId) {
            placedIds.add(loc.id);
            if (typeof loc.jingweiEntryId === "string" && loc.jingweiEntryId.trim()) {
              byEntryId.set(loc.jingweiEntryId.trim(), {
                locationId: loc.id,
                name: typeof loc.name === "string" && loc.name.trim() ? loc.name.trim() : loc.id,
              });
            }
          }
        }
        const byEntityId = new Map<string, { locationId: string; locationName: string }>();
        for (const pos of payload.projection?.characterPositions ?? []) {
          if (
            typeof pos.entityId === "string"
            && pos.entityId
            && typeof pos.locationId === "string"
            && placedIds.has(pos.locationId)
            && pos.staleSinceChapter === undefined
          ) {
            byEntityId.set(pos.entityId, {
              locationId: pos.locationId,
              locationName: typeof pos.locationName === "string" && pos.locationName ? pos.locationName : pos.locationId,
            });
          }
        }
        setMapBindings({ boundLocationByEntryId: byEntryId, characterPosByEntityId: byEntityId });
      })
      .catch(() => {
        if (!controller.signal.aborted && seq === bookReqSeqRef.current) setMapBindingFailed(true);
      });

    return () => { controller.abort(); };
  }, [bookId, currentChapter]);

  // 只收经纬条目节点：章节摘要/时间线等动态分类不出现在设定浏览器（它们在「大纲与伏笔」）
  const entries = useMemo(
    () => nodes.filter((node) => node.kind === "jingwei-entry" && workspaceForCategory(entryCategoryOf(node)) === "settings"),
    [nodes],
  );

  const factIndex = useMemo(() => indexFacts(facts), [facts]);
  const entities = structure.state.status === "ready" ? structure.state.data.entities : [];

  const cards = useMemo(() => {
    return entries
      .filter((node) => matchesFilter(node, filter) && matchesQuery(node, query))
      .map((node) => {
        const entryId = entryNodeIdOf(node);
        const nodeFacts = factsForNodeOf(node, entryId, factIndex);
        // 优先按明确的经纬条目 ID 关联叙事实体，不跨异名合并
        const entity = (entryId ? entities.find((item) => item.entryId === entryId) : undefined)
          ?? entities.find((item) => !item.entryId && item.canonicalName === node.title);
        const kernel = kernels.find((item) => item.characterId === entryId);
        const face = deriveLoreCardFace({
          node,
          isCharacter: entryCategoryOf(node) === "characters",
          facts: nodeFacts,
          ...(kernel ? { kernel } : {}),
          ...(entity ? { entity } : {}),
          ...(currentChapter !== undefined ? { currentChapter } : {}),
          pacingProfile: pacing.profile,
        });
        return { node, entryId, face };
      })
      .sort((a, b) => a.node.title.localeCompare(b.node.title, "zh-CN"));
  }, [entries, filter, query, factIndex, entities, kernels, currentChapter, pacing.profile]);

  // ─── 详情浏览栈 ───
  const pushCard = useCallback((entryId: string, title: string) => {
    setStack((previous) => {
      // 同一张卡连点不叠栈
      if (previous.length > 0 && previous[previous.length - 1]!.entryId === entryId) return previous;
      return [...previous, { key: `${entryId}:${previous.length}`, entryId, fallbackTitle: title }];
    });
  }, []);

  const openByNameOrId = useCallback((request: { entryId?: string; name?: string }) => {
    if (request.entryId) {
      if (request.entryId.startsWith("ent:")) return false;
      const node = entries.find((item) => entryNodeIdOf(item) === request.entryId);
      pushCard(request.entryId, node?.title ?? request.name ?? request.entryId);
      return true;
    }
    if (request.name) {
      const needle = request.name.trim();
      const matches = entries.filter((item) => {
        if (item.title === needle) return true;
        const aliases = Array.isArray(item.metadata?.aliases) ? item.metadata.aliases : [];
        return aliases.some((alias) => typeof alias === "string" && alias === needle);
      });
      if (matches.length === 1) {
        const node = matches[0]!;
        const entryId = entryNodeIdOf(node);
        if (entryId) {
          pushCard(entryId, node.title);
          return true;
        }
      }
    }
    return false;
  }, [entries, pushCard]);

  // 外部打开请求（seq 驱动，重复同名请求也能再次生效）
  useEffect(() => {
    if (!openCardRequest || openCardRequest.seq === handledRequestSeqRef.current) return;
    if (openByNameOrId(openCardRequest)) handledRequestSeqRef.current = openCardRequest.seq;
  }, [openCardRequest, openByNameOrId]);

  const topFrame = stack.length > 0 ? stack[stack.length - 1]! : null;

  // 载入详情：正文与字段必须拿全量条目，列表节点只带摘要；切书或切卡立即作废旧请求
  useEffect(() => {
    if (!topFrame) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const seq = ++detailReqSeqRef.current;
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    void fetchJson<{ entry?: JingweiEntryData } | JingweiEntryData>(
      `/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodeURIComponent(topFrame.entryId)}`,
    )
      .then((payload) => {
        if (seq !== detailReqSeqRef.current) return;
        const entry = "entry" in payload && payload.entry ? payload.entry : payload as JingweiEntryData;
        setDetail({ ...entry, id: entry.id ?? topFrame.entryId });
      })
      .catch((cause) => {
        if (seq !== detailReqSeqRef.current) return;
        setDetail(null);
        setDetailError(cause instanceof Error ? cause.message : "读取条目详情失败");
      })
      .finally(() => { if (seq === detailReqSeqRef.current) setDetailLoading(false); });
    return () => { detailReqSeqRef.current += 1; };
  }, [bookId, topFrame, detailReloadSeq]);

  const popCard = useCallback(() => {
    setStack((previous) => previous.slice(0, -1));
  }, []);

  const topNode = useMemo(
    () => (topFrame ? entries.find((item) => entryNodeIdOf(item) === topFrame.entryId) : undefined),
    [entries, topFrame],
  );

  const effectiveDetail = useMemo<JingweiEntryData | null>(() => {
    if (!detail) return null;
    const nodeCategory = typeof topNode?.metadata?.category === "string" ? topNode.metadata.category : undefined;
    const nodeFields = topNode?.metadata?.fields && typeof topNode.metadata.fields === "object"
      ? (topNode.metadata.fields as Record<string, unknown>)
      : undefined;
    return {
      ...detail,
      ...(!detail.category && nodeCategory ? { category: nodeCategory } : {}),
      ...(!detail.fields && nodeFields ? { fields: nodeFields } : {}),
    };
  }, [detail, topNode]);

  const effectiveCategory = useMemo(
    () => (effectiveDetail ? normalizeCategory(effectiveDetail.category ?? "").category : null),
    [effectiveDetail],
  );

  const detailEntity = useMemo(() => {
    if (!effectiveDetail) return undefined;
    const matches = entities.filter((item) => item.entryId === effectiveDetail.id);
    const entity = matches.length === 1 ? matches[0] : undefined;
    if (!entity?.id.trim() || (effectiveCategory === "characters" && entity.entityType !== "character")) return undefined;
    return entity;
  }, [effectiveDetail, effectiveCategory, entities]);

  const detailFacts = useMemo(() => {
    if (!effectiveDetail) return [];
    if (topNode) return factsForNodeOf(topNode, effectiveDetail.id, factIndex);
    return factIndex.byEntryId.get(effectiveDetail.id) ?? [];
  }, [effectiveDetail, topNode, factIndex]);

  const detailKernel = useMemo(
    () => (effectiveDetail ? kernels.find((k) => k.characterId === effectiveDetail.id) : undefined),
    [effectiveDetail, kernels],
  );

  const explicitMapTarget = useMemo<ExplicitMapJumpTarget | null>(() => {
    if (!effectiveDetail) return null;
    if (effectiveCategory === "locations") {
      const bound = mapBindings.boundLocationByEntryId.get(effectiveDetail.id);
      return bound ? { focusId: effectiveDetail.id, locationName: bound.name } : null;
    }
    if (effectiveCategory === "characters") {
      // 1. 优先使用世界地图投影中按叙事实体 ID（entity.entryId === detail.id）明确关联的在位点
      if (detailEntity) {
        const pos = mapBindings.characterPosByEntityId.get(detailEntity.id);
        if (pos) {
          return { focusId: `search:location:${pos.locationId}`, locationName: pos.locationName };
        }
      }
      // 2. 其次检查带明确 objectEntryId 且已落位地图的位置事实（绝不用同名字符串猜测）
      const linkedFacts = [...detailFacts]
        .filter((f) => Boolean((f as { objectEntryId?: string }).objectEntryId))
        .sort((a, b) => (b.validFromChapter ?? b.sourceChapter ?? 0) - (a.validFromChapter ?? a.sourceChapter ?? 0));
      for (const fact of linkedFacts) {
        const objEntryId = (fact as { objectEntryId?: string }).objectEntryId;
        if (objEntryId) {
          const bound = mapBindings.boundLocationByEntryId.get(objEntryId);
          if (bound) return { focusId: objEntryId, locationName: bound.name };
        }
      }
    }
    return null;
  }, [effectiveDetail, effectiveCategory, detailEntity, detailFacts, mapBindings]);

  const relatedEntries = useMemo(() => {
    if (!effectiveDetail?.relatedEntryIds) return undefined;
    return effectiveDetail.relatedEntryIds.map((id) => ({
      id,
      title: entries.find((node) => entryNodeIdOf(node) === id)?.title ?? id,
    }));
  }, [effectiveDetail, entries]);

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="lore-companion"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || stack.length === 0) return;
        if (event.target instanceof HTMLElement) {
          const tag = event.target.tagName;
          if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target.isContentEditable) return;
          if (event.target.closest('[role="dialog"]')) return;
        }
        event.preventDefault();
        event.stopPropagation();
        popCard();
      }}
    >
      {topFrame ? (
        /* 详情编辑：就地滑入，带返回栈 */
        <div className="flex min-h-0 flex-1 flex-col" data-testid="lore-detail-pane">
          <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
            <button
              type="button"
              data-testid="lore-detail-back"
              onClick={popCard}
              className="inline-flex h-8 items-center gap-1 rounded px-1.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.65} />
              返回{stack.length > 1 ? ` ${stack[stack.length - 2]!.fallbackTitle}` : "列表"}
            </button>
            <span className="ml-1 truncate text-xs font-medium text-foreground">
              {effectiveDetail?.title ?? topFrame.fallbackTitle}
            </span>
            {effectiveCategory !== "characters" && explicitMapTarget && onOpenWorldMap ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="lore-locate-on-map"
                onClick={() => onOpenWorldMap(explicitMapTarget.focusId)}
                className="ml-auto h-8 gap-1 px-2 text-2xs text-primary"
              >
                <MapPin className="size-3.5 shrink-0" />
                <span>定位地图</span>
              </Button>
            ) : stack.length > 1 ? (
              <span className="ml-auto shrink-0 text-2xs tabular-nums text-muted-foreground">{stack.length} 层</span>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {detailLoading ? (
              <div className="flex items-center justify-center gap-1.5 py-10 text-2xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                载入条目…
              </div>
            ) : detailError ? (
              <div className="p-4 text-center">
                <p className="text-xs text-destructive" role="alert">{detailError}</p>
                <button
                  type="button"
                  onClick={popCard}
                  className="mt-2 inline-flex h-8 items-center rounded px-2 text-2xs text-primary hover:bg-primary/10"
                >
                  返回列表
                </button>
              </div>
            ) : effectiveDetail ? (
              effectiveCategory === "characters" ? (
                <CharacterMemoryDossier
                  key={`${bookId}:${effectiveDetail.id}`}
                  bookId={bookId}
                  entry={effectiveDetail}
                  {...(detailEntity ? { entity: detailEntity } : {})}
                  wholeBookFacts={detailFacts}
                  {...(detailKernel ? { kernel: detailKernel } : {})}
                  {...(currentChapter !== undefined ? { currentChapter } : {})}
                  mapBindingFailed={mapBindingFailed}
                  explicitMapTarget={explicitMapTarget}
                  {...(onOpenWorldMap ? { onOpenWorldMap } : {})}
                  {...(onOpenChapter ? { onOpenChapter } : {})}
                  settingsSlot={
                    <div className="flex flex-col">
                      <div className="border-b border-border px-3 py-2">
                        <CharacterRenamePanel
                          bookId={bookId}
                          entryId={effectiveDetail.id}
                          oldName={effectiveDetail.title}
                          onChanged={() => setDetailReloadSeq((seq) => seq + 1)}
                        />
                      </div>
                      <JingweiEntryEditor
                        key={`${effectiveDetail.id}:${effectiveDetail.updatedAt ?? ""}:${detailReloadSeq}`}
                        bookId={bookId}
                        entry={effectiveDetail}
                        sourceLabel="设定与地图"
                        onSave={onSaveEntry}
                        {...(onDeleteEntry ? {
                          onDelete: async (entryId: string) => {
                            await onDeleteEntry(entryId);
                            setStack((previous) => previous.filter((frame) => frame.entryId !== entryId));
                          },
                        } : {})}
                        {...(relatedEntries ? { relatedEntries } : {})}
                        onNavigateToEntry={(entryId) => {
                          const node = entries.find((item) => entryNodeIdOf(item) === entryId);
                          pushCard(entryId, node?.title ?? entryId);
                        }}
                      />
                    </div>
                  }
                />
              ) : (
                <div className="flex flex-col">
                  <JingweiEntryEditor
                    key={`${effectiveDetail.id}:${effectiveDetail.updatedAt ?? ""}:${detailReloadSeq}`}
                    bookId={bookId}
                    entry={effectiveDetail}
                    sourceLabel="设定与地图"
                    onSave={onSaveEntry}
                    {...(onDeleteEntry ? {
                      onDelete: async (entryId: string) => {
                        await onDeleteEntry(entryId);
                        setStack((previous) => previous.filter((frame) => frame.entryId !== entryId));
                      },
                    } : {})}
                    {...(relatedEntries ? { relatedEntries } : {})}
                    onNavigateToEntry={(entryId) => {
                      const node = entries.find((item) => entryNodeIdOf(item) === entryId);
                      pushCard(entryId, node?.title ?? entryId);
                    }}
                  />
                </div>
              )
            ) : null}
          </div>
        </div>
      ) : (
        /* 卡片流 */
        <>
          <div className="shrink-0 space-y-1.5 border-b border-border px-2.5 py-2">
            <div className="flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/70" strokeWidth={1.65} />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜设定名或别名…"
                  aria-label="搜索设定"
                  className="h-8 w-full rounded-md border border-border bg-background pl-7 pr-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>
              {onOpenWorldMap ? (
                <button
                  type="button"
                  data-testid="lore-open-world-map"
                  onClick={() => onOpenWorldMap()}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-primary/10 px-2 text-2xs font-medium text-primary transition-colors hover:bg-primary/15"
                  title="全屏打开 2D/3D 世界地图"
                >
                  <MapIcon className="size-3.5" strokeWidth={1.65} />
                  世界地图
                </button>
              ) : null}
            </div>
            <div className="flex items-center gap-0.5" role="group" aria-label="设定分类筛选">
              {FILTER_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={filter === tab.id}
                  data-testid={`lore-filter-${tab.id}`}
                  onClick={() => setFilter(tab.id)}
                  className="inline-flex h-8 items-center rounded px-1.5 text-2xs transition-colors hover:bg-muted aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary"
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {cards.length === 0 ? (
              <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center">
                <p className="text-xs text-muted-foreground">
                  {query || filter !== "all" ? "没有命中的设定卡。" : "这本书还没有静态设定。"}
                </p>
                <p className="text-2xs leading-4 text-muted-foreground/80">
                  设定由叙述者在写作编排中沉淀，也可以在全屏世界地图里创建地点与势力。
                </p>
              </div>
            ) : (
              <ul className="grid grid-cols-1 gap-1.5" data-testid="lore-card-list">
                {cards.map(({ node, entryId, face }) => (
                  <li key={node.id}>
                    <LoreListCard
                      node={node}
                      face={face}
                      onOpen={() => {
                        if (entryId) pushCard(entryId, node.title);
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** 单张设定卡：名称 / 唯一角标 / 一行状态 / 关键进度（声线、出场、冷场）。 */
function LoreListCard({
  node,
  face,
  onOpen,
}: {
  readonly node: WorkbenchResourceNode;
  readonly face: LoreCardFace;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={`lore-card-${node.title}`}
      onClick={onOpen}
      className="flex w-full items-center gap-2 rounded-lg border border-border/60 bg-card px-2.5 py-2 text-left transition-colors duration-150 ease-out hover:border-primary/30 hover:bg-primary/4"
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{node.title}</span>
          {face.badge ? (
            <span className="shrink-0 rounded bg-primary/8 px-1 py-0 text-2xs text-primary">{face.badge}</span>
          ) : null}
          {face.coldGap !== undefined ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-muted px-1 py-0 text-2xs text-muted-foreground" title={`已 ${face.coldGap} 章未出场`}>
              <Snowflake className="size-2.5" strokeWidth={1.8} />
              冷 {face.coldGap}
            </span>
          ) : null}
        </span>
        {face.status ? (
          <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
            {face.status.label}：{face.status.value}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-2xs tabular-nums text-muted-foreground">
        {face.voice ? (
          <span title={voiceTitleOf(face.voice)}>声线 {face.voice.confirmed}/{face.voice.total}</span>
        ) : null}
        {face.lastChapter !== undefined ? <span>第 {face.lastChapter} 章</span> : null}
      </span>
    </button>
  );
}
