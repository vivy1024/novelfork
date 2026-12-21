import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
	bookDomainRoutes,
	bookNarratorGatewayRoutes,
	bookWorkspaceRoutes,
	novelForkProductBooksRoutes,
} from "./books";
import { bundledPluginRoutes } from "./bundled-plugins";
import { novelDomainRoutes } from "./domain";
import { getControlledBooksRoot } from "../services/book-binding";
import { novelForkProductBookService } from "../services/book-provision";
import {
	getProductBootstrapCapabilities,
	PRODUCT_CONTRACT_VERSION,
} from "../services/product-contract";

function inventory(router: { routes: Array<{ method: string; path: string }> }): string[] {
	return router.routes.map((route) => `${route.method} ${route.path}`).sort();
}

describe("NovelFork product route inventory", () => {
	test("returns contract metadata from bootstrap without using flags as route gates", async () => {
		const listReadyBooks = novelForkProductBookService.listReadyBooks;
		const listBoundNarrators = novelForkProductBookService.listBoundNarrators;
		const originalFlag = process.env.NARRAFORK_FEATURE_RUNTIME_NARRATOR_PARITY;
		novelForkProductBookService.listReadyBooks = async () => [];
		novelForkProductBookService.listBoundNarrators = async () => [];
		process.env.NARRAFORK_FEATURE_RUNTIME_NARRATOR_PARITY = "true";
		try {
			const app = new Hono<{ Variables: { user: { sub: string; role: "admin" | "user" } } }>();
			app.use("*", async (c, next) => {
				c.set("user", { sub: "contract-user", role: "user" });
				await next();
			});
			app.route("/", novelForkProductBooksRoutes);
			const response = await app.request("/bootstrap");
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				contractVersion: PRODUCT_CONTRACT_VERSION,
				features: { runtimeNarratorParity: true },
				capabilities: getProductBootstrapCapabilities(),
				books: [],
				narrators: [],
			});
		} finally {
			novelForkProductBookService.listReadyBooks = listReadyBooks;
			novelForkProductBookService.listBoundNarrators = listBoundNarrators;
			if (originalFlag === undefined) delete process.env.NARRAFORK_FEATURE_RUNTIME_NARRATOR_PARITY;
			else process.env.NARRAFORK_FEATURE_RUNTIME_NARRATOR_PARITY = originalFlag;
		}
	});

	test("只有管理员可请求真实书库目录，客户端不能指定目录", async () => {
		const app = new Hono<{ Variables: { user: { sub: string; sid: string; role: "admin" | "user" } } }>();
		let role: "admin" | "user" = "user";
		app.use("*", async (c, next) => {
			c.set("user", { sub: "library-test", sid: "library-test-session", role });
			await next();
		});
		app.route("/", novelForkProductBooksRoutes);
		const request = () => app.request("/prepare-library", { method: "POST", body: JSON.stringify({ path: "source" }) });
		expect((await request()).status).toBe(403);
		role = "admin";
		const response = await request();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ path: getControlledBooksRoot() });
	});

	test("keeps the product bootstrap and book lifecycle surface explicit", () => {
		expect(inventory(novelForkProductBooksRoutes)).toEqual(
			[
				"DELETE /books/:bookId",
				"GET /books",
				"GET /books/:bookId/resources",
				"GET /books/:bookId/status",
				"GET /bootstrap",
				"POST /prepare-library",
				"POST /books",
				"POST /books/import",
				"POST /books/sample",
				"POST /books/:bookId/claim",
				"POST /books/:bookId/rebind-workspace",
				"POST /books/:bookId/repair",
				"POST /books/:bookId/retry",
			].sort(),
		);
	});

	test("keeps workspace mutations constrained to chapter create and semantic resource save", () => {
		expect(inventory(bookWorkspaceRoutes)).toEqual(
			["GET /", "POST /chapters", "PUT /resources/:resourceId"].sort(),
		);
	});

	test("keeps book narrator history and creation on the trusted product gateway", () => {
		expect(inventory(bookNarratorGatewayRoutes)).toEqual(
			["GET /", "POST /", "POST /ensure-workflow-team"].sort(),
		);
	});

	test("exposes the bundled narrator-team install path for one-click team enablement", () => {
		expect(inventory(bundledPluginRoutes)).toEqual(
			["GET /narrator-team/status", "POST /narrator-team/install"].sort(),
		);
	});

	test("exposes book-scoped writing configuration endpoints on trusted domain routes", () => {
		const paths = inventory(bookDomainRoutes);
		expect(paths).toContain("POST /guided-setup");
		expect(paths).toEqual(expect.arrayContaining([
			"PUT /",
			"GET /writing-skills",
			"PUT /writing-skills",
		]));
		// 旧 Preset/Beat 端点已随 Writing Skills 迁移下线，不能再出现。
		expect(paths).not.toContain("GET /presets");
		expect(paths).not.toContain("PUT /presets");
		expect(paths).not.toContain("GET /beat-templates");
		expect(paths).not.toContain("PUT /beat-template");
	});

	test("mounts book-scoped chapter annotations (read + whole-chapter save) on the trusted domain surface", () => {
		const paths = inventory(novelDomainRoutes);
		expect(paths).toEqual(expect.arrayContaining([
			"GET /api/books/:bookId/chapters/:chapterNumber/annotations",
			"PUT /api/books/:bookId/chapters/:chapterNumber/annotations",
		]));
	});
});
