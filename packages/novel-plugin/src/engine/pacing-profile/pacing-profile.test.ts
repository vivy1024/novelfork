import { describe, expect, it } from "vitest";

import {
  DEFAULT_PACING_PROFILE,
  PACING_RULES,
  PACING_RULE_IDS,
  loadPacingProfile,
  pacingChapters,
  pacingValue,
  ratioToChapter,
  resolvePacingProfile,
  wordsToChapters,
} from "./index.js";

describe("节奏规则注册表", () => {
  it("每条写作规律都带出处，默认值落在允许范围内", () => {
    for (const id of PACING_RULE_IDS) {
      const rule = PACING_RULES[id];
      expect(rule.id).toBe(id);
      expect(rule.defaultValue).toBeGreaterThanOrEqual(rule.min);
      expect(rule.defaultValue).toBeLessThanOrEqual(rule.max);
      if (rule.group === "writing") expect(rule.source?.book, `${id} 缺出处`).toBeTruthy();
    }
  });
});

describe("字数与比例换算", () => {
  it("字数按每章字数向上取整，至少 1 章", () => {
    expect(wordsToChapters(10_000, 3_000)).toBe(4);
    expect(wordsToChapters(60_000, 3_000)).toBe(20);
    expect(wordsToChapters(60_000, 4_000)).toBe(15);
    expect(wordsToChapters(0, 3_000)).toBe(1);
    expect(wordsToChapters(10_000, 0)).toBe(4);
  });

  it("比例按卷区间或全书换算并夹在区间内", () => {
    expect(ratioToChapter(0.75, { from: 101, to: 160 })).toBe(145);
    expect(ratioToChapter(0.25, { targetChapters: 200 })).toBe(50);
    expect(ratioToChapter(0, { from: 11, to: 20 })).toBe(11);
    expect(ratioToChapter(1.5, { from: 11, to: 20 })).toBe(20);
  });
});

describe("resolvePacingProfile", () => {
  it("没有 book.json 时用默认值：每章 3000 字、目标 200 章、起点默认写作法", () => {
    const profile = DEFAULT_PACING_PROFILE;
    expect(profile.chapterWordCount).toBe(3_000);
    expect(profile.targetChapters).toBe(200);
    expect(profile.writingMethodId).toBe("webnovel-qidian");
    expect(pacingChapters(profile, "localStallWords")).toBe(4);
    expect(pacingChapters(profile, "readerMemoryWords")).toBe(20);
    expect(pacingChapters(profile, "remindLimit")).toBe(3);
    expect(profile.values.localStallWords.origin).toBe("default");
  });

  it("每章字数变化时章数随之换算", () => {
    const profile = resolvePacingProfile({ bookId: "b", bookConfig: { chapterWordCount: 6_000 } });
    expect(pacingChapters(profile, "climaxMidWords")).toBe(5);
  });

  it("优先级：作者覆写 > 写作法锚点 > 默认", () => {
    const methodOnly = resolvePacingProfile({
      bookId: "b",
      method: { methodId: "m", values: { arcLengthWords: { value: 12_000, source: { book: "测试书" } } } },
    });
    expect(methodOnly.values.arcLengthWords).toMatchObject({ value: 12_000, origin: "method", methodId: "m" });

    const both = resolvePacingProfile({
      bookId: "b",
      bookConfig: { pacingOverrides: { arcLengthWords: 9_000 } },
      method: { methodId: "m", values: { arcLengthWords: { value: 12_000, source: { book: "测试书" } } } },
    });
    expect(both.values.arcLengthWords).toMatchObject({ value: 9_000, origin: "author" });
  });

  it("旧字段 foreshadowDebtThresholds 按章数映射为字数覆写，pacingOverrides 优先", () => {
    const legacy = resolvePacingProfile({ bookId: "b", bookConfig: { foreshadowDebtThresholds: { watchChapters: 6, overdueChapters: 15 } } });
    expect(legacy.values.foreshadowWatchWords).toMatchObject({ value: 18_000, origin: "author" });
    expect(pacingChapters(legacy, "foreshadowOverdueWords")).toBe(15);

    const newer = resolvePacingProfile({
      bookId: "b",
      bookConfig: { foreshadowDebtThresholds: { watchChapters: 6, overdueChapters: 15 }, pacingOverrides: { foreshadowWatchWords: 9_000 } },
    });
    expect(newer.values.foreshadowWatchWords.value).toBe(9_000);
  });

  it("未知 id、越界与非数字的覆写被忽略，不抛错", () => {
    const profile = resolvePacingProfile({
      bookId: "b",
      bookConfig: { pacingOverrides: { unknownRule: 1, convergenceRatio: 3, localStallWords: "很多", remindLimit: 5 } },
    });
    expect(profile.values.convergenceRatio.origin).toBe("default");
    expect(profile.values.localStallWords.origin).toBe("default");
    expect(pacingValue(profile, "remindLimit")).toBe(5);
  });

  it("非法的每章字数与目标章数回落默认", () => {
    const profile = resolvePacingProfile({ bookId: "b", bookConfig: { chapterWordCount: -1, targetChapters: 0, writingMethodId: "  " } });
    expect(profile.chapterWordCount).toBe(3_000);
    expect(profile.targetChapters).toBe(200);
    expect(profile.writingMethodId).toBe("webnovel-qidian");
  });

  it("比例规则不能直接换算章数", () => {
    expect(() => pacingChapters(DEFAULT_PACING_PROFILE, "convergenceRatio")).toThrow(/ratioToChapter/);
  });
});

describe("loadPacingProfile", () => {
  it("注入 book.json 与写作法覆写时按同一优先级解析", async () => {
    const profile = await loadPacingProfile({
      bookId: "b",
      bookRoot: "/not-exist",
      bookConfig: { chapterWordCount: 2_500, writingMethodId: "snowflake" },
      method: { methodId: "snowflake", values: { convergenceRatio: { value: 0.7, source: { book: "雪花写作法" } } } },
    });
    expect(profile.chapterWordCount).toBe(2_500);
    expect(profile.writingMethodId).toBe("snowflake");
    expect(profile.values.convergenceRatio).toMatchObject({ value: 0.7, origin: "method" });
    expect(profile.currentVolume).toBeUndefined();
  });

  it("book.json 不存在时按默认值，不抛错", async () => {
    const profile = await loadPacingProfile({ bookId: "b", bookRoot: "/definitely/not/here" });
    expect(profile.chapterWordCount).toBe(3_000);
    expect(profile.values.localStallWords.origin).toBe("default");
  });
});
