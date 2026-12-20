import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchJsonImpl: undefined as undefined | ((path: string, init?: RequestInit) => Promise<unknown>),
}));

vi.mock("@/hooks/use-api", () => ({
  ApiRequestError: class ApiRequestError extends Error {
    readonly status?: number;
    constructor(message: string, options?: { status?: number }) {
      super(message);
      this.name = "ApiRequestError";
      this.status = options?.status;
    }
  },
  fetchJson: (path: string, init?: RequestInit) => {
    if (!apiMock.fetchJsonImpl) return Promise.reject(new Error(`unexpected fetchJson: ${path}`));
    return apiMock.fetchJsonImpl(path, init);
  },
}));

// 详情编辑器是独立复杂组件，这里替身渲染：暴露返回栈联动的 onNavigateToEntry 按钮
vi.mock("./JingweiEntryEditor", () => ({
  JingweiEntryEditor: ({ entry, onNavigateToEntry }: {
    entry: { id: string; title: string };
    onNavigateToEntry?: (entryId: string) => void;
  }) => (
    <div data-testid="jingwei-entry-editor" data-entry-id={entry.id}>
      {entry.title}
      <button type="button" data-testid="mock-navigate-related" onClick={() => onNavigateToEntry?.("related-1")}>
        跳关联条目
      </button>
    </div>
  ),
}));

import { LoreCompanion, type LoreCardOpenRequest } from "./LoreCompanion";
import type { WorkbenchResourceNode } from "./useWorkbenchResources";

function makeNode(id: string, title: string, category: string, extras: Record<string, unknown> = {}): WorkbenchResourceNode {
  return {
    id,
    kind: "jingwei-entry",
    title,
    capabilities: { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: true },
    metadata: { category, ...extras },
  };
}

const NODES: WorkbenchResourceNode[] = [
  makeNode("jingwei-entry:char-han", "韩立", "characters", { aliases: ["厉师兄"], fields: { roleType: "主角" } }),
  makeNode("jingwei-entry:loc-yao", "药园", "locations"),
  makeNode("jingwei-entry:prop-jian", "青元剑诀", "props"),
  makeNode("jingwei-entry:set-jingjie", "修炼境界体系", "power-system"),
  makeNode("jingwei-entry:related-1", "墨大夫", "characters"),
];

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  // fetchJson：事实空表；详情按条目 id 返回该条目
  apiMock.fetchJsonImpl = (path) => {
    if (path.includes("/narrative-memory/facts")) return Promise.resolve({ items: [] });
    if (path.includes("/narrative-memory/kernels")) return Promise.resolve({ kernels: [] });
    const detailMatch = /\/jingwei\/entries\/([^/?]+)$/.exec(path);
    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1]);
      const node = NODES.find((item) => item.id === `jingwei-entry:${id}`);
      return Promise.resolve({ entry: { id, title: node?.title ?? id, contentMd: "详情正文" } });
    }
    return Promise.reject(new Error(`unexpected fetchJson: ${path}`));
  };
  // 裸 fetch：叙事结构 / 节奏档案
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/narrative-structure")) return response({ ok: true, entities: [], currentChapter: 10 });
    if (url.includes("/pacing-profile")) return response({}, 404);
    return response({}, 404);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderCompanion(props: Partial<Parameters<typeof LoreCompanion>[0]> = {}) {
  render(
    <LoreCompanion
      bookId="book-1"
      nodes={NODES}
      onSaveEntry={async () => undefined}
      {...props}
    />,
  );
  await screen.findByTestId("lore-card-list");
}

describe("LoreCompanion 分类筛选与搜索", () => {
  it("分类筛选：人物/地点/势力·物品/设定各自只出对应分类", async () => {
    await renderCompanion();

    fireEvent.click(screen.getByTestId("lore-filter-characters"));
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.getByTestId("lore-card-墨大夫")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();
    expect(screen.queryByTestId("lore-card-青元剑诀")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-locations"));
    expect(screen.getByTestId("lore-card-药园")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-韩立")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-factions-items"));
    expect(screen.getByTestId("lore-card-青元剑诀")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-settings"));
    expect(screen.getByTestId("lore-card-修炼境界体系")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-青元剑诀")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-filter-all"));
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.getByTestId("lore-card-药园")).toBeTruthy();
    expect(screen.getByTestId("lore-card-青元剑诀")).toBeTruthy();
    expect(screen.getByTestId("lore-card-修炼境界体系")).toBeTruthy();
  });

  it("搜索按名字与别名命中，前后空格不影响", async () => {
    await renderCompanion();

    const box = screen.getByLabelText("搜索设定");
    fireEvent.change(box, { target: { value: "厉师兄" } });
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-药园")).toBeNull();

    fireEvent.change(box, { target: { value: "  韩  " } });
    expect(screen.getByTestId("lore-card-韩立")).toBeTruthy();
    expect(screen.queryByTestId("lore-card-墨大夫")).toBeNull();

    fireEvent.change(box, { target: { value: "不存在的东西" } });
    expect(screen.getByText("没有命中的设定卡。")).toBeTruthy();
  });
});

describe("LoreCompanion 详情与浏览返回栈", () => {
  it("点卡片就地打开详情，返回键回列表", async () => {
    await renderCompanion();

    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    const editor = await screen.findByTestId("jingwei-entry-editor");
    expect(editor.dataset.entryId).toBe("char-han");
    expect(screen.getByTestId("lore-detail-back").textContent).toContain("返回");

    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => expect(screen.queryByTestId("jingwei-entry-editor")).toBeNull());
    expect(screen.getByTestId("lore-card-list")).toBeTruthy();
  });

  it("A→B 后返回键显示「← 返回 A」并回到 A 的详情", async () => {
    await renderCompanion();

    // A = 韩立
    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    await screen.findByTestId("jingwei-entry-editor");

    // 详情内跳到关联条目 B = 墨大夫
    fireEvent.click(screen.getByTestId("mock-navigate-related"));
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("related-1");
    });
    expect(screen.getByTestId("lore-detail-back").textContent).toContain("返回 韩立");

    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("char-han");
    });

    // 再返回就回列表
    fireEvent.click(screen.getByTestId("lore-detail-back"));
    await waitFor(() => expect(screen.queryByTestId("jingwei-entry-editor")).toBeNull());
  });

  it("StrictMode 初挂载保留 openCardRequest，返回后同一条目的新序号仍可打开", async () => {
    const companion = (seq: number) => (
      <StrictMode>
        <LoreCompanion bookId="book-1" nodes={NODES} onSaveEntry={vi.fn()} openCardRequest={{ entryId: "char-han", seq }} />
      </StrictMode>
    );
    const { rerender } = render(companion(1));
    expect((await screen.findByTestId("jingwei-entry-editor")).dataset.entryId).toBe("char-han");
    fireEvent.click(screen.getByTestId("lore-detail-back"));
    rerender(companion(1));
    expect(screen.queryByTestId("lore-detail-pane")).toBeNull();
    rerender(companion(2));
    expect((await screen.findByTestId("jingwei-entry-editor")).dataset.entryId).toBe("char-han");
  });

  it("openCardRequest 按 entryId 或别名打开指定卡", async () => {
    const onSave = vi.fn(async () => undefined);
    const request: LoreCardOpenRequest = { name: "厉师兄", seq: 1 };
    render(
      <LoreCompanion bookId="book-1" nodes={NODES} onSaveEntry={onSave} openCardRequest={request} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("jingwei-entry-editor").dataset.entryId).toBe("char-han");
    });
  });
});

const characterId = "ent:book-1:char-han";

async function openKnowledge(
  respond: (url: URL) => unknown,
  { currentChapter, ids = [characterId], mapFailure = false }: { currentChapter?: number; ids?: string[]; mapFailure?: boolean } = {},
) {
  const queries: URL[] = [];
  const fallback = apiMock.fetchJsonImpl!;
  apiMock.fetchJsonImpl = async (path) => {
    if (path.includes("/narrative-memory/knowledge?") || path.includes("/world-map/projection?")) {
      const url = new URL(path, "https://example.test");
      queries.push(url);
      return respond(url);
    }
    if (path.includes("/jingwei/entries/char-han")) {
      return { entry: { id: "char-han", title: "韩立", category: "characters", contentMd: "作者全书设定" } };
    }
    return fallback(path);
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.includes("/narrative-structure")) return response({
      ok: true, currentChapter: 8,
      entities: ids.map((id) => ({ id, canonicalName: "韩立", entryId: "char-han", entityType: "character" })),
    });
    if (path.includes("/world-map") && !mapFailure) return response({
      ok: true,
      map: { locations: [{ id: "place", name: "密室", placement: { mapId: "root" } }] },
      projection: { characterPositions: [{ entityId: characterId, locationId: "place", locationName: "密室" }] },
    });
    return response({}, 500);
  }));
  const onOpenChapter = vi.fn();
  const onSendToNarrator = vi.fn();
  await renderCompanion({ ...(currentChapter === undefined ? {} : { currentChapter }), onOpenChapter, onOpenWorldMap: vi.fn(), onSendToNarrator });
  fireEvent.click(screen.getByTestId("lore-card-韩立"));
  await screen.findByTestId("character-readable-summary");
  fireEvent.click(screen.getByTestId("dossier-tab-knowledge"));
  return { queries, onOpenChapter, onSendToNarrator };
}

function changeChapter(value: string) {
  fireEvent.change(screen.getByTestId("dossier-chapter-input"), { target: { value } });
}

describe("P2 · 人物记忆三分区、按章投影纪律、显式地图绑定与切书防串", () => {
  it("作者只按核验的来源章跳转，不把获知章、证据或不可用引句当原文", async () => {
    const fact = { chapter: 8, subject: "甲", predicate: "见到", object: "乙", evidence: "摘要并非原句" };
    const { onOpenChapter, queries } = await openKnowledge((url) => url.pathname.endsWith("/knowledge") ? {
      status: "ok",
      knows: [
        { ...fact, factId: "valid", chapterAvailable: true, sourceChapter: 3 },
        { ...fact, factId: "missing", chapterAvailable: true, quote: "不应出现" },
        { ...fact, factId: "fraction", chapterAvailable: true, sourceChapter: 1.5, quote: "不应出现" },
        { ...fact, factId: "false", chapterAvailable: false, sourceChapter: 3, quote: "不应出现" },
        { ...fact, factId: "absent", sourceChapter: 3, quote: "不应出现" },
      ],
      unaware: [{ ...fact, factId: "reminder", sourceChapter: 2, chapterAvailable: true, quote: "借灯相认。" }],
    } : { projection: null });
    const list = await screen.findByTestId("dossier-knows-list");
    expect(queries.find((q) => q.pathname.endsWith("/knowledge"))?.searchParams.toString()).toBe("perspective=author&entryId=char-han");
    expect(list.querySelectorAll("button")).toHaveLength(1);
    expect(list.textContent).not.toContain("不应出现");
    fireEvent.click(screen.getByTestId("knows-jump-source-valid"));
    expect(onOpenChapter).toHaveBeenCalledWith(3, undefined);
    fireEvent.click(screen.getByTestId("unaware-jump-source-reminder"));
    expect(onOpenChapter).toHaveBeenLastCalledWith(2, "借灯相认。");
  });

  it("角色投影只接受正整数，空章和无效输入不降级；空间加载失败可独立重试", async () => {
    let fail = true;
    const { queries, onOpenChapter, onSendToNarrator } = await openKnowledge(({ searchParams }) => {
      if (searchParams.get("observer") === "character") {
        if (fail) throw new Error("地图失败");
        return { projection: null };
      }
      if (searchParams.has("observer")) return { projection: null };
      const pov = searchParams.get("perspective") === "pov";
      return {
        status: "ok", perspective: pov ? "pov" : "author", chapter: Number(searchParams.get("chapter")),
        knows: [{ factId: "k", chapter: 1, subject: "韩立", predicate: "知道", object: pov ? "可见事实" : "作者秘密",
          sourceChapter: 1, chapterAvailable: true, quote: "私密原句", evidence: "作者注释" }],
        unaware: [{ factId: "u", chapter: 1, object: "未揭露事实" }],
      };
    });
    await screen.findByTestId("lore-locate-on-map");
    await screen.findByTestId("dossier-unaware-list");
    const pov = screen.getByTestId("dossier-perspective-pov") as HTMLButtonElement;
    expect(pov.disabled).toBe(true);
    const initial = queries.length;
    for (const value of ["0", "-1", "1.5", "1e2", "9007199254740992"]) {
      changeChapter(value);
      expect(screen.getByTestId("dossier-chapter-error")).toBeTruthy();
      expect(screen.queryByTestId("dossier-knows-list")).toBeNull();
      expect(pov.disabled).toBe(true);
    }
    expect(queries).toHaveLength(initial);
    changeChapter("4");
    await screen.findByTestId("dossier-unaware-list");
    fireEvent.click(pov);
    expect(screen.queryByTestId("dossier-knows-list")).toBeNull();
    expect(screen.queryByTestId("character-readable-summary")).toBeNull();
    expect(screen.queryByTestId("lore-locate-on-map")).toBeNull();
    const error = await screen.findByTestId("knowledge-beliefs-error");
    expect(screen.queryByTestId("knowledge-beliefs-empty")).toBeNull();
    expect(screen.getByTestId("dossier-knows-list").textContent).toContain("可见事实");
    expect(screen.getByTestId("character-memory-dossier").textContent).not.toMatch(/作者全书设定|作者秘密|私密原句|作者注释|未揭露事实|尚未得知|看全书至今/);
    expect(screen.queryByTestId("knows-jump-source-k")).toBeNull();
    expect(queries.slice(-2).map((q) => Object.fromEntries(q.searchParams))).toEqual([
      { perspective: "pov", entryId: "char-han", chapter: "4" },
      { observer: "character", pov: characterId, asOfChapter: "4" },
    ]);
    fail = false;
    fireEvent.click(error.querySelector("button")!);
    await screen.findByTestId("knowledge-beliefs-empty");
    const beforeClear = queries.length;
    changeChapter("");
    expect(screen.queryByTestId("dossier-knows-list")).toBeNull();
    expect(screen.getByTestId("dossier-chapter-error")).toBeTruthy();
    expect(queries).toHaveLength(beforeClear);
    expect(onOpenChapter).not.toHaveBeenCalled();
    expect(onSendToNarrator).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("dossier-perspective-author"));
    await screen.findByTestId("dossier-unaware-list");
    expect(screen.getByTestId("lore-locate-on-map")).toBeTruthy();
  });

  it("认知对象只按当前投影中的明确 ID 展示地点、路线或两端名称，不借用作者地图", async () => {
    await openKnowledge(({ searchParams }) => {
      if (searchParams.has("perspective")) return {
        status: "empty", perspective: searchParams.get("perspective"), chapter: 4, knows: [],
        explanation: { whatHappened: "暂无知情账记录", whyItMatters: "仅有空间认知", suggestedAction: "核对地图" },
      };
      const author = searchParams.get("observer") === "author";
      return { projection: {
        map: {
          locations: [{ id: "a", name: "断桥" }, { id: "b", name: "西岸" }, ...(author ? [{ id: "place", name: "作者密室" }] : [])],
          edges: [
            { id: "path", fromLocationId: "a", toLocationId: "b", ...(author ? { label: "秘密通道" } : {}) },
            { id: "trail", fromLocationId: "a", toLocationId: "b", label: "栈道" },
          ],
        },
        beliefs: { current: [{ locationId: "a" }, { routeId: "path" }, { routeId: "trail" }, { locationId: "place" }].map((claim) => ({
          claim, observer: { characterId }, chapterNumber: 3, action: "learn", summary: "封路",
        })) },
      } };
    }, { currentChapter: 4 });
    expect((await screen.findByTestId("dossier-beliefs-list")).textContent).toContain("秘密通道");
    fireEvent.click(screen.getByTestId("dossier-perspective-pov"));
    const list = await screen.findByTestId("dossier-beliefs-list");
    expect(list.textContent).toContain("断桥 · 封路");
    expect(list.textContent).toContain("断桥 — 西岸 · 封路");
    expect(list.textContent).toContain("栈道 · 封路");
    expect(list.textContent).not.toMatch(/秘密通道|密室|place/);
  });

  it("切视角及章号拒绝迟到的知情与地图，角色失败不回退作者", async () => {
    let releaseAuthor!: (value: unknown) => void;
    let releaseOlder!: (value: unknown) => void;
    let releaseMap!: (value: unknown) => void;
    const author = new Promise((resolve) => { releaseAuthor = resolve; });
    const older = new Promise((resolve) => { releaseOlder = resolve; });
    const map = new Promise((resolve) => { releaseMap = resolve; });
    const knowledge = (chapter: number, object: string) => ({ status: "ok", perspective: "pov", chapter, knows: [{ factId: "k", chapter, object }] });
    const projection = (chapterNumber: number, summary: string) => ({ projection: { beliefs: { current: [
      { observer: { characterId }, action: "learn", chapterNumber, summary, evidenceText: "空间原句" },
      { observer: { characterId: "another" }, action: "learn", chapterNumber, summary: "他人认知" },
    ] } } });
    const { queries } = await openKnowledge(({ searchParams }) => {
      if (searchParams.get("perspective") === "author") return author;
      if (searchParams.get("observer") === "author") return { projection: null };
      if (searchParams.has("observer")) return searchParams.get("asOfChapter") === "2" ? map : projection(3, "新认知");
      if (searchParams.get("chapter") === "2") return older;
      if (searchParams.get("chapter") === "3") return knowledge(3, "新章事实");
      throw new Error("作者专属错误详情");
    }, { currentChapter: 2 });
    await screen.findByTestId("lore-locate-on-map");
    fireEvent.click(screen.getByTestId("dossier-perspective-pov"));
    changeChapter("3");
    await screen.findByTestId("dossier-beliefs-list");
    await act(async () => {
      releaseAuthor({ status: "ok", unaware: [{ factId: "u", object: "作者秘密" }] });
      releaseOlder(knowledge(2, "旧章事实"));
      releaseMap(projection(2, "旧认知"));
    });
    expect(screen.getByTestId("dossier-knows-list").textContent).toContain("新章事实");
    expect(screen.getByTestId("dossier-beliefs-list").textContent).toContain("新认知");
    expect(screen.getByTestId("dossier-pane-knowledge").textContent).not.toMatch(/作者秘密|旧章事实|旧认知|他人认知|空间原句/);
    changeChapter("4");
    expect(screen.queryByTestId("dossier-beliefs-list")).toBeNull();
    expect((await screen.findByTestId("dossier-knowledge-error")).textContent).not.toContain("作者专属错误详情");
    expect(queries.filter((q) => q.searchParams.get("perspective") === "author")).toHaveLength(1);
    expect(queries.filter((q) => q.searchParams.get("observer") === "author")).toHaveLength(1);
  });

  it.each([[], [characterId, "another"]].map((ids) => ({ ids })))("无唯一实体 $ids 时角色只请求条目知情，不猜地图，展示后端空态", async ({ ids }) => {
    const { queries } = await openKnowledge(({ searchParams }) => {
      if (searchParams.has("observer")) return { projection: null };
      if (searchParams.get("perspective") === "pov") return {
        status: "empty", perspective: "pov", chapter: 4,
        explanation: { whatHappened: "暂无可见事实", whyItMatters: "不能推定知情", suggestedAction: "切换章号" },
      };
      return { status: "ok", knows: [] };
    }, { currentChapter: 4, ids, mapFailure: true });
    await screen.findByTestId("dossier-map-binding-error");
    const before = queries.length;
    fireEvent.click(screen.getByTestId("dossier-perspective-pov"));
    expect((await screen.findByTestId("dossier-knowledge-empty")).textContent).toContain("暂无可见事实");
    expect(screen.queryByTestId("dossier-map-binding-error")).toBeNull();
    expect(queries.slice(before).map((q) => Object.fromEntries(q.searchParams))).toEqual([{ perspective: "pov", entryId: "char-han", chapter: "4" }]);
  });

  it("角色卡按「当前设定 / 经历与证据 / 知情范围」三分区展示，区分经纬设定、记忆事实、记忆事件与主观看法，来源支持重复跳章", async () => {
    const onOpenChapter = vi.fn();
    const onOpenWorldMap = vi.fn();

    apiMock.fetchJsonImpl = async (path) => {
      if (path.includes("/narrative-memory/facts/by-entity?")) {
        return {
          groups: [
            {
              entity: "char-han",
              facts: [
                {
                  id: "f-loc-3",
                  subject: "韩立",
                  predicate: "所在",
                  object: "神手谷药园",
                  category: "location",
                  sourceChapter: 3,
                  validFromChapter: 3,
                  objectEntryId: "loc-yao",
                  evidenceText: "韩立独自守在神手谷药园的茅屋前。",
                },
              ],
            },
          ],
        };
      }
      if (path.includes("/narrative-memory/facts")) {
        return {
          facts: [
            {
              id: "f-loc-3",
              subject: "韩立",
              subjectEntryId: "char-han",
              predicate: "所在",
              object: "神手谷药园",
              category: "location",
              sourceChapter: 3,
              validFromChapter: 3,
              objectEntryId: "loc-yao",
              evidenceText: "韩立独自守在神手谷药园的茅屋前。",
            },
          ],
        };
      }
      if (path.includes("/narrative-memory/kernels")) {
        return {
          kernels: [
            {
              characterId: "char-han",
              entryStatus: "active",
              fields: { stateSummary: "暗中参悟小绿瓶" },
              updatedChapter: 8,
              updatedAt: "2026-12-01T00:00:00Z",
              origin: "settle",
            },
          ],
        };
      }
      if (path.includes("/entity-graph/relations")) {
        return {
          status: "ok",
          entity: { id: "ent:book-1:char-han", name: "韩立" },
          counterparts: [
            {
              entity: { id: "ent:book-1:related-1", name: "墨大夫", entryId: "related-1" },
              current: [
                {
                  relationId: "rel-1",
                  subjectId: "ent:book-1:char-han",
                  objectId: "ent:book-1:related-1",
                  predicate: "师徒戒备",
                  validFrom: 3,
                  validTo: null,
                  active: true,
                  evidence: "韩立表面恭敬，心底却对墨大夫多了几分戒备。",
                },
              ],
              history: [
                {
                  relationId: "rel-1",
                  subjectId: "ent:book-1:char-han",
                  objectId: "ent:book-1:related-1",
                  predicate: "师徒戒备",
                  validFrom: 3,
                  validTo: null,
                  active: true,
                  evidence: "韩立表面恭敬，心底却对墨大夫多了几分戒备。",
                },
              ],
              trend: { kind: "tense", label: "暗流戒备", explanation: "关系趋于紧绷" },
              sharedEvents: 2,
            },
          ],
        };
      }
      if (path.includes("/narrative-memory/graph?")) {
        return {
          events: [
            {
              id: "ev-bottle",
              chapterNumber: 2,
              eventType: "character_state_change",
              subject: "韩立",
              predicate: "拾得",
              object: "神秘小绿瓶",
              evidenceText: "韩立踢到半截埋在泥里的墨绿小瓶。",
              status: "applied",
            },
          ],
        };
      }
      if (path.includes("/narrative-memory/knowledge?")) {
        return {
          status: "ok",
          chapter: 3,
          entity: { id: "ent:book-1:char-han", name: "韩立", type: "character" },
          state: [{ fluent: "境界", value: "长春功三层", chapter: 3 }],
          knows: [
            {
              factId: "k-1",
              subject: "小绿瓶",
              predicate: "能力",
              object: "催熟灵药",
              category: "world_fact",
              chapter: 3,
              sourceChapter: 2,
              chapterAvailable: true,
              quote: "短短一夜，百年黄精便长出了新叶。",
              evidence: "灵药一夜长成。",
              confidence: 1,
            },
          ],
          unaware: [
            {
              factId: "u-1",
              subject: "墨大夫",
              predicate: "密谋",
              object: "夺舍韩立",
              category: "character_state",
              chapter: 3,
              evidence: "墨大夫在密室翻开夺舍秘术。",
              confidence: 1,
            },
          ],
        };
      }
      if (path.includes("/world-map/projection")) {
        return {
          projection: {
            beliefs: {
              current: [
                {
                  eventId: "wb-1",
                  observer: { characterId: "ent:book-1:char-han" },
                  observerName: "韩立",
                  chapterNumber: 3,
                  action: "misbelief",
                  summary: "第3章推断：误信「墨大夫只是督促练功以救性命」",
                  evidenceText: "韩立起初以为师父催他练功只是为了替自己延寿。",
                },
              ],
            },
          },
        };
      }
      const detailMatch = /\/jingwei\/entries\/([^/?]+)$/.exec(path);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1]!);
        return {
          entry: {
            id,
            title: "韩立",
            category: "characters",
            contentMd: "谨慎隐忍的七玄门弟子。",
            fields: { roleType: "主角", goal: "自保求仙" },
          },
        };
      }
      throw new Error(`unexpected fetchJson: ${path}`);
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/narrative-structure")) {
        return response({
          ok: true,
          currentChapter: 8,
          entities: [{ id: "ent:book-1:char-han", canonicalName: "韩立", entityType: "character", entryId: "char-han", lastChapter: 3 }],
        });
      }
      if (url.includes("/world-map")) {
        return response({
          ok: true,
          map: {
            locations: [
              { id: "map-loc-yao", name: "神手谷药园", jingweiEntryId: "loc-yao", placement: { mapId: "map-root" } },
            ],
          },
          projection: { characterPositions: [] },
        });
      }
      return response({}, 404);
    }));

    await renderCompanion({ currentChapter: 3, onOpenChapter, onOpenWorldMap });
    fireEvent.click(screen.getByTestId("lore-card-韩立"));

    // 1. 当前设定分区：顶部可读摘要 + 显式地图绑定按钮 + 明确标注全书最新内核非历史快照，且不出现伪历史回看滑条
    expect(await screen.findByTestId("character-readable-summary")).toBeTruthy();
    expect(screen.getByTestId("character-last-appearance").textContent).toContain("第 3 章");
    expect(screen.getByTestId("character-kernel-current-note").textContent).toContain("非按章历史快照");
    expect(screen.queryByTestId("dossier-chapter-bar")).toBeNull();

    const mapBtn = screen.getByTestId("lore-locate-on-map");
    expect(mapBtn.textContent).toContain("神手谷药园");
    fireEvent.click(mapBtn);
    expect(onOpenWorldMap).toHaveBeenCalledWith("loc-yao");

    // 2. 经历与证据分区：未核验来源可阅读记录，不用事件章或生效章跳原文。
    fireEvent.click(screen.getByTestId("dossier-tab-experience"));
    expect(await screen.findByTestId("experience-digest")).toBeTruthy();
    expect((screen.getByTestId("dossier-chapter-input") as HTMLInputElement).value).toBe("3");
    expect(screen.getByTestId("experience-facts-list").textContent).toContain("神手谷药园");
    expect(screen.getByTestId("experience-relations-list").textContent).toContain("墨大夫");
    expect(screen.getByTestId("experience-events-list").textContent).toContain("神秘小绿瓶");

    expect(screen.getByTestId("experience-facts-list").textContent).toContain("韩立独自守在神手谷药园的茅屋前。");
    expect(screen.getByTestId("dossier-pane-experience").querySelector("button")).toBeNull();
    fireEvent.change(screen.getByTestId("dossier-chapter-input"), { target: { value: "2" } });

    // 3. 知情范围分区：区分已知事实、主观看法（误信）与尚未得知（作者防剧透禁忌）
    fireEvent.click(screen.getByTestId("dossier-tab-knowledge"));
    expect(await screen.findByTestId("knowledge-digest")).toBeTruthy();
    expect(screen.getByTestId("dossier-knows-list").textContent).toContain("催熟灵药");
    expect(screen.getByTestId("dossier-beliefs-list").textContent).toContain("误信");
    expect(screen.getByTestId("dossier-unaware-list").textContent).toContain("夺舍韩立");
    expect((screen.getByTestId("dossier-chapter-input") as HTMLInputElement).value).toBe("3");
    const jump = screen.getByTestId("knows-jump-source-k-1");
    fireEvent.click(jump);
    fireEvent.click(jump);
    expect(onOpenChapter).toHaveBeenCalledTimes(2);
    expect(onOpenChapter).toHaveBeenLastCalledWith(2, "短短一夜，百年黄精便长出了新叶。");
    expect(screen.getByTestId("dossier-unaware-list").querySelector("button")).toBeNull();
    expect(screen.getByTestId("dossier-beliefs-list").querySelector("button")).toBeNull();
    fireEvent.click(screen.getByTestId("dossier-tab-experience"));
    expect((screen.getByTestId("dossier-chapter-input") as HTMLInputElement).value).toBe("2");
  });

  it("加载失败与确实没有记录分开展示，无明确地图绑定时不渲染定位按钮，切书旧响应不回填", async () => {
    let failExperience = true;
    let releaseSlowBookA!: (val: unknown) => void;
    const slowBookADetail = new Promise((resolve) => { releaseSlowBookA = resolve; });

    apiMock.fetchJsonImpl = async (path) => {
      if (path.includes("/books/book-a/jingwei/entries/char-han")) return slowBookADetail;
      if (path.includes("/narrative-memory/facts/by-entity?")) {
        if (failExperience) throw new Error("数据库连接超时");
        return { groups: [] };
      }
      if (path.includes("/entity-graph/relations")) return { status: "empty", counterparts: [] };
      if (path.includes("/narrative-memory/graph?")) return { events: [] };
      if (path.includes("/narrative-memory/facts")) return { facts: [] };
      if (path.includes("/narrative-memory/kernels")) return { kernels: [] };
      const detailMatch = /\/jingwei\/entries\/([^/?]+)$/.exec(path);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1]!);
        return { entry: { id, title: "韩立", category: "characters", contentMd: "正文" } };
      }
      throw new Error(`unexpected: ${path}`);
    };

    // 地图里虽然有同名地点「韩立」，但没有 jingweiEntryId / entityId 明确绑定 -> 绝不能按同名字符串猜出定位按钮
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/world-map")) {
        return response({
          ok: true,
          map: { locations: [{ id: "loc-same-name", name: "韩立", placement: { mapId: "map-root" } }] },
          projection: { characterPositions: [] },
        });
      }
      if (url.includes("/narrative-structure")) return response({ ok: true, entities: [], currentChapter: 2 });
      return response({}, 404);
    }));

    const { rerender } = render(
      <LoreCompanion
        bookId="book-b"
        nodes={NODES}
        onSaveEntry={async () => undefined}
        onOpenWorldMap={vi.fn()}
      />,
    );
    await screen.findByTestId("lore-card-list");
    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    await screen.findByTestId("character-readable-summary");

    // 无明确绑定时不显示地图定位按钮
    expect(screen.queryByTestId("lore-locate-on-map")).toBeNull();

    // 第一次请求失败：显式展示错误告警与重试按钮，不伪装成「暂无记录」
    fireEvent.click(screen.getByTestId("dossier-tab-experience"));
    const errBox = await screen.findByTestId("dossier-experience-error");
    expect(errBox.textContent).toContain("数据库连接超时");
    expect(screen.queryByTestId("experience-facts-empty")).toBeNull();

    // 重试成功后无记录：展示真实空态文案
    failExperience = false;
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    expect(await screen.findByTestId("experience-facts-empty")).toBeTruthy();

    // 切书后旧书慢请求返回不得回填到新书
    rerender(
      <LoreCompanion
        bookId="book-a"
        nodes={NODES}
        openCardRequest={{ entryId: "char-han", seq: 10 }}
        onSaveEntry={async () => undefined}
      />,
    );
    rerender(
      <LoreCompanion
        bookId="book-c"
        nodes={[makeNode("jingwei-entry:char-other", "林舟", "characters")]}
        onSaveEntry={async () => undefined}
      />,
    );
    releaseSlowBookA({ entry: { id: "char-han", title: "旧书迟到韩立", category: "characters", contentMd: "旧书" } });
    await waitFor(() => expect(screen.getByTestId("lore-card-林舟")).toBeTruthy());
    expect(screen.queryByText("旧书迟到韩立")).toBeNull();
  });

  it("作者按章核对请求 includeHistory=1 与 kernels/:id?asOfChapter=N，受限 POV 不请求 includeHistory，历史缺失内核诚实展示说明", async () => {
    const requestedUrls: string[] = [];
    apiMock.fetchJsonImpl = async (path) => {
      requestedUrls.push(path);
      if (path.includes("/narrative-memory/facts")) return { items: [] };
      if (path.endsWith("/narrative-memory/kernels")) {
        return {
          kernels: [
            {
              characterId: "char-han",
              entryStatus: "active",
              fields: { coreGoal: "第8章最新目标" },
              updatedChapter: 8,
              updatedAt: "2026-12-01T00:00:00Z",
              origin: "settle",
            },
          ],
        };
      }
      if (path.includes("/narrative-memory/kernels/char-han?asOfChapter=3")) {
        throw new Error("截止本章没有可用的角色内核。只保留最近一版，无法还原已覆盖的历史版本。");
      }
      if (path.includes("/jingwei/entries/char-han")) {
        return { entry: { id: "char-han", title: "韩立", category: "characters", contentMd: "正文" } };
      }
      if (path.includes("/narrative-memory/knowledge?")) {
        const qs = new URL(path, "https://example.test").searchParams;
        if (qs.get("perspective") === "pov") {
          return { status: "ok", perspective: "pov", chapter: 3, knows: [] };
        }
        return {
          status: "ok",
          perspective: "author",
          chapter: 3,
          state: [{ fluent: "伤势", value: "轻伤", chapter: 2 }],
          knows: [{ factId: "f-cur", subject: "墨大夫", predicate: "身份", object: "夺舍者", category: "character_state", chapter: 3 }],
          history: [
            { factId: "f-old", subject: "墨大夫", predicate: "身份", object: "恩师", category: "character_state", chapter: 1, knowsUntil: 2, current: false },
            { factId: "f-cur", subject: "墨大夫", predicate: "身份", object: "夺舍者", category: "character_state", chapter: 3, current: true },
          ],
          unaware: [],
        };
      }
      if (path.includes("/world-map/projection?")) return { projection: null };
      throw new Error(`unexpected: ${path}`);
    };

    await renderCompanion({ currentChapter: 3 });
    fireEvent.click(screen.getByTestId("lore-card-韩立"));
    await screen.findByTestId("character-readable-summary");
    fireEvent.click(screen.getByTestId("dossier-tab-knowledge"));

    // 作者按章查询携带 includeHistory=1，渲染历史演变与有效范围，且第 3 章内核诚实提示 latestOnly 缺失而不显示第 8 章最新目标
    const historyBox = await screen.findByTestId("dossier-knowledge-history");
    expect(historyBox.textContent).toContain("第 1 章 — 第 2 章");
    expect(historyBox.textContent).toContain("已更替");
    expect(screen.getByTestId("dossier-kernel-asof-empty").textContent).toContain("只保留最近一版");
    expect(screen.getByTestId("dossier-kernel-asof-banner").textContent).not.toContain("第8章最新目标");
    expect(requestedUrls.some((u) => u.includes("includeHistory=1") && u.includes("chapter=3"))).toBe(true);

    // 切到角色受限 POV：严禁请求 includeHistory，也不显示历史演变与内核条
    requestedUrls.length = 0;
    fireEvent.click(screen.getByTestId("dossier-perspective-pov"));
    await screen.findByTestId("knowledge-knows-empty");
    expect(requestedUrls.some((u) => u.includes("includeHistory"))).toBe(false);
    expect(screen.queryByTestId("dossier-knowledge-history")).toBeNull();
    expect(screen.queryByTestId("dossier-kernel-asof-banner")).toBeNull();
  });
});
