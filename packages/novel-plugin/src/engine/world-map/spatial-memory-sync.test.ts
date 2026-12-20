/**
 * 空间记忆自愈同步测试（阶段 4）：
 * 空地图无副作用、事件同步 pin、幂等去重、不覆盖作者手标 pin、
 * 瞬移/不可达/敌对领地检测、preflight 摘要生成。
 */

import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildPreflightSpatialSummary,
  syncCharacterPinsFromEvents,
  type SpatialSyncEvent,
} from "./spatial-memory-sync.js";
import { loadWorldMap, saveWorldMap, WORLD_MAP_RELATIVE_PATH } from "./store.js";
import { createEmptyWorldMap, type WorldMapDocument, type WorldRouteEdge } from "./types.js";

const tempDirs: string[] = [];

async function makeBookRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "novelfork-spatial-sync-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeEdge(overrides: Partial<WorldRouteEdge> & Pick<WorldRouteEdge, "id" | "fromLocationId" | "toLocationId">): WorldRouteEdge {
  return { bidirectional: true, distance: 100, terrain: "road", ...overrides };
}

/**
 * 测试地图：
 *   青云城(A) —100km 官道— 白帝城(B) —100km 官道— 苍澜港(C)
 *   B —传送阵— 天剑宗(D)；C —封锁— 黑水沼泽(E)
 *   势力：fac-1 大炎王朝（控 A/B）与 fac-2 天剑宗（控 D）交战。
 */
function makeTestMap(): WorldMapDocument {
  const map = createEmptyWorldMap();
  map.regions.push(
    { id: "region-east", name: "东玄域" },
    { id: "region-central", name: "中州", parentRegionId: "region-east" },
  );
  map.locations.push(
    { id: "A", name: "青云城", kind: "city", x: 0, y: 0, regionId: "region-central" },
    { id: "B", name: "白帝城", kind: "capital", x: 100, y: 0, regionId: "region-central", factionId: "fac-1" },
    { id: "C", name: "苍澜港", kind: "port", x: 200, y: 0 },
    { id: "D", name: "天剑宗", kind: "sect", x: 100, y: 100, factionId: "fac-2" },
    { id: "E", name: "黑水沼泽", kind: "wilderness", x: 300, y: 0 },
  );
  map.edges.push(
    makeEdge({ id: "e-ab", fromLocationId: "A", toLocationId: "B", distance: 100 }),
    makeEdge({ id: "e-bc", fromLocationId: "B", toLocationId: "C", distance: 100 }),
    makeEdge({ id: "e-bd-portal", fromLocationId: "B", toLocationId: "D", distance: 1, terrain: "portal" }),
    makeEdge({ id: "e-ce-blocked", fromLocationId: "C", toLocationId: "E", distance: 50, terrain: "blocked", blockedReason: "魔兽潮封路" }),
  );
  map.factions.push(
    {
      id: "fac-1",
      name: "大炎王朝",
      color: "#c0392b",
      capitalLocationId: "B",
      controlledLocationIds: ["A", "B"],
      relations: [{ targetFactionId: "fac-2", stance: "war" }],
    },
    {
      id: "fac-2",
      name: "天剑宗",
      color: "#2980b9",
      capitalLocationId: "D",
      controlledLocationIds: ["D"],
      relations: [{ targetFactionId: "fac-1", stance: "war" }],
    },
  );
  return map;
}

async function saveTestMap(bookRoot: string, mutate?: (map: WorldMapDocument) => void): Promise<void> {
  const map = makeTestMap();
  mutate?.(map);
  await saveWorldMap(bookRoot, { map });
}

function moveEvent(partial: Partial<SpatialSyncEvent> & Pick<SpatialSyncEvent, "subject" | "object">): SpatialSyncEvent {
  return {
    eventType: "location_changed",
    predicate: "抵达",
    status: "applied",
    ...partial,
  };
}

describe("syncCharacterPinsFromEvents", () => {
  it("无地图文件：无副作用返回，绝不创建空地图文件", async () => {
    const bookRoot = await makeBookRoot();
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 3,
      events: [moveEvent({ subject: "林舟", object: "青云城" })],
    });
    expect(result).toMatchObject({ updated: false, addedPins: 0, issues: [] });
    const files = await readdir(join(bookRoot)).catch(() => [] as string[]);
    expect(files).not.toContain("story");
  });

  it("地图存在但无地点：无副作用返回", async () => {
    const bookRoot = await makeBookRoot();
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await saveWorldMap(bookRoot, { map: createEmptyWorldMap() });
    const before = await loadWorldMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 3,
      events: [moveEvent({ subject: "林舟", object: "青云城" })],
    });
    expect(result.updated).toBe(false);
    const after = await loadWorldMap(bookRoot);
    expect(after.revision).toBe(before.revision);
  });

  it("位置变动事件同步成自动 pin：id 稳定、note 标注章后自动同步", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 })],
    });
    expect(result.updated).toBe(true);
    expect(result.addedPins).toBe(1);
    const loaded = await loadWorldMap(bookRoot);
    const pin = loaded.map.characterPins.find((p) => p.characterName === "林舟");
    expect(pin).toBeTruthy();
    expect(pin!.locationId).toBe("B");
    expect(pin!.chapterNumber).toBe(5);
    expect(pin!.source).toBe("derived");
    expect(pin!.note).toBe("[章后自动同步] 第5章");
    expect(pin!.id).toMatch(/^pin-auto-ch5-[0-9a-f]{12}$/u);
  });

  it("幂等：同一事件流重复同步，地图 revision 不变", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const events = [moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 })];
    const first = await syncCharacterPinsFromEvents(bookRoot, { chapterNumber: 5, events });
    expect(first.updated).toBe(true);
    const afterFirst = await loadWorldMap(bookRoot);

    const second = await syncCharacterPinsFromEvents(bookRoot, { chapterNumber: 5, events });
    expect(second.updated).toBe(false);
    expect(second.addedPins).toBe(0);
    const afterSecond = await loadWorldMap(bookRoot);
    expect(afterSecond.revision).toBe(afterFirst.revision);
    expect(afterSecond.map.characterPins).toHaveLength(1);
  });

  it("不覆盖作者手标 pin：author 锚点保留并记录 skippedManual", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push({
        id: "pin-author-1",
        characterName: "林舟",
        locationId: "A",
        chapterNumber: 5,
        note: "作者亲自钉的",
        source: "author",
      });
    });
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 })],
    });
    expect(result.updated).toBe(false);
    expect(result.skippedManual).toContain("林舟");
    const loaded = await loadWorldMap(bookRoot);
    const pins = loaded.map.characterPins.filter((p) => p.characterName === "林舟");
    expect(pins).toHaveLength(1);
    expect(pins[0]!.source).toBe("author");
    expect(pins[0]!.locationId).toBe("A");
  });

  it("同章位置修正：旧自动 pin 被回收替换为新地点", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 })],
    });
    // 改写重结算：同一章更正为苍澜港
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "苍澜港", chapterNumber: 5 })],
    });
    expect(result.updated).toBe(true);
    const loaded = await loadWorldMap(bookRoot);
    const pins = loaded.map.characterPins.filter((p) => p.characterName === "林舟" && p.chapterNumber === 5);
    expect(pins).toHaveLength(1);
    expect(pins[0]!.locationId).toBe("C");
  });

  it("非位置事件与被驳回事件不参与同步", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [
        { eventType: "world_fact_introduced", subject: "林舟", predicate: "获得", object: "白帝城", status: "applied" },
        moveEvent({ subject: "林舟", object: "白帝城", status: "rejected", chapterNumber: 5 }),
        { eventType: "location_changed", subject: "林舟", predicate: "修为突破", object: "白帝城", status: "applied", chapterNumber: 5 },
      ],
    });
    expect(result.updated).toBe(false);
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.map.characterPins).toHaveLength(0);
  });

  it("C1：pending 待裁决事件不参与同步；省略 status 视为已生效", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    // 只有 pending 事件：不落 pin
    const pendingOnly = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "白帝城", status: "pending", chapterNumber: 5 })],
    });
    expect(pendingOnly.updated).toBe(false);
    let loaded = await loadWorldMap(bookRoot);
    expect(loaded.map.characterPins).toHaveLength(0);

    // 省略 status：视为默认已生效，照常落 pin
    const noStatus = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [{ eventType: "location_changed", subject: "林舟", predicate: "抵达", object: "白帝城", chapterNumber: 5 }],
    });
    expect(noStatus.updated).toBe(true);
    loaded = await loadWorldMap(bookRoot);
    expect(loaded.map.characterPins).toHaveLength(1);

    // pending 与 applied 混合：只有 applied 生效（且 applied 的目标地点胜出）
    const mixed = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 6,
      events: [
        moveEvent({ subject: "苏晚晴", object: "黑水沼泽", status: "pending", chapterNumber: 6 }),
        moveEvent({ subject: "苏晚晴", object: "苍澜港", status: "applied", chapterNumber: 6 }),
      ],
    });
    expect(mixed.updated).toBe(true);
    loaded = await loadWorldMap(bookRoot);
    const pin = loaded.map.characterPins.find((p) => p.characterName === "苏晚晴");
    expect(pin!.locationId).toBe("C");
  });

  it("C2/C3：同章多个位置变动按事件出场顺序后者覆盖前者，锚点落在最终位置", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [
        // 按字典序「苍澜港(C)」排在「白帝城(B)」前并非重点：键是（角色,章），
        // 关键是先抵达白帝城、后来又辗转苍澜港，最终位置必须是苍澜港。
        moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 }),
        moveEvent({ subject: "林舟", object: "苍澜港", chapterNumber: 5 }),
      ],
    });
    expect(result.updated).toBe(true);
    expect(result.addedPins).toBe(1);
    const loaded = await loadWorldMap(bookRoot);
    const pins = loaded.map.characterPins.filter((p) => p.characterName === "林舟" && p.chapterNumber === 5);
    expect(pins).toHaveLength(1);
    expect(pins[0]!.locationId).toBe("C");

    // 反向顺序重结算（先苍澜港后白帝城）：最终位置必须翻转为白帝城，
    // 证明不是按地点字典序保留首条，而是按事件出场顺序取最终位置。
    const resettle = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [
        moveEvent({ subject: "林舟", object: "苍澜港", chapterNumber: 5 }),
        moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 5 }),
      ],
    });
    expect(resettle.updated).toBe(true);
    const after = await loadWorldMap(bookRoot);
    const pins2 = after.map.characterPins.filter((p) => p.characterName === "林舟" && p.chapterNumber === 5);
    expect(pins2).toHaveLength(1);
    expect(pins2[0]!.locationId).toBe("B");
  });

  it("C3：角色名与章号拼接不产生键碰撞（「ab,12」与「a,b12」式场景）", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 112,
      events: [
        // 若去重键是裸拼接 `name+chapter`，「林舟」第 112 章与「林舟1」第 12 章
        // 都会拼出相同前缀区域而互相覆盖；带分隔符的键必须让两者各自成键、各自落锚。
        moveEvent({ subject: "林舟", object: "白帝城", chapterNumber: 112 }),
        { ...moveEvent({ subject: "林舟1", object: "苍澜港" }), chapterNumber: 12 },
      ],
    });
    expect(result.updated).toBe(true);
    expect(result.addedPins).toBe(2);
    const loaded = await loadWorldMap(bookRoot);
    const linzhou = loaded.map.characterPins.find((p) => p.characterName === "林舟");
    const linzhou1 = loaded.map.characterPins.find((p) => p.characterName === "林舟1");
    expect(linzhou!.locationId).toBe("B");
    expect(linzhou!.chapterNumber).toBe(112);
    expect(linzhou1!.locationId).toBe("C");
    expect(linzhou1!.chapterNumber).toBe(12);
  });

  it("地点匹配要求精确且唯一，城外客栈不等于城内", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const noMatch = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "不存在的城", chapterNumber: 5 })],
    });
    expect(noMatch.updated).toBe(false);
    const contained = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 5,
      events: [moveEvent({ subject: "林舟", object: "白帝城外的客栈", chapterNumber: 5 })],
    });
    expect(contained.updated).toBe(false);
    expect(contained.unresolvedLocations).toHaveLength(1);
    expect((await loadWorldMap(bookRoot)).map.characterPins).toHaveLength(0);
  });

  it("同步后返回最新空间体检：不可达被检出（苍澜港→黑水沼泽唯一通路封锁）", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "苏晚晴", locationId: "C", chapterNumber: 1, source: "author" },
      );
    });
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 2,
      events: [moveEvent({ subject: "苏晚晴", object: "黑水沼泽", chapterNumber: 2 })],
    });
    expect(result.updated).toBe(true);
    const unreachable = result.issues.find((issue) => issue.kind === "unreachable-travel");
    expect(unreachable).toBeTruthy();
    expect(unreachable!.characterName).toBe("苏晚晴");
    expect(unreachable!.toLocationName).toBe("黑水沼泽");
  });

  it("敌对领地进入被检出：大炎腹地 → 天剑宗", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "B", chapterNumber: 1, source: "author" },
      );
    });
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 2,
      events: [moveEvent({ subject: "林舟", object: "天剑宗", chapterNumber: 2 })],
    });
    const hostile = result.issues.find((issue) => issue.kind === "hostile-territory-entry");
    expect(hostile).toBeTruthy();
    expect(hostile!.detail).toContain("天剑宗");
  });

  it("skipDerivedPinWrite=true 时收口双写不写入新 derived pin，并收集 unresolvedLocations", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot);
    const result = await syncCharacterPinsFromEvents(bookRoot, {
      chapterNumber: 4,
      skipDerivedPinWrite: true,
      events: [
        moveEvent({ subject: "林舟", object: "青云城", chapterNumber: 4 }),
        moveEvent({ subject: "林舟", object: "幽冥废墟", chapterNumber: 4 }),
      ],
    });
    expect(result.updated).toBe(false);
    expect(result.addedPins).toBe(0);
    expect(result.unresolvedLocations).toEqual([
      expect.objectContaining({ name: "幽冥废墟", chapter: 4, characterName: "林舟" }),
    ]);
    const loaded = await loadWorldMap(bookRoot);
    expect(loaded.map.characterPins).toHaveLength(0);
  });
});

describe("buildPreflightSpatialSummary", () => {
  it("无地图返回 null", async () => {
    const bookRoot = await makeBookRoot();
    expect(await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 10 })).toBeNull();
  });

  it("空地图返回 null", async () => {
    const bookRoot = await makeBookRoot();
    await mkdir(join(bookRoot, "story"), { recursive: true });
    await saveWorldMap(bookRoot, { map: createEmptyWorldMap() });
    expect(await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 10 })).toBeNull();
  });

  it("地球背景首章即生效，不因未来年份推测真实通行或泄露本章位置", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.futureEarthYear = 2077;
      map.characterPins.push({ id: "late", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" });
    });
    const summary = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 1 });
    expect(summary?.earthReference).toContain("2077 年");
    expect(summary?.briefingText).toContain("现代街道与建筑只供定位");
    expect(summary?.characterLocations).toEqual([]);
    expect(summary?.briefingText).not.toContain("林舟");
  });

  it("汇总当前角色位置（含区域/势力/邻近）并生成 ≤600 字简报", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 3, source: "author" },
        { id: "p2", characterName: "苏晚晴", locationId: "D", chapterNumber: 6, source: "derived" },
      );
    });
    const summary = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 10 });
    expect(summary).toBeTruthy();
    expect(summary!.characterLocations).toHaveLength(2);
    const lin = summary!.characterLocations.find((c) => c.characterName === "林舟")!;
    expect(lin.locationName).toBe("青云城");
    expect(lin.regionName).toBe("中州");
    expect(lin.controllingFactionName).toBe("大炎王朝");
    expect(lin.adjacentLandmarks).toContain("白帝城");
    expect(summary!.briefingText.length).toBeLessThanOrEqual(600);
    expect(summary!.briefingText).toContain("【角色当前位置】");
    expect(summary!.briefingText).toContain("林舟");
  });

  it("截至本章的空间矛盾才会进摘要；未来章的矛盾不泄漏", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "苏晚晴", locationId: "C", chapterNumber: 1, source: "author" },
        { id: "p2", characterName: "苏晚晴", locationId: "E", chapterNumber: 8, source: "author" },
      );
    });
    const early = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 5 });
    // 矛盾发生在第 8 章，写第 5 章时不应看到
    expect(early === null || early.issues.length === 0).toBe(true);
    const later = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 9 });
    expect(later!.issues.some((issue) => issue.kind === "unreachable-travel")).toBe(true);
    expect(later!.briefingText).toContain("【空间连续性预警】");
  });

  it("activeCharacterNames 过滤：只输出出场角色", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 3, source: "author" },
        { id: "p2", characterName: "苏晚晴", locationId: "D", chapterNumber: 6, source: "derived" },
      );
    });
    const summary = await buildPreflightSpatialSummary(bookRoot, {
      chapterNumber: 10,
      activeCharacterNames: ["林舟"],
    });
    expect(summary!.characterLocations.map((c) => c.characterName)).toEqual(["林舟"]);
  });

  it("超过本章号的锚点不计入当前位置（取更早的最新锚点）", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 3, source: "author" },
        { id: "p2", characterName: "林舟", locationId: "D", chapterNumber: 12, source: "derived" },
      );
    });
    const summary = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 10 });
    const lin = summary!.characterLocations.find((c) => c.characterName === "林舟")!;
    expect(lin.locationId).toBe("A");
    expect(lin.sinceChapter).toBe(3);
  });

  it("写前只读到前一章，不重放待改章；第 1 章没有前情", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "first", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" },
        { id: "draft", characterName: "林舟", locationId: "C", chapterNumber: 3, source: "derived" },
      );
    });
    expect(await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 1 })).toBeNull();
    const before = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 3 });
    expect(before?.characterLocations.map((p) => p.locationId)).toEqual(["A"]);
    const after = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 4 });
    expect(after?.characterLocations.map((p) => p.locationId)).toEqual(["C"]);
  });
  it("第一章只注入本章已确认的舞台规则；旧稿失效的位置不附当下可达圈", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "first", characterName: "林舟", locationId: "A", chapterNumber: 1, source: "author" },
        { id: "obsolete", characterName: "林舟", locationId: "C", chapterNumber: 3, source: "derived" },
      );
      map.stages.push({ id: "s1", name: "初入青云", status: "confirmed", source: "author", role: "main",
        mapIds: [map.rootMapId], chapterRange: { from: 1, to: 1 }, factions: [], resources: [], rivals: [], coreEvents: [], evidenceChapters: [] });
      map.stages.push({ ...map.stages[0]!, id: "s2", status: "candidate", name: "尚未确认" });
      map.stages.push({ ...map.stages[0]!, id: "s3", chapterRange: { from: 9 }, name: "未来计划" });
    });
    const opening = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 1 });
    expect(opening?.stagePlans?.map((s) => s.id)).toEqual(["s1"]);
    expect(opening?.characterLocations).toEqual([]);
    expect(opening?.briefingText).not.toMatch(/林舟|苍澜港|尚未确认|未来计划/);
    const rewritten = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 4, staleChapters: [3, 9] });
    expect(rewritten).toMatchObject({ staleChapters: [3], characterLocations: [{ locationId: "A", sinceChapter: 1, staleSinceChapter: 3, adjacentLandmarks: [] }] });
    expect(rewritten?.briefingText).not.toMatch(/苍澜港|仍在|未来计划/);
  });
  it("写前瞬移矛盾进摘要（impossible-travel-speed）", async () => {
    const bookRoot = await makeBookRoot();
    await saveTestMap(bookRoot, (map) => {
      map.characterPins.push(
        { id: "p1", characterName: "林舟", locationId: "A", chapterNumber: 1, storyTimeHours: 100, source: "author" },
        { id: "p2", characterName: "林舟", locationId: "C", chapterNumber: 2, storyTimeHours: 101, source: "author" },
      );
    });
    const summary = await buildPreflightSpatialSummary(bookRoot, { chapterNumber: 5 });
    expect(summary!.issues.some((issue) => issue.kind === "impossible-travel-speed")).toBe(true);
    expect(summary!.briefingText).toContain("瞬移嫌疑");
  });
});

// 路径断言：saveWorldMap 落盘位置确实是 story/world-map.json（供上层测试配套使用）
describe("世界地图持久化路径", () => {
  it("WORLD_MAP_RELATIVE_PATH 指向 story/world-map.json", () => {
    expect(WORLD_MAP_RELATIVE_PATH.replace(/\\/gu, "/")).toBe("story/world-map.json");
  });
});
