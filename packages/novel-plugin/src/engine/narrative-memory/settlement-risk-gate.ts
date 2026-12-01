import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import type { NarrativeEvent, NarrativeEventRiskLevel, NarrativeEventTier, NarrativeEventType, NarrativeStoryDecision } from "./types.js";

export type ChapterSettlementInput = Readonly<{
  bookId: string;
  chapterId?: string;
  chapterNumber: number;
  title?: string;
  content: string;
  confirmedAt?: string;
  /** 乐观锁：与当前 book.state_revision 不一致时拒绝提交并整体回滚。 */
  expectedStateRevision?: number;
  /**
   * 正文未变时强制重新结算（P5 幂等的逃生口）。
   * 上一次抽取漏抽/抽错时用它重跑；默认 false，即同章同内容会被幂等跳过。
   */
  force?: boolean;
}>;

export type NarrativeEventDraft = Readonly<{
  eventType: NarrativeEventType;
  subject: string;
  predicate: string;
  object: string;
  evidenceText: string;
  confidence: number;
  riskLevel?: NarrativeEventRiskLevel;
  source: "settle";
  /**
   * 实体身份链：subject/object 命中经纬实体字典时回填的条目 id。
   * 未命中（新实体/非实体宾语）时缺省；写入 narrative_event 时透传落库。
   */
  subjectEntryId?: string;
  objectEntryId?: string;
  /** LLM 给出的前驱引用（序号 / 事件 id / subject），结算时解析成事件 id。 */
  causedBy?: readonly string[];
  /** 重要性分档；缺省视为 state。transient 不进事实台账。 */
  tier?: NarrativeEventTier;
  /** 故事决策标记：事实照记，另生成 storyDecisionNotices 问作者。 */
  storyDecision?: NarrativeStoryDecision;
}>;

/**
 * 故事走向提示：正文写出了主线转折 / 人物死亡 / 身份揭晓 / 阵营反转。
 * 事件照常作为事实生效（正文已写出），只提醒叙述者用 AskUserQuestion 跟作者确认走向，不阻断。
 */
export type StoryDecisionNotice = Readonly<{
  kind: NarrativeStoryDecision;
  subject: string;
  summary: string;
  evidenceText: string;
  chapterNumber: number;
}>;

/**
 * 伏笔建议：章后结算从正文里抽到的新埋伏笔（本书尚未登记）或伏笔回收。
 * 伏笔的埋设与回收属于故事决策，由作者决定：结算不入库，只随本次结果返回，
 * 叙述者用 AskUserQuestion 问作者后再登记。
 */
export type ForeshadowSuggestion = Readonly<{
  kind: "plant" | "payoff";
  name: string;
  chapterNumber: number;
  evidenceText: string;
  description?: string;
  /** payoff 且命中已登记伏笔时的经纬条目 id。 */
  entryId?: string;
}>;

export type SettlementRiskDecision = Readonly<{
  decision: "auto_apply" | "pending" | "reject";
  riskLevel: NarrativeEventRiskLevel;
  reason: string;
}>;

/**
 * 结算被跳过的原因。
 *
 * `already-settled` 是 P5 幂等的正常结果，不是错误：同一章 + 正文未变的重复结算
 * （agent 重试、管线发起后又手动补一次、settle_range 扫到已结算章）都收敛到它。
 * 其余两个是既有的配置/空正文跳过原因。
 */
export type ChapterSettlementSkipReason = "already-settled" | "settlement-disabled" | "empty-content" | "extraction-disabled";

/**
 * 本次结算与幂等台账的关系，供面板与 agent 判断「这次到底做了什么」。
 * - first: 该章首次结算
 * - resettled: 正文已改写（或被 force 要求），重新抽取
 * - skipped-duplicate: 同章同内容，本次未写入任何东西
 */
export type ChapterSettlementIdempotencyOutcome = "first" | "resettled" | "skipped-duplicate";

export type ChapterSettlementIdempotency = Readonly<{
  outcome: ChapterSettlementIdempotencyOutcome;
  /** 本次正文的内容指纹；幂等键是 (bookId, chapterNumber, contentFingerprint)。 */
  contentFingerprint: string;
  /** 该章累计结算次数（含本次）。 */
  settlementCount: number;
  /** 上一次结算时间（首次结算时无）。 */
  previouslySettledAt?: string;
  /** outcome=resettled 时，上一次结算所依据的正文指纹。 */
  previousContentFingerprint?: string;
  /** outcome=resettled 且由 force 触发（正文本身没变）时为 true。 */
  forced?: boolean;
  /** outcome=resettled 的非改写原因：ledger-orphaned = 上次结算产出的事件已被删光，台账失效。 */
  reason?: "ledger-orphaned";
  /** outcome=resettled 时，被保护而未再次归约的、作者已裁决事件数。 */
  authorDecidedPreserved?: number;
}>;

export type ChapterSettlementResult = Readonly<{
  status: "skipped" | "completed" | "failed";
  bookId: string;
  chapterId?: string;
  chapterNumber: number;
  extracted: number;
  autoApplied: number;
  pending: number;
  highRiskPending: number;
  warnings: readonly string[];
  events: readonly NarrativeEvent[];
  /** status=skipped 时的机器可读原因；只用于去重与分流，展示一律读 explanation。 */
  skipReason?: ChapterSettlementSkipReason;
  /** status=failed 时的机器可读错误码；用于让 agent 重试工具调用。 */
  error?: string;
  /** 跳过/重结算/失败的人话解释（发生了什么 / 为什么要看 / 建议怎么做）。 */
  explanation?: DiagnosticExplanation;
  /** 本次结算与幂等台账的关系；skipped-duplicate 时说明「已结算过，本次跳过」。 */
  idempotency?: ChapterSettlementIdempotency;
  /** 书级状态版本；completed 时返回提交后的 revision。 */
  stateRevision?: number;
  /** 本次 ChapterStateDelta 内容指纹。 */
  stateFingerprint?: string;
  /**
   * 结算后的场景校验（死亡后行动 / 地点跳变）。只提示，不拦写作；检测失败时缺省。
   * found 是未被作者忽略的条数，summary 是一行摘要，详情在叙事体检面板。
   */
  sceneCheck?: Readonly<{ found: number; ignored: number; summary: string }>;
  /** 结算后的世界地图空间连续性体检摘要（收口双写后只读投影）。 */
  spatialCheck?: Readonly<{ found: number; summary: string }>;
  /** 交作者决定的伏笔建议（新埋 / 回收），未入库；没有时缺省。 */
  suggestedForeshadows?: readonly ForeshadowSuggestion[];
  /** 本章是否已进入收敛期或终局（由 foreshadow-phase 按节奏档案的 convergenceRatio / finaleWords 判定），供伏笔建议措辞用。 */
  convergencePhase?: boolean;
  /** 本章故事走向变化（已作为事实生效），供叙述者问作者；作者否决过的不再列出。没有时缺省。 */
  storyDecisionNotices?: readonly StoryDecisionNotice[];
}>;

const REQUIRED_FIELDS: readonly (keyof Pick<NarrativeEventDraft, "subject" | "predicate" | "object" | "evidenceText">)[] = ["subject", "predicate", "object", "evidenceText"];

const HIGH_RISK_TERMS = [
  "死亡",
  "身亡",
  "牺牲",
  "背叛",
  "反叛",
  "决裂",
  "重大关系翻转",
  "世界规则",
  "规则改变",
  "规则变更",
  "核心伏笔回收",
  "核心伏笔兑现",
  "时间线冲突",
  "canon",
  "rules",
] as const;

function textOf(draft: NarrativeEventDraft): string {
  return [draft.subject, draft.predicate, draft.object, draft.evidenceText].join("\n");
}

function hasHighRiskTerm(draft: NarrativeEventDraft): boolean {
  const text = textOf(draft).toLowerCase();
  return HIGH_RISK_TERMS.some((term) => text.includes(term.toLowerCase()));
}

function isLowRiskEventType(eventType: NarrativeEventType): boolean {
  return eventType === "location_changed"
    || eventType === "hook_planted"
    || eventType === "hook_progressed"
    || eventType === "hook_triggered"
    || eventType === "timeline_advanced";
}

export type SettlementRiskOptions = Readonly<{
  minConfidence?: number;
  autoApplyLowRisk?: boolean;
  autoApplyMediumRisk?: boolean;
  highRiskAlwaysPending?: boolean;
}>;

export function decideSettlementRisk(
  draft: NarrativeEventDraft,
  options: SettlementRiskOptions = {},
): SettlementRiskDecision {
  const minConfidence = options.minConfidence ?? 0.75;
  const autoApplyLowRisk = options.autoApplyLowRisk ?? true;
  const autoApplyMediumRisk = options.autoApplyMediumRisk ?? true;
  const highRiskAlwaysPending = options.highRiskAlwaysPending ?? false;

  for (const field of REQUIRED_FIELDS) {
    if (!draft[field]?.trim()) {
      return { decision: "reject", riskLevel: "high", reason: `缺少必填字段 ${field}，不得进入结算落库。` };
    }
  }

  if (draft.source !== "settle") {
    return { decision: "reject", riskLevel: "high", reason: "Chapter Settlement 只接受 source=settle 的事件草案。" };
  }

  if (draft.confidence < 0 || draft.confidence > 1 || !Number.isFinite(draft.confidence)) {
    return { decision: "reject", riskLevel: "high", reason: "confidence 必须是 0 到 1 之间的数字。" };
  }

  const highRisk = draft.eventType === "world_fact_introduced" || hasHighRiskTerm(draft);
  // 产品决策：AI 写入直接生效，不再默认把高风险事件扣成待审；作者拿不准时由 AI 在对话里问。
  // highRiskAlwaysPending 仅作为本书显式配置保留（默认 false）。
  if (highRiskAlwaysPending && highRisk) {
    return { decision: "pending", riskLevel: "high", reason: "高风险事件：本书配置要求高风险事件先进待确认，不阻断后续写作。" };
  }

  if (draft.confidence < minConfidence) {
    return {
      decision: "pending",
      riskLevel: "medium",
      reason: `置信度不足 ${minConfidence}，暂不自动沉淀，进入历史待审。`,
    };
  }

  const low = isLowRiskEventType(draft.eventType);
  const riskLevel: NarrativeEventRiskLevel = low ? "low" : "medium";

  if (low && !autoApplyLowRisk) {
    return { decision: "pending", riskLevel: "low", reason: "配置关闭了低风险自动应用，事件进入待审。" };
  }
  if (!low && !autoApplyMediumRisk) {
    return { decision: "pending", riskLevel: "medium", reason: "配置关闭了中风险自动应用，事件进入待审。" };
  }

  if (highRisk) {
    return {
      decision: "auto_apply",
      riskLevel: "high",
      reason: "章后结算直接生效（高风险：可能改变设定、核心伏笔或不可逆状态）；作者可在叙事记忆历史中回看或撤销。",
    };
  }

  return {
    decision: "auto_apply",
    riskLevel,
    reason: "章后结算自动应用：有正文证据且置信度足够；作者可在叙事记忆历史中回看。",
  };
}
