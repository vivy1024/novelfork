import type { McpToolPermission as RuntimeMcpToolPermission } from "../../narrafork-runtime-private/server/lib/settings";
import type {
	ToolContext as RuntimeToolContext,
	ToolDefinition as RuntimeToolDefinition,
	ToolResult as RuntimeToolResult,
} from "../../narrafork-runtime-private/server/lib/agent/types";

export { registerRuntimeProductIntegration } from "./product-host";
export type {
	ResolvedRuntimeContributions,
	RuntimeLearningContribution,
	RuntimeLearningPresentation,
	RuntimeProductAccessDeniedEvent,
	RuntimeProductBranding,
	RuntimeProductHostServices,
	RuntimeProductIntegration,
	RuntimeProductNarratorAdapter,
	RuntimeProductTextGenerationOptions,
	RuntimeProductTextGenerationRequest,
	RuntimeProductTextGenerationResult,
	RuntimeProductTextGenerationStatus,
	RuntimeProductTextGenerationUnavailableCode,
	RuntimeProductTextMessage,
	RuntimeProductTextModelRole,
	RuntimeProductToolRoutineContribution,
	RuntimeProductToolRoutineMode,
	RuntimeResolveContext,
} from "./product-host";
import type { RuntimeProductHostServices } from "./product-host";

async function loadRuntimeProductHostServices(): Promise<RuntimeProductHostServices> {
	const { runtimeProductHostServices: services } = await import(
		"../../narrafork-runtime-private/server/lib/product-host/text-generation"
	);
	return services;
}

/**
 * Runtime-owned server-side text generation for authenticated product routes.
 *
 * Model choice (configured default / summary model), provider routing, retries
 * and per-user usage accounting stay inside the Runtime; the product passes the
 * authenticated user id and never touches provider credentials. Loaded lazily
 * for the same reason as deleteProjectById: evaluating the agent/provider graph
 * during product bootstrap would lock product-host before main.ts registers
 * the NovelFork integration.
 */
export const runtimeProductHostServices: RuntimeProductHostServices = {
	async getTextGenerationStatus(modelRole) {
		return (await loadRuntimeProductHostServices()).getTextGenerationStatus(modelRole);
	},
	async generateText(request, options) {
		return (await loadRuntimeProductHostServices()).generateText(request, options);
	},
};

export {
	AppError,
	NotFoundError,
	ValidationError,
} from "../../narrafork-runtime-private/server/lib/errors";

export type ToolContext = RuntimeToolContext;
export type ToolResult = RuntimeToolResult;

/** Product tool-risk metadata is deliberately independent of Runtime internals. */
export type RuntimeToolRisk = "read" | "draft-write" | "confirmed-write" | "destructive";

/**
 * Runtime accepts arbitrary tool metadata at execution time; this narrow public
 * contract preserves the product-owned renderer and risk fields without making
 * the product depend on Runtime's private metadata implementation.
 */
export interface RuntimeToolMetadata {
	runtimePluginId?: string;
	runtimeRisk?: RuntimeToolRisk;
	runtimeRenderer?: string;
}

export type ToolDefinition = Omit<RuntimeToolDefinition, "metadata"> & {
	metadata?: RuntimeToolDefinition["metadata"] & RuntimeToolMetadata;
};

export type { NarratorServerMessage } from "../../narrafork-runtime-private/server/websocket/narrator-ws-types";

import {
	getLearningCategories as getRuntimeLearningCategories,
	getLearningDoc as getRuntimeLearningDoc,
	getLearningDocSummaries as getRuntimeLearningDocSummaries,
	searchLearningDocs as searchRuntimeLearningDocs,
	type LearningCategory,
	type LearningDoc,
	type LearningDocSummary,
} from "../../narrafork-runtime-private/shared/learning-content";
import type { RuntimeLearningContribution } from "./product-host";

export function getLearningCategories(
	localeInput?: string | null,
	contributions?: readonly RuntimeLearningContribution[],
): LearningCategory[] {
	const base = getRuntimeLearningCategories(localeInput);
	if (!contributions) return base;
	const locale = localeInput === "en" ? "en" : "zh-CN";
	const extra: LearningCategory[] = contributions.flatMap((c) =>
		c.categories.map((cat) => ({
			id: cat.id,
			label: typeof cat.label === "string" ? cat.label : cat.label[locale] ?? cat.label["zh-CN"] ?? "",
			title: typeof cat.label === "string" ? cat.label : cat.label[locale] ?? cat.label["zh-CN"] ?? "",
			description: typeof cat.description === "string" ? cat.description : cat.description[locale] ?? cat.description["zh-CN"] ?? "",
		})),
	);
	return [...base, ...extra];
}

export function getLearningDocSummaries(
	localeInput?: string | null,
	contributions?: readonly RuntimeLearningContribution[],
): LearningDocSummary[] {
	const base = getRuntimeLearningDocSummaries(localeInput);
	if (!contributions) return base;
	const locale = localeInput === "en" ? "en" : "zh-CN";
	const extra: LearningDocSummary[] = contributions.flatMap((c) =>
		c.docs.map((doc) => ({
			id: doc.id,
			category: doc.category,
			title: typeof doc.title === "string" ? doc.title : doc.title[locale] ?? doc.title["zh-CN"] ?? "",
			summary: typeof doc.summary === "string" ? doc.summary : doc.summary[locale] ?? doc.summary["zh-CN"] ?? "",
			tags: [...(doc.tags ?? [])],
			routes: [],
			actions: [],
		})),
	);
	return [...base, ...extra];
}

export function searchLearningDocs(
	query: string,
	localeInput?: string | null,
	contributions?: readonly RuntimeLearningContribution[],
): LearningDocSummary[] {
	const base = searchRuntimeLearningDocs(query, localeInput);
	if (!contributions) return base;
	const locale = localeInput === "en" ? "en" : "zh-CN";
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	const summaries = getLearningDocSummaries(localeInput, contributions);
	if (terms.length === 0) return summaries;
	return summaries.filter((doc) => {
		const full = getLearningDoc(doc.id, locale, contributions);
		const fullText = full
			? `${full.title} ${full.summary} ${full.tags.join(" ")} ${full.sections.map((s) => `${s.title} ${s.body}`).join(" ")}`
			: `${doc.title} ${doc.summary} ${doc.tags.join(" ")}`;
		const text = fullText.toLowerCase();
		return terms.every((term) => text.includes(term));
	});
}

/** Product wrapper adding support for contributed learning modules. */
export function getLearningDoc(
	id: string,
	localeInput?: string | null,
	contributions?: readonly RuntimeLearningContribution[],
): LearningDoc | null {
	const doc = getRuntimeLearningDoc(id, localeInput);
	if (doc) return doc;
	if (!contributions) return null;
	for (const contribution of contributions) {
		const match = contribution.docs.find((d) => d.id === id);
		if (match) {
			const locale = localeInput === "en" ? "en" : "zh-CN";
			return {
				id: match.id,
				category: match.category,
				title: typeof match.title === "string" ? match.title : match.title[locale] ?? match.title["zh-CN"] ?? "",
				summary: typeof match.summary === "string" ? match.summary : match.summary[locale] ?? match.summary["zh-CN"] ?? "",
				tags: [...(match.tags ?? [])],
				sections: match.sections.map((s) => ({
					title: typeof s.title === "string" ? s.title : s.title[locale] ?? s.title["zh-CN"] ?? "",
					body: typeof s.body === "string" ? s.body : s.body[locale] ?? s.body["zh-CN"] ?? "",
				})),
				workflow: match.workflow ? match.workflow.map((w) => (typeof w === "string" ? w : w[locale] ?? w["zh-CN"] ?? "")) : [],
				bestPractices: match.bestPractices ? match.bestPractices.map((b) => (typeof b === "string" ? b : b[locale] ?? b["zh-CN"] ?? "")) : [],
				pitfalls: match.pitfalls ? match.pitfalls.map((p) => (typeof p === "string" ? p : p[locale] ?? p["zh-CN"] ?? "")) : [],
				agentHints: match.agentHints ? match.agentHints.map((a) => (typeof a === "string" ? a : a[locale] ?? a["zh-CN"] ?? "")) : [],
				actions: [],
			};
		}
	}
	return null;
}
export type {
	LearningCategory,
	LearningDoc,
	LearningDocSummary,
} from "../../narrafork-runtime-private/shared/learning-content";

export { getDbDir, getDbPath } from "../../narrafork-runtime-private/server/db/connection";
export { db } from "../../narrafork-runtime-private/server/db";
export {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
	users,
} from "../../narrafork-runtime-private/server/db/schema";

export { generateId } from "../../narrafork-runtime-private/server/lib/id";
export { logger } from "../../narrafork-runtime-private/server/lib/logger";
export { saveSettings, settings } from "../../narrafork-runtime-private/server/lib/settings";
export { FOLLOW_DEFAULT_MODEL } from "../../narrafork-runtime-private/server/lib/settings/provider";
export type {
	McpToolPermission,
	NarraForkSettings,
} from "../../narrafork-runtime-private/server/lib/settings";

/** Product-scoped MCP permission overrides, persisted with trusted project settings. */
export interface ProjectMcpServerOverride {
	serverId: string;
	defaultBehavior?: RuntimeMcpToolPermission["behavior"];
	toolPermissions?: RuntimeMcpToolPermission[];
}

export { requireAdmin } from "../../narrafork-runtime-private/server/middleware/auth";

export {
	loadGlobalPrompt,
	writeGlobalPrompt,
} from "./global-prompt";
export type {
	GlobalPromptCandidate,
	GlobalPromptPathOptions,
	LoadedGlobalPrompt,
} from "./global-prompt";

export {
	createHookSchema,
	createProjectSkillSchema,
	updateHookSchema,
	updateProjectSkillSchema,
} from "../../narrafork-runtime-private/server/lib/validators";

export { hookService } from "../../narrafork-runtime-private/server/services/hook-service";
export type {
	AttentionReason,
	HookEvent,
	HookInput,
	HookResult,
} from "../../narrafork-runtime-private/server/services/hook-service";

/** 可选工具套路的三档模式读写（Runtime 自己的 settings / 项目层都用这一套，旧白名单 / 黑名单随之同步）。 */
export {
	applyToolRoutineMode,
	clearToolRoutineMode,
	normalizeToolRoutineMode,
} from "../../narrafork-runtime-private/shared/routine-modes";
export type {
	ResolvedRoutineModeConfig,
	RoutineModeConfig,
} from "../../narrafork-runtime-private/shared/routine-modes";

export {
	disableRoutineForProject,
	enableRoutineForProject,
	getProjectRoutineStatusesWithOverride,
	resetRoutineForProject,
	setToolRoutineModeForProject,
} from "../../narrafork-runtime-private/server/services/routine-service";
export type {
	ProjectRoutineStatus,
	RoutineStatus,
} from "../../narrafork-runtime-private/server/services/routine-service";

export { skillService } from "../../narrafork-runtime-private/server/services/skill-service";
export type {
	SkillInfo,
	SkillSource,
} from "../../narrafork-runtime-private/server/services/skill-service";

/**
 * 插件管理器单例（懒加载）：它的模块图上挂着 app.ts 的早期求值，
 * 若从桥顶层静态导入，Runtime 还没完成产品集成注册就先求值，启动即锁死
 * （registerRuntimeProductIntegration 触发 locked 报错）。
 * 因此只提供运行时按需 import 的取函数，调用时 Runtime 早已启动完毕。
 */
export async function getPluginManager(): Promise<typeof import("../../narrafork-runtime-private/server/services/plugin-manager").pluginManager> {
	const mod = await import("../../narrafork-runtime-private/server/services/plugin-manager");
	return mod.pluginManager;
}

/**
 * 懒加载「为叙述者启用一个可选工具」：与 /load 走同一个 Runtime 加载通道
 * （changeLoadedToolGroup）。静态 import 会在产品 bootstrap 期求值 Runtime 服务
 * 模块图并锁死 product-host，所以只在运行时按需 import。产品用它把工作流当前工序
 * 要求、但档位为「自动」的小说工具就地装入会话，让工序收窄下的工具无需先经 ToolSearch。
 * 传入的是线上名（wire name，点号换下划线）；幂等，已启用时返回 already_loaded。
 * 注意：不能走 narrator-session 的 loadOptionalTool——它只认内置可选工具清单，
 * 产品贡献的工具不在其中。
 */
export async function loadOptionalToolForNarrator(
	narratorId: string,
	toolName: string,
): Promise<"loaded" | "loaded_new_epoch" | "already_loaded" | "denied" | "denied_trait" | "denied_admin" | "unloaded" | "not_loaded"> {
	const { changeLoadedToolGroup } = await import(
		"../../narrafork-runtime-private/server/services/tool-loading-service"
	);
	return changeLoadedToolGroup(
		narratorId,
		{ id: toolName, description: toolName, toolNames: [toolName] },
		true,
	);
}

/**
 * Lazy-load project teardown. A static re-export would evaluate
 * chapter/git services during product bootstrap and lock product-host
 * before main.ts can register the NovelFork integration.
 *
 * Delegates to the Runtime's own teardown (the same function behind
 * DELETE /api/projects/:id), so book deletion follows the Runtime schema as it evolves.
 */
/**
 * 按年龄清空旧工具调用的输入/输出（Runtime「设置 › 存储」里的同一个清理，默认 180 天）。
 * 只把 payload 置空，不删行；文件历史回放用的检查点行不动。延迟加载，避免启动期求值清理服务。
 */
export async function clearAgedToolCallPayloads(
	olderThanDays: number,
): Promise<{ changed: boolean; toolCalls: number; approxBytes: number; freedBytes: number }> {
	const { databaseCleanupService } = await import(
		"../../narrafork-runtime-private/server/services/database-cleanup-service"
	);
	const result = await databaseCleanupService.executeCleanup("toolCallPayloads", { olderThanDays });
	return {
		changed: result.changed,
		toolCalls: result.counts.toolCalls ?? 0,
		approxBytes: result.approxBytes,
		freedBytes: result.freedBytes,
	};
}

export async function deleteProjectById(id: string): Promise<void> {
	const { deleteProjectById: deleteRuntimeProjectById } = await import(
		"../../narrafork-runtime-private/server/routes/projects"
	);
	await deleteRuntimeProjectById(id);
}
