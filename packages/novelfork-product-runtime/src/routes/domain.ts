import { dirname, join } from "node:path";
import { Hono } from "hono";
import {
	getStorageDatabase,
	loadRuntimeStateSnapshot,
	resolveBookStorageDir,
	StateManager,
} from "@vivy1024/novelfork-core";
import {
	createBookArchiveRouter,
	createChapterAnnotationsRouter,
	createChapterTrashRouter,
	createCharacterVoiceRouter,
	createCockpitRouter,
	createComplianceRouter,
	createChapterRevisionRouter,
	createEntityGraphRouter,
	createEmbeddingSettingsRouter,
	createFilterRouter,
	createJingweiRouter,
	createKnowledgeRouter,
	createMarketRouter,
	createMediaAssetsRouter,
	createMediaProvidersRouter,
	createNarrativeLineRouter,
	createNarrativeMemoryRouter,
	createManuscriptImportRouter,
	createDissectLibraryRouter,
	createStudyAssistantRouter,
	createChapterTimelineRouter,
	createOverviewRouter,
	createQualityTrendRouter,
	createWriteReadinessRouter,
	createWritingLayersRouter,
	createWritingModesRouter,
	createStylePresetRouter,
	createMechanismCardsRouter,
	createStyleDistillationsRouter,
	createWritingResourceRouter,
	createWritingSkillsRouter,
	createWritingToolsRouter,
	createWorkflowsRouter,
	createWorkflowRunsRouter,
	createWorldMapRouter,
	createContinuityRouter,
	createPracticeRouter,
	createPacingProfileRouter,
	createWritingMethodRouter,
	createNarrativeStructureRouter,
	type HostTextGenerationRequest,
	type RouterContext,
} from "@vivy1024/novelfork-novel-plugin/routes";
import {
	createWorkflowRunnerExecutor,
	MediaJobManager,
	setSharedMediaJobManager,
	WorkflowServerDriver,
} from "@vivy1024/novelfork-novel-plugin/engine";
import {
	ValidationError,
	runtimeProductHostServices,
	type RuntimeProductHostServices,
	type RuntimeProductTextGenerationStatus,
} from "@vivy1024/narrafork-runtime-bridge";
import { ADMIN_ONLY_WRITE_PATHS, requireAdminForWrites } from "./admin-write-guard";
import { forwardErrorsToParent } from "./forward-errors";
import { mountStudyScope, resolveStudyRoot } from "./study-scope";
import { getControlledBooksRoot } from "../services/book-binding";
import { novelForkProductBookService } from "../services/book-provision";
import rootPackage from "../../../../package.json";
import { assertBookNarratorAccess } from "../services/narrator-access";
import { withReasoningExhaustionDiagnostic } from "../services/reasoning-exhausted-diagnostic";

/**
 * Novel-domain HTTP surface hosted by the NarraFork Runtime process.
 *
 * Authentication and book ownership are enforced by app.ts before this router
 * runs. The domain implementations remain owned by novel-plugin; this module
 * follows the server-side NovelFork repository binding only after that ACL guard.
 * 异常交回 Runtime 父应用的 onError 统一序列化成 JSON（见 forward-errors.ts）。
 */
export const novelDomainRoutes = forwardErrorsToParent(new Hono());

/**
 * Prefer the product binding's absolute book root (external workspaces included).
 * Fall back to the controlled books layout used by older local books.
 */
export function resolveDomainBookRoot(bookId: string): string {
	const normalized = bookId.trim();
	if (!normalized) return resolveBookStorageDir(dirname(getControlledBooksRoot()), bookId);
	try {
		const storage = getStorageDatabase();
		const row = storage.sqlite
			.prepare(`SELECT book_root FROM book_runtime_bindings WHERE book_id = ?`)
			.get(normalized) as { book_root?: string } | undefined;
		if (row?.book_root?.trim()) return row.book_root.trim();
	} catch {
		// Storage may not be initialized in pure unit contexts.
	}
	return resolveBookStorageDir(dirname(getControlledBooksRoot()), normalized);
}

export interface MediaJobRecoveryOptions {
	/** 判断存储是否已初始化（默认：getStorageDatabase() 不抛错）。 */
	readonly isStorageReady?: () => boolean;
	/** 各次重试的等待时间；用完仍未就绪时记录告警并停止。 */
	readonly delaysMs?: readonly number[];
	readonly log?: Pick<Console, "info" | "warn" | "error">;
}

/** 默认约 5 分钟内退避重试：Runtime 启动时先挂路由、后初始化产品库，很快就能就绪。 */
const DEFAULT_MEDIA_RECOVERY_DELAYS_MS = [0, 200, 500, 1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000, 60_000];

/**
 * 存储就绪后恢复挂起的媒体任务（继续轮询或标为可重试失败）。
 * 存储未就绪时按 delaysMs 退避重试，不再静默吞掉、永不恢复；恢复失败与放弃都会记日志。
 * 返回一个 Promise（便于测试等待），以及取消函数。
 */
export function scheduleMediaJobRecovery(
	manager: Pick<MediaJobManager, "recoverPendingJobs">,
	options: MediaJobRecoveryOptions = {},
): { readonly done: Promise<"recovered" | "failed" | "gave-up" | "cancelled">; readonly cancel: () => void } {
	const isStorageReady = options.isStorageReady ?? (() => {
		try {
			getStorageDatabase();
			return true;
		} catch {
			return false;
		}
	});
	const delays = options.delaysMs ?? DEFAULT_MEDIA_RECOVERY_DELAYS_MS;
	const log = options.log ?? console;
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let settle!: (value: "recovered" | "failed" | "gave-up" | "cancelled") => void;
	const done = new Promise<"recovered" | "failed" | "gave-up" | "cancelled">((resolve) => { settle = resolve; });

	const attempt = (index: number) => {
		if (cancelled) return settle("cancelled");
		if (!isStorageReady()) {
			if (index + 1 >= delays.length) {
				log.warn("[media-jobs] 产品存储一直未就绪，放弃恢复上次中断的媒体任务；下次启动会再次尝试。");
				return settle("gave-up");
			}
			timer = setTimeout(() => attempt(index + 1), delays[index + 1]);
			// 不让等待中的重试阻止进程退出（Node / Bun 均支持 unref）。
			(timer as { unref?: () => void }).unref?.();
			return;
		}
		manager.recoverPendingJobs().then(
			(result) => {
				if (result.resumed > 0 || result.markedFailed > 0) {
					log.info(`[media-jobs] 已恢复上次中断的媒体任务：继续轮询 ${result.resumed} 个，标为可重试失败 ${result.markedFailed} 个。`);
				}
				settle("recovered");
			},
			(error: unknown) => {
				log.error("[media-jobs] 恢复上次中断的媒体任务失败", error);
				settle("failed");
			},
		);
	};

	timer = setTimeout(() => attempt(0), delays[0] ?? 0);
	(timer as { unref?: () => void }).unref?.();
	return {
		done,
		cancel: () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
			settle("cancelled");
		},
	};
}

type ProductTextGenerationResolver = NonNullable<RouterContext["resolveTextGeneration"]>;
type ProductTextGenerationAvailability = Awaited<ReturnType<ProductTextGenerationResolver>>;

function explainUnavailableModel(
	status: Extract<RuntimeProductTextGenerationStatus, { available: false }>,
): ProductTextGenerationAvailability {
	if (status.code === "MODEL_NOT_CONFIGURED") {
		return {
			available: false,
			code: status.code,
			message: "还没有设置默认模型。",
			suggestedAction: "在设置里配置 AI 供应商并选定默认模型后重试。",
		};
	}
	return {
		available: false,
		code: status.code,
		message: `默认模型当前不可用：${status.message}`,
		suggestedAction: "在设置里检查默认模型的供应商是否已启用、凭据是否有效，或改选其他默认模型后重试。",
	};
}

/**
 * Server-side text generation for novel HTTP routes, provided by the Runtime
 * through the Product Host SPI. Generation follows the Runtime's configured
 * default model (the model a narrator uses without an override) and every
 * request is attributed to the authenticated user for usage accounting. The
 * product never reads provider credentials or picks a model itself.
 */
export function createProductTextGenerationResolver(
	services: RuntimeProductHostServices = runtimeProductHostServices,
): ProductTextGenerationResolver {
	return async (c) => {
		const user = c.get("user") as { sub?: unknown } | undefined;
		const userId = typeof user?.sub === "string" ? user.sub.trim() : "";
		if (!userId) {
			return {
				available: false,
				code: "UNAUTHENTICATED",
				message: "这次请求没有登录身份，服务端模型只对已登录的作者开放。",
				suggestedAction: "重新登录后再试。",
			};
		}
		const status = await services.getTextGenerationStatus("default");
		if (!status.available) return explainUnavailableModel(status);
		return {
			available: true,
			model: `${status.provider}:${status.model}`,
			actorId: userId,
			// T4.3.3：正文为空、输出额度被推理花完时明确诊断，避免泛化成「模型返回空内容」。
			generateText: withReasoningExhaustionDiagnostic(async (request: HostTextGenerationRequest) => {
				const { messages, temperature, maxTokens, signal } = request;
				const generate = () => services.generateText(
					{
						messages,
						...(temperature !== undefined ? { temperature } : {}),
						...(maxTokens !== undefined ? { maxTokens } : {}),
						modelRole: "default",
					},
					{ userId, ...(signal ? { signal } : {}) },
				);
				if (!signal) return generate();
				signal.throwIfAborted();
				// Runtime 用同一信号中止模型并阻止下次重试；已开始的退避计时不必让调用方等完。
				const aborted = Promise.withResolvers<never>();
				const onAbort = () => aborted.reject(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					const result = await Promise.race([aborted.promise, generate()]);
					signal.throwIfAborted();
					return result;
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			}),
		};
	};
}

const resolveProductTextGeneration = createProductTextGenerationResolver();

class ProductBookStateManager extends StateManager {
	bookDir(bookId: string): string {
		return resolveDomainBookRoot(bookId);
	}
}

function createProductRouterContext(): RouterContext {
	const root = dirname(getControlledBooksRoot());
	const state = new ProductBookStateManager(root);
	return {
		state,
		root,
		broadcast: () => undefined,
		buildPipelineConfig: async () => {
			throw new Error("AI pipeline is not available from this product HTTP adapter");
		},
		// 产品层不接触供应商密钥：服务端模型调用一律走 resolveTextGeneration。
		getSessionLlm: async () => undefined,
		resolveTextGeneration: resolveProductTextGeneration,
		getRuntimeModelStatus: async () => ({ hasUsableModel: false }),
	};
}

// novel-plugin intentionally owns its own Hono dependency. Both versions expose
// the same runtime router contract, but their private TypeScript fields differ.
function asRuntimeRouter(router: unknown): Hono {
	return router as Hono;
}

const productRouterContext = createProductRouterContext();

// T-04：全局写接口（朱雀检测配置、合规词典、市场数据、向量模型、全局写作技能）只允许管理员。
// 统一按「方法 + 路径前缀」判定：GET/HEAD/OPTIONS 放行，其余方法（含 PATCH）一律要求管理员，
// 并带三段式 explanation。必须注册在所有子路由之前，否则先注册的处理函数会抢先响应。
// 只挂在这些具体前缀上（不用 "*"）：本路由表挂到 Runtime 根上，"*" 会波及 Runtime 自己的路由。
for (const path of ADMIN_ONLY_WRITE_PATHS) {
	novelDomainRoutes.use(path, requireAdminForWrites);
}

novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWritingResourceRouter({
			resolveBookDir: resolveDomainBookRoot,
		}),
	),
);
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createNarrativeMemoryRouter({
			resolveBookRoot: resolveDomainBookRoot,
			resolveTextGeneration: resolveProductTextGeneration,
		}),
	),
);
// 旧稿导入（T4.2）：源快照 → 切分预览 → 确认写章 → 逐章事实（Runtime 默认模型）→ 全书综合 → 发布。
// 书根只经可信绑定解析；写章走章节文件存储，逐章事实与 resettle 同一实现。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createManuscriptImportRouter({
			resolveBookRoot: resolveDomainBookRoot,
			resolveTextGeneration: resolveProductTextGeneration,
		}),
	),
);
novelDomainRoutes.route("", asRuntimeRouter(createDissectLibraryRouter({
	resolveBookRoot: resolveDomainBookRoot,
	resolveTextGeneration: resolveProductTextGeneration,
})));
// 个人学习空间独立于书籍绑定；同一请求内三个路由只能使用当前登录账号的目录。
mountStudyScope(novelDomainRoutes);
const studyOptions = { resolveRoot: resolveStudyRoot, resolveTextGeneration: resolveProductTextGeneration };
novelDomainRoutes.route("", asRuntimeRouter(createDissectLibraryRouter(studyOptions)));
novelDomainRoutes.route("", asRuntimeRouter(createPracticeRouter(studyOptions)));
novelDomainRoutes.route("", asRuntimeRouter(createStudyAssistantRouter(studyOptions)));
// 全书走势章节时间线（只读）：每章一行，含摘要/事件计数/出场人物与结算新鲜度。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createChapterTimelineRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 关系图谱：按实体 id 查第 N 章关系、关系史、焦点人物网络、共同关系人与趋势；数据只读实体索引。
novelDomainRoutes.route("", asRuntimeRouter(createEntityGraphRouter()));
// 知情边界：按实体 id 查第 N 章「他知道什么 / 还不知道什么」与现状，数据只读知情账与状态流水。
novelDomainRoutes.route("", asRuntimeRouter(createKnowledgeRouter({ resolveBookRoot: resolveDomainBookRoot })));
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createOverviewRouter({ loadChapterIndex: (bookId) => productRouterContext.state.loadChapterIndex(bookId) }),
	),
);
// 经纬：从文件导入等需要读书根的端点按可信绑定解析，外部作品不再被拼成受控目录。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(createJingweiRouter({
		resolveBookRoot: resolveDomainBookRoot,
		onCharacterRename: (bookId, changes) => novelForkProductBookService.notifyWorkspaceChaptersRenamed(bookId, changes),
	})),
);
// 角色声线：权威源是经纬角色条目 fields_json.voice；草稿待审、作者逐项确认，写入带版本校验。
// 「请模型增补」走 Runtime 提供的服务端文本生成（当前用户、默认模型）；没有模型时只出规则初稿并说明原因。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createCharacterVoiceRouter({
			resolveBookRoot: resolveDomainBookRoot,
			resolveTextGeneration: resolveProductTextGeneration,
		}),
	),
);
// 驾驶舱「近期章节结果 + 待回收伏笔」轻声提示面板。复用 CockpitService 的只读查询。
novelDomainRoutes.route("", asRuntimeRouter(createCockpitRouter(productRouterContext)));
// 叙事线快照 + proposal 审批。propose 只算预览，apply 才写入并留审批台账。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createNarrativeLineRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// Workbench tool panels (arcs/health/progress/pov/…) previously existed only on
// the retired Studio server. Mount them on the product Runtime surface.
novelDomainRoutes.route("", asRuntimeRouter(createWritingToolsRouter(productRouterContext)));
// 写作视图的只读就绪查询（write.preflight / 卷纲）。写动作仍走工具与权限确认。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWriteReadinessRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
novelDomainRoutes.route("", asRuntimeRouter(createComplianceRouter(productRouterContext)));
novelDomainRoutes.route("", asRuntimeRouter(createFilterRouter()));
// Writing Skills 全局目录与作者副本编辑。内容权威源始终是 SKILL.md 文件，
// 作品级生效状态由可信根目录 `.novelfork/skills` 自动扫描决定。全局写入只许管理员（见文件前部的统一守卫）。
novelDomainRoutes.route("", asRuntimeRouter(createWritingSkillsRouter()));
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWritingLayersRouter(productRouterContext, {
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 章节旁批（稿纸页边便签）：按书按章存 story/annotations/chapter-NNNN.json，随书进快照、版本记录与档案。
// GET 零写入；PUT 整章覆盖并带 revision 乐观并发（冲突 409）。书根只经可信绑定解析。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createChapterAnnotationsRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 章节回收站：软删除到 <bookRoot>/.novelfork/trash/，支持原位恢复、另存新章与彻底清除。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createChapterTrashRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 创作工作流方案持久化路由：按书籍目录落盘 story/workflow_recipes.json。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWorkflowsRouter(productRouterContext, {
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 统一多模态媒体异步任务管理器（提前构造，同时供媒体路由与工作流多模态执行器使用）
export const mediaJobManager = new MediaJobManager({
	resolveBookRoot: resolveDomainBookRoot,
});
// 登记为进程级共享实例：领域工具 media_manage 经 getSharedMediaJobManager() 复用它，
// 工具发起的任务与路由 / 工作流共用取消、重启恢复与 settled 回流，不会被短生命周期管理器中断。
setSharedMediaJobManager(mediaJobManager);
// 创作工作流运行：产品持有的工序状态机。叙述者归属经可信绑定校验，不接受任意 narratorId。
// 注入服务端驱动器与多模态 runnerExecutor：start / approve / reject / retry / skip / resume 后自动推进 auto-gate 与执行器节点。
const workflowServerDriver = new WorkflowServerDriver({
	storage: () => getStorageDatabase(),
	resolveBookRoot: resolveDomainBookRoot,
	runnerExecutor: createWorkflowRunnerExecutor({
		storage: () => getStorageDatabase(),
		mediaJobManager,
	}),
	// 驱动循环遇到已绑定异步任务的工序时据此回收成品（暂停恢复、提交冲突、进程重启后），不重复计费。
	mediaJobLookup: (jobId) => mediaJobManager.getSettledEvent(jobId),
});
mediaJobManager.onSettled(async (event) => {
	await workflowServerDriver.onMediaJobSettled(event).catch(() => {});
});
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWorkflowRunsRouter({
			resolveBookRoot: resolveDomainBookRoot,
			driver: workflowServerDriver,
			onRunPausedOrCancelled: async (runId) => {
				await mediaJobManager.cancelJobsByWorkflowRun(runId);
			},
			authorizeNarrator: async (c, bookId, narratorId) => {
				const user = c.get("user") as { sub: string; role: "admin" | "user" } | undefined;
				if (!user) return false;
				try {
					await assertBookNarratorAccess({ userId: user.sub, role: user.role }, bookId, narratorId);
					return true;
				} catch {
					return false;
				}
			},
		}),
	),
);
// 世界地图与确定性空间查询（地理拓扑、势力领地、Dijkstra 寻路测距与跨章瞬移检测）。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWorldMapRouter(productRouterContext, {
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 节奏档案：读取解析值（来源层级 + 出处）与作者覆写（写回 book.json，加锁）。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createPacingProfileRouter(productRouterContext, {
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 写作法：可选方法列表、本书当前方法与阶段（层问题 / 节奏锚点章号 / 本章三问）、切换写作法（写回 book.json，加锁）。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createWritingMethodRouter(productRouterContext, {
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 全书级连续性（11 类零 AI 检查 + 单条知情豁免）、立书五步标脏/对齐、规律胶囊库与 quiet-chapter 保护。
// 与叙事记忆章级一致性检测互补：那套管单章，这套管跨章全书。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createContinuityRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 刻意练笔工坊（出题/交稿/双视角看稿校验/练笔历史）与输入法词库导出。
// NO_GHOSTWRITING：路由只出题与校验，正文永远作者写。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createPracticeRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 全书叙事结构聚合读模型：一次请求返回卷、章、场景、剧情线、挂载、伏笔与实体快照。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createNarrativeStructureRouter({
			// 伏笔阈值由作者按书设置，存于 book.json。
			loadBookConfig: (bookId) => productRouterContext.state.loadBookConfig(bookId),
			// 正式章节存在书籍目录的 chapters/index.json，快照的章节列表与当前章以它为准。
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 整章改动的「采用」落盘：叙述者大写操作一律先产候选，作者点了采用才从这里写入，
// 用正文 hash 闸门防止把候选期间的最新正文覆盖掉。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createChapterRevisionRouter({
			resolveBookRoot: resolveDomainBookRoot,
		}),
	),
);
// 质量趋势（章级 AI 味/漂移分/质量分时间序列）和写作模式（文风漂移检测基线）。
novelDomainRoutes.route("", asRuntimeRouter(createQualityTrendRouter(productRouterContext)));
novelDomainRoutes.route("", asRuntimeRouter(createWritingModesRouter(productRouterContext)));
novelDomainRoutes.route("", asRuntimeRouter(createStylePresetRouter(productRouterContext, {
	resolveBookRoot: resolveDomainBookRoot,
})));
novelDomainRoutes.route("", asRuntimeRouter(createMechanismCardsRouter(productRouterContext, {
	resolveBookRoot: resolveDomainBookRoot,
})));
novelDomainRoutes.route("", asRuntimeRouter(createStyleDistillationsRouter(productRouterContext, {
	resolveBookRoot: resolveDomainBookRoot,
})));
// 项目档案：导出整本书为单个 zip；导入只能导入为新书。作品目录只经可信绑定解析，
// 导入的建书、目录转正与 Runtime 绑定由产品书籍服务完成，失败整体撤销。
novelDomainRoutes.route(
	"",
	asRuntimeRouter(
		createBookArchiveRouter({
			resolveBookRoot: resolveDomainBookRoot,
			novelforkVersion: typeof rootPackage.version === "string" ? rootPackage.version : "unknown",
			importArchive: async (c, request) => {
				const user = c.get("user") as { sub?: string; role?: "admin" | "user" } | undefined;
				if (!user?.sub) throw new ValidationError("导入作品需要登录");
				return novelForkProductBookService.importBookArchive(
					{ userId: user.sub, role: user.role === "admin" ? "admin" : "user" },
					request.idempotencyKey,
					request.bytes,
					request.modules,
				);
			},
		}),
	),
);
novelDomainRoutes.route("", asRuntimeRouter(createMarketRouter()));
// 独立 embedding 提供商：落到 NovelFork 产品库，不挤进 Runtime AI 供应商。
// 全局配置影响所有书与用户：写入与探测只允许管理员（见文件前部的统一守卫；GET 只返回脱敏信息，保持公开）。
novelDomainRoutes.route("", asRuntimeRouter(createEmbeddingSettingsRouter()));

// 统一多模态媒体 Provider 与书级媒体资产/异步任务（Slice 2A）
// 恢复上次进程中断的挂起任务：模块加载时存储可能尚未初始化，按退避重试直到存储可用。
scheduleMediaJobRecovery(mediaJobManager);
novelDomainRoutes.route("", asRuntimeRouter(createMediaProvidersRouter()));
novelDomainRoutes.route("", asRuntimeRouter(createMediaAssetsRouter(productRouterContext, {
	resolveBookRoot: resolveDomainBookRoot,
	jobManager: mediaJobManager,
})));

// Runtime state panel: knowledge / timeline / resource ledger from story/state.
novelDomainRoutes.get("/api/books/:bookId/state", async (c) => {
	const bookId = c.req.param("bookId");
	const bookDir = resolveDomainBookRoot(bookId);
	try {
		const snapshot = await loadRuntimeStateSnapshot(bookDir);
		return c.json({
			knowledge: snapshot.knowledge ?? { events: [] },
			timeline: snapshot.timeline ?? { entries: [] },
			resourceLedger: snapshot.resourceLedger ?? { resources: [] },
		});
	} catch {
		// External/new books may not have story/state yet — return empty panels.
		return c.json({
			knowledge: { events: [] },
			timeline: { entries: [] },
			resourceLedger: { resources: [] },
		});
	}
});

// Collaboration panel used legacy Studio /api/git/* routes. Prefer product book
// workspace root for commit history binding; worktrees remain best-effort empty
// until a Runtime-native worktree list is exposed for book projects.
novelDomainRoutes.get("/api/books/:bookId/collaboration-context", async (c) => {
	const bookId = c.req.param("bookId");
	const bookRoot = resolveDomainBookRoot(bookId);
	return c.json({
		repositoryPath: bookRoot,
		// Runtime 把章节 worktree 建在 <gitPath>/.worktrees 下（chapter-fork / chapter-cleanup），
		// 书籍绑定时 gitPath 与 book_root 是同一个目录；这里只把目录路径交给面板展示，
		// 不依赖已下线的 Studio git API。
		worktreeRoot: join(bookRoot, ".worktrees"),
	});
});
