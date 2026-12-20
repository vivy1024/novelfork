import { describe, expect, it } from "vitest";

import { compareChapterProjections, latestCharacterAnchors, summarizeChapterChanges, type ChapterProjectionLike } from "./chapter-changes";
import type { WorldLocationNode, WorldRouteEdge } from "./types";
import type { ProjectedCharacterLocation } from "./world-projection";

const loc = (id: string, u: number, v: number, mapId = "map-root"): WorldLocationNode => ({
  id, name: id, kind: "city", placement: { mapId, pos: { u, v } },
});

const edge = (id: string, from: string, to: string, extra: Partial<WorldRouteEdge> = {}): WorldRouteEdge => ({
  id, fromLocationId: from, toLocationId: to, bidirectional: true, distance: 10, terrain: "road", ...extra,
});

const pin = (characterName: string, locationId: string, chapterNumber: number, extra: Partial<ProjectedCharacterLocation> = {}): ProjectedCharacterLocation => ({
  characterName, locationId, locationName: `${locationId}名`, chapterNumber, source: "narrative-memory", ...extra,
});

function projection(asOfChapter: number, parts: {
  locations?: WorldLocationNode[];
  edges?: WorldRouteEdge[];
  tracks?: Record<string, ProjectedCharacterLocation[]>;
  positions?: ProjectedCharacterLocation[];
}): ChapterProjectionLike {
  return {
    asOfChapter,
    map: { locations: parts.locations ?? [], edges: parts.edges ?? [] },
    characterTracks: parts.tracks ?? {},
    characterPositions: parts.positions ?? Object.values(parts.tracks ?? {}).map((t) => t[t.length - 1]!),
  };
}

describe("compareChapterProjections", () => {
  it("第 1 章与空图比较：截至本章已存在的地点、路线、角色全部算新增或入场", () => {
    const next = projection(1, {
      locations: [loc("a", 0.1, 0.1), loc("b", 0.5, 0.5)],
      edges: [edge("ab", "a", "b"), edge("later", "a", "b", { validFromChapter: 3 })],
      tracks: { 林照: [pin("林照", "a", 1)] },
    });
    const changes = compareChapterProjections(null, next);
    expect(changes.fromChapter).toBeNull();
    expect(changes.toChapter).toBe(1);
    expect(changes.locations.created).toEqual(["a", "b"]);
    expect(changes.routes.created).toEqual(["ab"]);
    expect(changes.characterMoves).toEqual([
      { characterName: "林照", toLocationId: "a", toLocationName: "a名", chapterNumber: 1 },
    ]);
    expect(summarizeChapterChanges(changes)).toEqual({ added: 3, moved: 0, removed: 0, characterMoves: 1, total: 4 });
  });

  it("地点只在 placement 变化时算移动；改名不算", () => {
    const prev = projection(4, { locations: [loc("a", 0.1, 0.1), loc("b", 0.5, 0.5), { ...loc("c", 0.2, 0.2) }] });
    const next = projection(5, {
      locations: [{ ...loc("a", 0.1, 0.1), name: "新名" }, loc("b", 0.6, 0.5), loc("d", 0.3, 0.3)],
    });
    const changes = compareChapterProjections(prev, next);
    expect(changes.locations).toEqual({ created: ["d"], changed: ["b"], removed: ["c"] });
  });

  it("从托盘落到图上、换到另一张图都算移动", () => {
    const tray: WorldLocationNode = { id: "t", name: "t", kind: "city" };
    const prev = projection(2, { locations: [tray, loc("m", 0.4, 0.4)] });
    const next = projection(3, { locations: [loc("t", 0.4, 0.4), loc("m", 0.4, 0.4, "map-sub")] });
    expect(compareChapterProjections(prev, next).locations.changed).toEqual(["t", "m"]);
  });

  it("路线按章节有效区间出现与消失，地形变为封锁算变更", () => {
    const edges = [
      edge("old", "a", "b", { validUntilChapter: 4 }),
      edge("new", "a", "b", { validFromChapter: 5 }),
      edge("steady", "a", "b"),
    ];
    const prev = projection(4, { edges: [...edges, edge("bridge", "a", "b")] });
    const next = projection(5, { edges: [...edges, edge("bridge", "a", "b", { terrain: "blocked", blockedReason: "断桥" })] });
    const changes = compareChapterProjections(prev, next);
    expect(changes.routes).toEqual({ created: ["new"], changed: ["bridge"], removed: ["old"] });
  });

  it("路线只改标签或距离不算变更", () => {
    const prev = projection(1, { edges: [edge("r", "a", "b")] });
    const next = projection(2, { edges: [edge("r", "a", "b", { label: "官道", distance: 99 })] });
    expect(compareChapterProjections(prev, next).routes).toEqual({ created: [], changed: [], removed: [] });
  });

  it("角色走位取截至各章的最新锚点，忽略投影里超出截止章的未来手标", () => {
    const track = [pin("林照", "a", 1), pin("林照", "b", 3), pin("林照", "c", 9)];
    const other = [pin("苏晚", "x", 2)];
    const prev = projection(2, { tracks: { 林照: track, 苏晚: other } });
    const next = projection(3, { tracks: { 林照: track, 苏晚: other, 新人: [pin("新人", "y", 3, { staleSinceChapter: 3 })] } });
    const changes = compareChapterProjections(prev, next);
    expect(changes.characterMoves).toEqual([
      { characterName: "林照", fromLocationId: "a", fromLocationName: "a名", toLocationId: "b", toLocationName: "b名", chapterNumber: 3 },
      { characterName: "新人", toLocationId: "y", toLocationName: "y名", chapterNumber: 3, stale: true },
    ]);
  });

  it("没有轨迹时用最新位置兜底", () => {
    const anchors = latestCharacterAnchors({ asOfChapter: 5, map: { locations: [], edges: [] }, characterPositions: [pin("甲", "a", 4)] });
    expect(anchors.get("甲")?.locationId).toBe("a");
  });

  it("两侧都为空时没有任何变化", () => {
    const changes = compareChapterProjections(null, null);
    expect(summarizeChapterChanges(changes).total).toBe(0);
  });
});
