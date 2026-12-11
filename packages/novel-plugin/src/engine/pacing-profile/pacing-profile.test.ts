import { describe, expect, it } from "vitest";

import {
  DEFAULT_PACING_PROFILE,
  PACING_PRESETS,
  PACING_PRESET_IDS,
  PACING_RULES,
  PACING_RULE_IDS,
  hasAuthorPacingOverrides,
  loadPacingProfile,
  pacingChapters,
  pacingValue,
  ratioToChapter,
  resolvePacingPresetSelection,
  resolvePacingProfile,
  wordsToChapters,
} from "./index.js";
import { pacingProfileFromPayload, pacingProfileToPayload } from "./payload.js";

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

describe("本书节奏档位", () => {
  it("档位只覆写已登记的字数规律且都在范围内；「标准」不覆写；说明里不出现数字", () => {
    expect(PACING_PRESET_IDS).toEqual(["brisk", "standard", "slow-burn"]);
    expect(Object.keys(PACING_PRESETS.standard.values)).toHaveLength(0);
    for (const id of PACING_PRESET_IDS) {
      const preset = PACING_PRESETS[id];
      expect(preset.description).not.toMatch(/\d/);
      for (const [ruleId, value] of Object.entries(preset.values)) {
        const rule = PACING_RULES[ruleId as keyof typeof PACING_RULES];
        expect(rule.unit).toBe("words");
        expect(value).toBeGreaterThanOrEqual(rule.min);
        expect(value).toBeLessThanOrEqual(rule.max);
      }
      // 伏笔留意线必须早于逾期线
      const watch = preset.values.foreshadowWatchWords ?? PACING_RULES.foreshadowWatchWords.defaultValue;
      const overdue = preset.values.foreshadowOverdueWords ?? PACING_RULES.foreshadowOverdueWords.defaultValue;
      expect(watch).toBeLessThan(overdue);
    }
  });

  it("快节奏比标准紧、慢热比标准松", () => {
    for (const [ruleId, value] of Object.entries(PACING_PRESETS.brisk.values)) {
      expect(value).toBeLessThan(PACING_RULES[ruleId as keyof typeof PACING_RULES].defaultValue);
      expect(PACING_PRESETS["slow-burn"].values[ruleId as keyof typeof PACING_RULES]).toBeGreaterThan(PACING_RULES[ruleId as keyof typeof PACING_RULES].defaultValue);
    }
  });

  it("优先级：作者手调 > 档位 > 写作法 > 默认", () => {
    const profile = resolvePacingProfile({
      bookId: "b",
      bookConfig: { chapterWordCount: 3_000, pacingPreset: "slow-burn", pacingOverrides: { climaxMidWords: 33_000 } },
      method: { methodId: "m", values: { climaxSmallWords: { value: 12_000, source: { book: "某写作法" } }, convergenceRatio: { value: 0.8, source: { book: "某写作法" } } } },
    });
    expect(profile.values.climaxMidWords).toMatchObject({ value: 33_000, origin: "author" });
    expect(profile.values.climaxSmallWords).toMatchObject({ value: 15_000, origin: "preset", presetId: "slow-burn" });
    expect(profile.values.convergenceRatio).toMatchObject({ value: 0.8, origin: "method" });
    expect(profile.values.readerMemoryWords).toMatchObject({ origin: "default" });
    expect(pacingChapters(profile, "foreshadowOverdueWords")).toBe(20);
    // 留有手调数值时档位显示为「自定义」，手调值照旧生效
    expect(profile.pacingPreset).toBe("custom");
  });

  it("档位读取：缺省或不认识的值按标准；旧伏笔阈值也算手调", () => {
    expect(resolvePacingPresetSelection({})).toBe("standard");
    expect(resolvePacingPresetSelection({ pacingPreset: "turbo" })).toBe("standard");
    expect(resolvePacingPresetSelection({ pacingPreset: "brisk" })).toBe("brisk");
    expect(resolvePacingPresetSelection({ pacingPreset: "brisk", foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 } })).toBe("custom");
    // 越界或未登记的覆写会被解析忽略，不算自定义
    expect(hasAuthorPacingOverrides({ pacingOverrides: { nope: 1, localStallWords: 1 } })).toBe(false);
    expect(resolvePacingProfile({ bookId: "b", bookConfig: { pacingPreset: "turbo" } }).values.localStallWords.origin).toBe("default");
  });

  it("接口载荷只带生效档位与恢复标记，不泄漏停用的手调数值", () => {
    const bookConfig = {
      pacingPreset: "brisk",
      inactivePacingCustom: {
        pacingPreset: "slow-burn",
        pacingOverrides: { localStallWords: 20_000 },
        foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 },
      },
    };
    const profile = resolvePacingProfile({ bookId: "b", bookConfig });
    expect(hasAuthorPacingOverrides(bookConfig)).toBe(false);
    expect(profile.values.foreshadowOverdueWords).toMatchObject({ value: 20_000, origin: "preset", presetId: "brisk" });
    const payload = pacingProfileToPayload(profile);
    expect(payload).toMatchObject({ pacingPreset: "brisk", hasInactiveCustomPacing: true });
    expect(payload).not.toHaveProperty("inactivePacingCustom");
    const restored = pacingProfileFromPayload(payload);
    expect(restored).toMatchObject({ pacingPreset: "brisk", hasInactiveCustomPacing: true });
    expect(restored.values.localStallWords).toMatchObject({ value: 6_000, origin: "preset", presetId: "brisk" });
    expect(pacingProfileFromPayload({ ...payload, pacingPreset: "weird" as never }).pacingPreset).toBe("standard");
  });
});
