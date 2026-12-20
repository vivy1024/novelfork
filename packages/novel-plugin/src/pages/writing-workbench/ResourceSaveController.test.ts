import { describe, expect, it, vi } from "vitest";

import { saveResourceAndHydrate } from "./ResourceSaveController";
import { applyResourceDetailToNode, loadResourceDetailState } from "./ResourceDetailLoader";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

function node(overrides: Partial<WorkbenchResourceNode> = {}): WorkbenchResourceNode {
  return {
    id: "chapter:book-1:1",
    kind: "chapter",
    title: "第一章",
    content: "旧正文",
    metadata: { bookId: "book-1", chapterNumber: 1, detailSource: "detail" },
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: false, apply: false },
    ...overrides,
  };
}

describe("ResourceSaveController", () => {
  it("章节连续保存只推进本次回执确认的基准，不用另一窗口刚写入的版本", async () => {
    const opened = "a".repeat(64);
    const acknowledged = "b".repeat(64);
    const resource = {
      saveChapter: vi.fn(async () => ({ ok: true, data: { ok: true, chapterContentHash: acknowledged } })),
      getChapter: vi.fn(async () => ({ ok: true, data: { chapterNumber: 1, filename: "0001.md", content: "旧正文", chapterContentHash: opened } })),
    };
    const initial = node();
    const detail = await loadResourceDetailState(resource as never, "book-1", initial);
    const saved = await saveResourceAndHydrate(resource as never, "book-1", applyResourceDetailToNode(initial, detail), "新正文");
    expect(resource.saveChapter).toHaveBeenCalledWith("book-1", 1, { content: "新正文", expectedHash: opened });
    expect(saved.content).toBe("新正文");
    expect(saved.metadata).toMatchObject({ detailSource: "detail", filename: "0001.md", chapterContentHash: acknowledged });
    await saveResourceAndHydrate(resource as never, "book-1", saved, "再改");
    expect(resource.saveChapter).toHaveBeenLastCalledWith("book-1", 1, { content: "再改", expectedHash: acknowledged });
    expect(resource.getChapter).toHaveBeenCalledTimes(1);
  });

  it("打开时没有基准，不能临时取得最新版指纹覆盖新稿", async () => {
    const resource = { saveChapter: vi.fn(), getChapter: vi.fn() };
    await expect(saveResourceAndHydrate(resource as never, "book-1", node(), "旧窗口正文")).rejects.toThrow(/缺少打开章节时的版本/);
    expect(resource.saveChapter).not.toHaveBeenCalled();
    expect(resource.getChapter).not.toHaveBeenCalled();
  });

  it("文件树保存传递打开时的基准，回执推进后不丢失下一次冲突说明", async () => {
    const expectedHash = "a".repeat(64);
    const chapterContentHash = "b".repeat(64);
    const path = "chapters/卷01/0001_开篇.md";
    const opened = node({ metadata: { isFile: true, filePath: path, chapterContentHash: expectedHash } });
    const send = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ path, chapterContentHash }))
      .mockResolvedValueOnce(Response.json({ error: { code: "CHAPTER_CONTENT_CONFLICT", message: "正文已变化，请对照合并。" } }, { status: 409 }));
    try {
      const saved = await saveResourceAndHydrate({} as never, "book-1", opened, "新稿");
      expect(send).toHaveBeenCalledWith("/api/books/book-1/files", expect.objectContaining({
        method: "PUT", body: JSON.stringify({ path, content: "新稿", expectedHash }),
      }));
      expect(saved.metadata?.chapterContentHash).toBe(chapterContentHash);
      await expect(saveResourceAndHydrate({} as never, "book-1", saved, "再改")).rejects.toMatchObject({
        status: 409, code: "CHAPTER_CONTENT_CONFLICT", message: "正文已变化，请对照合并。",
      });
      expect(send).toHaveBeenLastCalledWith("/api/books/book-1/files", expect.objectContaining({
        method: "PUT", body: JSON.stringify({ path, content: "再改", expectedHash: chapterContentHash }),
      }));
    } finally {
      send.mockRestore();
    }
  });

  it("RED: preview 或未 hydrate 资源禁止保存，避免空预览覆盖正式正文", async () => {
    const resource = {
      saveChapter: vi.fn(async () => ({ ok: true, data: { ok: true } })),
      getChapter: vi.fn(async () => ({ ok: true, data: { content: "不应读取" } })),
    };

    await expect(saveResourceAndHydrate(resource as never, "book-1", node({ content: "", metadata: { bookId: "book-1", chapterNumber: 1, source: "list-preview" } }), ""))
      .rejects.toThrow(/详情.*hydrate|预览/);
    expect(resource.saveChapter).not.toHaveBeenCalled();
  });

  it("RED: Truth、经纬条目按 kind 调用真实保存合同并回填服务端内容", async () => {
    const resource = {
      saveJingweiFile: vi.fn(async () => ({ ok: true, data: { ok: true } })),
      getJingweiFile: vi.fn(async () => ({ ok: true, data: { file: "truth.md", content: "服务端 Truth" } })),
      saveJingweiEntry: vi.fn(async () => ({ ok: true, data: { entry: { id: "char-1", sectionId: "people", title: "沈舟", contentMd: "服务端经纬", updatedAt: "2026-05-06T00:00:00.000Z" } } })),
    };

    const truth = await saveResourceAndHydrate(resource as never, "book-1", node({ id: "jingwei-file:truth.md", kind: "jingwei", title: "truth.md", content: "旧 Truth", metadata: { fileName: "truth.md", detailSource: "detail" } }), "新 Truth");
    const jingwei = await saveResourceAndHydrate(resource as never, "book-1", node({ id: "jingwei-entry:char-1", kind: "jingwei-entry", title: "沈舟", content: "旧经纬", metadata: { entryId: "char-1", sectionId: "people", detailSource: "detail" } }), "新经纬");

    expect(resource.saveJingweiFile).toHaveBeenCalledWith("book-1", "truth.md", { content: "新 Truth" });
    expect(resource.getJingweiFile).toHaveBeenCalledWith("book-1", "truth.md");
    expect(truth.content).toBe("服务端 Truth");
    expect(resource.saveJingweiEntry).toHaveBeenCalledWith("book-1", "char-1", { title: "沈舟", contentMd: "新经纬", sectionId: "people" });
    expect(jingwei.content).toBe("服务端经纬");
  });
});
