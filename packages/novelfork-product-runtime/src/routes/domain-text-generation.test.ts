import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import type {
	RuntimeProductHostServices,
	RuntimeProductTextGenerationOptions,
	RuntimeProductTextGenerationRequest,
	RuntimeProductTextModelRole,
} from "@vivy1024/narrafork-runtime-bridge";
import { createProductTextGenerationResolver, novelDomainRoutes } from "./domain";

type ResolverContext = Parameters<ReturnType<typeof createProductTextGenerationResolver>>[0];

function contextFor(user: unknown): ResolverContext {
	return { get: (key: string) => (key === "user" ? user : undefined) } as unknown as ResolverContext;
}

function fakeServices(available: boolean) {
	const statusRoles: Array<RuntimeProductTextModelRole | undefined> = [];
	const calls: Array<{ request: RuntimeProductTextGenerationRequest; options: RuntimeProductTextGenerationOptions }> = [];
	const services: RuntimeProductHostServices = {
		async getTextGenerationStatus(modelRole) {
			statusRoles.push(modelRole);
			return available
				? { available: true, modelRole: "default", provider: "anthropic", model: "main" }
				: { available: false, modelRole: "default", code: "MODEL_NOT_CONFIGURED", message: "No default model" };
		},
		async generateText(request, options) {
			calls.push({ request, options });
			return { text: "生成", model: "anthropic:main" };
		},
	};
	return { services, statusRoles, calls };
}

describe("product text generation resolver", () => {
	test("binds generation to the authenticated user and the Runtime default model", async () => {
		const { services, statusRoles, calls } = fakeServices(true);
		const resolve = createProductTextGenerationResolver(services);

		const generation = await resolve(contextFor({ sub: "user-1", role: "user" }));
		expect(generation).toMatchObject({ available: true, model: "anthropic:main" });
		if (!generation.available) throw new Error("expected available generation");
		const result = await generation.generateText({
			messages: [{ role: "user", content: "续写" }],
			temperature: 0.7,
			maxTokens: 1024,
		});

		expect(result).toEqual({ text: "生成", model: "anthropic:main" });
		expect(statusRoles).toEqual(["default"]);
		expect(calls).toEqual([
			{
				request: { messages: [{ role: "user", content: "续写" }], temperature: 0.7, maxTokens: 1024, modelRole: "default" },
				options: { userId: "user-1" },
			},
		]);
	});

	test("已取消的生成不进入 Runtime", async () => {
		const { services, calls } = fakeServices(true);
		const generation = await createProductTextGenerationResolver(services)(contextFor({ sub: "user-1" }));
		if (!generation.available) throw new Error("expected available generation");
		const signal = AbortSignal.abort();
		await expect(generation.generateText({ messages: [{ role: "user", content: "续写" }], signal }))
			.rejects.toBe(signal.reason);
		expect(calls).toHaveLength(0);
	});

	test("取消信号交给 Runtime，退避未结束也立即返回，后续生成不受影响", async () => {
		const { services, calls } = fakeServices(true);
		const pending = Promise.withResolvers<{ text: string; model: string }>();
		const generate = services.generateText;
		services.generateText = (request, options) => {
			if (!options.signal) return generate(request, options);
			calls.push({ request, options });
			return pending.promise;
		};
		const generation = await createProductTextGenerationResolver(services)(contextFor({ sub: "user-1" }));
		if (!generation.available) throw new Error("expected available generation");
		const messages = [{ role: "user", content: "续写" }] as const;
		const controller = new AbortController();
		const result = generation.generateText({ messages, signal: controller.signal });
		controller.abort();
		setImmediate(() => pending.resolve({ text: "迟到的响应", model: "anthropic:main" }));
		await expect(result).rejects.toBe(controller.signal.reason);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.options.signal).toBe(controller.signal);
		expect(calls[0]?.options.userId).toBe("user-1");
		expect(calls[0]?.request).not.toHaveProperty("signal");
		await expect(generation.generateText({ messages })).resolves.toMatchObject({ text: "生成" });
		expect(calls).toHaveLength(2);
	});

	test("生成成功和失败均移除调用方信号的监听", async () => {
		const { services } = fakeServices(true);
		const generation = await createProductTextGenerationResolver(services)(contextFor({ sub: "user-1" }));
		if (!generation.available) throw new Error("expected available generation");
		const { signal } = new AbortController();
		const add = spyOn(signal, "addEventListener");
		const remove = spyOn(signal, "removeEventListener");
		const request = { messages: [{ role: "user", content: "续写" }], signal } as const;
		try {
			await generation.generateText(request);
			services.generateText = async () => { throw new Error("模型错误"); };
			await expect(generation.generateText(request)).rejects.toThrow("模型错误");
			expect(add).toHaveBeenCalledTimes(2);
			expect(remove).toHaveBeenCalledTimes(2);
			for (const [, listener] of add.mock.calls) expect(remove).toHaveBeenCalledWith("abort", listener);
		} finally {
			add.mockRestore();
			remove.mockRestore();
		}
	});

	test("refuses requests without an authenticated user before asking the Runtime", async () => {
		const { services, statusRoles } = fakeServices(true);
		const resolve = createProductTextGenerationResolver(services);

		expect(await resolve(contextFor(undefined))).toMatchObject({ available: false, code: "UNAUTHENTICATED" });
		expect(await resolve(contextFor({ sub: "  " }))).toMatchObject({ available: false, code: "UNAUTHENTICATED" });
		expect(statusRoles).toEqual([]);
	});

	test("explains an unconfigured default model in author-facing words", async () => {
		const { services, calls } = fakeServices(false);
		const generation = await createProductTextGenerationResolver(services)(contextFor({ sub: "user-1" }));

		expect(generation).toEqual({
			available: false,
			code: "MODEL_NOT_CONFIGURED",
			message: "还没有设置默认模型。",
			suggestedAction: "在设置里配置 AI 供应商并选定默认模型后重试。",
		});
		expect(calls).toEqual([]);
	});

	test("the real Runtime reports a fresh install without a default model through the bridge", async () => {
		const generation = await createProductTextGenerationResolver()(contextFor({ sub: "user-1" }));
		expect(generation).toMatchObject({ available: false, code: "MODEL_NOT_CONFIGURED" });
	});

	test("an authenticated writing-mode request falls back to a prompt preview with an explanation", async () => {
		const app = new Hono();
		app.use(async (c, next) => {
			c.set("user" as never, { sub: "user-1", role: "user" } as never);
			await next();
		});
		app.route("", novelDomainRoutes);

		const response = await app.request("/api/books/book-a/inline-write", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "continuation", selectedText: "她停在门前。" }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			mode: "prompt-preview",
			reason: "model-unavailable",
			modelUnavailableCode: "MODEL_NOT_CONFIGURED",
			explanation: { what: "还没有设置默认模型。", next: expect.any(String) },
		});
	});
});
