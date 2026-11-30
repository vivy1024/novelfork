/**
 * 统一设定详情页 — UnifiedLoreDetailPage
 *
 * 目标：一个数据驱动的页面承接全部经纬分类（角色/地点/势力/道具/能力体系/世界模型/伏笔/其他），
 * 替代 CharacterCardPage / WorldCardPage / 通用表单三套分裂骨架：
 *
 *  - 随时编辑：打开即是轻量可编辑态，标题、一句话定位、别名与正文直接可改；
 *    顶栏展示保存状态、字数（tabular-nums）、「保存」「历史版本」。
 *  - 分类专属字段胶囊区：角色内核四件套+经典台词、地点大区/势力/氛围锚点+地图定位、
 *    势力阵营倾向/核心据点/关系速览，其他分类走 schema 键值区；空字段按需展开。
 *  - 按需动态记忆区：当前状态、发展历程、关联实体三区各自仅在有真实数据时渲染；
 *    完全没有动态数据时收敛成一行轻提示，不再铺三张大空卡。
 *  - 内置版本历史抽屉：读 /jingwei/entries/:entryId/revisions，预览旧版、一键回滚
 *    （POST .../revert），回滚用 Inline Confirm，不用 window.confirm。
 *
 * 数据契约干净独立：主代理接线时只需传 entry / bookId / onSave 即可。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Markdown } from "tiptap-markdown";

import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Activity,
  Anchor,
  ChevronDown,
  ChevronUp,
  Clock3,
  Compass,
  GitBranch,
  Heart,
  History,
  Landmark,
  Loader2,
  MapPin,
  Quote,
  RotateCcw,
  Save,
  Shield,
  Skull,
  Users,
} from "lucide-react";

import type { JingweiEntryData, JingweiEntrySavePayload } from "../JingweiEntryEditor";
import { getCategorySchema, type CategoryFieldSchema } from "../jingwei/category-schemas";
import { loadEvolution, type EvolutionStep } from "../CharacterCardPage";
import { fetchFactsByEntity, type EntityFact } from "../narrative-fact-edits";
import { useWritingProgressRefresh } from "../use-writing-progress-refresh";

// ─── Props 契约 ──────────────────────────────────────────────────────────────

export interface UnifiedLoreDetailPageProps {
  entry: JingweiEntryData;
  bookId?: string;
  saving: boolean;
  onSave: (entryId: string, payload: JingweiEntrySavePayload) => Promise<void | { readonly notice?: string }>;
  /** 点击「在世界地图定位」（locations）或「打开设定详情」等跳转入口。 */
  onLocateOnMap?: (entryId: string) => void;
  /** 回滚成功后通知父级刷新条目快照。 */
  onReverted?: (restored: JingweiEntryData | undefined) => void;
  className?: string;
}

// ─── 小工具 ──────────────────────────────────────────────────────────────────

function readString(fields: Record<string, unknown> | undefined, key: string): string {
  if (!fields) return "";
  const value = fields[key];
  return typeof value === "string" ? value : "";
}

function readStringArray(fields: Record<string, unknown> | undefined, key: string): string[] {
  if (!fields) return [];
  const value = fields[key];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.trim()) {
    return value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function normalizeAliases(input: string): string[] {
  if (!input.trim()) return [];
  return input.split(/[\/、,，\n]/).map((item) => item.trim()).filter(Boolean);
}

function formatAliases(aliases: readonly string[]): string {
  return aliases.join(" / ");
}

function countWords(contentMd: string): number {
  // 中文按字数、英文按词数的粗算：去掉 markdown 记号与空白后计数。
  const stripped = contentMd.replace(/[#>*_`\-[\]()!~|]/g, "").replace(/\s+/g, "");
  return stripped.length;
}

function factText(fact: EntityFact): string {
  const parts = [fact.predicate, fact.object].filter((value) => typeof value === "string" && value.trim());
  return parts.join("：") || fact.evidenceText?.trim() || "已记录动态事实";
}

// ─── 历史版本类型 ────────────────────────────────────────────────────────────

interface RevisionRecord {
  id: string;
  content_md: string;
  category?: string | null;
  layer?: string | null;
  snapshot?: {
    title?: string;
    contentMd?: string;
    priorityTier?: string;
    fields?: Record<string, unknown>;
    status?: string;
    layer?: string;
    version?: number;
  } | null;
  reason?: string | null;
  changed_by: string;
  created_at: number;
}

const REVISION_SOURCE_LABELS: Record<string, string> = {
  user: "手动编辑",
  "agent-write": "AI 写作",
  "auto-settle": "自动整理",
  "system-init": "系统初始化",
  "ai-enrich": "AI 丰富",
};

function revisionTimestamp(record: RevisionRecord): string {
  const time = typeof record.created_at === "number" ? record.created_at : Number(record.created_at);
  if (!Number.isFinite(time) || time <= 0) return "";
  return new Date(time).toLocaleString("zh-CN", { hour12: false });
}

// ─── 动态记忆区（按需渲染） ───────────────────────────────────────────────────

interface RelationshipRecord {
  subject?: string;
  object?: string;
  predicate?: string;
  evidenceText?: string;
  sourceChapter?: number;
  chapterNumber?: number;
}

interface LoreDynamicsSnapshot {
  facts: EntityFact[];
  evolution: EvolutionStep[];
  relations: { subject: string; object: string; label: string; chapter?: number }[];
}

type DynamicsState =
  | { status: "idle" | "loading" }
  | { status: "ready"; snapshot: LoreDynamicsSnapshot }
  | { status: "error"; message: string };

interface EntityRelationsApiResponse {
  readonly entity?: { readonly name?: string };
  readonly counterparts?: ReadonlyArray<{
    readonly counterpart?: { readonly name?: string };
    readonly latestPredicate?: string;
    readonly latestChapter?: number | null;
  }>;
}

function useLoreDynamics(bookId: string | undefined, entryId: string) {
  const [state, setState] = useState<DynamicsState>({ status: "idle" });
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const id = entryId.trim();
    if (!bookId?.trim() || !id) {
      setState({ status: "ready", snapshot: { facts: [], evolution: [], relations: [] } });
      return;
    }
    setState({ status: "loading" });
    // 三路各自容错：关系走 entity-graph/relations，避免触犯碎片化 graph 守卫。
    const [groups, evolution, relationsPayload] = await Promise.all([
      fetchFactsByEntity(bookId, { entryId: id }).catch(() => []),
      loadEvolution(bookId, id).catch(() => [] as EvolutionStep[]),
      fetchJson<EntityRelationsApiResponse>(
        `/api/books/${encodeURIComponent(bookId)}/narrative-memory/entity-graph/relations?entryId=${encodeURIComponent(id)}`,
      ).catch(() => ({}) as EntityRelationsApiResponse),
    ]);
    if (requestId !== requestIdRef.current) return;
    const selfName = relationsPayload.entity?.name?.trim() || "本条目";
    const relations = (relationsPayload.counterparts ?? [])
      .map((item) => {
        const target = item.counterpart?.name?.trim();
        if (!target) return null;
        return {
          subject: selfName,
          object: target,
          label: item.latestPredicate?.trim() || "关联关系",
          chapter: typeof item.latestChapter === "number" ? item.latestChapter : undefined,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .slice(0, 8);
    setState({
      status: "ready",
      snapshot: {
        facts: groups.flatMap((group) => group.facts ?? []).slice(0, 8),
        evolution: evolution.slice(-8),
        relations,
      },
    });
  }, [bookId, entryId]);

  useEffect(() => () => { requestIdRef.current += 1; }, []);
  useEffect(() => { void load(); }, [load]);
  useWritingProgressRefresh(bookId, () => { void load(); });

  return state;
}

function LoreDynamicsSection({ bookId, entryId }: { bookId?: string; entryId: string }) {
  const state = useLoreDynamics(bookId, entryId);
  if (state.status !== "ready") {
    if (state.status === "error") return null;
    return (
      <div className="flex items-center gap-2 rounded-md border border-dashed border-border/60 px-3 py-2.5 text-xs text-muted-foreground" data-testid="lore-dynamics-loading">
        <Loader2 className="size-3.5 animate-spin" />正在读取章后动态……
      </div>
    );
  }

  const { facts, evolution, relations } = state.snapshot;
  const empty = facts.length === 0 && evolution.length === 0 && relations.length === 0;
  if (empty) {
    // 收敛为单行轻提示，不再铺三张空卡片。
    return (
      <p className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground/80" data-testid="lore-dynamics-quiet">
        <Activity className="size-3.5" />
        正文结算后，这里会安静出现该设定的当前状态、发展历程与关联实体。
      </p>
    );
  }

  return (
    <section className="space-y-3 rounded-lg border border-border/50 bg-muted/[0.04] p-3" data-testid="lore-dynamics-section" aria-label="动态记忆">
      <div className="flex items-center gap-2">
        <Activity className="size-3.5 text-primary/70" />
        <h3 className="text-xs font-semibold tracking-wide">动态记忆</h3>
        <span className="text-2xs text-muted-foreground">来自章后结算，只读，不改设定</span>
      </div>

      {facts.length > 0 ? (
        <div className="space-y-1.5" data-testid="lore-dynamics-state">
          <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <Clock3 className="size-3" />当前状态
          </div>
          <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
            {facts.map((fact, index) => (
              <div key={fact.id ?? `fact-${index}`} className="rounded-md bg-background/70 px-2.5 py-1.5 border border-border/40">
                <p className="text-xs leading-relaxed">{factText(fact)}</p>
                {typeof fact.sourceChapter === "number" ? (
                  <p className="text-2xs text-muted-foreground tabular-nums">第 {fact.sourceChapter} 章结算</p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {evolution.length > 0 ? (
        <div className="space-y-1.5" data-testid="lore-dynamics-evolution">
          <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <GitBranch className="size-3" />发展历程
          </div>
          <ol className="space-y-1.5 border-l border-primary/20 pl-3">
            {evolution.map((step, index) => (
              <li key={`${step.chapter}-${step.eventType}-${index}`} className="text-xs leading-relaxed">
                <span className="text-2xs text-muted-foreground tabular-nums">第 {step.chapter} 章</span>
                <span className="mx-1.5 text-2xs text-muted-foreground/70">{step.eventType}</span>
                <span>{step.description}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {relations.length > 0 ? (
        <div className="space-y-1.5" data-testid="lore-dynamics-relations">
          <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <Users className="size-3" />关联实体
          </div>
          <div className="flex flex-wrap gap-1.5">
            {relations.map((relation, index) => (
              <Badge key={`${relation.subject}-${relation.object}-${index}`} variant="outline" className="text-2xs font-normal">
                {relation.subject} ↔ {relation.object}
                {relation.chapter !== undefined ? <span className="ml-1 text-muted-foreground tabular-nums">第{relation.chapter}章</span> : null}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

// ─── 分类专属字段胶囊区 ───────────────────────────────────────────────────────

interface FieldDraft {
  get: (key: string) => string;
  set: (key: string, value: string) => void;
  getArray: (key: string) => string[];
  setArray: (key: string, value: string[]) => void;
}

function CharacterCapsule({ draft }: { draft: FieldDraft }) {
  const items = [
    { key: "core_motive", label: "核心动机", icon: Heart, placeholder: "最想要什么（复仇 / 守护……）" },
    { key: "core_fear", label: "最深恐惧", icon: Skull, placeholder: "最害怕失去什么" },
    { key: "core_obsession", label: "执念", icon: Anchor, placeholder: "什么让他无法放下" },
    { key: "core_belief", label: "信条", icon: Compass, placeholder: "他相信什么" },
  ] as const;
  const quotes = draft.getArray("classic_quotes");
  const coreFilled = items.some((item) => draft.get(item.key).trim() !== "") || quotes.length > 0;
  const [open, setOpen] = useState(coreFilled);
  const [quotesText, setQuotesText] = useState(() => quotes.join("\n"));

  return (
    <div className="rounded-lg border border-primary/25 bg-primary/[0.035] p-3" data-testid="capsule-characters">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Heart className="size-3.5 text-primary/80" />角色内核
        </div>
        <button
          type="button"
          className="flex min-h-8 items-center gap-1 rounded px-2 text-xs text-muted-foreground hover:bg-muted"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
          {open ? "收起" : "展开空字段"}
        </button>
      </div>
      {open ? (
        <>
          <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
            {items.map((item) => (
              <div key={item.key} className="space-y-1">
                <label className="flex items-center gap-1 text-2xs font-medium text-muted-foreground">
                  <item.icon className="size-3" />{item.label}
                </label>
                <Input
                  value={draft.get(item.key)}
                  onChange={(event) => draft.set(item.key, event.target.value)}
                  placeholder={item.placeholder}
                  className="h-8 bg-background text-xs"
                />
              </div>
            ))}
          </div>
          <div className="mt-2 space-y-1">
            <label className="flex items-center gap-1 text-2xs font-medium text-muted-foreground">
              <Quote className="size-3" />经典台词（每行一句）
            </label>
            <Textarea
              value={quotesText}
              onChange={(event) => {
                const raw = event.target.value;
                setQuotesText(raw);
                draft.setArray("classic_quotes", raw.split("\n").map((line) => line.trim()).filter(Boolean));
              }}
              placeholder={"每行一句台词\n我命由我不由天"}
              className="min-h-16 text-xs"
            />
          </div>
        </>
      ) : (
        <p className="mt-1 text-2xs text-muted-foreground">动机 / 恐惧 / 执念 / 信条 / 经典台词尚未填写。</p>
      )}
    </div>
  );
}

function LocationCapsule({ draft, onLocateOnMap, entryId }: { draft: FieldDraft; onLocateOnMap?: (entryId: string) => void; entryId: string }) {
  return (
    <div className="rounded-lg border border-border/50 bg-muted/[0.05] p-3" data-testid="capsule-locations">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <MapPin className="size-3.5 text-primary/70" />地点档案
        </div>
        {onLocateOnMap ? (
          <Button type="button" variant="outline" size="xs" className="min-h-8 gap-1" onClick={() => onLocateOnMap(entryId)}>
            <MapPin className="size-3" />在世界地图定位
          </Button>
        ) : null}
      </div>
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-3">
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">所属大区</label>
          <Input value={draft.get("region")} onChange={(event) => draft.set("region", event.target.value)} placeholder="北境 / 中州……" className="h-8 bg-background text-xs" />
        </div>
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">掌控势力</label>
          <Input value={draft.get("controllingFaction")} onChange={(event) => draft.set("controllingFaction", event.target.value)} placeholder="青云宗 / 无主……" className="h-8 bg-background text-xs" />
        </div>
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">视觉氛围锚点</label>
          <Input value={draft.get("visualAnchor")} onChange={(event) => draft.set("visualAnchor", event.target.value)} placeholder="雪幕里的孤灯山门……" className="h-8 bg-background text-xs" />
        </div>
      </div>
    </div>
  );
}

function FactionCapsule({ draft }: { draft: FieldDraft }) {
  return (
    <div className="rounded-lg border border-border/50 bg-muted/[0.05] p-3" data-testid="capsule-factions">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Shield className="size-3.5 text-primary/70" />势力档案
      </div>
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">阵营倾向</label>
          <Input value={draft.get("alignment")} onChange={(event) => draft.set("alignment", event.target.value)} placeholder="正道 / 魔道 / 中立……" className="h-8 bg-background text-xs" />
        </div>
        <div className="space-y-1">
          <label className="text-2xs font-medium text-muted-foreground">核心据点</label>
          <Input value={draft.get("stronghold")} onChange={(event) => draft.set("stronghold", event.target.value)} placeholder="总坛 / 山门所在……" className="h-8 bg-background text-xs" />
        </div>
      </div>
      <div className="mt-2 space-y-1">
        <label className="text-2xs font-medium text-muted-foreground">势力关系速览</label>
        <Textarea
          value={draft.get("relationsSummary")}
          onChange={(event) => draft.set("relationsSummary", event.target.value)}
          placeholder="与血魔教交战、与朝廷互为附庸……"
          className="min-h-14 text-xs"
        />
      </div>
    </div>
  );
}

function SchemaCapsule({ draft, category }: { draft: FieldDraft; category: string }) {
  const schemaFields = (getCategorySchema(category)?.fields ?? []).filter((field) => field.key !== "name");
  if (schemaFields.length === 0) return null;
  return (
    <div className="rounded-lg border border-border/50 bg-muted/[0.05] p-3" data-testid="capsule-schema">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Landmark className="size-3.5 text-primary/70" />{getCategorySchema(category)?.name ?? "结构化属性"}
      </div>
      <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
        {schemaFields.map((field) => (
          <SchemaField key={field.key} field={field} draft={draft} />
        ))}
      </div>
    </div>
  );
}

function SchemaTagsInput({ field, draft }: { field: CategoryFieldSchema; draft: FieldDraft }) {
  const [rawText, setRawText] = useState(() => draft.getArray(field.key).join("，"));
  return (
    <div className="space-y-1">
      <label className="text-2xs font-medium text-muted-foreground">{field.label}</label>
      <Input
        value={rawText}
        onChange={(event) => {
          const nextRaw = event.target.value;
          setRawText(nextRaw);
          draft.setArray(field.key, nextRaw.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean));
        }}
        placeholder={field.helpText}
        className="h-8 bg-background text-xs"
      />
    </div>
  );
}

function SchemaField({ field, draft }: { field: CategoryFieldSchema; draft: FieldDraft }) {
  if (field.type === "textarea") {
    return (
      <div className="space-y-1 md:col-span-2">
        <label className="text-2xs font-medium text-muted-foreground">{field.label}</label>
        <Textarea
          value={draft.get(field.key)}
          onChange={(event) => draft.set(field.key, event.target.value)}
          placeholder={field.helpText}
          className="min-h-14 text-xs"
        />
      </div>
    );
  }
  if (field.type === "tags" || field.type === "multi-select") {
    return <SchemaTagsInput field={field} draft={draft} />;
  }
  return (
    <div className="space-y-1">
      <label className="text-2xs font-medium text-muted-foreground">{field.label}</label>
      <Input
        value={draft.get(field.key)}
        onChange={(event) => draft.set(field.key, event.target.value)}
        placeholder={field.helpText}
        className="h-8 bg-background text-xs"
      />
    </div>
  );
}

// ─── 历史版本抽屉 ────────────────────────────────────────────────────────────

function HistoryDrawer({
  open,
  onOpenChange,
  bookId,
  entryId,
  onReverted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bookId?: string;
  entryId: string;
  onReverted?: (restored: JingweiEntryData | undefined) => void;
}) {
  const [revisions, setRevisions] = useState<RevisionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [confirmRevertId, setConfirmRevertId] = useState<string | null>(null);
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadRevisions = useCallback(async () => {
    if (!bookId) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<{ revisions?: RevisionRecord[] }>(
        `/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodeURIComponent(entryId)}/revisions`,
      );
      if (seq !== loadSeqRef.current) return;
      setRevisions(Array.isArray(data.revisions) ? data.revisions : []);
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      const status = cause instanceof ApiRequestError ? cause.status : undefined;
      setError(status ? `历史加载失败（${status}）` : cause instanceof Error ? cause.message : "历史加载失败");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [bookId, entryId]);

  useEffect(() => {
    if (open) {
      setPreviewId(null);
      setConfirmRevertId(null);
      void loadRevisions();
    }
  }, [open, loadRevisions]);

  async function handleRevert(revision: RevisionRecord) {
    if (!bookId || revertingId) return;
    setRevertingId(revision.id);
    setError(null);
    try {
      const data = await fetchJson<{ entry?: JingweiEntryData }>(
        `/api/books/${encodeURIComponent(bookId)}/jingwei/entries/${encodeURIComponent(entryId)}/revert`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revisionId: revision.id }),
        },
      );
      setConfirmRevertId(null);
      onReverted?.(data.entry);
      await loadRevisions();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "回滚失败");
    } finally {
      setRevertingId(null);
    }
  }

  const preview = previewId ? revisions.find((revision) => revision.id === previewId) : undefined;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-[min(30rem,95vw)] sm:max-w-none overflow-y-auto" data-testid="lore-history-drawer">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 text-base">
            <History className="size-4" />历史版本
          </SheetTitle>
          <SheetDescription>预览任一历史快照，确认后一键恢复。</SheetDescription>
        </SheetHeader>
        <div className="space-y-2 px-1 pb-6">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground"><Loader2 className="size-4 animate-spin" />正在读取历史……</div>
          ) : error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/[0.04] px-3 py-2 text-xs text-destructive" role="alert">{error}</div>
          ) : revisions.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">还没有历史版本。</p>
          ) : (
            revisions.map((revision) => {
              const title = revision.snapshot?.title ?? "（无标题快照）";
              const previewing = previewId === revision.id;
              return (
                <div key={revision.id} className="rounded-md border border-border/50 bg-background/70 px-3 py-2" data-testid={`revision-row-${revision.id}`}>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium">{title}</p>
                      <p className="text-2xs text-muted-foreground">
                        <span className="tabular-nums">{revisionTimestamp(revision)}</span>
                        {revision.changed_by ? ` · ${REVISION_SOURCE_LABELS[revision.changed_by] ?? revision.changed_by}` : ""}
                        {revision.reason ? ` · ${revision.reason}` : ""}
                      </p>
                    </div>
                    <Button type="button" variant="ghost" size="xs" className="min-h-8" onClick={() => setPreviewId(previewing ? null : revision.id)}>
                      {previewing ? "收起" : "预览"}
                    </Button>
                    {confirmRevertId === revision.id ? (
                      <span className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          className="min-h-8"
                          disabled={revertingId !== null}
                          onClick={() => void handleRevert(revision)}
                        >
                          {revertingId === revision.id ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
                          确认恢复
                        </Button>
                        <Button type="button" variant="ghost" size="xs" className="min-h-8" onClick={() => setConfirmRevertId(null)}>取消</Button>
                      </span>
                    ) : (
                      <Button type="button" variant="outline" size="xs" className="min-h-8" onClick={() => setConfirmRevertId(revision.id)}>
                        回滚到此版
                      </Button>
                    )}
                  </div>
                  {previewing ? (
                    <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap rounded bg-muted/50 p-2 text-xs leading-relaxed" data-testid="revision-preview">
                      {revision.snapshot?.contentMd ?? revision.content_md ?? "（无正文快照）"}
                    </pre>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ─── 主组件 ──────────────────────────────────────────────────────────────────

export function UnifiedLoreDetailPage(props: UnifiedLoreDetailPageProps) {
  const { entry, saving, onSave, bookId, onLocateOnMap, onReverted, className } = props;

  const [title, setTitle] = useState(entry.title);
  const [tagline, setTagline] = useState(() => readString(entry.fields, "tagline") || readString(entry.fields, "core_motive"));
  const [aliasesInput, setAliasesInput] = useState(() =>
    formatAliases(entry.aliases && entry.aliases.length > 0 ? entry.aliases : readStringArray(entry.fields, "aliases"))
  );
  const [fields, setFields] = useState<Record<string, unknown>>(() => ({ ...(entry.fields ?? {}) }));
  const [baselineMetaJson, setBaselineMetaJson] = useState(() => "");
  const [baselineContentMd, setBaselineContentMd] = useState(() => entry.contentMd ?? "");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [internalSaving, setInternalSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editorTick, setEditorTick] = useState(0);
  const [resetEpoch, setResetEpoch] = useState(0);

  const baselineInitialized = useRef(false);
  const justSavedTimerRef = useRef<number | null>(null);
  const effectiveSaving = saving || internalSaving;

  useEffect(() => {
    return () => {
      if (justSavedTimerRef.current !== null) {
        window.clearTimeout(justSavedTimerRef.current);
      }
    };
  }, []);

  const editor = useEditor({
    extensions: [
      StarterKit,
      Placeholder.configure({ placeholder: "写这条设定的正文：背景、规则、细节……" }),
      Markdown.configure({ html: false, tightLists: true, transformPastedText: true }),
    ],
    content: entry.contentMd ?? "",
    editable: true,
    onUpdate: () => {
      setEditorTick((tick) => tick + 1);
    },
    editorProps: {
      attributes: {
        class: "prose prose-sm dark:prose-invert max-w-[44rem] min-h-[220px] px-4 py-3 leading-[1.85] focus:outline-none",
      },
    },
  });

  const currentContentMd = useCallback((): string => {
    if (!editor) return entry.contentMd ?? "";
    return (editor.storage as { markdown?: { getMarkdown?: () => string } }).markdown?.getMarkdown?.() ?? editor.getText();
  }, [editor, entry.contentMd]);

  const applyEntrySnapshot = useCallback((nextEntry: JingweiEntryData) => {
    const nextTagline = readString(nextEntry.fields, "tagline") || readString(nextEntry.fields, "core_motive");
    const nextAliases = formatAliases(
      nextEntry.aliases && nextEntry.aliases.length > 0 ? nextEntry.aliases : readStringArray(nextEntry.fields, "aliases"),
    );
    const nextFields = { ...(nextEntry.fields ?? {}) };
    const nextContent = nextEntry.contentMd ?? "";
    setTitle(nextEntry.title);
    setTagline(nextTagline);
    setAliasesInput(nextAliases);
    setFields(nextFields);
    editor?.commands.setContent(nextContent);
    setBaselineMetaJson(JSON.stringify({
      title: nextEntry.title,
      tagline: nextTagline,
      aliasesInput: nextAliases,
      fields: nextFields,
    }));
    setBaselineContentMd(nextContent);
    setResetEpoch((epoch) => epoch + 1);
    setJustSaved(false);
    setSaveError(null);
    setSaveNotice(null);
  }, [editor]);

  useEffect(() => {
    if (!baselineInitialized.current) {
      baselineInitialized.current = true;
      setBaselineMetaJson(JSON.stringify({
        title: entry.title,
        tagline,
        aliasesInput,
        fields: { ...(entry.fields ?? {}) },
      }));
      setBaselineContentMd(entry.contentMd ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换到另一条目或版本号变更（例如历史回滚后）：重置全部输入与正文。
  const entrySyncKeyRef = useRef(`${entry.id}::${entry.version ?? ""}`);
  useEffect(() => {
    const nextKey = `${entry.id}::${entry.version ?? ""}`;
    if (nextKey === entrySyncKeyRef.current) return;
    entrySyncKeyRef.current = nextKey;
    applyEntrySnapshot(entry);
  }, [entry, applyEntrySnapshot]);

  const draft: FieldDraft = useMemo(() => ({
    get: (key) => readString(fields, key),
    set: (key, value) => {
      setFields((current) => ({ ...current, [key]: value }));
      if ((entry.category === "characters" && key === "core_motive") || (entry.category !== "characters" && key === "tagline")) {
        setTagline(value);
      }
    },
    getArray: (key) => readStringArray(fields, key),
    setArray: (key, value) => setFields((current) => ({ ...current, [key]: value })),
  }), [fields, entry.category]);

  const metaDirty = useMemo(() => {
    if (!baselineMetaJson) return false;
    return JSON.stringify({ title, tagline, aliasesInput, fields }) !== baselineMetaJson;
  }, [baselineMetaJson, title, tagline, aliasesInput, fields]);

  const contentDirty = useMemo(() => {
    void editorTick;
    if (!baselineMetaJson) return false;
    return currentContentMd() !== baselineContentMd;
  }, [baselineMetaJson, baselineContentMd, currentContentMd, editorTick]);

  const dirty = metaDirty || contentDirty;

  const wordCount = useMemo(() => {
    void editorTick;
    return countWords(currentContentMd());
  }, [currentContentMd, entry.contentMd, editorTick]);

  async function handleSave() {
    if (effectiveSaving) return;
    setInternalSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    const frozenTitle = title;
    const frozenTagline = tagline;
    const frozenAliasesInput = aliasesInput;
    const frozenFields = { ...fields };
    const frozenContentMd = currentContentMd();
    const frozenEntryId = entry.id;
    try {
      const result = await onSave(frozenEntryId, {
        title: frozenTitle,
        contentMd: frozenContentMd,
        fields: frozenFields,
        aliases: normalizeAliases(frozenAliasesInput),
        category: entry.category,
        layer: entry.layer,
        status: entry.status,
        priorityTier: entry.priorityTier,
        visibility: entry.visibility,
        relatedEntryIds: entry.relatedEntryIds,
        visibleAfterChapter: entry.visibleAfterChapter,
        visibleUntilChapter: entry.visibleUntilChapter,
        expectedVersion: entry.version,
      });
      if (entrySyncKeyRef.current.startsWith(`${frozenEntryId}::`)) {
        setBaselineMetaJson(JSON.stringify({
          title: frozenTitle,
          tagline: frozenTagline,
          aliasesInput: frozenAliasesInput,
          fields: frozenFields,
        }));
        setBaselineContentMd(frozenContentMd);
        setJustSaved(true);
        if (result && typeof result === "object" && result.notice) setSaveNotice(result.notice);
        if (justSavedTimerRef.current !== null) {
          window.clearTimeout(justSavedTimerRef.current);
        }
        justSavedTimerRef.current = window.setTimeout(() => {
          justSavedTimerRef.current = null;
          setJustSaved(false);
        }, 2500);
      }
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : "保存失败");
    } finally {
      setInternalSaving(false);
    }
  }

  // tagline 的双向同步：角色条目的 tagline 即 core_motive。
  function handleTaglineChange(value: string) {
    setTagline(value);
    if (entry.category === "characters") {
      setFields((current) => ({ ...current, core_motive: value }));
    } else {
      setFields((current) => ({ ...current, tagline: value }));
    }
  }

  const category = entry.category ?? "unclassified";
  const categoryName = getCategorySchema(category)?.name ?? "设定";

  return (
    <div className={`flex h-full w-full flex-col overflow-hidden bg-background ${className ?? ""}`} data-testid="unified-lore-detail">
      {/* ─── 顶栏：标题 / 一句话定位 / 保存状态 / 字数 / 动作 ─── */}
      <header className="border-b border-border/40 bg-muted/20 px-6 py-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <Input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={`${categoryName}名称`}
                aria-label="条目标题"
                className="h-auto border-none bg-transparent p-0 text-2xl font-bold shadow-none focus-visible:ring-0"
              />
              <Badge variant="secondary" className="shrink-0 text-2xs">{categoryName}</Badge>
            </div>
            <Input
              value={tagline}
              onChange={(event) => handleTaglineChange(event.target.value)}
              placeholder="「一句话定位这条设定」"
              aria-label="一句话定位"
              className="h-auto border-none bg-transparent p-0 text-sm italic text-muted-foreground shadow-none focus-visible:ring-0"
            />
            <Input
              value={aliasesInput}
              onChange={(event) => setAliasesInput(event.target.value)}
              placeholder="别名（用 / 、 , 分隔，可留空）"
              aria-label="别名"
              className="h-auto border-none bg-transparent p-0 text-xs text-muted-foreground/80 shadow-none focus-visible:ring-0"
            />
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" className="min-h-8 gap-1.5" onClick={() => setHistoryOpen(true)} disabled={!bookId}>
                <History className="size-3.5" />历史版本
              </Button>
              <Button type="button" size="sm" className="min-h-8 gap-1.5" onClick={() => void handleSave()} disabled={effectiveSaving || !editor || !dirty}>
                {effectiveSaving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                保存
              </Button>
            </div>
            <div className="flex items-center gap-2 text-2xs text-muted-foreground">
              <span className="tabular-nums" data-testid="lore-word-count">{wordCount} 字</span>
              {effectiveSaving ? <span data-testid="lore-save-status">保存中…</span>
                : dirty ? <span className="text-warning" data-testid="lore-save-status">未保存</span>
                : justSaved ? <span className="text-success" data-testid="lore-save-status">已保存</span>
                : <span data-testid="lore-save-status">无改动</span>}
            </div>
          </div>
        </div>
        {saveError ? <p role="alert" className="mt-2 text-xs text-destructive">{saveError}</p> : null}
        {saveNotice ? <p className="mt-2 text-xs text-warning">{saveNotice}</p> : null}
      </header>

      {/* ─── 主体滚动区 ─── */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-4 px-6 py-4">
          {category === "characters" ? <CharacterCapsule key={`${entry.id}-${resetEpoch}`} draft={draft} /> : null}
          {category === "locations" ? <LocationCapsule draft={draft} entryId={entry.id} onLocateOnMap={onLocateOnMap} /> : null}
          {category === "factions" ? <FactionCapsule draft={draft} /> : null}
          {category !== "characters" && category !== "locations" && category !== "factions" ? (
            <SchemaCapsule key={`${entry.id}-${resetEpoch}`} draft={draft} category={category} />
          ) : null}

          <LoreDynamicsSection bookId={bookId} entryId={entry.id} />

          <Separator />

          <section className="space-y-2" aria-label="正文">
            <div className="rounded-lg bg-muted/20 ring-1 ring-border/50">
              <EditorContent editor={editor} />
            </div>
          </section>
        </div>
      </div>

      <HistoryDrawer
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        bookId={bookId}
        entryId={entry.id}
        onReverted={(restored) => {
          if (restored) {
            entrySyncKeyRef.current = `${restored.id}::${restored.version ?? ""}`;
            applyEntrySnapshot(restored);
            setSaveNotice("已回滚至所选历史版本");
          }
          onReverted?.(restored);
        }}
      />
    </div>
  );
}
