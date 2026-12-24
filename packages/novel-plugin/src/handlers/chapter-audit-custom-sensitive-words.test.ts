/**
 * chapter.audit（quality 模式）接入本书禁用词的链路测试：
 * book.json 的 customSensitiveWords 按行解析后传给 handleChapterAuditV2，
 * 命中正文记为 H10 hard 违反；不含禁用词的书不受影响。
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { closeStorageDatabase, initializeStorageDatabase, runStorageMigrations } from "@vivy1024/novelfork-core/storage";

import { executeRuntimeDomainTool } from "./runtime-domain-tools.js";

const roots: string[] = [];

afterEach(async () => {
  closeStorageDatabase();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createBook(customSensitiveWords?: string): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "novelfork-audit-custom-words-"));
  roots.push(projectRoot);
  const bookRoot = join(projectRoot, "books", "book-1");
  await mkdir(join(bookRoot, "chapters"), { recursive: true });
  await writeFile(join(bookRoot, "book.json"), JSON.stringify({
    id: "book-1",
    title: "测试书",
    platform: "other",
    chapterWordCount: 2000,
    ...(typeof customSensitiveWords === "string" ? { customSensitiveWords } : {}),
  }), "utf8");
  const storage = initializeStorageDatabase({ databasePath: join(projectRoot, "novelfork.db") });
  runStorageMigrations(storage);
  return bookRoot;
}

const BASE_TEXT = "林舟推开山门，青铜铃在风里发出清响。".repeat(120);

describe("chapter.audit 接入本书禁用词（customSensitiveWords）", () => {
  it("命中 book.json 自定义禁用词时记为 H10 hard 违反", async () => {
    const bookRoot = await createBook("魔尊转世\n禁词甲\n");
    const content = `${BASE_TEXT}\n守门人低声道：你就是那魔尊转世？`;
    const result = await executeRuntimeDomainTool(
      "chapter.audit",
      { chapterNumber: 4, content },
      { bookId: "book-1", root: bookRoot },
      {} as never,
    );
    expect(result?.ok).toBe(true);
    const data = result!.data as { hardViolations: Array<{ ruleId: string; description: string }> };
    const hit = data.hardViolations.find((violation) => violation.ruleId === "H10");
    expect(hit).toBeDefined();
    expect(hit!.description).toContain("魔尊");
  });

  it("book.json 未配置禁用词时不产生 H10 违反", async () => {
    const bookRoot = await createBook();
    const content = `${BASE_TEXT}\n守门人低声道：你就是那魔尊转世？`;
    const result = await executeRuntimeDomainTool(
      "chapter.audit",
      { chapterNumber: 4, content },
      { bookId: "book-1", root: bookRoot },
      {} as never,
    );
    expect(result?.ok).toBe(true);
    const data = result!.data as { hardViolations: Array<{ ruleId: string }> };
    expect(data.hardViolations.some((violation) => violation.ruleId === "H10")).toBe(false);
  });

  it("正文干净时即使配置禁用词也不误报", async () => {
    const bookRoot = await createBook("魔尊转世");
    const result = await executeRuntimeDomainTool(
      "chapter.audit",
      { chapterNumber: 4, content: BASE_TEXT },
      { bookId: "book-1", root: bookRoot },
      {} as never,
    );
    expect(result?.ok).toBe(true);
    const data = result!.data as { hardViolations: Array<{ ruleId: string }> };
    expect(data.hardViolations.some((violation) => violation.ruleId === "H10")).toBe(false);
  });
});
