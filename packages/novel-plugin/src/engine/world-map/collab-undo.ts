/**
 * 撤销一次 AI 地图写入：恢复到该次写入前的快照，恢复本身产生新版本（updatedBy=restore），可再撤回。
 *
 * 期间若有其他写入（作者手改或别的 AI 写入），不整图覆盖：返回 stale / user_edited 说明，
 * 请作者在版本抽屉里选择要恢复的版本。
 */

import {
  checkBaseRevision,
  invalidCanvasFailure,
  notFoundCanvasFailure,
  type CanvasWriteFailure,
  type CanvasWriteSuccess,
} from "../canvas-collab/index.js";
import { readWorldMapCollab } from "./collab-ledger.js";
import { loadWorldMap, restoreWorldMapFromHistory, withWorldMapWrite, WorldMapError } from "./store.js";

export type WorldMapUndoResult = (CanvasWriteSuccess & { readonly versionId?: string; readonly undoneVersionId: string }) | CanvasWriteFailure;

const HINT = { canvasLabel: "世界地图", readHint: "地图面板的版本抽屉" };

export async function undoWorldMapAgentWrite(bookRoot: string, versionId: string): Promise<WorldMapUndoResult> {
  const id = versionId.trim();
  return withWorldMapWrite(bookRoot, async () => {
    const loaded = await loadWorldMap(bookRoot);
    const ledger = await readWorldMapCollab(bookRoot, loaded.revision);
    const state = { revision: ledger.revision, updatedBy: ledger.updatedBy };
    const version = ledger.versions.find((item) => item.id === id);
    if (!version) {
      return notFoundCanvasFailure(`找不到地图版本「${id}」。`, {
        whatHappened: "要撤销的这次地图修改不在版本表里（可能已超出保留的最近 20 个版本）。",
        whyItMatters: "找不到写入前的状态，就无法精确撤销这一次修改。",
        suggestedAction: "在地图面板的「历史快照」里挑选要恢复的时间点。",
      }, state);
    }
    if (version.author !== "agent") {
      return invalidCanvasFailure("只能撤销 AI 写入产生的版本。", {
        whatHappened: "这个版本不是 AI 写入产生的（是恢复或作者操作），没有执行撤销。",
        whyItMatters: "「撤销这次修改」只针对聊天里那次 AI 写入，避免误撤作者自己的操作。",
        suggestedAction: "需要回到更早状态时，在版本抽屉或历史快照里选择恢复。",
      }, state);
    }
    const conflict = checkBaseRevision(state, version.revision, HINT);
    if (conflict) {
      return {
        ...conflict,
        error: `这次 AI 写入之后地图又被修改过（当前修订 ${ledger.revision}，这次写入是修订 ${version.revision}），没有整图覆盖。`,
        explanation: {
          whatHappened: `这次 AI 写入之后地图又有 ${ledger.revision - version.revision} 次修改（最近一次：${ledger.updatedBy === "user" ? "作者手改" : ledger.updatedBy === "agent" ? "AI 写入" : "恢复版本"}），撤销没有执行。`,
          whyItMatters: "直接恢复到这次写入之前会把之后的修改一起抹掉。",
          suggestedAction: "在地图面板的版本抽屉里对比各版本，自行选择要恢复的时间点。",
        },
      };
    }
    if (!version.writeBeforeRevisionId) {
      return invalidCanvasFailure("这次写入前没有可恢复的快照。", {
        whatHappened: "这次 AI 写入是在空地图上建图，写入前没有地图文件，无法自动撤销。",
        whyItMatters: "撤销需要写入前的完整状态作为恢复目标。",
        suggestedAction: "在地图面板里手动删除不需要的地点或地图。",
      }, state);
    }
    try {
      const restored = await restoreWorldMapFromHistory(bookRoot, version.writeBeforeRevisionId, loaded.revision, {
        label: `撤销 AI 修改（${version.label ?? id}）`,
        alreadyLocked: true,
      });
      const commit = restored.collab;
      return {
        ok: true as const,
        revision: commit?.state.revision ?? ledger.revision + 1,
        changes: commit?.changes ?? { created: [], changed: [], removed: [] },
        ...(commit?.changesTruncated ? { changesTruncated: true } : {}),
        ...(commit?.version ? { versionId: commit.version.id } : {}),
        undoneVersionId: id,
      };
    } catch (error) {
      if (error instanceof WorldMapError && error.code === "WORLD_MAP_NOT_FOUND") {
        return notFoundCanvasFailure("写入前的快照已被滚动清理。", {
          whatHappened: "这次写入前的历史快照已超出保留数量被清理，无法自动撤销。",
          whyItMatters: "没有写入前的完整状态，就无法精确撤销。",
          suggestedAction: "在地图面板的「历史快照」里挑选最接近的时间点恢复。",
        }, state);
      }
      throw error;
    }
  });
}
