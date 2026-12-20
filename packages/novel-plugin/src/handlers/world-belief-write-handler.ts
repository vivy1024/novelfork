import { readFile } from "node:fs/promises";
import { readBookConfigFile } from "../engine/book-config/book-config-lock.js";
import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { findKnowledgeEntity } from "../engine/narrative-entity/knowledge-index.js";
import { persistNarrativeEvents } from "../engine/narrative-memory/events.js";
import { readInvalidSettlementChapters } from "../engine/narrative-memory/settlement-freshness.js";
import { chapterContentFingerprint, readSettlementVersions } from "../engine/narrative-memory/settlement-idempotency.js";
import { loadWorldMap, withWorldMapWrite, WorldMapError } from "../engine/world-map/store.js";
import {
  createWorldBeliefEvent, readWorldBeliefs, WorldBeliefInputSchema, type WorldBeliefInput, type WorldBeliefView,
} from "../engine/world-map/world-beliefs.js";
import { resolveSafeBookFilePath } from "../engine/writing-layers/source-file-index.js";
import { withChapterIndexLock } from "../engine/writing-resource/chapter-index-lock.js";
import { listChapterFiles, readChapterIndex } from "../engine/writing-resource/chapter-layout.js";
import type { WorldMapWriteDeps, WorldMapWriteInput, WorldMapWriteResponse } from "./world-map-write-handler.js";

function reject(error: string, what: string, why: string, next: string, revision?: string | null): WorldMapWriteResponse {
  return {
    ok: false, renderer: "generic", error, summary: `${what}${next}`,
    data: { explanation: { what, why, next }, ...(revision !== undefined ? { revision } : {}) },
  };
}

/** 仅按连续原句核验，不能把标题、元数据、代码或注释当成剧情，也不能跨这些区段拼句。 */
function includesProse(content: string, evidence: string): boolean {
  const quote = evidence.replace(/\r\n?/gu, "\n");
  const lines = content.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  let metadata = lines[0]?.trim() === "---";
  let fence = "";
  const prose = lines.map((line, index) => {
    const trimmed = line.trim();
    if (metadata) {
      if (index && trimmed === "---") metadata = false;
      return null;
    }
    if (fence) {
      if (trimmed.startsWith(fence) && /^[`~]+$/u.test(trimmed)) fence = "";
      return null;
    }
    fence = /^(`{3,}|~{3,})/u.exec(trimmed)?.[0] ?? "";
    return fence || /^#{1,6}\s/u.test(trimmed) ? null : line;
  });
  return !quote.includes("\0") && prose.map((line) => line ?? "\0").join("\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, "\0").includes(quote);
}

function matchesPrior(belief: WorldBeliefInput, prior: WorldBeliefView): boolean {
  const { observer, claim, action } = belief;
  const sameObserver = typeof observer === "string" ? observer === prior.observer
    : typeof prior.observer === "object" && observer.characterId === prior.observer.characterId;
  if (!sameObserver) return false;
  return "routeId" in claim
    ? "routeId" in prior.claim && claim.routeId === prior.claim.routeId && (action !== "retract" || claim.passable === prior.claim.passable)
    : "locationId" in prior.claim && claim.locationId === prior.claim.locationId && (action !== "retract" || claim.state === prior.claim.state);
}

/** 作者写入口。先锁章节再锁图集，最后同步核验台账与替代关系并追加事件；不触发事实归约。 */
export async function handleRecordBelief(input: WorldMapWriteInput, deps: WorldMapWriteDeps): Promise<WorldMapWriteResponse> {
  const { bookId, expectedRevision } = input;
  const { bookRoot, storage } = deps;
  const parsed = WorldBeliefInputSchema.safeParse(input.belief);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    return reject("invalid-belief", `认知记录 ${field ? `belief.${field}` : "belief"} 不符合要求。`,
      "认知需有明确观察者、说法、来源、获悉章和原文证据。", "请核对字段；发生章不能晚于获悉章，撤回需指定原事件。");
  }
  if (typeof expectedRevision !== "string" || !expectedRevision.trim()) {
    return reject("missing-map-revision", "记录认知缺少地图修订号。", "旧地图中的地点或路线可能已经改变。",
      '请先调用 jingwei.read(scope="spatial")，将 revision 作为 expectedRevision 提交。');
  }
  const belief = parsed.data;
  const { chapterNumber, observer, claim, replacesEventId, sourceCharacterId } = belief;
  if (belief.action === "correct" && !replacesEventId) {
    return reject("invalid-belief-replacement", "纠正说法未指定原事件。", "直接覆盖可能影响另一份独立证据。",
      "请查询同一观察者的当前说法，将其 eventId 作为 replacesEventId 提交。");
  }
  try {
    const book = storage && await createBookRepository(storage).getById(bookId);
    if (!storage || !book || (await readBookConfigFile(bookRoot))?.id !== bookId) {
      return reject("book-binding-mismatch", "无法确认当前书籍。", "书籍绑定、目录与存储必须属于同一本书。", "请重新打开作品后再试。");
    }
    return await withChapterIndexLock(bookRoot, async () => {
      const [index, files] = await Promise.all([readChapterIndex(bookRoot), listChapterFiles(bookRoot)]);
      const matches = files.filter((file) => file.number === chapterNumber);
      if (matches.length !== 1 || index.filter((entry) => entry.number === chapterNumber).length !== 1) {
        return reject("invalid-belief-chapter", `无法唯一定位第 ${chapterNumber} 章正文。`, "章节缺失、重号或尚未登记，不能作为证据。",
          "请核对章节目录并完成该章结算。");
      }
      const path = await resolveSafeBookFilePath(bookRoot, matches[0]!.relativePath);
      const content = await readFile(path, "utf8");
      const contentFingerprint = chapterContentFingerprint(content);
      const staleChapters = replacesEventId ? await readInvalidSettlementChapters(storage, bookId, bookRoot) : [];
      return withWorldMapWrite(bookRoot, async () => {
        const { map, revision } = await loadWorldMap(bookRoot);
        if (revision !== expectedRevision) {
          return reject("WORLD_MAP_REVISION_CONFLICT", "地图已更新，没有记录认知。", "原地点或路线可能已改变。",
            "请重新读取地图，核对目标后携带最新 expectedRevision 提交。", revision);
        }
        if (readSettlementVersions(storage, bookId, chapterNumber).get(chapterNumber)?.contentFingerprint !== contentFingerprint) {
          return reject("belief-settlement-not-fresh", `第 ${chapterNumber} 章尚未结算或结算已过期。`, "无法确认引文来自当前已结算的正文。",
            "请先重新结算该章，再以当前正文原句记录。");
        }
        if (!includesProse(content, belief.evidenceText)) {
          return reject("invalid-belief-evidence", `第 ${chapterNumber} 章正文中没有这段原句。`, "标题、批注或其他章节的内容不能证明本章所知。",
            "请从获悉章正文复制连续原文作为 evidenceText。");
        }
        for (const entityId of [typeof observer === "object" ? observer.characterId : undefined, sourceCharacterId]) {
          if (!entityId) continue;
          const entity = findKnowledgeEntity(storage, bookId, { entityId });
          if (entity?.type !== "character" || (entity.firstChapter ?? 0) > chapterNumber) {
            return reject("invalid-belief-character", "无法确认该章的观察者或消息来源。", "角色必须是本书截至该章已有的角色实体。",
              "请核对章号和角色实体 ID，勿用名字或经纬条目 ID 替代。");
          }
        }
        const exists = "routeId" in claim ? map.edges.some((edge) => edge.id === claim.routeId)
          : map.locations.some((location) => location.id === claim.locationId);
        if (!exists) {
          return reject("invalid-belief-target", "地图中没有指定的路线或地点。", "认知必须关联本书地图的稳定 ID。",
            "请读取当前地图，核对 routeId 或 locationId 后再试。");
        }
        if (replacesEventId) {
          // 不只回放到写入章：旧章调用不能再撤回后来已被作者纠正或撤回的记录。
          const snapshot = readWorldBeliefs({ storage, bookId, observer: "author", staleChapters });
          const prior = snapshot.current.find((item) => item.eventId === replacesEventId);
          if (!prior || prior.chapterNumber > chapterNumber || !matchesPrior(belief, prior)) {
            return reject("invalid-belief-replacement", "无法替代指定的认知事件。", "须为同一观察者对同一目标的当前说法，不能引用未来或已失效的记录；撤回时说法也须相同。",
              "请检查后续章节有无纠正或撤回，核对 replacesEventId 和 claim。");
          }
        }
        const event = createWorldBeliefEvent({ ...belief, bookId, contentFingerprint });
        persistNarrativeEvents(storage, [event]);
        const summary = `已追加第 ${chapterNumber} 章${belief.action === "retract" ? "撤回" : belief.action === "correct" ? "纠正" : ""}记录，原文依据已核对，地图未改动。`;
        return {
          ok: true, renderer: "generic", summary,
          data: { revision, previousRevision: revision, eventId: event.id, applied: [summary], rejected: [] },
        } satisfies WorldMapWriteResponse;
      });
    });
  } catch (error) {
    if (error instanceof WorldMapError && error.explanation) {
      return { ok: false, renderer: "generic", error: error.code, summary: error.message, data: { explanation: error.explanation } };
    }
    return reject("belief-write-failed", "未能写入认知事件。", "书籍、正文或叙事记忆暂时无法核验或保存。", "请检查作品、章节和存储状态后重试。");
  }
}
