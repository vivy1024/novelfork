import { createHash } from "node:crypto";
import { formatHumanReadableModelError } from "@vivy1024/novelfork-core/utils/human-model-errors";
import {
	db,
	narratorToolCalls,
	runtimeProductHostServices,
	skillService,
	type ContributedToolPermissionPolicy,
	type RuntimeToolRisk,
	type SessionPermissionMode,
	type ToolContext,
	type ToolDefinition,
	type ToolResult,
	type ToolVisibility,
	type ResolvedRuntimeContributions,
	type RuntimeProductToolRoutineContribution,
	type RuntimeResolveContext,
} from "@vivy1024/narrafork-runtime-bridge";
import { and, desc, eq } from "@vivy1024/narrafork-runtime-bridge/runtime-db";
import {
	RuntimePluginHost,
	type PortableJsonValue,
	type RuntimeResolveContext as PluginRuntimeResolveContext,
	type RuntimeResourceBinding as PluginRuntimeResourceBinding,
	type RuntimeToolContribution,
	type ToolExecutionContext as PluginToolExecutionContext,
} from "@vivy1024/novelfork-core/plugins";
import {
	NOVEL_RUNTIME_CONTRIBUTION,
	getNovelToolPermissionPolicy,
	listNovelToolRoutines,
} from "@vivy1024/novelfork-novel-plugin";
import {
	buildAvailableSubagentsPrompt,
	SUBAGENT_ROSTER_EXTENSION_ID,
} from "@vivy1024/novelfork-novel-plugin/engine";
import { z } from "zod/v4";
import {
	contextIndexCardExtension,
	explainWorkerWorkflowDenial,
	explainWorkflowDenial,
	explainWorkflowLookupFailure,
	findActiveWorkflowRun,
	isToolVisibleDuringRun,
	isToolVisibleForWorker,
	lookupActiveWorkflowRun,
	resolveWorkerWorkflowGate,
	resolveWorkflowDelegation,
	resolveDelegatedTemplateName,
	isDelegatedRunTool,
	workflowDelegatedExtension,
	workflowPromptExtension,
	workflowWorkerExtension,
	writingInjectionPreserveExtension,
} from "./workflow-run-gate";
import { workbenchFocusExtension } from "../services/workbench-focus";
import {
	auditWorkflowDraftWrites,
	draftWriteAuditPhase,
	type DraftWriteAuditSeams,
} from "./workflow-draft-write-audit";
import {
	assertGenerationHasContent,
	withReasoningExhaustionDiagnostic,
} from "../services/reasoning-exhausted-diagnostic";

const FORBIDDEN_MODEL_FIELDS = new Set([
  "bookId",
  "sessionId",
  "bookRoot",
  "skipContextGate",
  "writePreflight",
]);

function findForbiddenModelField(value: unknown, path = "$input"): string | null {
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			const nested = findForbiddenModelField(value[index], `${path}[${index}]`);
			if (nested) return nested;
		}
		return null;
	}
	if (!value || typeof value !== "object") return null;
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		const childPath = `${path}.${key}`;
		if (FORBIDDEN_MODEL_FIELDS.has(key)) return childPath;
		const nested = findForbiddenModelField(child, childPath);
		if (nested) return nested;
	}
	return null;
}

/**
 * Clone JSON Schema objects into closed-world input schemas for model-originated values.
 *
 * 只收紧声明了 properties 且未显式标为 `additionalProperties: true` 的对象。
 * 动态 KV 载荷对象（如 jingwei_write.fields / fieldsPatch、workflow_step.payload、
 * workflow_manage.ops[].patch 等）即使为了兼容 Gemini 协议补了示例 properties，
 * 也需要保留开放性，避免模型写入合法自定义字段时被拒收；宿主字段走私仍由
 * findForbiddenModelField 递归拦截。
 */
function closeSchemaObjects(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(closeSchemaObjects);
	if (!value || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	const normalized: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(source)) {
		normalized[key] = closeSchemaObjects(child);
	}
	const declaresProperties = Boolean(
		source.properties && typeof source.properties === "object" && !Array.isArray(source.properties),
	);
	if (source.type === "object" && declaresProperties && source.additionalProperties !== true) {
		normalized.additionalProperties = false;
	}
	return normalized;
}

/**
 * 兜底剥离部分上游网关（如 Gemini/Antigravity 兼容层）向未声明 `reason` 的对象
 * 注入的合成占位键 `reason`（`"Reason for calling this tool"`）。
 * 仅在该对象 schema 本身未声明 `reason` 属性、且输入里 `reason` 为字符串时剥离，
 * 避免影响合法声明了 `reason` 字段的工具（如 jingwei_write、memory_events 等）。
 */
function stripGatewaySyntheticReason(value: unknown, schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return value;
	const schemaObj = schema as Record<string, unknown>;
	if (Array.isArray(value)) {
		return schemaObj.items ? value.map((item) => stripGatewaySyntheticReason(item, schemaObj.items)) : value;
	}
	if (!value || typeof value !== "object") return value;
	const props =
		schemaObj.properties && typeof schemaObj.properties === "object" && !Array.isArray(schemaObj.properties)
			? (schemaObj.properties as Record<string, unknown>)
			: undefined;
	const inputObj = value as Record<string, unknown>;
	let mutated = false;
	const next: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(inputObj)) {
		if (
			key === "reason" &&
			typeof child === "string" &&
			props !== undefined &&
			!Object.prototype.hasOwnProperty.call(props, "reason") &&
			schemaObj.additionalProperties !== true
		) {
			mutated = true;
			continue;
		}
		const childSchema = props?.[key];
		const cleanedChild = childSchema ? stripGatewaySyntheticReason(child, childSchema) : child;
		if (cleanedChild !== child) mutated = true;
		next[key] = cleanedChild;
	}
	return mutated ? next : value;
}

function isPortableJsonValue(value: unknown, ancestors = new WeakSet<object>()): value is PortableJsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (!value || typeof value !== "object") return false;
	if (ancestors.has(value)) return false;
	ancestors.add(value);
	try {
		return Array.isArray(value)
			? value.every((entry) => isPortableJsonValue(entry, ancestors))
			: Object.values(value).every((entry) => isPortableJsonValue(entry, ancestors));
	} finally {
		ancestors.delete(value);
	}
}

function skillNameFromToolInput(input: unknown): string | null {
	if (!input || typeof input !== "object" || Array.isArray(input)) return null;
	const record = input as Record<string, unknown>;
	const value = record.skill ?? record.name;
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function contentHash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/**
 * Skill evidence is derived from successful Skill calls of this narrator, never
 * from model-provided fields. The adapter snapshots it into the product tool
 * context so writing tools can prove that the same Runtime Agent loaded a
 * relevant skill earlier in this session.
 */
async function loadRuntimeLoadedSkills(
	narratorId: string,
	bookRoot: string,
): Promise<readonly { name: string; loadedAt: string; contentHash?: string }[]> {
	const rows = await db
		.select({
			inputJson: narratorToolCalls.inputJson,
			completedAt: narratorToolCalls.completedAt,
		})
		.from(narratorToolCalls)
		.where(and(
			eq(narratorToolCalls.narratorId, narratorId),
			eq(narratorToolCalls.toolName, "Skill"),
			eq(narratorToolCalls.status, "success"),
		))
		.orderBy(desc(narratorToolCalls.completedAt))
		.limit(200);

	const loaded = new Map<string, { name: string; loadedAt: string; contentHash?: string }>();
	for (const row of rows) {
		const name = skillNameFromToolInput(row.inputJson);
		if (!name || loaded.has(name)) continue;
		const loadedAt = typeof row.completedAt === "string" && row.completedAt.trim()
			? row.completedAt
			: new Date(0).toISOString();
		const skill = await skillService.loadSkillByName(bookRoot, name).catch(() => null);
		loaded.set(name, {
			name,
			loadedAt,
			...(skill?.content ? { contentHash: contentHash(skill.content) } : {}),
		});
	}
	return [...loaded.values()];
}

/** Convert the Runtime bridge's broad binding payload into the portable plugin contract. */
function toPluginRuntimeResolveContext(
	context: RuntimeResolveContext,
): PluginRuntimeResolveContext | null {
	const resourceBindings: Record<string, PluginRuntimeResourceBinding> = {};
	for (const [id, binding] of Object.entries(context.resourceBindings)) {
		if (
			!binding ||
			typeof binding !== "object" ||
			Array.isArray(binding) ||
			typeof binding.kind !== "string" ||
			typeof binding.root !== "string" ||
			!isPortableJsonValue(binding)
		) {
			return null;
		}
		resourceBindings[id] = binding as PluginRuntimeResourceBinding;
	}
	return {
		runtimeProjectId: context.runtimeProjectId,
		projectRoot: context.projectRoot,
		projectType: context.projectType,
		enabledPluginIds: context.enabledPluginIds,
		...(context.sessionId ? { sessionId: context.sessionId } : {}),
		resourceBindings,
	};
}

export interface NovelBindingDiagnosis {
	readonly status: "unbound" | "trusted" | "untrusted";
	readonly reason?: string;
	readonly explanation?: string;
	readonly binding?: { readonly bookId: string; readonly bookRoot: string };
}

export interface NovelRuntimeBindingResolver {
	resolveForNarrator(narratorId: string): Promise<RuntimeResolveContext | null>;
	/**
	 * Optional. When present, a failed contribution resolution can tell an
	 * author-facing broken binding apart from a narrator that was never bound.
	 */
	diagnoseForNarrator?(narratorId: string): Promise<NovelBindingDiagnosis>;
}

/** Reports a broken book binding once per narrator+reason, so it cannot spam a turn loop. */
export interface NovelBindingDiagnosticSink {
	(event: {
		readonly narratorId: string;
		readonly reason: string;
		readonly explanation: string;
		readonly bookId?: string;
		readonly bookRoot?: string;
	}): void;
}

function defaultBindingDiagnosticSink(event: {
	narratorId: string;
	reason: string;
	explanation: string;
	bookId?: string;
	bookRoot?: string;
}): void {
	// Lazy import keeps the product adapter usable in unit tests that never boot
	// the Runtime logger.
	void import("@vivy1024/narrafork-runtime-bridge")
		.then(({ logger }) => {
			logger.error("Novel domain tools unavailable: book binding is not trusted", event);
		})
		.catch(() => {
			// A missing logger must never break tool resolution.
		});
}

const RUNTIME_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

/**
 * 工具结果里写给模型看的说明性字段：出口处把其中的目录工具名换成线上名。
 * 与 explanation 契约（what / why / next / action / suggestedAction）和顶层 summary / error 对齐。
 */
const MODEL_FACING_RESULT_TEXT_KEYS: ReadonlySet<string> = new Set([
	"summary",
	"error",
	"message",
	"what",
	"why",
	"next",
	"action",
	"suggestedAction",
	"hint",
]);

type RuntimeToolNameAlias = Readonly<{
	canonical: string;
	wire: string;
}>;

export function toRuntimeToolName(canonicalName: string): string {
	return canonicalName.replace(/\./g, "_");
}

function createRuntimeToolNameAliases(): Readonly<{
	aliases: readonly RuntimeToolNameAlias[];
	canonicalToWire: ReadonlyMap<string, string>;
	wireToCanonical: ReadonlyMap<string, string>;
}> {
	const aliases: RuntimeToolNameAlias[] = [];
	const canonicalToWire = new Map<string, string>();
	const wireToCanonical = new Map<string, string>();

	for (const tool of NOVEL_RUNTIME_CONTRIBUTION.tools ?? []) {
		const canonical = tool.definition.name;
		const wire = toRuntimeToolName(canonical);
		if (!RUNTIME_TOOL_NAME_PATTERN.test(wire)) {
			throw new Error(`小说工具名不符合 Runtime provider 约束：${canonical} -> ${wire}`);
		}
		const previousCanonical = wireToCanonical.get(wire);
		if (previousCanonical && previousCanonical !== canonical) {
			throw new Error(`小说工具名归一化冲突：${previousCanonical} 与 ${canonical} 都映射到 ${wire}`);
		}
		canonicalToWire.set(canonical, wire);
		wireToCanonical.set(wire, canonical);
		aliases.push({ canonical, wire });
	}

	return {
		aliases: aliases.sort((left, right) => right.canonical.length - left.canonical.length),
		canonicalToWire,
		wireToCanonical,
	};
}

/** 可信绑定里的书籍 id；只认宿主解析出的 novel.book 绑定。 */
function boundBookId(context: RuntimeResolveContext | null): string | undefined {
	const binding = context?.resourceBindings["novel.book"] as { bookId?: unknown } | undefined;
	return typeof binding?.bookId === "string" && binding.bookId.trim() ? binding.bookId : undefined;
}

/** 可信绑定里的书籍目录；同样只认宿主解析出的 novel.book 绑定。 */
function boundBookRoot(context: RuntimeResolveContext | null): string | undefined {
	const binding = context?.resourceBindings["novel.book"] as { root?: unknown } | undefined;
	return typeof binding?.root === "string" && binding.root.trim() ? binding.root : undefined;
}

/** 服务端校验用的 schema：贡献给了完整 schema 就用它，否则用展示给模型的那份。 */
function validationSchemaOf(definition: RuntimeToolContribution["definition"]): object {
	return definition.validationInputSchema ?? definition.inputSchema;
}

function toRuntimeRisk(risk: string | undefined): RuntimeToolRisk {
	if (risk === "read" || risk === "draft-write" || risk === "confirmed-write" || risk === "destructive") return risk;
	// An incomplete or future contribution must not silently become a read tool.
	return "confirmed-write";
}

function errorResult(
	error: string,
	summary: string,
	toolName: string,
	metadata: Record<string, unknown> = {},
): ToolResult {
	return {
		output: JSON.stringify({ ok: false, error, summary }),
		isError: true,
		metadata: {
			runtimePluginId: NOVEL_RUNTIME_CONTRIBUTION.id,
			toolName,
			...metadata,
		},
	};
}

/**
 * Private Runtime trust boundary for portable NovelFork contributions.
 *
 * Tool input is always parsed from the contribution's JSON Schema before a
 * handler runs. Resource bindings and session identity come exclusively from
 * the trusted narrator binding resolver, never from model tool input.
 */
export class NovelRuntimeHostAdapter {
	readonly host = new RuntimePluginHost();
	private readonly validators = new WeakMap<object, z.ZodType>();
	private readonly reportedBindingFailures = new Set<string>();
	private readonly toolNameAliases = createRuntimeToolNameAliases();

	constructor(
		private readonly bindings: NovelRuntimeBindingResolver,
		private readonly diagnosticSink: NovelBindingDiagnosticSink = defaultBindingDiagnosticSink,
		/** 草稿写盘审计的取证接缝（测试用）；生产走 Runtime 库与工作流存储。 */
		private readonly draftWriteAuditSeams: DraftWriteAuditSeams = {},
	) {
		this.host.register(NOVEL_RUNTIME_CONTRIBUTION);
	}

	async resolve(narratorId: string): Promise<RuntimeResolveContext | null> {
		return this.bindings.resolveForNarrator(narratorId);
	}

	async resolveContribution(narratorId: string): Promise<ResolvedRuntimeContributions | null> {
		const context = await this.resolve(narratorId);
		const pluginContext = context ? toPluginRuntimeResolveContext(context) : null;
		const resolved = pluginContext ? this.host.resolve(pluginContext) : null;
		// An empty contribution is what strips every novel domain tool from the
		// session. Report the author-facing cause instead of failing silently.
		if (!resolved) {
			await this.reportUnresolvedBinding(narratorId);
			return null;
		}

		const basePromptExtensions = resolved.promptExtensions.map((extension) => ({
			...extension,
			content: this.toModelFacingText(extension.content),
		}));

		// 创作工作流：有进行中的运行时注入工序简报，并把可见的小说工具收窄到本工序。
		// 每趟对话开始时 Runtime 都会重新调用这里，工序推进后下一趟即按新工序生效。
		// 这里只决定「本趟露出哪些」：Runtime 把返回的工具名当可见性过滤，会话启用了哪些
		// 小说工具仍由套路模式与 /load 决定，收窄不会抹掉作者的手动加载。
		//
		// 工人侧按书判定：工人没有自己的运行行，领导者那条路查不到它，照抄等于不设防。
		const bookId = boundBookId(context);
		const workerGate = await resolveWorkerWorkflowGate(narratorId, bookId);
		const controllingRun = workerGate.kind === "controlled" ? workerGate.run : null;
		const run = controllingRun ?? findActiveWorkflowRun(narratorId, bookId);
		// 领导者派出的内置子代理：简报只讲分给它的工序（它可以提交那道工序的产物），
		// 不用工人简报——后者叫它别提交，与内置子代理的职责相反。
		const delegation = controllingRun ? await resolveWorkflowDelegation(narratorId, bookId) : null;
		const delegatedDisplayName = delegation
			? await resolveDelegatedTemplateName(boundBookRoot(context), delegation.template)
			: undefined;
		const workflowExtension = delegation
			? workflowDelegatedExtension(delegation.run, delegation.template, delegatedDisplayName)
			: controllingRun
				? workflowWorkerExtension(controllingRun)
				: run
					? workflowPromptExtension(run)
					: null;
		// 资料索引卡（T4.7）：会话压缩折叠历史时它随本趟重建，模型随时可以按卡重取原文。
		const indexCardExtension = contextIndexCardExtension(bookId);
		// 写作注入保留件（T4.7 尾巴）：最近一次写作注入的原文快照同通道重建，压缩后案头仍有原件。
		const bookRoot = boundBookRoot(context);
		const preserveExtension = await writingInjectionPreserveExtension(bookRoot, bookId);
		// 当前画布焦点（T2.4）：独立 extensionId，不污染小说核心提示缓存。
		const focusExtension = workbenchFocusExtension(bookId);
		// 可用写作帮手动态名册（P3）：只对领导者/主叙述者注入（子代理/工人不能再委派，不注入）。
		const subagentRosterPrompt =
			!controllingRun && !delegation && bookRoot
				? await buildAvailableSubagentsPrompt(bookRoot).catch(() => null)
				: null;
		const subagentRosterExtension = subagentRosterPrompt
			? { id: SUBAGENT_ROSTER_EXTENSION_ID, content: this.toModelFacingText(subagentRosterPrompt) }
			: null;
		const visibleTools = controllingRun
			? resolved.tools.filter((tool) => (delegation !== null && isDelegatedRunTool(tool.definition.name)) || isToolVisibleForWorker(
				workerGate,
				tool.definition.name,
				toRuntimeRisk(tool.definition.risk),
			))
			: run
				? resolved.tools.filter((tool) => isToolVisibleDuringRun(
					run,
					tool.definition.name,
					toRuntimeRisk(tool.definition.risk),
				))
				: resolved.tools;

		// 工序收窄下的「自动档直用」兼容：本趟可见的小说工具若其套路档位为 auto，
		// 会话启动时不会被预装，模型即便看到它也调不动。这里把工作流运行期间可见、
		// 但尚未启用的工具就地 /load（走 Runtime 自己的 loadOptionalTool 通道，声明以
		// 前缀保持兼容的方式追加进历史，等同模型自己 ToolSearch 加载）。只在有运行/
		// 收窄时做这件事：无工作流运行时 auto 工具仍是「ToolSearch 按需发现」，
		// 不为每趟白付预装体积。加载是幂等的，已启用时立即返回，失败不阻塞对话。
		if (run || controllingRun) {
			await this.ensureVisibleToolsLoaded(
				narratorId,
				visibleTools.map((tool) => tool.definition.name),
			);
		}

		// Runtime later validates the final provider-facing name with
		// /^[A-Za-z0-9_-]{1,64}$/, so the product boundary must expose wire names
		// here rather than letting dotted catalog names disappear at the last step.
		const appendedExtensions = [
			...(subagentRosterExtension ? [subagentRosterExtension] : []),
			...(indexCardExtension ? [{ ...indexCardExtension, content: this.toModelFacingText(indexCardExtension.content) }] : []),
			...(preserveExtension ? [{ ...preserveExtension, content: this.toModelFacingText(preserveExtension.content) }] : []),
			...(focusExtension ? [{ ...focusExtension, content: this.toModelFacingText(focusExtension.content) }] : []),
			...(workflowExtension ? [{ ...workflowExtension, content: this.toModelFacingText(workflowExtension.content) }] : []),
		];
		return {
			...resolved,
			tools: visibleTools.map((tool) => ({
				...tool,
				definition: {
					...tool.definition,
					name: this.toWireToolName(tool.definition.name),
				},
			})),
			promptExtensions: appendedExtensions.length > 0
				? [...basePromptExtensions, ...appendedExtensions]
				: basePromptExtensions,
		};
	}

	/**
	 * 工序收窄下的 auto 工具就地加载（幂等、尽力而为）：
	 * 档位为 auto 的小说工具不经会话预装，工序要求它们时模型若没有先 ToolSearch 就调不动。
	 * 这里在每趟组装时把可见工具按线上名逐个 /load；已启用时 Runtime 直接返回 already_loaded，
	 * 未启用时声明以追加方式进历史，当趟即可执行（含并行调用）。任何一个加载失败只记日志，
	 * 不拦对话——模型仍可显式 ToolSearch 兜底。
	 */
	private async ensureVisibleToolsLoaded(
		narratorId: string,
		canonicalNames: readonly string[],
	): Promise<void> {
		const { loadOptionalToolForNarrator } = await import("@vivy1024/narrafork-runtime-bridge");
		await Promise.all(
			canonicalNames.map(async (canonical) => {
				const wire = this.toWireToolName(canonical);
				try {
					await loadOptionalToolForNarrator(narratorId, wire);
				} catch (error) {
					// 加载失败只记日志不拦对话：模型仍可显式 ToolSearch 兜底。
					void import("@vivy1024/narrafork-runtime-bridge")
						.then(({ logger }) =>
							logger.warn("novel tool autoload failed", {
								narratorId,
								tool: wire,
								error: error instanceof Error ? error.message : String(error),
							}),
						)
						.catch(() => {
							// 单测环境没有 Runtime logger；静默即可。
						});
				}
			}),
		);
	}

	/**
	 * Author-facing answer to "why does this book narrator have no novel tools?".
	 * Returns `unbound` for narrators that were never bound to a book.
	 */
	async diagnoseBinding(narratorId: string): Promise<NovelBindingDiagnosis> {
		if (!this.bindings.diagnoseForNarrator) {
			const context = await this.resolve(narratorId).catch(() => null);
			return { status: context ? "trusted" : "unbound" };
		}
		return this.bindings.diagnoseForNarrator(narratorId);
	}

	private async reportUnresolvedBinding(narratorId: string): Promise<void> {
		if (!this.bindings.diagnoseForNarrator) return;
		const diagnosis = await this.bindings.diagnoseForNarrator(narratorId).catch(() => null);
		// "unbound" is a normal standalone narrator, not a defect worth reporting.
		if (!diagnosis || diagnosis.status !== "untrusted") return;
		const reason = diagnosis.reason ?? "unknown";
		const key = `${narratorId}:${reason}`;
		if (this.reportedBindingFailures.has(key)) return;
		this.reportedBindingFailures.add(key);
		this.diagnosticSink({
			narratorId,
			reason,
			explanation: diagnosis.explanation ?? "书籍绑定未通过可信性校验，本会话不会加载小说领域工具。",
			...(diagnosis.binding ? { bookId: diagnosis.binding.bookId, bookRoot: diagnosis.binding.bookRoot } : {}),
		});
	}

	async resolveToolNames(narratorId: string): Promise<string[]> {
		const resolved = await this.resolveContribution(narratorId);
		return resolved ? resolved.tools.map((tool) => tool.definition.name) : [];
	}

	async promptExtensions(narratorId: string): Promise<readonly string[]> {
		const resolved = await this.resolveContribution(narratorId);
		return resolved ? resolved.promptExtensions.map((extension) => extension.content) : [];
	}

	private toWireToolName(canonicalName: string): string {
		return this.toolNameAliases.canonicalToWire.get(canonicalName) ?? canonicalName;
	}

	private toCanonicalToolName(wireName: string): string {
		return this.toolNameAliases.wireToCanonical.get(wireName) ?? wireName;
	}

	private toModelFacingText(text: string): string {
		let translated = text;
		for (const { canonical, wire } of this.toolNameAliases.aliases) {
			translated = translated.replaceAll(canonical, wire);
		}
		return translated;
	}

	/**
	 * 工具结果的出口翻译：handler 的说明文字（summary / explanation 的 next、action 等）写的是目录名，
	 * 这里统一换成模型拿到的线上名，免得模型照着去调一个不存在的点号工具。
	 * 只翻说明性字段（MODEL_FACING_RESULT_TEXT_KEYS），data 里的标识值（source、renderer、id 等）
	 * 原样保留：它们要被模型原样回传，或被前端结果卡片按值匹配。
	 */
	private toModelFacingResult<T extends { readonly summary?: string }>(result: T): T {
		const translate = (value: unknown, key: string | null): unknown => {
			if (typeof value === "string") {
				return key !== null && MODEL_FACING_RESULT_TEXT_KEYS.has(key) ? this.toModelFacingText(value) : value;
			}
			if (Array.isArray(value)) return value.map((item) => translate(item, key));
			if (!value || typeof value !== "object") return value;
			return Object.fromEntries(
				Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [childKey, translate(child, childKey)]),
			);
		};
		return translate(result, null) as T;
	}

	toolDefinitions(): ToolDefinition[] {
		return (NOVEL_RUNTIME_CONTRIBUTION.tools ?? []).map((tool) => this.toToolDefinition(tool));
	}

	getToolPermissionPolicy(toolName: string): ContributedToolPermissionPolicy | null {
		const policy = getNovelToolPermissionPolicy(this.toCanonicalToolName(toolName));
		if (!policy) return null;
		return {
			risk: policy.risk,
			enabledForModes: policy.enabledForModes,
			visibility: policy.visibility,
			...(policy.resolveRisk ? { resolveRisk: policy.resolveRisk } : {}),
		};
	}

	/**
	 * 可见性否决（只收窄，从不启用）：会话启用了哪些小说工具由 NarraFork 的套路模式、/load
	 * 与持久化加载决定；这里只在给了权限模式时按工具策略拦掉该模式不允许的工具。
	 * Runtime 自己的 toolFilter 已按同一份策略做模式判定，不传 context 时恒为 true。
	 */
	isToolAllowed(
		toolName: string,
		_enabledOptionalToolNames: ReadonlySet<string>,
		context?: Readonly<{ permissionMode?: SessionPermissionMode | string }>,
	): boolean {
		const policy = this.getToolPermissionPolicy(toolName);
		if (!policy || !context?.permissionMode) return true;
		const mode = context.permissionMode as SessionPermissionMode;
		return policy.enabledForModes.length === 0 || policy.enabledForModes.includes(mode);
	}

	/**
	 * 小说工具在 NarraFork「可选工具」里的套路：一个工具一个（id 与默认档位见 novel-plugin 的 tool-routines）。
	 * 只含真正贡献给 Runtime 的工具，名字用 Runtime 注册名（点号换成下划线）。
	 */
	toolRoutines(): RuntimeProductToolRoutineContribution[] {
		const contributed = (NOVEL_RUNTIME_CONTRIBUTION.tools ?? []).map((tool) => ({ name: tool.definition.name }));
		return listNovelToolRoutines(contributed).map((routine) => ({
			id: routine.id,
			nameEn: routine.nameEn,
			nameZh: routine.nameZh,
			descriptionEn: routine.descriptionEn,
			descriptionZh: routine.descriptionZh,
			toolNames: routine.toolNames.map((name) => this.toWireToolName(name)),
			defaultMode: routine.defaultMode,
		}));
	}

	async execute(
		toolName: string,
		input: Readonly<Record<string, unknown>>,
		execution:
			| string
			| Pick<
				ToolContext,
				"narratorId" | "provider" | "model" | "generateText" | "emitOutput" | "emitStructuredProgress" | "signal" | "userId"
			>,
	): Promise<ToolResult> {
		const narratorId = typeof execution === "string" ? execution : execution.narratorId;
		const canonicalToolName = this.toCanonicalToolName(toolName);
		const context = await this.resolve(narratorId);
		const pluginContext = context ? toPluginRuntimeResolveContext(context) : null;
		if (!context || !pluginContext) {
			return errorResult("missing-resource-binding", "缺少可信书籍绑定。", toolName, {
				runtimeCanonicalToolName: canonicalToolName,
			});
		}

		const resolved = this.host.resolve(pluginContext);
		const tool = resolved.tools.find((candidate) => candidate.definition.name === canonicalToolName);
		if (!tool) {
			return errorResult("runtime-tool-not-visible", "当前可信绑定下工具不可见。", toolName, {
				runtimeProjectId: context.runtimeProjectId,
				runtimeCanonicalToolName: canonicalToolName,
			});
		}

		const parsed = this.parseModelInput(tool, input, toolName);
		if (!parsed.success) {
			return errorResult("invalid-tool-input", parsed.summary, toolName, {
				runtimeProjectId: context.runtimeProjectId,
			});
		}

		const runtimeRisk = toRuntimeRisk(tool.definition.risk);
		const runtimeMetadata = {
			runtimeProjectId: context.runtimeProjectId,
			runtimeCanonicalToolName: canonicalToolName,
			runtimeRisk,
			...(tool.definition.renderer ? { runtimeRenderer: tool.definition.renderer } : {}),
		};

		// 创作工作流的权威约束：每次调用都查，本工序不允许的写入直接拒绝并说明原因。
		// 运行状态读不出来时对写类 fail-closed（可见性那侧仍按「没有运行」处理）。
		const bookId = boundBookId(context);
		const workerGate = await resolveWorkerWorkflowGate(narratorId, bookId);
		if (workerGate.kind === "unreadable") {
			const denial = explainWorkflowLookupFailure(canonicalToolName, runtimeRisk);
			if (denial) {
				return errorResult(
					"workflow-state-unavailable",
					this.toModelFacingText(`${denial.what}。${denial.why}。${denial.action}。`),
					toolName,
					{ ...runtimeMetadata, explanation: denial },
				);
			}
		}
		// 工人：本运行在跑期间不能直接写这本书。权威写入与工序产物只走领导者的叙述者，
		// 否则派出去的活可以绕过工序闸门把内容直接写进书里。
		if (workerGate.kind === "controlled") {
			const denial = explainWorkerWorkflowDenial(workerGate.run, canonicalToolName, runtimeRisk);
			if (denial) {
				return errorResult(
					"workflow-worker-disallowed",
					this.toModelFacingText(`${denial.what}。${denial.why}。${denial.action}。`),
					toolName,
					{ ...runtimeMetadata, workflowRunId: workerGate.run.id, explanation: denial },
				);
			}
		}
		const lookup = lookupActiveWorkflowRun(narratorId, bookId);
		if (!lookup.ok) {
			const denial = explainWorkflowLookupFailure(canonicalToolName, runtimeRisk);
			if (denial) {
				return errorResult(
					"workflow-state-unavailable",
					this.toModelFacingText(`${denial.what}。${denial.why}。${denial.action}。`),
					toolName,
					{ ...runtimeMetadata, explanation: denial },
				);
			}
		}
		const run = lookup.ok ? lookup.run : null;
		// 委派身份只交给工作流工具：它据此按领导者的运行、只放行与模板对应的当前工序。
		// 其它写类工具已被上面的工人闸门拦下，不会走到这里。
		const delegation = workerGate.kind === "controlled" && canonicalToolName.startsWith("workflow.")
			? await resolveWorkflowDelegation(narratorId, bookId)
			: null;
		if (run) {
			let effectiveRisk: RuntimeToolRisk = runtimeRisk;
			try {
				effectiveRisk = toRuntimeRisk(getNovelToolPermissionPolicy(canonicalToolName)?.resolveRisk?.(parsed.data) ?? runtimeRisk);
			} catch {
				// 动态风险解析失败时绝不降级。
				effectiveRisk = "confirmed-write";
			}
			const denial = explainWorkflowDenial(run, canonicalToolName, effectiveRisk, parsed.data);
			if (denial) {
				return errorResult(
					"workflow-step-disallowed",
					this.toModelFacingText(`${denial.what}。${denial.why}。${denial.action}。`),
					toolName,
					{ ...runtimeMetadata, workflowRunId: run.id, explanation: denial },
				);
			}
		}
		// 执笔 / 返修的原生 Write / Edit 不经过这里，事前拦不住；正文交稿与落盘前按 Runtime 的
		// 工具调用记录核对本轮写盘范围，越出本章草稿的不让推进（见 workflow-draft-write-audit）。
		const draftAuditPhase = draftWriteAuditPhase(canonicalToolName, parsed.data);
		const draftAuditRun = draftAuditPhase === "submit"
			? (delegation?.run ?? run)
			: draftAuditPhase === "commit"
				? run
				: null;
		if (draftAuditPhase && draftAuditRun) {
			const audit = await auditWorkflowDraftWrites({
				run: draftAuditRun,
				leaderNarratorId: delegation?.narratorId ?? narratorId,
				callerNarratorId: narratorId,
				bookRoot: context.resourceBindings["novel.book"]?.root ?? context.projectRoot,
				phase: draftAuditPhase,
			}, this.draftWriteAuditSeams);
			if (!audit.ok) {
				const denial = audit.explanation;
				return errorResult(
					audit.code,
					this.toModelFacingText(`${denial.what}。${denial.why}。${denial.action}。`),
					toolName,
					{
						...runtimeMetadata,
						workflowRunId: draftAuditRun.id,
						explanation: denial,
						...(audit.violations.length > 0 ? { outOfScopeWrites: audit.violations } : {}),
					},
				);
			}
		}
		try {
			const hostExecution = typeof execution === "string" ? undefined : execution;
			const bookRoot = context.resourceBindings["novel.book"]?.root ?? context.projectRoot;
			// Skill 生效证据只承认原生 Runtime Skill 工具在实际会话中的成功调用；
			// 项目目录里存在的文件不再被当作已加载（那会把目录当隐形 prompt）。
			const loadedSkills = await loadRuntimeLoadedSkills(narratorId, bookRoot);
			// Runtime 的 tool_output 是整段快照语义，而插件工具通常按阶段逐条调用 emitOutput(line)。
			// 在适配器层维护有界行缓冲，把每条进度累计拼成执行过程轨迹推送给前端，避免前一步瞬间被覆盖。
			const actorUserId =
				typeof hostExecution?.userId === "string" && hostExecution.userId.trim() ? hostExecution.userId : null;
			const progressLines: string[] = [];
			const rawEmitOutput = hostExecution?.emitOutput;
			const emitOutput = rawEmitOutput
				? (line: string) => {
					const text = this.toModelFacingText(line).trim();
					if (!text) return;
					if (progressLines[progressLines.length - 1] !== text) {
						progressLines.push(text);
						if (progressLines.length > 40) progressLines.shift();
					}
					rawEmitOutput(progressLines.join("\n"));
				}
				: undefined;
			const toolContext: PluginToolExecutionContext = {
				...pluginContext,
				sessionId: narratorId,
				...(delegation ? { delegatedBy: { narratorId: delegation.narratorId, template: delegation.template } } : {}),
				...(loadedSkills.length > 0 ? { loadedSkills } : {}),
				...(hostExecution?.provider && hostExecution.model
					? { model: { provider: hostExecution.provider, id: hostExecution.model } }
					: {}),
				// T4.3.3：推理耗尽（正文为空、输出额度被 reasoning token 花完）在适配层统一改写为
			// 可执行诊断，不再让插件侧笼统误报「模型返回空内容」。
			...(hostExecution?.generateText ? { generateText: withReasoningExhaustionDiagnostic(hostExecution.generateText) } : {}),
				...(actorUserId
					? {
						actorUserId,
						// 不随本轮取消的服务端模型（作者配置的默认模型，用量记到触发者名下），与网页端同源；
						// 供必须在本次工具调用之后继续运行的后台任务使用。
					backgroundGenerateText: async (request) => {
						// T4.3.3：正文为空 + 截断/有输出成本 → 直接抛推理耗尽诊断（见 reasoning-exhausted-diagnostic）。
						const generated = assertGenerationHasContent(
							await runtimeProductHostServices.generateText(
								{
									messages: request.messages,
									...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
									...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
									modelRole: "default",
								},
								{ userId: actorUserId },
							),
						);
						// 截断判定（如文风蒸馏的拆半重试）读 outputTruncated / usage，原样带出。
						const result: { text: string; outputTruncated?: boolean; usage?: typeof generated.usage } = {
							text: generated.text,
						};
						if (generated.outputTruncated) result.outputTruncated = true;
						if (generated.usage) result.usage = generated.usage;
						return result;
					},
					}
					: {}),
				...(emitOutput ? { emitOutput } : {}),
				...(hostExecution?.emitStructuredProgress
					? { emitStructuredProgress: hostExecution.emitStructuredProgress }
					: {}),
				...(hostExecution?.signal ? { signal: hostExecution.signal } : {}),
			};
			const result = this.toModelFacingResult(await tool.handler(parsed.data, toolContext));
			return {
				output: JSON.stringify(result),
				isError: !result.ok,
				title: result.summary,
				metadata: {
					runtimePluginId: NOVEL_RUNTIME_CONTRIBUTION.id,
					toolName,
					...runtimeMetadata,
				},
			};
		} catch (error) {
			if (
				(typeof execution !== "string" && execution.signal?.aborted) ||
				(error instanceof Error && error.name === "AbortError")
			) {
				throw error;
			}
			const humanError = formatHumanReadableModelError(error);
			return errorResult("runtime-tool-error", `${humanError.title}。${humanError.advice}`, toolName, {
				...runtimeMetadata,
				modelErrorAction: humanError.actionKind,
			});
		}
	}

	private toToolDefinition(tool: RuntimeToolContribution): ToolDefinition {
		const { definition } = tool;
		const wireToolName = this.toWireToolName(definition.name);
		const contributedPermission = this.getToolPermissionPolicy(definition.name);
		return {
			name: wireToolName,
			description: this.toModelFacingText(definition.description),
			// 模型看 inputSchema（可能已精简）；Runtime 执行前的参数校验与 execute 里的复核都用完整 schema。
			parameters: this.validatorFor(validationSchemaOf(definition)),
			rawJsonSchema: definition.inputSchema as Record<string, unknown>,
			execute: (args, ctx) => this.execute(wireToolName, args, ctx),
			metadata: {
				runtimePluginId: NOVEL_RUNTIME_CONTRIBUTION.id,
				runtimeCanonicalToolName: definition.name,
				runtimeRisk: toRuntimeRisk(definition.risk),
				...(contributedPermission ? { contributedPermission } : {}),
				...(definition.renderer ? { runtimeRenderer: definition.renderer } : {}),
			},
		};
	}

	private parseModelInput(
		tool: RuntimeToolContribution,
		input: Readonly<Record<string, unknown>>,
		toolName: string,
	): { success: true; data: Record<string, unknown> } | { success: false; summary: string } {
		const forbiddenPath = findForbiddenModelField(input);
		if (forbiddenPath) {
			return { success: false, summary: `工具参数不得包含宿主字段：${forbiddenPath}。` };
		}

		try {
			const parsed = this.validatorFor(validationSchemaOf(tool.definition)).safeParse(input);
			if (parsed.success) return { success: true, data: parsed.data as Record<string, unknown> };
			return { success: false, summary: `工具参数无效：${parsed.error.message}` };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { success: false, summary: `工具参数 schema 无效：${message}` };
		}
	}

	private validatorFor(inputSchema: object): z.ZodType {
		const existing = this.validators.get(inputSchema);
		if (existing) return existing;
		// Contributions may omit additionalProperties. The private host always
		// treats every model-originated object as closed-world to prevent host-field
		// or typo smuggling through nested input structures (unless explicitly marked
		// open with additionalProperties: true).
		const closedSchema = closeSchemaObjects(inputSchema);
		const inner = z.fromJSONSchema(closedSchema as never);
		const validator = z.preprocess((val) => stripGatewaySyntheticReason(val, closedSchema), inner);
		this.validators.set(inputSchema, validator);
		return validator;
	}
}
