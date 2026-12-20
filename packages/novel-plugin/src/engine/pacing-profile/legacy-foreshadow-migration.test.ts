import { describe, expect, it } from "vitest";

import { foldLegacyForeshadowThresholdsIntoPacing } from "./legacy-foreshadow-migration.js";
import { hasAuthorPacingOverrides, resolvePacingProfile, restoreInactivePacingCustom } from "./profile.js";

describe("旧伏笔阈值字段折进 pacingOverrides", () => {
  it("没有旧字段时返回 null，调用方不写盘", () => {
    expect(foldLegacyForeshadowThresholdsIntoPacing({ chapterWordCount: 3000, pacingOverrides: { foreshadowWatchWords: 9000 } })).toBeNull();
  });

  it("合法旧值按每章字数换算成字数覆写，并删掉旧字段", () => {
    const next = foldLegacyForeshadowThresholdsIntoPacing({
      title: "书", chapterWordCount: 2000, foreshadowDebtThresholds: { watchChapters: 5, overdueChapters: 12 },
    });
    expect(next).toEqual({ title: "书", chapterWordCount: 2000, pacingOverrides: { foreshadowWatchWords: 10_000, foreshadowOverdueWords: 24_000 } });
  });

  it("作者已在 pacingOverrides 设过的规则不被旧值覆盖", () => {
    const next = foldLegacyForeshadowThresholdsIntoPacing({
      chapterWordCount: 3000,
      pacingOverrides: { foreshadowWatchWords: 6000 },
      foreshadowDebtThresholds: { watchChapters: 4, overdueChapters: 10 },
    });
    expect(next?.pacingOverrides).toEqual({ foreshadowWatchWords: 6000, foreshadowOverdueWords: 30_000 });
  });

  it("不合法的旧值（留意线不小于逾期线）整组拿掉，不变成覆写", () => {
    const next = foldLegacyForeshadowThresholdsIntoPacing({ chapterWordCount: 3000, foreshadowDebtThresholds: { watchChapters: 10, overdueChapters: 4 } });
    expect(next).toEqual({ chapterWordCount: 3000 });
  });

  it("停用的自定义副本里的旧字段同样折算，恢复自定义后拿到新字段", () => {
    const config = {
      chapterWordCount: 3000,
      pacingPreset: "fast",
      inactivePacingCustom: { foreshadowDebtThresholds: { watchChapters: 4, overdueChapters: 10 } },
    };
    const next = foldLegacyForeshadowThresholdsIntoPacing(config);
    expect(next?.inactivePacingCustom).toEqual({ pacingOverrides: { foreshadowWatchWords: 12_000, foreshadowOverdueWords: 30_000 } });
    expect(restoreInactivePacingCustom(config)).toMatchObject({ pacingOverrides: { foreshadowWatchWords: 12_000, foreshadowOverdueWords: 30_000 } });
    expect(restoreInactivePacingCustom(config)).not.toHaveProperty("foreshadowDebtThresholds");
  });

  it("未迁移的书解析节奏档案时结果与迁移后一致", () => {
    const legacy = { chapterWordCount: 3000, foreshadowDebtThresholds: { watchChapters: 6, overdueChapters: 15 } };
    const migrated = foldLegacyForeshadowThresholdsIntoPacing(legacy)!;
    expect(hasAuthorPacingOverrides(legacy)).toBe(true);
    const before = resolvePacingProfile({ bookId: "b", bookConfig: legacy });
    const after = resolvePacingProfile({ bookId: "b", bookConfig: migrated });
    expect(before.values).toEqual(after.values);
    expect(before.pacingPreset).toBe("custom");
  });
});
