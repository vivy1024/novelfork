import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { getStorageDatabase } from "@vivy1024/novelfork-core";
import { NOVEL_RUNTIME_CONTRIBUTION } from "@vivy1024/novelfork-novel-plugin";
import {
	buildSubagentTemplateFromDefinition,
	getActiveWorkflowRunForNarrator,
	getSubagentView,
	listActiveWorkflowRunsForBook,
	listNovelSubagentTemplateContributions,
	runningSteps,
	type WorkflowRunRecord,
} from "@vivy1024/novelfork-novel-plugin/engine";
import type { Context, Hono, Next } from "hono";
import {
	AppError,
	db as runtimeDb,
	logger,
	narrators,
	projects,
	type RuntimeProductIntegration,
	type RuntimeProductNarratorAdapter,
	type RuntimeProductSubagentTemplate,
	type RuntimeResolveContext,
} from "@vivy1024/narrafork-runtime-bridge";
import { eq } from "@vivy1024/narrafork-runtime-bridge/runtime-db";
import { getNovelForkProductDatabase } from "./db/database";
import { getControlledBooksRoot } from "./services/book-binding";
import { reconcileBookSnapshotExcludes } from "./services/book-snapshot-exclude";
import { reconcileLayerAuthorityMigration } from "./services/layer-authority-startup";
import { startToolPayloadRetention, stopToolPayloadRetention } from "./services/tool-payload-retention";
import {
	closeNovelRuntimeStorage,
	initializeNovelRuntimeStorage,
} from "./adapters/storage";
import {
	getNovelRuntimeToolPermissionPolicy,
	getNovelRuntimeToolRoutines,
	isNovelProductToolAllowed,
	novelRuntimeAdapter,
} from "./adapters/runtime-adapter";
import {
	assertBookProductAccess,
	assertGeneralNarratorLifecycleAccess,
	assertRawNarratorAccess,
	assertRawPermissionAccess,
	bookDomainRoutes,
	bookNarratorGatewayRoutes,
	bookRuntimeCapabilitiesRoutes,
	bookWorkspaceRoutes,
	isGeneralNarratorLifecycleMutation,
	novelDomainRoutes,
	novelForkProductBooksRoutes,
	novelRuntimeBindingRoutes,
} from "./http";
import { mountProductBodyLimit } from "./routes/body-limit";
import { bundledPluginRoutes } from "./routes/bundled-plugins";
import {
	canAccessBoundNarratorFromUserId,
	canAccessBoundPermissionFromUserId,
} from "./services/narrator-access";
import { migrateLegacySessions } from "./services/legacy-session-migration";
import { reconcileLegacyBookNarratorPrompts, reconcileLegacyReadOnlyBookNarrators } from "./services/legacy-narrator-prompt-migration";
import { reconcileBookProjectOwners } from "./services/book-project-owner";
import { repairLegacyToolCallOutputJson } from "./services/legacy-tool-output-repair";
import { moveLegacyBundledSkillCopies } from "./services/legacy-skill-copies";
import { migrateLegacyNovelToolRoutines } from "./services/legacy-tool-routine-migration";
import { shouldBypassBookGuard } from "./services/book-guard-bypass";
import {
	assertBookProjectMutationAllowed,
	isBookProjectMutation,
} from "./services/book-project-protection";
import {
	isNovelForkProductNarrator,
	resolveNovelForkNarratorCwd,
} from "./narrator-profile";
import { createNarratorAccessDeniedEvent } from "./websocket/product-ws-contract";
import { NOVELFORK_LEARNING_PRESENTATION } from "./learning-presentation";

export {
	NOVELFORK_PRODUCT_NARRATOR_TRAIT,
	isNovelForkProductNarrator,
	resolveNovelForkNarratorCwd,
} from "./narrator-profile";

type ProductActor = { userId: string; role: "admin" | "user" };

async function normalizeDirForCompare(dir: string): Promise<string> {
	const canonical = (await realpath(dir).catch(() => null)) ?? resolve(dir);
	return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

async function resolveNovelForkTrustedPromptRoot(narratorId: string): Promise<string | null> {
	const context = await novelRuntimeAdapter.resolve(narratorId);
	const binding = context?.resourceBindings["novel.book"];
	const bookRoot =
		binding && typeof binding === "object" && "root" in binding && typeof binding.root === "string"
			? binding.root
			: null;
	if (!bookRoot) return null;

	// 当叙述者的有效工作目录已指向同一 bookRoot 时，Runtime 的 instructions.project
	// 已经注入过该目录的 CLAUDE.md / AGENTS.md；不再通过 instructions.resource 重复注入第二份。
	try {
		const row = await runtimeDb.query.narrators.findFirst({
			where: eq(narrators.id, narratorId),
			columns: { traits: true, cwd: true, contextProjectId: true },
		});
		if (row) {
			const projectRow = row.contextProjectId
				? await runtimeDb.query.projects.findFirst({
					where: eq(projects.id, row.contextProjectId),
					columns: { gitPath: true },
				})
				: null;
			const effectiveCwd = resolveNovelForkNarratorCwd({
				traits: row.traits,
				narratorCwd: row.cwd,
				worktreePath: null,
				projectGitPath: projectRow?.gitPath ?? null,
				fallbackCwd: bookRoot,
			});
			const [normBook, normCwd] = await Promise.all([
				normalizeDirForCompare(bookRoot),
				normalizeDirForCompare(effectiveCwd),
			]);
			if (normBook === normCwd) return null;
		}
	} catch {
		// 查询异常时回落原逻辑，不阻断正常对话
	}
	return bookRoot;
}

/** 哪些工序能力等级允许子代理拿到受控原生 Write/Edit（只写本章草稿，由草稿写盘审计兜底）。 */
function stepAllowsDraftWrite(kind: string): boolean {
	return kind === "writer-generate";
}

/**
 * 在当前活动运行里查找请求委派的子代理对应的工序能力与锁定版本：
 * - 若有运行中的工序把 agentId/agentRef 指向该子代理（或工序 kind=writer-generate 委派了它）：
 *   1) 按运行快照 `versionSnapshot.stepAgentRevs` 或工序 `agentRef.pin` 锁定版本号；
 *   2) 仅当该进行中工序允许写草稿（writer-generate）时开启 `allowDraftWrite: true`。
 * - 非运行状态或非写正文工序：`allowDraftWrite` 一律为 `false`（绝不给非写工序暴露 Write/Edit）。
 */
function inspectActiveRunForSubagent(
	parentNarratorId: string,
	bookId: string | undefined,
	agentName: string,
): { readonly allowDraftWrite: boolean; readonly pinnedRev?: number } {
	try {
		const storage = getStorageDatabase();
		let run: WorkflowRunRecord | null = getActiveWorkflowRunForNarrator(storage, parentNarratorId);
		if (!run && bookId) {
			run = listActiveWorkflowRunsForBook(storage, bookId, 1)[0] ?? null;
		}
		if (!run) return { allowDraftWrite: false };
		const activeSteps = runningSteps(run.state);
		let allowDraftWrite = false;
		let pinnedRev: number | undefined;
		for (const step of activeSteps) {
			const recipeStep = run.recipe.nodes.find((n) => n.type === "step" && n.id === step.stepId);
			const stepAgentId =
				(recipeStep && recipeStep.type === "step" ? recipeStep.agentRef?.id ?? recipeStep.agentId : undefined) ??
				step.agentId;
			const snapEntry = run.versionSnapshot?.stepAgentRevs?.[step.stepId];
			const matches =
				stepAgentId === agentName ||
				snapEntry?.agentId === agentName ||
				(step.kind === "writer-generate" && (agentName === "nf-writer" || agentName === "nf-reviser"));
			if (!matches) continue;
			if (stepAllowsDraftWrite(step.kind)) {
				allowDraftWrite = true;
			}
			if (snapEntry && snapEntry.agentId === agentName) {
				pinnedRev = snapEntry.rev;
			} else if (recipeStep && recipeStep.type === "step" && recipeStep.agentRef?.id === agentName && recipeStep.agentRef.pin !== undefined) {
				pinnedRev = recipeStep.agentRef.pin;
			}
		}
		return { allowDraftWrite, ...(pinnedRev !== undefined ? { pinnedRev } : {}) };
	} catch {
		return { allowDraftWrite: false };
	}
}

/**
 * 本书子代理账本 → Runtime 模板投影（Runtime SPI：resolveSubagentTemplate）。
 *
 * 解析顺序由 Runtime fork 保证：书内账本覆写优先于静态名册模板（Runtime 内置 explore/plan/general/review 仍最高）。
 * - 命中书内自定义子代理或被本书覆写过的出厂 nf-* 子代理：按运行锁定的 rev（或当前 head）投影返回；
 * - 未被本书覆写的纯出厂 nf-* 子代理（rev 0）：在有运行中的写正文工序时也按当前工序能力等级投影
 *   （非写工序剥离 Write/Edit，写工序保留 Write/Edit），若不命中账本且非出厂名则返回 null 交给 Runtime 全局。
 */
export async function resolveNovelBookSubagentTemplate(
	resolve: (narratorId: string) => Promise<RuntimeResolveContext | null>,
	parentNarratorId: string,
	name: string,
	options: {
		readonly inspectRun?: (
			parentNarratorId: string,
			bookId: string | undefined,
			agentName: string,
		) => { readonly allowDraftWrite: boolean; readonly pinnedRev?: number };
	} = {},
): Promise<RuntimeProductSubagentTemplate | null> {
	try {
		const resolved = await resolve(parentNarratorId);
		const binding = resolved?.resourceBindings["novel.book"];
		const bookRoot =
			binding && typeof binding === "object" && typeof binding.root === "string" && binding.root.trim()
				? binding.root
				: null;
		const bookId =
			binding && typeof binding === "object" && typeof binding.bookId === "string" && binding.bookId.trim()
				? binding.bookId
				: undefined;
		if (!bookRoot) return null;

		const runInfo = (options.inspectRun ?? inspectActiveRunForSubagent)(parentNarratorId, bookId, name);
		const found = await getSubagentView(bookRoot, name, runInfo.pinnedRev);
		if (!found) return null;
		// 纯出厂（未覆写、rev 0）且当前不在需要动态收放 Write/Edit 的场景下，仍可返回统一投影，
		// 保证非写工序剥离 Write/Edit、写正文工序保留 Write/Edit。
		return buildSubagentTemplateFromDefinition(found.body, {
			allowDraftWrite: runInfo.allowDraftWrite,
		});
	} catch {
		// 绑定解析或账本读取失败都不该把委派路径打死：按「没有这个模板」处理。
		return null;
	}
}

/** 注册给 Runtime 的叙述者适配器；带 Runtime 新 SPI（书定制子代理模板投影）的宽类型。 */
type NovelNarratorAdapter = RuntimeProductNarratorAdapter & {
	readonly resolveSubagentTemplate?: (input: {
		readonly parentNarratorId: string;
		readonly name: string;
	}) => Promise<RuntimeProductSubagentTemplate | null>;
};

const novelNarratorAdapter: NovelNarratorAdapter = {
	resolve: (narratorId) => novelRuntimeAdapter.resolve(narratorId),
	resolveContribution: (narratorId) => novelRuntimeAdapter.resolveContribution(narratorId),
	resolveToolNames: (narratorId) => novelRuntimeAdapter.resolveToolNames(narratorId),
	resolveTrustedPromptRoot: resolveNovelForkTrustedPromptRoot,
	toolDefinitions: () => novelRuntimeAdapter.toolDefinitions(),
	// 只做可见性：会话启用哪些小说工具由 NarraFork 的「可选工具」套路（toolRoutines）、/load 与持久化加载决定。
	isToolAllowed: isNovelProductToolAllowed,
	getToolPermissionPolicy: getNovelRuntimeToolPermissionPolicy,
	toolRoutines: getNovelRuntimeToolRoutines,
	resolveSubagentTemplate: ({ parentNarratorId, name }) =>
		resolveNovelBookSubagentTemplate((id) => novelRuntimeAdapter.resolve(id), parentNarratorId, name),
};

function actorFromContext(c: Context): ProductActor {
	const user = c.get("user") as { sub: string; role: "admin" | "user" };
	return { userId: user.sub, role: user.role };
}

async function guardNovelBookRoute(c: Context, next: Next): Promise<void> {
	// Runtime capability routes resolve their own canonical book/project gateway
	// and need to retain their uniform fail-closed error contract.
	if (shouldBypassBookGuard(c.req.path, c.req.method)) {
		await next();
		return;
	}
	const bookId = c.req.param("bookId");
	if (!bookId) throw new AppError("Book id is required", 400, "VALIDATION_ERROR");
	await assertBookProductAccess(actorFromContext(c), bookId);
	await next();
}

async function guardRawNarratorRoute(c: Context, next: Next): Promise<void> {
	const narratorId = c.req.param("id");
	if (!narratorId) throw new AppError("Narrator id is required", 400, "VALIDATION_ERROR");
	const actor = actorFromContext(c);
	await assertRawNarratorAccess(actor, narratorId);
	if (isGeneralNarratorLifecycleMutation(c.req.method, c.req.path, narratorId)) {
		await assertGeneralNarratorLifecycleAccess(actor, narratorId);
	}
	await next();
}

/**
 * Runtime 的 /api/projects/:id 写端点（删除、PATCH、成员、可见性、转让、Ruler、备份……）
 * 对书的项目一律拒绝，改走产品入口。先判断是不是写请求、再查绑定，读请求不多查一次库。
 * 产品自己的 deleteBook 在进程内调用 deleteProjectById，不经过 HTTP，不受影响。
 */
async function guardRuntimeProjectRoute(c: Context, next: Next): Promise<void> {
	const projectId = c.req.param("id");
	if (projectId && isBookProjectMutation(c.req.method, c.req.path, projectId)) {
		await assertBookProjectMutationAllowed(actorFromContext(c), projectId);
	}
	await next();
}

/**
 * T0 NovelFork product adapter. It runs in the same trusted process as the
 * Runtime, but stays outside the Runtime source tree so upstream syncs do not
 * overwrite product behavior.
 */
export const novelForkProductIntegration: RuntimeProductIntegration = {
	id: "novelfork",
	isProductNarrator: isNovelForkProductNarrator,
	resolveNarratorCwd: resolveNovelForkNarratorCwd,
	initialize: async () => {
		const storage = initializeNovelRuntimeStorage();
		// 旧版 Runtime 留在 output_json 里的纯文本会让 0.9 的历史读取整页失败；
		// 必须先于任何叙述者历史读取修好（幂等，修过一次即记标记跳过）。
		repairLegacyToolCallOutputJson(storage);
		// 旧版「编辑内置技能」留下的未改动副本会以全局技能出现；逐字一致的才移到备份目录。
		await moveLegacyBundledSkillCopies(storage);
		// 小说工具套路由四个分组改成一个工具一个：把作者对旧组设过的档位展开到组内各工具（一次性，失败只告警）。
		await migrateLegacyNovelToolRoutines(storage);
		await migrateLegacySessions();
		// 给本次修复前建的书补上 Runtime 项目 owner（幂等；只补 owner 仍为空的）。
		await reconcileBookProjectOwners();
		// 内置提示改为每轮经 promptExtensions 注入、不再存库：把历史建书存下的内置版本（逐字相等才算）清空为 null，
		// 作者定制的提示词不动（幂等，失败只告警）。
		await reconcileLegacyBookNarratorPrompts().catch((error) =>
			logger.warn("Legacy narrator prompt reconciliation failed", { error: String(error) }),
		);
		// P0 时代的只读产品叙述者整批升级为可写（幂等）；此后浏览类 GET 不再承担这条一次性升级写。
		await reconcileLegacyReadOnlyBookNarrators().catch((error) =>
			logger.warn("Legacy read-only narrator upgrade failed", { error: String(error) }),
		);
		const bookRuntimeBindings = await getNovelForkProductDatabase().query.bookRuntimeBindings.findMany();
		// 给已有的书补上工作区快照排除规则（参考原著、表格、导出稿不进快照；幂等，失败只告警）。
		await reconcileBookSnapshotExcludes(
			bookRuntimeBindings,
			getControlledBooksRoot(),
		).catch((error) => logger.warn("Book snapshot exclude reconciliation failed", { error: String(error) }));
		// 旧版 story/current_focus.md、story/book_rules.md 的经纬迁移整批跑一次（幂等）；
		// 此后 GET /writing-layers 等浏览路径不再承担迁移写（只读迁移记账展示提示）。
		await reconcileLayerAuthorityMigration(bookRuntimeBindings, getControlledBooksRoot(), storage).catch((error) =>
			logger.warn("Writing-layer authority migration reconciliation failed", { error: String(error) }),
		);
		// Runtime 的 180 天工具调用载荷清理只有手动入口：由产品每天检查一次（只置空旧载荷，不删行、不碰章节）。
		startToolPayloadRetention({ storage });
	},
	shutdown: () => {
		stopToolPayloadRetention();
		return closeNovelRuntimeStorage();
	},
	mountAuthenticatedGuards(app: Hono): void {
		// T-11：产品路径的请求体上限（默认 2 MiB，长文本入口 8 MiB，档案导入 256 MiB）。
		// 必须先于书籍守卫与任何产品路由挂载；非产品路径（Runtime 自身的大体积路由）不受影响。
		mountProductBodyLimit(app);
		app.use("/api/books/:bookId", guardNovelBookRoute);
		app.use("/api/books/:bookId/*", guardNovelBookRoute);
		app.use("/api/narrators/permissions/:requestId/*", async (c, next) => {
			await assertRawPermissionAccess(actorFromContext(c), c.req.param("requestId"));
			await next();
		});
		app.use("/api/narrators/:id", guardRawNarratorRoute);
		app.use("/api/narrators/:id/*", guardRawNarratorRoute);
		app.use("/api/projects/:id", guardRuntimeProjectRoute);
		app.use("/api/projects/:id/*", guardRuntimeProjectRoute);
	},
	mountAuthenticatedRoutes(app: Hono): void {
		app.route("/api/novelfork", novelForkProductBooksRoutes);
		app.route("/api/books/:bookId", bookDomainRoutes);
		app.route("/api/books/:bookId", bookRuntimeCapabilitiesRoutes);
		app.route("/api/books/:bookId/workspace", bookWorkspaceRoutes);
		app.route("/api/books/:bookId/narrators", bookNarratorGatewayRoutes);
		app.route("/api/plugins/bundled", bundledPluginRoutes);
		app.route("", novelDomainRoutes);
	},
	mountRuntimeBindingRoutes(app: Hono): void {
		app.route("/api/novel/runtime-bindings", novelRuntimeBindingRoutes);
	},
	learningContributions: () =>
		NOVEL_RUNTIME_CONTRIBUTION.learning ? [NOVEL_RUNTIME_CONTRIBUTION.learning] : [],
	// 学习中心里 Runtime 自带文档的呈现：品牌名换成 NovelFork、隐藏开发者向文档、按写书口径改写。
	// 旧版 Runtime 不认这个字段时忽略它，学习中心退回 Runtime 原样内容。
	learningPresentation: () => NOVELFORK_LEARNING_PRESENTATION,
	branding: () => ({ feedbackUrl: "https://github.com/vivy1024/novelfork/issues" }),
	// 内置子代理名册（只读模板，工具名为线上名）。不认识这个字段的旧版 Runtime 直接忽略它，
	// 此时简报里的 Agent(subagent_type="nf-…") 会因模板不存在而退回只读，领导者按简报改为自己完成。
	subagentTemplates: listNovelSubagentTemplateContributions,
	narrator: novelNarratorAdapter,
	canAccessNarratorState: ({ userId, narratorId }) =>
		canAccessBoundNarratorFromUserId(userId, narratorId),
	canAccessPermission: ({ userId, requestId }) =>
		canAccessBoundPermissionFromUserId(userId, requestId),
	createNarratorAccessDeniedEvent,
};
