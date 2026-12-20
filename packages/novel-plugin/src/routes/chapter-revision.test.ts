import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import * as coreModule from "@vivy1024/novelfork-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { autoCommitBookChapter } from "../engine/writing-resource/book-git-commit.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { createChapterRevisionRouter } from "./chapter-revision.js";

const tempDirs: string[] = [];
let activeStorage: StorageDatabase | undefined;
let testDir: string;
let app: ReturnType<typeof createChapterRevisionRouter>;

beforeEach(async () => {
  testDir = join(tmpdir(), `novelfork-revision-apply-${crypto.randomUUID()}`);
  await mkdir(join(testDir, "chapters", "卷01"), { recursive: true });
  tempDirs.push(testDir);
  activeStorage = createStorageDatabase({ databasePath: join(testDir, "novelfork.db") });
  // 采用落盘的附带动作要写作日志与审计过期表；与线上同构建全量 schema。
  runStorageMigrations(activeStorage, { migrationsDir: join(process.cwd(), "..", "core", "src", "storage", "migrations") });
  activeStorage.sqlite.prepare(`INSERT INTO "book" (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run("book-1", "测试书", Date.now(), Date.now());
  vi.spyOn(coreModule, "getStorageDatabase").mockImplementation(() => activeStorage!);
  await writeFile(join(testDir, "book.json"), JSON.stringify({ id: "book-1", title: "测试", chapterWordCount: 3000 }), "utf8");
  app = createChapterRevisionRouter({ resolveBookRoot: () => testDir });
});

afterEach(async () => {
  if (activeStorage) {
    activeStorage.close();
    activeStorage = undefined;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function seedChapter(chapterNumber: number, content: string): Promise<void> {
  const fileName = `卷01/${String(chapterNumber).padStart(4, "0")}_旧章.md`;
  await writeFile(join(testDir, "chapters", fileName), content, "utf8");
  await writeFile(
    join(testDir, "chapters", "index.json"),
    JSON.stringify([{ id: `chapter:${chapterNumber}`, fileName, number: chapterNumber, title: "旧章", wordCount: content.length, status: "accepted", updatedAt: new Date().toISOString() }]),
    "utf8",
  );
}

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("章节历史恢复", () => {
  const relativePath = "chapters/卷01/0003_旧章.md";
  const restore = (commitSha: string, expectedHash?: string, expectedManuscriptId?: string | null) => app.request("/api/books/book-1/chapters/3/restore", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commitSha, expectedHash, expectedManuscriptId }),
  });

  it("不带基准、基准非法或仅换行变动时不触发旧书布局迁移、索引回填", async () => {
    const path = join(testDir, "chapters/0003_旧章.md");
    const text = "作者版本。\r\n";
    await writeFile(path, text);
    const history = await app.request("/api/books/book-1/chapters/3/history");
    expect(await history.json()).toMatchObject({ relativePath: "chapters/0003_旧章.md" });
    expect((await restore("1234567", "not-a-sha")).status).toBe(400);
    expect((await restore("1234567", hash(text), "replaced")).status).toBe(409);
    for (const expectedHash of [undefined, hash("作者版本。\n")]) {
      const response = await restore("1234567", expectedHash);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, error: "chapter-concurrent-modification", explanation: {
        whatHappened: expect.any(String), whyItMatters: expect.any(String), suggestedAction: expect.any(String),
      } });
    }
    expect(await readFile(path, "utf8")).toBe(text);
    await expect(readFile(join(testDir, "chapters/index.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([relativePath, "chapters/0003_旧章.md"])("%s：排队恢复不覆盖新稿，正确基准返回正文、原样指纹与现行路径", async (historyPath) => {
    const original = "  第三章历史原文。\n\n";
    if (historyPath === relativePath) await seedChapter(3, original);
    else {
      await writeFile(join(testDir, historyPath), original);
      await writeFile(join(testDir, "chapters/index.json"), "[]");
    }
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete (env as NodeJS.ProcessEnv)[name];
    await promisify(execFile)("git", ["-C", testDir, "init"], { env, windowsHide: true });
    const snapshot = await autoCommitBookChapter({
      bookRoot: testDir, chapterNumber: 3, title: "旧章", mode: "new", relativePaths: [historyPath, "chapters/index.json"],
    });
    expect(snapshot).toMatchObject({ status: "committed", commitSha: expect.any(String) });
    const commitSha = snapshot.commitSha!;
    const file = join(testDir, historyPath);
    const opened = "已打开的稿件\n";
    const newer = "另一个窗口的新稿\r\n";
    await writeFile(file, opened);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writer = withChapterIndexLock(testDir, async () => {
      await gate;
      await writeFile(file, newer);
    });
    const pending = restore(commitSha, hash(opened));
    release();
    await writer;
    expect((await pending).status).toBe(409);
    expect(await readFile(file, "utf8")).toBe(newer);
    const restored = await restore(commitSha, hash(newer));
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ ok: true, content: original, chapterContentHash: hash(original), relativePath, committed: true });
    expect(await readFile(join(testDir, relativePath), "utf8")).toBe(original);
    const { stdout } = await promisify(execFile)("git", ["-C", testDir, "show", `HEAD:${relativePath}`], { env, windowsHide: true });
    expect(stdout).toBe(original);
    expect((await restore(commitSha, hash(newer))).status).toBe(409);
  }, 20_000);
});

describe("章节历史接口的越界防护", () => {
  it("索引里的 fileName 越出 chapters/ 时，历史与恢复接口绝不按它读到书外文件", async () => {
    // 恶意/损坏索引：fileName 含 .. 指向书根的 book.json。防线是双层的：
    // readChapterIndex（S1.1）读取时整条过滤越界条目，chapter-revision 的
    // resolveChapterRelativePath 再复核兜底。对账可能按磁盘正文重建索引，
    // 所以不锁死状态码；真正必须钉死的是：返回内容绝不可能是 book.json 的内容。
    await writeFile(join(testDir, "chapters", "卷01", "0003_旧章.md"), "第 3 章正文。", "utf8");
    await writeFile(
      join(testDir, "chapters", "index.json"),
      JSON.stringify([{ id: "chapter:3", fileName: "../../book.json", chapterNumber: 3, title: "旧章", wordCount: 10, status: "accepted", updatedAt: new Date().toISOString() }]),
      "utf8",
    );

    const historyResp = await app.request("http://local/api/books/book-1/chapters/3/history");
    const historyBody = await historyResp.json();
    expect(JSON.stringify(historyBody)).not.toContain("测试书");
    expect(JSON.stringify(historyBody)).not.toContain("chapterWordCount");
    if (historyResp.status === 200 && historyBody.ok === true && typeof historyBody.content === "string") {
      expect(historyBody.content).not.toContain("测试书");
    }

    // 反斜杠形态同样绝不越界读出。
    await writeFile(
      join(testDir, "chapters", "index.json"),
      JSON.stringify([{ id: "chapter:3", fileName: "..\..\book.json", chapterNumber: 3, title: "旧章", wordCount: 10, status: "accepted", updatedAt: new Date().toISOString() }]),
      "utf8",
    );
    const resp2 = await app.request("http://local/api/books/book-1/chapters/3/history");
    const body2 = await resp2.json();
    expect(JSON.stringify(body2)).not.toContain("chapterWordCount");
  });
});
