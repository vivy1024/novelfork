import type { PluginManifest, PluginToolDefinition } from "@vivy1024/novelfork-core";
import { NOVEL_TOOL_SCHEMAS } from "./tool-schemas.js";
import { NOVEL_RUNTIME_TOOL_CATALOG } from "./handlers/tool-registry.js";

// Re-export schemas for consumers (e.g. studio session-tool-registry)
export { NOVEL_TOOL_SCHEMAS } from "./tool-schemas.js";
export type { ToolInputSchema } from "./tool-schemas.js";

// Re-export handlers for use by studio and other consumers
export {
  handleChapterRead,
  handleJingweiReadBrief,
  handleJingweiReadCategory,
  handleJingweiSearch,
  handleJingweiReadContext,
  handleJingweiRead,
  handleJingweiWrite,
  handleJingweiAudit,
  handleLoreRead,
  handleLoreWrite,
  handleMemoryRead,
  handleMemoryGraph,
  handleMemoryEvents,
  handleMemoryList,
  handleMemoryReadEntry,
  handleMemorySearch,
  handleMemoryStats,
  handleMemoryExport,
  handleMemoryDedup,
  handleMemoryUpdate,
  handleMemoryDelete,
  handleMemoryBulkApprove,
  handleMemoryBulkDelete,
  handleWritingSkillsRead,
  handleWritingSkillsWrite,
  handleWritingSkillsRecommend,
  handleWritingSkillsCheckCompliance,
  handleWritingSkillsImportLegacy,
  handleSceneSpec,
} from "./handlers/index.js";
export type {
  ChapterReadInput,
  ChapterReadResult,
  TrustedChapterReadOptions,
  JingweiReadBriefInput,
  JingweiReadBriefResponse,
  JingweiReadCategoryInput,
  JingweiReadCategoryResponse,
  JingweiSearchInput,
  JingweiSearchResponse,
  JingweiReadContextInput,
  JingweiReadContextResult,
  JingweiReadInput,
  JingweiReadResult,
  JingweiWriteInput,
  JingweiWriteResult,
  JingweiAuditFinding,
  JingweiAuditInput,
  JingweiAuditResult,
  JingweiAuditSeverity,
  JingweiWriteSuccess,
  JingweiWriteFailure,
  LoreReadInput,
  LoreWriteInput,
  MemoryReadInput,
  MemoryGraphInput,
  MemoryEventsInput,
  MemoryBulkApproveInput,
  MemoryBulkDeleteInput,
  MemoryDedupInput,
  MemoryDeleteInput,
  MemoryEntryKind,
  MemoryExportInput,
  MemoryListInput,
  MemoryReadEntryInput,
  MemorySearchInput,
  MemoryStatsInput,
  MemoryUpdateInput,
  LegacyWritingSkillsImportReport,
  TrustedWritingSkillOptions,
  WritingSkillComplianceViolation,
  WritingSkillProjectReport,
  WritingSkillsReadInput,
  WritingSkillsWriteInput,
  WritingSkillsRecommendInput,
  WritingSkillsCheckComplianceInput,
  WritingSkillsImportLegacyInput,
  SceneSpecInput,
  SceneSpecResult,
  SceneSpec,
} from "./handlers/index.js";

export { getNovelToolPermissionPolicy } from "./handlers/tool-registry.js";
export type { NovelToolPermissionPolicy } from "./handlers/tool-registry.js";
export {
  getNovelToolRoutine,
  getNovelToolRoutineId,
  LEGACY_NOVEL_TOOL_ROUTINE_GROUPS,
  listNovelToolRoutines,
  NOVEL_TOOL_ROUTINE_TOOL_NAMES,
  NOVEL_TOOL_ROUTINES,
} from "./handlers/tool-routines.js";
export type {
  LegacyNovelToolRoutineGroupId,
  NovelToolRoutineDefinition,
  NovelToolRoutineId,
  NovelToolRoutineMode,
} from "./handlers/tool-routines.js";

/**
 * 小说工具名列表 — 从 NOVEL_TOOL_SCHEMAS 动态生成，确保与 schema 定义同步。
 */
export const NOVEL_TOOL_NAMES: readonly string[] = Object.keys(NOVEL_TOOL_SCHEMAS);

/** 清单里的工具说明取自 tool-registry 目录（唯一权威源），不另维护一份旧工具名映射。 */
function getToolDescription(name: string): string {
  return NOVEL_RUNTIME_TOOL_CATALOG.find((tool) => tool.name === name)?.description ?? name;
}

/** Full tool definitions with complete inputSchema — novel-plugin is the single source of truth */
export const NOVEL_TOOL_DEFINITIONS: readonly PluginToolDefinition[] = NOVEL_TOOL_NAMES.map(name => ({
  name,
  description: getToolDescription(name),
  inputSchema: NOVEL_TOOL_SCHEMAS[name] ?? { type: "object" as const },
  scope: "novel" as const,
}));

export const NOVEL_PLUGIN_MANIFEST: PluginManifest = {
  id: "novelfork-novel",
  name: "novelfork-novel",
  displayName: "NovelFork 小说写作插件",
  version: "0.5.2",
  description: "小说写作核心插件，提供章节管理、经纬、驾驶舱、PGI、引导式生成等工具",
  projectType: "novel",
  tools: NOVEL_TOOL_DEFINITIONS,
  routes: [],
  uiSections: [],
  systemPromptExtensions: [],
};

export { NOVEL_RUNTIME_CONTRIBUTION, NOVEL_RUNTIME_SYSTEM_PROMPT } from "./runtime-contribution.js";
export { NOVEL_LEARNING_CONTRIBUTION } from "./learning-contribution.js";
export type { NovelBookRuntimeBinding } from "./runtime-contribution.js";

export default NOVEL_PLUGIN_MANIFEST;
