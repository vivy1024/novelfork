import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emitDeepLinkFocus, scrollAndFlash, takePendingDeepLinkFocus } from "./deep-link-focus";

vi.mock("./deep-link-focus", async (original) => ({
  ...await original<typeof import("./deep-link-focus")>(),
  scrollAndFlash: vi.fn(),
}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 伏笔中心统计口径测试：「已逾期」与「临近回收（留意期）」必须分开计数，
 * 不能全算成超期红字（与 engine/narrative-taxonomy/foreshadow-debts.ts 的 urgency 三分一致）。
 */

const fetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJson(...args),
}));

import { ForeshadowCenterPanel } from "./ForeshadowCenterPanel";

interface DebtLike {
  readonly id: string;
  readonly title: string;
  readonly entryId: string;
  readonly plantedChapter?: number;
  readonly status: string;
  readonly chaptersPending?: number;
  readonly urgency: "ok" | "watch" | "overdue";
  readonly reason: string;
}

function debt(entryId: string, urgency: DebtLike["urgency"], plantedChapter = 1): DebtLike {
  return {
    id: `debt:${entryId}`,
    title: `伏笔-${entryId}`,
    entryId,
    plantedChapter,
    status: urgency === "ok" && plantedChapter === 99 ? "paid_off" : "planted",
    chaptersPending: 8,
    urgency,
    reason: "测试理由",
  };
}

function structurePayload(foreshadows: readonly DebtLike[]) {
  return {
    ok: true,
    bookId: "book-1",
    currentChapter: 20,
    volumes: [],
    chapters: [],
    scenes: [],
    storylines: [],
    mounts: [],
    foreshadows,
    foreshadowThresholds: { watchChapters: 4, overdueChapters: 10, dueWindowChapters: 2 },
    entities: [],
  };
}

async function renderPanel(foreshadows: readonly DebtLike[]) {
  const payload = structurePayload(foreshadows);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/narrative-structure")) {
        return {
          ok: true,
          status: 200,
          json: async () => payload,
        } as unknown as Response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  render(<ForeshadowCenterPanel bookId="book-1" currentChapter={20} onPrefillNarrator={vi.fn()} />);
  await waitFor(() => expect(screen.getByTestId("foreshadow-center")).toBeTruthy(), { timeout: 3000 });
}

beforeEach(() => {
  fetchJson.mockReset().mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ForeshadowCenterPanel 统计口径", () => {
  it("没有伏笔时仅引导去右侧对话，不提供梳理按钮", async () => {
    await renderPanel([]);
    expect(await screen.findByText(/可以在右侧对话里让叙述者梳理伏笔/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /梳理伏笔/ })).toBeNull();
  });
  it("「已逾期」只数 urgency=overdue，临近回收（watch）单独计数不混入超期", async () => {
    await renderPanel([
      debt("overdue-1", "overdue"),
      debt("watch-1", "watch"),
      debt("watch-2", "watch"),
      debt("ok-1", "ok"),
    ]);

    expect(screen.getByRole("tab", { name: /^已逾期 1$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^临近回收 2$/ })).toBeTruthy();
    // 待回收 = 非已回收全部（overdue + watch + ok = 4）
    expect(screen.getByRole("tab", { name: /^待回收 4$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^全部 4$/ })).toBeTruthy();
  });

  it("已回收伏笔不计入逾期与临近", async () => {
    const paid: DebtLike = {
      id: "debt:paid-1",
      title: "已回收伏笔",
      entryId: "paid-1",
      plantedChapter: 1,
      status: "paid_off",
      urgency: "ok",
      reason: "已在第 5 章回收",
    };
    await renderPanel([paid, debt("overdue-1", "overdue")]);

    expect(screen.getByRole("tab", { name: /^已逾期 1$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^临近回收 0$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^已回收 1$/ })).toBeTruthy();
  });

  it("急迫度徽章「已逾期」与「临近回收」分行展示，措辞区分", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch")]);

    // 列表行徽章：overdue 显示「已逾期」红字，watch 显示「临近回收」琥珀
    const overdueRow = screen.getByTestId("foreshadow-row-overdue-1");
    expect(overdueRow.textContent).toContain("已逾期");
    expect(overdueRow.textContent).not.toContain("临近回收");
    const watchRow = screen.getByTestId("foreshadow-row-watch-1");
    expect(watchRow.textContent).toContain("临近回收");
  });

  it("「已逾期」筛选只列 overdue 伏笔，不含留意期的 watch", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch"), debt("ok-1", "ok")]);

    const overdueTab = screen.getByRole("tab", { name: /^已逾期 1$/ });
    overdueTab.click();

    await waitFor(() => {
      expect(screen.queryByTestId("foreshadow-row-overdue-1")).toBeTruthy();
      expect(screen.queryByTestId("foreshadow-row-watch-1")).toBeNull();
      expect(screen.queryByTestId("foreshadow-row-ok-1")).toBeNull();
    });
  });

  it("「临近回收」筛选只列 watch 伏笔", async () => {
    await renderPanel([debt("overdue-1", "overdue"), debt("watch-1", "watch"), debt("ok-1", "ok")]);

    screen.getByRole("tab", { name: /^临近回收 1$/ }).click();

    await waitFor(() => {
      expect(screen.queryByTestId("foreshadow-row-watch-1")).toBeTruthy();
      expect(screen.queryByTestId("foreshadow-row-overdue-1")).toBeNull();
    });
  });

  it("P3 · 选中伏笔对照埋设/推进/回收与原文，记忆事件不自动改回收状态，仅真实绑定显示人物与地图定位，AI商量显式触发", async () => {
    const hookItem: DebtLike = {
      id: "debt:hook-bridge",
      title: "七号桥墩暗纹铭牌",
      entryId: "hook-bridge",
      plantedChapter: 2,
      status: "planted",
      chaptersPending: 6,
      urgency: "watch",
      reason: "距约定回收还有 2 章",
    };
    const payload = structurePayload([hookItem]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/narrative-structure")) {
          return { ok: true, status: 200, json: async () => payload } as unknown as Response;
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    fetchJson.mockImplementation(async (url: string) => {
      if (url.includes("/jingwei/entries/hook-bridge")) {
        return {
          entry: {
            id: "hook-bridge",
            title: "七号桥墩暗纹铭牌",
            category: "foreshadowing",
            status: "planted",
            fields: {
              plantedChapter: 2,
              description: "桥墩水线以下嵌着旧时代潮汐署铜牌。",
              triggerCondition: "潮位退至负二米",
              payoffConstraint: "必须由陆沉亲手拓印铜牌编号",
              targetRange: "10-12",
              // 触发词含未绑定的人名「路人甲」与地名「未绑定野渡」，前端绝不能据此猜出按钮
              triggerKeywords: ["路人甲", "未绑定野渡"],
            },
            relatedEntryIds: ["char-passerby"],
          },
        };
      }
      if (url === "/api/books/book-1/narrative-structure/foreshadowing/hook-bridge/evidence?includeLinks=1") {
        return {
          ok: true, bookId: "book-1", entryId: "hook-bridge", chapter: null,
          evidence: [
            { source: "jingwei", stage: "planted", chapterNumber: 2, chapterAvailable: true, quote: "水线退去一瞬，七号墩背面露出一角青锈铜牌。" },
            { source: "event", stage: "progressed", chapterNumber: 5, chapterAvailable: true, eventId: "ev-prog", quote: "老周认出那串字头属于旧潮汐署。" },
            { source: "event", stage: "resolved", chapterNumber: 8, chapterAvailable: true, eventId: "ev-payoff-hint", quote: "拓片上的编号终于对上了封存档案。" },
          ],
          relatedEntries: [
            { category: "characters", entryId: "char-lu", title: "陆沉" },
            { category: "locations", entryId: "loc-bridge", title: "跨海断桥" },
            { category: "locations", entryId: "loc-unplaced", title: "未落位孤岛" },
          ],
        };
      }
      if (url.endsWith("/world-map")) {
        return {
          map: {
            locations: [
              { id: "map-bridge", name: "跨海断桥", jingweiEntryId: "loc-bridge", placement: { mapId: "map-root" } },
              // loc-unplaced 未落位（无 placement），不应给地图定位按钮
              { id: "map-unplaced", name: "未落位孤岛", jingweiEntryId: "loc-unplaced" },
            ],
          },
        };
      }
      return {};
    });

    const onOpenChapter = vi.fn();
    const onOpenEntityDetail = vi.fn();
    const onOpenWorldMap = vi.fn();
    const onPrefillNarrator = vi.fn();

    const loreEntries = [
      {
        id: "jingwei-entry:char-lu",
        kind: "jingwei-entry" as const,
        title: "陆沉",
        capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
        metadata: { entryId: "char-lu", category: "characters" },
      },
      {
        id: "jingwei-entry:loc-bridge",
        kind: "jingwei-entry" as const,
        title: "跨海断桥",
        capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
        metadata: { entryId: "loc-bridge", category: "locations" },
      },
      {
        id: "jingwei-entry:loc-unplaced",
        kind: "jingwei-entry" as const,
        title: "未落位孤岛",
        capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
        metadata: { entryId: "loc-unplaced", category: "locations" },
      },
      {
        id: "jingwei-entry:char-passerby",
        kind: "jingwei-entry" as const,
        title: "路人甲",
        capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false },
        metadata: { entryId: "char-passerby", category: "characters" },
      },
    ];

    render(
      <ForeshadowCenterPanel
        bookId="book-1"
        currentChapter={8}
        loreEntries={loreEntries}
        onOpenChapter={onOpenChapter}
        onOpenEntityDetail={onOpenEntityDetail}
        onOpenWorldMap={onOpenWorldMap}
        onPrefillNarrator={onPrefillNarrator}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("foreshadow-center")).toBeTruthy());
    fireEvent.click(screen.getByTestId("foreshadow-select-hook-bridge"));

    expect(await screen.findByTestId("foreshadow-payoff-manual-guard")).toBeTruthy();
    expect(fetchJson.mock.calls.some(([url]) => url.includes("/narrative-memory/graph"))).toBe(false);
    expect(screen.getByTestId("foreshadow-stage-planted").textContent).toContain("潮汐署铜牌");
    expect(screen.getByTestId("foreshadow-stage-progress").textContent).toContain("老周认出那串字头");
    // 记忆里有 hook_resolved 但经纬权威源仍是 planted：只作佐证并提示需手动确认，绝不自动改成已回收
    expect(screen.getByTestId("foreshadow-payoff-manual-guard")).toBeTruthy();
    expect(screen.getByTestId("foreshadow-stage-payoff").textContent).toContain("权威状态：待回收");

    // 点击阶段原句回看正文（带 quote）
    fireEvent.click(screen.getByTestId("foreshadow-jump-quote-ev-prog"));
    expect(onOpenChapter).toHaveBeenCalledWith(5, "老周认出那串字头属于旧潮汐署。");

    // 仅正式接口返回的 relatedEntries 参与导航，忽略经纬静态关联及触发词。
    fireEvent.click(screen.getByTestId("foreshadow-related-char-char-lu"));
    expect(onOpenEntityDetail).toHaveBeenCalledWith("陆沉", "char-lu");
    expect(screen.queryByTestId("foreshadow-related-char-char-passerby")).toBeNull();

    fireEvent.click(await screen.findByTestId("foreshadow-locate-map-loc-bridge"));
    expect(onOpenWorldMap).toHaveBeenCalledWith("loc-bridge");
    expect(screen.queryByTestId("foreshadow-locate-map-loc-unplaced")).toBeNull();

    // 仅预填构思请求，不改回收状态，也不提示已发送。
    fireEvent.click(screen.getByTestId("foreshadow-ask-narrator-hook-bridge"));
    expect(onPrefillNarrator).toHaveBeenCalledTimes(1);
    expect(onPrefillNarrator).toHaveBeenCalledWith(expect.stringContaining("不要自动修改伏笔回收状态"));
    expect(screen.queryByText(/已把伏笔构思请求/)).toBeNull();
  });
});

const path = "/api/books/book-1/narrative-structure/foreshadowing/hook/evidence";
const empty = { ok: true, bookId: "book-1", entryId: "hook", chapter: null, evidence: [], relatedEntries: [] };
const original = { source: "jingwei", stage: "planted", chapterNumber: 2, chapterAvailable: true, quote: "第一个印记" };

function deferred() {
  let resolve!: (data: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("伏笔证据与定位", () => {
  beforeEach(() => {
    vi.mocked(scrollAndFlash).mockClear();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const bookId = url.split("/")[3];
      const data = structurePayload([debt("hook", "watch", 2), debt("other", "ok"), debt("paid", "ok", 99)]);
      return { ok: true, json: async () => ({ ...data, bookId }) };
    }));
  });
  afterEach(() => { takePendingDeepLinkFocus("foreshadow"); });

  it("只有 chapterAvailable 为 true 才能跳转，无引句只传章号，普通出处不计入阶段", async () => {
    const onOpenChapter = vi.fn();
    fetchJson.mockImplementation(async (url: string) => url !== path ? {} : {
      ...empty,
      evidence: [
        { ...original, chapterAvailable: false, quote: "已失效的原文" },
        { source: "event", eventId: "missing", chapterNumber: 3, stage: "triggered" },
        { source: "jingwei", chapterNumber: 4, stage: "reference", chapterAvailable: true },
      ],
    });
    render(<ForeshadowCenterPanel bookId="book-1" onOpenChapter={onOpenChapter} />);
    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    const refs = await screen.findByTestId("foreshadow-references");
    expect(refs.textContent).toContain("经纬 · 出处 · 第 4 章");
    expect(screen.getByTestId("foreshadow-stage-progress").textContent).toContain("记忆佐证 · 触发 · 第 3 章");
    expect(screen.getByTestId("foreshadow-stages-hook").textContent).not.toContain("第 4 章");
    expect(screen.queryByTestId("foreshadow-payoff-manual-guard")).toBeNull();
    expect(screen.queryByText(/已失效的原文/)).toBeNull();
    expect(screen.getAllByText("正文不可用")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /埋于第|跳到埋设章|第 [23] 章/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "跳到第 4 章" }));
    expect(onOpenChapter).toHaveBeenCalledWith(4);
  });

  it("全书切按章立即清空原句和关联，历史只用带时间依据的返回值，切章不回填迟到结果", async () => {
    const chapter = deferred();
    const later = deferred();
    const onOpenEntityDetail = vi.fn();
    const onOpenChapter = vi.fn();
    const onOpenWorldMap = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (url === `${path}?includeLinks=1`) return {
        ...empty, evidence: [original], relatedEntries: [{ entryId: "static", category: "characters", title: "全书人物" }],
      };
      if (url === `${path}?chapter=4&includeLinks=1`) return chapter.promise;
      if (url === `${path}?chapter=5&includeLinks=1`) return later.promise;
      if (url === `${path}?chapter=6&includeLinks=1`) return { ...empty, chapter: 6 };
      if (url.endsWith("/world-map")) return { map: { locations: [{ name: "未来地名", jingweiEntryId: "place", placement: { mapId: "root" } }] } };
      return { entry: { id: "hook", contentMd: "全书说明", relatedEntryIds: ["static"] } };
    });
    const panel = (currentChapter: number) => (
      <ForeshadowCenterPanel bookId="book-1" {...{ currentChapter, onOpenChapter, onOpenEntityDetail, onOpenWorldMap }} />
    );
    const { rerender } = render(panel(4));
    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    fireEvent.click(await screen.findByRole("button", { name: "查看第 2 章原文" }));
    expect(onOpenChapter).toHaveBeenCalledWith(2, "第一个印记");
    expect(screen.getByText("全书说明")).toBeTruthy();
    expect(screen.getByText("全书人物")).toBeTruthy();
    fireEvent.click(screen.getByTestId("foreshadow-scope-chapter"));
    expect(screen.queryByText(/第一个印记|全书人物|全书说明/)).toBeNull();
    expect(screen.queryByRole("button", { name: /查看第/ })).toBeNull();
    expect(screen.queryByTestId("foreshadow-evidence-empty")).toBeNull();
    chapter.resolve({
      ...empty, chapter: 4,
      evidence: [{ ...original, quote: "当时原句" }, { ...original, chapterNumber: 8, quote: "未来原句" }],
      relatedEntries: [{ category: "characters", entryId: "person", title: "未来人名" }, { category: "locations", entryId: "place" }],
    });
    expect(await screen.findByText(/当时原句/)).toBeTruthy();
    expect(await screen.findByTestId("foreshadow-locate-map-place")).toBeTruthy();
    expect(screen.queryByText(/未来|全书人物|全书说明/)).toBeNull();
    expect(screen.queryByTestId("foreshadow-related-char-static")).toBeNull();
    fireEvent.click(screen.getByTestId("foreshadow-related-char-person"));
    expect(onOpenEntityDetail).toHaveBeenCalledWith("关联人物 1", "person");
    rerender(panel(5));
    expect(screen.queryByText(/当时原句/)).toBeNull();
    rerender(panel(6));
    expect(await screen.findByTestId("foreshadow-evidence-empty")).toBeTruthy();
    await act(async () => later.resolve({ ...empty, chapter: 5, evidence: [original] }));
    expect(screen.queryByText(/第一个印记/)).toBeNull();
    fireEvent.click(screen.getByTestId("foreshadow-scope-book"));
    expect(await screen.findByText(/第一个印记/)).toBeTruthy();
  });

  it("证据失败不冒充空态，仍能看经纬说明与状态；重试后空证据不从埋设章补跳转", async () => {
    let failed = true;
    fetchJson.mockImplementation(async (url: string) => {
      if (url !== path) return { entry: { id: "hook", contentMd: "权威说明" } };
      if (failed) throw new Error("无法核验来源");
      return empty;
    });
    render(<ForeshadowCenterPanel bookId="book-1" onOpenChapter={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    expect((await screen.findByRole("alert")).textContent).toContain("无法核验来源");
    expect(screen.getByText("权威说明")).toBeTruthy();
    expect(screen.getByText("权威状态：待回收")).toBeTruthy();
    expect(screen.queryByTestId("foreshadow-evidence-empty")).toBeNull();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("foreshadow-evidence-empty")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /埋于第|跳到|查看第/ })).toBeNull();
  });

  it("按章请求误收到全书响应时拒绝整份数据，不展示标题、未定时关联或原句", async () => {
    fetchJson.mockImplementation(async (url: string) => url.endsWith("?chapter=4") ? {
      ...empty, evidence: [original], relatedEntries: [{ category: "characters", entryId: "static", title: "静态关联" }],
    } : empty);
    render(<ForeshadowCenterPanel bookId="book-1" currentChapter={4} onOpenEntityDetail={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    fireEvent.click(screen.getByTestId("foreshadow-scope-chapter"));
    expect((await screen.findByRole("alert")).textContent).toContain("范围不符");
    expect(screen.queryByText(/静态关联|第一个印记/)).toBeNull();
    expect(screen.queryByTestId("foreshadow-related-char-static")).toBeNull();
    expect(screen.queryByTestId("foreshadow-evidence-empty")).toBeNull();
  });

  it("换行、切书立即卸载上一份详情，迟到请求不能回填同 ID 伏笔", async () => {
    const late = deferred();
    fetchJson.mockImplementation(async (url: string) => {
      if (url === path) return { ...empty, evidence: [original] };
      if (url.includes("/book-1/") && url.endsWith("/other/evidence")) return late.promise;
      if (url.includes("/book-2/") && url.endsWith("/other/evidence")) return { ...empty, bookId: "book-2", entryId: "other" };
      return {};
    });
    const { rerender } = render(<ForeshadowCenterPanel bookId="book-1" />);
    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    expect(await screen.findByText(/第一个印记/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("foreshadow-select-other"));
    expect(screen.queryByText(/第一个印记/)).toBeNull();
    rerender(<ForeshadowCenterPanel bookId="book-2" />);
    expect(screen.queryByTestId("foreshadow-detail-other")).toBeNull();
    fireEvent.click(await screen.findByTestId("foreshadow-select-other"));
    expect(await screen.findByTestId("foreshadow-evidence-empty")).toBeTruthy();
    await act(async () => late.resolve({ ...empty, entryId: "other", evidence: [original] }));
    expect(screen.queryByText(/第一个印记/)).toBeNull();
  });

  it("聚焦支持已回收与重复定位，清掉搜索和已处理待办，兼容无书号请求", async () => {
    fetchJson.mockResolvedValue({ ...empty, entryId: "paid" });
    emitDeepLinkFocus({ type: "foreshadow", bookId: "book-1", entryId: "paid" });
    render(<ForeshadowCenterPanel bookId="book-1" />);
    expect(await screen.findByTestId("foreshadow-detail-paid")).toBeTruthy();
    await waitFor(() => expect(scrollAndFlash).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("搜索伏笔"), { target: { value: "无匹配" } });
    act(() => emitDeepLinkFocus({ type: "foreshadow", bookId: "book-1", entryId: "paid" }));
    expect(screen.getByTestId("foreshadow-detail-paid")).toBeTruthy();
    expect(takePendingDeepLinkFocus("foreshadow")).toBeNull();
    await waitFor(() => expect(scrollAndFlash).toHaveBeenCalledTimes(2));
    act(() => emitDeepLinkFocus({ type: "foreshadow", entryId: "paid" }));
    await waitFor(() => expect(scrollAndFlash).toHaveBeenCalledTimes(3));
    expect(scrollAndFlash).toHaveBeenLastCalledWith(screen.getByTestId("foreshadow-row-paid"));
  });

  it("拒绝跨书待办及实时焦点，切书前未落位的焦点也不能跟到新书", async () => {
    emitDeepLinkFocus({ type: "foreshadow", bookId: "book-2", entryId: "hook" });
    const { rerender } = render(<ForeshadowCenterPanel bookId="book-1" />);
    await screen.findByTestId("foreshadow-select-hook");
    expect(screen.queryByTestId("foreshadow-detail-hook")).toBeNull();
    act(() => emitDeepLinkFocus({ type: "foreshadow", bookId: "book-2", entryId: "hook" }));
    expect(screen.queryByTestId("foreshadow-detail-hook")).toBeNull();
    act(() => emitDeepLinkFocus({ type: "foreshadow", bookId: "book-1", entryId: "hook" }));
    rerender(<ForeshadowCenterPanel bookId="book-2" />);
    await screen.findByTestId("foreshadow-select-hook");
    expect(screen.queryByTestId("foreshadow-detail-hook")).toBeNull();
    expect(scrollAndFlash).not.toHaveBeenCalled();
  });

  it("通过 includeLinks=1 直连 relatedCharacterEntryIds 与 worldLocationId 跳转人物、地图与来源章节", async () => {
    const onOpenEntityDetail = vi.fn();
    const onOpenWorldMap = vi.fn();
    const onOpenChapter = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (url === `${path}?includeLinks=1`) {
        return {
          ...empty,
          evidence: [original],
          relatedEntries: [
            { entryId: "char-1", category: "characters", title: "顾砚" },
            { entryId: "loc-entry-1", category: "locations", title: "三号灯塔" },
          ],
          relatedCharacterEntryIds: ["char-1", "char-extra"],
          worldLocationId: "world-loc-tower-3",
        };
      }
      return { entry: { id: "hook", contentMd: "灯塔伏笔" } };
    });

    render(
      <ForeshadowCenterPanel
        bookId="book-1"
        onOpenChapter={onOpenChapter}
        onOpenEntityDetail={onOpenEntityDetail}
        onOpenWorldMap={onOpenWorldMap}
      />,
    );

    fireEvent.click(await screen.findByTestId("foreshadow-select-hook"));
    fireEvent.click(await screen.findByTestId("foreshadow-related-char-char-1"));
    expect(onOpenEntityDetail).toHaveBeenCalledWith("顾砚", "char-1");

    fireEvent.click(screen.getByTestId("foreshadow-related-char-char-extra"));
    expect(onOpenEntityDetail).toHaveBeenCalledWith(expect.stringContaining("关联人物"), "char-extra");

    // worldLocationId 唯一直达时无需再拉 /world-map 即可直接定位地图节点 ID
    fireEvent.click(screen.getByTestId("foreshadow-locate-map-loc-entry-1"));
    expect(onOpenWorldMap).toHaveBeenCalledWith("world-loc-tower-3");
    expect(fetchJson.mock.calls.some(([u]) => String(u).endsWith("/world-map"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "查看第 2 章原文" }));
    expect(onOpenChapter).toHaveBeenCalledWith(2, "第一个印记");
  });
});
