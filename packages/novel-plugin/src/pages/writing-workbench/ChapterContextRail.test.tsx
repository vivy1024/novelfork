import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { ChapterContextRail, selectAppearingCharacters, selectDueForeshadowings } from "./ChapterContextRail";
import { resolvePacingProfile } from "../../engine/pacing-profile/profile";

const refetch = vi.fn(async () => undefined);

vi.mock("@/hooks/use-api", () => ({
  useApi: (path: string | null) => {
    if (path?.includes("category=characters")) {
      return {
        data: {
          entries: [
            {
              id: "char-1",
              title: "林舟",
              lifecycle: "active",
              fields: { core_motive: "求真", core_fear: "失去同伴", injury: "左臂旧伤" },
            },
            { id: "char-2", title: "沈砚", lifecycle: "archived", fields: {} },
          ],
        },
        loading: false,
        error: null,
        refetch,
      };
    }
    if (path?.includes("category=foreshadowing")) {
      return {
        data: {
          entries: [
            { id: "fs-1", title: "青铜戒指之谜", fields: { status: "已埋设", plantedChapter: 5 } },
            { id: "fs-2", title: "已回收伏笔", fields: { status: "已回收", plantedChapter: 1 } },
          ],
        },
        loading: false,
        error: null,
        refetch,
      };
    }
    if (path?.includes("narrative-memory/graph")) {
      return {
        data: { events: [{ subject: "林舟", subjectEntryId: "char-1", object: "青铜戒指" }] },
        loading: false,
        error: null,
        refetch,
      };
    }
    return {
      data: { items: [{ chapterNumber: 10, wordCount: 1234 }] },
      loading: false,
      error: null,
      refetch,
    };
  },
}));

afterEach(() => cleanup());

describe("ChapterContextRail", () => {
  it("按当前章节展示字数、角色内核与到期伏笔，并支持打开角色卡", () => {
    const onOpenJingweiEntry = vi.fn(() => true);
    render(
      <ChapterContextRail
        bookId="book-1"
        chapterNumber={10}
        onOpenJingweiEntry={onOpenJingweiEntry}
      />,
    );

    expect(screen.getByTestId("chapter-context-rail")).toBeTruthy();
    expect(screen.getByText("第 10 章")).toBeTruthy();
    expect(screen.getByText("1,234 字")).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开角色 林舟" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开角色 沈砚" })).toBeNull();
    expect(screen.getByText("青铜戒指之谜")).toBeTruthy();
    expect(screen.getByText("青铜戒指之谜（第5章埋设，已5章未推进）")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开角色 林舟" }));
    expect(onOpenJingweiEntry).toHaveBeenCalledWith("char-1");
  });

  it("出场角色取本章结算事件实体与经纬角色的交集，不把全量角色当作出场", () => {
    const appearing = selectAppearingCharacters(
      [
        { id: "char-1", title: "林舟", lifecycle: "active" },
        { id: "char-2", title: "沈砚", lifecycle: "active" },
        { id: "char-3", title: "路人甲", lifecycle: "active" },
      ],
      [{ subject: "林舟", subjectEntryId: "char-1", object: "青铜戒指" }],
    );
    expect(appearing.map((item) => item.name)).toEqual(["林舟"]);
    expect(selectAppearingCharacters(
      [{ id: "char-1", title: "林舟", lifecycle: "active" }],
      [],
    )).toEqual([]);
  });

  it("按节奏档案默认留意线（每章 3000 字约 4 章）计算未推进，并排除已结清状态", () => {
    const due = selectDueForeshadowings([
      { id: "a", title: "旧谜", fields: { status: "已埋设", plantedChapter: 1 } },
      { id: "b", title: "已回收", fields: { status: "已回收", plantedChapter: 1 } },
    ], 5);

    expect(due).toEqual([
      { id: "a", name: "旧谜", plantedChapter: 1, suspenseChapters: 4 },
    ]);
  });

  it("约定了回收章的伏笔按自己的窗口判定并排在前面，其余按本书节奏档案的留意线", () => {
    // 每章 2000 字：留意线 1 万字 = 5 章，到期提前量 6000 字 = 3 章。
    const pacingProfile = resolvePacingProfile({ bookId: "book-1", bookConfig: { chapterWordCount: 2000 } });
    const due = selectDueForeshadowings([
      { id: "a", title: "悬了 4 章", fields: { status: "已埋设", plantedChapter: 6 } },
      { id: "b", title: "悬了 5 章", fields: { status: "已埋设", plantedChapter: 5 } },
      { id: "c", title: "约定第 12–14 章回收", fields: { status: "已埋设", plantedChapter: 9, targetRange: "12-14" } },
      { id: "d", title: "约定第 20 章回收", fields: { status: "已埋设", plantedChapter: 1, targetChapter: 20 } },
    ], 10, { pacingProfile });

    expect(due.map((item) => item.id)).toEqual(["c", "b"]);
  });

  it("条数上限取节奏档案的「到期伏笔条数」", () => {
    const pacingProfile = resolvePacingProfile({ bookId: "book-1", bookConfig: { pacingOverrides: { dueForeshadowLimit: 1 } } });
    const due = selectDueForeshadowings([
      { id: "a", title: "旧谜一", fields: { status: "已埋设", plantedChapter: 1 } },
      { id: "b", title: "旧谜二", fields: { status: "已埋设", plantedChapter: 2 } },
    ], 20, { pacingProfile });

    expect(due.map((item) => item.id)).toEqual(["a"]);
  });
});
