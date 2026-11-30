import { describe, expect, it } from "vitest";

import {
  disclosureAtChapter,
  isVisibleAtChapter,
  parseVisibilityRule,
} from "../jingwei/context/visibility-filter.js";
import { explainDisclosureLeak, resolveDisclosureState } from "./disclosure-state.js";

describe("disclosure-state", () => {
  it("按 rumoredFromChapter 与 visibleAfterChapter 正确切分三态边界", () => {
    const override = { rumoredFromChapter: 8, visibleAfterChapter: 30 };

    expect(resolveDisclosureState({ override, chapter: 7 })).toEqual({
      state: "hidden",
      source: "override",
      rumoredChapter: 8,
      revealedChapter: 30,
      retired: false,
    });
    expect(resolveDisclosureState({ override, chapter: 8 })).toEqual({
      state: "rumored",
      source: "override",
      rumoredChapter: 8,
      revealedChapter: 30,
      retired: false,
    });
    expect(resolveDisclosureState({ override, chapter: 29 }).state).toBe("rumored");
    expect(resolveDisclosureState({ override, chapter: 30 })).toEqual({
      state: "revealed",
      source: "override",
      rumoredChapter: 8,
      revealedChapter: 30,
      retired: false,
    });
  });

  it("作者覆写优先于动态记忆派生", () => {
    const res = resolveDisclosureState({
      override: { visibleAfterChapter: 30 },
      derived: { firstMentionChapter: 2, firstVisitChapter: 3, isLocation: true },
      chapter: 10,
    });
    expect(res.source).toBe("override");
    expect(res.state).toBe("hidden");
  });

  it("地点无覆写时按首现为传闻、到访为已揭示派生", () => {
    const derived = { firstMentionChapter: 2, firstVisitChapter: 5, isLocation: true };
    expect(resolveDisclosureState({ derived, chapter: 1 }).state).toBe("hidden");
    expect(resolveDisclosureState({ derived, chapter: 2 })).toMatchObject({
      state: "rumored",
      source: "derived",
      rumoredChapter: 2,
      revealedChapter: 5,
    });
    expect(resolveDisclosureState({ derived, chapter: 4 }).state).toBe("rumored");
    expect(resolveDisclosureState({ derived, chapter: 5 })).toMatchObject({
      state: "revealed",
      source: "derived",
      revealedChapter: 5,
    });
  });

  it("非地点无覆写时首现即 revealed", () => {
    const derived = { firstMentionChapter: 4, isLocation: false };
    expect(resolveDisclosureState({ derived, chapter: 3 }).state).toBe("hidden");
    expect(resolveDisclosureState({ derived, chapter: 4 }).state).toBe("revealed");
  });

  it("visibleUntilChapter 退场标记独立于三态", () => {
    const res = resolveDisclosureState({
      override: { visibleAfterChapter: 2, visibleUntilChapter: 10 },
      chapter: 11,
    });
    expect(res.state).toBe("revealed");
    expect(res.retired).toBe(true);
  });

  it("explainDisclosureLeak 生成完整三段解释", () => {
    const exp = explainDisclosureLeak({
      title: "玄冥殿",
      chapter: 6,
      visibleAfterChapter: 30,
      hitText: "玄冥殿",
    });
    expect(exp.whatHappened).toContain("玄冥殿");
    expect(exp.whatHappened).toContain("第 6 章");
    expect(exp.whatHappened).toContain("第 30 章");
    expect(exp.whyItMatters.length).toBeGreaterThan(8);
    expect(exp.suggestedAction).toContain("忽略此条");
  });
});

describe("visibility-filter disclosure compatibility", () => {
  it("兼容 snake_case 与 camelCase 的 rumoredFromChapter", () => {
    const rule = parseVisibilityRule(JSON.stringify({
      type: "tracked",
      rumored_from_chapter: 5,
      visible_after_chapter: 20,
    }));
    expect(rule.rumoredFromChapter).toBe(5);
    expect(rule.visibleAfterChapter).toBe(20);
  });

  it("isVisibleAtChapter 在传闻期仍返回 false，保证现有读取方零行为漂移", () => {
    const entry = {
      visibilityRule: { type: "tracked" as const, rumoredFromChapter: 5, visibleAfterChapter: 20 },
    };
    expect(disclosureAtChapter(entry, 4).state).toBe("hidden");
    expect(disclosureAtChapter(entry, 10).state).toBe("rumored");
    expect(isVisibleAtChapter(entry, 10)).toBe(false);
    expect(isVisibleAtChapter(entry, 20)).toBe(true);
  });
});
