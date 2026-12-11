/**
 * 「推理耗尽输出上限」精准诊断（T4.3.3）。
 *
 * 真机验收现象：思考型模型（如 gemini-3.x high 思考档）把单次输出上限全花在
 * reasoning token 上，`finishReason === "length"`、正文 JSON/文本一个字都没写出来。
 * 产品侧拿不到 finishReason（桥接契约只回 text / outputTruncated / usage），
 * 但「正文为空」+「completionTokens > 0」+「报告截断或用满上限」三证据合一即可判定：
 * 有输出、却全部不是正文。此时必须明确告诉作者调大最大输出 Token 或调低思考强度，
 * 而不是笼统误报「模型返回空内容」。
 *
 * 适用层：模型生成适配层（runtime-host-adapter 的工具内/后台生成）与网页端服务端
 * 文本生成解析器（routes/domain.ts）。私仓 Runtime 侧返回空文本或抛出泛化的
 * "empty response" 错误时，这里统一改写为可执行的中文诊断。
 */

export const REASONING_EXHAUSTED_MESSAGE =
	"推理思考耗尽了单次输出上限，请调大最大输出 Token 或调低思考强度。";

export class ReasoningExhaustedError extends Error {
	readonly completionTokens?: number;

	constructor(message: string = REASONING_EXHAUSTED_MESSAGE, completionTokens?: number) {
		super(message);
		this.name = "ReasoningExhaustedError";
		if (completionTokens !== undefined) this.completionTokens = completionTokens;
	}
}

interface GenerationLike {
	readonly text?: string;
	readonly outputTruncated?: boolean;
	readonly usage?: {
		readonly completionTokens?: number;
		readonly reasoningTokens?: number;
	};
}

/** 上游泛化空响应错误（不区分语言，宁可不命中也不误伤业务文案）。 */
const GENERIC_EMPTY_RESPONSE_PATTERN =
	/LLM returned empty response|empty response|returned empty|empty content|no content/i;

/**
 * 注意：不改写业务侧中文文案（如拆书库的「模型返回空内容，现有拆书库未修改。」）。
 * 这类文案来自插件自身的兜底分支，出现在上游已经把空文本「正常返回」之后；
 * 走到那一步时包装层已经先抛过推理耗尽诊断（如果证据成立），能剩到业务文案的
 * 都是证据不足的场景，保持原文案。
 */

function completionTokensOf(usage: GenerationLike["usage"]): number | undefined {
	const tokens = usage?.completionTokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

function reasoningTokensOf(usage: GenerationLike["usage"]): number | undefined {
	const tokens = usage?.reasoningTokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

/**
 * 正文为空且存在推理旁证时抛出 {@link ReasoningExhaustedError}，否则原样返回结果。
 *
 * 触发条件（满足其一即视为「正文为空但有输出成本被耗掉」）：
 * - 文本为空白，且宿主报告了 outputTruncated（finishReason === "length" 的产品侧表达）；
 * - 文本为空白，且 completionTokens / reasoningTokens > 0（花了输出预算却没落到正文）。
 *
 * 文本为空白且两个旁证都没有时（如上游直接丢弃 usage）：不改写，交由调用方原有的
 * 「模型返回空内容」兜底——此时证据不足以断言是推理耗尽。
 */
export function assertGenerationHasContent<T extends GenerationLike>(generation: T): T {
	const text = typeof generation?.text === "string" ? generation.text : "";
	if (text.trim()) return generation;
	const completionTokens = completionTokensOf(generation?.usage);
	const reasoningTokens = reasoningTokensOf(generation?.usage);
	const spent = (completionTokens ?? 0) > 0 || (reasoningTokens ?? 0) > 0;
	if (generation?.outputTruncated === true || spent) {
		const tokens = reasoningTokens && reasoningTokens > 0 ? reasoningTokens : completionTokens;
		throw new ReasoningExhaustedError(
			tokens
				? `模型把输出额度全花在推理上，正文一个字都没写出来（已消耗 ${tokens} 个输出 token）。${REASONING_EXHAUSTED_MESSAGE}`
				: REASONING_EXHAUSTED_MESSAGE,
			tokens,
		);
	}
	return generation;
}

/**
 * 包装一个文本生成器：正常返回时做 {@link assertGenerationHasContent} 检查；
 * 上游抛泛化「空响应」错误时改写为推理耗尽诊断。
 *
 * 泛化错误改写需要旁证吗？上游把错误抛出来时结果对象已经丢了，此时唯一线索是
 * 「返回了错误而不是文本」。私仓 Runtime 对空文本直接 throw（finishReason length +
 * 正文空 + 有 reasoning 时正是这条路径），所以这条错误本身就是旁证，直接改写。
 * 业务专属文案（不含 generic pattern）不碰。
 */
export function withReasoningExhaustionDiagnostic<TInput, TResult extends GenerationLike>(
	generate: (input: TInput) => Promise<TResult>,
): (input: TInput) => Promise<TResult> {
	return async (input) => {
		try {
			const result = await generate(input);
			return assertGenerationHasContent(result);
		} catch (error) {
			if (error instanceof ReasoningExhaustedError) throw error;
			if (error instanceof Error && GENERIC_EMPTY_RESPONSE_PATTERN.test(error.message)) {
				throw new ReasoningExhaustedError(REASONING_EXHAUSTED_MESSAGE);
			}
			throw error;
		}
	};
}
