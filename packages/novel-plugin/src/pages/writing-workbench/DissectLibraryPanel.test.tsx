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
  buildReadNextChapterCommand,
  parseAnnotationMarkdown,
  parseEvidenceMarkdown,
  readingBookInfo,
} from "./dissect-reader/reading-model";

afterEach(cleanup);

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
    if (url.includes("/chapters/")) {
      const ordinal = Number(url.split("/chapters/")[1]);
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
    const readNext = buildReadNextChapterCommand("参考书", 4);
    expect(readNext).toContain("《参考书》第 4 章");
    expect(readNext).not.toContain("reading_window");
    expect(readNext).not.toContain("tool");
    const compare = buildCompareCommand(["参考书", "另一本书"]);
    expect(compare).toContain("《参考书》");
    expect(compare).toContain("《另一本书》");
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
    fireEvent.click(screen.getByRole("button", { name: "导入参考书" }));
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
    fireEvent.click(await screen.findByRole("button", { name: "打开逐章笔记" }));
    expect(await screen.findByText("她提起写着名字的灯。")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "编辑笔记" }));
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

it("书架列出书名、作者与精读进度，打开后进入书房首页", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  const shelfItem = await screen.findByTestId("dissect-book-参考书");
  expect(shelfItem.textContent).toContain("忘语");
  expect(shelfItem.textContent).toContain("已精读 1");
  expect(shelfItem.textContent).toContain("更新于 2026-01-01");

  // 自动选中第一本：书房首页有统计
  await screen.findByText(/共 20 章/);
  expect(screen.getByText("精读批注（1）")).toBeTruthy();
  expect(screen.getAllByText("证据档案").length).toBeGreaterThan(0);
  expect(screen.getByText("开篇分析")).toBeTruthy();
});

it("精读批注逐段渲染：原文、批注三件套、承重星标与关键句高亮", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(await screen.findByRole("button", { name: "第 3 章" }));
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

it("段内「引用给叙述者」把该段批注切片送进叙述者", async () => {
  const fetchJson = client();
  const discuss = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onSendToNarrator={discuss} />);

  fireEvent.click(await screen.findByRole("button", { name: "第 3 章" }));
  await screen.findAllByText(/唐三站在村口/);
  fireEvent.click(screen.getByRole("button", { name: "引用第 1 段批注给叙述者" }));

  expect(discuss).toHaveBeenCalledTimes(1);
  const message = discuss.mock.calls[0]![0] as string;
  expect(message).toContain("[3-1]");
  expect(message).toContain("开场先立人物");
  expect(message).toContain("不可照搬原书设定或原句");
  // 只带本段，不带第 2 段原文
  expect(message).not.toContain("父亲递给他一把生锈的铁锤");
});

it("跨章锚点跳转打开目标章；无批注的章降级为原文 + 本地拆解对照", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

  fireEvent.click(await screen.findByRole("button", { name: "第 3 章" }));
  await screen.findByText(/道具出场，铺垫后文/);

  // 点击批注里的 [1-4] 锚点：第 1 章没有精读批注，应走 chapters 端点降级对照
  fetchJson.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "[1-4]" }));
  await screen.findByText("第一段原文。");
  expect(screen.getByText(/扫描证据/)).toBeTruthy();
  expect(fetchJson.mock.calls.some(([url]) => String(url).includes("/chapters/1"))).toBe(true);
});

it("证据档案以台账形式呈现，锚点可点跳回对应章段", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);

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
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onSendToNarrator={discuss} />);

  fireEvent.click((await screen.findAllByRole("button", { name: "开篇分析" }))[0]!);
  await screen.findByText("真实证据");
  fireEvent.click(screen.getByRole("button", { name: "引用给叙述者" }));
  const message = discuss.mock.calls[0]![0] as string;
  expect(message).toContain("真实证据");
  expect(message).toContain("开篇分析");
});

it("快捷指令按钮把预设中文指令送进叙述者，不直接调后端", async () => {
  const fetchJson = client();
  const discuss = vi.fn();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} onSendToNarrator={discuss} />);
  await screen.findByText(/共 20 章/);
  discuss.mockClear();
  fetchJson.mockClear();

  fireEvent.click(screen.getAllByRole("button", { name: "让 AI 精读下一章" })[0]!);
  expect(discuss).toHaveBeenCalledTimes(1);
  const readCmd = discuss.mock.calls[0]![0] as string;
  expect(readCmd).toContain("《参考书》第 4 章");
  expect(readCmd).toContain("精读");

  fireEvent.click(screen.getByRole("button", { name: "让 AI 横评" }));
  const compareCmd = discuss.mock.calls[1]![0] as string;
  expect(compareCmd).toContain("《参考书》");
  expect(compareCmd).toContain("《另一本书》");

  // 快捷指令绝不触碰拆书库写接口
  expect(fetchJson.mock.calls.some(([, init]) => init?.method === "POST" || init?.method === "PUT")).toBe(false);
});

it("深链打开报告文档并滚动高亮；指向精读批注时打开批注视图", async () => {
  const fetchJson = client();
  render(<DissectLibraryPanel bookId="book" fetchJson={fetchJson} />);
  await screen.findByText(/共 20 章/);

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
