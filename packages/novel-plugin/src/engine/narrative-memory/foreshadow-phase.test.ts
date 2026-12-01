import { describe, expect, it } from "vitest";

import { resolvePacingProfile } from "../pacing-profile/index.js";
import { foreshadowPhase, selectDormantHooks, selectDueHooks, type DueHookInput } from "./foreshadow-phase.js";

describe("foreshadowPhase（T2 收敛沙漏）", () => {
  it("按 current/targetChapters 推导三阶段", () => {
    expect(foreshadowPhase(50, 200)).toBe("development");
    expect(foreshadowPhase(150, 200)).toBe("convergence"); // 75%
    expect(foreshadowPhase(190, 200)).toBe("finale"); // 95%
    expect(foreshadowPhase(200, 200)).toBe("finale");
  });

  it("无基线（target 缺失/非法/章号非法）按 development 跳过守卫", () => {
    expect(foreshadowPhase(180, undefined)).toBe("development");
    expect(foreshadowPhase(180, 0)).toBe("development");
    expect(foreshadowPhase(-1, 200)).toBe("development");
  });

  it("终局按全书剩余字数换算：默认 3 万字 ÷ 3000 = 最后 10 章；每章 6000 字时为最后 5 章", () => {
    expect(foreshadowPhase(189, 200)).toBe("convergence");
    expect(foreshadowPhase(190, 200)).toBe("finale");
    const longChapters = resolvePacingProfile({ bookId: "b", bookConfig: { chapterWordCount: 6000 } });
    expect(foreshadowPhase(194, 200, longChapters)).toBe("convergence");
    expect(foreshadowPhase(195, 200, longChapters)).toBe("finale");
  });

  it("有当前卷时收敛按卷套用（卷末 25%），终局仍按全书", () => {
    const profile = resolvePacingProfile({ bookId: "b", currentVolume: { from: 101, to: 160 } });
    // 卷 101–160 共 60 章，75% → 第 145 章
    expect(foreshadowPhase(144, 400, profile)).toBe("development");
    expect(foreshadowPhase(145, 400, profile)).toBe("convergence");
  });

  it("作者覆写收敛比例；targetChapters 缺省时取档案的 targetChapters", () => {
    const profile = resolvePacingProfile({ bookId: "b", bookConfig: { targetChapters: 100, pacingOverrides: { convergenceRatio: 0.5 } } });
    expect(foreshadowPhase(49, null, profile)).toBe("development");
    expect(foreshadowPhase(50, null, profile)).toBe("convergence");
  });

  it("到期窗口与提醒条数来自档案", () => {
    const profile = resolvePacingProfile({ bookId: "b", bookConfig: { pacingOverrides: { foreshadowDueWindowWords: 15000, remindLimit: 1 } } });
    const due = selectDueHooks([
      { title: "a", status: "已埋设", targetChapter: 15 },
      { title: "b", status: "已埋设", targetChapter: 14 },
    ], 10, { profile });
    expect(due.map((hook) => hook.title)).toEqual(["b"]);
  });
});

describe("selectDueHooks（T2 到期窗口 top3）", () => {
  const base: DueHookInput = { title: "x", status: "已埋设" };

  it("只收未回收且 targetChapter ∈ [1, current+2]，过期在前升序，截取 top3", () => {
    const entries: DueHookInput[] = [
      { ...base, title: "未来太远", targetChapter: 50 },
      { ...base, title: "已过期最久", targetChapter: 3 },
      { ...base, title: "窗口边缘", targetChapter: 12 }, // current10+2
      { ...base, title: "已回收不算", status: "已回收", targetChapter: 2 },
      { ...base, title: "无排期不算" },
      { ...base, title: "过期次之", targetChapter: 5 },
      { ...base, title: "窗口内第一", targetChapter: 11 },
    ];
    const due = selectDueHooks(entries, 10);
    expect(due.map((hook) => hook.title)).toEqual(["已过期最久", "过期次之", "窗口内第一"]);
    expect(due[0]?.dueChapter).toBe(3);
  });

  it("第五态唤醒中参与召回；废弃不参与", () => {
    const entries: DueHookInput[] = [
      { ...base, title: "唤醒甲", status: "唤醒中", targetChapter: 11 },
      { ...base, title: "废弃乙", status: "已废弃", targetChapter: 10 },
    ];
    const due = selectDueHooks(entries, 10);
    expect(due.map((hook) => hook.title)).toEqual(["唤醒甲"]);
  });

  it("includes CFPG triggered status in the due window", () => {
    const due = selectDueHooks([
      { title: "上膛", status: "triggered", targetChapter: 10 },
      { title: "已收", status: "paid_off", targetChapter: 9 },
    ], 10);
    expect(due.map((hook) => hook.title)).toEqual(["上膛"]);
  });

  it("current 很小（即将写第 1 章）时窗口 [1,3] 正常召回开篇钩子", () => {
    const due = selectDueHooks([{ ...base, title: "a", targetChapter: 1 }], 0);
    // current=0 语义是「即将写第 1 章」：窗口 = 0+2，target 1 命中。
    expect(due.map((hook) => hook.title)).toEqual(["a"]);
  });
});

describe("selectDormantHooks（长线伏笔休眠提醒）", () => {
  const base = { status: "已埋设" };

  it("第 5 章埋下、无 targetChapter、此后没推进的伏笔，写第 300 章时被提醒", () => {
    const dormant = selectDormantHooks([{ ...base, title: "玉佩来历", setupChapter: 5 }], 300);
    expect(dormant.map((hook) => hook.title)).toEqual(["玉佩来历"]);
    expect(dormant[0]).toMatchObject({ idleChapters: 295, setupChapter: 5 });
  });

  it("推进记录在阈值内的不提醒；阈值可配置", () => {
    const entries = [{ ...base, title: "近推进", setupChapter: 5, lastProgressChapter: 290 }];
    expect(selectDormantHooks(entries, 300)).toEqual([]);
    expect(selectDormantHooks(entries, 300, { thresholdChapters: 5 }).map((hook) => hook.title)).toEqual(["近推进"]);
  });

  it("埋得越久、重要度越高越优先；只取少量", () => {
    const dormant = selectDormantHooks([
      { ...base, title: "新埋", setupChapter: 200 },
      { ...base, title: "旧埋", setupChapter: 10 },
      { ...base, title: "旧埋且重要", setupChapter: 12, importance: 95 },
      { ...base, title: "最旧", setupChapter: 1 },
    ], 300, { limit: 3 });
    expect(dormant.map((hook) => hook.title)).toEqual(["旧埋且重要", "最旧", "旧埋"]);
  });

  it("已回收 / 已废弃 / 埋设章在当前章之后（修旧章时的未来伏笔）不提醒；进入到期窗口的交给到期提醒", () => {
    expect(selectDormantHooks([
      { status: "已回收", title: "收了", setupChapter: 5 },
      { status: "已废弃", title: "弃了", setupChapter: 5 },
      { ...base, title: "未来", setupChapter: 150 },
      { ...base, title: "快到期", setupChapter: 5, targetChapter: 101 },
      { ...base, title: "没章号" },
    ], 100)).toEqual([]);
  });
});
