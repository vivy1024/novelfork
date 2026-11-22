import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeStorageDatabase,
	initializeStorageDatabase,
	runStorageMigrations,
	type StorageDatabase,
} from "@vivy1024/novelfork-core";
import { handleJingweiWrite } from "./jingwei-write-handler.js";

const tempDirs: string[] = [];

async function createStorage(): Promise<StorageDatabase> {
	const dir = join(tmpdir(), `novelfork-jingwei-write-retire-${crypto.randomUUID()}`);
	await mkdir(dir, { recursive: true });
	tempDirs.push(dir);
	const storage = initializeStorageDatabase({ databasePath: join(dir, "novelfork.db") });
	runStorageMigrations(storage);
	const now = Date.now();
	storage.sqlite
		.prepare(
			`INSERT INTO book (id, name, jingwei_mode, current_chapter, created_at, updated_at)
       VALUES ('book-1', '测试书', 'dynamic', 0, ?, ?)`,
		)
		.run(now, now);
	storage.sqlite
		.prepare(
			`INSERT INTO story_jingwei_section (
        id, book_id, key, name, description, "order", enabled, show_in_sidebar,
        participates_in_ai, default_visibility, fields_json, created_at, updated_at
      ) VALUES (?, 'book-1', 'factions', '势力', '', 0, 1, 1, 1, 'tracked', '[]', ?, ?)`,
		)
		.run("sec-factions", now, now);
	storage.sqlite
		.prepare(
			`INSERT INTO story_jingwei_entry (
        id, book_id, section_id, title, content_md, tags_json, aliases_json, custom_fields_json,
        related_chapter_numbers_json, related_entry_ids_json, visibility_rule_json, participates_in_ai,
        category, fields_json, sort_order, lifecycle, layer, importance, source, revision_history,
        conflict_status, status, version, created_at, updated_at
      ) VALUES (
        'canon-bad', 'book-1', 'sec-factions', '书籍前提', ?,
        '[]', '[]', '{}', '[]', '[]', '{"type":"tracked"}', 1,
        'factions', '{}', 0, 'active', 'canon', 90, 'user', '[]',
        'none', 'confirmed', 1, ?, ?
      )`,
		)
		.run("# 书籍前提\n\n2025年灵启，错误世界线。", now, now);
	return storage;
}

describe("lore.write / jingwei.write retire", () => {
	let storage: StorageDatabase;

	beforeEach(async () => {
		storage = await createStorage();
	});

	afterEach(async () => {
		closeStorageDatabase();
		await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	test("delete on canon fails with retire guidance", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "delete",
			title: "书籍前提",
			entryId: "canon-bad",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBe("canon-immutable");
			expect(result.summary).toContain("retire");
		}
	});

	test("retire without confirmCanonEdit fails for canon", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "retire",
			title: "书籍前提",
			entryId: "canon-bad",
			reason: "错误世界线",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toBe("canon-confirm-required");
		}
	});

	test("retire with confirmCanonEdit opts canon out of AI without changing layer/content", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "retire",
			title: "书籍前提",
			entryId: "canon-bad",
			confirmCanonEdit: true,
			reason: "factions 误放；含 2025年灵启；权威在 premise",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data.action).toBe("retired");
			expect(result.data.layer).toBe("canon");
		}
		const row = storage.sqlite
			.prepare(
				`SELECT layer, content_md, participates_in_ai, deleted_at, lifecycle, status, conflict_status
         FROM story_jingwei_entry WHERE id = 'canon-bad'`,
			)
			.get() as {
			layer: string;
			content_md: string;
			participates_in_ai: number;
			deleted_at: number | null;
			lifecycle: string;
			status: string;
			conflict_status: string;
		};
		expect(row.layer).toBe("canon");
		expect(row.content_md).toContain("2025年灵启");
		expect(row.participates_in_ai).toBe(0);
		expect(row.deleted_at).not.toBeNull();
		expect(row.lifecycle).toBe("archived");
		expect(row.status).toBe("needs-review");
		// retire 退出 AI，不改 layer/正文；conflict_status 权威枚举是 none|pending|resolved，退役不是协同冲突。
		expect(row.conflict_status).toBe("none");
		const rev = storage.sqlite
			.prepare(`SELECT reason, changed_by FROM jingwei_revision WHERE entry_id = 'canon-bad'`)
			.get() as { reason: string; changed_by: string };
		expect(rev.changed_by).toBe("agent-retire");
		expect(rev.reason).toContain("2025");
	});
});

describe("jingwei.write canon update", () => {
	let storage: StorageDatabase;

	beforeEach(async () => {
		storage = await createStorage();
	});

	afterEach(async () => {
		closeStorageDatabase();
		await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	function seedDynamicCategoryCanon() {
		const now = Date.now();
		storage.sqlite
			.prepare(
				`INSERT INTO story_jingwei_section (
					id, book_id, key, name, description, "order", enabled, show_in_sidebar,
					participates_in_ai, default_visibility, fields_json, created_at, updated_at
				) VALUES (?, 'book-1', 'relationships', '关系', '', 0, 1, 1, 1, 'tracked', '[]', ?, ?)`,
			)
			.run("sec-relationships", now, now);
		storage.sqlite
			.prepare(
				`INSERT INTO story_jingwei_entry (
					id, book_id, section_id, title, content_md, tags_json, aliases_json, custom_fields_json,
					related_chapter_numbers_json, related_entry_ids_json, visibility_rule_json, participates_in_ai,
					category, fields_json, sort_order, lifecycle, layer, importance, source, revision_history,
					conflict_status, status, version, created_at, updated_at
				) VALUES (
					'canon-rel', 'book-1', 'sec-relationships', '宿敌关系', '旧文本：甲视乙为宿敌。',
					'[]', '[]', '{}', '[]', '[]', '{"type":"tracked"}', 1,
					'relationships', '{}', 0, 'active', 'canon', 90, 'user', '[]',
					'none', 'confirmed', 1, ?, ?
				)`,
			)
			.run(now, now);
	}

	test("update canon without confirmCanonEdit is refused", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "update",
			title: "书籍前提",
			entryId: "canon-bad",
			contentMd: "# 书籍前提\n\n修正后的世界线。",
			reason: "纠正错误世界线",
			source: "作者口述",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toBe("canon-confirm-required");
	});

	test("update canon overwrite with confirm + reason + source succeeds and keeps layer", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "update",
			title: "书籍前提",
			entryId: "canon-bad",
			contentMd: "# 书籍前提\n\n2035年灵启，修正后的世界线。",
			confirmCanonEdit: true,
			reason: "纠正错误世界线",
			source: "作者口述",
		});
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data.action).toBe("updated");
		const row = storage.sqlite
			.prepare(`SELECT layer, content_md FROM story_jingwei_entry WHERE id = 'canon-bad'`)
			.get() as { layer: string; content_md: string };
		expect(row.layer).toBe("canon");
		expect(row.content_md).toContain("2035年灵启");
		expect(row.content_md).not.toContain("2025年灵启");
		const rev = storage.sqlite
			.prepare(`SELECT reason, content_md FROM jingwei_revision WHERE entry_id = 'canon-bad' ORDER BY created_at DESC LIMIT 1`)
			.get() as { reason: string; content_md: string };
		expect(rev.reason).toContain("纠正错误世界线");
		expect(rev.content_md).toContain("2025年灵启");
	});

	test("update canon with explicit non-canon layer is still refused", async () => {
		const result = await handleJingweiWrite({
			bookId: "book-1",
			action: "update",
			title: "书籍前提",
			entryId: "canon-bad",
			layer: "dynamic",
			contentMd: "降级",
			confirmCanonEdit: true,
			reason: "试图降级",
			source: "作者口述",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toBe("canon-immutable");
	});

	test("canon entry in a dynamic-default category: overwrite needs reason, append does not", async () => {
		seedDynamicCategoryCanon();
		const overwrite = await handleJingweiWrite({
			bookId: "book-1",
			action: "update",
			title: "宿敌关系",
			entryId: "canon-rel",
			category: "relationships",
			contentMd: "新文本：甲与乙实为同盟。",
			confirmCanonEdit: true,
		});
		expect(overwrite.ok).toBe(false);
		if (!overwrite.ok) expect(overwrite.error).toBe("canon-reason-required");
		const appended = await handleJingweiWrite({
			bookId: "book-1",
			action: "update",
			title: "宿敌关系",
			entryId: "canon-rel",
			category: "relationships",
			contentMd: "补充：第3章后转为暗中合作。",
			mode: "append",
			confirmCanonEdit: true,
		});
		expect(appended.ok).toBe(true);
		const row = storage.sqlite
			.prepare(`SELECT layer, content_md FROM story_jingwei_entry WHERE id = 'canon-rel'`)
			.get() as { layer: string; content_md: string };
		expect(row.layer).toBe("canon");
		expect(row.content_md).toContain("旧文本");
		expect(row.content_md).toContain("暗中合作");
	});
});
