import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderToolResult, resolveToolResultRendererKey } from "./registry";

const letter = {
  observer: { characterId: "xu" }, chapterNumber: 13, source: "letter", claim: { routeId: "bridge", passable: true },
  action: "learn", summary: "第13章来信：「可通行」",
};
const authorEvidence = {
  ...letter, action: "misbelief", summary: "第13章来信：误信「可通行」", sourceCharacterId: "shen", occurredChapter: 12,
  eventId: "world-belief:1", evidenceText: "她拆开信，信上写着石桥可走。",
};
const page = { chapter: 13, records: [authorEvidence], positions: [], staleChapters: [], total: 2, offset: 0, limit: 1, nextOffset: 1 };
const evidence = {
  ok: true, summary: `截至第13章，${authorEvidence.summary}`,
  data: { action: "evidence", observer: "author", asOfChapter: 13, evidence: page },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("jingwei.read 空间结果", () => {
  it("沿用经纬渲染契约，按获悉章打开作者证据，携带工具返回的原句而不是发生章", () => {
    const onOpenArtifact = vi.fn();
    const context = { toolName: "jingwei_read", result: { ...evidence, renderer: "jingwei.read" }, onOpenArtifact };
    expect(resolveToolResultRendererKey(context)).toBe("lore-tree");
    render(<>{renderToolResult(context)}</>);
    const text = screen.getByTestId("tool-result-spatial-read").textContent;
    expect(text).toContain("作者视角 · 截至第13章");
    expect(text).toContain("角色：xu · 路线：bridge · 来自：shen · 发生于第12章");
    expect(text?.split(authorEvidence.summary)).toHaveLength(2);
    expect(text).toContain(authorEvidence.evidenceText);
    expect(text).toContain("第 1 / 2 页 · 共 2 条 · 下一页从第 2 条开始");
    fireEvent.click(screen.getByRole("button", { name: "查看第13章依据" }));
    expect(onOpenArtifact).toHaveBeenCalledWith({
      kind: "chapter", id: "chapter:13", chapterNumber: 13, title: "第13章", locateQuote: authorEvidence.evidenceText,
    });
  });

  it.each(["reader", "character"])("切到 %s 后不残留原句、作者来源或跳章入口，不补拉全书", (observer) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const context = { toolName: "jingwei.read", onOpenArtifact: vi.fn(), onAction: vi.fn() };
    const { rerender } = render(<>{renderToolResult({ ...context, result: evidence })}</>);
    const result = {
      ok: true, summary: `截至第13章，${letter.summary}`,
      data: {
        action: "evidence", observer, povCharacter: "许穗", asOfChapter: 13,
        // 即使旧消息夹带了作者证据字段，受限卡片也只读已投影的说法。
        evidence: { ...page, records: [{ ...authorEvidence, ...letter, observer: observer === "reader" ? "reader" : letter.observer }] },
      },
    };
    rerender(<>{renderToolResult({ ...context, result })}</>);
    const text = screen.getByTestId("tool-result-spatial-read").textContent;
    expect(text).toContain(observer === "reader" ? "读者视角" : "角色视角：许穗");
    expect(text).toContain(letter.summary);
    expect(text).not.toMatch(/误信|她拆开信|shen|发生于|world-belief|客观记录/u);
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(context.onAction).not.toHaveBeenCalled();
  });

  it("按两个时点各自显示情报和页码，不推断哪些说法被替换", () => {
    const result = { ok: true, summary: "截至第16章，第16章亲眼所见：「不可通行」", data: {
      action: "changes", observer: "character", povCharacter: "许穗", asOfChapter: 16,
      changes: {
        before: { ...page, records: [letter] },
        after: { ...page, chapter: 16, offset: 1, nextOffset: null, records: [{
          ...letter, chapterNumber: 16, source: "witness", claim: { routeId: "bridge", passable: false }, summary: "第16章亲眼所见：「不可通行」",
        }] },
      },
    } };
    render(<>{renderToolResult({ toolName: "jingwei.read", result })}</>);
    const before = screen.getByRole("heading", { name: "对比章 · 第13章" }).closest("section");
    const after = screen.getByRole("heading", { name: "截止章 · 第16章" }).closest("section");
    expect(before?.textContent).toContain(letter.summary);
    expect(before?.textContent).toContain("第 1 / 2 页");
    expect(before?.textContent).not.toContain("不可通行");
    expect(after?.textContent).toContain("第16章亲眼所见");
    expect(after?.textContent).toContain("第 2 / 2 页");
    expect(after?.textContent).not.toContain("下一页");
  });

  it("未对齐的偏移显示实际范围；缺少宿主跳章入口时不放空按钮", () => {
    const result = { ...evidence, data: { ...evidence.data, evidence: { ...page, total: 6, offset: 3, limit: 2, records: [authorEvidence, letter], nextOffset: 5 } } };
    render(<>{renderToolResult({ toolName: "jingwei.read", result })}</>);
    expect(screen.getByText("第 4–5 条 · 共 6 条 · 下一页从第 6 条开始")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("场景只说上次记录，失效章节单列；零条情报不伪造页码", () => {
    const result = { ok: true, summary: "截至第3章，上次记录：沈砚在南港。", data: {
      action: "scene", observer: "author", asOfChapter: 3, scene: {
        chapter: 3, records: [], total: 0, offset: 0, limit: 5, nextOffset: null, staleChapters: [3],
        positions: [{ characterName: "沈砚", locationName: "南港", chapterNumber: 1, staleSinceChapter: 3 }],
      },
    } };
    render(<>{renderToolResult({ toolName: "jingwei.read", result })}</>);
    const text = screen.getByTestId("tool-result-spatial-read").textContent;
    expect(text).toContain("沈砚 · 南港 · 第1章 · 第3章起待核对");
    expect(text).toContain("待重结算：第3章");
    expect(text).not.toMatch(/仍在|1 \/ 0|NaN|下一页/u);
  });

  it("受限路线保留服务端的不确定表述，不把没有已知路线改写为客观封锁", () => {
    const summary = "当前情报下没有已知可走的路线，实际通行情况未核实。";
    const result = { ok: true, summary, data: {
      action: "path", observer: "reader", asOfChapter: 13,
      path: { reachable: false, routePath: [], blockedNotes: ["作者注：断桥"] },
    } };
    const { rerender } = render(<>{renderToolResult({ toolName: "jingwei.read", result })}</>);
    const card = screen.getByTestId("tool-result-spatial-read");
    expect(card.textContent).toContain(summary);
    expect(card.textContent).not.toContain("断桥");
    const path = { reachable: true, routePath: [{ name: "南岸" }, { name: "北岸" }] };
    rerender(<>{renderToolResult({ toolName: "jingwei.read", result: { ...result, summary: "按本视角所知", data: { ...result.data, path } } })}</>);
    expect(card.textContent).toContain("已知路线：南岸 → 北岸");
  });

  it("地点区分上次确认、位置来源和已知可达圈", () => {
    const result = { ok: true, summary: "「南港」", data: {
      action: "location", observer: "author", asOfChapter: 3,
      location: {
        lastKnown: [{ characterName: "沈砚", chapterNumber: 1, source: "narrative-memory" }],
        reachability: { oneHop: [{ name: "北岸" }], twoHop: [{ name: "城门" }] },
        recent: { lastConfirmedChapter: 1, latestStateSummary: "港口开放", openChanges: ["第3章待确认：抵达"] },
      },
    } };
    render(<>{renderToolResult({ toolName: "jingwei.read", result })}</>);
    const text = screen.getByTestId("tool-result-spatial-read").textContent;
    expect(text).toContain("上次确认：第1章");
    expect(text).toContain("沈砚 · 第1章 · 叙事记忆");
    expect(text).toContain("已知直达：北岸");
    expect(text).toContain("中转一次：城门");
    expect(text).toContain("第3章待确认：抵达");
  });

  it("未绑定、读取失败、长消息预览都保留原说明，不画空树或暴露原始结构", () => {
    const { rerender } = render(<>{renderToolResult({ toolName: "jingwei.read", result: {
      ok: true, summary: "没有携带可信的书籍目录", data: { action: "overview", empty: true },
    } })}</>);
    expect(screen.getByText("没有携带可信的书籍目录")).toBeTruthy();
    expect(screen.queryByText(/作者视角/)).toBeNull();
    rerender(<>{renderToolResult({ toolName: "jingwei.read", result: {
      ok: false, summary: "请指定截止章和观察者", error: "missing-world-scope",
    } })}</>);
    expect(screen.getByText("请指定截止章和观察者")).toBeTruthy();
    rerender(<>{renderToolResult({ toolName: "jingwei.read", result: {
      _truncated: true, preview: '{"ok":true,"summary":"当前情报不足","data":{"action":"scene","records":[',
    } })}</>);
    expect(screen.getByText("当前情报不足")).toBeTruthy();
    expect(screen.queryByTestId("tool-result-lore-tree")).toBeNull();
    expect(screen.queryByTestId("tool-result-generic")).toBeNull();
  });
});
