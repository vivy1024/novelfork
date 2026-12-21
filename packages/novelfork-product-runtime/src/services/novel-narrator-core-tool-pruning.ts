/**
 * 写作叙述者用不上的 Runtime 核心工具裁剪（产品层，零 Runtime 改动）。
 *
 * Runtime 的核心工具无条件进入每次请求的 tools 数组，但提供了
 * `custom-disabled-tools:` 前缀的自定义 trait（base64url 编码的 JSON），
 * 会话组装时命中即把工具从请求与执行双侧剔除。书籍目录全是 Markdown 正文
 * 与 JSON 设定，以下工具对写作场景是纯成本：
 *
 * - StructView / StructSed：源码结构读写，书稿没有 AST（合计约 5.1k tokens）
 * - Worktree 系列：git 工作树编排，写作台没有多分支并行开发
 * - Knowledge* 三件套：通用知识库；系统提示明确要求用经纬/叙事记忆，禁止用它存书
 * - LearningGuide：Runtime 学习文档导航，与写作无关
 * - SwitchWorkingDirectory：切换工作目录，书籍叙述者的 cwd 由宿主绑定，不该切
 * - OutlineRead / OutlineSearch：Runtime 大纲面板读口；产品的大纲在卷纲/经纬里
 *
 * 不裁的说明：Stop/Question/Ask/Await 是循环控制件，裁了可能卡死 agent loop；
 * reflection-only 工具不占可执行通道且是协议部件；Agent/Send/TeamStatus 是
 * 工作流子代理帮手的委派通道；AskUserQuestion 是高风险放行与作者拍板的通道；
 * Skill/EnterPlanMode/ExitPlanMode 是写章流程协议本身。
 *
 * 裁剪靠 trait 落库、幂等合并：作者手工 PATCH 不掉（产品路由拦截），
 * 老书叙述者由 ensureProductNarratorShape 在建书/续跑/开书路径补齐。
 */

export const NOVEL_NARRATOR_DISABLED_CORE_TOOLS: readonly string[] = [
	"StructView",
	"StructSed",
	"Worktree",
	"ListWorktrees",
	"CreateWorktree",
	"AttachWorktree",
	"GetWorktreeOperation",
	"KnowledgeSearch",
	"KnowledgeRead",
	"KnowledgeLibrary",
	"LearningGuide",
	"SwitchWorkingDirectory",
	"OutlineRead",
	"OutlineSearch",
];

const DISABLED_TOOLS_TRAIT_PREFIX = "custom-disabled-tools:";

/** 与 Runtime narrator-custom-traits 的 encodeTrait 相同的编码（前缀 + base64url(JSON)）。 */
export function encodeDisabledCoreToolsTrait(tools: readonly string[]): string {
	return `${DISABLED_TOOLS_TRAIT_PREFIX}${Buffer.from(
		JSON.stringify({ version: 1, tools: [...tools] }),
		"utf-8",
	).toString("base64url")}`;
}

function decodeDisabledCoreToolsTrait(trait: string): string[] {
	if (!trait.startsWith(DISABLED_TOOLS_TRAIT_PREFIX)) return [];
	try {
		const parsed = JSON.parse(
			Buffer.from(trait.slice(DISABLED_TOOLS_TRAIT_PREFIX.length), "base64url").toString("utf-8"),
		);
		return Array.isArray(parsed?.tools) ? parsed.tools.filter((t: unknown) => typeof t === "string") : [];
	} catch {
		return [];
	}
}

/**
 * 把产品裁剪清单幂等合并进叙述者 traits：保留作者/Runtime 自己加过的禁用项，
 * 去重后以单条 trait 落库。返回 null 表示无需更新。
 */
export function mergeDisabledCoreToolsTrait(traits: unknown): string[] | null {
	const current = Array.isArray(traits) ? traits.filter((t): t is string => typeof t === "string") : [];
	const existingEncoded = current.find((t) => t.startsWith(DISABLED_TOOLS_TRAIT_PREFIX));
	const existing = existingEncoded ? decodeDisabledCoreToolsTrait(existingEncoded) : [];
	const merged = [...new Set([...existing, ...NOVEL_NARRATOR_DISABLED_CORE_TOOLS])];
	const missing = NOVEL_NARRATOR_DISABLED_CORE_TOOLS.filter((tool) => !existing.includes(tool));
	if (missing.length === 0) return null;
	const next = current.filter((t) => !t.startsWith(DISABLED_TOOLS_TRAIT_PREFIX));
	next.push(encodeDisabledCoreToolsTrait(merged));
	return next;
}
