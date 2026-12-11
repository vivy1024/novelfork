// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { applyMapWriteOps } from "./map-write-ops.js";
import { buildPreflightSpatialSummary } from "./spatial-memory-sync.js";
import { saveWorldMap } from "./store.js";
import { StageCardSchema, createEmptyWorldMap } from "./types.js";

const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "nf-stage-direct-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("舞台卡 AI 直接生效与作者锁定保护", () => {
  it("StageCardSchema 兼容不含 authorLocked 的旧文档", () => {
    const parsed = StageCardSchema.parse({
      id: "stage-legacy",
      name: "七玄门新手村",
      status: "confirmed",
      source: "author",
      chapterRange: { from: 1, to: 30 },
    });
    expect(parsed.authorLocked).toBeUndefined();
  });

  it("upsert_stage 默认直接生效为 confirmed，且拒绝覆盖 authorLocked 舞台卡", () => {
    const base = createEmptyWorldMap();
    const mapId = base.maps[0]!.id;

    // 1. AI 新建舞台卡 -> 默认 confirmed 直接生效
    const created = applyMapWriteOps(
      base,
      [
        {
          kind: "upsert_stage",
          stage: {
            id: "stage-1",
            name: "青云宗外门",
            mapIds: [mapId],
            chapterRange: { from: 1, to: 50 },
          },
        },
      ],
      { reason: "AI 新建舞台卡" },
    );
    expect(created.rejected).toEqual([]);
    expect(created.map.stages[0]?.status).toBe("confirmed");

    // 2. 作者修改并锁定该舞台卡
    const lockedDoc = {
      ...created.map,
      stages: created.map.stages.map((s) =>
        s.id === "stage-1" ? { ...s, name: "青云宗·作者钦定版", authorLocked: true } : s,
      ),
    };

    // 3. AI 再次尝试覆盖 -> 被拦截并说明原因，作者设定保持不变
    const attempted = applyMapWriteOps(
      lockedDoc,
      [
        {
          kind: "upsert_stage",
          stage: {
            id: "stage-1",
            name: "AI想覆盖的名字",
            mapIds: [mapId],
            chapterRange: { from: 1, to: 60 },
          },
        },
      ],
      { reason: "AI 尝试覆盖已锁定舞台卡" },
    );
    expect(attempted.rejected.length).toBe(1);
    expect(attempted.rejected[0]?.code).toBe("author-locked-stage");
    expect(attempted.rejected[0]?.explanation.whatHappened).toContain("作者");
    expect(attempted.map.stages[0]?.name).toBe("青云宗·作者钦定版");
  });

  it("buildPreflightSpatialSummary 直接注入 AI 生成的舞台卡（不要求人工点确认）", async () => {
    const bookRoot = createTempRoot();
    const base = createEmptyWorldMap();
    const mapId = base.maps[0]!.id;
    const doc = {
      ...base,
      locations: [
        {
          id: "loc-1",
          name: "药园",
          kind: "landmark" as const,
          placement: { mapId, pos: { u: 0.5, v: 0.5 } },
          tags: [],
        },
      ],
      characterPins: [
        {
          id: "pin-1",
          characterName: "韩立",
          locationId: "loc-1",
          chapterNumber: 5,
          source: "derived" as const,
        },
      ],
      stages: [
        StageCardSchema.parse({
          id: "stage-ai-1",
          name: "黄枫谷筑基篇",
          status: "candidate",
          source: "dissect",
          mapIds: [mapId],
          chapterRange: { from: 1, to: 40 },
          protagonistStage: "练气十层",
        }),
      ],
    };
    await saveWorldMap(bookRoot, { map: doc, expectedRevision: null });

    const summary = await buildPreflightSpatialSummary(bookRoot, {
      chapterNumber: 10,
      activeCharacterNames: ["韩立"],
    });
    expect(summary).not.toBeNull();
    expect(summary?.briefingText).toContain("黄枫谷筑基篇");
  });
});
