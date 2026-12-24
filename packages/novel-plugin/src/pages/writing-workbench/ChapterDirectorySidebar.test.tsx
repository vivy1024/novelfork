import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChapterDirectorySidebar } from "./ChapterDirectorySidebar";
import { collectChapterTreeNodes } from "./ide/IdeWorkbench";
import { mapBookFileEntryToNode } from "./ide/use-book-file-tree";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

const { fetchTrash } = vi.hoisted(() => ({ fetchTrash: vi.fn() }));
vi.mock("@/hooks/use-api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/use-api")>(),
  fetchJson: (...args: unknown[]) => fetchTrash(...args),
}));

const makeChapter = (num: number, title: string, wordCount?: number): WorkbenchResourceNode => ({
  id: `file:chapters/${String(num).padStart(4, "0")}_${title}.md`,
  kind: "chapter",
  title: `${String(num).padStart(4, "0")}_${title}.md`,
  capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
  metadata: {
    isChapter: true,
    isFile: true,
    chapterNumber: num,
    filePath: `chapters/${String(num).padStart(4, "0")}_${title}.md`,
    ...(typeof wordCount === "number" ? { wordCount } : {}),
  },
});

const makeNote = (name: string): WorkbenchResourceNode => ({
  id: `file:chapters/${name}`,
  kind: "file",
  title: name,
  capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
  metadata: { isFile: true, isChapterNote: true, filePath: `chapters/${name}` },
});

describe("章节回收站", () => {
  afterEach(() => { cleanup(); fetchTrash.mockReset(); });

  it("行内二次确认才回收；恢复冲突可以另存，并通知目录刷新", async () => {
    const node = makeChapter(2, "雨夜");
    const changed = vi.fn();
    const entry = { trashId: "test-id", chapterNumber: 2, title: "雨夜", wordCount: 35,
      relativePath: "chapters/0002_雨夜.md", volumeDirectory: null, deletedAt: "2026-01-01T00:00:00Z" };
    fetchTrash.mockResolvedValueOnce({ entries: [] }).mockResolvedValueOnce({ entry })
      .mockRejectedValueOnce(Object.assign(new Error("第 2 章已被占用"), { code: "CHAPTER_TRASH_RESTORE_CONFLICT" }))
      .mockResolvedValueOnce({ entry: { ...entry, chapterNumber: 5, relativePath: "chapters/0005_雨夜.md" } });
    render(<ChapterDirectorySidebar bookId="book-1" chapterNodes={[node]} onOpenChapter={vi.fn()} onChapterDirectoryChanged={changed} />);
    expect(screen.queryByRole("button", { name: /回收站（/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "将第2章 雨夜移入回收站" }));
    expect(fetchTrash).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "移入回收站" }));
    expect(fetchTrash).toHaveBeenLastCalledWith("/api/books/book-1/chapter-trash", expect.objectContaining({
      method: "POST", body: JSON.stringify({ chapterNumber: 2, relativePath: "chapters/0002_雨夜.md" }),
    }));
    const drawer = await screen.findByRole("button", { name: "回收站（1）" });
    expect(screen.queryByTestId(`chapter-card-${node.id}`)).toBeNull();
    fireEvent.click(drawer);
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect((await screen.findByRole("alert")).textContent).toContain("第 2 章已被占用");
    fireEvent.change(screen.getByRole("spinbutton", { name: "另存章号" }), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "另存为新章" }));
    await waitFor(() => expect(changed).toHaveBeenLastCalledWith({ action: "restore", chapterNumber: 5, relativePath: "chapters/0005_雨夜.md" }));
    expect(screen.queryByRole("button", { name: /回收站（/ })).toBeNull();
  });

  it("彻底删除须再确认才发送 DELETE", async () => {
    const entry = { trashId: "test-id", chapterNumber: 1, title: "第一稿", wordCount: 35,
      relativePath: "chapters/0001_第一稿.md", volumeDirectory: null, deletedAt: "2026-01-01T00:00:00Z" };
    fetchTrash.mockResolvedValueOnce({ entries: [entry] }).mockResolvedValueOnce({ entry });
    const changed = vi.fn();
    render(<ChapterDirectorySidebar bookId="book-1" chapterNodes={[]} onOpenChapter={vi.fn()} onChapterDirectoryChanged={changed} />);
    fireEvent.click(await screen.findByRole("button", { name: "回收站（1）" }));
    fireEvent.click(screen.getByRole("button", { name: "彻底删除" }));
    expect(fetchTrash).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认彻底删除" }));
    expect(fetchTrash).toHaveBeenLastCalledWith("/api/books/book-1/chapter-trash/test-id", { method: "DELETE" });
    await waitFor(() => expect(changed).toHaveBeenCalledWith({ action: "purge", chapterNumber: 1, relativePath: entry.relativePath }));
  });
});

describe("ChapterDirectorySidebar", () => {
  afterEach(() => {
    cleanup();
  });

  it("按卷分组展示真实字数、区分已审与未审章节，不乱贴净标", () => {
    render(
      <ChapterDirectorySidebar
        chapterNodes={[makeChapter(1, "雨夜起笔"), makeChapter(2, "青梅入城", 3200)]}
        volumes={[{ id: "v1", title: "第一卷 · 雾起", from: 1, to: 10 }]}
        chapterWordCounts={{ 1: 2850, 2: 3200 }}
        chapterWordTarget={3000}
        chapterAuditSummary={{
          1: { issueCount: 0, criticalCount: 0, stale: false },
        }}
        onOpenChapter={vi.fn()}
      />,
    );

    expect(screen.getByText("已写 2 章（含草稿） · 目标 3000 字/章")).toBeTruthy();
    expect(screen.getByText("已入库 2/10 章")).toBeTruthy();
    expect(screen.getByText("2,850 / 3,000 字")).toBeTruthy();
    expect(screen.getByText("3,200 / 3,000 字")).toBeTruthy();
    // 第1章已审通过显示「已审」，第2章未审不显示「净」或「已审」
    expect(screen.getAllByText("已审")).toHaveLength(1);
    expect(screen.queryByText("净")).toBeNull();
  });

  it("支持「有红标」筛选、大纲待写章跳转、独立附注区与单行书籍原始文件", () => {
    const onOpenPlanned = vi.fn();
    const onOpenNote = vi.fn();

    render(
      <ChapterDirectorySidebar
        chapterNodes={[makeChapter(1, "雨夜起笔", 2500), makeChapter(2, "青梅入城", 2600)]}
        noteNodes={[makeNote("作者说_开书感言.md")]}
        volumes={[{ id: "v1", title: "第一卷", from: 1, to: 5 }]}
        plannedChapters={[
          { chapterNumber: 2, title: "青梅入城", summary: "已写完应被过滤" },
          { chapterNumber: 3, title: "旧港暗流", summary: "主角潜入黑市查账" },
        ]}
        chapterAuditSummary={{
          2: { issueCount: 2, criticalCount: 1, stale: false },
        }}
        onOpenChapter={vi.fn()}
        onOpenNote={onOpenNote}
        onOpenPlannedChapter={onOpenPlanned}
        rawFilesSlot={<div data-testid="mock-raw-files">chapters/</div>}
      />,
    );

    // 待写第3章可见，已写第2章不重复出现在待写栏
    const plannedBtn = screen.getByTestId("planned-chapter-card-3");
    expect(plannedBtn.textContent).toContain("旧港暗流");
    expect(screen.queryByTestId("planned-chapter-card-2")).toBeNull();
    fireEvent.click(plannedBtn);
    expect(onOpenPlanned).toHaveBeenCalledWith(expect.objectContaining({ chapterNumber: 3, title: "旧港暗流" }));

    // 附注区独立展示并可点击
    const noteBtn = screen.getByTestId("note-card-file:chapters/作者说_开书感言.md");
    fireEvent.click(noteBtn);
    expect(onOpenNote).toHaveBeenCalledTimes(1);

    // 底部书籍原始文件默认收起，点击展开；入口用作者能懂的叫法
    expect(screen.getByTestId("sidebar-raw-files-toggle").textContent).toBe("书籍原始文件");
    expect(screen.queryByTestId("mock-raw-files")).toBeNull();
    fireEvent.click(screen.getByTestId("sidebar-raw-files-toggle"));
    expect(screen.getByTestId("mock-raw-files")).toBeTruthy();

    // 切换到「有红标」只保留第2章
    fireEvent.click(screen.getByTestId("chapter-filter-issues"));
    expect(screen.queryByTestId("chapter-card-file:chapters/0001_雨夜起笔.md")).toBeNull();
    expect(screen.getByTestId("chapter-card-file:chapters/0002_青梅入城.md")).toBeTruthy();
  });

  it("草稿计入已写并可打开，入库后才推进所在卷", () => {
    const props = {
      chapterNodes: [1, 2, 3, 4].map(n => makeChapter(n, `书稿${n}`, 1000)),
      volumes: [{ id: "v1", title: "第一卷", from: 1, to: 4 }],
      onOpenChapter: vi.fn(),
    };
    const { rerender } = render(<ChapterDirectorySidebar {...props} chapterStageSummary={{ 4: "uncommitted" }} />);
    expect(screen.getByText("已写 4 章（含草稿）")).toBeTruthy();
    expect(screen.getByText("已入库 3/4 章")).toBeTruthy();
    fireEvent.click(screen.getByTestId("chapter-card-file:chapters/0004_书稿4.md"));
    expect(props.onOpenChapter).toHaveBeenCalledWith(props.chapterNodes[3]);
    rerender(<ChapterDirectorySidebar {...props} chapterStageSummary={{ 4: "unsettled" }} />);
    expect(screen.getByText("已写 4 章（含草稿）")).toBeTruthy();
    expect(screen.getByText("已入库 4/4 章")).toBeTruthy();
  });

  it("显性展示章节生命周期阶段（草稿未入库 / 未结算 / 记忆过期），已闭环不重复堆标", () => {
    render(
      <ChapterDirectorySidebar
        chapterNodes={[
          makeChapter(1, "已闭环章", 3000),
          makeChapter(2, "未结算章", 3100),
          makeChapter(3, "改后过期章", 3200),
          makeChapter(4, "草稿未入库章", 2900),
        ]}
        chapterStageSummary={{
          1: "fresh",
          2: "unsettled",
          3: "stale",
          4: "uncommitted",
        }}
        onOpenChapter={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("chapter-stage-1")).toBeNull();
    expect(screen.getByTestId("chapter-stage-2").textContent).toBe("未结算");
    expect(screen.getByTestId("chapter-stage-3").textContent).toBe("记忆过期");
    expect(screen.getByTestId("chapter-stage-4").textContent).toBe("草稿未入库");
  });

  it("工作区资源树的 chapter 节点（无 filePath、父组无 path）与中文第X章文件名均不会误统计为 0 章", () => {
    const workspaceTree: WorkbenchResourceNode[] = [
      {
        id: "group:chapters",
        kind: "group",
        title: "正文章节",
        capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        children: [
          {
            id: "chapter:1",
            kind: "chapter",
            title: "第 1 章 老周头坐化",
            capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
            metadata: { chapterNumber: 1, chapterPath: "chapters/0001_老周头坐化.md", wordCount: 2800 },
          },
        ],
      },
      {
        id: "group:outline",
        kind: "group",
        title: "大纲",
        capabilities: { open: false, readonly: true, unsupported: false, edit: false, delete: false, apply: false },
        children: [],
      },
    ];

    const collected = collectChapterTreeNodes(workspaceTree);
    expect(collected).toHaveLength(1);

    render(
      <ChapterDirectorySidebar
        chapterNodes={collected}
        onOpenChapter={vi.fn()}
      />,
    );

    expect(screen.getByText("已写 1 章（含草稿）")).toBeTruthy();
    expect(screen.getByTestId("chapter-card-chapter:1")).toBeTruthy();

    const zhFileNode = mapBookFileEntryToNode(
      { name: "第1章_老周头坐化.md", path: "chapters/第1章_老周头坐化.md", type: "file" },
      "book-1",
    );
    expect(zhFileNode.kind).toBe("chapter");
    expect(zhFileNode.metadata?.chapterNumber).toBe(1);
  });
});
