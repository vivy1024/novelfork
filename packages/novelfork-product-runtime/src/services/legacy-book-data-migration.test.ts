import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";

import { readCurrentFocusDocFromStorage } from "../../../novel-plugin/src/engine/jingwei/current-focus";
import { createBookRepository } from "../../../novel-plugin/src/engine/jingwei/repositories/book-repo";
import type { BookRuntimeBindingRecord } from "./book-binding";
import { migrateLegacyBookData, reconcileLegacyBookData } from "./legacy-book-data-migration";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const binding = (bookId: string, root: string): BookRuntimeBindingRecord => ({
	id: `b-${bookId}`,
	runtimeProjectId: `p-${bookId}`,
	bookId,
	bookRoot: root,
	createdByUserId: null,
	createdAt: "",
	updatedAt: "",
});

describe("书目录旧数据一次性迁移", () => {
	test("带旧字段的书折进 pacingOverrides，没有旧字段的书不改写，缺失书根跳过", async () => {
		const booksRoot = await realpath(await mkdtemp(join(tmpdir(), "nf-legacy-foreshadow-")));
		dirs.push(booksRoot);
		const legacyRoot = join(booksRoot, "book-legacy");
		const cleanRoot = join(booksRoot, "book-clean");
		await mkdir(legacyRoot, { recursive: true });
		await mkdir(cleanRoot, { recursive: true });
		await writeFile(join(legacyRoot, "book.json"), JSON.stringify({
			id: "book-legacy", chapterWordCount: 2000, foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 },
		}), "utf8");
		const cleanRaw = JSON.stringify({ id: "book-clean", pacingOverrides: { remindLimit: 4 } });
		await writeFile(join(cleanRoot, "book.json"), cleanRaw, "utf8");

		const result = await reconcileLegacyBookData([
			binding("book-legacy", legacyRoot),
			binding("book-clean", cleanRoot),
			binding("book-gone", join(booksRoot, "book-gone")),
		], booksRoot);

		expect(result).toEqual({ migrated: 1, skipped: 1 });
		const migrated = JSON.parse(await readFile(join(legacyRoot, "book.json"), "utf8"));
		expect(migrated).toEqual({
			id: "book-legacy", chapterWordCount: 2000, pacingOverrides: { foreshadowWatchWords: 10_000, foreshadowOverdueWords: 24_000 },
		});
		expect(await readFile(join(cleanRoot, "book.json"), "utf8")).toBe(cleanRaw);

		// 幂等：再跑一次不再改写。
		expect(await reconcileLegacyBookData([binding("book-legacy", legacyRoot)], booksRoot)).toEqual({ migrated: 0, skipped: 0 });
	});

	test("旧文风指纹升级为预设，旧文件保留；已有预设的书不动", async () => {
		const booksRoot = await realpath(await mkdtemp(join(tmpdir(), "nf-legacy-style-")));
		dirs.push(booksRoot);
		const bookRoot = join(booksRoot, "book-style");
		await mkdir(join(bookRoot, "story"), { recursive: true });
		await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-style" }), "utf8");
		const legacy = JSON.stringify({ avgSentenceLength: 18, sentenceLengthStdDev: 4, vocabularyDiversity: 0.6 });
		await writeFile(join(bookRoot, "story", "style_profile.json"), legacy, "utf8");

		const result = await migrateLegacyBookData(bookRoot, "book-style");
		expect(result).toEqual({ foreshadowThresholds: false, styleProfile: true });
		const preset = JSON.parse(await readFile(join(bookRoot, "story", "style_preset.json"), "utf8"));
		expect(preset.fingerprint).toMatchObject(JSON.parse(legacy));
		expect(await readFile(join(bookRoot, "story", "style_profile.json"), "utf8")).toBe(legacy);
		expect(await migrateLegacyBookData(bookRoot, "book-style")).toEqual({ foreshadowThresholds: false, styleProfile: false });
	});

	test("给了 storage 时旧 current_focus.md 迁进经纬罗盘并记账；不给 storage 不碰写作层", async () => {
		const booksRoot = await realpath(await mkdtemp(join(tmpdir(), "nf-legacy-layer-")));
		dirs.push(booksRoot);
		const bookRoot = join(booksRoot, "book-layer");
		await mkdir(join(bookRoot, "story"), { recursive: true });
		await writeFile(join(bookRoot, "book.json"), JSON.stringify({ id: "book-layer" }), "utf8");
		await writeFile(join(bookRoot, "story", "current_focus.md"), "# 当前聚焦\n\n药园日常。\n", "utf8");
		const storage = createStorageDatabase({ databasePath: join(booksRoot, "novelfork.db") });
		try {
			runStorageMigrations(storage);
			const now = new Date("2026-01-01T00:00:00.000Z");
			await createBookRepository(storage).create({ id: "book-layer", name: "测试书", jingweiMode: "dynamic", currentChapter: 1, createdAt: now, updatedAt: now });

			await migrateLegacyBookData(bookRoot, "book-layer");
			await expect(readFile(join(bookRoot, "story", ".layer-authority-migration.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

			await migrateLegacyBookData(bookRoot, "book-layer", storage);
			expect(readCurrentFocusDocFromStorage(storage, "book-layer")).toBe("药园日常。");
			expect(JSON.parse(await readFile(join(bookRoot, "story", ".layer-authority-migration.json"), "utf8")).currentFocus.outcome).toBe("migrated");
		} finally {
			storage.sqlite.close();
		}
	});
});
