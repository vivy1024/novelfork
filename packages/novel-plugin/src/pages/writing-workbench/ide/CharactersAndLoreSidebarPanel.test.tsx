import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NarrativeStructureState } from "../useNarrativeStructure";

const fetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJson(...args),
}));

vi.mock("../character-kernel-client", () => ({
  fetchCharacterKernels: vi.fn(async () => []),
}));

const structureMock = vi.hoisted(() => ({ state: { status: "loading" } as NarrativeStructureState }));
vi.mock("../useNarrativeStructure", () => ({
  useNarrativeStructure: () => ({ state: structureMock.state, reload: () => {} }),
}));

import { fetchCharacterKernels } from "../character-kernel-client";
import { CharactersAndLoreSidebarPanel, cardReadableText, deriveCastRow } from "./CharactersAndLoreSidebarPanel";
import type { EntityFactLite } from "./CharactersAndLoreSidebarPanel";
import type { WorkbenchResourceNode } from "../useWorkbenchResources";
const capabilities = { open: true, readonly: false, unsupported: false, edit: true, delete: true, apply: false };

function entryNode(title: string, category: string, content = "条目正文", metadata: Record<string, unknown> = {}): WorkbenchResourceNode {
  return {
    id: `jingwei-entry:${title}`,
    kind: "jingwei-entry",
    title,
    content,
    capabilities,
    metadata: { category, ...metadata },
  };
}

function characterNode(title: string, aliases: string[] = [], metadata: Record<string, unknown> = {}): WorkbenchResourceNode {
  return {
    ...entryNode(title, "characters", "角色设定正文"),
    metadata: { category: "characters", aliases, ...metadata },
  };
}

function voiceFields(confirmed: number, needsReview = 0) {
  const keys = ["positioning", "sentenceLength", "catchphrases", "pauses", "signaturePatterns", "cognitiveFilter", "forbiddenPatterns", "underAnger", "underTension", "whenLying"];
  const listKeys = new Set(["catchphrases", "signaturePatterns", "forbiddenPatterns"]);
  const fields: Record<string, unknown> = {};
  keys.forEach((key, index) => {
    const status = index < confirmed ? "confirmed" : index < confirmed + needsReview ? "needs-review" : "missing";
    const empty = status === "missing";
    fields[key] = { value: listKeys.has(key) ? (empty ? [] : ["示例"]) : (empty ? "" : "示例"), status };
  });
  return { schemaVersion: 1, fields };
}

function readyStructure(partial: { currentChapter?: number; entities?: Array<Record<string, unknown>> }): NarrativeStructureState {
  return {
    status: "ready",
    data: {
      ok: true,
      bookId: "book-1",
      currentChapter: partial.currentChapter ?? 0,
      volumes: [],
      chapters: [],
      scenes: [],
      storylines: [],
      mounts: [],
      foreshadows: [],
      foreshadowThresholds: { approaching: 5, overdue: 12 },
      entities: (partial.entities ?? []) as never,
    } as never,
  };
}

function renderPanel(nodes: readonly WorkbenchResourceNode[], facts: readonly EntityFactLite[], onOpen = vi.fn()) {
  const utils = render(
    <CharactersAndLoreSidebarPanel
      bookId="book-1"
      nodes={nodes}
      facts={facts}
      selectedNodeId={null}
      onOpen={onOpen}
    />,
  );
  return { ...utils, onOpen };
}

beforeEach(() => {
  structureMock.state = { status: "loading" };
  fetchJson.mockReset().mockImplementation(async (url: string) => {
    if (String(url).includes("/jingwei/staging")) return { total: 0 };
    return {};
  });
});
afterEach(() => cleanup());

describe("全书角色改名", () => {
  it("仅选中角色时提供入口，预览后用同一章号范围与版本确认替换", async () => {
    const character = characterNode("雨生");
    const world = entryNode("雨城", "locations");
    const onChanged = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (url.endsWith("/character-rename/preview")) return {
        chapters: [{ chapterNumber: 5, count: 2, outlineCount: 1, contexts: ["雨生进城"] }],
        totalMatches: 2, totalOutlineMatches: 1, ambiguityWarning: "有包含关系", revision: "preview-5", characterTitleWillChange: true,
      };
      if (url.endsWith("/character-rename/apply")) return { chapterNumbers: [5], replacementCount: 2 };
      return {};
    });
    const panel = (selectedNodeId: string) => <CharactersAndLoreSidebarPanel bookId="book-1" nodes={[character, world]}
      selectedNodeId={selectedNodeId} onOpen={vi.fn()} onChanged={onChanged} />;
    const { rerender } = render(panel(world.id));
    expect(screen.queryByRole("button", { name: "全书改名" })).toBeNull();
    rerender(panel(character.id));
    fireEvent.click(screen.getByRole("button", { name: "全书改名" }));
    fireEvent.change(screen.getByLabelText("新名字"), { target: { value: "江澜" } });
    fireEvent.change(screen.getByLabelText("替换范围"), { target: { value: "from" } });
    fireEvent.change(screen.getByLabelText("起始章号"), { target: { value: "5" } });
    expect(screen.queryByRole("button", { name: "确认替换" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "预览命中" }));
    expect(await screen.findByText("第 5 章：正文 2 处 · 章纲 1 处")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("有包含关系");
    fireEvent.click(screen.getByRole("button", { name: "确认替换" }));
    expect(fetchJson).toHaveBeenCalledWith("/api/books/book-1/jingwei/character-rename/apply", expect.objectContaining({
      body: JSON.stringify({ entryId: "雨生", oldName: "雨生", newName: "江澜", fromChapter: 5, expectedRevision: "preview-5" }),
    }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/旧名已保留为曾用名/)).toBeTruthy();
  });
});

describe("CharactersAndLoreSidebarPanel 卡面一行状态", () => {
  it("只取一条状态类事实，按 状态→位置→伤势→境界 排序，性格/关系不算状态", () => {
    renderPanel(
      [characterNode("林舟")],
      [
        { subject: "林舟", predicate: "性格", object: "谨慎" },
        { subject: "林舟", predicate: "伤势", object: "左臂骨折" },
        { subject: "林舟", predicate: "位置", object: "青云镇" },
        { subject: "林舟", predicate: "境界", object: "筑基" },
        { subject: "林舟", predicate: "关系", object: "韩立" },
      ],
    );

    const status = screen.getByTestId("lore-card-status");
    expect(status.textContent).toBe("位置青云镇");
    expect(screen.queryByText("左臂骨折")).toBeNull();
    expect(screen.queryByText("谨慎")).toBeNull();
    expect(screen.queryByText("韩立")).toBeNull();
  });

  it("标题没有命中时按别名或实体身份链匹配", () => {
    renderPanel(
      [
        characterNode("林舟（化名）", ["林舟"]),
        characterNode("沈砚", [], { entryId: "entry-shen" }),
      ],
      [
        { subject: "林舟", predicate: "状态", object: "潜伏中" },
        { subject: "沈先生", subjectEntryId: "entry-shen", predicate: "所在", object: "城西仓库" },
      ],
    );

    const statuses = screen.getAllByTestId("lore-card-status").map((el) => el.textContent);
    expect(statuses).toEqual(["状态潜伏中", "所在城西仓库"]);
  });

  it("从正文截下来的半句、括号不配对和超长的状态不上卡面", () => {
    renderPanel(
      [characterNode("周岚"), characterNode("顾远"), characterNode("陆沉")],
      [
        { subject: "周岚", predicate: "位置", object: "后出现天灵务局问询室、城西…" },
        { subject: "顾远", predicate: "状态", object: "(10.5 Lux高能舱成功建立自持" },
        { subject: "陆沉", predicate: "状态", object: "他在问询室里坐了整整一夜，天亮后才被放出来，随即去了城西旧仓库找人" },
      ],
    );

    expect(screen.queryByTestId("lore-card-status")).toBeNull();
    expect(screen.queryByText(/天灵务局/)).toBeNull();
    expect(screen.queryByText(/Lux/)).toBeNull();
  });

  it("没有状态事实时用角色内核的短状态", async () => {
    vi.mocked(fetchCharacterKernels).mockResolvedValueOnce([
      { characterId: "苏澄", entryStatus: "active", fields: { stateSummary: "被软禁在城南别院", motivation: "查清父亲死因" }, updatedChapter: 3, updatedAt: "", origin: "settle" },
    ]);
    renderPanel([characterNode("苏澄")], []);

    expect((await screen.findByTestId("lore-card-status")).textContent).toBe("状态被软禁在城南别院");
    expect(screen.queryByText(/查清父亲死因/)).toBeNull();
  });
});

describe("CharactersAndLoreSidebarPanel 卡面只放四样", () => {
  it("别名、标签、长正文都不上卡面；角色定位作为唯一角标", () => {
    const longContent = "薛行之出身城西旧书店，".repeat(30);
    renderPanel(
      [characterNode("薛行之", ["薛小爷", "北帝", "行之", "(10.5 Lux高能舱成功建立自持"], { fields: { roleType: "主角", tags: ["天灵务局", "调查员"] } })],
      [],
    );

    const card = screen.getByTestId("lore-card");
    expect(within(card).getByText("薛行之")).toBeTruthy();
    expect(within(card).getAllByTestId("lore-card-badge").map((el) => el.textContent)).toEqual(["主角"]);
    expect(card.textContent).not.toContain("薛小爷");
    expect(card.textContent).not.toContain("北帝");
    expect(card.textContent).not.toContain("Lux");
    expect(card.textContent).not.toContain("角色设定正文");
    expect(card.textContent).not.toContain(longContent.slice(0, 10));
  });

  it("写成一句话的角色定位不当角标", () => {
    renderPanel([characterNode("周岚", [], { fields: { roleType: "被迫卷入天灵务局调查的旧书店店主" } })], []);
    expect(screen.queryByTestId("lore-card-badge")).toBeNull();
  });

  it("没有声线、出场数据时不显示进度行", () => {
    renderPanel([characterNode("无数据角色")], []);
    expect(screen.queryByTestId("lore-card-voice")).toBeNull();
    expect(screen.queryByTestId("lore-card-last-chapter")).toBeNull();
    expect(screen.queryByTestId("lore-card-status")).toBeNull();
  });

  it("有声线记录时显示已确认数 / 总数", () => {
    renderPanel([characterNode("薛行之", [], { fields: { voice: voiceFields(3, 2) } })], []);
    const voice = screen.getByTestId("lore-card-voice");
    expect(voice.textContent).toBe("声线 3/10");
    expect(voice.getAttribute("title")).toBe("声线 10 项：已确认 3，待审 2，待补充 5");
  });

  it("声线数据损坏时不显示进度，也不报错", () => {
    renderPanel([characterNode("坏数据", [], { fields: { voice: { schemaVersion: 9 } } })], []);
    expect(screen.queryByTestId("lore-card-voice")).toBeNull();
  });

  it("最近出场取实体索引与结算事实中较晚的一章，超过读者记忆窗口（默认 6 万字 ÷ 3000 = 20 章）标「冷」", () => {
    structureMock.state = readyStructure({
      currentChapter: 30,
      entities: [
        { id: "ent:1", canonicalName: "薛行之", entityType: "character", entryId: "entry-xue", lastChapter: 28 },
        { id: "ent:2", canonicalName: "苏澄", entityType: "character", entryId: "entry-su", lastChapter: 8 },
      ],
    });
    renderPanel(
      [
        characterNode("薛行之", [], { entryId: "entry-xue" }),
        characterNode("苏澄", [], { entryId: "entry-su" }),
        characterNode("韩立"),
      ],
      [
        { subject: "薛行之", predicate: "位置", object: "问询室", sourceChapter: 29, sourceType: "event" },
        // 作者手填的事实不算出场
        { subject: "苏澄", predicate: "状态", object: "失联", sourceChapter: 29, sourceType: "manual" },
      ],
    );

    const [xue, su, han] = screen.getAllByTestId("lore-card");
    expect(within(xue).getByTestId("lore-card-last-chapter").textContent).toBe("最近出场 第 29 章");
    expect(within(xue).queryByTestId("lore-card-cold")).toBeNull();
    expect(within(su).getByTestId("lore-card-last-chapter").textContent).toBe("冷，已经 22 章没有出场最近出场 第 8 章");
    expect(within(su).getByTestId("lore-card-cold").getAttribute("title")).toBe("已经 22 章没有出场");
    expect(within(han).queryByTestId("lore-card-last-chapter")).toBeNull();
  });

  it("同一 tab 里每张卡行数一致：有一张卡有进度，其余卡也留出进度行", () => {
    renderPanel(
      [characterNode("有声线", [], { fields: { voice: voiceFields(1) } }), characterNode("无数据")],
      [],
    );
    const cards = screen.getAllByTestId("lore-card");
    expect(cards.map((card) => card.children.length)).toEqual([2, 2]);
  });
});

describe("CharactersAndLoreSidebarPanel 作品基础分类", () => {
  it("主页签是真正的 tablist：角色册 / 人物表 / 设定条目（草案子页签已随拆书草案面板下线），选中项 aria-selected", () => {
    renderPanel([characterNode("主角")], []);

    const tablist = screen.getByRole("tablist", { name: "作品基础视图" });
    expect(within(tablist).getAllByRole("tab").map((tab) => tab.textContent?.replace(/\d+$/u, ""))).toEqual(["角色册", "人物表", "设定条目"]);
    expect(screen.getByRole("tab", { name: /角色册/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: /设定条目/ }).getAttribute("aria-selected")).toBe("false");
    // 界面上不再有「世界录」
    expect(screen.queryByText(/世界录/)).toBeNull();

    // 方向键切页签
    fireEvent.keyDown(screen.getByRole("tab", { name: /角色册/ }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /人物表/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel")).toBeTruthy();
  });

  it("动态推进条目不进入角色册或设定条目，势力归入设定条目", () => {
    renderPanel(
      [
        characterNode("主角"),
        entryNode("青云宗", "factions"),
        entryNode("第一章摘要", "chapter-summaries"),
        entryNode("悬念伏笔", "foreshadowing"),
      ],
      [],
    );

    expect(screen.getByText("主角")).toBeTruthy();
    expect(screen.queryByText("青云宗")).toBeNull();
    expect(screen.queryByText("第一章摘要")).toBeNull();
    expect(screen.queryByText("悬念伏笔")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    expect(screen.getByText("青云宗")).toBeTruthy();
    expect(screen.queryByText("第一章摘要")).toBeNull();
    expect(screen.queryByText("悬念伏笔")).toBeNull();
  });

  it("设定条目按分类分页：世界 / 势力 / 地点 / 道具 / 能力体系 / 本书规则 / 故事基线 / 参考资料，每页只列本类", () => {
    renderPanel(
      [
        entryNode("灵气潮汐", "world-model"),
        entryNode("宗门", "factions"),
        entryNode("青云山", "locations"),
        entryNode("青铜戒", "props"),
        entryNode("九层境界", "power-system"),
        entryNode("不写感情线", "rules"),
        entryNode("核心卖点", "premise"),
        entryNode("唐代官制", "reference"),
      ],
      [],
    );

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    const categories = screen.getByRole("tablist", { name: "设定分类" });
    expect(within(categories).getAllByRole("tab").map((tab) => tab.textContent?.replace(/\d+$/u, ""))).toEqual([
      "全部", "世界", "势力", "地点", "道具", "能力体系", "本书规则", "故事基线", "参考资料",
    ]);
    expect(screen.getAllByTestId("lore-card")).toHaveLength(8);

    const expectations: Array<[RegExp, string]> = [
      [/^世界/, "灵气潮汐"], [/^势力/, "宗门"], [/^地点/, "青云山"], [/^道具/, "青铜戒"],
      [/^能力体系/, "九层境界"], [/^本书规则/, "不写感情线"], [/^故事基线/, "核心卖点"], [/^参考资料/, "唐代官制"],
    ];
    for (const [tabName, title] of expectations) {
      fireEvent.click(within(categories).getByRole("tab", { name: tabName }));
      const cards = screen.getAllByTestId("lore-card");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.textContent).toContain(title);
      expect(within(categories).getByRole("tab", { name: tabName }).getAttribute("aria-selected")).toBe("true");
    }
  });

  it("空分类也能点进去，空态说清是哪一类；新建时默认落在该分类", () => {
    renderPanel([entryNode("宗门", "factions")], []);

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    fireEvent.click(within(screen.getByRole("tablist", { name: "设定分类" })).getByRole("tab", { name: /^地点/ }));
    expect(screen.getByText("还没有「地点」条目。")).toBeTruthy();

    fireEvent.click(screen.getByTestId("lore-empty-create"));
    expect((screen.getByRole("combobox", { name: "设定分类" }) as HTMLSelectElement).value).toBe("locations");
  });

  it("设定卡片的角标是分类名；条目正文不上卡面，中文状态字段可上、内部状态码不上", () => {
    renderPanel(
      [
        entryNode("天灵务局", "factions", "天灵务局成立于旧历三年，下设问询室……".repeat(5), { fields: { status: "戒严中" } }),
        entryNode("城西仓库", "locations", "仓库", { fields: { status: "needs-review" } }),
      ],
      [],
    );

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    const [faction, location] = screen.getAllByTestId("lore-card");
    expect(within(faction).getByTestId("lore-card-badge").textContent).toBe("势力");
    expect(within(faction).getByTestId("lore-card-status").textContent).toBe("状态戒严中");
    expect(faction.textContent).not.toContain("旧历三年");
    expect(within(location).getByTestId("lore-card-badge").textContent).toBe("地点");
    expect(within(location).queryByTestId("lore-card-status")).toBeNull();
    expect(location.textContent).not.toContain("needs-review");
  });

  it("设定条目的最近一次出现取实体索引，不标「冷」", () => {
    structureMock.state = readyStructure({
      currentChapter: 40,
      entities: [{ id: "ent:w", canonicalName: "城西仓库", entityType: "location", entryId: "entry-warehouse", lastChapter: 3 }],
    });
    renderPanel([entryNode("城西仓库", "locations", "仓库", { entryId: "entry-warehouse" })], []);

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    expect(screen.getByTestId("lore-card-last-chapter").textContent).toBe("最近出现 第 3 章");
    expect(screen.queryByTestId("lore-card-cold")).toBeNull();
  });
});

describe("CharactersAndLoreSidebarPanel 人物表", () => {
  it("表头齐全；境界 / 位置 / 立场 / 存亡取章后事实里同槽最新一章，同义谓词归到同一列", () => {
    structureMock.state = readyStructure({
      currentChapter: 30,
      entities: [{ id: "ent:1", canonicalName: "韩立", entityType: "character", entryId: "entry-han", lastChapter: 21 }],
    });
    renderPanel(
      [characterNode("韩立", [], { entryId: "entry-han" }), characterNode("墨大夫")],
      [
        { subject: "韩立", predicate: "修为", object: "炼气七层", category: "character_state", validFromChapter: 3, sourceChapter: 3, sourceType: "event" },
        { subject: "韩立", predicate: "当前境界", object: "筑基初期", category: "character_state", validFromChapter: 20, sourceChapter: 20, sourceType: "event" },
        { subject: "韩立", predicate: "本章所在位置", object: "黄枫谷", category: "location", sourceChapter: 22, sourceType: "event" },
        { subject: "韩立", predicate: "所属门派", object: "黄枫谷", category: "character_state", sourceChapter: 5, sourceType: "event" },
        { subject: "墨大夫", predicate: "身亡", object: "被韩立所杀", category: "character_state", sourceChapter: 12, sourceType: "event" },
      ],
    );

    fireEvent.click(screen.getByRole("tab", { name: /人物表/ }));
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((th) => th.textContent)).toEqual([
      "角色", "当前境界", "位置", "立场", "最近出场", "存亡",
    ]);

    const [han, mo] = within(table).getAllByTestId("cast-row");
    const hanCells = within(han!).getAllByRole("cell").map((td) => td.textContent);
    expect(within(han!).getByRole("rowheader").textContent).toBe("韩立");
    expect(hanCells).toEqual(["筑基初期", "黄枫谷", "黄枫谷", "第 22 章", "—"]);
    const moCells = within(mo!).getAllByRole("cell").map((td) => td.textContent);
    expect(moCells).toEqual(["—", "—", "—", "第 12 章", "死亡"]);
  });

  it("默认按最近出场从近到远，没出场记录的排最后；点表头反过来；点角色名打开人物卡", () => {
    const xue = characterNode("薛行之");
    const { onOpen } = renderPanel(
      [characterNode("苏澄"), characterNode("无名氏"), xue],
      [
        { subject: "苏澄", predicate: "位置", object: "城南", sourceChapter: 4, sourceType: "event" },
        { subject: "薛行之", predicate: "位置", object: "问询室", sourceChapter: 9, sourceType: "event" },
      ],
    );

    fireEvent.click(screen.getByRole("tab", { name: /人物表/ }));
    const names = () => screen.getAllByTestId("cast-row").map((row) => within(row).getByRole("rowheader").textContent);
    expect(names()).toEqual(["薛行之", "苏澄", "无名氏"]);
    expect(screen.getByRole("columnheader", { name: /最近出场/ }).getAttribute("aria-sort")).toBe("descending");

    fireEvent.click(screen.getByTestId("cast-sort-last-chapter"));
    expect(names()).toEqual(["苏澄", "薛行之", "无名氏"]);
    expect(screen.getByRole("columnheader", { name: /最近出场/ }).getAttribute("aria-sort")).toBe("ascending");

    fireEvent.click(screen.getByRole("button", { name: "薛行之" }));
    expect(onOpen).toHaveBeenCalledWith(xue);
  });

  it("deriveCastRow：离场晚于生死记录时显示离场；死亡优先", () => {
    expect(deriveCastRow({
      facts: [
        { subject: "甲", predicate: "存活", object: "", category: "character_state", sourceChapter: 2 },
        { subject: "甲", predicate: "离开", object: "远赴北境", category: "character_state", sourceChapter: 5 },
      ],
    }).life).toBe("离场");
    expect(deriveCastRow({
      facts: [
        { subject: "乙", predicate: "阵亡", object: "", category: "character_state", sourceChapter: 3 },
        { subject: "乙", predicate: "离开", object: "", category: "character_state", sourceChapter: 6 },
      ],
    }).life).toBe("死亡");
  });
});

describe("cardReadableText", () => {
  it("接受独立成立的短语，拒绝半句与多句", () => {
    expect(cardReadableText("左臂骨折", 24)).toBe("左臂骨折");
    expect(cardReadableText("  在青云镇养伤。", 24)).toBe("在青云镇养伤");
    expect(cardReadableText("后出现天灵务局问询室、城西…", 24)).toBeNull();
    expect(cardReadableText("(10.5 Lux高能舱成功建立自持", 24)).toBeNull();
    expect(cardReadableText("，随后离开", 24)).toBeNull();
    expect(cardReadableText("受伤。被带走", 24)).toBeNull();
    expect(cardReadableText("《青云录》传人", 24)).toBe("《青云录》传人");
    expect(cardReadableText(42, 24)).toBeNull();
  });
});

describe("CharactersAndLoreSidebarPanel 页头模具与空态模板", () => {
  it("页头给出设计板口径：这本书的骨头——人物、设定、待确认的草案，并带计数状态", () => {
    renderPanel([characterNode("薛行之"), entryNode("青云宗", "factions")], []);

    expect(screen.getByTestId("sidebar-page-head-title").textContent).toBe("作品基础");
    expect(screen.getByTestId("sidebar-page-head-sub").textContent).toContain("这本书的骨头：人物、设定、待确认的草案");
    expect(screen.getByTestId("sidebar-page-head-sub").textContent).toContain("角色 1 · 设定 1");
  });

  it("还没有角色时套空态模板：还没有 X，做主按钮即可 Z", () => {
    renderPanel([], []);

    expect(screen.getByText("还没有角色卡。")).toBeTruthy();
    fireEvent.click(screen.getByTestId("lore-empty-create"));
    expect(screen.getByText("新建角色卡")).toBeTruthy();
  });
});

describe("CharactersAndLoreSidebarPanel 点击打开", () => {
  it("点击角色卡时以该节点为参数调用 onOpen（由上层 openTab 打开主区 Tab）", () => {
    const node = characterNode("薛行之");
    const { onOpen } = renderPanel([node], []);

    fireEvent.click(screen.getByText("薛行之"));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(node);
  });

  it("点击设定条目时同样调用 onOpen", () => {
    const node = entryNode("青云山", "locations");
    const { onOpen } = renderPanel([node], []);

    fireEvent.click(screen.getByRole("tab", { name: /设定条目/ }));
    fireEvent.click(screen.getByText("青云山"));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(node);
  });

  it("卡片是可聚焦的按钮", () => {
    renderPanel([characterNode("薛行之")], []);
    const card = screen.getByTestId("lore-card");
    expect(card.tagName).toBe("BUTTON");
    expect(card.getAttribute("type")).toBe("button");
  });
});

describe("CharactersAndLoreSidebarPanel 新建与导入的失败提示", () => {
  it("新建条目失败时在卡片栏内显示失败信息，不再静默", async () => {
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") throw new Error("服务不可用");
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      return {};
    });
    renderPanel([characterNode("薛行之")], []);

    fireEvent.click(screen.getByRole("button", { name: /新角色/ }));
    fireEvent.change(screen.getByPlaceholderText(/输入角色名/), { target: { value: "新角色" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));

    const error = await screen.findByTestId("lore-create-error");
    expect(error.textContent).toContain("创建失败");
    expect(error.textContent).toContain("服务不可用");
  });

  it("导入失败用 destructive 色展示，成功用 success 语义色", async () => {
    let fail = true;
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/jingwei/import")) {
        if (fail) throw new Error("bad payload");
        return { imported: 2 };
      }
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      return {};
    });
    renderPanel([characterNode("薛行之")], []);

    fireEvent.click(screen.getByRole("button", { name: /^导入$/ }));
    fireEvent.change(screen.getByPlaceholderText(/粘贴 Markdown/), { target: { value: "## 角色甲\n\n设定内容" } });
    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));

    const failure = await screen.findByTestId("lore-import-result-error");
    expect(failure.className).toContain("text-destructive");
    expect(failure.className).not.toContain("text-success");

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "开始导入" }));
    const success = await screen.findByTestId("lore-import-result-success");
    expect(success.className).toContain("text-success");
  });

  it("支持按别名搜索，并在多个条目共用同名或别名时提示反查", () => {
    renderPanel(
      [
        characterNode("韩立", ["韩老魔", "厉飞雨"]),
        characterNode("厉飞雨", ["厉师兄"]),
      ],
      [],
    );

    const banner = screen.getByTestId("lore-shared-aliases");
    expect(banner.textContent).toContain("发现 1 个共用名/别名");
    expect(screen.getByTestId("shared-alias-厉飞雨").textContent).toContain("厉飞雨(2)");

    fireEvent.click(screen.getByTestId("shared-alias-厉飞雨"));
    expect((screen.getByLabelText("搜索角色") as HTMLInputElement).value).toBe("厉飞雨");
    expect(screen.getAllByTestId("lore-card")).toHaveLength(2);

    fireEvent.change(screen.getByLabelText("搜索角色"), { target: { value: "韩老魔" } });
    expect(screen.getAllByTestId("lore-card").map((el) => el.textContent)).toEqual([expect.stringContaining("韩立")]);
  });
});

describe("CharactersAndLoreSidebarPanel 批量管理", () => {
  it("默认不显示复选框；开启批量后卡片带复选框、顶部出现动作条", () => {
    renderPanel([characterNode("林舟"), characterNode("沈砚")], []);

    expect(screen.queryAllByTestId("lore-card-checkbox")).toHaveLength(0);
    expect(screen.queryByTestId("lore-bulk-bar")).toBeNull();

    fireEvent.click(screen.getByTestId("lore-bulk-toggle"));
    expect(screen.getAllByTestId("lore-card-checkbox")).toHaveLength(2);
    expect(screen.getByTestId("lore-bulk-bar").textContent).toContain("已选 0 / 2");
  });

  it("全选 / 清空只作用于当前列表；批量标为已确认后调用 bulk 接口并报告条数", async () => {
    const onChanged = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/bulk")) return { ok: true, affected: 2 };
      return {};
    });
    render(
      <CharactersAndLoreSidebarPanel
        bookId="book-1"
        nodes={[characterNode("林舟"), characterNode("沈砚")]}
        facts={[]}
        selectedNodeId={null}
        onOpen={vi.fn()}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByTestId("lore-bulk-toggle"));
    fireEvent.click(screen.getByTestId("lore-bulk-select-all"));
    expect(screen.getByTestId("lore-bulk-bar").textContent).toContain("已选 2 / 2");

    fireEvent.click(screen.getByTestId("lore-bulk-clear"));
    expect(screen.getByTestId("lore-bulk-bar").textContent).toContain("已选 0 / 2");

    fireEvent.click(screen.getByTestId("lore-bulk-select-all"));
    fireEvent.click(screen.getByTestId("lore-bulk-confirm"));

    expect((await screen.findByTestId("lore-bulk-notice")).textContent).toContain("已处理 2 条");
    const bulkCall = fetchJson.mock.calls.find((call) => String(call[0]).includes("/jingwei/bulk"));
    expect(bulkCall).toBeTruthy();
    expect(JSON.parse(String((bulkCall![1] as RequestInit).body))).toEqual({
      action: "set-status",
      target: "confirmed",
      entryIds: ["林舟", "沈砚"],
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it("批量移到其他分类与批量删除：删除要两步内联确认", async () => {
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/bulk")) return { ok: true, affected: 1 };
      return {};
    });
    renderPanel([characterNode("林舟")], []);

    fireEvent.click(screen.getByTestId("lore-bulk-toggle"));
    fireEvent.click(screen.getByTestId("lore-bulk-select-all"));

    fireEvent.change(screen.getByTestId("lore-bulk-move-category"), { target: { value: "factions" } });
    fireEvent.click(screen.getByTestId("lore-bulk-move"));
    await waitFor(() => expect(screen.getByTestId("lore-bulk-notice")).toBeTruthy());
    const bulkBodies = () => fetchJson.mock.calls
      .filter((call) => String(call[0]).includes("/jingwei/bulk"))
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)));
    const moveBody = bulkBodies().find((body) => body.action === "move");
    expect(moveBody).toEqual({ action: "move", target: "factions", entryIds: ["林舟"] });

    // 第一次点删除只切到确认态，不发请求
    fireEvent.click(screen.getByTestId("lore-bulk-select-all"));
    fireEvent.click(screen.getByTestId("lore-bulk-delete"));
    expect(screen.getByText("确认删除 1 条？")).toBeTruthy();
    expect(bulkBodies().some((body) => body.action === "delete")).toBe(false);

    fireEvent.click(screen.getByTestId("lore-bulk-delete-confirm"));
    await waitFor(() => expect(bulkBodies().some((body) => body.action === "delete")).toBe(true));
  });

  it("没勾选就点动作时给出提示，不发请求", () => {
    renderPanel([characterNode("林舟")], []);
    fireEvent.click(screen.getByTestId("lore-bulk-toggle"));
    fireEvent.click(screen.getByTestId("lore-bulk-confirm"));

    expect(screen.getByTestId("lore-bulk-error").textContent).toContain("先勾选");
    expect(fetchJson.mock.calls.some((call) => String(call[0]).includes("/jingwei/bulk"))).toBe(false);
  });
});

describe("CharactersAndLoreSidebarPanel 查重", () => {
  it("点查重拉取疑似重复分组，列出条目与原因，可跳转", async () => {
    const onOpen = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/merge-suggestions")) {
        return {
          ok: true,
          groups: [{
            groupKey: "g1",
            score: 82,
            reasons: [{ reason: "exact-title", score: 80 }, { reason: "normalized-title", score: 2 }],
            survivor: "林舟",
            duplicates: ["沈砚"],
            entries: [{ id: "林舟", title: "林舟" }, { id: "沈砚", title: "沈砚" }],
          }],
          ungrouped: [],
        };
      }
      return {};
    });
    renderPanel([characterNode("林舟"), characterNode("沈砚")], [], onOpen);

    fireEvent.click(screen.getByTestId("lore-merge-toggle"));

    const group = await screen.findByTestId("lore-merge-group");
    expect(group.textContent).toContain("建议保留「林舟」");
    expect(group.textContent).toContain("标题完全相同、规范化后标题相同");
    expect(group.textContent).toContain("归档多余 1 条");

    fireEvent.click(within(group).getByRole("button", { name: "沈砚" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ title: "沈砚" }));
  });

  it("没有疑似重复时说明清楚，而不是空白", async () => {
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/merge-suggestions")) return { ok: true, groups: [], ungrouped: [] };
      return {};
    });
    renderPanel([characterNode("林舟")], []);

    fireEvent.click(screen.getByTestId("lore-merge-toggle"));
    expect(await screen.findByText("没有发现疑似重复的条目。")).toBeTruthy();
  });
});

describe("CharactersAndLoreSidebarPanel 设定骨架", () => {
  it("套用题材模板后报告分区数，并通知上层刷新", async () => {
    const onChanged = vi.fn();
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/templates/apply")) return { templateId: "basic", sections: [{}, {}, {}] };
      return {};
    });
    render(
      <CharactersAndLoreSidebarPanel
        bookId="book-1"
        nodes={[characterNode("林舟")]}
        facts={[]}
        selectedNodeId={null}
        onOpen={vi.fn()}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByTestId("lore-setup-toggle"));
    fireEvent.change(screen.getByLabelText("套用题材模板（已存在的分区不会重复创建）"), { target: { value: "enhanced" } });
    fireEvent.click(screen.getByTestId("lore-template-apply"));

    expect((await screen.findByTestId("lore-template-notice")).textContent).toContain("当前共 3 个设定分区");
    const call = fetchJson.mock.calls.find((item) => String(item[0]).includes("/jingwei/templates/apply"));
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({ templateId: "enhanced" });
    expect(onChanged).toHaveBeenCalled();
  });

  it("新增自定义分类后清空输入并提示", async () => {
    fetchJson.mockImplementation(async (url: string) => {
      if (String(url).includes("/jingwei/staging")) return { total: 0 };
      if (String(url).includes("/jingwei/categories")) return { ok: true, id: "灵兽录" };
      return {};
    });
    renderPanel([characterNode("林舟")], []);

    fireEvent.click(screen.getByTestId("lore-setup-toggle"));
    fireEvent.change(screen.getByLabelText("新增自定义分类"), { target: { value: "灵兽录" } });
    fireEvent.click(screen.getByTestId("lore-category-create"));

    expect((await screen.findByTestId("lore-category-notice")).textContent).toContain("已新增分类「灵兽录」");
    expect((screen.getByLabelText("新增自定义分类") as HTMLInputElement).value).toBe("");
  });
});
