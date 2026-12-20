import { afterEach, describe, expect, it, vi } from "vitest";

import { createSelectionReporter } from "./selection-reporter";

afterEach(() => vi.useRealTimers());

describe("选区上报", () => {
  it("连续变化防抖 300ms 只发最后一次，相同选区不重复发", () => {
    vi.useFakeTimers();
    const sent: string[][] = [];
    const reporter = createSelectionReporter({ send: (ids) => void sent.push([...ids]) });
    reporter.update(["a"]);
    vi.advanceTimersByTime(100);
    reporter.update(["b", "a"]);
    vi.advanceTimersByTime(299);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([["a", "b"]]);
    reporter.update(["a", "b"]);
    vi.advanceTimersByTime(300);
    expect(sent).toHaveLength(1);
  });

  it("删除元素时立即摘掉并上报，不等防抖", () => {
    vi.useFakeTimers();
    const sent: string[][] = [];
    const reporter = createSelectionReporter({ send: (ids) => void sent.push([...ids]) });
    reporter.update(["a", "b"]);
    vi.advanceTimersByTime(300);
    reporter.removeIds(["b", "zzz"]);
    expect(sent.at(-1)).toEqual(["a"]);
    reporter.removeIds(["not-selected"]);
    expect(sent).toHaveLength(2);
    reporter.removeIds(["a"]);
    expect(sent.at(-1)).toEqual([]);
  });

  it("卸载后丢弃挂起的上报；发送失败下次可重发", async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const reporter = createSelectionReporter({ send });
    reporter.update(["a"]);
    reporter.flush();
    await Promise.resolve();
    await Promise.resolve();
    reporter.update(["a"]);
    reporter.flush();
    expect(send).toHaveBeenCalledTimes(2);
    reporter.update(["c"]);
    reporter.dispose();
    vi.advanceTimersByTime(1000);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
