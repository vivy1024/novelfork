import { describe, expect, it } from "vitest";
import { createStorageDatabase } from "@vivy1024/novelfork-core/storage";

import { isMustHaveCard, MUST_HAVE_TAG, packNarrativeContext } from "./budget.js";
import { buildNarrativeContext } from "./build-narrative-context.js";
import { buildCandidateIndexEntries, renderCandidateIndexDirectory } from "./context-index-card.js";
import { findHardOverflowWarning } from "./overflow-guard.js";
import { scoreNarrativeContextCard } from "./scoring.js";
import { ensureNarrativeMemorySchema } from "./storage.js";
import { NarrativeContextCardSchema, type NarrativeContextCard } from "./types.js";
import type { PreflightSpatialSummary } from "../world-map/spatial-memory-sync.js";

function makeCard(overrides: Partial<NarrativeContextCard> & Pick<NarrativeContextCard, "id" | "channel" | "title">): NarrativeContextCard {
  const content = overrides.content ?? "默认测试内容".repeat(20);
  return NarrativeContextCardSchema.parse({
    bookId: "book-two-tier",
    sourceType: "fact",
    sourceId: overrides.id,
    content,
    normal: content.slice(0, 60),
    summary: content.slice(0, 30),
    brief: content.slice(0, 15),
    tags: [],
    entities: [],
    priority: 50,
    importance: 50,
    accessCount: 0,
    reason: "test",
    estimatedTokens: 120,
    ...overrides,
  });
}

describe("两档注入 + 统一候选池 + 索引卡", () => {
  it("必带档在紧预算下一条不丢，装不下时给出诚实报错", () => {
    const mustHard = makeCard({
      id: "must-hard",
      channel: "hard",
      title: "世界铁律",
      tags: ["hard", MUST_HAVE_TAG],
      estimatedTokens: 150,
      brief: "铁律不可违背".repeat(10),
    });
    const mustKnowledge = makeCard({
      id: "must-knowledge",
      channel: "knowledge",
      title: "林晚知情边界",
      estimatedTokens: 150,
      brief: "林晚不知道幕后黑手".repeat(10),
    });
    const mustDueHook = makeCard({
      id: "must-due-hook",
      channel: "hooks",
      title: "到期伏笔：玉佩真相",
      tags: ["due-hook"],
      estimatedTokens: 150,
      brief: "玉佩真相必须本章回收".repeat(10),
    });
    const poolFact = makeCard({
      id: "pool-fact",
      channel: "facts",
      title: "普通路人事实",
      estimatedTokens: 100,
    });

    expect(isMustHaveCard(mustHard)).toBe(true);
    expect(isMustHaveCard(mustKnowledge)).toBe(true);
    expect(isMustHaveCard(mustDueHook)).toBe(true);
    expect(isMustHaveCard(poolFact)).toBe(false);

    // 极紧预算（20 token）：必带档 3 条全部保留（降档），绝不丢弃，且产出诚实溢出告警；候选池被丢入目录
    const packed = packNarrativeContext([mustHard, mustKnowledge, mustDueHook, poolFact], { maxTokens: 20 });
    const keptIds = packed.cards.map((c) => c.card.id);
    expect(keptIds).toContain("must-hard");
    expect(keptIds).toContain("must-knowledge");
    expect(keptIds).toContain("must-due-hook");
    expect(keptIds).not.toContain("pool-fact");
    expect(packed.droppedCards.map((c) => c.id)).toEqual(["pool-fact"]);
    expect(findHardOverflowWarning(packed.warnings)).toBeTruthy();
  });

  it("统一候选池按 相关度 × 重要度 × 新近度 排序并贪心装满剩余预算", () => {
    const highRelRecent = scoreNarrativeContextCard(
      makeCard({
        id: "high-rel-recent",
        channel: "facts",
        title: "林晚在青州受伤",
        content: "林晚在青州暗巷遭到伏击，左肩受伤。",
        entities: ["林晚", "青州"],
        importance: 80,
        priority: 75,
        validFromChapter: 19,
        estimatedTokens: 100,
      }),
      { currentChapter: 20, queryEntities: ["林晚"], sceneKeywords: ["青州", "伏击"] },
    );
    const lowRelOld = scoreNarrativeContextCard(
      makeCard({
        id: "low-rel-old",
        channel: "style",
        title: "早期风景描写",
        content: "第一章的山谷风景。",
        entities: ["路人甲"],
        importance: 30,
        priority: 20,
        validFromChapter: 1,
        estimatedTokens: 100,
      }),
      { currentChapter: 20, queryEntities: ["林晚"], sceneKeywords: ["青州", "伏击"] },
    );

    expect(highRelRecent.score!).toBeGreaterThan(lowRelOld.score!);
    expect(highRelRecent.scoreBreakdown?.relevanceFactor).toBeGreaterThan(lowRelOld.scoreBreakdown?.relevanceFactor ?? 0);
    expect(highRelRecent.scoreBreakdown?.recencyFactor).toBeGreaterThan(lowRelOld.scoreBreakdown?.recencyFactor ?? 0);

    // 预算只够装 1 张卡（100 token）：高分卡胜出，低分卡落入 droppedCards
    const packed = packNarrativeContext([lowRelOld, highRelRecent], { maxTokens: 100 });
    expect(packed.cards.map((c) => c.card.id)).toEqual(["high-rel-recent"]);
    expect(packed.droppedCards.map((c) => c.id)).toEqual(["low-rel-old"]);
  });

  it("作者意图三件套与空间上下文均进入必带档并计入同一预算，且空间信息不重复", async () => {
    const storage = createStorageDatabase({ databasePath: ":memory:" });
    try {
      ensureNarrativeMemorySchema(storage);
      const spatialSummary: PreflightSpatialSummary = {
        characterLocations: [
          {
            characterName: "林晚",
            locationId: "loc-1",
            locationName: "青州暗巷",
            sinceChapter: 9,
            regionName: "青州",
            controllingFactionName: "青云宗",
            adjacentLandmarks: [],
            pinSource: "narrative-memory",
          },
          {
            characterName: "顾沉",
            locationId: "loc-2",
            locationName: "京城皇宫",
            sinceChapter: 5,
            regionName: "京城",
            adjacentLandmarks: [],
            pinSource: "narrative-memory",
          },
        ],
        locationMemories: [
          {
            locationId: "loc-1",
            locationName: "青州暗巷",
            lastSeenChapter: 9,
            latestStateSummary: "昨夜发生过刺杀",
            openChanges: [],
            chapters: [],
          },
          {
            locationId: "loc-2",
            locationName: "京城皇宫",
            lastSeenChapter: 5,
            latestStateSummary: "戒备森严",
            openChanges: [],
            chapters: [],
          },
        ],
        issues: [
          {
            kind: "unreachable-travel",
            characterName: "林晚",
            fromChapter: 9,
            toChapter: 10,
            fromLocationId: "loc-0",
            toLocationId: "loc-1",
            fromLocationName: "北境",
            toLocationName: "青州暗巷",
            detail: "两地无直接通路",
          },
        ],
        briefingText: "空间简报原文",
      };

      const pack = await buildNarrativeContext({
        storage,
        bookId: "book-intent-spatial",
        purpose: "write_chapter",
        chapterNumber: 10,
        entities: ["林晚"],
        sceneText: "林晚在青州暗巷调查刺杀线索",
        chapterIntent: "本章重点写林晚发现暗巷线索",
        currentFocusText: "当前卷主线：追查青州刺杀幕后黑手",
        authorIntentText: "全书基调：悬疑克制，人物动机必须自洽",
        chapterSceneGapsText: "留白：暗巷墙上的刻痕是什么",
        spatialSummary,
        maxTokens: 2000,
        persistRetrievalLog: false,
      });

      const mustIds = pack.diagnostics.mustHaveCardIds ?? [];
      expect(mustIds).toContain("hard:author-intent:chapter");
      expect(mustIds).toContain("hard:author-intent:focus");
      expect(mustIds).toContain("hard:author-intent:book");
      expect(mustIds).toContain("hard:chapter-scene-gaps");
      expect(mustIds).toContain("spatial:must-have");

      // 空间必带卡只包含出场角色林晚、命中舞台卡青州暗巷和告警；非出场角色顾沉进入候选池而非必带档
      const spatialMust = pack.cards.find((c) => c.id === "spatial:must-have");
      expect(spatialMust?.content).toContain("林晚");
      expect(spatialMust?.content).toContain("青州暗巷");
      expect(spatialMust?.content).toContain("空间矛盾告警");
      expect(spatialMust?.content).not.toContain("顾沉");

      const spatialCandidate = pack.cards.find((c) => c.id === "spatial:candidate:other-locations");
      expect(spatialCandidate?.content).toContain("顾沉");
      expect(pack.diagnostics.poolCardIds).toContain("spatial:candidate:other-locations");
      // 空间信息计入同一总预算
      expect(pack.diagnostics.totalEstimatedTokens).toBeLessThanOrEqual(2000);
    } finally {
      storage.close();
    }
  });

  it("索引卡列出未装入的高分候选，并附章号、摘要与按需取用调用", () => {
    const dropped = [
      makeCard({
        id: "jw-1",
        channel: "facts",
        sourceType: "jingwei",
        sourceId: "entry-secret",
        title: "青云宗秘辛",
        validFromChapter: 12,
        brief: "青云宗初代掌门曾与魔教立约",
        score: 88,
      }),
      makeCard({
        id: "fact-2",
        channel: "recent-summary",
        sourceType: "chapter-summary",
        sourceId: "ch-18",
        title: "第18章摘要",
        validFromChapter: 18,
        brief: "林晚在酒楼与神秘人接头",
        score: 95,
      }),
    ];

    const entries = buildCandidateIndexEntries(dropped);
    expect(entries).toHaveLength(2);
    // 按 score 降序排列
    expect(entries[0]?.id).toBe("fact-2");
    expect(entries[0]?.chapter).toBe(18);
    expect(entries[0]?.fetchCall).toContain('memory.read(purpose="audit"');
    expect(entries[1]?.id).toBe("jw-1");
    expect(entries[1]?.fetchCall).toContain('jingwei.read(id="entry-secret")');

    const rendered = renderCandidateIndexDirectory(dropped);
    expect(rendered).toContain("可回查资料目录");
    expect(rendered).toContain("[第18章] 第18章摘要");
    expect(rendered).toContain('memory.read(purpose="audit"');
    expect(rendered).toContain('jingwei.read(id="entry-secret")');
  });
});
