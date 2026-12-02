import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const fetchJsonMock = vi.hoisted(() => vi.fn());
const mutatePendingEventMock = vi.hoisted(() => vi.fn());
const reloadStructureMock = vi.hoisted(() => vi.fn());
const pacingWritingMethodIdMock = vi.hoisted(() => ({ value: "snowflake" }));

vi.mock("@/hooks/use-api", () => ({
  fetchJson: fetchJsonMock,
  invalidateApiPaths: vi.fn(),
  useApi: () => ({ data: { entries: [] }, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock("./useNarrativeStructure", () => ({
  useNarrativeStructure: () => ({
    state: {
      status: "ready",
      data: {
        volumes: [{ id: "vol-1", title: "第一卷 寒门账册", goal: "站稳外门脚跟", chapterRange: { from: 1, to: 30 } }],
        chapters: [{ number: 1, title: "催债单" }],
        scenes: [],
        foreshadows: [{ entryId: "hook-1", title: "残页暗记", urgency: "overdue", plantedChapter: 1 }],
      },
    },
    reload: reloadStructureMock,
  }),
}));

vi.mock("./usePacingProfile", () => ({
  usePacingProfile: () => ({
    profile: {
      bookId: "book-1",
      chapterWordCount: 3000,
      targetChapters: 100,
      writingMethodId: pacingWritingMethodIdMock.value,
      values: {},
    },
    status: "ready",
    reload: vi.fn(),
  }),
}));

vi.mock("./narrative-pending-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./narrative-pending-events")>()),
  mutatePendingEvent: mutatePendingEventMock,
}));

import { ChapterPrepWorkspace } from "./ChapterPrepWorkspace";

let knowledgeBookGuidanceFixture:
  | {
      readonly totalBooks: number;
      readonly items: readonly { readonly bookTitle: string; readonly sourcePath: string; readonly excerpt: string }[];
      readonly formattedText: string;
      readonly charCount: number;
    }
  | undefined;

describe("ChapterPrepWorkspace — 本章三问、卡文破局、知识书要点与结构化派单", () => {
  beforeEach(() => {
    fetchJsonMock.mockReset();
    mutatePendingEventMock.mockReset();
    reloadStructureMock.mockReset();
    pacingWritingMethodIdMock.value = "snowflake";
    knowledgeBookGuidanceFixture = undefined;

    fetchJsonMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/write/preflight") && init?.method === "POST") {
        return {
          ok: true,
          bookId: "book-1",
          chapterNumber: 2,
          resolvedDirective: "林舟当堂核验灵田折旧账目",
          needsUserConfirm: false,
          recentChapters: [{ number: 1, summary: "林舟拿到旧账" }],
          openHooksForChapter: [{ id: "hook-1", title: "残页暗记" }],
          overdueHooks: [],
          currentVolume: { title: "第一卷 寒门账册", goal: "站稳外门脚跟" },
          platform: null,
          formalChapterCount: 1,
          memoryHealth: { timeline: "ok", facts: "ok", style: "ok", hooks: "ok", events: "ok" },
          blockers: [],
          requiredSkillAcknowledgements: [],
          loadedSkills: [],
          missingRelevantSkills: [],
          writingSkillConstraints: { items: [], blockingCount: 0 },
          warnings: [],
          warningItems: [],
          cockpit: null,
          ...(knowledgeBookGuidanceFixture ? { knowledgeBookGuidance: knowledgeBookGuidanceFixture } : {}),
          recallSummary: {
            estimatedTokens: 6420,
            maxTokens: 24000,
            basis: "directive",
            channels: [
              { channel: "hard", status: "ok", cardCount: 2, estimatedTokens: 1200, injectedTokens: 1200 },
              { channel: "style", status: "ok", cardCount: 3, estimatedTokens: 1850, injectedTokens: 1850 },
            ],
            activeSkills: [{ slug: "nf-write-chapter", name: "章节起草规范", loadedInSession: true }],
            voices: [{ name: "林舟", confirmedFields: ["口癖", "句长"] }],
            samples: [
              {
                key: "src-1/smp-1",
                sourceTitle: "主文风包",
                sceneType: "dialogue",
                match: "pinned",
                estimatedTokens: 420,
                droppedInPacking: false,
              },
            ],
            hooks: [{ id: "hook-1", title: "残页暗记", chapter: 1 }],
            droppedCardIds: ["facts:old-1"],
            degradedCount: 1,
            trimWarnings: ["facts:old-1：token 预算不足，卡片被丢弃。"],
          },
        };
      }
      if (url.includes("/mechanism-cards/") && init?.method === "PATCH") {
        return {
          ok: true,
          card: {
            id: "mech-pending",
            name: "冷门折旧套利",
            status: "confirmed",
          },
          warnings: [],
        };
      }
      if (url.includes("/mechanism-cards")) {
        return {
          cards: [
            {
              id: "mech-pending",
              name: "冷门折旧套利",
              emotionChain: "催债高压 -> 翻出折旧上限 -> 反扣贪墨",
              status: "needs-review",
            },
          ],
        };
      }
      if (url.includes("/style/preset")) {
        return {
          preset: {
            sources: [
              {
                id: "src-1",
                title: "主文风包",
                role: "primary_voice",
                samples: [
                  {
                    id: "smp-1",
                    sceneType: "dialogue",
                    text: "算盘珠子噼啪一响，堂下鸦雀无声。",
                    status: "confirmed",
                  },
                ],
              },
            ],
          },
        };
      }
      return {};
    });
  });

  afterEach(() => cleanup());

  it("渲染本章送给 AI 的资料卡片（容量占比、角色声线、点选置顶范例、伏笔、技能与容量提醒）", async () => {
    render(
      <ChapterPrepWorkspace
        bookId="book-1"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
        chapterWordTarget={3000}
      />,
    );

    expect(await screen.findByTestId("prep-injection-xray-card")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText(/容量 6,420 \/ 24,000 字/u)).toBeTruthy();
    });
    expect(screen.getByTestId("prep-injection-trim-alert")).toBeTruthy();
    expect(screen.getByText("林舟")).toBeTruthy();
    expect(screen.getByText("点选置顶")).toBeTruthy();
    expect(screen.getByText("章节起草规范")).toBeTruthy();
  });

  it("不再显示待确认资产提醒条；机制卡一键确认与结构化派单参数照常", async () => {
    const onSendToNarrator = vi.fn();
    render(
      <ChapterPrepWorkspace
        bookId="book-1"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
        onSendToNarrator={onSendToNarrator}
      />,
    );

    await screen.findByTestId("prep-confirm-mech-mech-pending");
    expect(screen.queryByTestId("prep-pending-review-banner")).toBeNull();
    expect(fetchJsonMock.mock.calls.some(([url]) => String(url).includes("/pending-review"))).toBe(false);

    const confirmMechBtn = await screen.findByTestId("prep-confirm-mech-mech-pending");
    fireEvent.click(confirmMechBtn);
    await waitFor(() => {
      expect(fetchJsonMock).toHaveBeenCalledWith(
        "/api/books/book-1/mechanism-cards/mech-pending",
        expect.objectContaining({ method: "PATCH" }),
      );
    });

    fireEvent.click(screen.getByText("冷门折旧套利"));
    fireEvent.click(screen.getByText("算盘珠子噼啪一响，堂下鸦雀无声。"));
    fireEvent.change(screen.getByLabelText(/防注水锚点/u), {
      target: { value: "1）灵田折旧率上限 12%\n2）私账朱砂暗记" },
    });

    fireEvent.click(screen.getByTestId("prep-run-chapter"));
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const sentMsg = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    expect(sentMsg).toContain(`"mech-pending"`);
    expect(sentMsg).toContain(`"src-1:smp-1"`);
    expect(sentMsg).toContain("灵田折旧率上限 12%");
    expect(sentMsg).toContain("microBeats");
    // 未填本章三问时不应拼接多余段落
    expect(sentMsg).not.toContain("【本章三问】");
  });

  it("展示「写前先想三件事」（本章三问），填写后干净拼接到发给叙述者的指令末尾", async () => {
    const onSendToNarrator = vi.fn();
    pacingWritingMethodIdMock.value = "webnovel-qidian";
    render(
      <ChapterPrepWorkspace
        bookId="book-1"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
        onSendToNarrator={onSendToNarrator}
      />,
    );

    const card = screen.getByTestId("prep-three-questions-card");
    expect(card.textContent).toContain("写前先想三件事");
    expect(card.textContent).toContain("这一章主角想要什么，谁在拦他？");

    fireEvent.change(screen.getByTestId("prep-three-q-input-0"), {
      target: { value: "拿到仓库钥匙，管事百般阻拦" },
    });
    fireEvent.change(screen.getByTestId("prep-three-q-input-2"), {
      target: { value: "暗格里的旧账册竟写着师父的名字" },
    });

    fireEvent.click(screen.getByTestId("prep-run-blueprint"));
    expect(onSendToNarrator).toHaveBeenCalledTimes(1);
    const sentMsg = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    // 核心指令仍在前面，不被覆盖
    expect(sentMsg).toContain("林舟当堂核验灵田折旧账目");
    expect(sentMsg).toContain("【本章三问】");
    expect(sentMsg).toContain("拿到仓库钥匙，管事百般阻拦");
    expect(sentMsg).toContain("暗格里的旧账册竟写着师父的名字");
  });

  it("点击「卡文破局」打开抽屉，支持回填本章思路与直接发给叙述者出 3 个走法", async () => {
    const onSendToNarrator = vi.fn();
    render(
      <ChapterPrepWorkspace
        bookId="book-1"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
        onSendToNarrator={onSendToNarrator}
      />,
    );

    // 1. 打开抽屉并回填一招到本章指令
    fireEvent.click(screen.getByTestId("prep-stuck-breaker-btn"));
    expect(screen.getByTestId("stuck-breaker-drawer")).toBeTruthy();

    fireEvent.change(screen.getByTestId("stuck-note-input-old-hook-backfire"), {
      target: { value: "对账戏有点平，想把第一章伪造账页的隐患引爆" },
    });
    fireEvent.click(screen.getByTestId("stuck-apply-old-hook-backfire"));

    const directiveInput = screen.getByTestId("prep-directive-input") as HTMLTextAreaElement;
    expect(directiveInput.value).toContain("林舟当堂核验灵田折旧账目");
    expect(directiveInput.value).toContain("旧伏笔反噬");
    expect(directiveInput.value).toContain("把第一章伪造账页的隐患引爆");

    // 2. 再次打开抽屉并直接发给叙述者出 3 个走法
    fireEvent.click(screen.getByTestId("prep-stuck-breaker-btn"));
    fireEvent.click(screen.getByTestId("stuck-send-countdown-deadline"));
    await waitFor(() => expect(onSendToNarrator).toHaveBeenCalledTimes(1));
    const prompt = String(onSendToNarrator.mock.calls[0]?.[0] ?? "");
    expect(prompt).toContain("限时倒计时");
    expect(prompt).toContain("3 个");
  });

  it("当预检返回 knowledgeBookGuidance 时展示已带入的拆书知识书摘要卡，缺省时不显示噪音", async () => {
    const { rerender } = render(
      <ChapterPrepWorkspace
        bookId="book-1"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
      />,
    );

    await screen.findByTestId("prep-injection-xray-card");
    expect(screen.queryByTestId("prep-knowledge-books-card")).toBeNull();

    // 切到带知识书要点的预检响应
    knowledgeBookGuidanceFixture = {
      totalBooks: 2,
      items: [
        {
          bookTitle: "诡秘之主拆书",
          sourcePath: "拆文库/诡秘之主/核心技法.md",
          excerpt: "信息差要分层释放：先给异常物证，再通过配角惊呼抬高分量。",
        },
        {
          bookTitle: "凡人修仙传节奏册",
          sourcePath: "拆文库/凡人/章末钩子.md",
          excerpt: "算账类爽点讲究先示弱后掀底牌，收尾留新隐患。",
        },
      ],
      formattedText: "……",
      charCount: 480,
    };

    rerender(
      <ChapterPrepWorkspace
        bookId="book-2"
        targetChapter={{ chapterNumber: 2, title: "当堂核账", summary: "林舟当堂核验灵田折旧账目" }}
      />,
    );

    // 触发刷新读取新的 preflight
    fireEvent.click(screen.getByRole("button", { name: /刷新筹备状态/u }));
    const kbCard = await screen.findByTestId("prep-knowledge-books-card");
    expect(kbCard.textContent).toContain("已带入的拆书知识书");
    expect(kbCard.textContent).toContain("2 本");
    expect(kbCard.textContent).toContain("《诡秘之主拆书》");
    expect(kbCard.textContent).toContain("信息差要分层释放");
    expect(kbCard.textContent).toContain("《凡人修仙传节奏册》");
  });
});
