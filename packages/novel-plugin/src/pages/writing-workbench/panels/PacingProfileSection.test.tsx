import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchJson = vi.fn();

vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJson(...args),
}));

import { PacingProfileSection, parsePacingInput } from "./PacingProfileSection";
import { pacingProfileToPayload } from "../../../engine/pacing-profile/payload";
import { resolvePacingProfile } from "../../../engine/pacing-profile/profile";
import { PACING_RULES } from "../../../engine/pacing-profile/rules";
import type { PacingMethodOverride } from "../../../engine/pacing-profile/types";
import { WRITING_PROGRESS_EVENT } from "../writing-progress-event";

const METHOD: PacingMethodOverride = {
  methodId: "webnovel-qidian",
  values: { arcLengthWords: { value: 12_000, source: { book: "起点写作法", section: "一个局", quote: "三四章一个局" } } },
};

let bookConfig: Record<string, unknown>;
let pacingGets = 0;

function payload() {
  return pacingProfileToPayload(resolvePacingProfile({ bookId: "book-1", bookConfig, method: METHOD }));
}

beforeEach(() => {
  pacingGets = 0;
  bookConfig = { chapterWordCount: 2000, writingMethodId: "webnovel-qidian", pacingOverrides: { readerMemoryWords: 90_000 } };
  // 档案 GET 走 usePacingProfile 的原生 fetch。
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).endsWith("/pacing-profile")) {
      pacingGets += 1;
      return new Response(JSON.stringify(payload()), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }));
  fetchJson.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/writing-methods")) {
      return { currentMethodId: "webnovel-qidian", methods: [{ id: "webnovel-qidian", name: "起点网文写作法" }] };
    }
    if (url.endsWith("/pacing-overrides") && init?.method === "PUT") {
      const { overrides } = JSON.parse(String(init.body)) as { overrides: Record<string, number | null> };
      const next = { ...(bookConfig.pacingOverrides as Record<string, number>) };
      for (const [id, value] of Object.entries(overrides)) {
        if (value === null) delete next[id];
        else next[id] = value;
      }
      bookConfig = { ...bookConfig, pacingOverrides: next };
      return payload();
    }
    throw new Error(`unexpected fetchJson: ${url}`);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function putCalls() {
  return fetchJson.mock.calls.filter(([url, init]) => String(url).endsWith("/pacing-overrides") && (init as RequestInit | undefined)?.method === "PUT");
}

function putBody(index: number) {
  return JSON.parse(String((putCalls()[index]![1] as RequestInit).body)) as unknown;
}

async function renderSection() {
  render(<PacingProfileSection bookId="book-1" />);
  return screen.findByTestId("pacing-profile-section");
}

describe("PacingProfileSection 节奏档案分区", () => {
  it("按写作规律 / 工程参数列出全部规则，带来源徽标、章数换算与出处", async () => {
    await renderSection();

    const writing = screen.getByTestId("pacing-group-writing");
    const engineering = screen.getByTestId("pacing-group-engineering");
    expect(within(writing).getByText("写作规律")).toBeTruthy();
    expect(within(engineering).getByText("工程参数")).toBeTruthy();
    for (const rule of Object.values(PACING_RULES)) {
      const container = rule.group === "writing" ? writing : engineering;
      expect(within(container).getByTestId(`pacing-rule-${rule.id}`)).toBeTruthy();
    }

    // 作者覆写 / 写作法 / 默认三种来源
    expect(screen.getByTestId("pacing-rule-origin-readerMemoryWords").textContent).toBe("作者覆写");
    expect(screen.getByTestId("pacing-rule-origin-arcLengthWords").textContent).toBe("写作法");
    expect(screen.getByTestId("pacing-rule-origin-localStallWords").textContent).toBe("默认");
    // 字数类按本书每章 2000 字换算章数
    expect(screen.getByTestId("pacing-rule-value-readerMemoryWords").textContent).toBe("9 万字（约 45 章）");
    expect(screen.getByTestId("pacing-rule-value-convergenceRatio").textContent).toBe("75%");

    // 出处：规则出处与写作法锚点出处都能展开看到
    const arc = screen.getByTestId("pacing-rule-arcLengthWords");
    expect(within(arc).getByText("出处")).toBeTruthy();
    expect(arc.textContent).toContain("千幻冰云");
    expect(arc.textContent).toContain("起点写作法");
    expect(arc.textContent).toContain("「三四章一个局」");

    // 当前写作法名与「写作法锚点」层的说明
    await waitFor(() => expect(screen.getByTestId("pacing-profile-method").textContent).toContain("起点网文写作法"));
    expect(screen.getByTestId("pacing-profile-section").textContent).toContain("作者覆写 > 写作法锚点 > 规则默认");
  });

  it("改值后保存发 PUT，body 只带改过的规则；比例按百分数填；保存后重读档案并通知其他面板", async () => {
    await renderSection();
    const progress = vi.fn();
    window.addEventListener(WRITING_PROGRESS_EVENT, progress);
    try {
      fireEvent.change(screen.getByTestId("pacing-rule-field-localStallWords"), { target: { value: "16000" } });
      fireEvent.change(screen.getByTestId("pacing-rule-field-convergenceRatio"), { target: { value: "80" } });
      expect(screen.getByTestId("pacing-rule-localStallWords").textContent).toContain("约合 8 章");
      const gets = pacingGets;

      fireEvent.click(screen.getByTestId("pacing-profile-save"));

      await waitFor(() => expect(putCalls()).toHaveLength(1));
      expect(String(putCalls()[0]![0])).toBe("/api/books/book-1/pacing-overrides");
      expect(putBody(0)).toEqual({ overrides: { localStallWords: 16000, convergenceRatio: 0.8 } });
      expect(await screen.findByTestId("pacing-profile-saved")).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId("pacing-rule-origin-localStallWords").textContent).toBe("作者覆写"));
      expect(screen.getByTestId("pacing-rule-value-localStallWords").textContent).toBe("1.6 万字（约 8 章）");
      await waitFor(() => expect(pacingGets).toBeGreaterThan(gets));
      expect(progress).toHaveBeenCalled();
      expect((progress.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({ reason: "pacing-profile", bookId: "book-1" });
      expect(screen.queryByTestId("pacing-profile-save-bar")).toBeNull();
    } finally {
      window.removeEventListener(WRITING_PROGRESS_EVENT, progress);
    }
  });

  it("「恢复默认」发 null；没有作者覆写的规则不能点", async () => {
    await renderSection();
    expect((screen.getByTestId("pacing-rule-reset-localStallWords") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId("pacing-rule-reset-readerMemoryWords"));

    await waitFor(() => expect(putCalls()).toHaveLength(1));
    expect(putBody(0)).toEqual({ overrides: { readerMemoryWords: null } });
    await waitFor(() => expect(screen.getByTestId("pacing-rule-origin-readerMemoryWords").textContent).toBe("默认"));
    expect((screen.getByTestId("pacing-rule-reset-readerMemoryWords") as HTMLButtonElement).disabled).toBe(true);
  });

  it("越界值就地说明原因，保存按钮不可点，不发 PUT", async () => {
    await renderSection();
    fireEvent.change(screen.getByTestId("pacing-rule-field-readerMemoryWords"), { target: { value: "10" } });
    fireEvent.change(screen.getByTestId("pacing-rule-field-convergenceRatio"), { target: { value: "120" } });

    expect(screen.getByTestId("pacing-rule-error-readerMemoryWords").textContent).toContain("1,000～2,000,000 字");
    expect(screen.getByTestId("pacing-rule-error-convergenceRatio").textContent).toContain("5%～99%");
    expect(screen.getByTestId("pacing-rule-field-readerMemoryWords").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByTestId("pacing-profile-save-bar").textContent).toContain("有 2 项不在允许范围内");
    const save = screen.getByTestId("pacing-profile-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.submit(screen.getByTestId("pacing-profile-section"));
    expect(putCalls()).toHaveLength(0);
  });

  it("伏笔留意线不小于逾期线时就地拦下", async () => {
    await renderSection();
    fireEvent.change(screen.getByTestId("pacing-rule-field-foreshadowWatchWords"), { target: { value: "40000" } });
    expect(screen.getByTestId("pacing-rule-error-foreshadowWatchWords").textContent).toContain("要小于「伏笔逾期线」");
    expect((screen.getByTestId("pacing-profile-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("保存失败时展示后端 explanation，并保留作者填的值", async () => {
    await renderSection();
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/pacing-overrides") && init?.method === "PUT") throw new Error("「剧情线断档」要在 1000～2000000 之间。本次没有写入。");
      return { methods: [] };
    });
    fireEvent.change(screen.getByTestId("pacing-rule-field-localStallWords"), { target: { value: "20000" } });
    fireEvent.click(screen.getByTestId("pacing-profile-save"));

    const alert = await screen.findByTestId("pacing-profile-save-error");
    expect(alert.textContent).toContain("本次没有写入");
    expect((screen.getByTestId("pacing-rule-field-localStallWords") as HTMLInputElement).value).toBe("20000");
  });

  it("档案读不到时说明情况并停用修改", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    await renderSection();
    expect(await screen.findByTestId("pacing-profile-load-error")).toBeTruthy();
    expect((screen.getByTestId("pacing-rule-field-localStallWords") as HTMLInputElement).disabled).toBe(true);
  });
});

describe("parsePacingInput", () => {
  it("字数要整数且在范围内，比例按百分数换算", () => {
    expect(parsePacingInput(PACING_RULES.localStallWords, "12000")).toEqual({ ok: true, value: 12000 });
    expect(parsePacingInput(PACING_RULES.localStallWords, "1200.5").ok).toBe(false);
    expect(parsePacingInput(PACING_RULES.localStallWords, "").ok).toBe(false);
    expect(parsePacingInput(PACING_RULES.convergenceRatio, "62.5")).toEqual({ ok: true, value: 0.625 });
    expect(parsePacingInput(PACING_RULES.remindLimit, "0").ok).toBe(false);
  });
});
