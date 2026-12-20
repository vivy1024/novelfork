import type { RuntimeStateSnapshot } from "@vivy1024/novelfork-core";
import { emptyChapterStateProjection, getBookStateRevision, listChapterStateDeltas, reduceChapterStateRecords } from "@vivy1024/novelfork-core";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import type { SceneSpec } from "../../handlers/scene-spec-handler.js";
import type { StylePreset } from "../writing-layers/style-preset.js";
import { packNarrativeContext, resolveNarrativeChannelBudgets, type NarrativeBudgetPolicy, type NarrativeBudgetResult, type PackedNarrativeContextCard } from "./budget.js";
import { runChannelWithTimeout, type ChannelResult, type NarrativeRetrievalChannel } from "./channels.js";
import { createFactsChannel } from "./channels/facts-channel.js";
import { createHardChannel } from "./channels/hard-channel.js";
import { createHooksChannel, DORMANT_HOOK_TAG } from "./channels/hooks-channel.js";
import { recordHookReminders } from "./foreshadow-reminders.js";
import { createKnowledgeChannel } from "./channels/knowledge-channel.js";
import { createProseEvidenceChannel } from "./channels/prose-evidence-channel.js";
import { createRecentSummaryChannel } from "./channels/recent-summary-channel.js";
import { createSceneSpecChannel } from "./channels/scene-spec-channel.js";
import { createSemanticChannel, type NarrativeEmbeddingProvider } from "./channels/semantic-channel.js";
import { createStateChannel, ENTITY_CANON_TAG } from "./channels/state-channel.js";
import { createStoryArcChannel } from "./channels/story-arc-channel.js";
import { createStyleChannel } from "./channels/style-channel.js";
import { listScenesByChapter, type NarrativeScene } from "./scene-store.js";
import { createTimelineChannel } from "./channels/timeline-channel.js";
import { buildKernelCards, type KernelChannelInput } from "./channels/kernel-channel.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { disclosureAtChapter } from "../jingwei/context/visibility-filter.js";
import { estimateTokens } from "../jingwei/context/token-budget.js";
import type { StoryJingweiEntryRecord } from "../jingwei/types.js";
import { normalizeCategory } from "../jingwei/unified-categories.js";
import { stripParentheticalSuffix } from "./entity-dictionary.js";
import { buildNarrativeRetrievalDiagnostics, formatNarrativeSections, persistNarrativeRetrievalLog } from "./diagnostics.js";
import {
  buildWriteProfile,
  DEFAULT_WRITE_PROFILE_CAPS,
  type WriteProfileCaps,
} from "./write-profile.js";
import { buildStorylineStateCard } from "./storyline-state-card.js";
import { mergeNarrativeContextCards } from "./merge.js";
import {
  BuildNarrativeContextInputSchema,
  NarrativeContextCardSchema,
  NarrativeContextPackageSchema,
  WaveMemoryConfigSchema,
  DEFAULT_KERNEL_FIELDS,
  DEFAULT_KERNEL_STATE_SUMMARY_MAX_CHARS,
  type BuildNarrativeContextInput,
  type CharacterKernelConfig,
  type NarrativeContextCard,
  type NarrativeContextChannel,
  type NarrativeContextPackage,
  type SemanticChannelConfig,
  type WaveMemoryConfig,
  type WaveMemoryDiagnostics,
} from "./types.js";
import { rerankByGeodesicEnergy } from "./wave/geodesic-rerank.js";
import { buildNarrativeTagGraph } from "./wave/tag-graph.js";
import { routeNarrativeSpikes } from "./wave/spike-routing.js";
import type { PacingProfile } from "../pacing-profile/types.js";
import type { PreflightSpatialSummary } from "../world-map/spatial-memory-sync.js";
import { MUST_HAVE_TAG } from "./budget.js";

export type BuildNarrativeContextRuntimeInput = BuildNarrativeContextInput & Readonly<{
  storage: StorageDatabase;
  runtimeSnapshot?: RuntimeStateSnapshot;
  previousChapterTail?: string;
  pendingHooks?: readonly string[];
  bookRulesText?: string;
  complianceRules?: readonly string[];
  styleGuideText?: string;
  /** 本书文风预设；文风通道据此按本章场景类型检索已确认范文。 */
  stylePreset?: StylePreset | null;
  /** 作者显式点选优先注入的范文 ID 列表（兼容 `sourceId:sampleId` 或 `sampleId`）。 */
  pinnedSampleIds?: readonly string[];
  /**
   * 角色声线约束（接缝）：调用方传入已成文的约束文本，由文风通道注入并计入预算。
   * 声线如何推断不归这里管。
   */
  voiceConstraints?: string;
  /** 与 voiceConstraints 同一份声线的结构化摘要（角色 + 已确认字段），只写进检索诊断日志，不进上下文卡片。 */
  readonly voiceProfiles?: readonly { readonly name: string; readonly confirmedFields: readonly string[] }[];
  /** 调用方按章节索引与结算台账现算；回放前剔除失效章的机器事实和状态。 */
  staleSettlementChapters?: readonly number[];
  bookDesignText?: string;
  channelTimeoutMs?: number;
  retrievalLogId?: string;
  /** 只读预览模式：为 true 时不写 narrative_retrieval_log，也不推动休眠伏笔轮转。 */
  persistRetrievalLog?: boolean;
  budgetPolicy?: NarrativeBudgetPolicy;
  semanticProvider?: NarrativeEmbeddingProvider;
  semanticConfig?: Partial<SemanticChannelConfig>;
  waveConfig?: Partial<WaveMemoryConfig>;
  /** Book-level switches for optional recall channels. `hard` is never switchable. */
  enabledChannels?: Partial<Record<NarrativeContextChannel, boolean>>;
  /** 角色内核配置；enabled=false 或缺省时 character-kernel 通道跳过。 */
  characterKernelConfig?: CharacterKernelConfig;
  /** scene.spec / memory.read 点名实体，write profile 超上限时仍保留。 */
  namedEntities?: readonly string[];
  /** 写前七栏条目上限；缺省为 6/8/3。 */
  writeProfileCaps?: Partial<WriteProfileCaps>;
  /**
   * 层级前情（本卷前情 / 前卷卷摘要 / 全书梗概）。默认开启，跟随 timeline 通道开关；
   * priorVolumeCards 为单独出卡的前卷数（默认 5），更早的并入全书梗概。
   */
  storyArc?: Readonly<{ enabled?: boolean; priorVolumeCards?: number }>;
  /**
   * 休眠长线伏笔提醒：thresholdChapters 章没推进的未回收伏笔出提醒卡，最多 limit 条（0 = 关闭）。
   * 缺省值按 pacingProfile（readerMemoryWords 换算章数 / remindLimit；无档案时用规则默认）。
   * 本书配置项已删除（记忆系统零参数化），生产链路只传本书节奏档案；
   * thresholdChapters/limit 保留为引擎内部测试钩子。
   */
  dormantHooks?: Readonly<{ thresholdChapters?: number; limit?: number; pacingProfile?: PacingProfile }>;
  /**
   * 书籍目录（可信绑定）。给了才有原文证据通道：从近章窗口之前的章节正文里捞少量相关段落。
   * proseEvidence 是段数 / 字数 / 近章窗口，均为内置默认，保留为引擎内部测试钩子。
   */
  bookRoot?: string;
  proseEvidence?: Readonly<{ maxPassages?: number; maxChars?: number; recentWindow?: number }>;
  /** 作者意图三件套：本章意图（来自 chapter.blueprint 的 userDirectives 或本章指示）。 */
  chapterIntent?: string;
  /** 作者意图三件套：当前阶段方针（来自经纬创作罗盘 current-focus）。 */
  currentFocusText?: string;
  /** 作者意图三件套：全书长线意图（来自 story/author_intent.md）。 */
  authorIntentText?: string;
  /** 本章规划留白（进必带档）。 */
  chapterSceneGapsText?: string;
  /** 本章空间摘要（来自 spatial-memory-sync.ts 的 buildPreflightSpatialSummary）：必带部分进必带档，其余进候选池。 */
  spatialSummary?: PreflightSpatialSummary;
}>;

function disabledChannelResult(channel: NarrativeContextChannel | "story-arc"): ChannelResult {
  return {
    channel,
    status: "skipped",
    cards: [],
    latencyMs: 0,
    candidateCount: 0,
    returnedCount: 0,
    estimatedTokens: 0,
    warnings: [`${channel} channel 已在本书叙事记忆配置中关闭。`],
  };
}

/** 本章已有的场景记录，是判断范文场景类型的第一来源；读不到只影响范文匹配，不阻断召回。 */
function loadChapterScenesForStyle(
  storage: StorageDatabase,
  bookId: string,
  chapterNumber: number | undefined,
): { scenes: NarrativeScene[]; error?: string } {
  if (!chapterNumber) return { scenes: [] };
  try {
    return { scenes: listScenesByChapter(storage, bookId, chapterNumber) };
  } catch (error) {
    return { scenes: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 范文卡片过了通道自裁，仍可能在全局 maxTokens 打包时被裁掉；
 * 把这部分回写到文风通道诊断里，让「选了哪些 / 最终注入哪些」在同一处可查。
 */
function annotateStyleSampleOutcome(
  channelResults: readonly ChannelResult[],
  droppedCards: readonly NarrativeContextCard[],
  sceneLoadError: string | undefined,
): ChannelResult[] {
  return channelResults.map((result) => {
    if (result.channel !== "style" || !result.diagnostics) return result;
    const styleSamples = result.diagnostics.styleSamples as Record<string, unknown> | undefined;
    if (!styleSamples) return result;
    const droppedSamples = droppedCards
      .filter((card) => card.channel === "style" && card.tags.includes("style-sample"))
      .map((card) => ({ cardId: card.id, reason: "全局上下文预算不足，打包时整段裁掉。" }));
    const warnings = droppedSamples.length > 0
      ? [...result.warnings, `文风范文：发生了什么：已选的 ${droppedSamples.length} 段范文在全局预算打包时被裁掉（${droppedSamples.map((item) => item.cardId).join("、")}）。为什么要看：这些写法示范最终没有进入写作上下文。建议怎么做：召回预算是内置固定值不能调大，请精简其它通道占预算的资料（硬设定、出场实体设定），或取消勾选部分范文后重试。`]
      : result.warnings;
    return {
      ...result,
      warnings,
      diagnostics: {
        ...result.diagnostics,
        styleSamples: {
          ...styleSamples,
          droppedAfterPacking: droppedSamples,
          ...(sceneLoadError ? { chapterSceneLoadError: sceneLoadError } : {}),
        },
      },
    };
  });
}

function isOptionalChannelEnabled(
  input: Pick<BuildNarrativeContextRuntimeInput, "enabledChannels">,
  channel: Exclude<NarrativeContextChannel, "hard" | "relationship">,
): boolean {
  return input.enabledChannels?.[channel] !== false;
}

/** 召回通道中文名：通道 timeout/error 告警与写前检查的阻断/提醒文案共用这一份，避免两处叫法漂移。 */
export const NARRATIVE_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  hard: "硬约束",
  state: "角色当前状态",
  timeline: "时间线与前情",
  hooks: "伏笔线索",
  facts: "已发生事实",
  style: "文风",
  semantic: "语义联想检索",
  relationship: "人物关系",
  "scene-spec": "本章蓝图",
  "character-kernel": "角色内核",
  "recent-summary": "近章摘要",
  knowledge: "知情边界",
  "prose-evidence": "正文证据",
};

/** 通道失败对本章写作的影响（人话）；hard 单独给出最重的一档。 */
function channelFailureImpact(channel: string): string {
  if (channel === "hard") {
    return "不可违背的硬设定与本书规则没有进入上下文，直接写正文极易写崩设定；这次召回不能用于写章。";
  }
  if (channel === "state") return "人物伤势、位置、心态等当前状态缺失，正文容易接不上前文。";
  if (channel === "hooks") return "伏笔线索缺失，正文容易漏推进或误回收伏笔。";
  if (channel === "timeline") return "前情与时间线缺失，前后章的时间与因果顺序容易冲突。";
  if (channel === "facts") return "已发生事实缺失，正文可能与前文既成事实矛盾。";
  if (channel === "semantic") return "跨章相似桥段与设定的联想召回缺失；这是辅助通道，可以继续写，但建议尽快恢复。";
  return `「${NARRATIVE_CHANNEL_LABELS[channel] ?? channel}」通道的内容没有进入上下文，本章写作少了一路依据。`;
}

/**
 * 把 channelResults 里 timeout / error 的通道逐条汇总成人话告警（批次 2）。
 * 此前失败只在 channelStats 记一条 status，上下文静默变薄；现在进 diagnostics.warnings 一路透传。
 */
export function channelFailureWarnings(channelResults: readonly ChannelResult[]): string[] {
  const warnings: string[] = [];
  for (const result of channelResults) {
    if (result.status !== "timeout" && result.status !== "error") continue;
    const label = NARRATIVE_CHANNEL_LABELS[result.channel] ?? result.channel;
    const detail = result.status === "timeout"
      ? "本次召回超时没有返回结果"
      : `本次召回出错（${result.error ?? "原因未知"}）`;
    warnings.push(
      `召回通道「${label}」${detail}。${channelFailureImpact(result.channel)}建议先重新召回一次；持续失败时减小召回范围或检查该通道的数据源后再写。`,
    );
  }
  return warnings;
}

/** channelResults 里 hard 通道是否 timeout / error；供写前检查据此硬阻断。 */
export function hardChannelFailure(channelResults: readonly ChannelResult[]): ChannelResult | undefined {
  return channelResults.find((result) => result.channel === "hard" && (result.status === "timeout" || result.status === "error"));
}

function asSceneSpec(value: unknown): SceneSpec | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SceneSpec>;
  if (typeof candidate.chapter !== "number" || typeof candidate.title !== "string" || !Array.isArray(candidate.scenes)) return undefined;
  return candidate as SceneSpec;
}

function collectSceneEntities(sceneSpec?: SceneSpec): string[] {
  return sceneSpec?.scenes.flatMap((scene) => [
    ...(scene.characters ?? []),
    scene.location,
    ...(scene.hooks_used ?? []),
    ...(scene.hooks_planted ?? []),
  ]).filter(Boolean) ?? [];
}

function uniqueStrings(values: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value?.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

async function runChannel<TInput>(
  channel: NarrativeRetrievalChannel<TInput>,
  input: TInput,
  timeoutMs: number,
): Promise<ChannelResult> {
  return runChannelWithTimeout(channel, input, { timeoutMs });
}

function tagSeedIds(cards: readonly NarrativeContextCard[], entities: readonly string[]): string[] {
  const entitySet = new Set(entities.map((item) => item.trim()).filter(Boolean));
  const graph = buildNarrativeTagGraph(cards);
  return graph.tags
    .filter((tag) => entitySet.has(tag.label) || entitySet.has(tag.id) || entitySet.has(tag.type))
    .map((tag) => tag.id);
}

function applyWaveMemory(
  cards: readonly NarrativeContextCard[],
  entities: readonly string[],
  configInput: Partial<WaveMemoryConfig> | undefined,
  currentChapter?: number,
): { readonly cards: readonly NarrativeContextCard[]; readonly diagnostics?: WaveMemoryDiagnostics } {
  const config = WaveMemoryConfigSchema.parse({ enabled: false, ...(configInput ?? {}) });
  if (!config.enabled) return { cards };
  const graph = buildNarrativeTagGraph(cards, { currentChapter });
  // 脉冲传播的聚焦度（logicDepth）原来自 EPA 的输出。小说召回输入是结构化实体，
  // 无「模糊 vs 明确」之分（EPA 的价值被场景消解），固定中性值即可：
  // logicDepth < 0.7 → momentum 0.75，保留适度多跳联想。
  const logicDepth = 0.5;
  const seedIds = tagSeedIds(cards, entities);
  const spike = config.spikeRoutingEnabled
    ? routeNarrativeSpikes({ seedTagIds: seedIds, edges: graph.edges, logicDepth })
    : { activatedTags: [] };
  const tagById = new Map(graph.tags.map((tag) => [tag.id, tag]));
  const energyByTag: Record<string, number> = {};
  for (const activated of spike.activatedTags) {
    const tag = tagById.get(activated.tagId);
    energyByTag[activated.tagId] = activated.energy;
    if (tag) {
      energyByTag[tag.label] = Math.max(energyByTag[tag.label] ?? 0, activated.energy);
      energyByTag[tag.label.toLowerCase()] = Math.max(energyByTag[tag.label.toLowerCase()] ?? 0, activated.energy);
      energyByTag[tag.type] = Math.max(energyByTag[tag.type] ?? 0, activated.energy);
    }
  }
  const reranked = config.geodesicRerankEnabled
    ? rerankByGeodesicEnergy(cards, energyByTag, { alpha: config.rerankAlpha })
    : { cards: [...cards], fallbackLevel: "L2" as const };
  return {
    cards: reranked.cards,
    diagnostics: {
      activatedTags: spike.activatedTags.map((tag) => tag.tagId),
      rerankAlpha: config.rerankAlpha,
      fallbackLevel: reranked.fallbackLevel,
    },
  };
}

/**
 * 读取经纬中已确认（status=confirmed）的角色规范名，供角色内核的作者确认门控使用。
 * 规范名与内核 characterId 同源：经纬标题剥离括号装饰后的名字。读取失败时返回空名单，
 * 即内核一律不注入（宁可少注入，也不把未确认的内核带入写作上下文）。
 */
function confirmedCharacterNamesOf(entries: readonly StoryJingweiEntryRecord[]): string[] {
  try {
    return entries
      .filter((entry) => normalizeCategory(entry.category).category === "characters" && entry.status === "confirmed")
      .map((entry) => stripParentheticalSuffix(entry.title) || entry.title);
  } catch {
    return [];
  }
}

interface RetiredEntryRef {
  readonly entry: StoryJingweiEntryRecord;
  /** 最后可见章（visibleUntilChapter），退场从下一章算起。 */
  readonly lastVisibleChapter: number;
}

function partitionByDisclosure(
  entries: readonly StoryJingweiEntryRecord[],
  currentChapter: number,
): { visible: StoryJingweiEntryRecord[]; rumored: StoryJingweiEntryRecord[]; retired: RetiredEntryRef[] } {
  const visible: StoryJingweiEntryRecord[] = [];
  const rumored: StoryJingweiEntryRecord[] = [];
  const retired: RetiredEntryRef[] = [];
  for (const entry of entries) {
    const res = disclosureAtChapter(entry, currentChapter);
    if (res.retired) {
      // 退场条目不注入正文，只留给退场约束行（见 buildRetiredConstraintCard）。
      if (res.visibleUntilChapter !== undefined && entry.participatesInAi && entry.status === "confirmed"
        && entry.lifecycle !== "archived" && entry.lifecycle !== "inactive") {
        retired.push({ entry, lastVisibleChapter: res.visibleUntilChapter });
      }
      continue;
    }
    if (res.state === "revealed") {
      visible.push(entry);
    } else if (res.state === "rumored") {
      if (entry.lifecycle === "active" && entry.participatesInAi && entry.status === "confirmed") {
        rumored.push(entry);
      }
    }
    // hidden 物理剔除，不传入下游通道，也不注入正文
  }
  return { visible, rumored, retired };
}

/** 退场约束行最多几条：每条约 30 字，10 条约 300 字，进 hard 不可丢弃，所以要封顶。 */
export const MAX_RETIRED_CONSTRAINT_LINES = 10;

function isCharacterEntry(entry: StoryJingweiEntryRecord): boolean {
  return normalizeCategory(entry.category).category === "characters";
}

/**
 * 已退场（超过 visibleUntilChapter）的条目不注入正文，但留一行极短的硬约束，防止 AI 让已死 / 已离场的人物复活。
 * 只挑：人物类，或本章场景文本 / 章节意图 / 点名实体提到的条目；被提到的优先，其次最近退场的，最多 10 条。
 */
function buildRetiredConstraintCard(
  bookId: string,
  retired: readonly RetiredEntryRef[],
  mentionText: string,
): NarrativeContextCard | undefined {
  if (retired.length === 0) return undefined;
  const haystack = mentionText.toLowerCase();
  const mentioned = (entry: StoryJingweiEntryRecord): boolean => haystack.length > 0
    && [entry.title, stripParentheticalSuffix(entry.title), ...entry.aliases]
      .map((name) => name?.trim().toLowerCase())
      .some((name) => Boolean(name) && name!.length >= 2 && haystack.includes(name!));
  const picked = retired
    .map((ref) => ({ ...ref, mentioned: mentioned(ref.entry), character: isCharacterEntry(ref.entry) }))
    .filter((ref) => ref.mentioned || ref.character)
    .sort((a, b) => Number(b.mentioned) - Number(a.mentioned)
      || b.lastVisibleChapter - a.lastVisibleChapter
      || a.entry.title.localeCompare(b.entry.title))
    .slice(0, MAX_RETIRED_CONSTRAINT_LINES);
  if (picked.length === 0) return undefined;
  const lines = picked.map(({ entry, lastVisibleChapter, character }) => {
    const name = stripParentheticalSuffix(entry.title) || entry.title;
    return character
      ? `已退场：${name}（第 ${lastVisibleChapter + 1} 章起），除非作者明确要求，不要让其以活人身份出场。`
      : `已退场：${name}（第 ${lastVisibleChapter + 1} 章起），除非作者明确要求，不要再当作现存设定使用。`;
  });
  const content = lines.join("\n");
  return NarrativeContextCardSchema.parse({
    id: "jingwei:retired-constraints",
    bookId,
    sourceType: "jingwei",
    sourceId: picked.map(({ entry }) => entry.id).join(","),
    channel: "hard",
    title: "已退场设定",
    content,
    brief: content.slice(0, 180),
    tags: ["hard", "disclosure-retired", "jingwei"],
    entities: uniqueStrings(picked.flatMap(({ entry }) => [entry.title, ...entry.aliases])),
    priority: 95,
    importance: 90,
    accessCount: 0,
    reason: "这些经纬条目已过作者设定的可见末章（visibleUntilChapter），正文不再注入，只保留退场约束。",
    estimatedTokens: Math.max(1, estimateTokens(content)),
  });
}

function buildRumoredDisclosureCards(
  bookId: string,
  rumoredEntries: readonly StoryJingweiEntryRecord[],
): NarrativeContextCard[] {
  return rumoredEntries.map((entry) => {
    const l0 = entry.summaryL0?.trim() || "（传闻阶段，细节尚未揭示）";
    const text = `【传闻】${entry.title}：${l0}`;
    return NarrativeContextCardSchema.parse({
      id: `jingwei:rumored:${entry.id}`,
      bookId,
      sourceType: "jingwei",
      sourceId: entry.id,
      channel: "state",
      title: `【传闻】${entry.title}`,
      content: text,
      brief: text.slice(0, 180),
      tags: ["disclosure-rumored", "jingwei", entry.category],
      entities: uniqueStrings([entry.title, ...entry.aliases]),
      priority: 45,
      importance: Math.min(entry.importance ?? 40, 60),
      accessCount: 0,
      reason: "处于作者设定的传闻窗口（rumoredFromChapter），仅提供标题与一句话摘要，严禁剧透正文细节。",
      estimatedTokens: Math.max(1, estimateTokens(text)),
    });
  });
}

function buildAuthorIntentCards(
  bookId: string,
  input: {
    readonly chapterIntent?: string;
    readonly currentFocusText?: string;
    readonly authorIntentText?: string;
    readonly jingweiEntries?: readonly StoryJingweiEntryRecord[];
  },
): NarrativeContextCard[] {
  const cards: NarrativeContextCard[] = [];
  const chapterIntent = input.chapterIntent?.trim();
  if (chapterIntent) {
    cards.push(NarrativeContextCardSchema.parse({
      id: "hard:author-intent:chapter",
      bookId,
      sourceType: "scene-spec",
      sourceId: "author-intent:chapter",
      channel: "hard",
      title: "本章意图",
      content: chapterIntent,
      brief: chapterIntent.slice(0, 180),
      tags: ["hard", MUST_HAVE_TAG, "author-intent", "chapter-intent"],
      entities: [],
      priority: 100,
      importance: 100,
      accessCount: 0,
      reason: "作者意图三件套：本章意图，必带档不可丢弃。",
      estimatedTokens: Math.max(1, estimateTokens(chapterIntent)),
    }));
  }

  let focusText = input.currentFocusText?.trim() ?? "";
  if (!focusText && input.jingweiEntries) {
    const focusEntries = input.jingweiEntries.filter(
      (entry) => entry.category === "current-focus"
        && entry.lifecycle === "active"
        && entry.participatesInAi,
    );
    if (focusEntries.length > 0) {
      focusText = focusEntries
        .map((entry) => `${entry.title}：${(entry.contentMd || entry.summaryL0 || "").trim()}`)
        .filter(Boolean)
        .join("\n");
    }
  }
  if (focusText) {
    cards.push(NarrativeContextCardSchema.parse({
      id: "hard:author-intent:focus",
      bookId,
      sourceType: "jingwei",
      sourceId: "author-intent:current-focus",
      channel: "hard",
      title: "当前阶段方针",
      content: focusText,
      brief: focusText.slice(0, 180),
      tags: ["hard", MUST_HAVE_TAG, "author-intent", "current-focus"],
      entities: [],
      priority: 100,
      importance: 100,
      accessCount: 0,
      reason: "作者意图三件套：当前阶段方针（经纬创作罗盘），必带档不可丢弃。",
      estimatedTokens: Math.max(1, estimateTokens(focusText)),
    }));
  }

  const authorIntent = input.authorIntentText?.trim();
  if (authorIntent) {
    cards.push(NarrativeContextCardSchema.parse({
      id: "hard:author-intent:book",
      bookId,
      sourceType: "outline",
      sourceId: "story/author_intent.md",
      channel: "hard",
      title: "全书长线意图",
      content: authorIntent,
      brief: authorIntent.slice(0, 180),
      tags: ["hard", MUST_HAVE_TAG, "author-intent", "book-intent"],
      entities: [],
      priority: 100,
      importance: 100,
      accessCount: 0,
      reason: "作者意图三件套：全书长线意图（story/author_intent.md），必带档不可丢弃。",
      estimatedTokens: Math.max(1, estimateTokens(authorIntent)),
    }));
  }
  return cards;
}

function buildChapterSceneGapsCard(bookId: string, gapsText: string | undefined): NarrativeContextCard | undefined {
  const trimmed = gapsText?.trim();
  if (!trimmed) return undefined;
  return NarrativeContextCardSchema.parse({
    id: "hard:chapter-scene-gaps",
    bookId,
    sourceType: "scene-spec",
    sourceId: "chapter-scene-gaps",
    channel: "hard",
    title: "本章规划留白",
    content: trimmed,
    brief: trimmed.slice(0, 180),
    tags: ["hard", MUST_HAVE_TAG, "scene-gaps"],
    entities: [],
    priority: 98,
    importance: 95,
    accessCount: 0,
    reason: "本章规划留白，必带档不可丢弃。",
    estimatedTokens: Math.max(1, estimateTokens(trimmed)),
  });
}

/**
 * 将空间上下文拆成两档计入同一预算：
 * - 必带档：本章出场角色的当前位置、命中的舞台卡、空间矛盾告警；
 * - 候选池：非出场角色的位置、未命中的舞台卡。
 */
function buildSpatialContextCards(
  bookId: string,
  spatial: PreflightSpatialSummary | undefined,
  entities: readonly string[],
  sceneLocations: readonly string[],
): NarrativeContextCard[] {
  if (!spatial) return [];
  const cards: NarrativeContextCard[] = [];
  const normalize = (name: string) => name.trim().toLowerCase();
  const entityNames = new Set(entities.map(normalize).filter(Boolean));
  const locationNames = new Set([...entityNames, ...sceneLocations.map(normalize).filter(Boolean)]);
  const isAppearingChar = (name: string) => entityNames.has(normalize(name));
  const isMatchedLocation = (name: string) => locationNames.has(normalize(name));

  const mustLines: string[] = [];
  if (spatial.earthReference) mustLines.push(`- ${spatial.earthReference}`);
  if (spatial.staleChapters?.length) {
    const chapters = spatial.staleChapters.map((chapter) => `第${chapter}章`).join("、");
    mustLines.push(`- [空间待复核] ${chapters}结算已失效；重新结算前，不要把上次确认的位置当作当前位置。`);
  }
  const mustEntities: string[] = [];
  const plannedStageIds = new Set<string>();
  for (const stage of spatial.stagePlans ?? []) {
    if (plannedStageIds.has(stage.id)) continue;
    plannedStageIds.add(stage.id);
    const range = stage.powerRange;
    const power = range ? `：战力 ${range.low}–${range.high}${range.topCount ? `（高端战力 ${range.topCount}）` : ""}` : "";
    mustLines.push(`- [本章舞台，非前情] 「${stage.name}」${power}`);
    mustEntities.push(stage.name);
  }
  const otherCharLines: string[] = [];
  for (const loc of spatial.characterLocations) {
    const stagePart = loc.stage && !plannedStageIds.has(loc.stage.id) ? ` · 舞台卡「${loc.stage.name}」（${loc.stage.chapterRangeLabel}）` : "";
    const line = loc.staleSinceChapter !== undefined
      ? `${loc.characterName}：第${loc.sinceChapter}章上次确认在「${loc.locationName}」，第${loc.staleSinceChapter}章起待复核。`
      : `${loc.characterName}：当前位于「${loc.locationName}」${loc.regionName ? `（${loc.regionName}）` : ""}${loc.controllingFactionName ? ` · 势力：${loc.controllingFactionName}` : ""}${stagePart}`;
    if (isAppearingChar(loc.characterName) || isMatchedLocation(loc.locationName)) {
      mustLines.push(`- [出场位置] ${line}`);
      mustEntities.push(loc.characterName, loc.locationName);
    } else {
      otherCharLines.push(`- ${line}`);
    }
  }

  const otherStageLines: string[] = [];
  for (const mem of spatial.locationMemories ?? []) {
    const summaryParts = [
      mem.latestStateSummary,
      ...mem.openChanges.slice(0, 2),
    ].filter(Boolean);
    const line = `「${mem.locationName}」：${summaryParts.join("；") || "无近期变动"}`;
    if (isMatchedLocation(mem.locationName)) {
      mustLines.push(`- [命中舞台卡] ${line}`);
      mustEntities.push(mem.locationName);
    } else {
      otherStageLines.push(`- ${line}`);
    }
  }

  for (const issue of spatial.issues) {
    mustLines.push(`- [空间矛盾告警] 「${issue.characterName}」第${issue.fromChapter}章在「${issue.fromLocationName}」，第${issue.toChapter}章出现在「${issue.toLocationName}」：${issue.detail}`);
  }

  if (mustLines.length > 0) {
    const content = mustLines.join("\n");
    cards.push(NarrativeContextCardSchema.parse({
      id: "spatial:must-have",
      bookId,
      sourceType: "runtime-state",
      sourceId: "spatial:must-have",
      channel: "state",
      title: "本章空间位置与告警",
      content,
      brief: content.slice(0, 180),
      tags: [MUST_HAVE_TAG, "spatial"],
      entities: uniqueStrings(mustEntities),
      priority: 96,
      importance: 95,
      accessCount: 0,
      reason: "本章出场角色位置、命中舞台卡与空间矛盾告警，计入必带档。",
      estimatedTokens: Math.max(1, estimateTokens(content)),
    }));
  }

  if (otherCharLines.length > 0) {
    const content = otherCharLines.join("\n");
    cards.push(NarrativeContextCardSchema.parse({
      id: "spatial:candidate:other-locations",
      bookId,
      sourceType: "runtime-state",
      sourceId: "spatial:other-locations",
      channel: "state",
      title: "其他角色空间位置",
      content,
      brief: content.slice(0, 180),
      tags: ["spatial", "candidate"],
      entities: [],
      priority: 40,
      importance: 45,
      accessCount: 0,
      reason: "非本章出场角色的空间位置，进入统一候选池按预算竞争。",
      estimatedTokens: Math.max(1, estimateTokens(content)),
    }));
  }

  if (otherStageLines.length > 0) {
    const content = otherStageLines.join("\n");
    cards.push(NarrativeContextCardSchema.parse({
      id: "spatial:candidate:other-stages",
      bookId,
      sourceType: "runtime-state",
      sourceId: "spatial:other-stages",
      channel: "state",
      title: "其他地点舞台卡",
      content,
      brief: content.slice(0, 180),
      tags: ["spatial", "candidate"],
      entities: [],
      priority: 35,
      importance: 40,
      accessCount: 0,
      reason: "未命中的地点舞台卡，进入统一候选池按预算竞争。",
      estimatedTokens: Math.max(1, estimateTokens(content)),
    }));
  }

  return cards;
}

function extractSceneKeywords(sceneText: string | undefined): string[] {
  if (!sceneText?.trim()) return [];
  const tokens = sceneText
    .split(/[\s,，。；;、！？!?：:\n\r()（）【】[\]「」『』""'']+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 16);
  return uniqueStrings(tokens).slice(0, 20);
}

type WritingTier = "static" | "semiStatic" | "dynamic";

function writingTierFor(
  card: NarrativeContextCard,
  staticCardIds: ReadonlySet<string>,
  entries: ReadonlyMap<string, StoryJingweiEntryRecord>,
): WritingTier {
  if (staticCardIds.has(card.id)) return "static";
  if (card.channel === "state" && card.tags.includes(ENTITY_CANON_TAG)) return "dynamic";
  const entry = card.sourceType === "jingwei" ? entries.get(card.sourceId) : undefined;
  const category = entry ? normalizeCategory(entry.category).category : undefined;
  if (card.tags.includes("current-focus") || category === "outline"
    || (card.channel === "hooks" && !card.tags.some((tag) => ["due-hook", DORMANT_HOOK_TAG].includes(tag)))) return "semiStatic";
  return "dynamic";
}

/** 静态资料先按同一总预算定档；本章动态量变化不再反过来改写静态前缀。
 * 必带档仍不丢弃：动态资料只能降档，整体越过硬上限时仍由既有告警诚实阻断。
 */
function packStableNarrativeContext(
  cards: readonly NarrativeContextCard[],
  staticCardIds: ReadonlySet<string>,
  policy: NarrativeBudgetPolicy,
): NarrativeBudgetResult {
  const staticCards = cards.filter((card) => staticCardIds.has(card.id));
  if (staticCards.length === 0) return packNarrativeContext(cards, policy);
  const staticBudget = packNarrativeContext(staticCards.map((card) => ({ ...card, score: 0 })), policy);
  const staticById = new Map(staticBudget.cards.map((item) => [item.card.id, item]));
  const originalById = new Map(cards.map((card) => [card.id, card]));
  const packed = packNarrativeContext(cards.map((card) => {
    const stable = staticById.get(card.id);
    return stable ? { ...card, content: stable.content, normal: stable.content, summary: stable.content, brief: stable.content } : card;
  }), policy);
  return {
    ...packed,
    cards: packed.cards.map((item) => {
      const stable = staticById.get(item.card.id);
      return stable ? { ...stable, card: originalById.get(item.card.id)! } : item;
    }),
    degradedCards: [...staticBudget.degradedCards, ...packed.degradedCards.filter((item) => !staticById.has(item.id))],
  };
}

/** 写作注入顺序与原通道视图同源，静态前缀不含当前章目标和检索统计。 */
function buildWritingContext(
  cards: readonly PackedNarrativeContextCard[],
  staticCardIds: ReadonlySet<string>,
  entries: readonly StoryJingweiEntryRecord[],
): NonNullable<NarrativeContextPackage["writingContext"]> {
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const tiers: Record<WritingTier, PackedNarrativeContextCard[]> = { static: [], semiStatic: [], dynamic: [] };
  for (const item of cards) tiers[writingTierFor(item.card, staticCardIds, entryById)].push(item);
  const render = (items: readonly PackedNarrativeContextCard[]): string => {
    // 排序键与相关度、章号、访问时间无关；静态条目没有跨章变化的统计标题。
    const ordered = [...items].sort((a, b) => a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0);
    return Object.values(formatNarrativeSections(ordered))
      .filter((section) => section.replace(/<\/?[\w-]+>/gu, "").trim().length > 0)
      .join("\n\n");
  };
  return { static: render(tiers.static), semiStatic: render(tiers.semiStatic), dynamic: render(tiers.dynamic) };
}

export async function buildNarrativeContext(input: BuildNarrativeContextRuntimeInput): Promise<NarrativeContextPackage> {
  const parsed = BuildNarrativeContextInputSchema.parse({
    bookId: input.bookId,
    purpose: input.purpose,
    chapterNumber: input.chapterNumber,
    sceneSpec: input.sceneSpec,
    sceneText: input.sceneText,
    entities: input.entities,
    maxTokens: input.maxTokens,
  });
  const sceneSpec = asSceneSpec(parsed.sceneSpec);
  const entities = uniqueStrings([
    ...(parsed.entities ?? []),
    ...(input.namedEntities ?? []),
    ...collectSceneEntities(sceneSpec),
  ]);
  const namedEntities = uniqueStrings([...(input.namedEntities ?? []), ...(parsed.entities ?? []), ...collectSceneEntities(sceneSpec)]);
  const writeProfileCaps: WriteProfileCaps = {
    coreCharacters: input.writeProfileCaps?.coreCharacters ?? DEFAULT_WRITE_PROFILE_CAPS.coreCharacters,
    activeHooks: input.writeProfileCaps?.activeHooks ?? DEFAULT_WRITE_PROFILE_CAPS.activeHooks,
    recentSummaries: input.writeProfileCaps?.recentSummaries ?? DEFAULT_WRITE_PROFILE_CAPS.recentSummaries,
  };
  const currentChapter = parsed.chapterNumber;
  const throughChapter = currentChapter === undefined ? undefined : Math.max(0, currentChapter - 1);
  const staleChapters = [...new Set(input.staleSettlementChapters ?? [])]
    .filter((chapter) => chapter > 0 && (throughChapter === undefined || chapter <= throughChapter))
    .sort((a, b) => a - b);
  const startedAt = performance.now();
  const timeoutMs = input.channelTimeoutMs ?? 2500;
  const styleEnabled = isOptionalChannelEnabled(input, "style");
  const chapterScenes = styleEnabled
    ? loadChapterScenesForStyle(input.storage, parsed.bookId, currentChapter)
    : { scenes: [] };
  const resolvedChannelBudgets = resolveNarrativeChannelBudgets({
    maxTokens: parsed.maxTokens,
    ...(input.budgetPolicy ?? {}),
  });
  const styleBudgetTokens = resolvedChannelBudgets.style;

  // 角色内核的作者确认门控：只在内核通道启用时读取经纬已确认角色名单。
  const kernelConfig = input.characterKernelConfig;
  const kernelEnabled = Boolean(kernelConfig?.enabled) && isOptionalChannelEnabled(input, "character-kernel");
  // 经纬条目整本只读一次，hard / state / hooks / timeline 与内核门控共用（长篇每读一遍都随条目数线性增长）。
  let rawJingweiEntries: readonly StoryJingweiEntryRecord[] | undefined;
  try {
    rawJingweiEntries = await createStoryJingweiEntryRepository(input.storage).listByBook(parsed.bookId);
  } catch {
    rawJingweiEntries = undefined;
  }
  // 写前披露物理隔离：按当前章号把经纬分成已揭示 visible / 传闻 rumored / 隐藏（直接剔除）。
  let jingweiEntries: readonly StoryJingweiEntryRecord[] | undefined = rawJingweiEntries;
  let rumoredEntries: readonly StoryJingweiEntryRecord[] = [];
  let retiredEntries: readonly RetiredEntryRef[] = [];
  if (rawJingweiEntries && currentChapter !== undefined) {
    const partitioned = partitionByDisclosure(rawJingweiEntries, currentChapter);
    jingweiEntries = partitioned.visible;
    rumoredEntries = partitioned.rumored;
    retiredEntries = partitioned.retired;
  }
  const confirmedCharacterNames = kernelEnabled ? confirmedCharacterNamesOf(jingweiEntries ?? []) : [];

  const storyArcEnabled = input.storyArc?.enabled !== false && isOptionalChannelEnabled(input, "timeline");

  const channelResults = await Promise.all([
    runChannel(createSceneSpecChannel(), { bookId: parsed.bookId, sceneSpec }, timeoutMs),
    runChannel(createHardChannel(), {
      ...(jingweiEntries ? { jingweiEntries } : {}),
      storage: input.storage,
      bookId: parsed.bookId,
      sceneSpec,
      bookRulesText: input.bookRulesText,
      complianceRules: input.complianceRules,
    }, timeoutMs),
    isOptionalChannelEnabled(input, "state")
      ? runChannel(createStateChannel(), {
        ...(jingweiEntries ? { jingweiEntries } : {}),
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        staleChapters,
        sceneSpec,
        sceneText: parsed.sceneText,
        entities,
        runtimeSnapshot: input.runtimeSnapshot,
        limit: Math.max(DEFAULT_WRITE_PROFILE_CAPS.coreCharacters * 4, 24),
      }, timeoutMs)
      : disabledChannelResult("state"),
    isOptionalChannelEnabled(input, "hooks")
      ? runChannel(createHooksChannel(), {
        ...(jingweiEntries ? { jingweiEntries } : {}),
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        runtimeSnapshot: input.runtimeSnapshot,
        pendingHooks: input.pendingHooks,
        sceneSpec,
        sceneText: parsed.sceneText,
        entities,
        limit: Math.max(DEFAULT_WRITE_PROFILE_CAPS.activeHooks * 4, 24),
        ...(input.dormantHooks?.thresholdChapters !== undefined ? { dormantThresholdChapters: input.dormantHooks.thresholdChapters } : {}),
        ...(input.dormantHooks?.limit !== undefined ? { dormantLimit: input.dormantHooks.limit } : {}),
        ...(input.dormantHooks?.pacingProfile ? { pacingProfile: input.dormantHooks.pacingProfile } : {}),
      }, timeoutMs)
      : disabledChannelResult("hooks"),
    isOptionalChannelEnabled(input, "timeline")
      ? runChannel(createTimelineChannel(), {
        ...(jingweiEntries ? { jingweiEntries } : {}),
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        runtimeSnapshot: input.runtimeSnapshot,
        previousChapterTail: input.previousChapterTail,
        sceneSpec,
        sceneText: parsed.sceneText,
      }, timeoutMs)
      : disabledChannelResult("timeline"),
    isOptionalChannelEnabled(input, "facts")
      ? runChannel(createFactsChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        sceneSpec,
        sceneText: parsed.sceneText,
        entities,
        staleChapters,
      }, timeoutMs)
      : disabledChannelResult("facts"),
    isOptionalChannelEnabled(input, "semantic")
      ? runChannel(createSemanticChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        staleChapters,
        queryText: [parsed.sceneText, sceneSpec?.title, ...entities].filter(Boolean).join(" "),
        entities,
        provider: input.semanticProvider,
        config: input.semanticConfig,
      }, timeoutMs)
      : disabledChannelResult("semantic"),
    styleEnabled
      ? runChannel(createStyleChannel(), {
        bookId: parsed.bookId,
        styleGuideText: input.styleGuideText,
      complianceRules: input.complianceRules ? [...input.complianceRules].sort() : undefined,
        bookDesignText: input.bookDesignText,
        stylePreset: input.stylePreset,
        ...(input.pinnedSampleIds?.length ? { pinnedSampleIds: input.pinnedSampleIds } : {}),
        chapterNumber: currentChapter,
        chapterScenes: chapterScenes.scenes,
        sceneSpec,
        planText: parsed.sceneText,
        budgetTokens: styleBudgetTokens,
        voiceConstraints: input.voiceConstraints,
        ...(input.voiceProfiles?.length ? { voiceProfiles: input.voiceProfiles } : {}),
      }, timeoutMs)
      : disabledChannelResult("style"),
    // 角色内核通道：config.characterKernel.enabled（唯一的内核开关）且本书 channels["character-kernel"] 未关闭时注入。
    // 字段集合与截断长度全部是内置固定值（记忆系统零参数化），预算与候选池统一分配。
    // 仅注入经纬已确认角色的内核（作者确认门控）。
    kernelConfig && kernelEnabled
      ? runChannel({
        name: "character-kernel",
        run: (kernelInput: KernelChannelInput) => ({
          cards: buildKernelCards(kernelInput),
        }),
      }, {
        storage: input.storage,
        bookId: parsed.bookId,
        characterIds: entities,
        confirmedCharacterNames,
        fields: DEFAULT_KERNEL_FIELDS,
        stateSummaryMaxChars: DEFAULT_KERNEL_STATE_SUMMARY_MAX_CHARS,
        ...(currentChapter !== undefined ? { currentChapter } : {}),
      }, timeoutMs)
      : disabledChannelResult("character-kernel"),
    // 层级前情（story-arc）：当前卷里近章之前的部分 / 前卷卷摘要 / 全书梗概，由经纬章摘要按卷纲现场派生，
    // 卡片挂 timeline 分段，预算走 budget.ts 的层级前情档。只用 currentChapter 之前的章。
    storyArcEnabled
      ? runChannel(createStoryArcChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        recentChapterCount: writeProfileCaps.recentSummaries,
        ...(input.storyArc?.priorVolumeCards !== undefined ? { priorVolumeCards: input.storyArc.priorVolumeCards } : {}),
        ...(input.dormantHooks?.pacingProfile ? { pacingProfile: input.dormantHooks.pacingProfile } : {}),
      }, timeoutMs)
      : disabledChannelResult("story-arc"),
    // 近章手动剧情摘要通道：读经纬 chapter-summaries 类目，按章节号倒序注入 currentChapter 之前最近几章，
    // 保证作者手动维护的前情摘要进入写作上下文。
    isOptionalChannelEnabled(input, "recent-summary")
      ? runChannel(createRecentSummaryChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        limit: writeProfileCaps.recentSummaries,
        staleChapters,
      }, timeoutMs)
      : disabledChannelResult("recent-summary"),
    // 知情边界通道（T4.3）：本章出场角色的「现状」（状态流水）与「写作禁忌」（他尚不知道从实推的
    // 剧情事实），按实体索引归并出场名单；内容为机器派生物，卡上明确标注不是作者设定。
    isOptionalChannelEnabled(input, "knowledge")
      ? runChannel(createKnowledgeChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        currentChapter,
        staleChapters,
        entities,
      }, timeoutMs)
      : disabledChannelResult("knowledge"),
    // 原文证据通道：本章实体 / 蓝图关键词在近章窗口之前的章节正文里的字面命中，少量段落（默认 ≤3 段 / ≤1200 字），
    // 按偏移回读章节文件，不存原文；预算走 budget.ts 的 prose-evidence 档，可降档、可丢弃。
    !isOptionalChannelEnabled(input, "prose-evidence")
      ? disabledChannelResult("prose-evidence")
      : !input.bookRoot
        ? { ...disabledChannelResult("prose-evidence"), warnings: ["prose-evidence channel 跳过：本次召回没有书籍目录，读不到章节正文。"] }
        : runChannel(createProseEvidenceChannel(), {
        storage: input.storage,
        bookId: parsed.bookId,
        bookRoot: input.bookRoot,
        currentChapter,
        sceneSpec,
        sceneText: parsed.sceneText,
        entities,
        budgetTokens: resolvedChannelBudgets["prose-evidence"],
        ...(input.proseEvidence?.maxPassages !== undefined ? { maxPassages: input.proseEvidence.maxPassages } : {}),
        ...(input.proseEvidence?.maxChars !== undefined ? { maxChars: input.proseEvidence.maxChars } : {}),
        ...(input.proseEvidence?.recentWindow !== undefined ? { recentWindow: input.proseEvidence.recentWindow } : {}),
      }, timeoutMs),
  ]);

  const rumoredCards = buildRumoredDisclosureCards(parsed.bookId, rumoredEntries);
  const retiredCard = buildRetiredConstraintCard(
    parsed.bookId,
    retiredEntries,
    [parsed.sceneText ?? "", sceneSpec?.title ?? "", ...entities].join("\n"),
  );
  const authorIntentCards = buildAuthorIntentCards(parsed.bookId, {
    chapterIntent: input.chapterIntent,
    currentFocusText: input.currentFocusText,
    authorIntentText: input.authorIntentText,
    jingweiEntries,
  });
  const sceneGapsCard = buildChapterSceneGapsCard(parsed.bookId, input.chapterSceneGapsText);
  const sceneLocations = uniqueStrings(sceneSpec?.scenes.map((scene) => scene.location) ?? []);
  const spatialCards = buildSpatialContextCards(parsed.bookId, input.spatialSummary, entities, sceneLocations);
  const sceneKeywords = extractSceneKeywords(parsed.sceneText);

  // hard 通道里的经纬卡已按全书规则筛过；state 通道里的实体 canon 仍是按章召回。
  // 静态卡单独去重，避免同名的按章资料改变固定规则的胜出者或渲染理由。
  const hardCards = channelResults.find((result) => result.channel === "hard")?.cards ?? [];
  const staticCards = [
    ...hardCards.filter((card) => card.sourceType === "jingwei" || card.tags.includes("book-rules") || card.tags.includes("compliance")),
    ...authorIntentCards.filter((card) => card.tags.includes("book-intent")),
  ];
  const staticCardIds = new Set(staticCards.map((card) => card.id));
  const chapterCards = [
    ...authorIntentCards,
    ...(sceneGapsCard ? [sceneGapsCard] : []),
    ...spatialCards,
    ...channelResults.flatMap((result) => result.cards),
    ...rumoredCards,
    ...(retiredCard ? [retiredCard] : []),
  ].filter((card) => !staticCardIds.has(card.id));
  const merged = [
    ...mergeNarrativeContextCards(staticCards),
    ...mergeNarrativeContextCards(chapterCards, { currentChapter, queryEntities: entities, sceneKeywords }),
  ];
  const wave = applyWaveMemory(merged, entities, input.waveConfig, currentChapter);
  let projection = emptyChapterStateProjection();
  try {
    // 与其它通道同一可见章口径：写/修第 N 章时只归约第 N-1 章及之前的 delta，
    // 否则七栏会拿后续章（或本章旧稿）的人物/伏笔/时间当「当前状态」。未指定章节时看全书。
    const records = listChapterStateDeltas(input.storage, parsed.bookId, { throughChapter });
    const stale = new Set(staleChapters);
    projection = reduceChapterStateRecords(records.filter((record) => !stale.has(record.chapterNumber)), {
      stateRevision: getBookStateRevision(input.storage, parsed.bookId),
    });
  } catch {
    projection = emptyChapterStateProjection();
  }
  // 实体型 canon（state 通道按出场相关性召回的设定卡）视同点名：写前七栏仅用于诊断展示，
  // 实际注入由「必带档 + 统一候选池」按预算统一裁决，不再用固定条数上限截断候选池。
  const entityCanonNames = uniqueStrings(wave.cards.filter((card) => card.tags.includes(ENTITY_CANON_TAG)).map((card) => card.title));
  const writeProfile = buildWriteProfile({
    projection,
    cards: wave.cards,
    namedEntities: uniqueStrings([...namedEntities, ...entityCanonNames]),
    currentChapter,
    caps: writeProfileCaps,
    ...(input.dormantHooks?.pacingProfile ? { pacingProfile: input.dormantHooks.pacingProfile } : {}),
  });
  const budget = packStableNarrativeContext(wave.cards, staticCardIds, {
    maxTokens: parsed.maxTokens,
    ...(input.budgetPolicy ?? {}),
  });
  let writingContext = buildWritingContext(budget.cards, staticCardIds, jingweiEntries ?? []);
  const sections = { ...formatNarrativeSections(budget.cards) };
  // 剧情线状态卡（宏观层轻量版）：从当前章有效事实按主体聚合现状，
  // prepend 到 state section，让 Agent 写前看到每条剧情线停在哪。
  try {
    // 与其它通道同一可见章口径：写/修第 N 章时只看第 N-1 章末的状态
    // （此前传 N，会把本章旧稿结算出的事实当成「前情」带进来）。
    const storylineCard = buildStorylineStateCard(input.storage, {
      bookId: parsed.bookId,
      chapterNumber: throughChapter,
      staleChapters,
    });
    if (storylineCard) {
      writingContext = { ...writingContext, dynamic: [writingContext.dynamic, storylineCard].filter(Boolean).join("\n\n") };
      sections.state = sections.state.trim()
        ? `${storylineCard}\n\n${sections.state}`
        : storylineCard;
    }
  } catch {
    // 状态卡是增强项，失败只跳过不阻断召回。
  }
  const trimReasons = [
    ...writeProfile.trimReasons,
    ...budget.droppedCards.map((card) => ({
      id: card.id,
      reason: "token 预算不足，已折入可回查资料目录。",
      channel: card.channel,
      kind: "token-budget" as const,
    })),
    ...budget.degradedCards.map((item) => ({
      id: item.id,
      reason: `token 预算不足，从 ${item.from} 降到 ${item.to}。`,
      kind: "degraded" as const,
    })),
  ];
  const diagnosticsBase = buildNarrativeRetrievalDiagnostics({
    startedAt,
    endedAt: performance.now(),
    channelResults: annotateStyleSampleOutcome(channelResults, budget.droppedCards, chapterScenes.error),
    budget,
    wave: wave.diagnostics,
    trimReasons,
    writeProfile,
  });

  /**
   * 通道超时/失败必须显式告警（批次 2）：此前只在 channelStats 里静默记一条 status，
   * 写手拿到的上下文悄悄变薄，作者与模型都无从察觉。逐条汇总成人话放进 diagnostics.warnings，
   * 沿召回包一路透传到 write.preflight / pipeline.write 的结果里。
   */
  const diagnostics = {
    ...diagnosticsBase,
    warnings: [...diagnosticsBase.warnings, ...channelFailureWarnings(channelResults)],
  };

  // 休眠伏笔提醒轮转：写章召回里真正装进包的提醒卡，记下「第 N 章提醒过」，下一章起轮到别的伏笔。
  // 只记写章（write_chapter），诊断 / 审计 / 改稿 / 只读预览的召回不推动轮转；轮转只看本章之前的记录，同章重跑结果不变。
  const shouldPersist = input.persistRetrievalLog !== false;
  if (shouldPersist && parsed.purpose === "write_chapter" && currentChapter !== undefined) {
    const remindedIds = budget.cards
      .filter((item) => item.card.channel === "hooks" && item.card.tags.includes(DORMANT_HOOK_TAG))
      .map((item) => item.card.sourceId);
    if (remindedIds.length > 0) recordHookReminders(input.storage, parsed.bookId, currentChapter, remindedIds);
  }

  if (shouldPersist) {
    persistNarrativeRetrievalLog(input.storage, {
      id: input.retrievalLogId ?? `narrative-retrieval:${parsed.bookId}:${crypto.randomUUID()}`,
      bookId: parsed.bookId,
      chapterNumber: currentChapter,
      purpose: parsed.purpose,
      diagnostics,
    });
  }

  return NarrativeContextPackageSchema.parse({
    bookId: parsed.bookId,
    chapterNumber: currentChapter,
    purpose: parsed.purpose,
    cards: budget.cards.map((item) => item.card),
    sections,
    writingContext,
    diagnostics,
    writeProfile,
  });
}
