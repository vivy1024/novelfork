import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStorageDatabase, runStorageMigrations, type StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import { createStoryJingweiSectionRepository } from "../engine/jingwei/repositories/section-repo.js";
import {
  recordAuthorRejection,
  stageShiftCandidateRejectionKey,
} from "../engine/narrative-memory/author-rejections.js";
import {
  ALLOWED_KINDS_BY_SCALE,
  createEmptyWorldMap,
  DEFAULT_ROOT_MAP_ID,
  saveWorldMap,
  type WorldAtlasDocument,
} from "../engine/world-map/index.js";
import {
  computeSubtreeClimbDepth,
  deriveStageCandidatesFromOutline,
  detectBookStageCandidates,
  screenStageShiftCandidates,
} from "./map-stage-candidates.js";
import type { VolumeEntry } from "./outline-volume.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeHierarchicalMap(): WorldAtlasDocument {
  const doc = createEmptyWorldMap();
  doc.locations.push(
    { id: "loc-guanzhong", name: "关中", kind: "custom", placement: { mapId: DEFAULT_ROOT_MAP_ID, pos: { u: 0.5, v: 0.5 } } },
    { id: "loc-fanchuan", name: "樊川区", kind: "city", parentLocationId: "loc-guanzhong" },
    { id: "loc-school", name: "樊川四高", kind: "landmark", parentLocationId: "loc-fanchuan" },
    { id: "loc-park", name: "浅灵公园", kind: "landmark", parentLocationId: "loc-fanchuan" },
    { id: "loc-xijing", name: "西京市", kind: "capital", parentLocationId: "loc-guanzhong" },
    { id: "loc-univ", name: "西京工业大学", kind: "landmark", parentLocationId: "loc-xijing" },
  );
  return doc;
}

/** 构造 6 卷修仙科幻卷纲（结构参照计划书 §3.1 / §7 / §10 阶段 6 验收）。 */
const SIX_SCI_FI_XIANXIA_VOLUMES: VolumeEntry[] = [
  {
    id: "vol-1",
    title: "第一卷 寒门助修",
    chapterRange: { from: 1, to: 90 },
    goal: "主角在樊川区与樊川四高起步，借浅灵公园与矿区场强波动突破胎息进入练气。",
    status: "active",
  },
  {
    id: "vol-2",
    title: "第二卷 废案重译",
    chapterRange: { from: 91, to: 200 },
    goal: "离开樊川前往西京市，潜入西京工业大学地下超导谐振腔室与废案库查明真相。",
    status: "planned",
  },
  {
    id: "vol-3",
    title: "第三卷 同参血账",
    chapterRange: { from: 201, to: 320 },
    goal: "追踪灵气走私链远赴北方港口与公海医疗母舰，掀翻跨海财团的活体共振黑产。",
    status: "planned",
  },
  {
    id: "vol-4",
    title: "第四卷 逆相拆骨",
    chapterRange: { from: 321, to: 450 },
    goal: "跃出地表进入太阳系深空，穿越月球、火星与木星系前哨站争夺地火航线主权。",
    status: "planned",
  },
  {
    id: "vol-5",
    title: "第五卷 锁频开源",
    chapterRange: { from: 451, to: 560 },
    goal: "围绕地月拉格朗日点永昼广播站与小行星带展开太阳系全域决战，把灵频协议开源。",
    status: "planned",
  },
  {
    id: "vol-6",
    title: "第六卷 道胎星河",
    chapterRange: { from: 561, to: 620 },
    goal: "主角证就道胎，率恒星开拓舰队向银河深处点火远征。",
    status: "planned",
  },
];

describe("screenStageShiftCandidates（5 类规则初筛信号）", () => {
  it("信号 1：主角位置跨子树切换（LCA 上移 ≥ 2 层）触发，同子树移动（上移 1 层）不触发", () => {
    const map = makeHierarchicalMap();
    expect(computeSubtreeClimbDepth(map, "loc-school", "loc-park").climbDepth).toBe(1);
    expect(computeSubtreeClimbDepth(map, "loc-school", "loc-univ").climbDepth).toBe(2);

    const res = screenStageShiftCandidates({
      map,
      protagonistName: "薛行之",
      chapters: [
        { number: 1, title: "第1章" },
        { number: 2, title: "第2章" },
        { number: 3, title: "第3章" },
      ],
      locationEvents: [
        { chapterNumber: 1, characterName: "薛行之", locationId: "loc-school", locationName: "樊川四高" },
        // 同在樊川区下：只上移 1 层，不该触发换图
        { chapterNumber: 2, characterName: "薛行之", locationId: "loc-park", locationName: "浅灵公园" },
        // 跨到西京市下的西京工业大学：上移 2 层，必须触发
        { chapterNumber: 3, characterName: "薛行之", locationId: "loc-univ", locationName: "西京工业大学" },
      ],
    });

    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.chapterRange.from).toBe(3);
    expect(res.candidates[0]!.signals.map((s) => s.kind)).toContain("location-subtree-jump");
    expect(res.candidates[0]!.fromStage).toBe("浅灵公园");
    expect(res.candidates[0]!.toStage).toBe("西京工业大学");
  });

  it("信号 2：窗口内集中出现 ≥ 3 个新地点触发 new-locations-burst", () => {
    const res = screenStageShiftCandidates({
      windowSize: 3,
      chapters: [
        { number: 1, locations: ["樊川四高", "浅灵公园"] },
        { number: 2, locations: ["樊川四高"] },
        { number: 3, locations: ["北方港口", "公海码头"] },
        { number: 4, locations: ["医疗母舰", "深海孤岛"] },
      ],
    });

    expect(res.candidates.some((c) => c.signals.some((s) => s.kind === "new-locations-burst"))).toBe(true);
    const hit = res.candidates.find((c) => c.signals.some((s) => s.kind === "new-locations-burst"))!;
    expect(hit.chapterRange.from).toBe(4);
    expect(hit.newLocations.length).toBeGreaterThanOrEqual(2);
  });

  it("信号 3：主角首次进入力量体系新大境界触发 realm-tier-advance", () => {
    const res = screenStageShiftCandidates({
      protagonistName: "薛行之",
      realmTiers: ["胎息", "练气", "筑基", "道胎"],
      chapters: [
        { number: 1, content: "薛行之刚入胎息，气息尚稳。" },
        { number: 2, content: "薛行之反复温养胎息，打磨根基。" },
        { number: 3, content: "这一夜，薛行之冲破瓶颈，正式突破练气。" },
      ],
    });

    const hit = res.candidates.find((c) => c.signals.some((s) => s.kind === "realm-tier-advance"));
    expect(hit).toBeDefined();
    expect(hit!.chapterRange.from).toBe(3);
    expect(hit!.protagonistStage).toContain("练气");
    expect(hit!.evidence[0]?.quote).toContain("突破练气");
  });

  it("信号 4：活跃势力集合更换 ≥ 50% 触发 faction-turnover", () => {
    const res = screenStageShiftCandidates({
      windowSize: 2,
      chapters: [
        { number: 1, factions: ["樊川四高", "终南矿务局"] },
        { number: 2, factions: ["樊川四高", "终南矿务局"] },
        { number: 3, factions: ["北海财团", "公海船运盟"] },
        { number: 4, factions: ["北海财团", "海事监察司"] },
      ],
    });

    const hit = res.candidates.find((c) => c.signals.some((s) => s.kind === "faction-turnover"));
    expect(hit).toBeDefined();
    expect(hit!.newFactions).toEqual(expect.arrayContaining(["北海财团"]));
  });

  it("信号 5：卷边界触发 volume-boundary；拿不准不合并，不同目标分开列出", () => {
    const res = screenStageShiftCandidates({
      chapters: [
        { number: 90, content: "薛行之在樊川四高结束期末考核。" },
        { number: 91, content: "薛行之抵达西京市，进入西京工业大学。" },
        { number: 201, content: "薛行之启程前往北方港口。" },
      ],
      volumes: SIX_SCI_FI_XIANXIA_VOLUMES,
    });

    const volHits = res.candidates.filter((c) => c.signals.some((s) => s.kind === "volume-boundary"));
    expect(volHits.length).toBeGreaterThanOrEqual(2);
    expect(volHits.map((c) => c.chapterRange.from)).toEqual(expect.arrayContaining([91, 201]));
  });
});

describe("deriveStageCandidatesFromOutline（6 卷修仙科幻卷纲推导）", () => {
  it("从 6 卷卷纲至少识别「同参血账 · 北方港口」「逆相拆骨 · 太阳系」与「道胎星河 · 银河」，且标明非正文证据", () => {
    const doc = createEmptyWorldMap();
    // 假设第一卷已被 confirmed 舞台覆盖，其余 5 卷尚未建舞台
    doc.maps.push({
      id: "map-fanchuan",
      name: "樊川区",
      parentMapId: DEFAULT_ROOT_MAP_ID,
      scaleTier: "region",
      kind: "picture-2d",
      frame: { kind: "2d", aspect: 1.5, northUp: true },
      versions: [],
    });
    doc.stages.push({
      id: "stage-vol1",
      name: "寒门助修 · 樊川区",
      status: "confirmed",
      source: "author",
      mapIds: ["map-fanchuan"],
      role: "main",
      chapterRange: { from: 1, to: 90 },
      factions: [],
      resources: [],
      rivals: [],
      coreEvents: [],
      evidenceChapters: [1],
    });

    const { candidates, rejectedCount } = deriveStageCandidatesFromOutline({
      volumes: SIX_SCI_FI_XIANXIA_VOLUMES,
      map: doc,
    });
    expect(rejectedCount).toBe(0);
    // 第一卷已被 confirmed 覆盖，不应重复推
    expect(candidates.some((c) => c.chapterRange.from === 1)).toBe(false);

    // 关键跨大舞台必须全部识别并给出合法图种
    const port = candidates.find((c) => c.name.includes("同参血账") && c.name.includes("北方港口"));
    expect(port).toBeDefined();
    expect(port!.source).toBe("outline");
    expect(port!.suggestedMap).toMatchObject({ scaleTier: "region", kind: "picture-2d" });
    expect(port!.basisNote).toContain("依据卷纲推导，非正文证据");

    const solar = candidates.find((c) => c.name.includes("逆相拆骨") && c.name.includes("太阳系"));
    expect(solar).toBeDefined();
    expect(solar!.suggestedMap).toMatchObject({ name: "太阳系", scaleTier: "star-system", kind: "star-map-3d" });
    expect(solar!.basisNote).toContain("依据卷纲推导，非正文证据");

    const galaxy = candidates.find((c) => c.name.includes("道胎星河") && c.suggestedMap?.scaleTier === "galaxy");
    expect(galaxy).toBeDefined();
    expect(galaxy!.suggestedMap?.kind).toBe("star-map-3d");

    // 每一条推荐图种都严格落在 ALLOWED_KINDS_BY_SCALE 约束内
    for (const cand of candidates) {
      if (!cand.suggestedMap) continue;
      expect(ALLOWED_KINDS_BY_SCALE[cand.suggestedMap.scaleTier]).toContain(cand.suggestedMap.kind);
    }
  });
});

describe("detectBookStageCandidates + author-rejections 否决记忆过滤", () => {
  it("标记某候选「不是换图」写入 stage-shift-candidate 后，再次扫描不再产出且 rejectedCount 递增", async () => {
    const dir = join(tmpdir(), `novelfork-stage-cand-${crypto.randomUUID()}`);
    const bookRoot = join(dir, "book");
    await mkdir(join(bookRoot, "chapters"), { recursive: true });
    tempDirs.push(dir);

    const storage: StorageDatabase = createStorageDatabase({ databasePath: join(dir, "novelfork.db") });
    runStorageMigrations(storage, { migrationsDir: join(process.cwd(), "../core/src/storage/migrations") });

    try {
      const now = new Date("2026-12-01T00:00:00.000Z");
      await createBookRepository(storage).create({
        id: "book-1",
        name: "修仙科幻测试书",
        jingweiMode: "dynamic",
        currentChapter: 1,
        createdAt: now,
        updatedAt: now,
      });
      await createStoryJingweiSectionRepository(storage).create({
        id: "sec-outline",
        bookId: "book-1",
        key: "outline",
        name: "大纲",
        description: "",
        icon: null,
        order: 1,
        enabled: true,
        showInSidebar: true,
        participatesInAi: true,
        defaultVisibility: "global",
        fieldsJson: [],
        builtinKind: "outline",
        sourceTemplate: null,
        createdAt: now,
        updatedAt: now,
      });
      await createStoryJingweiEntryRepository(storage).create({
        id: "entry-outline",
        bookId: "book-1",
        sectionId: "sec-outline",
        title: "卷纲",
        contentMd: "",
        category: "outline",
        fields: { volumes: SIX_SCI_FI_XIANXIA_VOLUMES },
        customFields: {},
        tags: [],
        aliases: [],
        relatedChapterNumbers: [],
        relatedEntryIds: [],
        visibilityRule: { type: "global" },
        participatesInAi: true,
        tokenBudget: null,
        layer: "dynamic",
        status: "confirmed",
        createdAt: now,
        updatedAt: now,
      });

      // 只写 1 章正文，但卷纲有 6 卷
      await writeFile(join(bookRoot, "chapters", "0001-ch.md"), "薛行之在樊川四高教室里推演灵频公式。", "utf8");
      await writeFile(
        join(bookRoot, "chapters", "index.json"),
        JSON.stringify([{ number: 1, title: "第1章", fileName: "0001-ch.md", wordCount: 20, status: "accepted" }]),
        "utf8",
      );
      await saveWorldMap(bookRoot, { map: createEmptyWorldMap() });

      const first = await detectBookStageCandidates({ bookId: "book-1", bookRoot, storage });
      const port = first.outlineCandidates.find((c) => c.name.includes("北方港口"));
      expect(port).toBeDefined();
      expect(first.rejectedCount).toBe(0);

      // 否决「北方港口」候选
      recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "stage-shift-candidate",
        key: port!.rejectionKey,
        text: port!.name,
        chapterNumber: port!.chapterRange.from,
      });
      // 同时用仅名称键否决「太阳系」候选
      recordAuthorRejection(storage, {
        bookId: "book-1",
        kind: "stage-shift-candidate",
        key: stageShiftCandidateRejectionKey("太阳系"),
        text: "太阳系",
      });

      const second = await detectBookStageCandidates({ bookId: "book-1", bookRoot, storage });
      expect(second.outlineCandidates.some((c) => c.name.includes("北方港口"))).toBe(false);
      expect(second.outlineCandidates.some((c) => c.toStage === "太阳系")).toBe(false);
      expect(second.rejectedCount).toBeGreaterThanOrEqual(2);
    } finally {
      storage.close();
    }
  });
});
