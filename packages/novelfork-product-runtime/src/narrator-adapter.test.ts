import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { novelForkProductIntegration, resolveNovelBookSubagentTemplate } from "./index";

const RUNTIME_TOOL_ROUTINES_SPECIFIER = resolve(
	import.meta.dir,
	"../../narrafork-runtime-private/server/lib/product-host/tool-routines.ts",
);

/**
 * 书籍叙述者的工具按 NarraFork 的权限与套路体系管理：产品给 Runtime 的只有工具、权限策略、
 * 工具套路与本趟可见性；启用哪些工具由 Runtime 的「可选工具」套路、/load 与持久化加载决定。
 */
describe("产品注册给 Runtime 的书籍叙述者适配器", () => {
	const narrator = novelForkProductIntegration.narrator;

	test("转发小说工具的权限策略（Runtime 据此按会话权限模式过滤与审批）", () => {
		expect(narrator?.getToolPermissionPolicy?.("chapter_commit")).toMatchObject({
			risk: "confirmed-write",
			visibility: "author",
		});
		expect(narrator?.getToolPermissionPolicy?.("chapter_discard_range")?.visibility).toBe("advanced");
	});

	test("每个小说工具贡献一个套路，交给「套路 › 可选工具」逐个管理", () => {
		const routines = narrator?.toolRoutines?.() ?? [];
		const registered = narrator?.toolDefinitions().map((tool) => tool.name) ?? [];
		expect(routines).toHaveLength(registered.length);
		expect(routines.every((routine) => routine.toolNames.length === 1)).toBe(true);
		const byTool = new Map(routines.map((routine) => [routine.toolNames[0], routine]));
		expect(byTool.get("chapter_commit")).toMatchObject({ id: "novelfork.chapter.commit", defaultMode: "resident" });
		expect(byTool.get("workflow_step")?.defaultMode).toBe("resident");
		expect(byTool.get("chapter_discard_range")).toMatchObject({ id: "novelfork.chapter.discard-range", defaultMode: "manual" });
		expect(byTool.get("market_radar")?.defaultMode).toBe("auto");
	});

	test("Runtime 的套路校验全部接受（id 合法、工具都已注册、互不抢占）", async () => {
		// 变量指示符：字面量 import 会把整棵 Runtime 源码树拉进本包的类型检查（见 book-project-owner.test.ts）。
		const { buildProductToolRoutines } = await import(RUNTIME_TOOL_ROUTINES_SPECIFIER);
		const { routines, rejected } = buildProductToolRoutines(novelForkProductIntegration, new Set<string>()) as {
			routines: readonly unknown[];
			rejected: readonly unknown[];
		};
		expect(rejected).toEqual([]);
		expect(routines).toHaveLength(narrator?.toolDefinitions().length ?? -1);
	});

	test("不再提供改写会话启用集合的 syncToolVisibility", () => {
		expect(narrator && "syncToolVisibility" in narrator).toBe(false);
	});
});

describe("resolveSubagentTemplate：本书工坊定制 → Runtime 模板投影", () => {
	const bookFor = (root: string) => ({
		resourceBindings: { "novel.book": { root } },
	}) as never;
	const noResolve = async () => null;

	test("工坊定制 id 投影成功：禁表工具过滤、目录名转线上名、prompt 补交付契约", async () => {
		const bookDir = await mkdtemp(join(tmpdir(), "novelfork-book-tpl-"));
		await mkdir(join(bookDir, "story"), { recursive: true });
		await writeFile(join(bookDir, "story", "custom_subagents.json"), JSON.stringify({
			schemaVersion: 1,
			subagents: [{
				id: "book-critic", nameZh: "毒舌审校", description: "挑对白毛病",
				tools: ["Read", "chapter.list", "Write"], prompt: "  每条意见带原句定位。 ",
				defaultModel: "test-model", updatedAt: 1,
			}],
		}), "utf8");
		const resolve = async () => bookFor(bookDir);
		const template = await resolveNovelBookSubagentTemplate(resolve, "nar-book", "book-critic");
		expect(template).not.toBeNull();
		expect(template!.id).toBe("book-critic");
		expect(template!.nameZh).toBe("毒舌审校");
		expect(template!.defaultModel).toBe("test-model");
		expect(template!.tools).toEqual(["Read", "chapter_list", "Send"]);
		expect(template!.prompt).toContain("workflow_step");
		expect(template!.prompt).toContain("每条意见带原句定位");
	});

	test("找不到的模板名 / 无书绑定 / 解析或工坊读取失败：一律回退 null", async () => {
		const bookDir = await mkdtemp(join(tmpdir(), "novelfork-book-tpl-"));
		await mkdir(join(bookDir, "story"), { recursive: true });
		await writeFile(join(bookDir, "story", "custom_subagents.json"), JSON.stringify({
			schemaVersion: 1,
			subagents: [{ id: "book-critic", nameZh: "审校", description: "", tools: ["Read"], prompt: "", updatedAt: 1 }],
		}), "utf8");
		const resolve = async () => bookFor(bookDir);
		// 工坊里没有的名字 → null（Runtime 全局子代理不该被书工坊劫持）
		expect(await resolveNovelBookSubagentTemplate(resolve, "nar-book", "ghost")).toBeNull();
		// 叙述者没有 novel.book 绑定 → null
		expect(await resolveNovelBookSubagentTemplate(noResolve, "nar-outside", "book-critic")).toBeNull();
		// 工坊文件坏了也吞错回退 null，不把委派路径打死
		await writeFile(join(bookDir, "story", "custom_subagents.json"), "not-json{", "utf8");
		expect(await resolveNovelBookSubagentTemplate(resolve, "nar-book", "book-critic")).toBeNull();
		// 适配器上确实注册了该 SPI（RuntimeProductIntegration 的公开类型还没带上它，窄化确认）
		const spi = (novelForkProductIntegration.narrator as {
			resolveSubagentTemplate?: unknown;
		} | undefined)?.resolveSubagentTemplate;
		expect(typeof spi).toBe("function");
	});

	test("P2：改过的出厂 nf-writer 按工序能力放行/剥离 Write/Edit，且支持按版本快照解析", async () => {
		const { saveSubagentToLedger, sealSubagentVersion } = await import("@vivy1024/novelfork-novel-plugin/engine");
		const bookDir = await mkdtemp(join(tmpdir(), "novelfork-book-override-"));
		// 改出厂 nf-writer → rev 1，封存后再改 → rev 2
		await saveSubagentToLedger(bookDir, {
			id: "nf-writer",
			nameZh: "执笔",
			description: "v1 执笔",
			tools: ["Read", "Write", "Edit", "workflow.step", "chapter.commit"],
			prompt: "执笔 v1 专属约束",
		});
		await sealSubagentVersion(bookDir, "nf-writer", 1);
		await saveSubagentToLedger(bookDir, {
			id: "nf-writer",
			nameZh: "执笔",
			description: "v2 执笔",
			tools: ["Read", "Write", "Edit", "workflow.step"],
			prompt: "执笔 v2 专属约束",
		});
		const resolve = async () => bookFor(bookDir);

		// 在写正文工序（allowDraftWrite=true）+ 锁定 v1：拿到 v1 提示词与 Write/Edit，chapter.commit 仍被剔除
		const writerInWriteStep = await resolveNovelBookSubagentTemplate(resolve, "nar-book", "nf-writer", {
			inspectRun: () => ({ allowDraftWrite: true, pinnedRev: 1 }),
		});
		expect(writerInWriteStep).not.toBeNull();
		expect(writerInWriteStep!.prompt).toContain("执笔 v1 专属约束");
		expect(writerInWriteStep!.tools).toContain("Write");
		expect(writerInWriteStep!.tools).toContain("Edit");
		expect(writerInWriteStep!.tools).not.toContain("chapter_commit");

		// 在非写工序（allowDraftWrite=false）+ 跟随 head（v2）：拿到 v2 提示词，但拿不到 Write/Edit
		const writerInNonWriteStep = await resolveNovelBookSubagentTemplate(resolve, "nar-book", "nf-writer", {
			inspectRun: () => ({ allowDraftWrite: false }),
		});
		expect(writerInNonWriteStep).not.toBeNull();
		expect(writerInNonWriteStep!.prompt).toContain("执笔 v2 专属约束");
		expect(writerInNonWriteStep!.tools).not.toContain("Write");
		expect(writerInNonWriteStep!.tools).not.toContain("Edit");
	});
});
