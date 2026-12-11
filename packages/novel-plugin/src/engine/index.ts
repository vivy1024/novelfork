/**
 * Novel engine barrel — re-exports all novel-domain modules.
 *
 * Subdirectories:
 * - pipeline/ — writing pipeline, scheduling, detection
 * - agents/ — auditor, reviser, length normalizer, radar, etc.
 * - jingwei/ — worldbuilding, causal chains
 * - filter/ — AI taste detection, Zhuque integration
 * - writing-skills/ — file-based writing skill loading and validation
 * - compliance/ — sensitive word scanning, publish readiness
 * - tools/ — chapter hooks, POV, progress, rhythm, arcs, tone, import
 */

// ─── Pipeline ────────────────────────────────────────────────────────────────
export type { PipelineConfig } from "./pipeline/types.js";


// ─── Agents ──────────────────────────────────────────────────────────────────
export { BaseAgent } from "./agents/base.js";
export type { AgentContext } from "./agents/base.js";
export { ContinuityAuditor } from "./agents/continuity.js";
export type { AuditResult, AuditIssue } from "./agents/continuity.js";
export { FanqieRadarSource, QidianRadarSource, TextRadarSource } from "./agents/radar-source.js";
export type { RadarSource, PlatformRankings, RankingEntry } from "./agents/radar-source.js";
export { readGenreProfile, readBookRules, listAvailableGenres, getBuiltinGenresDir } from "./agents/rules-reader.js";
export {
  loadBookDesign,
  saveBookDesign,
  loadBookRules,
  resolveWritingLayers,
} from "./writing-layers/layer-store.js";
export type { BookDesignDocuments, ResolvedWritingLayers } from "./writing-layers/layer-store.js";
export { analyzeSensitiveWords } from "./agents/sensitive-words.js";
export type { SensitiveWordResult, SensitiveWordMatch } from "./agents/sensitive-words.js";
export { analyzeStyle } from "./agents/style-analyzer.js";
export { validatePostWrite, detectParagraphLengthDrift, detectParagraphShapeWarnings, detectDuplicateTitle } from "./agents/post-write-validator.js";
export type { PostWriteViolation } from "./agents/post-write-validator.js";
export { getFanficDimensionConfig, FANFIC_DIMENSIONS } from "./agents/fanfic-dimensions.js";
export type { FanficDimensionConfig } from "./agents/fanfic-dimensions.js";
export { StateValidatorAgent } from "./agents/state-validator.js";

// Workflows
export {
  NOVEL_BUILTIN_WORKFLOWS,
  FANQIE_XUANHUAN_SERIAL_RECIPE,
  ZHIHU_SHORT_STORY_RECIPE,
  TRADITIONAL_XIANXIA_RECIPE,
  getNovelWorkflow,
  type NovelParallelSubagentConfig,
  type NovelWorkflowExecutionMode,
  type NovelWorkflowRecipe,
  type NovelWorkflowResultStrategy,
  type NovelWorkflowStep,
  type NovelWorkflowStepApprover,
  type NovelWorkflowStepKind,
  type NovelWorkflowStepOnFailure,
  type WorkflowAgentRef,
} from "./workflows/novel-workflows.js";
export * from "./version-ledger.js";
export * from "./workflows/workflow-ledger.js";
export {
  WORKFLOW_RECIPES_RELATIVE_PATH,
  readWorkflowRecipes,
  saveWorkflowRecipes,
  saveWorkflowRecipe,
  deleteWorkflowRecipe,
  assertPublishable,
  validateWorkflowRecipes,
  WorkflowStoreError,
  type SaveWorkflowRecipeOptions,
} from "./workflows/workflow-store.js";
export * from "./workflows/run-state-machine.js";
export * from "./workflows/run-store.js";
export * from "./workflows/run-brief.js";
export * from "./workflows/run-service.js";
export * from "./workflows/workflow-graph.js";
export * from "./workflows/workflow-team.js";
export * from "./workflows/book-default-workflow.js";
export * from "./workflows/draft-write-scope.js";
export * from "./workflows/server-driver.js";
export * from "./workflows/runner-executor.js";
export * from "./workflows/workflow-export.js";
export * from "./agents/roster.js";
export * from "./agents/roster-prompt.js";
export * from "./agents/custom-subagents.js";
export * from "./agents/subagent-ledger.js";

// Inline writing modes
export {
  buildContinuationPrompt,
  parseContinuationResult,
  buildExpansionPrompt,
  parseExpansionResult,
  buildBridgePrompt,
  parseBridgeResult,
  buildPolishPrompt,
  parsePolishResult,
  buildRewritePrompt,
  parseRewriteResult,
  buildNaturalizePrompt,
  parseNaturalizeResult,
  buildCompressPrompt,
  parseCompressResult,
} from "./agents/inline-writer.js";
export type {
  InlineWriteMode,
  InlineWriteContext,
  InlineWriteInput,
  InlineWriteResult,
  ContinuationInput,
  ExpansionDirection,
  ExpansionInput,
  ExpansionResult,
  BridgePurpose,
  BridgeInput,
  PolishInput,
  RewriteInput,
  NaturalizeInput,
  CompressInput,
} from "./agents/inline-writer.js";
export { buildDialoguePrompt, parseDialogueResult } from "./agents/dialogue-generator.js";
export type { DialogueCharacter, DialogueInput, DialogueLine, DialogueResult } from "./agents/dialogue-generator.js";
export { buildVariantPrompts, parseVariantResult } from "./agents/variant-generator.js";
export type { VariantInput, VariantResult } from "./agents/variant-generator.js";
export { buildBranchPrompt, parseBranchResult } from "./agents/outline-brancher.js";
export type { OutlineNode as OutlineBranchNode, HookState, ChapterSummary as BranchChapterSummary, OutlineBranch, OutlineBranchChapter } from "./agents/outline-brancher.js";

// ─── Writing Skills (file-based, no registry) ────────────────────────────────
export {
  BUILTIN_WRITING_SKILLS_DIR,
  authorWritingSkillsDir,
  forkWritingSkillForEditing,
  getWritingSkillRawContentSync,
  loadWritingSkills,
  loadWritingSkillsSync,
  parseWritingSkill,
  removeAuthorWritingSkill,
  splitFrontmatter,
  writeAuthorWritingSkill,
} from "./writing-skills/loader.js";
export {
  MAX_RECOMMENDED_WRITING_SKILLS,
  recommendWritingSkills,
} from "./writing-skills/recommend.js";
export type {
  RecommendedWritingSkill,
  WritingSkillRecommendation,
  WritingSkillRecommendationInput,
} from "./writing-skills/recommend.js";
export {
  importTavernPreset,
  rebuildTavernPresetSkill,
  toggleTavernPresetEntry,
  TavernPresetImportError,
  type TavernPresetImportResult,
  type TavernPresetEntry,
  type TavernPresetSamplerSettings,
} from "./writing-skills/sillytavern-preset.js";
export {
  WRITING_SKILL_COMPLIANCE_CHECK_TYPES,
  WRITING_SKILL_KINDS,
} from "./writing-skills/types.js";
export type {
  ParsedWritingSkill,
  WritingSkillComplianceCheck,
  WritingSkillComplianceCheckType,
  WritingSkillForbiddenTermsCheck,
  WritingSkillKind,
  WritingSkillMode,
  WritingSkillPatternCheck,
  WritingSkillProvenance,
  WritingSkillRequiredTermsCheck,
  WritingSkillSource,
} from "./writing-skills/types.js";

// ─── Jingwei (worldbuilding) ─────────────────────────────────────────────────
export * from "./jingwei/index.js";

// ─── World Map & Deterministic Spatial Query ────────────────────────────────
export * from "./world-map/index.js";

// ─── Filter (AI taste detection) ─────────────────────────────────────────────
export * from "./filter/index.js";

// ─── Compliance (platform publishing) ────────────────────────────────────────
export * from "./compliance/index.js";

// ─── Platform writing profiles ───────────────────────────────────────────────
export {
  SUPPORTED_PUBLISH_PLATFORMS,
  checkPlatformChapterTarget,
  getPlatformProfile,
  isSupportedPlatform,
  resolvePlatformProfile,
  resolvePublishPlatform,
  type BookPlatform,
  type PlatformProfile,
  type PlatformTargetCheck,
} from "./platform/platform-profile.js";

// ─── Tools (novel analysis) ──────────────────────────────────────────────────
export * from "./tools/index.js";


// ─── Writing Resource ─────────────────────────────────────────────────────
export * from "./writing-resource/index.js";

// ─── Narrative Memory Settlement ──────────────────────────────────────────
export { extractNarrativeEventsFromChapter } from "./narrative-memory/chapter-event-extractor.js";
export type { ChapterEventExtractorInput, ChapterEventExtractionResult } from "./narrative-memory/chapter-event-extractor.js";
export { decideSettlementRisk } from "./narrative-memory/settlement-risk-gate.js";
export type { ChapterSettlementInput, ChapterSettlementResult, NarrativeEventDraft, SettlementRiskDecision } from "./narrative-memory/settlement-risk-gate.js";
export { buildContextIndexCard, renderContextIndexCard, summarizeContextIndexCard } from "./narrative-memory/context-index-card.js";
export type { ContextIndexCardSummary } from "./narrative-memory/context-index-card.js";
export {
  loadWritingInjectionPreserve,
  preserveLatestWritingInjection,
  renderWritingInjectionPreserve,
  WRITING_INJECTION_PRESERVE_FILE,
} from "./narrative-memory/writing-injection-preserve.js";
export type { WritingInjectionPreserveSnapshot } from "./narrative-memory/writing-injection-preserve.js";
export { getLatestNarrativeRetrievalLog, insertRetrievalLog } from "./narrative-memory/storage.js";
export { findHardOverflowWarning, hardOverflowExplanation, HARD_OVERFLOW_WARNING_PREFIX } from "./narrative-memory/overflow-guard.js";

// ─── Unified Media Assets / Providers / Async Jobs (Slice 2A) ─────────────
export * from "./media-assets/index.js";
export * from "./media-providers/index.js";
export * from "./media-jobs/index.js";

// ─── 战役 B：全书级连续性引擎 / 立书五步 / 规律胶囊库 ─────────────────────
export {
  checkDeadReturn,
  checkPrematureFamiliar,
  checkBilocation,
  checkRealmContinuity,
  checkItemOwnership,
  checkRelationContradiction,
  checkKnowledgeLeak,
  checkForeshadowDormant,
  checkForeshadowOverdue,
  checkCompletedUnresolved,
  checkSynonymSlotConflicts,
  CONTINUITY_CHECKERS,
} from "./continuity/checks.js";
export { runContinuityChecks } from "./continuity/run.js";
export type {
  ContinuityInput,
  ContinuityIssue,
  ContinuityIssueKind,
  ContinuityReport,
  ContinuitySeverity,
  ContinuityStateRecord,
  ContinuityEventRecord,
  ContinuitySceneRecord,
  ContinuityMentionRecord,
  ContinuityForeshadowRecord,
  ContinuityRelationRecord,
  ContinuityEntityFieldRecord,
  ContinuityExemptionRecord,
} from "./continuity/types.js";
export {
  normalizeStateFieldKey,
  isStateFieldKey,
  describeStateFieldKey,
  adjudicateFieldConflicts,
  STATE_FIELD_LABEL,
  STATE_FIELD_USAGE,
  FIELD_VALUE_SOURCE_LABEL,
} from "./continuity/state-fields.js";
export type { StateFieldKey, FieldValueSource, FieldValueCandidate, FieldConflictResolution } from "./continuity/state-fields.js";
export { continuityFingerprint, stableHash32 } from "./continuity/fingerprint.js";
export {
  listContinuityExemptions,
  addContinuityExemption,
  removeContinuityExemption,
  CONTINUITY_EXEMPTIONS_RELATIVE_PATH,
} from "./continuity/exemptions.js";
export { loadContinuityInput } from "./continuity/loader.js";
export {
  BOOK_CREATION_STEP_ORDER,
  BOOK_CREATION_STEP_LABEL,
  downstreamStepsOf,
  isBookCreationStep,
  emptyBookCreationState,
  parseBookCreationState,
  readBookCreationState,
  recordBookCreationStepEdit,
  confirmBookCreationStep,
  markBookCreationAligned,
  bookCreationReminders,
} from "./book-creation/state.js";
export type {
  BookCreationState,
  BookCreationStep,
  BookCreationStepState,
  BookCreationReminder,
} from "./book-creation/state.js";
export {
  ALL_CRAFT_CAPSULES,
  OUTLINE_HEURISTIC_CAPSULES,
  BOOK_STEP_CAPSULES,
  QUIET_CHAPTER_CAPSULE,
  HEURISTIC_IDS,
  BOOK_STEP_CAPSULE_IDS,
  capsuleStats,
  capsulesByStage,
  findCapsule,
  CAPSULE_STAGE_LABEL,
  BOOK_CREATION_STAGES,
  QUIET_INTENTS,
  QUIET_INTENT_LABEL,
  QUIET_CRITERIA,
  FORBIDDEN_FOR_QUIET,
  resolveQuietIntent,
  isQuietChapter,
  detectQuietChapterViolation,
} from "./storycraft-capsules/index.js";
export type { CraftCapsule, CapsuleStage, QuietChapterIntent } from "./storycraft-capsules/index.js";
