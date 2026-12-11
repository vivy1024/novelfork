import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BookSettingsPanel } from "../../../../novel-plugin/src/pages/writing-workbench/panels/BookSettingsPanel";

const apiFetchMock = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => apiFetchMock(...args),
  useApi: () => ({ data: { skills: [], enabledIds: [] }, loading: false, error: null, refetch: vi.fn() }),
}));

describe("BookSettingsPanel book design and rules", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("loads and renders book design and book rules", async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/writing-layers")) {
        return {
          bookId: "book-1",
          bookDesign: {
            authorIntent: "长期写实主线",
            currentFocus: "药园试探",
            volumeOutline: "第一卷：七玄门",
          },
          bookRulesRaw: "主角必须隐忍",
          bookRulesText: "主角必须隐忍",
          bookRules: [{ id: "rule-1", title: "人设锁定", content: "主角必须隐忍" }],
        };
      }
      return {
        book: {
          title: "凡人修仙录",
          genre: "xianxia",
          platform: "tomato",
          language: "zh",
          targetChapters: 200,
          chapterWordCount: 3000,
          arcTrackingMode: "rule",
          customSensitiveWords: "",
        },
      };
    });

    render(<BookSettingsPanel bookId="book-1" onBack={() => undefined} />);

    expect(await screen.findByDisplayValue("凡人修仙录")).toBeTruthy();
    expect(screen.queryByTestId("author-profile-toggle")).toBeNull();
    expect(await screen.findByDisplayValue("长期写实主线")).toBeTruthy();
    // 卷纲、当前聚焦与写作规则已回归各自唯一编辑处（大纲与伏笔 / 角色与设定），设置页不再重复堆砌只读摘要卡片。
    expect(screen.queryByTestId("current-focus-summary")).toBeNull();
    expect(screen.queryByDisplayValue("第一卷：七玄门")).toBeNull();
    expect(screen.queryByTestId("book-rules-summary")).toBeNull();
    // 设置页顶部收口为「基础与节奏 / 写作技能」两项，不再出现三格空白文风框。
    expect(screen.getByTestId("book-settings-tab-basic")).toBeTruthy();
    expect(screen.getByTestId("book-settings-tab-skills")).toBeTruthy();
  });
});
