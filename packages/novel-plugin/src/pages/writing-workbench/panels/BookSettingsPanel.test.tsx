import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJson(...args),
  useApi: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));

// 版本历史分区有独立单测，本文件专注书籍设置主链路。
vi.mock("../CollaborationVersionPanel", () => ({
  CollaborationVersionPanel: () => <div data-testid="mock-version-history">版本历史</div>,
}));

import { BookSettingsPanel } from "./BookSettingsPanel";
import { WRITING_PROGRESS_EVENT } from "../writing-progress-event";

let putError: Error | null = null;

beforeEach(() => {
  putError = null;
  fetchJson.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      if (putError) throw putError;
      return {};
    }
    if (url.includes("/writing-layers")) return {};
    return {
      book: {
        title: "测试书",
        genre: "玄幻",
        platform: "other",
        language: "zh",
        targetChapters: 100,
        chapterWordCount: 2000,
      },
    };
  });
});

afterEach(() => {
  cleanup();
});

describe("BookSettingsPanel 技能与文风入口", () => {
  const base = "/api/books/book-1/style";
  // 旧 style_profile.json 已由启动迁移升级为预设；前端只会收到 preset 来源。
  const legacy = {
    source: "preset", revision: "migrated-revision", guideText: "",
    preset: { name: "迁移文风", fingerprint: { avgSentenceLength: 19, vocabularyDiversity: 0.5, sentenceLengthBuckets: [1, 0, 3] }, customConstraints: [], sources: [] },
  };
  const preview = {
    rules: [{ text: "保留这条规则", evidence: "原文证据", origin: "inferred" }, { text: "不采纳的注解", evidence: "作者注解", origin: "note" }],
    samples: [{ text: "留下的例句。", sceneType: "general" }, { text: "排除的例句。", sceneType: "dialogue" }],
    stats: { sentenceCount: 2, avgSentenceLength: 8, dialogueRatio: 0.5 },
    warnings: [],
  };

  it("写作技能深链保留酒馆预设和技能，不请求文风", async () => {
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} initialSection="writing-skills" />);
    expect(screen.getByRole("tab", { name: "技能与文风" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "写作技能" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText(/在对话输入 \/，从命令菜单选择技能/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "导入酒馆预设" }));
    expect(screen.getByLabelText("酒馆预设 JSON")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "本书文风管理" })).toBeNull();
    expect(fetchJson.mock.calls.some(([url]) => /\/style\/|pending-review/.test(String(url)))).toBe(false);
    await waitFor(() => expect(fetchJson).toHaveBeenCalled());
  });

  it("顶栏能切换技能与文风并返回基础设置，已打开的设置也响应文风深链", async () => {
    const onBack = vi.fn();
    fetchJson.mockImplementation(async (path: string) => path === `${base}/preset` ? legacy : { book: { title: "测试书" } });
    const view = render(<BookSettingsPanel bookId="book-1" onBack={onBack} />);
    await screen.findByPlaceholderText("输入书名");
    fireEvent.click(screen.getByRole("tab", { name: "技能与文风" }));
    expect(screen.getByRole("tab", { name: "写作技能" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "基础与节奏" }));
    expect(screen.getByPlaceholderText("输入书名")).toBeTruthy();
    view.rerender(<BookSettingsPanel bookId="book-1" onBack={onBack} initialSection="style" />);
    expect(await screen.findByRole("region", { name: "本书文风管理" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "文风预设" }).getAttribute("aria-selected")).toBe("true");
  });

  it("重复定位同一个文风分区时重选页签、恢复焦点并保留未保存输入", async () => {
    const onBack = vi.fn();
    fetchJson.mockImplementation(async (path: string) => path === `${base}/preset` ? legacy : {});
    const settings = (sectionFocusSeq: number) => <BookSettingsPanel bookId="book-1" onBack={onBack} initialSection="style" sectionFocusSeq={sectionFocusSeq} />;
    const view = render(settings(1));
    await screen.findByText("19 字");
    const text = screen.getByLabelText("写法示例文本") as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: "还没保存的正文。" } });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "写作技能" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("tab", { name: "写作技能" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "基础与节奏" }));
    expect(screen.getByRole("tab", { name: "基础与节奏" }).getAttribute("aria-selected")).toBe("true");

    view.rerender(settings(2));
    const styleTab = await screen.findByRole("tab", { name: "文风预设" });
    expect(styleTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(styleTab);
    expect(screen.getByLabelText("写法示例文本")).toBe(text);
    expect(text.value).toBe("还没保存的正文。");
    expect(fetchJson.mock.calls.filter(([path]) => path === `${base}/preset`)).toHaveLength(1);
  });

  it("深链查看迁移后的预设和统计基线，展开历史不发写入或模型请求", async () => {
    fetchJson.mockImplementation(async (path: string) => {
      if (path === `${base}/preset`) return legacy;
      if (path === `${base}/preset/history`) return { history: [{ id: "snapshot-1", revision: "abcdef123456", savedAt: "2026-11-01T00:00:00.000Z" }] };
      return {};
    });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} initialSection="style" />);
    expect(await screen.findByText("19 字")).toBeTruthy();
    expect(screen.getByText("句长分布（共 4 句）")).toBeTruthy();
    fireEvent.click(screen.getByText("历史预设版本（只读）"));
    expect(await screen.findByText("版本 abcdef12")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /恢复版本/ })).toBeNull();
    expect(fetchJson.mock.calls.filter(([path]) => path.startsWith(base)).map(([path, init]) => [path, init?.method])).toEqual([
      [`${base}/preset`, undefined], [`${base}/preset/history`, undefined],
    ]);
  });

  it("显式提取才写本书统计基线，并回读持久化的值", async () => {
    let persisted = false;
    fetchJson.mockImplementation(async (path: string) => {
      if (path === `${base}/preset`) return persisted ? {
        source: "preset", revision: "new", guideText: "", preset: {
          name: "本书文风", fingerprint: { avgSentenceLength: 14 }, customConstraints: [], sources: [],
        },
      } : legacy;
      if (path === `${base}/distill`) {
        persisted = true;
        return { persisted };
      }
      return {};
    });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} initialSection="style" />);
    await screen.findByText("19 字");
    fireEvent.click(screen.getByText("从参考样文更新统计基线"));
    fireEvent.change(screen.getByLabelText("参考样文"), { target: { value: "只用于统计的参考正文。" } });
    expect(persisted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "提取并设为基线" }));
    expect(await screen.findByText("14 字")).toBeTruthy();
    expect(screen.queryByText("19 字")).toBeNull();
    expect(fetchJson.mock.calls.filter(([path, init]) => path.startsWith(base) && init?.method === "POST").map(([path, init]) => [path, JSON.parse(init.body)])).toEqual([
      [`${base}/distill`, { samples: ["只用于统计的参考正文。"] }],
    ]);
  });

  it("预览不保存，只采纳所选规则与改了场景的例句；冲突保留选项并使用重新载入的版本", async () => {
    let saved = false;
    let revision = legacy.revision;
    const updates = vi.fn();
    window.addEventListener("novelfork:style-preset-updated", updates);
    try {
      fetchJson.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === `${base}/preset`) return saved ? {
          source: "preset", revision: "saved", guideText: "已采纳的写法指南", preset: {
            name: "本书文风", fingerprint: legacy.preset.fingerprint, customConstraints: [], sources: [],
          },
        } : { ...legacy, revision };
        if (path === `${base}/memories/preview`) return preview;
        if (path === `${base}/memories/confirm`) {
          const body = JSON.parse(String(init?.body));
          if (body.expectedRevision !== revision) {
            throw Object.assign(new Error("文风预设已被更新；请重新载入，再合并你的修改。"), { code: "STYLE_PRESET_CONFLICT" });
          }
          saved = true;
        }
        return {};
      });
      render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} initialSection="style" />);
      await screen.findByText("19 字");
      fireEvent.change(screen.getByLabelText("写法示例文本"), { target: { value: "示例正文。" } });
      fireEvent.change(screen.getByLabelText("写法注解（选填）"), { target: { value: "不采纳的注解" } });
      fireEvent.click(screen.getByRole("button", { name: "预览写法" }));
      expect((await screen.findByRole("button", { name: "确认采纳（0 项）" }) as HTMLButtonElement).disabled).toBe(true);
      expect(fetchJson.mock.calls.filter(([path, init]) => path.startsWith(base) && init?.method === "POST").map(([path]) => path)).toEqual([`${base}/memories/preview`]);
      const rule = screen.getByRole("checkbox", { name: /选中规则 1/ }) as HTMLInputElement;
      const sample = screen.getByRole("checkbox", { name: /选中例句 1/ }) as HTMLInputElement;
      fireEvent.click(rule);
      fireEvent.click(sample);
      fireEvent.change(screen.getByLabelText("例句 1 的场景类型"), { target: { value: "action" } });
      revision = "another-revision";
      fireEvent.click(screen.getByRole("button", { name: "确认采纳（2 项）" }));
      expect((await screen.findByRole("alert")).textContent).toContain("文风预设已被更新");
      expect(updates).not.toHaveBeenCalled();
      expect(rule.checked && sample.checked).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "重新载入文风预设，保留已勾选项" }));
      await waitFor(() => expect((screen.getByRole("button", { name: "确认采纳（2 项）" }) as HTMLButtonElement).disabled).toBe(false));
      expect(rule.checked && sample.checked).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "确认采纳（2 项）" }));
      expect(await screen.findByText("已采纳 1 条规则、1 条例句。")).toBeTruthy();
      expect(await screen.findByText("当前预设：本书文风")).toBeTruthy();
      expect(updates).toHaveBeenCalledTimes(1);
      expect(updates.mock.calls[0]?.[0].detail).toEqual({ bookId: "book-1" });
      expect(fetchJson.mock.calls.filter(([path]) => path === `${base}/memories/confirm`).map(([, init]) => JSON.parse(init.body))).toEqual(
        [legacy.revision, revision].map((expectedRevision) => ({ expectedRevision, rules: [{ text: "保留这条规则", evidence: "原文证据" }], samples: [{ text: "留下的例句。", sceneType: "action" }] })),
      );
    } finally {
      window.removeEventListener("novelfork:style-preset-updated", updates);
    }
  });
});

describe("BookSettingsPanel 保存状态", () => {
  it("保存失败显示失败信息并保留到下次保存，不再静默落回 idle", async () => {
    putError = new Error("网络中断");
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    const titleInput = await screen.findByPlaceholderText("输入书名");
    fireEvent.change(titleInput, { target: { value: "改名后的书" } });

    const errorBadge = await screen.findByTestId("book-settings-save-error", undefined, { timeout: 4000 });
    expect(errorBadge.textContent).toContain("保存失败");
    expect(errorBadge.textContent).toContain("网络中断");
    expect(screen.queryByText("已保存")).toBeNull();

    // 下次操作成功后错误才消失（error 态不会自己超时清掉）
    putError = null;
    fireEvent.change(titleInput, { target: { value: "再改一次" } });
    await screen.findByText("已保存", undefined, { timeout: 4000 });
    expect(screen.queryByTestId("book-settings-save-error")).toBeNull();
  }, 15000);

  it("书籍层保存失败同样亮出失败信息", async () => {
    putError = new Error("服务不可用");
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    const intent = await screen.findByLabelText("作者意图");
    fireEvent.change(intent, { target: { value: "写一部长线布局的群像戏" } });

    const errorBadge = await screen.findByTestId("book-settings-save-error", undefined, { timeout: 4000 });
    expect(errorBadge.textContent).toContain("服务不可用");
  }, 15000);
});

describe("BookSettingsPanel 书籍层：作者意图可改，当前聚焦与本书规则只读", () => {
  function layersResponse() {
    return {
      bookDesign: { authorIntent: "原意图", currentFocus: "罗盘里的聚焦", volumeOutline: "第一卷：经纬导出" },
      bookRulesRaw: "主角必须隐忍",
      bookRules: [{ id: "rule-1", title: "人设锁定", content: "主角必须隐忍" }],
      notices: [],
      revisions: { authorIntent: "rev-intent" },
    };
  }

  it("当前聚焦与本书规则不在设置里重复陈列，也没有可编辑的输入框", async () => {
    fetchJson.mockImplementation(async (url: string) => (url.includes("/writing-layers") ? layersResponse() : { book: { title: "测试书" } }));
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    await screen.findByDisplayValue("原意图");
    expect(screen.queryByTestId("current-focus-summary")).toBeNull();
    expect(screen.queryByLabelText("当前聚焦")).toBeNull();
    expect(screen.queryByDisplayValue("罗盘里的聚焦")).toBeNull();
    expect(screen.queryByTestId("book-rules-summary")).toBeNull();
    expect(screen.queryByText("人设锁定")).toBeNull();
    expect(screen.queryByLabelText("书籍硬规则")).toBeNull();
    expect(screen.queryByDisplayValue("主角必须隐忍")).toBeNull();
  });

  it("设置不再重复挂创作罗盘 / 写作规则跳转按钮", async () => {
    fetchJson.mockImplementation(async (url: string) => (url.includes("/writing-layers") ? layersResponse() : { book: { title: "测试书" } }));
    const onOpenCompass = vi.fn();
    const onOpenBookRules = vi.fn();
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} onOpenCompass={onOpenCompass} onOpenBookRules={onOpenBookRules} />);

    await screen.findByDisplayValue("原意图");
    expect(screen.queryByRole("button", { name: "去创作罗盘修改" })).toBeNull();
    expect(screen.queryByRole("button", { name: "去写作规则修改" })).toBeNull();
    expect(onOpenCompass).not.toHaveBeenCalled();
    expect(onOpenBookRules).not.toHaveBeenCalled();
  });

  it("改作者意图时 PUT 只带 authorIntent 及其 revision，不带当前聚焦、规则或卷纲", async () => {
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") return { revisions: { authorIntent: "rev-intent-2" } };
      if (url.includes("/writing-layers")) return layersResponse();
      return { book: { title: "测试书" } };
    });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    fireEvent.change(await screen.findByDisplayValue("原意图"), { target: { value: "新意图" } });

    await waitFor(() => {
      expect(fetchJson.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(true);
    }, { timeout: 4000 });
    const put = fetchJson.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")!;
    expect(String(put[0])).toContain("/writing-layers");
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({
      bookDesign: { authorIntent: "新意图" },
      revisions: { authorIntent: "rev-intent" },
    });
  }, 15000);

  it("迁移留下的旧聚焦以提示显示，点「知道了」后收起并通知服务端", async () => {
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: true };
      if (url.includes("/writing-layers")) {
        return { ...layersResponse(), notices: [{ field: "currentFocus", message: "旧版设置里还有一份不同的当前聚焦。", legacyText: "旧聚焦正文" }] };
      }
      return { book: { title: "测试书" } };
    });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    const notice = await screen.findByTestId("writing-layers-notice-currentFocus");
    expect(notice.textContent).toContain("旧聚焦正文");
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("writing-layers-notice-currentFocus")).toBeNull());
    expect(fetchJson.mock.calls.some(([url, init]) => String(url).includes("/notices/currentFocus/dismiss") && (init as RequestInit | undefined)?.method === "POST")).toBe(true);
  });

  it("卷纲不在设置里重复陈列，仍由经纬唯一维护", async () => {
    fetchJson.mockImplementation(async (url: string) => (url.includes("/writing-layers") ? layersResponse() : { book: { title: "测试书" } }));
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    await screen.findByDisplayValue("原意图");
    expect(screen.queryByDisplayValue("第一卷：经纬导出")).toBeNull();
    expect(screen.queryByTestId("volume-outline-readonly")).toBeNull();
  });

  it("revision 冲突时提示作者重新载入，点按钮后重新读取", async () => {
    let layerReads = 0;
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const error = new Error("「作者意图」在你打开设置之后已经被别处改过") as Error & { code?: string };
        error.code = "WRITING_LAYER_REVISION_CONFLICT";
        throw error;
      }
      if (url.includes("/writing-layers")) { layerReads += 1; return layersResponse(); }
      return { book: { title: "测试书" } };
    });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    fireEvent.change(await screen.findByDisplayValue("原意图"), { target: { value: "我的改动" } });

    const banner = await screen.findByTestId("writing-layers-conflict", undefined, { timeout: 4000 });
    expect(banner.textContent).toContain("被别处改过");
    const before = layerReads;
    fireEvent.click(screen.getByRole("button", { name: "重新载入最新内容" }));
    await waitFor(() => expect(layerReads).toBe(before + 1));
    await waitFor(() => expect(screen.queryByTestId("writing-layers-conflict")).toBeNull());
  }, 15000);
});

describe("BookSettingsPanel 写作参数", () => {
  it("旧的节奏阈值大表与伏笔阈值字段不再出现", async () => {
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    await screen.findByPlaceholderText("输入书名");
    expect(document.querySelector('[data-settings-section="pacing-profile"]')).toBeNull();
    expect(screen.queryByTestId("foreshadow-threshold-field")).toBeNull();
  });

  it("book.json 没写每章字数时按 schema 默认 3000 显示", async () => {
    fetchJson.mockImplementation(async (url: string) => (url.includes("/writing-layers") ? {} : { book: { title: "测试书" } }));
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    const input = await screen.findByTestId("book-settings-chapter-word-count") as HTMLInputElement;
    expect(input.value).toBe("3000");
    expect(input.min).toBe("1000");
  });

  it("严格验收默认关；打开后说明拒存条件并只 PUT strictAcceptance", async () => {
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    const section = await screen.findByTestId("book-settings-strict-acceptance");
    const toggle = section.querySelector("[role=switch]") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(section.textContent).toContain("关闭时只给修改建议");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(section.textContent).toContain("触犯蓝图禁区");
    await waitFor(() => {
      expect(fetchJson.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(true);
    }, { timeout: 4000 });
    const put = fetchJson.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")!;
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ strictAcceptance: true });
  });

  it("没写到也拦、写前提示本卷目标默认关；连拨两个开关合并成一次 PUT，不丢前一项", async () => {
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    const unfulfilled = await screen.findByTestId("book-settings-block-unfulfilled");
    const volume = screen.getByTestId("book-settings-volume-goal-reminder");
    const unfulfilledToggle = unfulfilled.querySelector("[role=switch]") as HTMLButtonElement;
    const volumeToggle = volume.querySelector("[role=switch]") as HTMLButtonElement;
    expect(unfulfilledToggle.getAttribute("aria-checked")).toBe("false");
    expect(volumeToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(unfulfilledToggle);
    fireEvent.click(volumeToggle);
    expect(unfulfilled.textContent).toContain("没写到，新章不保存");
    expect(volume.textContent).toContain("这一卷要达成的目标");
    await waitFor(() => {
      expect(fetchJson.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(true);
    }, { timeout: 4000 });
    const puts = fetchJson.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String((puts[0]![1] as RequestInit).body))).toEqual({ blockUnfulfilledBlueprint: true, volumeGoalReminder: true });
  });

  it("每章字数低于 1000 时就地说明且不保存；改对后保存并派发写作进度事件", async () => {
    const progress = vi.fn();
    window.addEventListener(WRITING_PROGRESS_EVENT, progress);
    try {
      render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
      const input = await screen.findByTestId("book-settings-chapter-word-count");

      fireEvent.change(input, { target: { value: "800" } });
      expect(screen.getByTestId("book-settings-chapter-word-count-error").textContent).toContain("不少于 1,000");
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(fetchJson.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(false);

      fireEvent.change(input, { target: { value: "4000" } });
      expect(screen.queryByTestId("book-settings-chapter-word-count-error")).toBeNull();
      await waitFor(() => {
        expect(fetchJson.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(true);
      }, { timeout: 4000 });
      const put = fetchJson.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")!;
      expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ chapterWordCount: 4000 });
      await waitFor(() => expect(progress).toHaveBeenCalled());
      expect((progress.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({ reason: "book-settings", bookId: "book-1" });
    } finally {
      window.removeEventListener(WRITING_PROGRESS_EVENT, progress);
    }
  }, 15000);
});

describe("BookSettingsPanel 高级设置", () => {
  it("默认折叠，展开才挂载本书项目设置，收起或切书就卸载", async () => {
    const panel = (bookId: string) => (
      <BookSettingsPanel bookId={bookId} onBack={vi.fn()} projectSettingsSlot={<div data-testid="project-slot">{bookId}</div>} />
    );
    const view = render(panel("book-a"));
    const trigger = () => screen.getByRole("button", { name: "高级设置" });
    await screen.findByPlaceholderText("输入书名");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("project-slot")).toBeNull();
    fireEvent.click(trigger());
    expect(screen.getByRole("heading", { name: "书籍运行环境" })).toBeTruthy();
    expect(screen.getByTestId("project-slot").textContent).toBe("book-a");
    expect(screen.queryByRole("combobox", { name: "选择作品" })).toBeNull();
    fireEvent.click(trigger());
    expect(screen.queryByTestId("project-slot")).toBeNull();
    fireEvent.click(trigger());
    view.rerender(panel("book-b"));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("project-slot")).toBeNull();
    fireEvent.click(trigger());
    expect(screen.getByTestId("project-slot").textContent).toBe("book-b");
  });

  it("没有宿主原生项目设置时，不提供空入口或自行实现权限、钩子与工具开关", async () => {
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    await screen.findByPlaceholderText("输入书名");
    await screen.findByRole("radiogroup", { name: "本书节奏" });
    expect(screen.queryByRole("button", { name: "高级设置" })).toBeNull();
    expect(screen.queryByTestId("runtime-project-settings-mount")).toBeNull();
    const text = document.body.textContent ?? "";
    for (const term of ["MCP", "钩子", "工具与权限", "SKILL.md", "常驻", "写前召回包", "ToolSearch", "StartPipeline"]) {
      expect(text).not.toContain(term);
    }
  });
});

describe("BookSettingsPanel 本书节奏", () => {
  function mockPacing(options: {
    readonly initial: string;
    readonly onPut?: (preset: string) => unknown;
    readonly reads?: string[];
  }) {
    let current = options.initial;
    let hasInactiveCustomPacing = false;
    const reads = options.reads ?? [];
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/pacing-preset") && init?.method === "PUT") {
        const { preset } = JSON.parse(String(init.body)) as { preset: string };
        const result = options.onPut ? options.onPut(preset) : undefined;
        if (result instanceof Error) throw result;
        hasInactiveCustomPacing = preset !== "custom" && (current === "custom" || hasInactiveCustomPacing);
        current = preset;
        return { ok: true, pacingPreset: current, hasInactiveCustomPacing, items: [] };
      }
      if (url.endsWith("/pacing-profile")) {
        reads.push(current);
        return { ok: true, pacingPreset: current, hasInactiveCustomPacing, items: [] };
      }
      if (url.includes("/writing-layers")) return {};
      return { book: { title: "测试书", chapterWordCount: 3000 } };
    });
    return { setCurrent: (next: string) => { current = next; }, reads };
  }

  it("三个有名字的档位各带一句大白话说明，不显示任何章数 / 字数阈值", async () => {
    mockPacing({ initial: "standard" });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);

    const group = await screen.findByRole("radiogroup", { name: "本书节奏" });
    await waitFor(() => expect((screen.getByRole("radio", { name: /^标准/ }) as HTMLInputElement).checked).toBe(true));
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(screen.getByRole("radio", { name: /^快节奏爽文/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^慢热长线/ })).toBeTruthy();
    expect(group.textContent).toContain("拿不准就选它");
    const section = document.querySelector('[data-settings-section="pacing"]');
    expect(section?.textContent ?? "").not.toMatch(/\d/);
    expect(screen.queryByTestId("book-pacing-option-custom")).toBeNull();
  });

  it("选中即保存：PUT 只带档位名，显示「已保存」并通知其他面板重读", async () => {
    mockPacing({ initial: "standard" });
    const progress = vi.fn();
    window.addEventListener(WRITING_PROGRESS_EVENT, progress);
    try {
      render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
      const brisk = await screen.findByRole("radio", { name: /^快节奏爽文/ });
      await waitFor(() => expect((screen.getByRole("radio", { name: /^标准/ }) as HTMLInputElement).checked).toBe(true));

      fireEvent.click(brisk);

      await waitFor(() => expect(screen.getByTestId("book-pacing-status").textContent).toContain("已保存"));
      const put = fetchJson.mock.calls.find(([url, init]) => String(url).endsWith("/pacing-preset") && (init as RequestInit | undefined)?.method === "PUT")!;
      expect(put[0]).toBe("/api/books/book-1/pacing-preset");
      expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ preset: "brisk" });
      expect((brisk as HTMLInputElement).checked).toBe(true);
      const pacingEvent = progress.mock.calls.map(([event]) => (event as CustomEvent).detail).find((detail) => detail.reason === "book-pacing");
      expect(pacingEvent).toMatchObject({ bookId: "book-1" });
      expect(pacingEvent.scopes).toContain("hooks");
    } finally {
      window.removeEventListener(WRITING_PROGRESS_EVENT, progress);
    }
  });

  it("旧自定义停用后清楚标示实际生效档位，刷新和多次切档后仍可恢复", async () => {
    mockPacing({ initial: "custom" });
    const settings = render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    const customLabel = await screen.findByTestId("book-pacing-option-custom");
    expect(customLabel.textContent).toContain("正在生效");
    expect(customLabel.textContent).toContain("暂时停用并保留");
    expect((screen.getByRole("radio", { name: /^自定义/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /^慢热长线/ }));
    await waitFor(() => expect(customLabel.textContent).toContain("当前不生效"));
    expect((screen.getByRole("radio", { name: /^慢热长线/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: /^自定义/ }) as HTMLInputElement).checked).toBe(false);

    settings.unmount();
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    const custom = await screen.findByRole<HTMLInputElement>("radio", { name: /^自定义/ });
    expect(custom.checked).toBe(false);
    expect(custom.disabled).toBe(false);

    fireEvent.click(screen.getByRole("radio", { name: /^快节奏爽文/ }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /^快节奏爽文/ }) as HTMLInputElement).checked).toBe(true));
    fireEvent.click(custom);
    await waitFor(() => expect(custom.checked).toBe(true));
    expect(screen.getByTestId("book-pacing-option-custom").textContent).toContain("正在生效");
    const puts = fetchJson.mock.calls.filter(([url, init]) => String(url).endsWith("/pacing-preset") && (init as RequestInit | undefined)?.method === "PUT");
    expect(puts.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toEqual([
      { preset: "slow-burn" }, { preset: "brisk" }, { preset: "custom" },
    ]);
  });

  it("保存失败时退回原档位并说明原因", async () => {
    mockPacing({ initial: "standard", onPut: () => new Error("book.json 读不出来") });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    await waitFor(() => expect((screen.getByRole("radio", { name: /^标准/ }) as HTMLInputElement).checked).toBe(true));

    fireEvent.click(screen.getByRole("radio", { name: /^快节奏爽文/ }));

    expect((await screen.findByTestId("book-pacing-error")).textContent).toContain("book.json 读不出来");
    expect((screen.getByRole("radio", { name: /^标准/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: /^快节奏爽文/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("叙述者改了档位（设置范围的写作进度事件）后就地重读", async () => {
    const pacing = mockPacing({ initial: "standard" });
    render(<BookSettingsPanel bookId="book-1" onBack={vi.fn()} />);
    await waitFor(() => expect((screen.getByRole("radio", { name: /^标准/ }) as HTMLInputElement).checked).toBe(true));

    pacing.setCurrent("slow-burn");
    window.dispatchEvent(new CustomEvent(WRITING_PROGRESS_EVENT, { detail: { reason: "narrator-tool", bookId: "book-1", scopes: ["settings"], toolName: "writing.method" } }));

    await waitFor(() => expect((screen.getByRole("radio", { name: /^慢热长线/ }) as HTMLInputElement).checked).toBe(true));
  });
});
