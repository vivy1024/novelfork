/**
 * 角色卡三分区详情（P2 · 人物记忆接入现有角色卡）：
 * 1. 当前设定：经纬当前设定（改名 + JingweiEntryEditor 编辑保存）+ 全书最新角色内核摘要（明确标注非历史快照）
 * 2. 经历与证据：按章回看状态、行踪、关系与事件；未核验来源只作记录展示。
 * 3. 知情范围：作者核对可查看防剧透提醒与已核验来源；角色所知只读取该角色的按章投影。
 */

import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  BookOpen,
  CheckCheck,
  Compass,
  Eye,
  HeartHandshake,
  History,
  Info,
  Loader2,
  MapPin,
  RefreshCw,
  ScrollText,
  UserCheck,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetchJson } from "@/hooks/use-api";
import type { NarrativeEntityInfo } from "../../engine/narrative-taxonomy/narrative-structure";
import type { CharacterKernelSummary } from "./character-kernel-client";
import { cardReadableText, deriveCastRow, lastAppearanceOf, type EntityFactLite } from "./ide/lore-card-model";
import type { JingweiEntryData } from "./JingweiEntryEditor";

export type CharacterDossierTab = "settings" | "experience" | "knowledge";

export interface ExplicitMapJumpTarget {
  readonly focusId: string;
  readonly locationName: string;
}

export interface CharacterMemoryDossierProps {
  readonly bookId: string;
  readonly entry: JingweiEntryData;
  readonly entity?: NarrativeEntityInfo;
  readonly wholeBookFacts: readonly EntityFactLite[];
  readonly kernel?: CharacterKernelSummary;
  readonly currentChapter?: number;
  readonly mapBindingFailed?: boolean;
  readonly explicitMapTarget?: ExplicitMapJumpTarget | null;
  readonly onOpenWorldMap?: (entryId?: string | null) => void;
  readonly onOpenChapter?: (chapterNumber: number, quote?: string) => void;
  /** 「当前设定」分区主体（改名栏 + JingweiEntryEditor）。 */
  readonly settingsSlot: ReactNode;
}

interface EntityFactsByChapterResponse {
  readonly groups?: ReadonlyArray<{
    readonly entity: string;
    readonly facts: readonly EntityFactLite[];
  }>;
}

interface RelationHistoryItem {
  readonly relationId: string;
  readonly subjectId: string;
  readonly objectId: string;
  readonly predicate: string;
  readonly validFrom: number | null;
  readonly validTo: number | null;
  readonly active: boolean;
  readonly evidence: string | null;
  readonly polarity?: { readonly label: string };
}

interface RelationCounterpart {
  readonly entity: { readonly id: string; readonly name: string; readonly entryId: string | null };
  readonly current: readonly RelationHistoryItem[];
  readonly history: readonly RelationHistoryItem[];
  readonly trend: { readonly kind: string; readonly label: string; readonly explanation: string };
  readonly sharedEvents: number;
}

interface EntityRelationsResponse {
  readonly status: "ok" | "empty";
  readonly reason?: string;
  readonly explanation?: {
    readonly whatHappened: string;
    readonly whyItMatters: string;
    readonly suggestedAction: string;
  };
  readonly entity?: { readonly id: string; readonly name: string };
  readonly counterparts?: readonly RelationCounterpart[];
}

interface CharacterEventRow {
  readonly id: string;
  readonly chapterNumber: number;
  readonly eventType: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly evidenceText?: string;
  readonly status?: string;
}

interface CharacterArcGraphResponse {
  readonly events?: readonly CharacterEventRow[];
}

interface KnowledgeFactRow {
  readonly factId: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly category: string;
  readonly chapter: number;
  readonly sourceChapter?: number;
  readonly chapterAvailable?: boolean;
  readonly quote?: string;
  readonly evidence?: string | null;
}

interface KnowledgeHistoryRow extends KnowledgeFactRow {
  readonly current: boolean;
  readonly knowsUntil?: number;
  readonly validUntilChapter?: number;
}

interface KnowledgeResponse {
  readonly status: "ok" | "empty";
  readonly perspective?: "pov" | "author";
  readonly reason?: string;
  readonly explanation?: {
    readonly whatHappened: string;
    readonly whyItMatters: string;
    readonly suggestedAction: string;
  };
  readonly notice?: {
    readonly whatHappened: string;
    readonly whyItMatters: string;
    readonly suggestedAction: string;
  };
  readonly chapter?: number | null;
  readonly entity?: { readonly id: string; readonly name: string; readonly type: string };
  readonly state?: ReadonlyArray<{ readonly fluent: string; readonly value: string; readonly chapter: number; readonly staleSinceChapter?: number }>;
  readonly knows?: readonly KnowledgeFactRow[];
  readonly history?: readonly KnowledgeHistoryRow[];
  readonly unaware?: readonly KnowledgeFactRow[];
}

interface CharacterKernelAsOfResponse {
  readonly kernel?: CharacterKernelSummary;
  readonly kernels?: readonly CharacterKernelSummary[];
  readonly asOfChapter?: number;
  readonly latestOnly?: boolean;
}

interface SpatialBeliefRow {
  readonly eventId?: string;
  readonly observer: "objective" | "reader" | { readonly characterId: string };
  readonly claim?: { readonly locationId: string } | { readonly routeId: string };
  readonly chapterNumber: number;
  readonly action: string;
  readonly summary: string;
  readonly evidenceText?: string;
}

interface WorldProjectionBeliefResponse {
  readonly projection?: {
    readonly map?: {
      readonly locations?: ReadonlyArray<{ id: string; name: string }>;
      readonly edges?: ReadonlyArray<{ id: string; label?: string; fromLocationId: string; toLocationId: string }>;
    };
    readonly beliefs?: {
      readonly current?: readonly SpatialBeliefRow[];
    };
  } | null;
}

type AsyncSlice<T> =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly data: T };

const EVENT_TYPE_LABELS: Readonly<Record<string, string>> = {
  character_state_changed: "状态变化",
  relationship_changed: "关系变化",
  location_changed: "行踪变更",
  world_fact_introduced: "世界事实",
  timeline_advanced: "时间推进",
  hook_planted: "伏笔埋设",
  hook_progressed: "伏笔推进",
  hook_triggered: "伏笔触发",
  hook_resolved: "伏笔回收",
  foreshadow_scheduled: "排入提醒",
  character_introduced: "角色登场",
  character_state_change: "状态变化",
  relationship_shift: "关系变化",
  location_move: "行踪变更",
};

const BELIEF_ACTION_LABELS: Readonly<Record<string, { readonly label: string; readonly cls: string }>> = {
  misbelief: { label: "误信", cls: "bg-warning/15 text-warning" },
  doubt: { label: "存疑", cls: "bg-warning/10 text-warning" },
  correct: { label: "已纠正", cls: "bg-primary/12 text-primary" },
  relay: { label: "转述", cls: "bg-secondary text-foreground" },
  learn: { label: "获悉", cls: "bg-primary/10 text-primary" },
};

function formatChapterSpan(from: number | null | undefined, to: number | null | undefined): string {
  const start = typeof from === "number" && from > 0 ? `第 ${from} 章` : "开篇";
  return typeof to === "number" && to > 0 ? `${start}–第 ${to} 章` : `${start}起`;
}

function summarizeEntrySetting(entry: JingweiEntryData): string | null {
  const fields = entry.fields && typeof entry.fields === "object" ? entry.fields : {};
  const parts: string[] = [];
  for (const key of ["roleType", "realm", "goal", "currentState"] as const) {
    const val = fields[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(val.trim().replace(/\s+/gu, " "));
    }
  }
  if (parts.length > 0) return parts.join(" · ").slice(0, 120);
  const plain = entry.contentMd?.replace(/[#>*`_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return plain ? plain.slice(0, 120) : null;
}

function useProjection<T>(url: string | null) {
  const [nonce, setNonce] = useState(0);
  const [result, setResult] = useState<{ url: string; nonce: number; slice: AsyncSlice<T> } | null>(null);
  useEffect(() => {
    if (!url) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const save = (slice: AsyncSlice<T>) => {
      if (!controller.signal.aborted) setResult({ url, nonce, slice });
    };
    setResult(null);
    void fetchJson<T>(url, { signal: controller.signal }).then(
      (data) => save({ status: "ready", data }),
      (error) => save({ status: "error", message: error instanceof Error ? error.message : "读取失败" }),
    );
    return () => controller.abort();
  }, [url, nonce]);
  const slice: AsyncSlice<T> = result?.url === url && result.nonce === nonce
    ? result.slice
    : { status: url ? "loading" : "idle" };
  return [slice, () => setNonce((n) => n + 1)] as const;
}

function validChapter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function RecordEvidence({ text, label }: { text: string; label: string }) {
  return (
    <details className="mt-1.5 text-2xs">
      <summary className="cursor-pointer text-primary hover:underline">{label}</summary>
      <p className="mt-1.5 rounded-md bg-muted/35 p-2 text-muted-foreground">{text}</p>
    </details>
  );
}

function KnowledgeSource({ item, kind, onOpenChapter }: {
  item: KnowledgeFactRow;
  kind: "knows" | "unaware";
  onOpenChapter: CharacterMemoryDossierProps["onOpenChapter"];
}) {
  const chapter = validChapter(item.sourceChapter) ? item.sourceChapter : undefined;
  const available = chapter !== undefined && item.chapterAvailable === true;
  const quote = available && item.quote?.trim() ? item.quote : undefined;
  if (chapter === undefined && !item.evidence) return null;
  return (
    <details className="mt-1.5 text-2xs">
      <summary className="cursor-pointer text-primary hover:underline">
        {chapter ? `来源：第 ${chapter} 章` : "来源未标章号"}
      </summary>
      <div className="mt-1.5 flex flex-col items-start gap-1.5 rounded-md bg-muted/35 p-2">
        {quote ? (
          <blockquote className="border-l-2 border-primary/40 pl-2 text-muted-foreground">「{quote}」</blockquote>
        ) : item.evidence ? (
          <p className="text-muted-foreground">记录依据：{item.evidence}</p>
        ) : null}
        {available && onOpenChapter ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={`${kind}-jump-source-${item.factId}`}
            onClick={() => onOpenChapter(chapter, quote)}
            className="h-8"
          >
            <BookOpen data-icon="inline-start" />
            {quote ? `查看第 ${chapter} 章原文` : `跳到第 ${chapter} 章`}
          </Button>
        ) : !available ? <p className="text-muted-foreground">原章暂不可用。</p> : null}
      </div>
    </details>
  );
}

export function CharacterMemoryDossier({
  bookId,
  entry,
  entity,
  wholeBookFacts,
  kernel,
  currentChapter,
  mapBindingFailed,
  explicitMapTarget,
  onOpenWorldMap,
  onOpenChapter,
  settingsSlot,
}: CharacterMemoryDossierProps) {
  const [activeTab, setActiveTab] = useState<CharacterDossierTab>("settings");
  const defaultAnchorChapter = validChapter(currentChapter) ? String(currentChapter) : "";
  const [experienceChapter, setExperienceChapter] = useState(defaultAnchorChapter);
  const [knowledgeChapter, setKnowledgeChapter] = useState(defaultAnchorChapter);
  const [perspective, setPerspective] = useState<"author" | "pov">("author");
  const restricted = perspective === "pov";
  const [chapterText, setChapterText] = activeTab === "knowledge"
    ? [knowledgeChapter, setKnowledgeChapter] as const
    : [experienceChapter, setExperienceChapter] as const;
  const inspectChapter = /^\d+$/u.test(chapterText) && validChapter(Number(chapterText)) ? Number(chapterText) : undefined;
  const invalidChapter = inspectChapter === undefined && (restricted || chapterText !== "");

  useLayoutEffect(() => {
    setExperienceChapter(defaultAnchorChapter);
    setKnowledgeChapter(defaultAnchorChapter);
  }, [defaultAnchorChapter]);

  // ── 整书摘要（明确标识来源：经纬设定 vs 记忆事实，不把整书当前结果伪装成历史章投影） ──
  const castSummary = useMemo(
    () => deriveCastRow({ facts: wholeBookFacts, ...(entity ? { entity } : {}) }),
    [wholeBookFacts, entity],
  );
  const lastSeenChapter = useMemo(
    () => lastAppearanceOf(entity, wholeBookFacts),
    [entity, wholeBookFacts],
  );
  const settingDigest = useMemo(() => summarizeEntrySetting(entry), [entry]);

  // ── 按章经历与证据（facts/by-entity + entity-graph/relations + narrative-memory/graph） ──
  const [experienceSlice, setExperienceSlice] = useState<AsyncSlice<{
    readonly facts: readonly EntityFactLite[];
    readonly relations: EntityRelationsResponse;
    readonly events: readonly CharacterEventRow[];
  }>>({ status: "idle" });
  const [experienceNonce, setExperienceNonce] = useState(0);
  const experienceReqSeqRef = useRef(0);

  useLayoutEffect(() => {
    if (activeTab !== "experience" || invalidChapter || restricted) return;
    const seq = ++experienceReqSeqRef.current;
    setExperienceSlice({ status: "loading" });

    const base = `/api/books/${encodeURIComponent(bookId)}/narrative-memory`;
    const factsParams = new URLSearchParams({ entryId: entry.id });
    const relParams = new URLSearchParams({ entryId: entry.id });
    const eventParams = new URLSearchParams({ view: "event_chain", focusEntryId: entry.id });
    if (inspectChapter !== undefined) {
      factsParams.set("asOfChapter", String(inspectChapter));
      relParams.set("chapter", String(inspectChapter));
      eventParams.set("chapterTo", String(inspectChapter));
    }

    void Promise.all([
      fetchJson<EntityFactsByChapterResponse>(`${base}/facts/by-entity?${factsParams.toString()}`),
      fetchJson<EntityRelationsResponse>(`${base}/entity-graph/relations?${relParams.toString()}`),
      fetchJson<CharacterArcGraphResponse>(`${base}/graph?${eventParams.toString()}`),
    ])
      .then(([factsRes, relRes, eventsRes]) => {
        if (seq !== experienceReqSeqRef.current) return;
        const facts = factsRes.groups?.flatMap((g) => g.facts) ?? [];
        const events = (eventsRes.events ?? []).filter(
          (ev) => (ev.status === undefined || ev.status === "applied")
            && (inspectChapter === undefined || ev.chapterNumber <= inspectChapter),
        );
        setExperienceSlice({
          status: "ready",
          data: { facts, relations: relRes, events },
        });
      })
      .catch((cause) => {
        if (seq !== experienceReqSeqRef.current) return;
        setExperienceSlice({
          status: "error",
          message: cause instanceof Error ? cause.message : "读取角色经历与证据失败",
        });
      });

    return () => {
      experienceReqSeqRef.current += 1;
    };
  }, [activeTab, bookId, entry.id, inspectChapter, experienceNonce, invalidChapter, restricted]);

  // 知情账按经纬条目查询：作者按章核对时附带 includeHistory=1 读取认知演变；角色受限视角严禁请求 includeHistory。
  const canQuery = activeTab === "knowledge" && !invalidChapter;
  const base = `/api/books/${encodeURIComponent(bookId)}`;
  const knowParams = new URLSearchParams({ perspective, entryId: entry.id });
  if (inspectChapter !== undefined) {
    knowParams.set("chapter", String(inspectChapter));
    if (!restricted) knowParams.set("includeHistory", "1");
  }
  const [knowledgeSlice, retryKnowledge] = useProjection<KnowledgeResponse>(
    canQuery ? `${base}/narrative-memory/knowledge?${knowParams}` : null,
  );
  // 人物内核按章回看：后端仅保留最新版本（latestOnly: true），绝不伪造已覆盖的历史版本
  const canQueryKernelAsOf = activeTab !== "settings" && !restricted && !invalidChapter && inspectChapter !== undefined;
  const [kernelAsOfSlice] = useProjection<CharacterKernelAsOfResponse>(
    canQueryKernelAsOf
      ? `${base}/narrative-memory/kernels/${encodeURIComponent(entry.id)}?asOfChapter=${inspectChapter}`
      : null,
  );
  const entityId = entity?.entryId === entry.id && entity.entityType === "character" ? entity.id : undefined;
  const mapParams = new URLSearchParams({ observer: restricted ? "character" : "author" });
  if (restricted && entityId) mapParams.set("pov", entityId);
  if (inspectChapter !== undefined) mapParams.set("asOfChapter", String(inspectChapter));
  const [beliefSlice, retryBeliefs] = useProjection<WorldProjectionBeliefResponse>(
    canQuery && (!restricted || entityId) ? `${base}/world-map/projection?${mapParams}` : null,
  );

  // 名称也受视角与章号裁剪，不能从卡片的全书地图绑定回填。
  const beliefTargetName = useMemo(() => {
    const map = beliefSlice.status === "ready" ? beliefSlice.data.projection?.map : null;
    const locations = new Map(map?.locations?.map(({ id, name }) => [id, name.trim()]));
    const routes = new Map(map?.edges?.map((edge) => [edge.id, edge]));
    return (claim: SpatialBeliefRow["claim"]) => {
      if (!claim) return undefined;
      if ("locationId" in claim) return locations.get(claim.locationId);
      const edge = routes.get(claim.routeId);
      if (!edge) return undefined;
      const from = locations.get(edge.fromLocationId);
      const to = locations.get(edge.toLocationId);
      return edge.label?.trim() || (from && to ? `${from} — ${to}` : undefined);
    };
  }, [beliefSlice]);
  const invalidPov = restricted && knowledgeSlice.status === "ready" && (
    knowledgeSlice.data.perspective !== "pov" || knowledgeSlice.data.chapter !== inspectChapter
  );
  const formatKernelFields = (targetKernel: CharacterKernelSummary | undefined): string | null => {
    if (!targetKernel) return null;
    const parts: string[] = [];
    for (const [k, v] of Object.entries(targetKernel.fields)) {
      if (typeof v === "string") {
        const short = cardReadableText(v, 32);
        if (short) parts.push(`${k}：${short}`);
      }
    }
    return parts.slice(0, 3).join(" · ") || null;
  };
  const kernelSummaryText = useMemo(() => formatKernelFields(kernel), [kernel]);
  const asOfKernel = useMemo(() => {
    if (kernelAsOfSlice.status !== "ready") return undefined;
    if (kernelAsOfSlice.data.kernel) return kernelAsOfSlice.data.kernel;
    return kernelAsOfSlice.data.kernels?.find((k) => k.characterId === entry.id);
  }, [kernelAsOfSlice, entry.id]);
  const asOfKernelText = useMemo(() => formatKernelFields(asOfKernel), [asOfKernel]);

  return (
    <div className="flex flex-col" data-testid="character-memory-dossier">
      {/* 顶部可读摘要卡：先展示可读摘要，区分经纬设定与记忆事实，显式地图绑定才给按钮 */}
      {!restricted ? <section
        aria-label="角色可读摘要"
        data-testid="character-readable-summary"
        className="space-y-2 border-b border-border bg-muted/20 px-3 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="text-2xs">经纬设定</Badge>
            {typeof entry.fields?.roleType === "string" && entry.fields.roleType.trim() ? (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                {entry.fields.roleType.trim()}
              </span>
            ) : null}
            {lastSeenChapter !== undefined ? (
              <span className="text-2xs tabular-nums text-muted-foreground" data-testid="character-last-appearance">
                最近出场：第 {lastSeenChapter} 章
              </span>
            ) : (
              <span className="text-2xs text-muted-foreground" data-testid="character-last-appearance">
                暂无结算出场记录
              </span>
            )}
          </div>

          {explicitMapTarget && onOpenWorldMap ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="lore-locate-on-map"
              onClick={() => onOpenWorldMap(explicitMapTarget.focusId)}
              className="h-8 gap-1 px-2.5 text-2xs text-primary"
            >
              <MapPin className="size-3.5 shrink-0" />
              <span>定位地图 · {explicitMapTarget.locationName}</span>
            </Button>
          ) : null}
        </div>

        {settingDigest ? (
          <p className="leading-relaxed text-foreground/90">{settingDigest}</p>
        ) : (
          <p className="text-2xs text-muted-foreground">尚未填写结构化设定摘要，可在「当前设定」中补充。</p>
        )}

        {(castSummary.location || castSummary.realm || castSummary.stance || castSummary.life) ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-2xs text-muted-foreground">
            <Badge variant="secondary" className="text-2xs font-normal">记忆事实（最新）</Badge>
            {castSummary.location ? <span>所在：{castSummary.location}</span> : null}
            {castSummary.realm ? <span>境界/职级：{castSummary.realm}</span> : null}
            {castSummary.stance ? <span>阵营：{castSummary.stance}</span> : null}
            {castSummary.life ? <span>状态：{castSummary.life}</span> : null}
          </div>
        ) : null}
        {mapBindingFailed && onOpenWorldMap ? (
          <p role="alert" data-testid="dossier-map-binding-error" className="text-muted-foreground">
            地图加载失败，暂时无法确认位置。请重新打开设定页后再试。
          </p>
        ) : null}
      </section> : null}

      {/* 三分区切换栏：当前设定 / 经历与证据 / 知情范围（热区 >= 32px） */}
      <div
        role="tablist"
        aria-label="角色档案分区"
        data-testid="character-dossier-tabs"
        className="flex shrink-0 items-center gap-1 border-b border-border bg-card px-2.5 py-1.5"
      >
        {(
          [
            ["settings", "当前设定", UserCheck],
            ["experience", "经历与证据", History],
            ["knowledge", "知情范围", Eye],
          ] as const
        ).map(([key, label, Icon]) => {
          const active = activeTab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`dossier-tab-${key}`}
              disabled={restricted && key !== "knowledge"}
              onClick={() => setActiveTab(key)}
              className={`inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none ${
                active
                  ? "bg-primary/12 font-semibold text-primary ring-1 ring-primary/30"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              }`}
            >
              <Icon className="size-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* 按章回看控制条（仅在有按章投影接口的「经历与证据」「知情范围」开放，不冒充经纬/内核历史快照） */}
      {activeTab !== "settings" ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/40 px-3 py-2 text-2xs"
          data-testid="dossier-chapter-bar"
        >
          <div className="flex flex-wrap items-center gap-2">
            {activeTab === "knowledge" ? (
              <ToggleGroup
                aria-label="知情视角"
                value={[perspective]}
                onValueChange={([next]) => {
                  if (next === "author" || (next === "pov" && inspectChapter !== undefined)) setPerspective(next);
                }}
                spacing={0}
                variant="outline"
              >
                <ToggleGroupItem value="author" data-testid="dossier-perspective-author" className="min-h-8 motion-reduce:transition-none">
                  作者核对
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="pov"
                  data-testid="dossier-perspective-pov"
                  disabled={!restricted && inspectChapter === undefined}
                  className="min-h-8 motion-reduce:transition-none"
                >
                  角色所知
                </ToggleGroupItem>
              </ToggleGroup>
            ) : null}
            <span className="font-medium text-foreground">截至章号</span>
            <Input
              inputMode="numeric"
              aria-label="角色回看截止章"
              aria-invalid={invalidChapter}
              data-testid="dossier-chapter-input"
              placeholder={restricted ? "输入章号" : "全书至今"}
              value={chapterText}
              onChange={(e) => setChapterText(e.currentTarget.value.trim())}
              className="h-8 w-24 px-2 text-xs tabular-nums"
            />
            {defaultAnchorChapter && chapterText !== defaultAnchorChapter ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-2xs"
                onClick={() => setChapterText(defaultAnchorChapter)}
              >
                回到当前章（第 {defaultAnchorChapter} 章）
              </Button>
            ) : null}
            {!restricted && chapterText ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-2xs"
                onClick={() => setChapterText("")}
              >
                看全书至今
              </Button>
            ) : null}
          </div>
          <span className="text-muted-foreground" data-testid="dossier-projection-scope-note">
            {restricted ? "只显示本章及以前的角色认知。切回作者核对可查看其他分区。"
              : activeTab === "knowledge" ? "输入正整数章号后可查看角色所知，留空核对全书。"
              : "按章回看记忆事实、关系和事件，不含经纬设定与角色内核。"}
          </span>
        </div>
      ) : null}

      {/* 分区 1：当前设定 */}
      {activeTab === "settings" ? (
        <div data-testid="dossier-pane-settings">
          {kernel && kernelSummaryText ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2 text-2xs"
              data-testid="character-kernel-current-note"
            >
              <span className="text-foreground">
                <strong className="font-medium">角色内核（仅保留最新版 · 第 {kernel.updatedChapter} 章更新）：</strong>
                {kernelSummaryText}
              </span>
              <span className="text-muted-foreground">latestOnly · 非按章历史快照</span>
            </div>
          ) : (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/15 px-3 py-1.5 text-2xs text-muted-foreground"
              data-testid="character-kernel-empty-note"
            >
              <span>角色内核：当前暂无已生成的内核记录（仅保留最近一版，不伪造历史演变）。</span>
            </div>
          )}
          {settingsSlot}
        </div>
      ) : null}

      {/* 按章内核回看诚实状态条（仅当作者指定正整数截止章时展示，绝不拿未来章内核冒充过去章） */}
      {canQueryKernelAsOf ? (
        <div
          className="border-b border-border bg-card/70 px-3 py-2 text-2xs"
          data-testid="dossier-kernel-asof-banner"
        >
          {kernelAsOfSlice.status === "loading" ? (
            <span className="text-muted-foreground">正在核对截至第 {inspectChapter} 章的角色内核…</span>
          ) : asOfKernel && asOfKernelText ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-foreground">
                <strong className="font-medium">
                  截至第 {inspectChapter} 章仍留存的角色内核（第 {asOfKernel.updatedChapter} 章更新）：
                </strong>
                {asOfKernelText}
              </span>
              <Badge variant="outline" className="text-2xs font-normal">仅保留最新版</Badge>
            </div>
          ) : (
            <span className="text-muted-foreground" data-testid="dossier-kernel-asof-empty">
              {kernelAsOfSlice.status === "error"
                ? kernelAsOfSlice.message
                : `截止第 ${inspectChapter} 章没有可用的角色内核（系统仅保留最近一版，无法还原已被后续章节覆盖的历史版本）。`}
            </span>
          )}
        </div>
      ) : null}

      {/* 分区 2：经历与证据 */}
      {activeTab !== "settings" && invalidChapter ? (
        <p role="alert" data-testid="dossier-chapter-error" className="p-3 text-xs text-destructive">请输入正整数章号。</p>
      ) : null}
      {activeTab === "experience" && !invalidChapter && !restricted ? (
        <div className="space-y-4 p-3 text-xs" data-testid="dossier-pane-experience">
          {experienceSlice.status === "loading" || experienceSlice.status === "idle" ? (
            <div className="flex items-center justify-center gap-2 py-10 text-muted-foreground" role="status" data-testid="dossier-experience-loading">
              <Loader2 className="size-4 animate-spin" />
              <span>正在读取{inspectChapter !== undefined ? `截至第 ${inspectChapter} 章的` : ""}经历与证据…</span>
            </div>
          ) : experienceSlice.status === "error" ? (
            <div
              role="alert"
              data-testid="dossier-experience-error"
              className="space-y-2 rounded-lg border border-destructive/35 bg-destructive/10 p-3 text-destructive"
            >
              <p className="font-medium">读取经历与证据失败：{experienceSlice.message}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1 text-xs"
                onClick={() => setExperienceNonce((n) => n + 1)}
              >
                <RefreshCw className="size-3.5" />
                重试
              </Button>
            </div>
          ) : (() => {
            const { facts, relations, events } = experienceSlice.data;
            const counterparts = relations.counterparts ?? [];
            const activeRelationCount = counterparts.filter((c) => c.current.length > 0).length;
            const anchorLabel = inspectChapter !== undefined ? `截至第 ${inspectChapter} 章` : "全书至今";
            return (
              <>
                {/* 可读摘要条 */}
                <div className="rounded-lg border border-border bg-muted/25 p-3" data-testid="experience-digest">
                  <div className="font-semibold text-foreground">
                    {anchorLabel}摘要：有效状态事实 {facts.length} 条 · 仍成立关系 {activeRelationCount} 段 · 已结算事件 {events.length} 件
                  </div>
                  <p className="mt-1 text-2xs text-muted-foreground">
                    展开来源可核对记忆记录。记录依据未经正文核验，不作为原句定位。
                  </p>
                </div>

                {/* 1. 状态与行踪事实 */}
                <section className="space-y-2" aria-label="状态与行踪事实">
                  <div className="flex items-center justify-between">
                    <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                      <Compass className="size-3.5 text-primary" />
                      <span>状态与行踪</span>
                      <Badge variant="outline" className="text-2xs font-normal">记忆事实</Badge>
                    </h4>
                    <span className="text-2xs tabular-nums text-muted-foreground">{facts.length} 条</span>
                  </div>
                  {facts.length === 0 ? (
                    <p
                      data-testid="experience-facts-empty"
                      className="rounded-lg border border-dashed border-border bg-muted/15 p-3 text-2xs text-muted-foreground"
                    >
                      {anchorLabel}暂无关联到该角色的状态或行踪事实记录。
                    </p>
                  ) : (
                    <ul className="space-y-2" data-testid="experience-facts-list">
                      {facts.map((fact, idx) => {
                        const ch = fact.sourceChapter ?? fact.validFromChapter;
                        return (
                          <li
                            key={fact.id ?? `${fact.predicate}-${idx}`}
                            className="rounded-lg border border-border bg-card p-2.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-medium text-foreground">
                                {fact.subject} · {fact.predicate} → {fact.object}
                              </span>
                              <span className="text-2xs tabular-nums text-muted-foreground">
                                {typeof ch === "number" && ch > 0 ? `第 ${ch} 章` : "未标章号"}
                              </span>
                            </div>
                            {fact.evidenceText ? (
                              <RecordEvidence text={fact.evidenceText} label={fact.sourceType === "manual" ? "展开来源（作者手填）" : "展开来源"} />
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                {/* 2. 人物关系变化 */}
                <section className="space-y-2" aria-label="人物关系变化">
                  <div className="flex items-center justify-between">
                    <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                      <HeartHandshake className="size-3.5 text-primary" />
                      <span>关系变化</span>
                      <Badge variant="outline" className="text-2xs font-normal">实体关系图谱</Badge>
                    </h4>
                    <span className="text-2xs tabular-nums text-muted-foreground">{counterparts.length} 人</span>
                  </div>
                  {counterparts.length === 0 ? (
                    <p
                      data-testid="experience-relations-empty"
                      className="rounded-lg border border-dashed border-border bg-muted/15 p-3 text-2xs text-muted-foreground"
                    >
                      {relations.explanation?.whatHappened ?? `${anchorLabel}暂无已确认的人物关系记录。`}
                    </p>
                  ) : (
                    <ul className="space-y-2" data-testid="experience-relations-list">
                      {counterparts.map((cp) => {
                        const activeLabels = cp.current.map((r) => r.predicate).join("、");
                        const latestRel = cp.current[cp.current.length - 1] ?? cp.history[cp.history.length - 1];
                        return (
                          <li key={cp.entity.id} className="rounded-lg border border-border bg-card p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-medium text-foreground">
                                对 {cp.entity.name}：{activeLabels || `已结束（${latestRel?.predicate ?? "旧关系"}）`}
                              </span>
                              <Badge variant="outline" className="text-2xs">{cp.trend.label}</Badge>
                            </div>
                            <details className="mt-1.5 text-2xs">
                              <summary className="cursor-pointer text-primary hover:underline">
                                展开关系来源（{cp.history.length} 条记录）
                              </summary>
                              <div className="mt-1.5 space-y-1.5">
                                {cp.history.map((rel) => (
                                  <div key={rel.relationId} className="space-y-1 rounded-md bg-muted/35 p-2">
                                    <div className="flex flex-wrap items-center justify-between gap-1">
                                      <span className="font-medium text-foreground">{rel.predicate}</span>
                                      <span className="tabular-nums text-muted-foreground">
                                        {formatChapterSpan(rel.validFrom, rel.validTo)}
                                        {rel.active ? " · 仍成立" : " · 已结束"}
                                      </span>
                                    </div>
                                    {rel.evidence ? <p className="text-muted-foreground">记录依据：{rel.evidence}</p> : null}
                                  </div>
                                ))}
                              </div>
                            </details>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                {/* 3. 经历事件流 */}
                <section className="space-y-2" aria-label="经历事件流">
                  <div className="flex items-center justify-between">
                    <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                      <ScrollText className="size-3.5 text-primary" />
                      <span>经历事件</span>
                      <Badge variant="outline" className="text-2xs font-normal">记忆事件</Badge>
                    </h4>
                    <span className="text-2xs tabular-nums text-muted-foreground">{events.length} 件</span>
                  </div>
                  {events.length === 0 ? (
                    <p
                      data-testid="experience-events-empty"
                      className="rounded-lg border border-dashed border-border bg-muted/15 p-3 text-2xs text-muted-foreground"
                    >
                      {anchorLabel}暂无已结算的角色事件。
                    </p>
                  ) : (
                    <ul className="space-y-2" data-testid="experience-events-list">
                      {events.map((ev) => (
                        <li key={ev.id} className="rounded-lg border border-border bg-card p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="font-medium text-foreground">
                              {ev.subject} · {ev.predicate}{ev.object ? ` → ${ev.object}` : ""}
                            </span>
                            <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                              <span>{EVENT_TYPE_LABELS[ev.eventType] ?? ev.eventType}</span>
                              <span>· 第 {ev.chapterNumber} 章</span>
                            </span>
                          </div>
                          {ev.evidenceText ? <RecordEvidence text={ev.evidenceText} label="展开事件依据" /> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            );
          })()}
        </div>
      ) : null}

      {/* 分区 3：知情范围 */}
      {canQuery ? (
        <div className="flex flex-col gap-4 p-3 text-xs tabular-nums" data-testid="dossier-pane-knowledge">
          {knowledgeSlice.status === "loading" || knowledgeSlice.status === "idle" ? (
            <div className="flex items-center justify-center gap-2 py-10 text-muted-foreground" role="status" data-testid="dossier-knowledge-loading">
              <Loader2 className="size-4 animate-spin" />
              <span>正在读取{inspectChapter !== undefined ? `截至第 ${inspectChapter} 章的` : ""}知情范围…</span>
            </div>
          ) : knowledgeSlice.status === "error" || invalidPov ? (
            <div
              role="alert"
              data-testid="dossier-knowledge-error"
              className="space-y-2 rounded-lg border border-destructive/35 bg-destructive/10 p-3 text-destructive"
            >
              <p className="font-medium">读取知情范围失败：{!restricted && knowledgeSlice.status === "error"
                ? knowledgeSlice.message : "无法核实本章的角色认知，请重试。"}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1 text-xs"
                onClick={retryKnowledge}
              >
                <RefreshCw className="size-3.5" />
                重试
              </Button>
            </div>
          ) : (() => {
            const knowledge = knowledgeSlice.data;
            const knows = (knowledge.knows ?? []).filter((row) => !restricted || (
              validChapter(row.chapter) && inspectChapter !== undefined && row.chapter <= inspectChapter
            ));
            const history = restricted ? [] : (knowledge.history ?? []);
            const stateRows = restricted ? [] : (knowledge.state ?? []);
            const unaware = restricted ? [] : knowledge.unaware ?? [];
            const observerId = restricted ? entityId : knowledge.entity?.id ?? entityId;
            const subjectiveBeliefs = beliefSlice.status === "ready" && observerId
              ? (beliefSlice.data.projection?.beliefs?.current ?? []).filter((b) =>
                  typeof b.observer === "object" && b.observer?.characterId === observerId
                  && (inspectChapter === undefined || (validChapter(b.chapterNumber) && b.chapterNumber <= inspectChapter)))
              : [];
            const anchorLabel = inspectChapter !== undefined ? `截至第 ${inspectChapter} 章` : "全书至今";

            // 知情账空态不代表没有空间认知；两个来源分别呈现。
            const explanation = knowledge.status === "empty" ? knowledge.explanation : undefined;

            return (
              <>
                {/* 可读摘要与契约边界说明 */}
                <div className="space-y-1 rounded-lg border border-border bg-muted/25 p-3" data-testid="knowledge-digest">
                  <div className="font-semibold text-foreground">
                    {anchorLabel}知情摘要：已知事实 {knows.length} 条
                    {!restricted && history.length > 0 ? ` · 认知演变记录 ${history.length} 条` : null}
                    {observerId && beliefSlice.status === "ready" ? ` · 主观空间认知 ${subjectiveBeliefs.length} 条` : null}
                    {!restricted ? ` · 尚未得知 ${unaware.length} 条` : null}
                  </div>
                  <p className="flex items-start gap-1.5 text-2xs text-muted-foreground">
                    <Info className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      {restricted ? "角色的判断不一定与实际情况一致。" : "获知章可能与原文来源章不同。尚未得知的内容与演变历史只供作者核对。"}
                    </span>
                  </p>
                </div>

                {/* 作者核对：截至基准章的状态流水 */}
                {!restricted && stateRows.length > 0 ? (
                  <section className="space-y-1.5" aria-label="角色当前状态流水" data-testid="dossier-knowledge-state">
                    <h4 className="font-semibold text-foreground">基准章角色状态</h4>
                    <div className="flex flex-wrap gap-1.5">
                      {stateRows.map((st) => (
                        <span
                          key={`${st.fluent}:${st.chapter}`}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-2xs"
                        >
                          <strong className="font-medium text-foreground">{st.fluent}：</strong>
                          <span>{st.value}</span>
                          <span className="text-muted-foreground">（第 {st.chapter} 章{st.staleSinceChapter ? " · 待重结算" : ""}）</span>
                        </span>
                      ))}
                    </div>
                  </section>
                ) : null}

                {/* 1. 角色已知事实（客观记忆事实派生） */}
                <section className="space-y-2" aria-label="角色已知事实">
                  <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                    <CheckCheck className="size-3.5 text-primary" />
                    <span>角色当前已知事实</span>
                    <Badge variant="outline" className="text-2xs font-normal">知情账</Badge>
                  </h4>
                  {explanation ? (
                    <div data-testid="dossier-knowledge-empty" className="flex flex-col gap-1.5 rounded-lg bg-muted/15 p-3 text-2xs text-muted-foreground">
                      <p className="text-xs font-medium text-foreground">{explanation.whatHappened}</p>
                      <p>{explanation.whyItMatters}</p>
                      <p>建议：{explanation.suggestedAction}</p>
                    </div>
                  ) : knows.length === 0 ? (
                    <p data-testid="knowledge-knows-empty" className="rounded-lg bg-muted/15 p-3 text-2xs text-muted-foreground">
                      {(!restricted && knowledge.notice?.whatHappened) || `${anchorLabel}暂无该角色的已确认知情记录。`}
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2" data-testid="dossier-knows-list">
                      {knows.map((item) => (
                        <li key={item.factId} className="rounded-lg bg-card p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="font-medium text-foreground">
                              {item.subject} · {item.predicate} → {item.object}
                            </span>
                            <span className="text-2xs tabular-nums text-muted-foreground">
                              第 {item.chapter} 章得知
                            </span>
                          </div>
                          {!restricted ? <KnowledgeSource item={item} kind="knows" onOpenChapter={onOpenChapter} /> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {/* 1b. 历史认知演变（仅作者按章回看 includeHistory=1 时呈现，展示当前状态与有效范围） */}
                {!restricted && history.length > 0 ? (
                  <section className="space-y-2" aria-label="角色历史认知演变" data-testid="dossier-knowledge-history">
                    <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                      <History className="size-3.5 text-primary" />
                      <span>历史认知演变与有效范围</span>
                      <Badge variant="outline" className="text-2xs font-normal">作者核对</Badge>
                    </h4>
                    <ul className="flex flex-col gap-2" data-testid="dossier-history-list">
                      {history.map((item, hIdx) => {
                        const endCh = item.knowsUntil ?? item.validUntilChapter;
                        const rangeLabel = endCh
                          ? `第 ${item.chapter} 章 — 第 ${endCh} 章`
                          : `第 ${item.chapter} 章起`;
                        return (
                          <li key={`${item.factId}:${item.chapter}:${hIdx}`} className="rounded-lg border border-border bg-card p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-medium text-foreground">
                                {item.subject} · {item.predicate} → {item.object}
                              </span>
                              <div className="inline-flex items-center gap-1.5 text-2xs tabular-nums">
                                <Badge variant={item.current ? "secondary" : "outline"} className="text-2xs font-normal">
                                  {item.current ? "当前有效" : "已更替"}
                                </Badge>
                                <span className="text-muted-foreground">{rangeLabel}</span>
                              </div>
                            </div>
                            <KnowledgeSource item={item} kind="knows" onOpenChapter={onOpenChapter} />
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}

                {/* 2. 角色主观看法 / 误信（独立于经纬设定与客观记忆事实） */}
                <section className="space-y-2" aria-label="角色主观看法">
                  <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                    <AlertTriangle className="size-3.5 text-warning" />
                    <span>角色主观看法 / 认知偏差</span>
                    <Badge variant="outline" className="text-2xs font-normal">主观看法</Badge>
                  </h4>
                  {!observerId ? (
                    <p data-testid="knowledge-beliefs-unavailable" className="text-muted-foreground">当前暂时无法核对空间认知。</p>
                  ) : beliefSlice.status === "error" ? (
                    <div role="alert" data-testid="knowledge-beliefs-error" className="flex flex-wrap items-center gap-2 text-destructive">
                      空间认知加载失败，请重试。
                      <Button type="button" size="sm" variant="outline" className="h-8" onClick={retryBeliefs}>重试</Button>
                    </div>
                  ) : beliefSlice.status !== "ready" ? (
                    <p role="status" className="text-muted-foreground">正在读取空间认知…</p>
                  ) : subjectiveBeliefs.length === 0 ? (
                    <p data-testid="knowledge-beliefs-empty" className="text-muted-foreground">
                      {anchorLabel}暂无已登记的角色主观空间看法或误信记录。
                    </p>
                  ) : (
                    <ul className="space-y-2" data-testid="dossier-beliefs-list">
                      {subjectiveBeliefs.map((belief, idx) => {
                        const tag = BELIEF_ACTION_LABELS[belief.action];
                        const target = beliefTargetName(belief.claim);
                        return (
                          <li key={belief.eventId ?? idx} className="rounded-lg border border-border bg-card p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-medium text-foreground">{target ? `${target} · ` : null}{belief.summary}</span>
                              <span className="inline-flex items-center gap-1">
                                {tag ? (
                                  <span className={`rounded px-1.5 py-0.5 text-2xs font-medium ${tag.cls}`}>
                                    {tag.label}
                                  </span>
                                ) : null}
                                <span className="text-2xs tabular-nums text-muted-foreground">
                                  第 {belief.chapterNumber} 章
                                </span>
                              </span>
                            </div>
                            {!restricted && belief.evidenceText ? <RecordEvidence text={belief.evidenceText} label="展开认知依据" /> : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                {/* 3. 尚未得知（作者视角写作禁忌） */}
                {!restricted ? (
                  <section className="flex flex-col gap-2" aria-label="角色尚未得知的写作提醒">
                    <h4 className="flex items-center gap-1.5 font-semibold text-foreground">
                      <Ban className="size-3.5 text-warning" />
                      <span>角色尚未得知（写作提醒）</span>
                      <Badge variant="outline" className="text-2xs font-normal">作者防剧透</Badge>
                    </h4>
                    {unaware.length === 0 ? (
                      <p data-testid="knowledge-unaware-empty" className="text-muted-foreground">
                        {anchorLabel}没有已记录的该角色缺席关键事实。
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-2" data-testid="dossier-unaware-list">
                        {unaware.map((item) => (
                          <li key={item.factId} className="rounded-lg bg-warning/5 p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-medium text-foreground">
                                {item.subject} · {item.predicate} → {item.object}
                              </span>
                              <span className="text-2xs text-muted-foreground">第 {item.chapter} 章发生（不在场）</span>
                            </div>
                            <KnowledgeSource item={item} kind="unaware" onOpenChapter={onOpenChapter} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                ) : null}
              </>
            );
          })()}
        </div>
      ) : null}
    </div>
  );
}
