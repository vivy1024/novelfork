/**
 * 写作层读取路径零隐式写回归测试。
 *
 * 锁的语义：resolveWritingLayers / loadWritingLayerRevisions（GET /writing-layers 背后的读取）
 * 不得落盘任何内容——既不写迁移记账文件 story/.layer-authority-migration.json，
 * 也不把旧版 story/current_focus.md、story/book_rules.md 的内容写进经纬（section/entry）。
 * 迁移只发生在：产品启动整批执行、写管线（write-preflight / pipeline-write-service）、
 * 设定文件导入 POST，以及测试里显式调用 ensureLayerAuthorityMigrated。
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../jingwei/repositories/section-repo.js";
import { loadWritingLayerRevisions, resolveWritingLayers } from "./layer-store.js";

const tempDirs: string[] = [];
const storages: StorageDatabase[] = [];

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "novelfork-layer-readonly-"));
  tempDirs.push(dir);
  const storage = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
  storages.push(storage);
  runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });
  await createBookRepository(storage).create({
    id: "book-1",
    name: "测试书",
    jingweiMode: "dynamic",
    currentChapter: 1,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const bookRoot = join(dir, "book-1");
  await mkdir(join(bookRoot, "story"), { recursive: true });
  return { storage, bookRoot, bookId: "book-1" };
}

/** 递归列出目录下所有相对路径（文件 + 目录），用于比对读取前后树不变。 */
async function listTree(root: string, base = root): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    const rel = full.slice(base.length + 1).replaceAll("\\", "/");
    out.push(rel + (entry.isDirectory() ? "/" : ""));
    if (entry.isDirectory()) out.push(...await listTree(full, base));
  }
  return out.sort();
}

afterEach(async () => {
  for (const storage of storages.splice(0)) storage.close();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("写作层读取零隐式写", () => {
  it("带着旧版 current_focus.md / book_rules.md 的书，读取不写迁移记账、不写经纬", async () => {
    const { storage, bookRoot, bookId } = await setup();
    await writeFile(join(bookRoot, "story", "current_focus.md"), "旧聚焦：主角下山复仇\n", "utf8");
    await writeFile(join(bookRoot, "story", "book_rules.md"), "---\nprohibitions:\n  - 不写流水账\n---\n", "utf8");
    const treeBefore = await listTree(bookRoot);
    const entriesBefore = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
    const sectionsBefore = await createStoryJingweiSectionRepository(storage).listByBook(bookId);

    // 浏览路径重复读取（首轮与 N 轮后同语义）：都不允许触发迁移写。
    for (let round = 0; round < 3; round += 1) {
      await resolveWritingLayers({ bookRoot, storage, bookId });
      await loadWritingLayerRevisions(bookRoot);
    }

    expect(await listTree(bookRoot)).toEqual(treeBefore);
    expect(await createStoryJingweiEntryRepository(storage).listByBook(bookId)).toEqual(entriesBefore);
    expect(await createStoryJingweiSectionRepository(storage).listByBook(bookId)).toEqual(sectionsBefore);
    // 旧文件内容没有落库，但读取按迁移后的样子只读预演：作者首次打开设置不会看到空白。
    const resolved = await resolveWritingLayers({ bookRoot, storage, bookId });
    expect(resolved.bookDesign.currentFocus).toContain("主角下山复仇");
    expect(resolved.bookRuleEntries.map((rule) => rule.content)).toEqual([expect.stringContaining("不写流水账")]);
    expect(await listTree(bookRoot)).toEqual(treeBefore);
    expect(await createStoryJingweiEntryRepository(storage).listByBook(bookId)).toEqual(entriesBefore);
  });

  it("作者意图文件照常只读返回，revision 读取不产生任何文件", async () => {
    const { storage, bookRoot, bookId } = await setup();
    await writeFile(join(bookRoot, "story", "author_intent.md"), "写一部复仇主线长篇小说\n", "utf8");
    const treeBefore = await listTree(bookRoot);

    const resolved = await resolveWritingLayers({ bookRoot, storage, bookId });
    expect(resolved.bookDesign.authorIntent).toContain("复仇主线");
    const revisions = await loadWritingLayerRevisions(bookRoot);
    expect(typeof revisions.authorIntent).toBe("string");
    expect(revisions.authorIntent).not.toBe("missing");

    expect(await listTree(bookRoot)).toEqual(treeBefore);
  });
});
