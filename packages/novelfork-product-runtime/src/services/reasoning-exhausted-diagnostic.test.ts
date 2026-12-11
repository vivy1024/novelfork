import { describe, expect, test } from "bun:test";

import {
	assertGenerationHasContent,
	REASONING_EXHAUSTED_MESSAGE,
	ReasoningExhaustedError,
	withReasoningExhaustionDiagnostic,
} from "./reasoning-exhausted-diagnostic";

describe("assertGenerationHasContent", () => {
	test("正文非空时原样返回", () => {
		const result = assertGenerationHasContent({ text: "正文" });
		expect(result.text).toBe("正文");
	});

	test("正文为空 + outputTruncated → 推理耗尽诊断", () => {
		expect(() => assertGenerationHasContent({ text: "", outputTruncated: true })).toThrow(
			ReasoningExhaustedError,
		);
		expect(() => assertGenerationHasContent({ text: "", outputTruncated: true })).toThrow(
			REASONING_EXHAUSTED_MESSAGE,
		);
	});

	test("正文为空 + completionTokens > 0（有输出成本却没正文）→ 推理耗尽诊断，带 token 数", () => {
		try {
			assertGenerationHasContent({ text: "  ", usage: { completionTokens: 7996 } });
			expect.unreachable("应当抛错");
		} catch (error) {
			expect(error).toBeInstanceOf(ReasoningExhaustedError);
			expect((error as Error).message).toContain("7996");
			expect((error as Error).message).toContain("调低思考强度");
		}
	});

	test("正文为空 + 仅空白 + 无任何旁证 → 不改写（交给调用方原有兜底）", () => {
		const result = assertGenerationHasContent({ text: "" });
		expect(result.text).toBe("");
	});
});

describe("withReasoningExhaustionDiagnostic", () => {
	test("正常返回走结果检查", async () => {
		const generate = withReasoningExhaustionDiagnostic(async () => ({ text: "ok" }));
		expect((await generate({})).text).toBe("ok");
	});

	test("上游抛泛化 empty response → 改写为推理耗尽诊断", async () => {
		const generate = withReasoningExhaustionDiagnostic(async () => {
			throw new Error("LLM returned empty response from stream");
		});
		try {
			await generate({});
			expect.unreachable("应当抛错");
		} catch (error) {
			expect(error).toBeInstanceOf(ReasoningExhaustedError);
			expect((error as Error).message).toBe(REASONING_EXHAUSTED_MESSAGE);
		}
	});

	test("业务文案错误不改写（拆书库空内容文案原样穿透）", async () => {
		const generate = withReasoningExhaustionDiagnostic(async () => {
			throw new Error("模型返回空内容，现有拆书库未修改。");
		});
		try {
			await generate({});
			expect.unreachable("应当抛错");
		} catch (error) {
			expect(error).not.toBeInstanceOf(ReasoningExhaustedError);
			expect((error as Error).message).toBe("模型返回空内容，现有拆书库未修改。");
		}
	});

	test("网络/配置类错误原样穿透", async () => {
		const generate = withReasoningExhaustionDiagnostic(async () => {
			throw new Error("fetch failed");
		});
		try {
			await generate({});
			expect.unreachable("应当抛错");
		} catch (error) {
			expect((error as Error).message).toBe("fetch failed");
		}
	});
});
