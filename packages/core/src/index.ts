// I18n
export * from "./i18n/index.js";
export { formatHumanReadableModelError, type HumanReadableModelError } from "./utils/human-model-errors.js";

// Models
export { type BookConfig, type Platform, type Genre, type BookStatus, type FanficMode, BookConfigSchema, PlatformSchema, GenreSchema, BookStatusSchema, FanficModeSchema } from "./models/book.js";
export { type ChapterMeta, type ChapterStatus, ChapterMetaSchema, ChapterStatusSchema } from "./models/chapter.js";
export { type BookStatus as CanonicalBookStatus, type ChapterStatus as CanonicalChapterStatus, type JingweiEntryStatus, BookStatusSchema as CanonicalBookStatusSchema, ChapterStatusSchema as CanonicalChapterStatusSchema, JingweiEntryStatusSchema, normalizeBookStatus, normalizeChapterStatus, normalizeJingweiEntryStatus } from "./models/status.js";
export { type ProjectConfig, type LLMConfig, type EmbeddingConfig, type NotifyChannel, type DetectionConfig, type QualityGates, type AgentLLMOverride, type InputGovernanceMode, ProjectConfigSchema, LLMConfigSchema, EmbeddingConfigSchema, AgentLLMOverrideSchema, DetectionConfigSchema, QualityGatesSchema, InputGovernanceModeSchema } from "./models/project.js";
export { type CurrentState, type ParticleLedger, type PendingHooks, type PendingHook, type LedgerEntry } from "./models/state.js";
export { type GenreProfile, type ParsedGenreProfile, GenreProfileSchema, parseGenreProfile } from "./models/genre-profile.js";
export { type BookRules, type ParsedBookRules, BookRulesSchema, parseBookRules } from "./models/book-rules.js";
export { type StyleProfile } from "./models/style-profile.js";
export { type LengthCountingMode, type LengthNormalizeMode, type LengthSpec, type LengthTelemetry, type LengthWarning, LengthCountingModeSchema, LengthNormalizeModeSchema, LengthSpecSchema, LengthTelemetrySchema, LengthWarningSchema } from "./models/length-governance.js";
export { type AuditResult, type AuditIssue, type PlanChapterOutput, type WriteChapterOutput, type PostWriteViolation, type ReviseMode } from "./models/agent-types.js";

export {
  type RuntimeStateLanguage,
  type StateManifest,
  type HookStatus,
  type HookRecord,
  type HooksState,
  type ChapterSummaryRow,
  type ChapterSummariesState,
  type CurrentStateFact,
  type CurrentStateState,
  type CurrentStatePatch,
  type HookOps,
  type NewHookCandidate,
  type RuntimeStateDelta,
  RuntimeStateLanguageSchema,
  StateManifestSchema,
  HookStatusSchema,
  HookRecordSchema,
  HooksStateSchema,
  ChapterSummaryRowSchema,
  ChapterSummariesStateSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  CurrentStatePatchSchema,
  HookOpsSchema,
  NewHookCandidateSchema,
  ResourceLedgerEntrySchema,
  ResourceLedgerStateSchema,
  ResourceOpSchema,
  type ResourceLedgerEntry,
  type ResourceLedgerState,
  type ResourceOp,
  KnowledgeEventSchema,
  KnowledgeStateSchema,
  type KnowledgeEvent,
  type KnowledgeState,
  TimelineEntrySchema,
  TimelineStateSchema,
  type TimelineEntry,
  type TimelineState,
  RuntimeStateDeltaSchema,
} from "./models/runtime-state.js";
export {
  type CharacterStateUpdate,
  type RelationshipDelta,
  type HookDeltaOp,
  type HookDelta,
  type CommitmentDelta,
  type ChapterStateDelta,
  CharacterStateUpdateSchema,
  RelationshipDeltaSchema,
  HookDeltaOpSchema,
  HookDeltaSchema,
  CommitmentDeltaSchema,
  ChapterStateDeltaSchema,
  computeDeltaFingerprint,
} from "./models/chapter-state-delta.js";
export {
  type ChapterConflict,
  type HookMovement,
  type HookPressureLevel,
  type HookPressure,
  type ChapterIntent,
  type ContextSource,
  type ContextPackage,
  type RuleLayerScope,
  type RuleLayer,
  type OverrideEdge,
  type ActiveOverride,
  type RuleStackSections,
  type RuleStack,
  type ChapterTrace,
  ChapterConflictSchema,
  HookMovementSchema,
  HookPressureLevelSchema,
  HookPressureSchema,
  ChapterIntentSchema,
  ContextSourceSchema,
  ContextPackageSchema,
  RuleLayerScopeSchema,
  RuleLayerSchema,
  OverrideEdgeSchema,
  ActiveOverrideSchema,
  RuleStackSectionsSchema,
  RuleStackSchema,
  ChapterTraceSchema,
} from "./models/input-governance.js";

// LLM
export { createLLMClient, chatCompletion, chatWithTools, createEmbeddings, createStreamMonitor, PartialResponseError, type LLMClient, type LLMResponse, type LLMMessage, type EmbeddingResult, type ToolDefinition, type ToolCall, type AgentMessage, type ChatWithToolsResult, type StreamProgress, type OnStreamProgress } from "./llm/provider.js";

// Utils
export {
  ATOMIC_RENAME_MAX_RETRIES,
  ATOMIC_RENAME_RETRYABLE_CODES,
  ATOMIC_RENAME_RETRY_STEP_MS,
  writeFileAtomic,
} from "./utils/atomic-write.js";
export { fetchUrl, searchWeb } from "./utils/web-search.js";
export { filterHooks, filterSummaries, filterSubplots, filterEmotionalArcs, filterCharacterMatrix } from "./utils/context-filter.js";
export { extractPOVFromOutline, filterMatrixByPOV, filterHooksByPOV } from "./utils/pov-filter.js";
export { detectToxicPatterns, type ToxicDetectionContext, type ToxicDetectionResult } from "./utils/toxic-detector.js";
export { parseOutlineTree, findOutlineNodeForChapter, detectOutlineDrift, type OutlineNode, type OutlineDriftResult } from "./utils/outline-drift.js";
export { splitChapters, splitChaptersWithVolumes, MAX_SPLIT_TEXT_LENGTH, type SplitChapter, type SplitChapterWithVolume, type SplitVolume } from "./utils/chapter-splitter.js";
export { createChapterFileResolver, resolveChapterFile, requireChapterFile } from "./utils/chapter-path-guard.js";
export {
  detectFormat,
  htmlToPlainText,
  extractEpubText,
  normalizeImportSource,
  type ImportFormat,
  type FormatDetectionResult,
  type EpubExtractResult,
  type NormalizeImportSourceInput,
  type NormalizeImportSourceResult,
} from "./utils/format-detector.js";
export { countChapterLength, resolveLengthCountingMode, formatLengthCount, buildLengthSpec, isOutsideSoftRange, isOutsideHardRange, chooseNormalizeMode, type LengthLanguage } from "./utils/length-metrics.js";
export { analyzeWordFrequency, renderWordFrequencyHint, type WordFrequencyResult } from "./utils/word-frequency.js";
export { createLogger, createStderrSink, createJsonLineSink, nullSink, type Logger, type LogSink, type LogLevel, type LogEntry } from "./utils/logger.js";
export { loadProjectConfig, GLOBAL_CONFIG_DIR, GLOBAL_ENV_PATH, resolveGlobalConfigDir, isApiKeyOptionalForEndpoint } from "./utils/config-loader.js";
export { computeAnalytics, type AnalyticsData, type TokenStats } from "./utils/analytics.js";
export {
  requireModelForAiAction,
  type AiAction,
  type AiGateResult,
  type ProviderRuntimeStatus,
} from "./utils/ai-model-gate.js";
export {
  ApiError,
  buildStructuredErrorEnvelope,
  type StructuredErrorEnvelope,
  type StructuredErrorEnvelopeOptions,
} from "./utils/http-error.js";
export { isSafeBookId } from "./utils/resource-identifiers.js";
export { estimateTokenCount } from "./utils/token-estimator.js";
export {
  collectStaleHookDebt,
  evaluateHookAdmission,
  classifyHookDisposition,
  type HookAdmissionCandidate,
  type HookAdmissionDecision,
  type HookDisposition,
} from "./utils/hook-governance.js";
export { arbitrateRuntimeStateDeltaHooks, type HookArbiterDecision } from "./utils/hook-arbiter.js";
export { analyzeHookHealth } from "./utils/hook-health.js";
export { analyzeChapterCadence, isHighTensionMood, type CadenceSummaryRow, type ChapterCadenceAnalysis, type SceneCadencePressure, type MoodCadencePressure, type TitleCadencePressure } from "./utils/chapter-cadence.js";
export { buildGovernedMemoryEvidenceBlocks } from "./utils/governed-context.js";
export { buildGovernedHookWorkingSet, mergeTableMarkdownByKey, mergeCharacterMatrixMarkdown, buildGovernedCharacterMatrixWorkingSet } from "./utils/governed-working-set.js";
export { retrieveMemorySelection, extractQueryTerms, parsePendingHooksMarkdown, renderHookSnapshot, renderSummarySnapshot, parseChapterSummariesMarkdown, parseCurrentStateFacts, buildPlannerHookAgenda, isFuturePlannedHook, isHookWithinChapterWindow, type MemorySelection } from "./utils/memory-retrieval.js";
export { extractEntities, type Entity } from "./utils/ner-extractor.js";
export { retrieveLorebookEntries, formatLorebookContext, type LorebookEntry as LorebookRagEntry, type RetrievalOptions } from "./utils/lorebook-rag.js";
export { DEFAULT_HOOK_LOOKAHEAD_CHAPTERS, filterActiveHooks } from "./utils/hook-agenda.js";
export { parseSpotFixPatches, applySpotFixPatches, type SpotFixPatch, type SpotFixPatchApplyResult } from "./utils/spot-fix-patches.js";
export { analyzeLongSpanFatigue, buildEnglishVarianceBrief, type LongSpanFatigueIssue, type AnalyzeLongSpanFatigueInput, type EnglishVarianceBrief } from "./utils/long-span-fatigue.js";

// State
export { MemoryDB, type Fact, type StoredSummary, type StoredHook, type ChapterSnapshot, type WorldEntry, type WorldDimension } from "./state/memory-db.js";
export { retrieveLorebook, extractTerms, formatLorebookForPrompt, type LorebookRetrievalInput, type LorebookRetrievalResult, type LorebookEntry } from "./state/lorebook-retriever.js";
export { importMarkdownFile, importWorldbuildingDirectory, parseMarkdownSections, inferDimension, type ImportResult, type WorldImportSummary } from "./state/world-importer.js";
export { analyzeBloat, type BloatEntry, type BloatReport, type BloatGuardianInput } from "./state/bloat-guardian.js";
export { loadRuntimeStateSnapshot, buildRuntimeStateArtifacts, saveRuntimeStateSnapshot, loadNarrativeMemorySeed, loadSnapshotCurrentStateFacts, type RuntimeStateArtifacts, type NarrativeMemorySeed } from "./state/runtime-state-store.js";
export { StateManager } from "./state/manager.js";
export { resolveBookStorageDir, resolveBookStorageDirAsync } from "./state/book-storage-resolver.js";
export { migrateChaptersToBindingDir, type BindingMigrationResult } from "./state/migrate-chapters-to-binding.js";
export { bootstrapStructuredStateFromMarkdown, rewriteStructuredStateFromMarkdown, resolveDurableStoryProgress, ChapterFilesUnreadableError } from "./state/state-bootstrap.js";
export { renderCurrentStateProjection, renderHooksProjection, renderChapterSummariesProjection } from "./state/state-projections.js";
export { applyRuntimeStateDelta, findKnowledgeViolations, findTimelineConflicts, type RuntimeStateSnapshot, type ResourceLedgerWarning } from "./state/state-reducer.js";
export {
  RevisionConflictError,
  commitChapterStateDelta,
  deleteChapterStateDeltasInRange,
  ensureChapterStateDeltaSchema,
  getBookStateRevision,
  getChapterStateDeltaByFingerprint,
  listChapterStateDeltas,
  type ChapterStateCommitContext,
  type ChapterStateDeltaRecord,
  type CommitChapterStateInput,
  type CommitChapterStateResult,
} from "./state/chapter-state-commit.js";
export {
  emptyChapterStateProjection,
  latestChapterStateRecords,
  loadChapterStateProjection,
  reduceChapterStateDeltas,
  reduceChapterStateRecords,
  type ChapterStateProjection,
  type LoadChapterStateProjectionOptions,
  type DerivedCharacterBeat,
  type DerivedCharacterState,
  type DerivedCommitment,
  type DerivedHook,
  type DerivedRelationship,
} from "./state/chapter-state-reduce.js";
export { validateRuntimeState, type RuntimeStateValidationIssue } from "./state/state-validator.js";

// Storage
export { closeStorageDatabase, createStorageDatabase, getStorageDatabase, initializeStorageDatabase, runStorageMigrations, runJsonImportMigrationIfNeeded, createKvRepository, createSessionMessageRepository, createSessionRepository, StorageError, books, jingweiCharacters, jingweiEvents, jingweiSettings, jingweiChapterSummaries, jingweiConflicts, jingweiWorldModels, jingweiPremises, jingweiCharacterArcs, questionnaireTemplates, questionnaireResponses, coreShifts, filterReports, sessions, sessionMessages, sessionMessageCursors, kvStore, drizzleMigrations, type CreateStorageDatabaseOptions, type StorageDatabase, type JsonImportMigrationResult, type RunJsonImportMigrationOptions, type RunStorageMigrationsOptions, type StorageMigrationResult, type CreateSessionMessageRepositoryOptions, type SessionMessageRepositoryAppendAttemptContext, type SessionMessageRepositoryAppendAttemptControl, type StoredSessionMessage, type StoredSessionMessageCursor, type StoredSessionMessageInput, type StoredSessionMessageRole, type CreateStoredSessionInput, type StoredSessionRecord, type UpdateStoredSessionInput } from "./storage/index.js";

// Notify
export { dispatchNotification, dispatchWebhookEvent, type NotifyMessage } from "./notify/dispatcher.js";
export { sendTelegram, type TelegramConfig } from "./notify/telegram.js";
export { sendFeishu, type FeishuConfig } from "./notify/feishu.js";
export { sendWechatWork, type WechatWorkConfig } from "./notify/wechat-work.js";
export { sendWebhook, type WebhookConfig, type WebhookEvent, type WebhookPayload } from "./notify/webhook.js";

// MCP
export { MCPClientImpl, MCPManager, StdioTransport, SSETransport, MCPMethods, MCPErrorCodes } from "./mcp/index.js";
export type { MCPTransportType, MCPServerConfig, MCPTool, MCPToolCallRequest, MCPToolCallResponse, MCPContent, MCPConnectionState, MCPClientEvents, MCPClient, MCPRequest, MCPResponse, MCPNotification, MCPError, MCPInitializeParams, MCPInitializeResult, MCPToolsListResult, MCPToolCallParams, MCPToolCallResult } from "./mcp/index.js";

// Registry
export { ToolRegistry, globalToolRegistry, type ToolParameter, type ToolHandler, type GenericToolHandler, type RegisteredTool } from "./registry/tool-registry.js";
export { RUNTIME_COMMAND_REGISTRY, formatRuntimeCommandHelp, getRuntimeCommandDefinition, listRuntimeCommands, type RuntimeCommandDefinition, type RuntimeCommandInputSchema, type RuntimeCommandPermissionImpact, type RuntimeCommandScope, type RuntimeCommandSource, type RuntimeCommandStatus } from "./registry/command-registry.js";
export { executeRuntimeCommandInput, type RuntimeCommandCompactResult, type RuntimeCommandEvent, type RuntimeCommandExecution, type RuntimeCommandExecutionContext, type RuntimeCommandExecutionResult, type RuntimeCommandHandlerContext, type RuntimeCommandHandlers, type RuntimeCommandParsedInput, type RuntimeCommandPatch, type RuntimeCommandPermissionMode, type RuntimeCommandStatusContext } from "./registry/command-executor.js";

// Plugins
export { NovelForkPlugin, PluginManager } from "./plugins/index.js";
export type { PluginManifest, PluginState, PluginTool, PluginHook, PluginContext, PluginMetadata, PluginManagerConfig, PluginToolDefinition, PluginAgentPreset, PluginRouteDefinition, PluginPromptExtension, PluginUISection, CorePluginActivationSnapshot, PluginManagerLifecycleListener } from "./plugins/index.js";
