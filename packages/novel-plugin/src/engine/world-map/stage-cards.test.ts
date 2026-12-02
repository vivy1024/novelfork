import { describe, expect, it } from "vitest";

import {
  auditStagesAgainstOutline,
  confirmStageCandidate,
  mergeCandidateIntoStage,
  validateAllStageCards,
  validateStageCard,
  type OutlineVolumeRangeRef,
} from "./stage-cards.js";
import {
  createEmptyWorldMap,
  DEFAULT_ROOT_MAP_ID,
  type StageCard,
  type WorldAtlasDocument,
} from "./types.js";

function makeStage(overrides: Partial<StageCard> & Pick<StageCard, "id" | "name">): StageCard {
  return {
    status: "confirmed",
    source: "author",
    mapIds: [DEFAULT_ROOT_MAP_ID],
    role: "main",
    chapterRange: { from: 1, to: 90 },
    factions: [],
    resources: [],
    rivals: [],
    coreEvents: [],
    evidenceChapters: [],
    ...overrides,
  };
}

function makeDoc(stages: StageCard[] = []): WorldAtlasDocument {
  const doc = createEmptyWorldMap();
  return {
    ...doc,
    maps: [
      ...doc.maps,
      {
        id: "map-xijing",
        name: "西京市",
        parentMapId: DEFAULT_ROOT_MAP_ID,
        scaleTier: "city",
        kind: "picture-2d",
        frame: { kind: "2d", aspect: 1.6, northUp: true },
        versions: [],
      },
    ],
    stages,
  };
}

describe("validateStageCard（舞台卡校验与莲花图环检测）", () => {
  it("合法主线舞台与花芯-花瓣舞台校验通过", () => {
    const hub = makeStage({ id: "st-hub", name: "寒门助修 · 樊川", role: "hub", chapterRange: { from: 1, to: 90 } });
    const petal = makeStage({
      id: "st-petal",
      name: "废案重译 · 西京",
      role: "petal",
      hubStageId: "st-hub",
      mapIds: ["map-xijing"],
      chapterRange: { from: 30, to: 45 },
      returnHook: "回樊川四高参加年中灵场联考",
    });
    const doc = makeDoc([hub, petal]);

    expect(validateStageCard(doc, hub).valid).toBe(true);
    expect(validateStageCard(doc, petal).valid).toBe(true);
    expect(validateAllStageCards(doc).valid).toBe(true);
  });

  it("拒绝非法章节范围（from < 1 或 to < from）与空名称", () => {
    const doc = makeDoc();
    const badFrom = makeStage({ id: "st-1", name: "   ", chapterRange: { from: 0, to: 10 } });
    const res1 = validateStageCard(doc, badFrom);
    expect(res1.valid).toBe(false);
    expect(res1.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["invalid-name", "invalid-chapter-range"]));

    const reversed = makeStage({ id: "st-2", name: "颠倒舞台", chapterRange: { from: 100, to: 80 } });
    const res2 = validateStageCard(doc, reversed);
    expect(res2.valid).toBe(false);
    expect(res2.issues.map((i) => i.code)).toContain("invalid-chapter-range");
  });

  it("拒绝指向不存在或已归档地图的 mapIds", () => {
    const doc = makeDoc();
    const bad = makeStage({ id: "st-bad-map", name: "幽灵舞台", mapIds: [DEFAULT_ROOT_MAP_ID, "map-missing"] });
    const res = validateStageCard(doc, bad);
    expect(res.valid).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain("missing-map");
    expect(res.issues[0]?.explanation.next).toBeTruthy();
  });

  it("莲花图：petal 缺 hubStageId、引用不存在、自环、两跳与三跳成环全部检出", () => {
    const doc = makeDoc();

    const missingHub = makeStage({ id: "p-nohub", name: "孤立花瓣", role: "petal" });
    expect(validateStageCard(doc, missingHub).issues.map((i) => i.code)).toContain("petal-missing-hub");

    const unknownHub = makeStage({ id: "p-unknown", name: "悬空花瓣", role: "petal", hubStageId: "st-nope" });
    expect(validateStageCard(doc, unknownHub).issues.map((i) => i.code)).toContain("hub-not-found");

    const selfLoop = makeStage({ id: "p-self", name: "自环花瓣", role: "petal", hubStageId: "p-self" });
    expect(validateStageCard(doc, selfLoop).issues.map((i) => i.code)).toContain("hub-self-reference");

    const nonPetalWithHub = makeStage({ id: "m-hub", name: "误填花芯", role: "main", hubStageId: "st-a" });
    const docWithA = makeDoc([makeStage({ id: "st-a", name: "A", role: "hub" })]);
    expect(validateStageCard(docWithA, nonPetalWithHub).issues.map((i) => i.code)).toContain("non-petal-has-hub");

    // 三跳环：A -> B -> C -> A
    const stA = makeStage({ id: "st-a", name: "A", role: "petal", hubStageId: "st-b" });
    const stB = makeStage({ id: "st-b", name: "B", role: "petal", hubStageId: "st-c" });
    const stC = makeStage({ id: "st-c", name: "C", role: "petal", hubStageId: "st-a" });
    const cyclicDoc = makeDoc([stA, stB, stC]);
    const cycleRes = validateStageCard(cyclicDoc, stA);
    expect(cycleRes.valid).toBe(false);
    expect(cycleRes.issues.map((i) => i.code)).toContain("hub-cycle");
  });
});

describe("auditStagesAgainstOutline（卷纲一致性只读体检）", () => {
  const volumes: OutlineVolumeRangeRef[] = [
    { id: "vol-1", title: "第一卷 寒门助修", chapterRange: { from: 1, to: 90 } },
    { id: "vol-2", title: "第二卷 废案重译", chapterRange: { from: 91, to: 200 } },
    { id: "vol-3", title: "第三卷 同参血账", chapterRange: { from: 201, to: 320 } },
  ];

  it("完全对齐时无任何体检项；花瓣舞台在花芯区间内不报重叠", () => {
    const doc = makeDoc([
      makeStage({ id: "s1", name: "樊川", role: "hub", chapterRange: { from: 1, to: 90 } }),
      makeStage({ id: "s1-p", name: "矿井短途", role: "petal", hubStageId: "s1", chapterRange: { from: 40, to: 55 } }),
      makeStage({ id: "s2", name: "西京", role: "main", chapterRange: { from: 91, to: 200 } }),
      makeStage({ id: "s3", name: "北方港口", role: "main", chapterRange: { from: 201, to: 320 } }),
    ]);
    const report = auditStagesAgainstOutline(doc, volumes);
    expect(report.auditedStageCount).toBe(4);
    expect(report.auditedVolumeCount).toBe(3);
    expect(report.items).toEqual([]);
  });

  it("检出未覆盖卷、主线重叠、卷内范围漂移与越界舞台，且不修改原文档或卷纲", () => {
    const doc = makeDoc([
      // 第一卷只覆盖到 80（81-90 漂移）
      makeStage({ id: "s1", name: "樊川", role: "main", chapterRange: { from: 1, to: 80 } }),
      // 与 s1 重叠（75-200）
      makeStage({ id: "s2", name: "西京", role: "main", chapterRange: { from: 75, to: 200 } }),
      // 第三卷 201-320 完全未覆盖
      // 远期舞台落在卷纲之外
      makeStage({ id: "s-future", name: "太阳系", role: "main", chapterRange: { from: 400, to: 500 } }),
      // candidate 默认不参与正式体检
      makeStage({ id: "s-cand", name: "候选", status: "candidate", chapterRange: { from: 201, to: 320 } }),
    ]);
    const snapshot = JSON.stringify({ doc, volumes });

    const report = auditStagesAgainstOutline(doc, volumes);
    const codes = report.items.map((item) => item.code);
    expect(codes).toContain("stage-overlap");
    expect(codes).toContain("volume-uncovered");
    expect(codes).toContain("stage-outside-outline");
    expect(codes).not.toContain("stage-range-drift"); // 75-200 顺带补齐了第一卷 81-90

    // 单独测纯漂移：第二卷只覆盖 91-150，151-200 漂移
    const driftDoc = makeDoc([
      makeStage({ id: "s1", name: "樊川", chapterRange: { from: 1, to: 90 } }),
      makeStage({ id: "s2", name: "西京", chapterRange: { from: 91, to: 150 } }),
    ]);
    const driftReport = auditStagesAgainstOutline(driftDoc, volumes);
    expect(driftReport.items.some((i) => i.code === "stage-range-drift" && i.volumeId === "vol-2")).toBe(true);
    expect(driftReport.items.some((i) => i.code === "volume-uncovered" && i.volumeId === "vol-3")).toBe(true);

    // 严格只读，未修改任何输入
    expect(JSON.stringify({ doc, volumes })).toBe(snapshot);
  });
});

describe("confirmStageCandidate & mergeCandidateIntoStage", () => {
  it("confirmStageCandidate 校验通过后转 confirmed 并支持附加字段；非法引用被拒", () => {
    const candidate = makeStage({
      id: "st-cand",
      name: "候选舞台",
      status: "candidate",
      source: "outline",
      mapIds: [],
      chapterRange: { from: 91, to: 200 },
    });
    const doc = makeDoc([candidate]);

    const confirmed = confirmStageCandidate(doc, "st-cand", {
      mapIds: ["map-xijing"],
      protagonistStage: "练气四层 → 筑基",
      returnHook: "樊川旧账未清",
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.stage.status).toBe("confirmed");
    expect(confirmed.stage.mapIds).toEqual(["map-xijing"]);
    expect(confirmed.doc.stages[0]?.status).toBe("confirmed");

    const bad = confirmStageCandidate(doc, "st-cand", { mapIds: ["map-nonexistent"] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues?.[0]?.code).toBe("missing-map");
  });

  it("mergeCandidateIntoStage 合并章节范围、图、势力、核心事件与证据章并清理原候选", () => {
    const target = makeStage({
      id: "st-main",
      name: "樊川主舞台",
      mapIds: [DEFAULT_ROOT_MAP_ID],
      chapterRange: { from: 1, to: 70 },
      factions: [{ name: "樊川四高" }],
      resources: ["浅灵公园"],
      coreEvents: ["开篇测灵"],
      evidenceChapters: [1, 12],
    });
    const cand = makeStage({
      id: "st-cand-2",
      name: "矿区支线",
      status: "candidate",
      source: "dissect",
      chapterRange: { from: 65, to: 90 },
    });
    const doc = makeDoc([target, cand]);

    const merged = mergeCandidateIntoStage(
      doc,
      "st-main",
      {
        mapIds: ["map-xijing"],
        chapterRange: { from: 65, to: 90 },
        factions: [{ name: "樊川四高" }, { name: "终南矿务局" }],
        resources: ["终南三号矿井"],
        coreEvents: ["矿井查账"],
        evidenceChapters: [68, 72],
      },
      { removeCandidateStageId: "st-cand-2" },
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.doc.stages).toHaveLength(1);
    expect(merged.stage.chapterRange).toEqual({ from: 1, to: 90 });
    expect(merged.stage.mapIds).toEqual([DEFAULT_ROOT_MAP_ID, "map-xijing"]);
    expect(merged.stage.factions.map((f) => f.name)).toEqual(["樊川四高", "终南矿务局"]);
    expect(merged.stage.resources).toEqual(["浅灵公园", "终南三号矿井"]);
    expect(merged.stage.evidenceChapters).toEqual([1, 12, 68, 72]);
  });
});
