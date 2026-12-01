import { describe, expect, it } from "vitest";

import { summarizeArcs } from "../../../handlers/arc-character.js";
import { resolvePacingProfile } from "../../pacing-profile/profile.js";
import type { CharacterArc } from "./arc-types.js";
import { arcStallChapters, detectStagnantArc } from "./character-arc-tracker.js";

const arc: CharacterArc = {
  characterId: "char-han",
  arcType: "positive-growth",
  startPoint: "胆小",
  endPoint: "担当",
  currentPhase: "试探",
  beats: [{ chapter: 10, event: "第一次出手", change: "敢于担责", direction: "advance" }],
};

describe("角色弧停滞线（节奏档案 arcStallWords）", () => {
  it("缺省按规则默认换算（1.5 万字 ÷ 3000 字/章 = 5 章），作者覆写改变判定", () => {
    expect(arcStallChapters()).toBe(5);
    expect(detectStagnantArc(arc, 15)?.stalledChapters).toBe(5);
    expect(detectStagnantArc(arc, 14)).toBeNull();
    const relaxed = resolvePacingProfile({ bookId: "b", bookConfig: { pacingOverrides: { arcStallWords: 30_000 } } });
    expect(arcStallChapters(relaxed)).toBe(10);
    expect(detectStagnantArc(arc, 15, arcStallChapters(relaxed))).toBeNull();
  });

  it("summarizeArcs：显式 stagnantThreshold > 本书档案 > 规则默认", () => {
    const record = {
      characterId: "char-han",
      arcType: "positive",
      startingState: "胆小",
      endingState: "担当",
      currentPosition: "试探",
      keyTurningPointsJson: JSON.stringify(arc.beats),
    };
    const names = new Map([["char-han", "韩立"]]);
    const stalled = (extra: Partial<Parameters<typeof summarizeArcs>[0]> = {}) =>
      summarizeArcs({ arcs: [record], names, currentChapter: 16, ...extra }).warnings.some((warning) => warning.includes("无弧线推进"));
    expect(stalled()).toBe(true);
    const relaxed = resolvePacingProfile({ bookId: "b", bookConfig: { pacingOverrides: { arcStallWords: 30_000 } } });
    expect(stalled({ pacingProfile: relaxed })).toBe(false);
    expect(stalled({ pacingProfile: relaxed, stagnantThreshold: 3 })).toBe(true);
  });
});
