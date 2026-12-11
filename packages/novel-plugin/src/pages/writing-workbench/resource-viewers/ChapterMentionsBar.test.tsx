import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChapterMentionsBar, matchMentionsInText } from "./ChapterMentionsBar";
import type { MentionEntity } from "../ide/EntityMentionExtension";

const ENTITIES: MentionEntity[] = [
  { name: "韩立", aliases: ["厉师兄", "韩老魔"], entityType: "character" },
  { name: "墨大夫", entityType: "character" },
  { name: "药园", entityType: "location" },
  { name: "七玄门", entityType: "faction" },
  { name: "掌天瓶", entityType: "item" },
  { name: "没出场的人", entityType: "character" },
];

afterEach(() => {
  cleanup();
});

describe("matchMentionsInText 别名匹配", () => {
  it("别名与规范名都计数，归入同一实体，按首次出现排序", () => {
    const matches = matchMentionsInText("厉师兄先开口，韩立随后点头，韩老魔又补了一句。", ENTITIES);
    const hanli = matches.find((match) => match.entity.name === "韩立");
    expect(hanli).toBeTruthy();
    expect(hanli!.count).toBe(3);
    expect(hanli!.firstOffset).toBe(0); // 厉师兄在第 0 位先出现
  });

  it("单字别名不参与匹配；未出现的实体没有结果", () => {
    const matches = matchMentionsInText("墨大夫转身离开药园。", [
      { name: "甲", aliases: ["乙"], entityType: "character" },
      ...ENTITIES,
    ]);
    expect(matches.some((match) => match.entity.name === "甲")).toBe(false);
    expect(matches.some((match) => match.entity.name === "没出场的人")).toBe(false);
    expect(matches.map((match) => match.entity.name)).toEqual(["墨大夫", "药园"]);
  });

  it("空正文或空名单返回空", () => {
    expect(matchMentionsInText("", ENTITIES)).toEqual([]);
    expect(matchMentionsInText("韩立", [])).toEqual([]);
  });
});

describe("ChapterMentionsBar 分组与点击", () => {
  it("按 人物 / 地点 / 势力·物品 分组渲染胶囊，计数 ×N 对读屏隐藏", () => {
    render(
      <ChapterMentionsBar
        entities={ENTITIES}
        content="韩立和墨大夫走进药园，掌天瓶微微发烫，七玄门弟子在门外守着。"
      />,
    );

    const bar = screen.getByTestId("chapter-mentions-bar");
    expect(bar.textContent).toContain("人物");
    expect(bar.textContent).toContain("地点");
    expect(bar.textContent).toContain("势力·物品");

    // 计数存在且 aria-hidden
    const chip = screen.getByTestId("mention-chip-韩立");
    const counter = chip.querySelector("[aria-hidden='true']");
    expect(counter).not.toBeNull();
    expect(counter!.textContent).toMatch(/×1/);

    // 势力与物品同组
    expect(screen.getByTestId("mention-chip-七玄门")).toBeTruthy();
    expect(screen.getByTestId("mention-chip-掌天瓶")).toBeTruthy();
    // 未出现实体不渲染
    expect(screen.queryByTestId("mention-chip-没出场的人")).toBeNull();
  });

  it("别名命中的实体按规范名出胶囊，点击回调传出该实体；定位回调独立", () => {
    const open = vi.fn();
    const locate = vi.fn();
    render(
      <ChapterMentionsBar
        entities={ENTITIES}
        content="厉师兄推门进了药园。"
        onOpenEntity={open}
        onLocateEntity={locate}
      />,
    );

    // 只有别名命中，胶囊仍显示规范名「韩立」
    const chip = screen.getByTestId("mention-chip-韩立");
    const openButton = chip.querySelector("button");
    expect(openButton).not.toBeNull();
    fireEvent.click(openButton!);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0].name).toBe("韩立");

    fireEvent.click(screen.getByLabelText("定位到正文中的韩立"));
    expect(locate).toHaveBeenCalledTimes(1);
    expect(locate.mock.calls[0]?.[0].name).toBe("韩立");
  });

  it("没有提及与没有实体时给出占位而不是空白", () => {
    render(<ChapterMentionsBar entities={[]} content="任何正文" />);
    expect(screen.getByText(/暂无已登记的提及/)).toBeTruthy();
  });
});
