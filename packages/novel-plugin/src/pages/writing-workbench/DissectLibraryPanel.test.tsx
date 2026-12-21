import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createDissectLibraryRouter } from "../../routes/dissect-library";
import { dispatchWritingProgress } from "./writing-progress-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DissectLibraryPanel } from "./DissectLibraryPanel";
import {
  annotationDocPath,
  annotationOrdinalOf,
  buildCompareCommand,
  buildReadChapterCommand,
  parseAnnotationMarkdown,
  parseEvidenceMarkdown,
  readingBookInfo,
  wrapQuoteForNarrator,
} from "./dissect-reader/reading-model";

it("长引文保留出处与完整原文，不在组装时截断或附带写作任务", () => {
  const body = `${"长引文".repeat(2200)}结尾`;
  expect(wrapQuoteForNarrator("书名", body)).toBe(`【拆书引用：书名】\n\n${body}`);
});

afterEach(() => {
  cleanup();
  window.sessionStorage?.clear?.();
  window.localStorage?.clear?.();
});

// ─── 测试夹具 ────────────────────────────────────────────────────────────────

const BOOK_PATH = "story/dissect-library/小说/参考书";
const REPORT_PATH = `${BOOK_PATH}/报告/开篇分析.md`;
const ANNOTATION_PATH = annotationDocPath(BOOK_PATH, 3);
const EVIDENCE_PATH = `${BOOK_PATH}/精读/证据档案.md`;

const ANNOTATION_MD = [
  "# 精读批注 · 《参考书》第 3 章 马蹄声进村",
  "",
  "> 原文由宿主逐段拼装，批注为精读模型的段级观察。",
  "",
  "## 章级总评",
  "",
  "- **主线**：唐三要被点名，敌人进村，冲突将起",
  "- **转折**：马蹄声进村",
  "- **价值翻转**：安稳日常 → 危机降临",
  "",
  "**结论**：真正的危机不需要预告，马蹄声比任何形容词都快",
  "",
  "---",
  "",
  "### [3-1] ⭐",
  "",
  "唐三站在村口，望着远处的山峦。",
  "",
  "> **批注**：开场先立人物，与第 1 章的出场呼应。",
  "> **读者体感**：读者此刻会好奇他要做什么。",
  "> **关键句**：唐三站在村口",
  "",
  "### [3-2]",
  "",
  "父亲递给他一把生锈的铁锤。",
  "",
  "> **批注**：道具出场，铺垫后文[1-4]的锤子伏笔。",
  "",
  "### [3-3]",
  "",
  "山风呼啸而过。",
  "",
  "> （本段无批注）",
  "",
].join("\n");

const EVIDENCE_MD = [
  "# 证据档案",
  "",
  "> 《参考书》精读跨章引用的查证台账。",
  "",
  "## 搜索命中",
  "",
  "- [442-25] 佛怒唐莲 ｜ 暗器出鞘的片段",
  "",
  "## 回读登记",
  "",
  "- [441] 段 1–52",
  "",
].join("\n");

function treeFixture() {
  return {
    tree: {
      path: "story/dissect-library",
      title: "拆书库",
      kind: "directory",
      children: [
        {
          path: "story/dissect-library/小说",
          title: "小说",
          kind: "directory",
          children: [
            {
              path: BOOK_PATH,
              title: "参考书",
              kind: "directory",
              meta: {
                bookTitle: "参考书",
                category: "仙侠",
                author: "忘语",
                sourceFile: "参考.txt",
                totalChapters: 20,
                totalWords: 45000,
                analyzedRanges: [{ from: 1, to: 10 }],
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              children: [
                {
                  path: `${BOOK_PATH}/精读`,
                  title: "精读",
                  kind: "directory",
                  children: [
                    {
                      path: `${BOOK_PATH}/精读/批注`,
                      title: "批注",
                      kind: "directory",
                      children: [
                        { path: ANNOTATION_PATH, title: "第0003章", kind: "document", wordCount: 900, updatedAt: "2026-01-02T00:00:00.000Z" },
                      ],
                    },
                    { path: EVIDENCE_PATH, title: "证据档案", kind: "document", wordCount: 120, updatedAt: "2026-01-02T00:00:00.000Z" },
                  ],
                },
                {
                  path: `${BOOK_PATH}/报告`,
                  title: "报告",
                  kind: "directory",
                  children: [{ path: REPORT_PATH, title: "开篇分析", kind: "document", wordCount: 100, updatedAt: "" }],
                },
              ],
            },
            {
              path: "story/dissect-library/小说/另一本书",
              title: "另一本书",
              kind: "directory",
              meta: {
                bookTitle: "另一本书",
                category: "都市",
                sourceFile: "另一本.txt",
                totalChapters: 8,
                analyzedRanges: [],
                updatedAt: "2026-01-03T00:00:00.000Z",
              },
              children: [],
            },
          ],
        },
      ],
    },
    referenceFiles: [],
  };
}

function client() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return { deleted: true };
    if (url.endsWith("/tree")) return treeFixture();
    if (url.includes("/workspace")) {
      return {
        slug: "参考书",
        meta: {
          bookTitle: "参考书",
          category: "仙侠",
          author: "忘语",
          sourceFile: "参考.txt",
          totalChapters: 20,
          totalWords: 45000,
          analyzedRanges: [{ from: 1, to: 10 }],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        hasStoredSource: true,
        chapters: [
          { number: 1, title: "初入青云", words: 2200, dialogueRatio: 0.3, tension: 70, conflictDensity: 4, hookCount: 1, rhythmScore: 80, avgSentenceLength: 16, head: "", tail: "", hooks: [], refined: false },
          { number: 2, title: "铁锤", words: 2300, dialogueRatio: 0.3, tension: 60, conflictDensity: 4, hookCount: 0, rhythmScore: 75, avgSentenceLength: 16, head: "", tail: "", hooks: [], refined: false },
        ],
      };
    }
    if (url.includes("/doc?")) {
      const path = decodeURIComponent(new URL(url, "http://x").searchParams.get("path") ?? "");
      if (path === ANNOTATION_PATH) return { path, content: ANNOTATION_MD };
      if (path === EVIDENCE_PATH) return { path, content: EVIDENCE_MD };
      if (path === REPORT_PATH) return { path, content: "# 开篇分析\n真实证据" };
      throw new Error(`doc-not-found: ${path}`);
    }
    if (url.includes("/practice/prompts")) {
      return {
        seeds: [
          {
            id: "seed-generic-1",
            technique: "对白推进",
            prompt: "写一段两人商议小事的短场景。",
            constraints: "300–500 字；对白篇幅控制在 40%–70%。",
          },
        ],
        count: 1,
        bookDerivedSeeds: [],
      };
    }
    if (url.endsWith("/practice/sessions")) {
      return { sessions: [] };
    }
    if (url.includes("/chapters/")) {
      const clean = url.split("?")[0]!;
      const ordinal = Number(clean.split("/chapters/")[1]);
      return {
        slug: "参考书",
        bookKind: "novel",
        chapterNumber: ordinal,
        title: `第${ordinal}章标题`,
        sourceText: "第一段原文。\n\n第二段原文。",
        paragraphs: ["第一段原文。", "第二段原文。"],
        analysisPath: `${BOOK_PATH}/逐章拆解/第${ordinal}章.md`,
        analysisContent: "# 本地拆解\n扫描证据。",
        metrics: { words: 2200 },
      };
    }
    throw new Error(`unexpected: ${url}`);
  });
}

// ─── 阅读模型纯函数 ─────────────────────────────────────────────────────────

describe("拆书阅读模型", () => {
  it("批注文件名与路径互认", () => {
    expect(annotationOrdinalOf("第0003章")).toBe(3);
    expect(annotationOrdinalOf("第12章")).toBe(12);
    expect(annotationOrdinalOf("卷摘要")).toBeNull();
    expect(annotationDocPath(BOOK_PATH, 3)).toBe(ANNOTATION_PATH);
  });

  it("从目录树整理出阅读索引：批注章序、证据档案、报告分组", () => {
    const tree = treeFixture().tree;
    const bookNode = tree.children![0]!.children![0]!;
    const info = readingBookInfo(bookNode as never);
    expect(info.slug).toBe("参考书");
    expect(info.annotatedOrdinals).toEqual([3]);
    expect(info.evidencePath).toBe(EVIDENCE_PATH);
    expect(info.docGroups.some((group) => group.group === "报告" && group.docs.some((doc) => doc.title === "开篇分析"))).toBe(true);
    expect(info.userModified).toBe(false);
  });

  it("解析宿主拼装的精读批注：章级总评、承重段、批注三件套", () => {
    const parsed = parseAnnotationMarkdown(ANNOTATION_MD);
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toContain("第 3 章");
    expect(parsed!.reviewRows.map((row) => row.label)).toContain("主线");
    expect(parsed!.conclusion).toContain("马蹄声");
    expect(parsed!.segments).toHaveLength(3);
    expect(parsed!.segments[0]).toMatchObject({ paragraph: 1, loadBearing: true, source: "唐三站在村口，望着远处的山峦。" });
    expect(parsed!.segments[0]!.note).toContain("开场先立人物");
    expect(parsed!.segments[0]!.readerSense).toContain("好奇");
    expect(parsed!.segments[0]!.keySentence).toBe("唐三站在村口");
    expect(parsed!.segments[1]!.note).toContain("[1-4]");
    // 「（本段无批注）」不当作正文批注
    expect(parsed!.segments[2]!.note).toBe("");
  });

  it("结构不符的旧笔记返回 null，由调用方降级渲染", () => {
    expect(parseAnnotationMarkdown("# 随手记的笔记\n没有段结构")).toBeNull();
    expect(parseAnnotationMarkdown("")).toBeNull();
  });

  it("解析证据档案的搜索命中与回读登记", () => {
    const parsed = parseEvidenceMarkdown(EVIDENCE_MD);
    expect(parsed.hits).toEqual([{ ordinal: 442, segment: 25, query: "佛怒唐莲", snippet: "暗器出鞘的片段" }]);
    expect(parsed.rereads).toEqual([{ ordinal: 441, first: 1, last: 52 }]);
  });

  it("快捷指令是普通中文吩咐，不带工具黑话", () => {
    const readNext = buildReadChapterCommand("参考书", 4, "章");
    expect(readNext).toContain("《参考书》第 4 章");
    expect(readNext).not.toContain("reading_window");
    expect(readNext).not.toContain("tool");
    expect(buildReadChapterCommand("参考书", 2, "节")).toContain("《参考书》第 2 节");
    const compare = buildCompareCommand([
      { slug: "同名书", kind: "knowledge" },
      { slug: "同名书", kind: "novel" },
    ], "对白设计", 3);
    expect(compare).toContain("对白设计");
    expect(compare).toContain("知识书《同名书》第 3 节原文、小说《同名书》第 3 章原文");
  });
});

// ─── 面板集成 ───────────────────────────────────────────────────────────────

it("无模型真实路由：分章预览、保存参考书、人工编辑逐章笔记与报告", async () => {
  const root = await mkdtemp(join(tmpdir(), "dissect-panel-fixture-"));
  const resolver = vi.fn();
  const dirtyChange = vi.fn();
  const app = createDissectLibraryRouter({
    resolveBookRoot: (bookId) => {
      expect(bookId).toBe("fixture-book");
      return root;
    },
    resolveTextGeneration: resolver,
  });
  const fetchJson = vi.fn(async (url: string, init?: RequestInit) => {
    const response = await app.request(url, init);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  });
  try {
    render(<DissectLibraryPanel bookId="fixture-book" fetchJson={fetchJson} onDirtyChange={dirtyChange} />);
    fireEvent.click(await screen.findByRole("button", { name: "导入参考书" }));
    fireEvent.change(screen.getByRole("combobox", { name: "原文来源" }), { target: { value: "paste" } });
    fireEvent.change(screen.getByRole("textbox", { name: "书名" }), { target: { value: "夹具参考书" } });
    fireEvent.change(screen.getByRole("textbox", { name: "原文" }), { target: { value: "第一章 取灯\n她提起写着名字的灯。\n\n第二章 归还\n她把灯挂回门口。" } });
    const saveBook = screen.getByRole<HTMLButtonElement>("button", { name: "保存到拆书库" });
    expect(saveBook.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "预览分章" }));
    const preview = await screen.findByRole("region", { name: "分章预览结果" });
    expect(within(preview).getByText(/共 2 章/)).toBeTruthy();
    expect(within(preview).getByText(/归还/)).toBeTruthy();
    fireEvent.click(saveBook);
    const bookPath = "story/dissect-library/小说/夹具参考书";
    const base = "/api/books/fixture-book/dissect-library";
    const getDoc = (path: string) => fetchJson(`${base}/doc?path=${encodeURIComponent(path)}`);
    // 上传表单中也有同一段原文，等待真实书桌和异步加载的章节笔记，不把表单误认作已入库。
    const desk = await screen.findByTestId("b4-study-desk", {}, { timeout: 5000 });
    expect((await within(desk).findAllByText(/她提起写着名字的灯。/)).length).toBeGreaterThan(0);
    fireEvent.click(await within(desk).findByRole("button", { name: "编辑笔记" }, { timeout: 5000 }));
    const edit = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "拆书笔记 Markdown" });
    fireEvent.change(edit, { target: { value: "# 作者逐章笔记\n保留道具的来历。" } });
    expect(dirtyChange).toHaveBeenLastCalledWith("第 1 章笔记");
    dispatchWritingProgress({ reason: "fixture", bookId: "fixture-book", scopes: ["dissect"] });
    fireEvent.click(screen.getByRole("button", { name: "下一章" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "「第 1 章笔记」有未保存修改。");
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect(edit.value).toContain("作者逐章笔记");
    fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
    expect(await screen.findByText("拆书笔记已保存")).toBeTruthy();
    expect(dirtyChange).toHaveBeenLastCalledWith(null);
    const pair = await fetchJson(`${base}/books/${encodeURIComponent("夹具参考书")}/chapters/1`);
    expect(await getDoc(pair.analysisPath)).toMatchObject({ content: "# 作者逐章笔记\n保留道具的来历。" });

    const reportPath = `${bookPath}/报告/开篇分析.md`;
    fireEvent(window, new CustomEvent("novelfork:open-dissect-doc", { detail: { path: reportPath } }));
    await screen.findByRole("heading", { name: "《夹具参考书》· 开篇分析" });
    fireEvent.click(await screen.findByRole("button", { name: "编辑笔记" }));
    fireEvent.change(screen.getByRole("textbox", { name: "拆书笔记 Markdown" }), { target: { value: "# 作者手改报告" } });
    fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
    expect(await screen.findByRole("heading", { name: "作者手改报告" })).toBeTruthy();
    expect(await getDoc(reportPath)).toMatchObject({ content: "# 作者手改报告" });
    expect(resolver).not.toHaveBeenCalled();
  } finally {
    cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

it("挂载时打开指定文档，未保存编辑不会被第二条深链覆盖", async () => {
  const fetchJson = client();
  const { rerender } = render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} openDocPath={REPORT_PATH} />);
  await screen.findByText("真实证据");
  fireEvent.click(screen.getByRole("button", { name: "编辑笔记" }));
  fireEvent.change(screen.getByRole("textbox", { name: "拆书笔记 Markdown" }), { target: { value: "未提交的修改" } });
  rerender(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} openDocPath={ANNOTATION_PATH} />);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "「开篇分析」有未保存修改。");
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "拆书笔记 Markdown" }).value).toBe("未提交的修改");
  fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
  await screen.findAllByText(/唐三站在村口/);
  expect(fetchJson.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it("后台刷新与保存失败都保留人工草稿", async () => {
  const fetchJson = client();
  const get = fetchJson.getMockImplementation()!;
  fetchJson.mockImplementation((url, init) => init?.method === "PUT" ? Promise.reject(new Error("夹具写入失败")) : get(url, init));
  const dirtyChange = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} openDocPath={REPORT_PATH} onDirtyChange={dirtyChange} />);
  await screen.findByText("真实证据");
  fireEvent.click(screen.getByRole("button", { name: "编辑笔记" }));
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "拆书笔记 Markdown" });
  fireEvent.change(editor, { target: { value: "仍在编辑" } });
  dispatchWritingProgress({ reason: "fixture", bookId: "book", scopes: ["dissect"] });
  await waitFor(() => expect(fetchJson.mock.calls.filter(([url]) => url.endsWith("/tree"))).toHaveLength(2));
  expect(editor.value).toBe("仍在编辑");
  expect(fetchJson.mock.calls.filter(([url]) => url.includes("/doc?"))).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "保存笔记" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "夹具写入失败");
  expect(dirtyChange).toHaveBeenLastCalledWith("开篇分析");
  expect(editor.value).toBe("仍在编辑");
});

it("书架列出书名、作者与精读进度，点开后进入 B4 拆书与隔离练笔台", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  const shelfItem = await screen.findByTestId("dissect-book-参考书");
  expect(shelfItem.textContent).toContain("忘语");
  expect(shelfItem.textContent).toContain("已精读 1");
  expect(shelfItem.textContent).toContain("更新于 2026-01-01");
  expect(shelfItem.textContent).toContain("共 20 章");

  // 从书架点开《参考书》，进入 B4 拆书与隔离练笔台并按需展开档案抽屉
  fireEvent.click(within(shelfItem).getByRole("button", { name: "进入拆书研习" }));
  expect(await screen.findByTestId("b4-study-desk")).toBeTruthy();
  expect(screen.getByTestId("isolation-badge").textContent).toContain("练笔沙盒已隔离");
  fireEvent.click(screen.getByTestId("b4-docs-drawer-toggle"));
  expect(screen.getByText("第 3 章批注")).toBeTruthy();
  expect(screen.getAllByText("证据档案").length).toBeGreaterThan(0);
  expect(screen.getAllByText("开篇分析").length).toBeGreaterThan(0);
});

it("书架支持按书名检索、研习台支持原文对照/仅看原文切换与逐段引用", async () => {
  const prefill = vi.fn();
  const send = vi.fn();
  const fetchJson = client();
  render(
    <DissectLibraryPanel
      bookId="book"
      fetchJson={fetchJson}
      onPrefillNarrator={prefill}
      onSendToNarrator={send}
    />,
  );

  await screen.findByTestId("dissect-book-参考书");
  const searchInput = screen.getByRole("searchbox", { name: "检索拆书书架" });
  fireEvent.change(searchInput, { target: { value: "另一本" } });
  expect(screen.queryByTestId("dissect-book-参考书")).toBeNull();
  expect(screen.getByTestId("dissect-book-另一本书")).toBeTruthy();

  fireEvent.change(searchInput, { target: { value: "" } });
  const refCard = screen.getByTestId("dissect-book-参考书");
  expect(refCard).toBeTruthy();

  // 打开《参考书》进入 B4 研习台（默认开启第 1 章原文对照与技法卡片）
  fireEvent.click(within(refCard).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByText("第二段原文。");
  fireEvent.click(screen.getByRole("button", { name: /本章拆解笔记/ }));
  expect(await screen.findByText("扫描证据。")).toBeTruthy();

  // 对照和仅看原文两个入口都只预填出处与原文。
  fireEvent.click(screen.getByRole("button", { name: "引用第 2 段原文" }));
  expect(prefill).toHaveBeenCalledWith("【拆书引用：参考书 第1章第2段】\n\n第二段原文。");
  fireEvent.click(screen.getByRole("button", { name: "仅看原文" }));
  expect(screen.queryByText("扫描证据。")).toBeNull();
  expect(screen.getByText("第一段原文。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "引用第 1 段原文" }));
  expect(prefill).toHaveBeenLastCalledWith("【拆书引用：参考书 第1章第1段】\n\n第一段原文。");
  expect(send).not.toHaveBeenCalled();
});

it("多书横评工作台按选书顺序精确传递 slugs、bookKinds、chapterOrdinal 与 focusDimension，并展示 samples 与 notePath", async () => {
  const actions: unknown[] = [];
  const baseFetch = client();
  const fetchJson = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/tree")) {
      const base = treeFixture();
      base.tree.children!.push({
        path: "story/dissect-library/知识书",
        title: "知识书",
        kind: "directory",
        children: [
          {
            path: "story/dissect-library/知识书/故事策略",
            title: "故事策略",
            kind: "directory",
            meta: {
              bookTitle: "故事策略",
              category: "叙事理论",
              sourceFile: "策略.txt",
              totalChapters: 12,
              analyzedRanges: [],
              updatedAt: "2026-01-04T00:00:00.000Z",
            },
            children: [
              {
                path: "story/dissect-library/知识书/故事策略/报告",
                title: "报告",
                kind: "directory",
                children: [{ path: "story/dissect-library/知识书/故事策略/报告/本书精华.md", title: "本书精华", kind: "document", wordCount: 200, updatedAt: "" }],
              },
            ],
          },
        ],
      });
      return base;
    }
    if (url.includes("本书精华.md")) {
      return { path: "story/dissect-library/知识书/故事策略/报告/本书精华.md", content: "# 本书精华\n方法论要点" };
    }
    if (url.includes("/chapters/")) {
      const clean = url.split("?")[0]!;
      return baseFetch(clean, init);
    }
    return baseFetch(url, init);
  });

  const { rerender } = render(
    <DissectLibraryPanel
      bookId="book"
      personal
      compareView
      fetchJson={fetchJson}
      onStudyAction={(req) => actions.push(req)}
    />,
  );

  const board = await screen.findByTestId("dissect-compare-board");
  expect(within(board).getByText("对照书目（选 2–3 本，保持点选顺序）：")).toBeTruthy();
  await within(board).findByText("真实证据");

  // 1. 报告横评模式：选择分析维度 hooks，不传 chapterOrdinal；再勾选第三本知识书保持顺序 1 -> 2 -> 3
  fireEvent.click(within(board).getByTestId("compare-pick-故事策略"));
  fireEvent.change(within(board).getByTestId("compare-dimension-select"), { target: { value: "hooks" } });
  fireEvent.click(within(board).getByTestId("compare-run-ai-btn"));
  expect(actions.at(-1)).toEqual({
    action: "compare",
    slugs: ["参考书", "另一本书", "故事策略"],
    bookKinds: ["novel", "novel", "knowledge"],
    focusDimension: "hooks",
  });

  // 2. 同章原文对照模式：传递从 1 开始的 chapterOrdinal
  fireEvent.click(within(board).getByRole("tab", { name: "同章原文对照" }));
  fireEvent.change(within(board).getByTestId("compare-chapter-input"), { target: { value: "3" } });
  fireEvent.blur(within(board).getByTestId("compare-chapter-input"));
  fireEvent.click(within(board).getByTestId("compare-run-ai-btn"));
  expect(actions.at(-1)).toEqual({
    action: "compare",
    slugs: ["参考书", "另一本书", "故事策略"],
    bookKinds: ["novel", "novel", "knowledge"],
    chapterOrdinal: 3,
    focusDimension: "hooks",
  });

  // 3. 切到扫描指标速览（明确标注非 AI 结论）
  fireEvent.click(within(board).getByRole("tab", { name: "扫描指标速览" }));
  expect((await within(board).findAllByText(/非 AI 生成结论/)).length).toBeGreaterThan(0);

  // 4. 展示后端返回的 comparison.samples 与 notePath 并可打开研究笔记
  rerender(
    <DissectLibraryPanel
      bookId="book"
      personal
      compareView
      fetchJson={fetchJson}
      onStudyAction={(req) => actions.push(req)}
      compareRunState={{
        status: "done",
        outcome: {
          reply: "## 横评结论\n两书第三章钩子密度差异显著。",
          notePath: REPORT_PATH,
          comparison: {
            slugs: ["参考书", "故事策略"],
            focusDimension: "hooks",
            chapterOrdinal: 3,
            samples: [
              { slug: "参考书", kind: "novel", title: "第3章 试剑", metrics: { words: 2200, dialogueRatio: 0.35, hookCount: 2 } },
              { slug: "故事策略", kind: "knowledge", title: "第3节 悬念结构", metrics: { words: 1800 } },
            ],
          },
        },
      }}
    />,
  );
  const outcomeBox = await screen.findByTestId("compare-ai-outcome");
  expect(within(outcomeBox).getByText(/两书第三章钩子密度差异显著/)).toBeTruthy();
  expect(within(outcomeBox).getByText(/取材：第3节 悬念结构/)).toBeTruthy();
  fireEvent.click(within(outcomeBox).getByTestId("compare-open-saved-note"));
  expect(await screen.findByText("真实证据")).toBeTruthy();
});

it("跨书全文检索支持体裁过滤、truncated 提示、跨书笔记打开、正文段落高亮定位与返回原阅读位置，且千章目录仅渲染窗口行", async () => {
  const baseFetch = client();
  const thousandChapters = Array.from({ length: 1000 }, (_, i) => ({
    number: i + 1,
    title: `千章标题${i + 1}`,
    words: 3000,
    dialogueRatio: 0.3,
    tension: 70,
    conflictDensity: 4,
    hookCount: 1,
    rhythmScore: 80,
    avgSentenceLength: 16,
    head: "",
    tail: "",
    hooks: [],
    refined: false,
  }));

  const fetchJson = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/workspace")) {
      return {
        slug: "参考书",
        meta: {
          bookTitle: "参考书",
          category: "仙侠",
          author: "忘语",
          sourceFile: "参考.txt",
          totalChapters: 1000,
          totalWords: 3_000_000,
          analyzedRanges: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        hasStoredSource: true,
        chapters: thousandChapters,
      };
    }
    if (url.includes("/search?")) {
      const qs = new URL(url, "http://x").searchParams;
      return {
        truncated: true,
        hits: [
          {
            type: "source",
            slug: "参考书",
            bookKind: "novel",
            title: "千章标题1000",
            chapterNumber: 1000,
            paragraph: 2,
            path: null,
            snippet: `终局末章里出现了${qs.get("q")}的决定性回响。`,
          },
          {
            type: "note",
            slug: null,
            bookKind: null,
            title: "跨书横评：开篇对比",
            chapterNumber: null,
            paragraph: null,
            path: "story/dissect-library/研究笔记/横评-cross.md",
            snippet: "跨书横评记录了无所属单书的研究结论。",
          },
        ],
      };
    }
    if (decodeURIComponent(url).includes("横评-cross.md")) {
      return { path: "story/dissect-library/研究笔记/横评-cross.md", content: "# 跨书横评\n双书无归属单书笔记正文" };
    }
    if (url.includes("/chapters/")) {
      const clean = url.split("?")[0]!;
      const ord = Number(clean.split("/chapters/")[1]);
      return {
        slug: "参考书",
        bookKind: "novel",
        chapterNumber: ord,
        title: `千章标题${ord}`,
        sourceText: `第${ord}章第一段铺垫。\n\n第${ord}章第二段引魂灯终局回响。`,
        paragraphs: [`第${ord}章第一段铺垫。`, `第${ord}章第二段引魂灯终局回响。`],
        analysisPath: `${BOOK_PATH}/逐章拆解/第${ord}章.md`,
        analysisContent: "# 本地拆解\n末章扫描。",
        metrics: { words: 3000 },
      };
    }
    return baseFetch(url, init);
  });

  render(<DissectLibraryPanel bookId="account" personal fetchJson={fetchJson} />);

  // 从书架进入《参考书》研习台，展开按需千章虚拟化目录
  const refBook = await screen.findByTestId("dissect-book-参考书");
  fireEvent.click(within(refBook).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-toc-toggle-btn"));

  // 1. 千章目录虚拟化：1000 章在 DOM 中仅挂载极少窗口行（远小于 100 行）
  const tocScroll = await screen.findByTestId("virtual-chapter-toc-scroll");
  expect(tocScroll.querySelectorAll("li").length).toBeLessThan(40);

  // 2. 先直接跳到第 500 章作为原阅读位置
  fireEvent.change(screen.getByTestId("toc-direct-jump-input"), { target: { value: "500" } });
  fireEvent.click(screen.getByTestId("toc-direct-jump-btn"));
  expect((await screen.findAllByText(/第500章第一段铺垫/)).length).toBeGreaterThan(0);

  // 3. 打开跨书全文检索，输入关键词搜第 1000 章内容
  fireEvent.click(screen.getByTestId("header-fulltext-search-btn"));
  const searchInput = await screen.findByTestId("dissect-fulltext-search-input");
  fireEvent.change(searchInput, { target: { value: "引魂灯" } });
  expect(await screen.findByTestId("dissect-search-truncated")).toBeTruthy();

  // 先点无归属单书的跨书横评笔记（slug === null）确认正常打开
  fireEvent.click(screen.getByTestId("dissect-search-hit-1"));
  expect(await screen.findByText("双书无归属单书笔记正文")).toBeTruthy();

  // 回到检索结果再点第 1000 章第 2 段正文命中，定位并高亮关键词，随后一键返回第 500 章原阅读位置
  fireEvent.click(screen.getByTestId("dissect-back-to-search-btn"));
  fireEvent.click(await screen.findByTestId("dissect-search-hit-0"));
  expect((await screen.findAllByText(/第1000章第一段铺垫/)).length).toBeGreaterThan(0);
  const p2 = document.querySelector('[data-dissect-paragraph="2"]');
  expect(p2?.querySelector("mark")?.textContent).toBe("引魂灯");

  fireEvent.click(screen.getByTestId("dissect-return-reading-btn"));
  expect((await screen.findAllByText(/第500章第一段铺垫/)).length).toBeGreaterThan(0);
});

it("精读批注逐段渲染：原文、批注三件套、承重星标与关键句高亮", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click(await screen.findByRole("button", { name: "第 3 章批注" }));
  // 关键句高亮会把原文切成多个文本节点：用「开头片段」确认段落渲染，而不是跨节点整句
  await screen.findByText("，望着远处的山峦。");
  expect(screen.getByText("章级总评")).toBeTruthy();
  expect(screen.getByText(/开场先立人物/)).toBeTruthy();
  expect(screen.getByText(/读者此刻会好奇/)).toBeTruthy();
  expect(screen.getByText("⭐")).toBeTruthy();
  // 关键句在原文里高亮为 mark
  const mark = document.querySelector("mark");
  expect(mark?.textContent).toBe("唐三站在村口");
});

it("段内「引用给叙述者」只预填所选段的批注切片", async () => {
  const fetchJson = client();
  const discuss = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onPrefillNarrator={discuss} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click(await screen.findByRole("button", { name: "第 3 章批注" }));
  await screen.findAllByText(/唐三站在村口/);
  fireEvent.click(screen.getByRole("button", { name: "引用第 1 段批注给叙述者" }));

  expect(discuss).toHaveBeenCalledTimes(1);
  const message = discuss.mock.calls[0]![0] as string;
  expect(message).toContain("[3-1]");
  expect(message).toContain("开场先立人物");
  expect(message).toMatch(/^【拆书引用：参考书 第3章段1】/);
  expect(message).not.toContain("推进本书的大纲");
  // 只带本段，不带第 2 段原文
  expect(message).not.toContain("父亲递给他一把生锈的铁锤");
});

it("跨章锚点跳转打开目标章；无批注的章降级为原文 + 本地拆解对照", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click(await screen.findByRole("button", { name: "第 3 章批注" }));
  await screen.findAllByText(/道具出场，铺垫后文/);

  // 点击批注里的 [1-4] 锚点：第 1 章没有精读批注，应走 chapters 端点降级对照
  fetchJson.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "[1-4]" }));
  await screen.findByText("第二段原文。");
  fireEvent.click(screen.getByRole("button", { name: /本章拆解笔记/ }));
  expect(await screen.findByText(/扫描证据/)).toBeTruthy();
  expect(fetchJson.mock.calls.some(([url]) => String(url).includes("/chapters/1"))).toBe(true);
});

it("证据档案以台账形式呈现，锚点可点跳回对应章段", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click(await screen.findByRole("button", { name: "证据档案" }));
  await screen.findByText(/搜索命中（1）/);
  expect(screen.getByText(/回读登记（1）/)).toBeTruthy();
  expect(screen.getByText("「佛怒唐莲」")).toBeTruthy();
  expect(screen.getByRole("button", { name: "[442-25]" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "[441]" })).toBeTruthy();
});

it("架构报告 Markdown 阅读，并可整篇引用给叙述者", async () => {
  const fetchJson = client();
  const discuss = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onPrefillNarrator={discuss} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click((await screen.findAllByRole("button", { name: "开篇分析" }))[0]!);
  await screen.findByText("真实证据");
  fireEvent.click(screen.getByRole("button", { name: "引用给叙述者" }));
  const message = discuss.mock.calls[0]![0] as string;
  expect(message).toContain("真实证据");
  expect(message).toContain("开篇分析");
});

it("个人精读按章节去重，横评从库根重开，不把研究笔记当成逐段批注", async () => {
  const fallback = client();
  const notes = (parent: string, name: string) => ({
    title: "研究笔记", kind: "directory", path: `${parent}/研究笔记`,
    children: [1, 2].map(n => ({
      path: `${parent}/研究笔记/${name}-12345678-1234-1234-1234-12345678901${n}.md`,
      title: `${name}-12345678-1234-1234-1234-12345678901${n}`, kind: "document",
      updatedAt: `2026-12-0${n}T00:00:00.000Z`, wordCount: 10,
    })),
  });
  const fetchJson = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/tree")) {
      const { tree } = treeFixture();
      const novels = tree.children[0]!;
      const book = novels.children[0]!;
      return { tree: { ...tree, children: [notes(tree.path, "横评"), { ...novels, children: [
        { ...book, children: [notes(BOOK_PATH, "精读第1章")] },
      ] }] }, referenceFiles: [] };
    }
    if (url.includes("/doc?")) return { content: decodeURIComponent(url).includes("/研究笔记/横评-") ? "对比依据" : "精读依据" };
    return fallback(url, init);
  };
  render(<DissectLibraryPanel bookId="account" personal fetchJson={fetchJson} />);
  expect(await screen.findByText("已精读 1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "横评 · 2026-12-01" }));
  await screen.findByText("对比依据");
  fireEvent.click(screen.getByRole("button", { name: "书架" }));
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  expect(screen.queryByText(/第 1 章批注/)).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "精读第1章 · 2026-12-02" }));
  await screen.findByText("精读依据");
});
it("个人库走独立接口，精读和横评统一先确认选书并透传真实书目，不向作品叙述者发命令", async () => {
  const fetchJson = client();
  const analyze = vi.fn();
  const quote = vi.fn();
  render(<DissectLibraryPanel bookId="account" personal fetchJson={fetchJson} onStudyAction={analyze} onPrefillNarrator={quote} />);
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByTestId("b4-study-desk");
  expect(screen.queryByText("AI 精读在主页的拆书与练笔中进行")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "让 AI 精读本章" }));
  expect(analyze).toHaveBeenLastCalledWith({ action: "read", slug: "参考书", bookKind: "novel", ordinal: 1 });
  fireEvent.click(screen.getByRole("button", { name: "让 AI 精读下一章" }));
  expect(analyze).toHaveBeenLastCalledWith({ action: "read", slug: "参考书", bookKind: "novel" });

  // 点击「多书横评」进入横评台确认书目后触发 AI 横评，精确携带所选书目与体裁
  fireEvent.click(screen.getByRole("button", { name: "多书横评" }));
  const runCompareBtn = await screen.findByTestId("compare-run-ai-btn");
  fireEvent.click(runCompareBtn);
  expect(analyze).toHaveBeenLastCalledWith({
    action: "compare",
    slugs: ["参考书", "另一本书"],
    bookKinds: ["novel", "novel"],
    focusDimension: "opening",
  });
  expect(quote).not.toHaveBeenCalled();
  expect(fetchJson.mock.calls.every(([url]) => url.startsWith("/api/novelfork/study/"))).toBe(true);
});

it("作品内的个人库从当前章跳到主页精读，不预填或发送给本书叙述者", async () => {
  const navigate = vi.fn();
  const narrator = vi.fn();
  render(<DissectLibraryPanel bookId="book" personal fetchJson={client()} onOpenGlobalDissect={navigate}
    onPrefillNarrator={narrator} onSendToNarrator={narrator} />);
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByText("AI 精读在主页的拆书与练笔中进行");
  expect(screen.queryByRole("button", { name: /让 AI 精读/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "下一章" }));
  fireEvent.click(screen.getByRole("button", { name: "前往拆书与练笔" }));
  expect(navigate).toHaveBeenCalledWith({ slug: "参考书", kind: "novel", ordinal: 2 });
  expect(narrator).not.toHaveBeenCalled();
});

it("书内调阅个人资料只能显式引用，不用本书叙述者精读同名书", async () => {
  const quote = vi.fn();
  render(<DissectLibraryPanel bookId="book" personal fetchJson={client()} onPrefillNarrator={quote} openDocPath={REPORT_PATH} />);
  await screen.findByText("真实证据");
  expect(screen.queryByRole("button", { name: "让 AI 精读下一章" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "引用给叙述者" }));
  expect(quote).toHaveBeenCalledWith(expect.stringContaining("真实证据"));
});

it("单书无预填通道时隐藏引用和分析入口，仍可显式直发练笔看稿", async () => {
  const send = vi.fn();
  const baseFetch = client();
  const fetchJson = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/practice/sessions") && init?.method === "POST") return { sessionId: "inline-1" };
    if (url.endsWith("/practice/sessions/inline-1")) {
      return { id: "inline-1", prompt: { technique: "对白推进", prompt: "写一段对话。" }, drafts: {} };
    }
    return baseFetch(url, init);
  };
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onSendToNarrator={send} />);
  const book = await screen.findByTestId("dissect-book-参考书");
  expect(screen.queryByRole("button", { name: "多书横评" })).toBeNull();
  fireEvent.click(within(book).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByText("第二段原文。");
  expect(screen.queryByRole("button", { name: /引用|精读|横评/ })).toBeNull();
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(screen.getByTestId("b4-practice-textarea"), { target: { value: "练笔正文。" } });
  fireEvent.click(screen.getByRole("button", { name: "交给 AI 看稿" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith(expect.stringMatching(/inline-1[\s\S]*练笔正文。/));
});

it("单书精读与横评仅预填作者选择的书、维度和章序，不直发或写库", async () => {
  const fetchJson = client();
  const prefill = vi.fn();
  const send = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onPrefillNarrator={prefill} onSendToNarrator={send} />);
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByTestId("b4-study-desk");
  expect(screen.queryByRole("button", { name: "前往拆书与练笔" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "让 AI 精读本章" }));
  expect(prefill).toHaveBeenLastCalledWith(expect.stringContaining("精读拆书库《参考书》第 1 章"));
  fireEvent.click(screen.getByRole("button", { name: "让 AI 精读下一章" }));
  expect(prefill).toHaveBeenLastCalledWith(expect.stringContaining("精读拆书库《参考书》第 4 章"));

  fireEvent.click(screen.getByRole("button", { name: "多书横评" }));
  const board = within(await screen.findByTestId("dissect-compare-board"));
  expect(prefill).toHaveBeenCalledTimes(2);
  fireEvent.click(await board.findByRole("button", { name: "引用报告" }));
  expect(prefill).toHaveBeenLastCalledWith("【拆书引用：参考书 · 开篇分析】\n\n# 开篇分析\n真实证据");
  fireEvent.change(board.getByTestId("compare-dimension-select"), { target: { value: "hooks" } });
  fireEvent.click(board.getByTestId("compare-run-ai-btn"));
  expect(prefill).toHaveBeenLastCalledWith(expect.stringContaining("「悬念与钩子」横评拆书库里的小说《参考书》的拆书报告、小说《另一本书》的拆书报告"));

  fireEvent.click(board.getByRole("tab", { name: "同章原文对照" }));
  fireEvent.change(board.getByTestId("compare-chapter-input"), { target: { value: "3" } });
  fireEvent.blur(board.getByTestId("compare-chapter-input"));
  fireEvent.change(board.getByTestId("compare-dimension-select"), { target: { value: "pacing" } });
  fireEvent.click(board.getByTestId("compare-run-ai-btn"));
  expect(prefill).toHaveBeenLastCalledWith(expect.stringContaining("「节奏控制」横评拆书库里的小说《参考书》第 3 章原文、小说《另一本书》第 3 章原文"));
  fireEvent.click((await board.findAllByRole("button", { name: "引用此章" }))[0]!);
  expect(prefill).toHaveBeenLastCalledWith(expect.stringMatching(/^【拆书引用：参考书（小说）第3章节选】[\s\S]*第一段原文。/));
  expect(send).not.toHaveBeenCalled();
  expect(fetchJson.mock.calls.some(([, init]) => init?.method === "POST" || init?.method === "PUT")).toBe(false);
});

it("深链打开报告文档并滚动高亮；指向精读批注时打开批注视图", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);
  await screen.findByTestId("dissect-book-参考书");

  fireEvent(window, new CustomEvent("novelfork:open-dissect-doc", { detail: { path: REPORT_PATH } }));
  await screen.findByText("真实证据");
  await waitFor(() => {
    expect(document.querySelector(".dissect-segment-anchor.is-flashing") || document.querySelector(".dissect-segment-anchor")).toBeTruthy();
  });

  fireEvent(window, new CustomEvent("novelfork:open-dissect-doc", { detail: { path: ANNOTATION_PATH } }));
  // 关键句高亮使原文分裂，mark 与整段都会命中：用 findAllByText 兼容
  await screen.findAllByText(/唐三站在村口/);
});

it("文档返回 userModified 时展示温和的手改保护徽标", async () => {
  const fetchJson = client();
  const base = fetchJson.getMockImplementation()!;
  fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    const result = (await base(url, init)) as Record<string, unknown>;
    if (String(url).includes("/doc?")) return { ...result, userModified: true };
    return result;
  });
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click((await screen.findAllByRole("button", { name: "开篇分析" }))[0]!);
  await screen.findByText("真实证据");
  expect(screen.getByText("你改过这份笔记，AI 重跑不会覆盖")).toBeTruthy();
});

it("DissectMarkdown 正确渲染水平线、有序列表与残留 LaTeX 箭头", async () => {
  const fetchJson = client();
  const base = fetchJson.getMockImplementation()!;
  fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/doc?") && decodeURIComponent(String(url)).includes("开篇分析")) {
      return { path: REPORT_PATH, content: "1. 节点推进$\\rightarrow$反转\n  * 子要点说明\n\n2. 第二阶段承接\n---\n尾注说明" };
    }
    return base(url, init);
  });
  const { container } = render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  fireEvent.click(await screen.findByTestId("b4-docs-drawer-toggle"));
  fireEvent.click((await screen.findAllByRole("button", { name: "开篇分析" }))[0]!);
  await screen.findByText("节点推进 → 反转");
  expect(screen.getByText("子要点说明")).toBeTruthy();
  expect(screen.getByText("第二阶段承接")).toBeTruthy();
  expect(container.querySelectorAll("ol").length).toBe(1);
  expect(screen.queryByText("---")).toBeNull();
});

/**
 * 删除拆书是不可撤销操作，必须用页内就地确认条而不是浏览器原生 window.confirm：
 * 点删除只挂起目标；「取消」不发请求；「确认删除」才发出 DELETE。
 */
it("删除拆书走页内确认条：不调用 window.confirm，取消不删，确认删除才发请求", async () => {
  const confirmSpy = vi.spyOn(window, "confirm");
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  const deleteButton = await screen.findByRole("button", { name: "删除《参考书》" });

  fireEvent.click(deleteButton);
  expect(await screen.findByTestId("dissect-delete-confirm")).toBeTruthy();
  expect(confirmSpy).not.toHaveBeenCalled();
  expect(fetchJson.mock.calls.some(([url, init]) => String(url).includes("/books/") && init?.method === "DELETE")).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.queryByTestId("dissect-delete-confirm")).toBeNull();
  expect(fetchJson.mock.calls.some(([url, init]) => String(url).includes("/books/") && init?.method === "DELETE")).toBe(false);

  fireEvent.click(deleteButton);
  fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(fetchJson.mock.calls.some(([url, init]) => String(url).includes("/books/") && init?.method === "DELETE")).toBe(true),
  );
  expect(confirmSpy).not.toHaveBeenCalled();
  confirmSpy.mockRestore();
});

it("同名小说与同名知识书支持同时横评、三书调序、刷新恢复、专项与通用节选标识及按书种精准回跳「章/节」", async () => {
  window.sessionStorage?.clear?.();
  const actions: unknown[] = [];
  const requestedChapters: string[] = [];

  const sameNameTree = {
    tree: {
      path: "story/dissect-library",
      title: "拆书库",
      kind: "directory",
      children: [
        {
          path: "story/dissect-library/小说",
          title: "小说",
          kind: "directory",
          children: [
            {
              path: "story/dissect-library/小说/山海",
              title: "山海",
              kind: "directory",
              meta: {
                bookTitle: "山海",
                bookKind: "novel",
                category: "仙侠",
                sourceFile: "山海小说.txt",
                totalChapters: 10,
                totalWords: 30000,
                analyzedRanges: [],
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
              children: [
                {
                  path: "story/dissect-library/小说/山海/报告",
                  title: "报告",
                  kind: "directory",
                  children: [
                    { path: "story/dissect-library/小说/山海/报告/开篇分析.md", title: "开篇分析", kind: "document", wordCount: 150, updatedAt: "" },
                  ],
                },
              ],
            },
            {
              path: "story/dissect-library/小说/雾港",
              title: "雾港",
              kind: "directory",
              meta: {
                bookTitle: "雾港",
                bookKind: "novel",
                category: "悬疑",
                sourceFile: "雾港.txt",
                totalChapters: 6,
                totalWords: 18000,
                analyzedRanges: [],
                updatedAt: "2026-12-02T00:00:00.000Z",
              },
              children: [],
            },
          ],
        },
        {
          path: "story/dissect-library/知识书",
          title: "知识书",
          kind: "directory",
          children: [
            {
              path: "story/dissect-library/知识书/山海",
              title: "山海",
              kind: "directory",
              meta: {
                bookTitle: "山海",
                bookKind: "knowledge",
                category: "写作理论",
                sourceFile: "山海理论.md",
                totalChapters: 4,
                totalWords: 8000,
                analyzedRanges: [],
                updatedAt: "2026-12-03T00:00:00.000Z",
              },
              children: [
                {
                  path: "story/dissect-library/知识书/山海/报告",
                  title: "报告",
                  kind: "directory",
                  children: [
                    { path: "story/dissect-library/知识书/山海/报告/本书精华.md", title: "本书精华", kind: "document", wordCount: 220, updatedAt: "" },
                    { path: "story/dissect-library/知识书/山海/报告/方法论清单.md", title: "方法论清单", kind: "document", wordCount: 180, updatedAt: "" },
                  ],
                },
                {
                  path: "story/dissect-library/知识书/山海/学习分析",
                  title: "学习分析",
                  kind: "directory",
                  children: [
                    { path: "story/dissect-library/知识书/山海/学习分析/第1节.md", title: "第1节 总论", kind: "document", wordCount: 400, updatedAt: "" },
                    { path: "story/dissect-library/知识书/山海/学习分析/第2节.md", title: "第2节 钩子方法", kind: "document", wordCount: 450, updatedAt: "" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    referenceFiles: [],
  };

  const fetchJson = vi.fn(async (url: string) => {
    if (url.endsWith("/tree")) return sameNameTree;
    if (url.includes("/workspace")) {
      return {
        slug: "山海",
        bookKind: "novel",
        meta: sameNameTree.tree.children[0]!.children[0]!.meta,
        hasStoredSource: true,
        chapters: [{ number: 1, title: "小说山海第一章", words: 3000, dialogueRatio: 0.3, tension: 70, conflictDensity: 3, hookCount: 1, rhythmScore: 80, avgSentenceLength: 16, head: "", tail: "", hooks: [], refined: false }],
      };
    }
    if (url.includes("/doc?")) {
      return { path: "doc", content: "# 报告正文\n示例内容" };
    }
    if (url.includes("/chapters/")) {
      requestedChapters.push(url);
      const parsed = new URL(url, "http://x");
      const kind = parsed.searchParams.get("kind") ?? "novel";
      const ord = Number(parsed.pathname.split("/chapters/")[1]);
      return {
        slug: "山海",
        bookKind: kind,
        chapterNumber: ord,
        title: kind === "knowledge" ? `知识书山海第${ord}节标题` : `小说山海第${ord}章标题`,
        sourceText: kind === "knowledge" ? `知识书山海第${ord}节唯一正文。` : `小说山海第${ord}章唯一正文。`,
        paragraphs: [kind === "knowledge" ? `知识书山海第${ord}节唯一正文。` : `小说山海第${ord}章唯一正文。`],
        analysisPath: `story/dissect-library/${kind === "knowledge" ? "知识书" : "小说"}/山海/分析.md`,
        analysisContent: "# 拆解",
        metrics: { words: 1200 },
      };
    }
    return {};
  });

  const firstMount = render(
    <DissectLibraryPanel
      bookId="same-name-test"
      personal
      compareView
      fetchJson={fetchJson}
      onStudyAction={(req) => actions.push(req)}
    />,
  );

  const board = await screen.findByTestId("dissect-compare-board");
  const novelChip = await within(board).findByTestId("compare-pick-novel-山海");
  const knowChip = await within(board).findByTestId("compare-pick-knowledge-山海");
  const wugangChip = await within(board).findByTestId("compare-pick-雾港");

  // 1. 取消雾港，同时选中同名小说《山海》与知识书《山海》
  if (wugangChip.getAttribute("aria-pressed") === "true") fireEvent.click(wugangChip);
  if (novelChip.getAttribute("aria-pressed") !== "true") fireEvent.click(novelChip);
  if (knowChip.getAttribute("aria-pressed") !== "true") fireEvent.click(knowChip);

  fireEvent.click(within(board).getByTestId("compare-run-ai-btn"));
  expect(actions.at(-1)).toEqual({
    action: "compare",
    slugs: ["山海", "山海"],
    bookKinds: ["novel", "knowledge"],
    focusDimension: "opening",
  });

  // 2. 调换顺序：移除小说《山海》后再选回，变成「1. 知识书《山海》 -> 2. 小说《山海》」，再加第 3 本《雾港》
  fireEvent.click(novelChip);
  fireEvent.click(novelChip);
  fireEvent.click(wugangChip);
  fireEvent.change(within(board).getByTestId("compare-dimension-select"), { target: { value: "dialogue" } });
  fireEvent.click(within(board).getByTestId("compare-run-ai-btn"));
  expect(actions.at(-1)).toEqual({
    action: "compare",
    slugs: ["山海", "山海", "雾港"],
    bookKinds: ["knowledge", "novel", "novel"],
    focusDimension: "dialogue",
  });

  // 3. 卸载重挂载（模拟刷新/重进横评页），验证选择顺序与维度完整恢复，且正确识别专项与通用节选及「章/节」回跳
  firstMount.unmount();
  render(
    <DissectLibraryPanel
      bookId="same-name-test"
      personal
      compareView
      fetchJson={fetchJson}
      onStudyAction={(req) => actions.push(req)}
      compareRunState={{
        status: "done",
        outcome: {
          reply: "同名异种横评结论",
          comparison: {
            slugs: ["山海", "山海"],
            focusDimension: "dialogue",
            samples: [
              { slug: "山海", kind: "knowledge", title: "本书精华（通用节选，未匹配专项条目）" },
              { slug: "山海", kind: "novel", title: "节奏" },
            ],
          },
        },
      }}
    />,
  );

  const restoredBoard = await screen.findByTestId("dissect-compare-board");
  expect((await within(restoredBoard).findByTestId("compare-order-knowledge-山海")).textContent).toBe("1");
  expect(within(restoredBoard).getByTestId("compare-order-novel-山海").textContent).toBe("2");
  expect(within(restoredBoard).getByText("通用节选 · 未匹配专项条目")).toBeTruthy();
  expect(within(restoredBoard).getByText("专项报告取材")).toBeTruthy();

  // 渲染带 chapterOrdinal: 2 的结果，分别点击知识书「打开第 2 节」确认携带 kind=knowledge 且不误跳小说
  cleanup();
  render(
    <DissectLibraryPanel
      bookId="same-name-test"
      personal
      compareView
      fetchJson={fetchJson}
      compareRunState={{
        status: "done",
        outcome: {
          reply: "同章/节对照结果",
          comparison: {
            slugs: ["山海", "山海"],
            focusDimension: "hooks",
            chapterOrdinal: 2,
            samples: [
              { slug: "山海", kind: "novel", title: "第2章 暗潮", metrics: { words: 3000, hookCount: 2 } },
              { slug: "山海", kind: "knowledge", title: "第2节 钩子方法", metrics: { words: 1200 } },
            ],
          },
        },
      }}
    />,
  );
  const chapOutcome = await screen.findByTestId("compare-ai-outcome");
  expect(within(chapOutcome).getByText("打开第 2 章")).toBeTruthy();
  expect(within(chapOutcome).getByText("打开第 2 节")).toBeTruthy();

  fireEvent.click(within(chapOutcome).getByTestId("compare-sample-open-chapter-knowledge-山海"));
  expect((await screen.findAllByText("知识书山海第2节唯一正文。")).length).toBeGreaterThan(0);
  expect(requestedChapters.some((u) => u.includes("/chapters/2?kind=knowledge"))).toBe(true);
});

it("B4 正式化核心闭环：技法卡片与原文对照、原文证据抽屉定位、同屏定向练笔、实时规则反馈、AI 双视角看稿重写两稿对比，以及刷新后阅读位置与草稿恢复", async () => {
  let savedSession: Record<string, unknown> | null = null;
  const fetchJson = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/tree")) return treeFixture();
    if (url.includes("/workspace")) {
      return {
        slug: "参考书",
        bookKind: "novel",
        meta: {
          bookTitle: "参考书",
          category: "仙侠",
          author: "忘语",
          sourceFile: "参考.txt",
          totalChapters: 20,
          totalWords: 45000,
          analyzedRanges: [{ from: 1, to: 10 }],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        hasStoredSource: true,
        chapters: [
          { number: 1, title: "初入青云", words: 2200, dialogueRatio: 0.55, tension: 72, conflictDensity: 4, hookCount: 1, rhythmScore: 82, avgSentenceLength: 16, head: "", tail: "", hooks: [], refined: false },
          { number: 2, title: "铁锤秘约", words: 2300, dialogueRatio: 0.62, tension: 78, conflictDensity: 5, hookCount: 2, rhythmScore: 86, avgSentenceLength: 15, head: "", tail: "", hooks: [], refined: false },
        ],
      };
    }
    if (url.includes("/chapters/")) {
      const clean = url.split("?")[0]!;
      const ord = Number(clean.split("/chapters/")[1]);
      return {
        slug: "参考书",
        bookKind: "novel",
        chapterNumber: ord,
        title: ord === 2 ? "铁锤秘约" : "初入青云",
        sourceText: "少年推开铁铺木门，铁砧上摆着一枚未落款的铜牌。\n\n“先别谈价钱。”老匠人按住铜牌，“你先说这东西是谁给你的。”",
        paragraphs: [
          "少年推开铁铺木门，铁砧上摆着一枚未落款的铜牌。",
          "“先别谈价钱。”老匠人按住铜牌，“你先说这东西是谁给你的。”",
        ],
        analysisPath: `${BOOK_PATH}/逐章拆解/第${ord}章.md`,
        analysisContent: [
          `# 第 ${ord} 章 · 铁锤秘约`,
          "",
          "## 结构切面（扫描证据）",
          "- **开篇切入**：少年推开铁铺木门，铁砧上摆着一枚未落款的铜牌。",
          "- **章末收束**：“先别谈价钱。”老匠人按住铜牌，“你先说这东西是谁给你的。”",
        ].join("\n"),
        metrics: { words: 62, dialogueRatio: 0.58, tension: 78, avgSentenceLength: 15, hooks: ["“你先说这东西是谁给你的。”"] },
      };
    }
    if (url.includes("/practice/prompts")) {
      const parsed = new URL(url, "http://x");
      expect(parsed.searchParams.get("referenceBookTitle")).toBe("参考书");
      expect(parsed.searchParams.get("referenceBookKind")).toBe("novel");
      return {
        seeds: [],
        count: 0,
        bookDerivedSeeds: [
          {
            id: "book-seed-dialogue-2",
            referenceBookTitle: "参考书",
            referenceBookKind: "novel",
            technique: "对白推进",
            prompt: "练习「技法库 · 第2章 · 对白占比 58%」：写两人商议一件小事，用改价避答。",
            constraints: "100–300 字；对白篇幅控制在 40%–75%；避免说教。",
            source: "技法库 · 第2章 · 对白占比 58%",
            ordinal: 2,
          },
        ],
      };
    }
    if (url.endsWith("/practice/sessions") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      expect(body).toEqual({
        referenceBookTitle: "参考书",
        referenceBookKind: "novel",
        seedId: "book-seed-dialogue-2",
      });
      savedSession = {
        id: "sess-b4-1",
        createdAt: "2026-12-14T10:00:00.000Z",
        updatedAt: "2026-12-14T10:00:00.000Z",
        prompt: {
          id: body.seedId,
          technique: "对白推进",
          prompt: "练习「技法库 · 第2章 · 对白占比 58%」：写两人商议一件小事，用改价避答。",
          constraints: "100–300 字；对白篇幅控制在 40%–75%；避免说教。",
          referenceBookTitle: body.referenceBookTitle,
          referenceBookKind: body.referenceBookKind,
          referenceCard: "技法库 · 第2章 · 对白占比 58%",
        },
        drafts: { draft1: null, draft2: null, oneThingToChange: null },
      };
      return { sessionId: "sess-b4-1" };
    }
    if (url.endsWith("/practice/sessions")) {
      if (!savedSession) return { sessions: [] };
      const drafts = savedSession.drafts as { draft1: string | null; draft2: string | null };
      return {
        sessions: [
          {
            id: "sess-b4-1",
            createdAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:05:00.000Z",
            technique: "对白推进",
            prompt: "写两人商议一件小事",
            hasDraft1: Boolean(drafts.draft1),
            hasReview: Boolean(savedSession.review),
            hasDraft2: Boolean(drafts.draft2),
            referenceBookTitle: "参考书",
            referenceBookKind: "novel",
          },
        ],
      };
    }
    if (url.includes("/practice/sessions/sess-b4-1/feedback") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      const drafts = savedSession!.drafts as { draft1: string | null; draft2: string | null; oneThingToChange: string | null };
      if (!drafts.draft1) {
        drafts.draft1 = body.draft;
        savedSession!.reviewRound = 1;
        savedSession!.review = {
          oneThingToChange: "删掉结尾解释人物心理的那半句，只保留翻动账牌的动作。",
          editorView: { verdict: "开场询价切入干脆。", points: ["接话改条件有来回感"], followUp: "筹码还能再压实一点吗？" },
          authorView: { verdict: "物件动作能托住潜台词。", points: ["结尾半句略显直白"], followUp: "不写心里话还能让读者看懂吗？" },
        };
      } else {
        drafts.draft2 = body.draft;
        savedSession!.reviewRound = 2;
        savedSession!.review = {
          oneThingToChange: "结尾补半句风灯晃动的细节作冷收束。",
          editorView: { verdict: "第二稿删去心理旁白后追读钩子更紧。", points: ["动作与台词咬合"], followUp: "下一场如何承接？" },
          authorView: { verdict: "留白克制，潜台词立住了。", points: ["修订准确命中目标"], followUp: "账牌背面藏着什么？" },
        };
      }
      return { ok: true };
    }
    if (url.endsWith("/practice/sessions/sess-b4-1")) {
      return savedSession;
    }
    return { content: "" };
  });

  const prefill = vi.fn();
  const mount1 = render(
    <DissectLibraryPanel
      bookId="scope-b4"
      personal
      personalScopeId="scope-b4"
      fetchJson={fetchJson}
      onPrefillNarrator={prefill}
    />,
  );

  // 1. 从书架进入《参考书》，切换到第 2 章
  fireEvent.click(within(await screen.findByTestId("dissect-book-参考书")).getByRole("button", { name: "进入拆书研习" }));
  await screen.findByTestId("b4-study-desk");
  fireEvent.click(screen.getByRole("button", { name: "下一章" }));
  expect((await screen.findAllByText(/铁锤秘约/)).length).toBeGreaterThan(0);

  // 2. 点击技法卡「核验第2章原文」打开 B4 证据定位抽屉，验证高亮并按 Escape 关闭
  fireEvent.click((await screen.findAllByRole("button", { name: /引用技法/ }))[0]!);
  expect(prefill).toHaveBeenLastCalledWith(expect.stringMatching(/^【拆书引用：[\s\S]*迁移规则：/));
  const verifyBtns = await screen.findAllByRole("button", { name: /核验第2章原文/ });
  fireEvent.click(verifyBtns[0]!);
  const drawer = await screen.findByTestId("b4-evidence-drawer");
  expect(within(drawer).getByTestId("evidence-highlight").textContent!.length).toBeGreaterThan(4);
  fireEvent.click(within(drawer).getByRole("button", { name: "引用第 2 段到对话输入框" }));
  expect(prefill).toHaveBeenLastCalledWith("【拆书引用：《参考书》第2章第2段】\n\n“先别谈价钱。”老匠人按住铜牌，“你先说这东西是谁给你的。”");
  // 引用后主动让出输入区域；再次核验仍可用 Esc 返回。
  expect(screen.queryByTestId("b4-evidence-drawer")).toBeNull();
  fireEvent.click(verifyBtns[0]!);
  await screen.findByTestId("b4-evidence-drawer");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("b4-evidence-drawer")).toBeNull();

  // 3. 点击技法卡「练这一手」，在同屏隔离练笔沙盒写初稿并触发本地规则即时反馈
  const drillBtns = screen.getAllByRole("button", { name: "练这一手" });
  fireEvent.click(drillBtns[0]!);
  const practiceArea = screen.getByTestId("b4-practice-textarea") as HTMLTextAreaElement;
  const draft1Text =
    "掌柜拨了拨算盘，本来心里想试探来人底细，便指着木牌道：“今夜渡船涨到五钱银子，不收碎铜。”来客把旧怀表推过桌缝：“那就连你昨夜收的那封信一起算，六钱够不够买个闭嘴？”掌柜手指一顿：“信早烧了，灰倒还剩半炉，客官要称几两？”由此可见两人各怀鬼胎。";
  fireEvent.change(practiceArea, { target: { value: draft1Text } });

  // 本地即时规则检测到「由此可见」说教套话
  const liveBox = screen.getByTestId("b4-live-feedback");
  expect(liveBox.textContent).toContain("检测到总结式套话（由此可见）");

  // 4. 先模拟刷新（未提交前卸载重挂载）：验证自动恢复到《参考书》第 2 章且草稿未丢
  mount1.unmount();
  render(
    <DissectLibraryPanel
      bookId="scope-b4"
      personal
      personalScopeId="scope-b4"
      fetchJson={fetchJson}
    />,
  );
  expect((await screen.findAllByText(/铁锤秘约/)).length).toBeGreaterThan(0);
  await waitFor(() =>
    expect((screen.getByTestId("b4-practice-textarea") as HTMLTextAreaElement).value).toBe(draft1Text),
  );

  // 5. 提交初稿给 AI 看稿 → 展示「下一稿只改这一件事」与双视角 → 重写第二稿复评 → 自动展开前后两稿对比
  fireEvent.click(screen.getByTestId("b4-send-review-btn"));
  expect(await screen.findByTestId("b4-practice-one-thing")).toBeTruthy();
  expect(screen.getByTestId("b4-review-editor-view").textContent).toContain("开场询价切入干脆");
  expect(screen.getByTestId("b4-review-author-view").textContent).toContain("物件动作能托住潜台词");

  const draft2Text =
    "掌柜拨停算盘珠，指尖点在木牌上：“今夜渡船涨到五钱银子，不收碎铜。”来客把旧怀表推过桌缝：“连你昨夜收的那封信一起算，六钱够不够？”掌柜把木牌翻了个面，背面露出一道新刻的划痕：“信早烧了，灰还剩半炉，客官要称几两？”";
  fireEvent.change(screen.getByTestId("b4-practice-textarea"), { target: { value: draft2Text } });
  fireEvent.click(screen.getByTestId("b4-send-review-btn"));

  const compareGrid = await screen.findByTestId("b4-drafts-compare-grid");
  expect(compareGrid.textContent).toContain("由此可见两人各怀鬼胎");
  expect(compareGrid.textContent).toContain("背面露出一道新刻的划痕");
});

it("知识书 B4 研读、同名小说与知识书按 referenceBookKind 独立取题与会话隔离（含旧无书种记录零猜测）及双向精确删除", async () => {
  const deletedUrls: string[] = [];
  const promptUrls: string[] = [];
  let hasNovel = true;
  let hasKnowledge = true;
  let storedSessions = [
    {
      id: "sess-novel-shanhai",
      createdAt: "2026-12-14T09:00:00.000Z",
      updatedAt: "2026-12-14T09:00:00.000Z",
      technique: "冲突加码",
      prompt: "小说《山海》专属会话",
      hasDraft1: true,
      hasReview: false,
      hasDraft2: false,
      referenceBookTitle: "山海",
      referenceBookKind: "novel" as const,
    },
    {
      id: "sess-legacy-shanhai",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
      technique: "开篇设疑",
      prompt: "旧版无书种《山海》会话",
      hasDraft1: true,
      hasReview: false,
      hasDraft2: false,
      referenceBookTitle: "山海",
    },
  ];

  const buildTree = () => ({
    tree: {
      path: "story/dissect-library",
      title: "拆书库",
      kind: "directory",
      children: [
        ...(hasNovel
          ? [
              {
                path: "story/dissect-library/小说",
                title: "小说",
                kind: "directory",
                children: [
                  {
                    path: "story/dissect-library/小说/山海",
                    title: "山海",
                    kind: "directory",
                    meta: {
                      bookTitle: "山海",
                      bookKind: "novel",
                      category: "奇幻",
                      sourceFile: "山海.txt",
                      totalChapters: 3,
                      updatedAt: "2026-12-10T00:00:00.000Z",
                    },
                    children: [],
                  },
                ],
              },
            ]
          : []),
        ...(hasKnowledge
          ? [
              {
                path: "story/dissect-library/知识书",
                title: "知识书",
                kind: "directory",
                children: [
                  {
                    path: "story/dissect-library/知识书/山海",
                    title: "山海",
                    kind: "directory",
                    meta: {
                      bookTitle: "山海",
                      bookKind: "knowledge",
                      category: "叙事方法论",
                      sourceFile: "山海讲义.md",
                      totalChapters: 2,
                      updatedAt: "2026-12-11T00:00:00.000Z",
                    },
                    children: [],
                  },
                ],
              },
            ]
          : []),
      ],
    },
    referenceFiles: [],
  });

  const fetchJson = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      deletedUrls.push(url);
      if (url.includes("kind=knowledge")) hasKnowledge = false;
      if (url.includes("kind=novel")) hasNovel = false;
      return { deleted: true };
    }
    if (url.endsWith("/tree")) return buildTree();
    if (url.includes("/workspace")) {
      const isKnow = url.includes("kind=knowledge");
      return {
        slug: "山海",
        bookKind: isKnow ? "knowledge" : "novel",
        meta: {
          bookTitle: "山海",
          bookKind: isKnow ? "knowledge" : "novel",
          category: isKnow ? "叙事方法论" : "奇幻",
          sourceFile: "src",
          totalChapters: 2,
          updatedAt: "2026-12-11T00:00:00.000Z",
        },
        hasStoredSource: true,
        chapters: [{ number: 1, title: isKnow ? "悬念设计总则" : "海雾初起", words: 800, dialogueRatio: 0, tension: 50, conflictDensity: 0, hookCount: 1, rhythmScore: 80, avgSentenceLength: 18, head: "", tail: "", hooks: [], refined: true }],
      };
    }
    if (url.includes("/chapters/")) {
      return {
        slug: "山海",
        bookKind: "knowledge",
        chapterNumber: 1,
        title: "悬念设计总则",
        sourceText: "真正的悬念不是隐藏所有信息，而是先让读者看见代价，再延迟揭晓选择。",
        paragraphs: ["真正的悬念不是隐藏所有信息，而是先让读者看见代价，再延迟揭晓选择。"],
        analysisPath: "story/dissect-library/知识书/山海/学习分析/第1节.md",
        analysisContent: "# 学习分析",
        knowledgeAnalysis: {
          version: 1,
          ordinal: 1,
          title: "悬念设计总则",
          bodyHash: "h1",
          purpose: "阐明信息差与代价前置的悬念机制",
          coveredParagraphs: [1],
          source: "model",
          candidates: [
            {
              id: "cand-1",
              kind: "skill",
              topic: "悬念与钩子",
              title: "代价前置型悬念",
              problem: "单纯藏着谜底容易让读者失去耐心",
              explanation: "先把失败代价摆在台面上，读者的注意力就会从猜谜转向紧盯人物如何抉择。",
              steps: ["先借小事亮出规则代价", "在章末把人物推到必须二选一的位置"],
              example: "",
              conditions: "适用于冲突来临前的铺垫场",
              limits: "不可连续三章只亮代价不兑现",
              evidence: [
                {
                  chapter: 1,
                  paragraphs: [1],
                  quote: "真正的悬念不是隐藏所有信息，而是先让读者看见代价，再延迟揭晓选择。",
                },
              ],
            },
          ],
        },
        metrics: { words: 33 },
      };
    }
    if (url.includes("/practice/prompts?")) {
      promptUrls.push(url);
      const parsed = new URL(url, "http://x");
      const rKind = parsed.searchParams.get("referenceBookKind");
      if (!rKind && hasNovel && hasKnowledge) {
        throw new Error("个人库中有同名小说和知识书，无法确定题源。请指定书种后重新选题。");
      }
      return {
        seeds: [{ id: "g1", technique: "章末留扣", prompt: "通用题", constraints: "200–400 字" }],
        count: 1,
        bookDerivedSeeds: [
          {
            id: rKind === "knowledge" ? "book-shanhai-know-1" : "book-shanhai-nov-1",
            referenceBookTitle: "山海",
            referenceBookKind: rKind,
            technique: rKind === "knowledge" ? "信息差" : "冲突加码",
            prompt: rKind === "knowledge" ? "练习知识书《山海》信息差方法" : "练习小说《山海》冲突加码",
            constraints: "300–500 字",
            source: rKind === "knowledge" ? "方法论清单 · 第1节 · 信息差" : "技法库 · 第1章 · 冲突加码",
            ordinal: 1,
          },
        ],
      };
    }
    if (url.includes("/practice/prompts")) {
      return { seeds: [{ id: "g1", technique: "章末留扣", prompt: "通用题", constraints: "200–400 字" }], count: 1 };
    }
    if (url.endsWith("/practice/sessions")) return { sessions: storedSessions };
    if (url.includes("/practice/sessions/")) {
      const sid = decodeURIComponent(url.split("/practice/sessions/")[1]!);
      const found = storedSessions.find((s) => s.id === sid);
      return {
        session: {
          id: sid,
          createdAt: "2026-12-14T09:00:00.000Z",
          updatedAt: "2026-12-14T09:00:00.000Z",
          prompt: {
            id: "seed",
            technique: found?.technique ?? "技法",
            prompt: found?.prompt ?? "题面",
            constraints: "300–500 字",
            referenceBookTitle: found?.referenceBookTitle,
            referenceBookKind: found?.referenceBookKind,
          },
          draft1: "已存初稿",
        },
      };
    }
    return {};
  });

  render(
    <DissectLibraryPanel
      bookId="dup-kind-scope"
      personal
      personalScopeId="dup-kind-scope"
      fetchJson={fetchJson}
    />,
  );

  // 1. 打开知识书《山海》：携带 referenceBookKind=knowledge 成功取题（不再 409），且绝不混入同名小说或旧无书种会话
  const knowCard = await screen.findByTestId("dissect-book-knowledge-山海");
  fireEvent.click(within(knowCard).getByRole("button", { name: "进入拆书研习" }));
  expect(await screen.findByText("代价前置型悬念")).toBeTruthy();
  expect(screen.getAllByText(/先借小事亮出规则代价/).length).toBeGreaterThan(0);
  expect(screen.getByText(/不可连续三章只亮代价不兑现/)).toBeTruthy();

  expect(await screen.findByText("练习知识书《山海》信息差方法")).toBeTruthy();
  expect(promptUrls.some((u) => u.includes("referenceBookTitle=%E5%B1%B1%E6%B5%B7") && u.includes("referenceBookKind=knowledge"))).toBe(true);
  expect(screen.queryByTestId("b4-practice-seed-error")).toBeNull();
  // 知识书《山海》当前无任何 knowledge:山海 会话：沙盒下拉框不出现，证明未误认 novel:山海 或旧无书种《山海》
  expect(screen.queryByTestId("b4-practice-session-select")).toBeNull();

  // 2. 返回书架，先删除知识书《山海》（验证携带 ?kind=knowledge，且小说《山海》完好保留）
  fireEvent.click(screen.getByTestId("b4-back-to-shelf-btn"));
  fireEvent.click(await screen.findByTestId("delete-book-knowledge-山海"));
  fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(deletedUrls.some((u) => u.includes("/books/%E5%B1%B1%E6%B5%B7?kind=knowledge"))).toBe(true),
  );
  expect(await screen.findByTestId("dissect-book-山海")).toBeTruthy();
  expect(screen.queryByTestId("dissect-book-knowledge-山海")).toBeNull();

  // 3. 恢复知识书并反向删除小说《山海》（验证携带 ?kind=novel，且知识书《山海》完好保留）
  hasKnowledge = true;
  cleanup();
  render(
    <DissectLibraryPanel
      bookId="dup-kind-scope"
      personal
      personalScopeId="dup-kind-scope"
      fetchJson={fetchJson}
    />,
  );
  fireEvent.click(await screen.findByTestId("delete-book-novel-山海"));
  fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(deletedUrls.some((u) => u.includes("/books/%E5%B1%B1%E6%B5%B7?kind=novel"))).toBe(true),
  );
  const remainingCard = await screen.findByTestId("dissect-book-山海");
  expect(remainingCard.textContent).toContain("知识书");
});
