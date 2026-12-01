import { chatCompletion, type LLMClient } from "@vivy1024/novelfork-core";

import { modelJsonFailureAdvice, parseModelJson, type ModelJsonFailureReason } from "../model-output/lenient-json.js";
import { NarrativeEventTierSchema, NarrativeEventTypeSchema, NarrativeStoryDecisionSchema } from "./types.js";
import type { NarrativeEventDraft } from "./settlement-risk-gate.js";
import { parseCausedBy } from "./causal-resolve.js";
import { formatEntityDictionaryForPrompt, resolveEntity, type EntityDictionary } from "./entity-dictionary.js";
import {
  collectChapterMentions,
  parseMentionedEntityNames,
  type ChapterMention,
} from "./chapter-mention.js";
import { parseStoryTimeAnchorDrafts, type StoryTimeAnchorDraft } from "./story-time.js";

/** 当前台账中的一条 open fact，注入抽取 prompt 让 LLM 感知已有状态，只抽增量。 */
export type CurrentLedgerFactSnapshot = Readonly<{
  category: string;
  subject: string;
  predicate: string;
  object: string;
}>;

/** 实体字典的传输形态（handler 层构建后传入，extractor 只读）。 */
export type EntityDictionaryInput = EntityDictionary;

/**
 * 伏笔台账里一条未回收伏笔（来自经纬 foreshadowing 条目的派生阶段）。
 * key 是伏笔的展示名：抽取时后续事件（progressed/triggered/resolved）的 subject 必须原样写它，
 * 结算才能把事件挂回同一条伏笔，而不是每章各起一个名字、台账越记越碎。
 */
export type OpenForeshadowSnapshot = Readonly<{
  key: string;
  /** 经纬条目 id；提供时按 key 命中的事件直接回填 subjectEntryId。 */
  entryId?: string;
  phase: "planted" | "reinforced" | "triggered" | "unknown";
  setupChapter?: number;
  triggerCondition?: string;
}>;

export type ChapterEventExtractorInput = Readonly<{
  bookId: string;
  chapterNumber: number;
  title?: string;
  content: string;
  /** 当前叙事记忆台账的 open fact 快照；用于让 LLM 只抽取相对已有状态的增量变化。 */
  currentLedger?: readonly CurrentLedgerFactSnapshot[];
  /**
   * 经纬实体字典（身份链）。提供时：
   * 1. prompt 注入官方实体名单约束 LLM 用名；
   * 2. 抽取结果对 subject/object 归一化为 canonical 名并回填 entryId。
   * 缺省时行为与旧版一致（不做注入与归一化）。
   */
  entityDictionary?: EntityDictionaryInput;
  /**
   * 本书未回收伏笔（伏笔台账）。提供时：prompt 单列清单并要求后续事件用其中的 key；
   * 抽取结果里对不上任何已知伏笔、也不是本批新埋的后续事件会告警。缺省时不做这层校验。
   */
  openForeshadows?: readonly OpenForeshadowSnapshot[];
  llmExtractor?: (input: Readonly<{ bookId: string; chapterNumber: number; title?: string; content: string; currentLedger?: readonly CurrentLedgerFactSnapshot[]; entityDictionary?: EntityDictionaryInput; openForeshadows?: readonly OpenForeshadowSnapshot[] }>) => Promise<unknown>;
}>;

export type ChapterEventExtractionResult = Readonly<{
  drafts: readonly NarrativeEventDraft[];
  deduped: number;
  warnings: readonly string[];
  /** 本章全量出场，供共现图使用；与增量事件分列。 */
  mentionedEntities: readonly ChapterMention[];
  /** 本章故事内时间锚（证据须是正文原文）；旧抽取器不给时为空数组。 */
  timeAnchors: readonly StoryTimeAnchorDraft[];
}>;

function extractJsonArray(text: string): unknown[] {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu)?.[1]?.trim();
  const raw = fenced ?? text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
  if (!raw || !raw.startsWith("[")) return [];
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? parsed : [];
}

export function parseLLMNarrativeEventDrafts(content: string): readonly unknown[] {
  try {
    return extractJsonArray(content);
  } catch {
    return [];
  }
}

export interface ParsedChapterExtraction {
  readonly events: readonly unknown[];
  readonly mentionedEntities: readonly string[];
  /** 原样透传，校验在 extractNarrativeEventsFromChapter 里做（要对正文核证据）。 */
  readonly timeAnchors?: readonly unknown[];
}

function toParsedExtraction(parsed: unknown): ParsedChapterExtraction {
  if (Array.isArray(parsed)) return { events: parsed, mentionedEntities: [] };
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const events = Array.isArray(record.events) ? record.events : [];
    return {
      events,
      mentionedEntities: parseMentionedEntityNames(record.mentionedEntities),
      ...(Array.isArray(record.timeAnchors) ? { timeAnchors: record.timeAnchors } : {}),
    };
  }
  return { events: [], mentionedEntities: [] };
}

/**
 * 模型输出解析失败（截断、没有 JSON、JSON 无效）。
 *
 * 必须抛出而不是返回空结果：空结果会被当成「本章没有变化」写进结算台账，
 * 同一正文之后被幂等跳过，漏抽就再也补不回来（2026-09-30 真模型基准：9 章里 8 章如此）。
 */
export class ChapterExtractionParseError extends Error {
  readonly reason: ModelJsonFailureReason;
  constructor(reason: ModelJsonFailureReason, message: string) {
    super(message);
    this.name = "ChapterExtractionParseError";
    this.reason = reason;
  }
  get advice(): string {
    if (this.reason === "truncated") return EXTRACTOR_TRUNCATION_ADVICE;
    return modelJsonFailureAdvice(this.reason);
  }
}

/** 抽取被截断时给作者的建议：说清上限、为何会截断、按什么顺序处理。 */
export const EXTRACTOR_TRUNCATION_ADVICE = "这一章的记忆抽取写到输出上限（约 24000 token）被截断了，JSON 没写完，所以一条也没有记。"
  + "思考型模型的推理也占这个额度，长章、群像章更容易撞线。先重试一次；仍截断时换用不带长推理的模型或输出上限更大的模型结算这一章，"
  + "或把这一章拆成两章后分别结算。";

/** 解析抽取输出；失败时抛 ChapterExtractionParseError。兼容旧数组与新对象 `{ events, mentionedEntities }`。 */
export function parseChapterExtractionOrThrow(content: string, options: { readonly outputTruncated?: boolean } = {}): ParsedChapterExtraction {
  const parsed = parseModelJson(content, options.outputTruncated ? { outputTruncated: true } : {});
  if (!parsed.ok) throw new ChapterExtractionParseError(parsed.reason, parsed.message);
  if (!Array.isArray(parsed.value) && (!parsed.value || typeof parsed.value !== "object" || !Array.isArray((parsed.value as Record<string, unknown>).events))) {
    throw new ChapterExtractionParseError("invalid", "模型输出缺少 events 数组，无法确认本章是否真的没有叙事变化。");
  }
  return toParsedExtraction(parsed.value);
}

/** 宽松版本：解析失败时返回空结果。只用于不影响结算台账的读取场景。 */
export function parseLLMChapterExtraction(content: string): ParsedChapterExtraction {
  const parsed = parseModelJson(content);
  return parsed.ok ? toParsedExtraction(parsed.value) : { events: [], mentionedEntities: [] };
}

function unpackExtractorPayload(payload: unknown): ParsedChapterExtraction {
  return toParsedExtraction(payload);
}

/** 受控状态谓词在 prompt 里的写法：只记录跨章持续生效的状态，不记一次性瞬时情绪或微表情。 */
const CANONICAL_STATE_PREDICATE_PROMPT = [
  "所在（地点）",
  "境界（修为 / 等级）",
  "生死",
  "去向",
  "所属（门派 / 势力 / 阵营）",
  "身份（职位 / 头衔）",
  "伤势（跨章未愈的持久伤病）",
  "持有（关键物品 / 证据 / 资产；失去写 失去）",
  "已知（掌握的关键秘密或情报）",
  "与某人的关系（谓词写「与X的关系」）",
  "对某人的态度（谓词写「对X的态度」）",
].join("、");

const EXTRACTOR_SYSTEM_PROMPT = [
  "你是网文小说叙事记忆结算器。只从用户提供的正式章节正文中抽取「跨章持续生效的净变化」，严禁事无巨细记流水账。",
  "返回严格 JSON 对象，不要输出解释。字段：",
  "1. events：数组（每章精选最重要的 ≤8 条净变化，宁缺毋滥）。每项字段 eventType, subject, predicate, object, evidenceText, confidence, source, causedBy, tier, storyDecision。",
  "2. mentionedEntities：字符串数组。本章出场的全部实体（人物/地点/势力/物品），含未发生状态变化的配角。这一项要全量，与增量事件无关。",
  "3. timeAnchors：数组，本章正文里的故事内时间说法（没有就给空数组）。每项字段 kind, expression, evidenceText, confidence，按 kind 补充：",
  "   absolute=历法时间（「天元三年春」「腊月初八」），补 calendar: { era?, year?, season?(春/夏/秋/冬), month?, day? }，只填正文写明的部分；",
  "   relative=相对上文过了多久（「三天后」「次日」「半月过去」「十年后」），补 offsetDays（天数，月按 30、年按 360 算）；",
  "   simultaneous=与上一章同时（「与此同时」「同一时刻」），不补字段；",
  "   deadline=约定在未来某时发生的事（「三日后决战」「下月十五开榜」），补 offsetDays（距本章此刻还有几天）与 event（约定的事，几个字）；",
  "   age=人物年龄（「十六岁的韩立」），补 subject（人名，优先用官方实体名单）与 age（数字）。",
  "   expression 写正文里的时间说法原样；evidenceText 必须是正文原文短摘录。回忆、梦境、他人转述里的时间不算，不要输出。按正文先后排列。",
  "【严禁抽取的低价值噪音】以下内容一律不要输出进 events：① 瞬间情绪、微表情、语气波动（如「震惊」「面无血色」「愤怒」「冷笑」）；② 不改变持久状态的一次性动作/打斗回合（如「扑救」「挥手」「瞪眼」）；③ 静态世界观/背景/人物履历复述（这些属于经纬，不是本章新变化）；④ 与当前台账一致、本章未改变的状态。",
  "【只抽跨章净变化】只记录写下一章必须知道的事实：位置移动、持久伤势/境界/身份/所属变更、获得或失去关键物品/证据/债务、公开关系或立场实质转变、人物新得知的重要秘密、伏笔的新埋/推进/触发/回收、以及章末留给下一章必须立刻承接的突发危局或承诺。",
  "eventType 只能是 character_state_changed, relationship_changed, location_changed, hook_planted, hook_progressed, hook_triggered, hook_resolved, world_fact_introduced, timeline_advanced。",
  "evidenceText 必须是章节正文中的原文短摘录，source 固定为 settle。没有证据就不要输出该事件。",
  "tier 分档：plot=改变故事走向的主线节点；state=跨章持续的状态/关系/位置/物品/伤势/境界；transient=只影响本场的瞬时反应，一般不要输出。",
  "storyDecision 可选，只在本章正文确实写出时标：turning-point 主线转折 / death 人物死亡 / identity-reveal 身份揭晓 / allegiance-flip 阵营反转；其余省略。",
  "causedBy 是可选字符串数组：只填本章或台账里真正导致本事件的前驱。可用同批 events 的 0 起始序号、subject，或 subject|predicate。对不上就省略，禁止猜测。",
  "若用户消息提供了「官方实体名单」：subject、object 与 mentionedEntities 必须优先使用名单中的名字或其列出的称呼；名单中没有的新实体才使用正文原名称。",
  "不要写入静态 Lore/canon；只提出 NarrativeEvent 草案。",
  "若提供了「当前叙事记忆台账」，events 只抽取相对台账发生变化或新增的状态；与台账一致、本章未改变的内容不要重复输出。mentionedEntities 不受此限制。",
  "对人物状态类变化，subject+predicate 标识状态槽位，object 是本章后的新值；同一槽位的新值会由系统自动作废旧值，你只需给出新值。",
  `状态谓词用受控写法，不加「本章 / 当前 / 主要」等修饰，不换同义词：${CANONICAL_STATE_PREDICATE_PROMPT}。其余状态才用简短名词作谓词。`,
  "生死 object 只写 存活 / 死亡 / 复活 之一；去向 object 只写 离场 / 回归 之一（人物离开或重新回到故事舞台）；所在 用 location_changed，object 写地点名（优先用官方实体名单里的地点名）。回忆、梦境、传闻里的人物不算本章状态变化，不要输出。",
  "台账里某实体已有同一属性时是更新：沿用台账里的 predicate 原样写，只换 object；台账没有的属性才新增。",
  "对关系变化（relationship_changed）：subject 与 object 都只写一方的名字（人物或势力，优先用官方实体名单里的名字），predicate 写两人之间的关系或变化，如「救下」「结为师徒」「反目」「暗中提防」。object 不要写描述句，经过与细节放进 evidenceText。一件事牵涉多人时拆成多条，每条一对。",
  "对伏笔：本章新埋用 hook_planted；已有伏笔被提及/推进但触发条件尚未满足用 hook_progressed；触发条件已出现、该兑现但尚未兑现用 hook_triggered（object 写触发条件）；被揭晓/回收用 hook_resolved。同一条伏笔的后续事件 causedBy 必须指向它更早的 planted/progressed/triggered。",
  "伏笔的 subject 就是它的 key：若用户消息提供了「本书未回收伏笔」，推进/触发/回收其中某条时 subject 必须原样写清单里的伏笔名，不要换说法；本章新埋的伏笔起一个简短、以后能沿用的名字作 subject。清单里的伏笔本章没有动静就不要输出。",
].join("\n");

function formatCurrentLedger(ledger: readonly CurrentLedgerFactSnapshot[]): string {
  if (ledger.length === 0) return "（空）";
  return ledger
    .map((fact) => `- [${fact.category}] ${fact.subject} / ${fact.predicate} / ${fact.object}`)
    .join("\n");
}

const FORESHADOW_PHASE_LABEL: Record<OpenForeshadowSnapshot["phase"], string> = {
  planted: "已埋设",
  reinforced: "推进中",
  triggered: "已触发",
  unknown: "状态未知",
};

function formatOpenForeshadows(foreshadows: readonly OpenForeshadowSnapshot[]): string {
  return foreshadows
    .map((item) => {
      const facts = [FORESHADOW_PHASE_LABEL[item.phase]];
      if (item.setupChapter !== undefined) facts.push(`第${item.setupChapter}章埋`);
      const head = facts.join("，");
      return item.triggerCondition
        ? `- ${item.key}（${head}；触发条件：${item.triggerCondition}）`
        : `- ${item.key}（${head}）`;
    })
    .join("\n");
}

function buildExtractorUserPrompt(input: ChapterEventExtractorInput): string {
  const ledgerBlock = input.currentLedger
    ? `\n\n当前叙事记忆台账（已知的最新状态，仅供判断增量，不要复述）：\n${formatCurrentLedger(input.currentLedger)}`
    : "";
  const entityBlock = formatEntityDictionaryForPrompt(input.entityDictionary)
    ? `\n\n${formatEntityDictionaryForPrompt(input.entityDictionary)}`
    : "";
  const foreshadowBlock = input.openForeshadows && input.openForeshadows.length > 0
    ? `\n\n本书未回收伏笔（推进/触发/回收时 subject 原样写下列伏笔名）：\n${formatOpenForeshadows(input.openForeshadows)}`
    : "";
  return `chapterNumber: ${input.chapterNumber}\ntitle: ${input.title ?? ""}${entityBlock}${foreshadowBlock}${ledgerBlock}\n\n正式章节正文：\n${input.content.slice(0, 20_000)}`;
}

/**
 * 抽取输出上限（与文风蒸馏 STYLE_DISTILLATION_BATCH_MAX_TOKENS 同一估算方法）。
 *
 * JSON 体量：一章 10–30 条事件，每条 8 个字段，evidenceText 为 10–60 字原文摘录，
 * subject / predicate / object 合计约 10–30 字，加字段名与引号约 120 字符，单条约 180–260 字符；
 * 30 条约 5.4–7.8 千字符，加 mentionedEntities 全量出场（20–60 个名字，约 0.3–1 千字符），
 * 合计约 6–9 千字符，中文按 1–1.5 token/字计约 6–12 千 token（长章、群像章取上沿）。
 *
 * 思考型模型的推理 token 也计入输出上限：2026-10 导入复验里思考型模型 4 章有 2 章在 8000 截断
 * （推理把额度吃掉一大半，JSON 没写完）。给推理预留约 8–12 千 token，总上限取 24000。
 * Runtime 会按模型卡声明的输出上限再收紧，声明了更低上限的模型不会因此被拒。
 * 2000 时 claude 在 9 章里有 7 章被截断（2026-09-30 真模型基准）。
 */
export const EXTRACTOR_MAX_TOKENS = 24_000;

/** 输出 token 达到上限的这个比例即视为被截断（宿主不报 outputTruncated 时的兜底判定，同文风蒸馏）。 */
export const EXTRACTOR_TRUNCATION_USAGE_RATIO = 0.98;

/** 宿主报截断，或输出 token 用到上限的 98% 以上，都按截断处理。 */
export function isExtractorOutputTruncated(
  response: { readonly outputTruncated?: boolean; readonly usage?: { readonly completionTokens?: number } },
  maxTokens: number = EXTRACTOR_MAX_TOKENS,
): boolean {
  if (response.outputTruncated === true) return true;
  const used = response.usage?.completionTokens;
  return typeof used === "number" && Number.isFinite(used) && used >= maxTokens * EXTRACTOR_TRUNCATION_USAGE_RATIO;
}

export function createLLMChapterEventExtractor(client: LLMClient, model: string): NonNullable<ChapterEventExtractorInput["llmExtractor"]> {
  return async (input) => {
    const response = await chatCompletion(client, model, [
      { role: "system", content: EXTRACTOR_SYSTEM_PROMPT },
      { role: "user", content: buildExtractorUserPrompt(input) },
    ], { temperature: 0.1, maxTokens: EXTRACTOR_MAX_TOKENS });
    return parseChapterExtractionOrThrow(response.content, isExtractorOutputTruncated({ usage: response.usage }) ? { outputTruncated: true } : {});
  };
}

/**
 * 基于 Runtime host 的 generateText 能力构造抽取器。
 * 管线/handler 层没有 LLMClient，只有 ToolExecutionContext.generateText；
 * 用它接线，避免在 handler 层引入具体 provider 依赖。
 */
export function createRuntimeChapterEventExtractor(
  generateText: (request: {
    messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }) => Promise<{ text: string; outputTruncated?: boolean; usage?: { completionTokens?: number } }>,
): NonNullable<ChapterEventExtractorInput["llmExtractor"]> {
  return async (input) => {
    const response = await generateText({
      messages: [
        { role: "system", content: EXTRACTOR_SYSTEM_PROMPT },
        { role: "user", content: buildExtractorUserPrompt(input) },
      ],
      temperature: 0.1,
      maxTokens: EXTRACTOR_MAX_TOKENS,
    });
    return parseChapterExtractionOrThrow(response.text, isExtractorOutputTruncated(response) ? { outputTruncated: true } : {});
  };
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function confidence(value: unknown, fallback = 0.82): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function parseUnknownDraft(raw: unknown): NarrativeEventDraft | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const eventType = normalizeText(record.eventType);
  const parsedType = NarrativeEventTypeSchema.safeParse(eventType);
  if (!parsedType.success) return null;
  if (record.source !== "settle") return null;
  const causedBy = parseCausedBy(record.causedBy);
  // 分档与故事决策是可选增强字段：非法值只丢该字段，不丢事件。
  const tier = NarrativeEventTierSchema.safeParse(normalizeText(record.tier));
  const storyDecision = NarrativeStoryDecisionSchema.safeParse(normalizeText(record.storyDecision));
  return {
    eventType: parsedType.data,
    subject: normalizeText(record.subject),
    predicate: normalizeText(record.predicate),
    object: normalizeText(record.object),
    evidenceText: normalizeText(record.evidenceText),
    confidence: confidence(record.confidence),
    source: "settle",
    ...(causedBy.length > 0 ? { causedBy } : {}),
    ...(tier.success ? { tier: tier.data } : {}),
    ...(storyDecision.success ? { storyDecision: storyDecision.data } : {}),
  };
}

function isValidDraft(draft: NarrativeEventDraft, chapterContent: string): boolean {
  if (!draft.subject.trim() || !draft.predicate.trim() || !draft.object.trim() || !draft.evidenceText.trim() || draft.source !== "settle") return false;
  return chapterContent.includes(draft.evidenceText.trim());
}

function keyOf(draft: NarrativeEventDraft): string {
  return [draft.eventType, draft.subject, draft.predicate, draft.object].map((part) => part.trim()).join("\u0000");
}

function dedupeDrafts(drafts: readonly NarrativeEventDraft[]): { drafts: NarrativeEventDraft[]; deduped: number } {
  const seen = new Set<string>();
  const result: NarrativeEventDraft[] = [];
  let deduped = 0;
  for (const draft of drafts) {
    const key = keyOf(draft);
    if (seen.has(key)) {
      deduped += 1;
      continue;
    }
    seen.add(key);
    result.push(draft);
  }
  return { drafts: result, deduped };
}

/**
 * 关系事件的对方应是一个名字（关系图按名字连线）。已对上实体字典的一定是名字；
 * 对不上时，过长或带句读、括注的多半是模型写成了描述句，只告警、不丢弃——
 * 关系事件本来就进待审，由作者改成人名或驳回。
 */
function relationObjectIsNotAName(draft: NarrativeEventDraft): boolean {
  if (draft.eventType !== "relationship_changed" || draft.objectEntryId) return false;
  const object = draft.object.trim();
  return object.length > 16 || /[。！？；，：:,;（）()『』「」]/u.test(object);
}

/**
 * 身份链归一化：subject/object 命中实体字典时改写为 canonical 名并回填 entryId。
 * 未命中保持原文——新登场实体、非实体的状态值（"兴奋""重伤"）都不强行映射。
 * relationship_changed / location_changed 的 object 端同样是实体，一并处理。
 */
function normalizeDraftEntities(draft: NarrativeEventDraft, dictionary: EntityDictionary | undefined): NarrativeEventDraft {
  if (!dictionary || dictionary.entries.length === 0) return draft;
  const subjectHit = resolveEntity(dictionary, draft.subject);
  const objectHit = resolveEntity(dictionary, draft.object);
  return {
    ...draft,
    ...(subjectHit ? { subject: subjectHit.entry.canonicalName, subjectEntryId: subjectHit.entry.entryId } : {}),
    ...(objectHit ? { object: objectHit.entry.canonicalName, objectEntryId: objectHit.entry.entryId } : {}),
  };
}

/**
 * 从章节正文抽取叙事事件草案。
 *
 * 抽取只走 LLM：没有可用的 llmExtractor 或 LLM 调用失败时直接抛错，由上层把
 * 结算表达为失败（agent 重试工具调用），绝不静默降级为规则兜底 —— 兜底会以
 * 「抽到 0 条 / 抽偏」的假成功写进结算台账，下回同章幂等跳过，漏抽就再也补不回来。
 */
const FOLLOW_UP_HOOK_TYPES = new Set(["hook_progressed", "hook_triggered", "hook_resolved"]);

function foreshadowKey(value: string): string {
  return value.replace(/\s+/gu, "").toLowerCase();
}

/**
 * 伏笔台账的 key 校验：推进/触发/回收事件的 subject 应是某条未回收伏笔的名字，或本批刚埋的伏笔。
 * - 命中清单：改写为清单里的原名，并在还没挂上条目时回填 entryId；
 * - 都对不上：保留草案（可能是作者没录进经纬的旧伏笔），但告警——否则这条进展挂不到任何伏笔上，
 *   伏笔看板和休眠提醒都看不见它。
 * 未提供清单（旧调用方）时原样返回。
 */
function linkForeshadowKeys(
  drafts: readonly NarrativeEventDraft[],
  openForeshadows: readonly OpenForeshadowSnapshot[] | undefined,
  warnings: string[],
): NarrativeEventDraft[] {
  if (!openForeshadows) return [...drafts];
  const known = new Map(openForeshadows.map((item) => [foreshadowKey(item.key), item]));
  const plantedThisBatch = new Set(
    drafts.filter((draft) => draft.eventType === "hook_planted").map((draft) => foreshadowKey(draft.subject)),
  );
  return drafts.map((draft) => {
    if (!FOLLOW_UP_HOOK_TYPES.has(draft.eventType)) return draft;
    const key = foreshadowKey(draft.subject);
    const hit = known.get(key);
    if (hit) {
      return {
        ...draft,
        subject: hit.key,
        ...(hit.entryId && !draft.subjectEntryId ? { subjectEntryId: hit.entryId } : {}),
      };
    }
    if (!plantedThisBatch.has(key) && !draft.subjectEntryId) {
      warnings.push(`伏笔事件「${draft.subject}」（${draft.eventType}）对不上本书任何未回收伏笔，也不是本章新埋的；它挂不到伏笔看板上。审核时可改成已有伏笔的名字，或先在经纬里建这条伏笔。`);
    }
    return draft;
  });
}
export async function extractNarrativeEventsFromChapter(input: ChapterEventExtractorInput): Promise<ChapterEventExtractionResult> {
  if (!input.llmExtractor) {
    throw new Error("当前会话没有可用的 LLM 抽取器（generateText 缺失），无法抽取叙事事件。");
  }

  const warnings: string[] = [];
  const rawDrafts: NarrativeEventDraft[] = [];

  const llmPayload = unpackExtractorPayload(await input.llmExtractor({
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    title: input.title,
    content: input.content,
    currentLedger: input.currentLedger,
    entityDictionary: input.entityDictionary,
    ...(input.openForeshadows ? { openForeshadows: input.openForeshadows } : {}),
    }));
  for (const raw of llmPayload.events) {
    const draft = parseUnknownDraft(raw);
    if (draft) rawDrafts.push(draft);
    else warnings.push("丢弃无效事件草案：schema 不匹配。");
  }

  const validDrafts: NarrativeEventDraft[] = [];
  for (const draft of rawDrafts) {
    if (isValidDraft(draft, input.content)) {
      const normalized = normalizeDraftEntities(draft, input.entityDictionary);
      validDrafts.push(normalized);
      if (relationObjectIsNotAName(normalized)) {
        warnings.push(`关系事件「${normalized.subject} / ${normalized.predicate}」的对方写成了描述「${normalized.object.slice(0, 30)}」，不是名字，人物关系图连不上这条线；审核时可把对方改成人物名。`);
      }
    } else {
      warnings.push("丢弃无效事件草案：缺少 subject/predicate/object/evidenceText，或 evidenceText 不是正文原文摘录。");
    }
  }

  const deduped = dedupeDrafts(linkForeshadowKeys(validDrafts, input.openForeshadows, warnings));
  const timeAnchors = parseStoryTimeAnchorDrafts(llmPayload.timeAnchors ?? [], input.content, warnings);
  const mentionedEntities = collectChapterMentions({
    content: input.content,
    dictionary: input.entityDictionary,
    eventNames: deduped.drafts.flatMap((draft) => [draft.subject, draft.object]),
    llmNames: llmPayload.mentionedEntities,
  });
  return { drafts: deduped.drafts, deduped: deduped.deduped, warnings, mentionedEntities, timeAnchors };
}
