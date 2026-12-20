import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchJsonMock = vi.fn();
vi.mock("@/hooks/use-api", () => ({
  fetchJson: (...args: unknown[]) => fetchJsonMock(...args),
}));

import { ChapterChangesToggle } from "./ChapterChangesToggle";
import { buildProjectionUrl, useChapterChanges, type ChapterChangesPerspective } from "./useChapterChanges";
import { compareChapterProjections, summarizeChapterChanges } from "../../../engine/world-map/chapter-changes";

interface Deferred {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  promise: Promise<unknown>;
}

function deferred(): Deferred {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
}

function projectionAt(chapter: number, locationIds: string[]) {
  return {
    ok: true,
    projection: {
      asOfChapter: chapter,
      map: {
        locations: locationIds.map((id) => ({ id, name: id, kind: "city", placement: { mapId: "map-root", pos: { u: 0.5, v: 0.5 } } })),
        edges: [],
      },
      characterPositions: [],
      characterTracks: {},
    },
  };
}

const author: ChapterChangesPerspective = { mode: "author" };

afterEach(() => {
  cleanup();
  fetchJsonMock.mockReset();
});

describe("useChapterChanges", () => {
  beforeEach(() => fetchJsonMock.mockReset());

  it("视角参数与控制器同口径", () => {
    expect(buildProjectionUrl("b 1", 5, { mode: "reader" })).toBe("/api/books/b%201/world-map/projection?asOfChapter=5&observer=reader");
    expect(buildProjectionUrl("b", 2, { mode: "pov", povCharacter: " 林照 " })).toBe(`/api/books/b/world-map/projection?asOfChapter=2&pov=${encodeURIComponent("林照")}`);
  });

  it("关闭或没有章节时不发请求", () => {
    const { result, rerender } = renderHook((props: { enabled: boolean; chapter: number | null }) =>
      useChapterChanges({ bookId: "b", asOfChapter: props.chapter, perspective: author, enabled: props.enabled }), {
      initialProps: { enabled: false, chapter: 3 as number | null },
    });
    expect(result.current.status).toBe("idle");
    rerender({ enabled: true, chapter: null });
    expect(result.current.status).toBe("idle");
    expect(fetchJsonMock).not.toHaveBeenCalled();
  });

  it("第 1 章只取一章并与空图比较", async () => {
    fetchJsonMock.mockResolvedValue(projectionAt(1, ["a"]));
    const { result } = renderHook(() => useChapterChanges({ bookId: "b", asOfChapter: 1, perspective: author, enabled: true }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(fetchJsonMock).toHaveBeenCalledTimes(1);
    expect(result.current.changes?.locations.created).toEqual(["a"]);
    expect(result.current.highlights.get("a")).toBe("created");
  });

  it("竞态：先发的旧请求晚到时结果被丢弃", async () => {
    const pending = new Map<string, Deferred>();
    fetchJsonMock.mockImplementation((url: string) => {
      const d = deferred();
      pending.set(url, d);
      return d.promise;
    });
    const { result, rerender } = renderHook((props: { chapter: number }) =>
      useChapterChanges({ bookId: "b", asOfChapter: props.chapter, perspective: author, enabled: true }), {
      initialProps: { chapter: 3 },
    });
    expect(result.current.status).toBe("loading");
    rerender({ chapter: 5 });

    const url = (n: number) => buildProjectionUrl("b", n, author);
    // 新一轮（4 → 5）先回来
    await act(async () => {
      pending.get(url(4))!.resolve(projectionAt(4, ["a"]));
      pending.get(url(5))!.resolve(projectionAt(5, ["a", "new5"]));
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.changes?.toChapter).toBe(5);

    // 旧一轮（2 → 3）晚到，不得覆盖
    await act(async () => {
      pending.get(url(2))!.resolve(projectionAt(2, []));
      pending.get(url(3))!.resolve(projectionAt(3, ["old3"]));
    });
    expect(result.current.changes?.toChapter).toBe(5);
    expect(result.current.changes?.locations.created).toEqual(["new5"]);
  });

  it("请求失败给出说明，旧请求的失败不覆盖新结果", async () => {
    fetchJsonMock.mockRejectedValue(new Error("网络断开"));
    const { result } = renderHook(() => useChapterChanges({ bookId: "b", asOfChapter: 2, perspective: author, enabled: true }));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toContain("网络断开");
  });
});

describe("ChapterChangesToggle", () => {
  const changes = compareChapterProjections(
    { asOfChapter: 2, map: { locations: [{ id: "a", name: "青石镇", kind: "city", placement: { mapId: "m", pos: { u: 0.1, v: 0.1 } } }], edges: [] },
      characterTracks: { 林照: [{ characterName: "林照", locationId: "a", locationName: "青石镇", chapterNumber: 1, source: "author" }] } },
    { asOfChapter: 3, map: { locations: [
      { id: "a", name: "青石镇", kind: "city", placement: { mapId: "m", pos: { u: 0.2, v: 0.1 } } },
      { id: "b", name: "白帝城", kind: "capital", placement: { mapId: "m", pos: { u: 0.5, v: 0.5 } } },
    ], edges: [] },
    characterTracks: { 林照: [{ characterName: "林照", locationId: "b", locationName: "白帝城", chapterNumber: 3, source: "author" }] } },
  );

  it("开关切换与计数摘要，明细点击回调定位", async () => {
    const onActiveChange = vi.fn();
    const onFocus = vi.fn();
    const { rerender } = render(
      <ChapterChangesToggle active={false} onActiveChange={onActiveChange} status="idle" changes={null} summary={null} />,
    );
    const toggle = screen.getByRole("button", { name: /本章变化/u });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(onActiveChange).toHaveBeenCalledWith(true);

    rerender(
      <ChapterChangesToggle active onActiveChange={onActiveChange} status="ready" changes={changes}
        summary={summarizeChapterChanges(changes)} onFocus={onFocus} />,
    );
    const summary = screen.getByTestId("chapter-changes-summary");
    expect(summary.textContent).toContain("新增 1");
    expect(summary.textContent).toContain("移动 1");
    expect(summary.textContent).toContain("角色走位 1");
    fireEvent.click(summary);
    const list = await screen.findByTestId("chapter-changes-list");
    expect(list.textContent).toContain("第 2 章 → 第 3 章");
    fireEvent.click(screen.getByRole("button", { name: /林照/u }));
    expect(onFocus).toHaveBeenCalledWith("b", "location");
  });

  it("有禁用原因时开关不可用", () => {
    render(<ChapterChangesToggle active={false} onActiveChange={vi.fn()} status="idle" changes={null} summary={null} disabledReason="全书规划没有可比较的章节" />);
    const toggle = screen.getByRole("button", { name: /本章变化/u }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("全书规划没有可比较的章节");
  });
});
