import type { EntrySource, EntryRevision, ConflictStatus } from "./repositories/collaborative-types.js";
import type { EntrySourceRef } from "./entry-identity.js";

export type JingweiTemplateId = "blank" | "basic" | "enhanced" | "genre-recommended";

export type JingweiVisibilityRuleType = "tracked" | "global" | "nested";

export interface JingweiVisibilityRule {
  type: JingweiVisibilityRuleType;
  /** 传闻起始章：在此章起至 visibleAfterChapter 前处于「传闻（半亮）」态，仅注入标题与一句话摘要，不暴露正文。 */
  rumoredFromChapter?: number;
  visibleAfterChapter?: number;
  visibleUntilChapter?: number;
  keywords?: string[];
  parentEntryIds?: string[];
  /** 互斥组：同组条目在注入时只保留优先级最高的一条（如角色状态组只能进一条）。 */
  group?: string;
}

export interface JingweiFieldDefinition {
  id: string;
  key: string;
  label: string;
  type: "text" | "textarea" | "number" | "select" | "multi-select" | "chapter" | "tags" | "relation" | "boolean";
  required: boolean;
  options?: string[];
  helpText?: string;
  participatesInSummary?: boolean;
}

export interface JingweiTemplateSection {
  key: string;
  name: string;
  description: string;
  order: number;
  enabled: boolean;
  showInSidebar: boolean;
  participatesInAi: boolean;
  defaultVisibility: JingweiVisibilityRuleType;
  fieldsJson: JingweiFieldDefinition[];
  builtinKind?: string;
  sourceTemplate?: string;
}

export interface JingweiTemplateSelection {
  templateId: JingweiTemplateId;
  genre?: string;
  selectedSectionKeys?: string[];
}

export interface AppliedJingweiTemplate {
  templateId: JingweiTemplateId;
  sourceGenre?: string;
  sections: JingweiTemplateSection[];
  availableCandidates: JingweiTemplateSection[];
}

export interface StoryJingweiSectionRecord {
  id: string;
  bookId: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  order: number;
  enabled: boolean;
  showInSidebar: boolean;
  participatesInAi: boolean;
  defaultVisibility: JingweiVisibilityRuleType;
  fieldsJson: JingweiFieldDefinition[];
  builtinKind: string | null;
  sourceTemplate: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateStoryJingweiSectionInput = Omit<StoryJingweiSectionRecord, "deletedAt">;
export type UpdateStoryJingweiSectionInput = Partial<Omit<CreateStoryJingweiSectionInput, "id" | "bookId" | "createdAt">>;

export type JingweiPriorityTier = "core" | "relevant" | "reference" | "auto";

export type JingweiLayer = "canon" | "dynamic" | "reference";
export type JingweiEntryStatus = "draft" | "confirmed" | "needs-review";
export type JingweiEntryLifecycle = "active" | "archived" | "inactive" | "retired";

export interface StoryJingweiEntryRecord {
  id: string;
  bookId: string;
  sectionId: string;
  title: string;
  contentMd: string;
  summaryMd?: string | null;
  category: string;
  /** 结构化字段唯一权威源，对应 fields_json。 */
  fields: Record<string, unknown>;
  /** @deprecated 兼容旧 custom_fields_json 调用方；不得作为新业务权威源。 */
  customFields: Record<string, unknown>;
  parentId: string | null;
  sortOrder: number;
  lifecycle: JingweiEntryLifecycle;
  status: JingweiEntryStatus;
  version: number;
  /** 仅 update 的本次返回携带，不持久化到条目或复用于后续读取。 */
  readonly writeBeforeRevisionId?: string;
  tags: string[];
  aliases: string[];
  relatedChapterNumbers: number[];
  relatedEntryIds: string[];
  visibilityRule: JingweiVisibilityRule;
  participatesInAi: boolean;
  tokenBudget: number | null;
  priorityTier: JingweiPriorityTier;
  layer: JingweiLayer;
  /** 重要度评分 0-100，用于分级注入排序与逐条降级（默认 40） */
  importance: number;
  /** 一句话摘要（L0），上下文预算紧张时的最简降级内容 */
  summaryL0?: string | null;
  /** 最近一次修改来源 */
  source?: EntrySource;
  /** @deprecated 旧 revision_history JSON，仅用于兼容读取，不再写入。 */
  revisionHistory?: EntryRevision[];
  /** 冲突标记（多写入源产生分歧时） */
  conflictStatus?: ConflictStatus;
  /** 冲突说明 */
  conflictDetail?: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  /** 条目稳定唯一标识（category:normalizedTitle），用于拆书去重与跨源溯源 */
  entryKey?: string | null;
  /** 条目首次出处引用（章节号+原文片段） */
  sourceRefs?: readonly EntrySourceRef[];
}

export type { EntrySource, EntryRevision, ConflictStatus, JingweiRevisionRecord, JingweiRevisionSnapshot } from "./repositories/collaborative-types.js";

type StoryJingweiEntryDefaultedFields =
  | "category"
  | "fields"
  | "parentId"
  | "sortOrder"
  | "lifecycle"
  | "status"
  | "version"
  | "priorityTier"
  | "layer"
  | "importance";

export type CreateStoryJingweiEntryInput =
  & Omit<StoryJingweiEntryRecord, "deletedAt" | StoryJingweiEntryDefaultedFields>
  & Partial<Pick<StoryJingweiEntryRecord, StoryJingweiEntryDefaultedFields>>;
export type UpdateStoryJingweiEntryInput = Partial<Omit<CreateStoryJingweiEntryInput, "id" | "bookId" | "createdAt">> & {
  revisionReason?: string;
  changedBy?: string;
  /** 增量合并键值：只覆盖传入的字段，保留 fields_json 中其余字段（拖拽等局部更新用）。 */
  fieldsPatch?: Record<string, unknown>;
  /** 乐观并发：调用方读到的条目版本。传入时，库中版本不符则拒绝写入（ENTRY_VERSION_CONFLICT），不覆盖别处的修改；不传则保持原行为。 */
  expectedVersion?: number;
  /**
   * 显式裁决（B1）：作者保存内容时置 true，更新把条目的 conflict_status 复位为 none。
   * 默认 false——move / 批量操作 / 导入等只是改元数据或批量导入，不代表作者核对过冲突。
   * 传 true 的路由仍需自行调用 resolveLedgerConflict 删除 jingwei_ledger_conflict 台账行。
   */
  resolveConflict?: boolean;
};

export type JingweiContextSource = "global" | "tracked" | "nested";

export interface BuildJingweiContextInput {
  bookId: string;
  currentChapter?: number;
  sceneText?: string;
  tokenBudget?: number;
  mode?: "auto" | "core" | "relevant" | "full";
}

export interface JingweiContextItem {
  id: string;
  entryId: string;
  sectionId: string;
  sectionKey: string;
  sectionName: string;
  title: string;
  text: string;
  source: JingweiContextSource;
  priority: number;
  estimatedTokens: number;
}

export interface JingweiContextResult {
  items: JingweiContextItem[];
  totalTokens: number;
  droppedEntryIds: string[];
  sectionStats: Array<{ sectionId: string; sectionName: string; count: number }>;
}

import type { JingweiCategory } from "./unified-categories.js";

/** 统一分类类型（原 15 类已扩展为 16 类，含 outline） */
export type JingweiReadCategory = JingweiCategory;

/**
 * 经纬读取详细度（分级注入）：
 * - brief: L0 一句话
 * - summary: L1 核心摘要
 * - normal: L1 摘要 + 部分正文
 * - full: L2 完整正文
 */
export type JingweiDetailLevel = "brief" | "summary" | "normal" | "full";

export interface JingweiReadableItem {
  id: string;
  entryId: string;
  sectionId: string;
  sectionKey: string;
  sectionName: string;
  category: JingweiReadCategory;
  title: string;
  summaryMd: string;
  contentMd: string;
  source: JingweiContextSource;
  priority: number;
  estimatedTokens: number;
  updatedAtMs: number;
  tags: string[];
  aliases: string[];
  visibilityRule: JingweiVisibilityRule;
  priorityTier: JingweiPriorityTier;
  /** 数据层（canon/dynamic/reference），检索结果展示用 */
  layer?: JingweiLayer;
  /** 条目状态（confirmed/draft/needs-review），检索结果展示用 */
  status?: JingweiEntryStatus;
  entryKey?: string | null;
  score?: number;
  matchReason?: string;
}

export interface JingweiBriefIndexCategory {
  category: JingweiReadCategory;
  title: string;
  count: number;
  estimatedTokens: number;
  coreCount: number;
  relevantCount: number;
  referenceCount: number;
  updatedAt: string | null;
  recommendedWhen: string;
}

export interface JingweiBriefIndex {
  categories: JingweiBriefIndexCategory[];
}

export interface JingweiOmittedEntryIndex {
  entryId: string;
  title: string;
  category: JingweiReadCategory;
  snippet: string;
}

export interface JingweiReadBriefResult {
  ok: true;
  bookId: string;
  coreBrief: JingweiReadableItem[];
  index: JingweiBriefIndex;
  recommendedReads: Array<{ category: JingweiReadCategory; reason: string }>;
  estimatedTokens: number;
  droppedEntryIds: string[];
  omittedEntries: JingweiOmittedEntryIndex[];
  omittedSummary?: string;
  nextStepHint?: string;
}

export interface JingweiReadCategoryResult {
  ok: true;
  bookId: string;
  category: JingweiReadCategory;
  items: JingweiReadableItem[];
  page: number;
  limit: number;
  totalAvailable: number;
  returnedCount: number;
  hasMore: boolean;
  nextPage?: number;
  estimatedTokens: number;
  droppedEntryIds: string[];
  omittedEntries: JingweiOmittedEntryIndex[];
  nextStepHint?: string;
}

export interface JingweiSearchResult {
  ok: true;
  bookId: string;
  query: string;
  items: JingweiReadableItem[];
  offset: number;
  limit: number;
  totalAvailable: number;
  returnedCount: number;
  hasMore: boolean;
  nextOffset: number | null;
  estimatedTokens: number;
  droppedEntryIds: string[];
  omittedEntries: JingweiOmittedEntryIndex[];
  nextStepHint?: string;
}

// --- Core Types ---

export type JingweiMode = "static" | "dynamic";

export type JingweiVisibilitySource = "global" | "tracked" | "nested";

export type VisibilityRule =
  | { type: "global"; rumoredFromChapter?: number; visibleAfterChapter?: number; visibleUntilChapter?: number; group?: string; keywords?: string[] }
  | { type: "tracked"; rumoredFromChapter?: number; visibleAfterChapter?: number; visibleUntilChapter?: number; group?: string; keywords?: string[] }
  | { type: "nested"; parentIds: string[]; rumoredFromChapter?: number; visibleAfterChapter?: number; visibleUntilChapter?: number; group?: string; keywords?: string[] };

export type JingweiContextItemType = "character" | "event" | "setting" | "chapter-summary" | "conflict" | "world-model" | "premise" | "character-arc";

export interface JingweiLegacyContextItem {
  id: string;
  type: JingweiContextItemType;
  category?: string;
  name: string;
  content: string;
  priority: number;
  source: JingweiVisibilitySource;
  estimatedTokens: number;
}

export interface BuildJingweiLegacyContextInput {
  bookId: string;
  currentChapter?: number;
  sceneText?: string;
  tokenBudget?: number;
}

export interface BuildJingweiLegacyContextResult {
  items: JingweiLegacyContextItem[];
  totalTokens: number;
  droppedIds: string[];
  mode: JingweiMode;
}

export interface BookRecord {
  id: string;
  name: string;
  jingweiMode: JingweiMode;
  currentChapter: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateBookInput extends BookRecord {}

export interface UpdateBookInput {
  name?: string;
  jingweiMode?: JingweiMode;
  currentChapter?: number;
  updatedAt?: Date;
}

export interface JingweiCharacterRecord {
  id: string;
  bookId: string;
  name: string;
  aliasesJson: string;
  roleType: string;
  summary: string;
  traitsJson: string;
  visibilityRuleJson: string;
  firstChapter: number | null;
  lastChapter: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateJingweiCharacterInput = Omit<JingweiCharacterRecord, "deletedAt">;
export type UpdateJingweiCharacterInput = Partial<Omit<CreateJingweiCharacterInput, "id" | "bookId" | "createdAt">>;

export interface JingweiEventRecord {
  id: string;
  bookId: string;
  name: string;
  eventType: string;
  chapterStart: number | null;
  chapterEnd: number | null;
  summary: string;
  relatedCharacterIdsJson: string;
  visibilityRuleJson: string;
  foreshadowState: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateJingweiEventInput = Omit<JingweiEventRecord, "deletedAt">;
export type UpdateJingweiEventInput = Partial<Omit<CreateJingweiEventInput, "id" | "bookId" | "createdAt">>;

export interface JingweiSettingRecord {
  id: string;
  bookId: string;
  category: string;
  name: string;
  content: string;
  visibilityRuleJson: string;
  nestedRefsJson: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateJingweiSettingInput = Omit<JingweiSettingRecord, "deletedAt">;
export type UpdateJingweiSettingInput = Partial<Omit<CreateJingweiSettingInput, "id" | "bookId" | "createdAt">>;

export interface JingweiChapterSummaryRecord {
  id: string;
  bookId: string;
  chapterNumber: number;
  title: string;
  summary: string;
  wordCount: number;
  keyEventsJson: string;
  appearingCharacterIdsJson: string;
  pov: string;
  metadataJson: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateJingweiChapterSummaryInput = Omit<JingweiChapterSummaryRecord, "deletedAt">;
export type UpdateJingweiChapterSummaryInput = Partial<Omit<CreateJingweiChapterSummaryInput, "id" | "bookId" | "chapterNumber" | "createdAt">>;

export interface JingweiConflictRecord {
  id: string;
  bookId: string;
  name: string;
  type: string;
  scope: string;
  priority: number;
  protagonistSideJson: string;
  antagonistSideJson: string;
  stakes: string;
  rootCauseJson: string;
  evolutionPathJson: string;
  resolutionState: string;
  resolutionChapter: number | null;
  relatedConflictIdsJson: string;
  visibilityRuleJson: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export type CreateJingweiConflictInput = Omit<JingweiConflictRecord, "deletedAt">;
export type UpdateJingweiConflictInput = Partial<Omit<CreateJingweiConflictInput, "id" | "bookId" | "createdAt">>;

export interface JingweiWorldModelRecord {
  id: string;
  bookId: string;
  economyJson: string;
  societyJson: string;
  geographyJson: string;
  powerSystemJson: string;
  cultureJson: string;
  timelineJson: string;
  updatedAt: Date;
}

export type CreateJingweiWorldModelInput = JingweiWorldModelRecord;
export type UpdateJingweiWorldModelInput = Partial<Omit<CreateJingweiWorldModelInput, "id" | "bookId">>;

export interface JingweiPremiseRecord {
  id: string;
  bookId: string;
  logline: string;
  themeJson: string;
  tone: string;
  targetReaders: string;
  uniqueHook: string;
  genreTagsJson: string;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateJingweiPremiseInput = JingweiPremiseRecord;
export type UpdateJingweiPremiseInput = Partial<Omit<CreateJingweiPremiseInput, "id" | "bookId" | "createdAt">>;

export interface JingweiCharacterArcRecord {
  id: string;
  bookId: string;
  characterId: string;
  arcType: string;
  startingState: string;
  endingState: string;
  keyTurningPointsJson: string;
  currentPosition: string;
  visibilityRuleJson: string;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateJingweiCharacterArcInput = Omit<JingweiCharacterArcRecord, "deletedAt">;
export type UpdateJingweiCharacterArcInput = Partial<Omit<CreateJingweiCharacterArcInput, "id" | "bookId" | "characterId" | "createdAt">>;

export type QuestionnaireTier = 1 | 2 | 3;
export type QuestionnaireTargetObject = "premise" | "conflict" | "world-model" | "character-arc" | "character" | "setting";
export type QuestionnaireQuestionType = "single" | "multi" | "text" | "ranged-number" | "ai-suggest";
export type QuestionnaireTransform = "identity" | "join-comma" | "parse-int" | "ai-rewrite";

export interface QuestionnaireQuestionMapping {
  fieldPath: string;
  transform?: QuestionnaireTransform;
}

export interface QuestionnaireQuestionDependsOn {
  questionId: string;
  equals: string | number | boolean;
}

export interface QuestionnaireQuestion {
  id: string;
  prompt: string;
  type: QuestionnaireQuestionType;
  options?: string[];
  min?: number;
  max?: number;
  mapping: QuestionnaireQuestionMapping;
  dependsOn?: QuestionnaireQuestionDependsOn;
  hint?: string;
  defaultSkippable: boolean;
}

export interface BuiltinQuestionnaireTemplate {
  id: string;
  version: string;
  genreTags: string[];
  tier: QuestionnaireTier;
  targetObject: QuestionnaireTargetObject;
  questions: QuestionnaireQuestion[];
}

export interface QuestionnaireTemplateRecord {
  id: string;
  version: string;
  genreTagsJson: string;
  tier: QuestionnaireTier;
  targetObject: QuestionnaireTargetObject;
  questionsJson: string;
  isBuiltin: boolean;
  createdAt: Date;
}

export type CreateQuestionnaireTemplateInput = QuestionnaireTemplateRecord;

export interface QuestionnaireResponseRecord {
  id: string;
  bookId: string;
  templateId: string;
  targetObjectType: QuestionnaireTargetObject;
  targetObjectId: string | null;
  answersJson: string;
  status: "draft" | "submitted" | "skipped";
  answeredVia: "author" | "ai-assisted";
  createdAt: Date;
  updatedAt: Date;
}

export type CreateQuestionnaireResponseInput = QuestionnaireResponseRecord;
export type UpdateQuestionnaireResponseInput = Partial<Omit<CreateQuestionnaireResponseInput, "id" | "bookId" | "templateId" | "createdAt">>;

export interface CoreShiftRecord {
  id: string;
  bookId: string;
  targetType: "premise" | "character-arc" | "conflict" | "world-model" | "outline";
  targetId: string;
  fromSnapshotJson: string;
  toSnapshotJson: string;
  triggeredBy: "author" | "data-signal" | "continuity-audit";
  chapterAt: number;
  affectedChaptersJson: string;
  impactAnalysisJson: string;
  status: "proposed" | "accepted" | "rejected" | "applied";
  createdAt: Date;
  appliedAt: Date | null;
}

export type CreateCoreShiftInput = CoreShiftRecord;
export type UpdateCoreShiftInput = Partial<Omit<CreateCoreShiftInput, "id" | "bookId" | "targetType" | "targetId" | "createdAt">>;

