/**
 * 伏笔债务多入口一致性收敛测试 (Task A2)
 *
 * 验证：
 * 1. 领域纯函数 `foreshadow-debts.ts`
 * 2. 经纬兼容层 `foreshadowing-debt.ts`
 *
 * 两个入口针对相同伏笔 fixture 给出完全一致的判定结果（不存在阈值割裂）。
 * （原故事推进看板 story-progress-board.ts 已随旧推进侧栏下线删除。）
 */

import { describe, expect, it } from "vitest";

import {
  buildForeshadowDebts,
  debtUrgency,
  DEBT_OVERDUE_CHAPTERS,
  DEBT_WATCH_CHAPTERS,
  foreshadowDebtThresholdsForBook,
  type ForeshadowDebtUrgency,
} from "./foreshadow-debts";

import {
  computeForeshadowingDebt,
  FORESHADOWING_DEBT_THRESHOLD,
  FORESHADOWING_DUE_SOON_THRESHOLD,
  type ForeshadowingDebtLevel,
} from "../jingwei/foreshadowing-debt";

describe("伏笔债务统一口径一致性验证", () => {
  it("常量阈值定义 100% 同步", () => {
    expect(FORESHADOWING_DEBT_THRESHOLD).toBe(DEBT_OVERDUE_CHAPTERS);
    expect(FORESHADOWING_DUE_SOON_THRESHOLD).toBe(DEBT_WATCH_CHAPTERS);
    // 节奏档案规则默认（每章 3000 字）：留意 1 万字 → 4 章，逾期 3 万字 → 10 章。
    expect(DEBT_WATCH_CHAPTERS).toBe(4);
    expect(DEBT_OVERDUE_CHAPTERS).toBe(10);
  });

  const levelToUrgency = (level: ForeshadowingDebtLevel): ForeshadowDebtUrgency => {
    switch (level) {
      case "overdue":
        return "overdue";
      case "due-soon":
        return "watch";
      case "fresh":
      case "settled":
      case "unknown":
      default:
        return "ok";
    }
  };

  it("不同悬置章数下，foreshadow-debts 与 computeForeshadowingDebt 判定完全一致", () => {
    const currentChapter = 30;

    const testFixtures = [
      { id: "1", title: "刚刚埋下", planted: 28, expectedUrgency: "ok" as const },
      { id: "2", title: "安全区间", planted: 27, expectedUrgency: "ok" as const },        // 30 - 27 = 3
      { id: "3", title: "刚触达提醒线", planted: 26, expectedUrgency: "watch" as const }, // 30 - 26 = 4
      { id: "4", title: "临期提醒区间", planted: 21, expectedUrgency: "watch" as const }, // 30 - 21 = 9
      { id: "5", title: "刚超期", planted: 20, expectedUrgency: "overdue" as const },     // 30 - 20 = 10
      { id: "6", title: "深度超期", planted: 5, expectedUrgency: "overdue" as const },      // 30 - 5 = 25
    ];

    for (const fixture of testFixtures) {
      // 1. 领域纯函数判定
      const gap = currentChapter - fixture.planted;
      const urgency1 = debtUrgency("planted", gap);

      // 2. 经纬适配层判定
      const debt2 = computeForeshadowingDebt({
        plantedChapter: fixture.planted,
        currentChapter,
      });
      const urgency2 = levelToUrgency(debt2.level);

      // 3. 全局 buildForeshadowDebts 判定
      const debts3 = buildForeshadowDebts(
        [
          {
            id: fixture.id,
            title: fixture.title,
            fields: { plantedChapter: fixture.planted, status: "planted" },
          },
        ],
        currentChapter,
      );
      const urgency3 = debts3[0]!.urgency;

      expect(urgency1).toBe(fixture.expectedUrgency);
      expect(urgency2).toBe(fixture.expectedUrgency);
      expect(urgency3).toBe(fixture.expectedUrgency);
    }
  });

  it("已回收伏笔在所有入口均判定为安全无债务", () => {
    const currentChapter = 50;
    const planted = 10; // 悬置 40 章，但已回收

    const urgency1 = debtUrgency("paid_off", currentChapter - planted);
    const debt2 = computeForeshadowingDebt({
      plantedChapter: planted,
      currentChapter,
      settled: true,
    });
    const debts3 = buildForeshadowDebts(
      [
        {
          id: "settled-1",
          title: "旧伏笔",
          fields: { plantedChapter: planted, payoffChapter: 25, status: "paid_off" },
        },
      ],
      currentChapter,
    );

    expect(urgency1).toBe("ok");
    expect(debt2.level).toBe("settled");
    expect(levelToUrgency(debt2.level)).toBe("ok");
    expect(debts3[0]!.urgency).toBe("ok");
  });
});

describe("伏笔自身回收窗口优先于悬置阈值", () => {
  const entry = (id: string, fields: Record<string, unknown>) => ({ id, title: id, fields: { status: "planted", plantedChapter: 1, ...fields } });

  it("约定回收章：到期前 2 章（6000 字）进入 watch，过了区间终点判 overdue，之前为 ok（即使悬置很久）", () => {
    const urgencyAt = (current: number, fields: Record<string, unknown>) => buildForeshadowDebts([entry("x", fields)], current)[0]!.urgency;
    expect(urgencyAt(50, { targetChapter: 60 })).toBe("ok"); // 悬置 49 章，但约定第 60 章回收
    expect(urgencyAt(58, { targetChapter: 60 })).toBe("watch");
    expect(urgencyAt(60, { targetChapter: 60 })).toBe("watch");
    expect(urgencyAt(61, { targetChapter: 60 })).toBe("overdue");
    expect(urgencyAt(70, { targetRange: "60-80" })).toBe("watch");
    expect(urgencyAt(81, { targetRange: "60-80" })).toBe("overdue");
  });

  it("按书换算：每章 6000 字时留意线 1 万字 → 2 章、逾期 3 万字 → 5 章；pacingOverrides 优先于旧字段", () => {
    expect(foreshadowDebtThresholdsForBook({ chapterWordCount: 6000 })).toMatchObject({ watchChapters: 2, overdueChapters: 5, dueWindowChapters: 1 });
    expect(foreshadowDebtThresholdsForBook({
      foreshadowDebtThresholds: { watchChapters: 3, overdueChapters: 9 },
      pacingOverrides: { foreshadowOverdueWords: 60000 },
    })).toMatchObject({ watchChapters: 3, overdueChapters: 20 });
    // 旧字段不合法（watch ≥ overdue）整组忽略
    expect(foreshadowDebtThresholdsForBook({ foreshadowDebtThresholds: { watchChapters: 9, overdueChapters: 3 } }))
      .toMatchObject({ watchChapters: 4, overdueChapters: 10 });
  });
});
