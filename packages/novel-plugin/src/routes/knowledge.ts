/**
 * 人物知情边界路由（T4.3 知情部分）：回答「第 N 章时这个角色知道什么 / 还不知道什么」。
 *
 *   GET /api/books/:bookId/narrative-memory/knowledge?entityId=&entryId=&chapter=
 *
 * - entityId（实体索引 id，`ent:<bookId>:<经纬条目 id>`）与 entryId（经纬条目 id）二选一；
 * - 默认作者视角，chapter 缺省表示「至今」；perspective=pov 只返回指定角色截至正整章号的已知事实；
 * - sourceChapter 是原文来源章；chapterAvailable 表示正文可用，quote 仅向作者提供核验过的唯一摘录；
 * - knows：截至该章他知道、且事实仍有效的记忆（来源叙事知情账，只含已确认事实）；
 * - includeHistory=1：仅作者可选，history 按知情章列出已确认的角色认知（含当前与既往）；
 * - unaware：截至该章已发生、他不在场的关键事实——写作时他还不该知道，用参与者字段反推；
 * - state：现状，每方面取该章前最后一条状态流水值。
 *
 * 空结果一律带 explanation（发生了什么 / 为什么要看 / 建议怎么做）。
 * 只读实体索引、知情账、事实事件与已绑定的正文，不按名字匹配。
 */

import { Hono, type Context } from "hono";
import { getStorageDatabase, type StorageDatabase } from "@vivy1024/novelfork-core";

import {
  explainKnowledgeEmpty,
  queryEntityKnowledge,
  queryPovKnowledge,
  type EntityKnowledgeAnswer,
  type KnowledgeEmptyReason,
} from "../engine/narrative-entity/knowledge-index.js";
import { readInvalidSettlementChapters } from "../engine/narrative-memory/settlement-freshness.js";
import { readSettlementVersions } from "../engine/narrative-memory/settlement-idempotency.js";
import { createEvidenceSourceResolver } from "../engine/writing-resource/evidence-source.js";

export interface KnowledgeRouterOptions {
  readonly storage?: StorageDatabase;
  readonly resolveBookRoot?: (bookId: string) => string;
}

const BASE = "/api/books/:bookId/narrative-memory/knowledge";

function parseChapter(params: URLSearchParams, restricted: boolean, includeHistory: boolean): number | undefined | "invalid" {
  const raw = params.get("chapter")?.trim();
  if (raw === undefined || raw === "latest") return restricted ? "invalid" : undefined;
  if ((restricted || includeHistory) && !/^[1-9]\d*$/u.test(raw)) return "invalid";
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : "invalid";
}

function invalid(c: Context, summary: string): Response {
  return c.json({
    error: "invalid-input", summary,
    explanation: {
      whatHappened: summary,
      whyItMatters: "查询范围不明确，无法判断该角色在指定章节已经知道哪些事实。",
      suggestedAction: "请重新选择角色和章节，使用作者或角色视角查询。",
    },
  }, 400);
}

function emptyBody(
  answer: EntityKnowledgeAnswer,
  reason: KnowledgeEmptyReason,
  context: { chapter?: number; name?: string } = {},
) {
  return {
    ok: true,
    status: "empty" as const,
    reason,
    explanation: explainKnowledgeEmpty(reason, context),
    stats: answer.stats,
  };
}

export function createKnowledgeRouter(options: KnowledgeRouterOptions = {}): Hono {
  const app = new Hono();

  app.get(BASE, async (c) => {
    c.header("Cache-Control", "no-store");
    const bookId = c.req.param("bookId")?.trim();
    if (!bookId) return invalid(c, "bookId 不能为空。");
    const params = new URL(c.req.url).searchParams;
    for (const key of params.keys()) {
      if (!["perspective", "chapter", "entityId", "entryId", "includeHistory"].includes(key)) return invalid(c, "知情范围查询含不支持的参数。");
      if (params.getAll(key).length > 1) return invalid(c, `${key} 不能重复。`);
    }
    const perspective = params.get("perspective") ?? "author";
    if (perspective !== "author" && perspective !== "pov") return invalid(c, "perspective 只支持 author 或 pov。");
    const includeHistory = params.has("includeHistory");
    if (includeHistory && (perspective !== "author" || params.get("includeHistory") !== "1")) {
      return invalid(c, "仅作者视角可使用 includeHistory=1 查询知情历史。");
    }
    const chapter = parseChapter(params, perspective === "pov", includeHistory);
    if (chapter === "invalid") return invalid(c, "chapter 必须是正整数。");
    const entityId = params.get("entityId")?.trim();
    const entryId = params.get("entryId")?.trim();
    if (!entityId && !entryId) return invalid(c, "需要 entityId（实体 id）或 entryId（条目 id）。");
    if ((perspective === "pov" || includeHistory) && entityId !== undefined && entryId !== undefined) {
      return invalid(c, "entityId 与 entryId 必须二选一。");
    }

    try {
      const storage = options.storage ?? getStorageDatabase();
      const bookRoot = options.resolveBookRoot?.(bookId);
      // 未接入可信书根的宿主不能为角色证明既有结算仍然有效；保留旧作者接口的数据库读取能力。
      const staleChapters = bookRoot
        ? await readInvalidSettlementChapters(storage, bookId, bookRoot)
        : perspective === "pov" || includeHistory ? [...readSettlementVersions(storage, bookId).keys()] : [];
      const lookup = { ...(entityId ? { entityId } : { entryId }), staleChapters };
      const resolveSource = await createEvidenceSourceResolver(bookRoot);
      async function withSource<T extends { sourceChapter?: number; evidence?: string | null }>(row: T) {
        if (!row.sourceChapter) return row;
        if (perspective === "pov") {
          const { chapterAvailable } = await resolveSource(row.sourceChapter);
          return { ...row, chapterAvailable };
        }
        const evidence = staleChapters.includes(row.sourceChapter) ? undefined : row.evidence;
        return { ...row, ...await resolveSource(row.sourceChapter, evidence) };
      }
      if (perspective === "pov") {
        if (chapter === undefined) return invalid(c, "角色视角需要指定章号。");
        const knows = queryPovKnowledge(storage, bookId, { ...lookup, chapter });
        if (!knows?.length) {
          const reason = knows === null ? "schema-missing" : "no-knowledge";
          return c.json({
            ok: true, perspective, chapter, status: "empty", reason,
            explanation: explainKnowledgeEmpty(reason, { chapter }), knows: [],
          });
        }
        return c.json({ ok: true, perspective, chapter, status: "ok", knows: await Promise.all(knows.map(withSource)) });
      }
      const answer = queryEntityKnowledge(storage, bookId, {
        ...lookup, includeHistory, ...(chapter !== undefined ? { chapter } : {}),
      });
      if (answer.schemaMissing) return c.json({ ...emptyBody(answer, "schema-missing"), ...(chapter !== undefined ? { chapter } : {}) });
      if (answer.stats.entities === 0) {
        return c.json({ ...emptyBody(answer, "index-empty"), ...(chapter !== undefined ? { chapter } : {}) });
      }
      if (!answer.entity) return c.json({ ...emptyBody(answer, "entity-not-found"), ...(chapter !== undefined ? { chapter } : {}) });
      // 三组共用在途的来源章读取，历史与现状引用同一章时只读一次。
      const [knows, unaware, history] = await Promise.all([
        Promise.all(answer.knows.map(withSource)),
        Promise.all(answer.unaware.map(withSource)),
        answer.history && Promise.all(answer.history.map(withSource)),
      ]);
      const payload: Record<string, unknown> = {
        ok: true,
        status: "ok",
        chapter: answer.chapter,
        entity: answer.entity,
        stats: answer.stats,
        state: answer.state,
        knows,
        unaware,
        ...(history ? { history } : {}),
      };
      if (answer.knows.length === 0 && !answer.history?.length) {
        payload.notice = explainKnowledgeEmpty("no-knowledge", {
          name: answer.entity.name,
          ...(chapter !== undefined ? { chapter } : {}),
        });
      }
      return c.json(payload);
    } catch (error) {
      return c.json({
        error: "knowledge-read-failed",
        summary: "读取知情边界失败。",
        explanation: {
          whatHappened: "读取知情边界失败。",
          whyItMatters: "暂时无法验证角色在该章的知情范围。",
          suggestedAction: "请检查书籍和章节是否可读，然后重试。",
        },
        ...(perspective === "author" ? { detail: error instanceof Error ? error.message : String(error) } : {}),
      }, 500);
    }
  });

  return app;
}
