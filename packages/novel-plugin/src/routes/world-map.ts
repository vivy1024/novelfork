/**
 * 世界地图 HTTP 路由（阶段 3A）。
 *
 * - GET    /api/books/:bookId/world-map                读取地图（无文件返回默认空地图；?syncJingwei=1 附候选）
 * - PUT    /api/books/:bookId/world-map                Zod 校验保存，expectedRevision 乐观并发（409），自动落历史快照
 * - POST   /api/books/:bookId/world-map/sync-jingwei   从本书经纬同步新地点/势力
 * - GET    /api/books/:bookId/world-map/history        历史快照列表
 * - POST   /api/books/:bookId/world-map/restore        一键恢复到历史快照
 * - POST   /api/books/:bookId/world-map/query                  统一空间查询（kind: route/context/continuity/brief）
 * - POST   /api/books/:bookId/world-map/stage-candidates       拆书式换地图候选（规则初筛 + 卷纲推导 + 否决过滤）
 * - POST   /api/books/:bookId/world-map/stage-candidates/reject 标记候选「不是换图」，写入作者否决记忆
 * - GET    /api/books/:bookId/world-map/stages/audit           只读比对当前舞台卡与经纬卷纲章节范围
 */

import { Hono } from "hono";
import { getStorageDatabase, isSafeBookId, type StorageDatabase } from "@vivy1024/novelfork-core";

import { createBookRepository } from "../engine/jingwei/repositories/book-repo.js";
import { createStoryJingweiEntryRepository } from "../engine/jingwei/repositories/entry-repo.js";
import {
  recordAuthorRejection,
  stageShiftCandidateRejectionKey,
} from "../engine/narrative-memory/author-rejections.js";
import { buildLocationMemoryProjection } from "../engine/world-map/location-memory-projection.js";
import {
  auditStagesAgainstOutline,
  buildSpatialBriefForChapter,
  collectJingweiSyncCandidates,
  deleteMapNode,
  detectSafeBasemapImage,
  detectSpatialContinuityIssues,
  findShortestPath,
  listWorldMapHistory,
  loadWorldMap,
  MAP_KINDS,
  MAX_BASEMAP_ASSET_BYTES,
  queryRegionAndFactionContext,
  readWorldMapBasemapAsset,
  rebuildMapLayer,
  resolveWorldProjection,
  restoreArchivedMap,
  restoreWorldMapFromHistory,
  saveWorldMap,
  syncLocationsAndFactionsFromJingwei,
  TRAVEL_MODES,
  withWorldMapWrite,
  WorldMapError,
  wrapRootMapAbove,
  type JingweiSyncEntry,
  type MapFrame,
  type MapKind,
  type MapScaleTier,
  type TravelMode,
} from "../engine/world-map/index.js";
import { detectBookStageCandidates } from "../handlers/map-stage-candidates.js";
import { loadCurrentVolumeContext } from "../handlers/outline-volume.js";
import {
  computeMediaFingerprint,
  generateMediaAssetId,
  removeMediaAssetBlob,
  upsertMediaAssetRecord,
  writeMediaAssetBinary,
} from "../engine/media-assets/index.js";
import type { RouterContext } from "./context.js";

export interface CreateWorldMapRouterOptions {
  readonly storage?: StorageDatabase;
  /** 服务端可信的书根解析；缺省回退 ctx.state.bookDir。 */
  readonly resolveBookRoot?: (bookId: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorStatus(code: string): 400 | 404 | 409 | 413 | 422 | 500 {
  if (code === "WORLD_MAP_NOT_FOUND" || code === "BOOK_NOT_FOUND") return 404;
  if (
    code === "WORLD_MAP_REVISION_CONFLICT"
    || code === "WORLD_MAP_KIND_LOCKED"
    || code === "WORLD_MAP_VERSION_IMMUTABLE"
  ) {
    return 409;
  }
  if (code === "WORLD_MAP_CORRUPTED") return 422;
  if (code === "WORLD_MAP_PAYLOAD_TOO_LARGE") return 413;
  if (code === "WORLD_MAP_V1_BACKUP_FAILED") return 500;
  return 400;
}

/** PUT 整份地图的体积上限：4 MiB。超出即 413，防止超大请求体打垮内存与磁盘。 */
const WORLD_MAP_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function assertPayloadWithinLimit(c: { req: { header: (name: string) => string | undefined; raw: Request } }): void {
  const contentLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
  if (Number.isFinite(contentLength) && contentLength > WORLD_MAP_MAX_PAYLOAD_BYTES) {
    throw new WorldMapError("请求体超过 4 MiB 上限。", "WORLD_MAP_PAYLOAD_TOO_LARGE", {
      what: `这份地图数据（${Math.round(contentLength / 1024 / 1024 * 10) / 10} MiB）超出了单次保存的体积上限。`,
      why: "整份地图是全书空间设定，正常规模远小于此；超大请求体会拖垮内存与磁盘写入。",
      next: "精简地点与路线数量后重试；若确实是超大型世界，请分书或向作者反馈调整上限。",
    });
  }
}

function assertBodyWithinLimit(body: unknown): void {
  // Content-Length 可能缺失（测试直连或 chunked 传输）：以解析后 JSON 的近似体积兜底。
  try {
    const size = Buffer.byteLength(JSON.stringify(body) ?? "", "utf8");
    if (size > WORLD_MAP_MAX_PAYLOAD_BYTES) {
      throw new WorldMapError("请求体超过 4 MiB 上限。", "WORLD_MAP_PAYLOAD_TOO_LARGE", {
        what: "这份地图数据超出了单次保存的体积上限。",
        why: "整份地图是全书空间设定，正常规模远小于此；超大请求体会拖垮内存与磁盘写入。",
        next: "精简地点与路线数量后重试；若确实是超大型世界，请分书或向作者反馈调整上限。",
      });
    }
  } catch (error) {
    if (error instanceof WorldMapError) throw error;
  }
}

export function createWorldMapRouter(
  ctx: RouterContext,
  options: CreateWorldMapRouterOptions = {},
): Hono {
  const app = new Hono();
  const resolveBookRoot = options.resolveBookRoot ?? ((bookId: string) => ctx.state.bookDir(bookId));

  async function resolveStorage(): Promise<StorageDatabase> {
    return options.storage ?? getStorageDatabase();
  }

  function assertBookId(bookId: string): void {
    if (!isSafeBookId(bookId)) {
      throw new WorldMapError(`书籍 ID 不合法：${bookId}`, "WORLD_MAP_INVALID_INPUT", {
        what: "请求里的书籍 ID 含非法字符。",
        why: "非法 ID 可能指向书籍目录之外的文件。",
        next: "从作品列表重新打开这本书。",
      });
    }
  }

  async function assertBookExists(bookId: string): Promise<void> {
    const storage = await resolveStorage();
    const book = await createBookRepository(storage).getById(bookId);
    if (!book) {
      throw new WorldMapError(`找不到书籍：${bookId}`, "BOOK_NOT_FOUND", {
        what: "产品库里没有这本书。",
        why: "没有书籍记录就无法定位它的世界地图。",
        next: "确认书籍绑定正常，必要时在「我的作品」重新校验。",
      });
    }
  }

  async function loadJingweiEntries(bookId: string): Promise<JingweiSyncEntry[]> {
    const storage = await resolveStorage();
    const entries = await createStoryJingweiEntryRepository(storage).listByBook(bookId);
    return entries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      category: entry.category,
      fields: entry.fields,
      summaryMd: entry.summaryMd ?? null,
      contentMd: entry.contentMd,
    }));
  }

  app.onError((error, c) => {
    if (!(error instanceof WorldMapError)) throw error;
    return c.json({
      error: error.message,
      code: error.code,
      explanation: error.explanation ?? {
        what: error.message,
        why: "世界地图是全书空间设定的唯一权威源，写入与查询都必须经过结构校验。",
        next: "检查输入参数或从历史快照恢复后重试。",
      },
    }, errorStatus(error.code));
  });

  // -------------------------------------------------------------------------
  // 读取
  // -------------------------------------------------------------------------
  app.get("/api/books/:bookId/world-map", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const bookRoot = resolveBookRoot(bookId);
    const loaded = await loadWorldMap(bookRoot);

    let syncCandidates: { locations: JingweiSyncEntry[]; factions: JingweiSyncEntry[] } | undefined;
    if (c.req.query("syncJingwei") === "1") {
      const entries = await loadJingweiEntries(bookId);
      const candidates = collectJingweiSyncCandidates(loaded.map, entries);
      syncCandidates = {
        locations: candidates.locations,
        factions: candidates.factions,
      };
    }

    // ?project=1：附带三源合流投影（map 字段始终是原始磁盘文档，投影只读现算，绝不污染编辑保存）。
    let projection: unknown;
    if (c.req.query("project") === "1" && loaded.map.locations.length > 0) {
      try {
        const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
        projection = await resolveWorldProjection({
          storage: await resolveStorage(),
          bookId,
          map: loaded.map,
          ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        });
      } catch {
        projection = undefined;
      }
    }

    return c.json({
      ok: true,
      map: loaded.map,
      revision: loaded.revision,
      ...(syncCandidates ? { syncCandidates } : {}),
      ...(projection ? { projection } : {}),
    });
  });

  /** asOfChapter 查询参数：正整数，非法时返回 undefined（投影降级为全书最新）。 */
  function parseAsOfChapter(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  // -------------------------------------------------------------------------
  // 单地点按章记忆与原文引句回看：GET /api/books/:bookId/world-map/locations/:locationId/memory
  // -------------------------------------------------------------------------
  app.get("/api/books/:bookId/world-map/locations/:locationId/memory", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const locationId = c.req.param("locationId")?.trim();
    if (!locationId) {
      return c.json({ error: "缺少 locationId" }, 400);
    }
    const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
    const loaded = await loadWorldMap(resolveBookRoot(bookId));
    const projections = buildLocationMemoryProjection({
      storage: await resolveStorage(),
      bookId,
      map: loaded.map,
      locationId,
      ...(asOfChapter !== undefined ? { asOfChapter } : {}),
    });
    return c.json({
      ok: true,
      memory: projections[0] ?? null,
    });
  });

  // -------------------------------------------------------------------------
  // 独立投影端点：GET /api/books/:bookId/world-map/projection?asOfChapter=N
  // -------------------------------------------------------------------------
  app.get("/api/books/:bookId/world-map/projection", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const loaded = await loadWorldMap(resolveBookRoot(bookId));
    if (loaded.map.locations.length === 0) {
      return c.json({ ok: true, projection: null, empty: true });
    }
    const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
    const povCharacter = c.req.query("pov")?.trim() || undefined;
    const projection = await resolveWorldProjection({
      storage: await resolveStorage(),
      bookId,
      map: loaded.map,
      ...(asOfChapter !== undefined ? { asOfChapter } : {}),
      ...(povCharacter ? { povCharacter } : {}),
    });
    return c.json({ ok: true, projection });
  });

  // -------------------------------------------------------------------------
  // 保存（expectedRevision 乐观并发）
  // -------------------------------------------------------------------------
  app.put("/api/books/:bookId/world-map", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    assertPayloadWithinLimit(c);
    const body = await c.req.json().catch(() => null);
    assertBodyWithinLimit(body);
    if (!isRecord(body) || !isRecord(body.map)) {
      throw new WorldMapError("请求体必须是 { map, expectedRevision? } 对象。", "WORLD_MAP_INVALID_INPUT", {
        what: "保存世界地图的请求体结构不对。",
        why: "地图必须整份提交，防止半份数据覆盖全书空间设定。",
        next: "提交 { map: <完整地图>, expectedRevision: <读取时的 revision> }。",
      });
    }
    const hasExpected = typeof body.expectedRevision === "string" || body.expectedRevision === null;
    const saved = await saveWorldMap(resolveBookRoot(bookId), {
      map: body.map,
      expectedRevision: hasExpected ? (body.expectedRevision as string | null) : undefined,
      enforceRevision: hasExpected,
    });
    return c.json({ ok: true, map: saved.map, revision: saved.revision });
  });

  // -------------------------------------------------------------------------
  // 经纬同步
  // -------------------------------------------------------------------------
  app.post("/api/books/:bookId/world-map/sync-jingwei", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    await assertBookExists(bookId);
    const bookRoot = resolveBookRoot(bookId);
    const entries = await loadJingweiEntries(bookId);
    const loaded = await loadWorldMap(bookRoot);
    const result = syncLocationsAndFactionsFromJingwei(loaded.map, entries);
    if (result.addedLocations.length === 0 && result.addedFactions.length === 0 && result.updatedSummaries === 0) {
      return c.json({
        ok: true,
        map: result.map,
        revision: loaded.revision,
        addedLocations: [],
        addedFactions: [],
        updatedSummaries: 0,
        changed: false,
      });
    }
    // 同步写入：expectedRevision 就是刚读到的 revision，别人抢先改了就让调用方重试。
    // 注意：即使没有新增地点/势力，只要回填了 summary（updatedSummaries > 0）也必须落盘，
    // 否则简介补齐会静默丢失、下次同步一遍又一遍重做。
    const saved = await saveWorldMap(bookRoot, {
      map: result.map,
      expectedRevision: loaded.revision,
      enforceRevision: true,
    });
    return c.json({
      ok: true,
      map: saved.map,
      revision: saved.revision,
      addedLocations: result.addedLocations,
      addedFactions: result.addedFactions,
      updatedSummaries: result.updatedSummaries,
      changed: true,
    }, 201);
  });

  // -------------------------------------------------------------------------
  // v2 树操作：重建这一层 / 补上层 / 删图 / 撤销归档（§3.4/§3.5）
  // 全部经 withWorldMapWrite 串行化 + 原子写 + 每次保存自动落历史快照，
  // 归档（archivedMaps）保证「撤销这一步」可一步恢复。
  // -------------------------------------------------------------------------

  /** 在读改写串行锁内执行一次结构变更并落盘（revision 冲突由 save 的 enforce 校验兜底）。 */
  async function mutateAndSave(
    bookRoot: string,
    mutate: (map: import("../engine/world-map/index.js").WorldMapDocument) => {
      doc: import("../engine/world-map/index.js").WorldMapDocument;
    },
  ) {
    return withWorldMapWrite(bookRoot, async () => {
      const loaded = await loadWorldMap(bookRoot);
      const result = mutate(loaded.map);
      const saved = await saveWorldMap(bookRoot, {
        map: result.doc,
        expectedRevision: loaded.revision,
        enforceRevision: true,
        alreadyLocked: true,
      });
      return saved;
    });
  }

  app.post("/api/books/:bookId/world-map/rebuild", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mapId !== "string" || typeof body.kind !== "string"
      || !(MAP_KINDS as readonly string[]).includes(body.kind)) {
      throw new WorldMapError("重建图层请求体必须是 { mapId, kind, scaleTier?, name?, frame?, aspectMode? }。", "WORLD_MAP_INVALID_INPUT", {
        what: "重建图层需要目标图 id 与新图种。",
        why: "新图种决定坐标系，缺了它无法换算或回托盘。",
        next: `kind 取 ${MAP_KINDS.join("/")} 之一。`,
      });
    }
    const aspectMode = body.aspectMode === "crop" ? "crop" as const : "fit" as const;
    let rebuildResult: ReturnType<typeof rebuildMapLayer> | undefined;
    const saved = await mutateAndSave(resolveBookRoot(bookId), (map) => {
      rebuildResult = rebuildMapLayer(map, body.mapId as string, body.kind as MapKind, {
        ...(typeof body.scaleTier === "string" ? { scaleTier: body.scaleTier as MapScaleTier } : {}),
        ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
        ...(isRecord(body.frame) ? { frame: body.frame as unknown as MapFrame } : {}),
        aspectMode,
      });
      return { doc: rebuildResult.doc };
    });
    return c.json({
      ok: true,
      map: saved.map,
      revision: saved.revision,
      newMapId: rebuildResult?.newMapId,
      migratedPlacements: rebuildResult?.migratedPlacements ?? 0,
      trayPlacements: rebuildResult?.trayPlacements ?? 0,
    });
  });

  app.post("/api/books/:bookId/world-map/wrap-root", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.name !== "string" || !body.name.trim()
      || typeof body.scaleTier !== "string" || typeof body.kind !== "string"
      || !(MAP_KINDS as readonly string[]).includes(body.kind)) {
      throw new WorldMapError("补上层请求体必须是 { name, scaleTier, kind, frame?, oldRootRepresentsLocationId? }。", "WORLD_MAP_INVALID_INPUT", {
        what: "在最顶层上方补一层需要新图的名称、尺度与图种。",
        why: "尺度图种在建图时绑定且之后只读，必须一次选对。",
        next: "例如 { name: \"太阳系\", scaleTier: \"star-system\", kind: \"star-map-3d\" }。",
      });
    }
    const oldRootRepresentsLocationId = typeof body.oldRootRepresentsLocationId === "string"
      ? body.oldRootRepresentsLocationId.trim()
      : undefined;
    const saved = await mutateAndSave(resolveBookRoot(bookId), (map) => {
      const wrapped = wrapRootMapAbove(map, {
        name: (body.name as string).trim(),
        scaleTier: body.scaleTier as MapScaleTier,
        kind: body.kind as MapKind,
        ...(isRecord(body.frame) ? { frame: body.frame as unknown as MapFrame } : {}),
      });
      const finalDoc = oldRootRepresentsLocationId
        ? {
            ...wrapped,
            maps: wrapped.maps.map((node) =>
              node.id === map.rootMapId ? { ...node, representsLocationId: oldRootRepresentsLocationId } : node),
          }
        : wrapped;
      return { doc: finalDoc };
    });
    return c.json({ ok: true, map: saved.map, revision: saved.revision, newRootMapId: saved.map.rootMapId }, 201);
  });

  app.post("/api/books/:bookId/world-map/delete-map", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mapId !== "string" || !body.mapId.trim()) {
      throw new WorldMapError("删除地图请求体必须是 { mapId }。", "WORLD_MAP_INVALID_INPUT");
    }
    let deleteResult: ReturnType<typeof deleteMapNode> | undefined;
    const saved = await mutateAndSave(resolveBookRoot(bookId), (map) => {
      deleteResult = deleteMapNode(map, body.mapId as string);
      return { doc: deleteResult.doc };
    });
    return c.json({
      ok: true,
      map: saved.map,
      revision: saved.revision,
      reparentedChildMapIds: deleteResult?.reparentedChildMapIds ?? [],
      trayLocationIds: deleteResult?.trayLocationIds ?? [],
    });
  });

  app.post("/api/books/:bookId/world-map/restore-archived", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.archivedId !== "string" || !body.archivedId.trim()) {
      throw new WorldMapError("撤销归档请求体必须是 { archivedId }。", "WORLD_MAP_INVALID_INPUT", {
        what: "需要指定要撤销的归档条目。",
        why: "archivedMaps 里可能同时躺着多次重建/删除的历史，必须点名撤哪一个。",
        next: "从 GET /world-map 返回的 map.archivedMaps 里挑 archivedId。",
      });
    }
    const saved = await mutateAndSave(resolveBookRoot(bookId), (map) => ({
      doc: restoreArchivedMap(map, body.archivedId as string),
    }));
    return c.json({ ok: true, map: saved.map, revision: saved.revision });
  });

  // -------------------------------------------------------------------------
  // 历史快照
  // -------------------------------------------------------------------------
  app.get("/api/books/:bookId/world-map/history", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const history = await listWorldMapHistory(resolveBookRoot(bookId));
    return c.json({ ok: true, history });
  });

  app.post("/api/books/:bookId/world-map/restore", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.historyId !== "string" || !body.historyId.trim()) {
      throw new WorldMapError("恢复世界地图历史快照必须提供 historyId。", "WORLD_MAP_INVALID_INPUT");
    }
    const restored = await restoreWorldMapFromHistory(resolveBookRoot(bookId), body.historyId);
    return c.json({ ok: true, map: restored.map, revision: restored.revision });
  });

  // -------------------------------------------------------------------------
  // 统一空间查询
  // -------------------------------------------------------------------------
  app.post("/api/books/:bookId/world-map/query", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.kind !== "string") {
      throw new WorldMapError("查询请求体必须是 { kind: \"route\" | \"context\" | \"continuity\" | \"brief\", ... }。", "WORLD_MAP_INVALID_INPUT");
    }
    const loaded = await loadWorldMap(resolveBookRoot(bookId));
    const map = loaded.map;

    if (body.asOfChapter !== undefined
      && (typeof body.asOfChapter !== "number" || !Number.isInteger(body.asOfChapter) || body.asOfChapter < 1)) {
      throw new WorldMapError("asOfChapter 必须是正整数。", "WORLD_MAP_INVALID_INPUT", {
        what: `收到的 asOfChapter 是 ${JSON.stringify(body.asOfChapter)}。`,
        why: "章节号用于判定路线可见窗口，非正整数会让可见性判断失去意义。",
        next: "传当前章节号的正整数，或省略该字段表示不限章节。",
      });
    }
    const asOfChapter = typeof body.asOfChapter === "number"
      ? Math.trunc(body.asOfChapter)
      : undefined;

    if (body.maxReasonableSpeedMultiplier !== undefined
      && (typeof body.maxReasonableSpeedMultiplier !== "number"
        || !Number.isFinite(body.maxReasonableSpeedMultiplier)
        || body.maxReasonableSpeedMultiplier <= 0
        || body.maxReasonableSpeedMultiplier > 100)) {
      throw new WorldMapError("maxReasonableSpeedMultiplier 必须是有限正数且 ≤ 100。", "WORLD_MAP_INVALID_INPUT", {
        what: `收到的 maxReasonableSpeedMultiplier 是 ${JSON.stringify(body.maxReasonableSpeedMultiplier)}。`,
        why: "速度放大系数决定瞬移判定的容差，非有限值或离谱大值会让体检结论失真。",
        next: "传 0–100 之间的正数（默认 1.5），或省略该字段。",
      });
    }
    const mode: TravelMode | undefined = typeof body.mode === "string" && (TRAVEL_MODES as readonly string[]).includes(body.mode)
      ? body.mode as TravelMode
      : undefined;

    if (body.kind === "route") {
      if (typeof body.fromLocationId !== "string" || typeof body.toLocationId !== "string") {
        throw new WorldMapError("路线查询需要 fromLocationId 与 toLocationId。", "WORLD_MAP_INVALID_INPUT");
      }
      const result = findShortestPath(map, {
        fromLocationId: body.fromLocationId,
        toLocationId: body.toLocationId,
        ...(mode ? { mode } : {}),
        ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        ...(body.allowBlocked === true ? { allowBlocked: true } : {}),
      });
      return c.json({ ok: true, kind: "route", result });
    }

    if (body.kind === "context") {
      if (typeof body.locationId !== "string") {
        throw new WorldMapError("上下文查询需要 locationId。", "WORLD_MAP_INVALID_INPUT");
      }
      const result = queryRegionAndFactionContext(map, body.locationId);
      if (!result) {
        throw new WorldMapError(`地点「${body.locationId}」不在世界地图上。`, "WORLD_MAP_NOT_FOUND");
      }
      return c.json({ ok: true, kind: "context", result });
    }

    // continuity / brief 优先吃三源合流投影：故事日历时间差、叙事位置流与角色势力归属自动生效；
    // 投影失败时静默回退磁盘地图，查询绝不因记忆层损坏而失败。
    async function projectedForQuery(): Promise<import("../engine/world-map/index.js").WorldProjectionResult | null> {
      if (map.locations.length === 0) return null;
      try {
        return await resolveWorldProjection({
          storage: await resolveStorage(),
          bookId,
          map,
          ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        });
      } catch {
        return null;
      }
    }

    if (body.kind === "continuity") {
      const projection = await projectedForQuery();
      // 无覆盖参数时直接用投影内算好的体检；带覆盖（角色过滤/容差/出行方式）时
      // 用投影的 continuityContext 重放同一上下文重算，结论与投影口径一致。
      const hasOverrides = typeof body.characterName === "string"
        || typeof body.maxReasonableSpeedMultiplier === "number"
        || mode !== undefined;
      const report = projection && !hasOverrides
        ? projection.continuity
        : detectSpatialContinuityIssues(projection?.map ?? map, {
          ...(typeof body.characterName === "string" ? { characterName: body.characterName } : {}),
          ...(typeof body.maxReasonableSpeedMultiplier === "number" ? { maxReasonableSpeedMultiplier: body.maxReasonableSpeedMultiplier } : {}),
          ...(mode ? { mode } : {}),
          ...(projection ? {
            chapterStoryDays: new Map(Object.entries(projection.continuityContext.chapterStoryDays).map(([k, v]) => [Number(k), v])),
            simultaneousChapters: new Set(projection.continuityContext.simultaneousChapterPairs),
            characterFactions: new Map(Object.entries(projection.continuityContext.characterFactions)),
          } : {}),
        });
      return c.json({ ok: true, kind: "continuity", result: report, ...(projection ? { projected: true } : {}) });
    }

    if (body.kind === "brief") {
      const locationIds = Array.isArray(body.locationIds)
        ? body.locationIds.filter((id): id is string => typeof id === "string")
        : [];
      const characterNames = Array.isArray(body.characterNames)
        ? body.characterNames.filter((name): name is string => typeof name === "string")
        : undefined;
      const projection = await projectedForQuery();
      const markdown = buildSpatialBriefForChapter(projection?.map ?? map, {
        locationIds,
        ...(characterNames ? { characterNames } : {}),
        ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        ...(mode ? { mode } : {}),
      });
      return c.json({ ok: true, kind: "brief", result: { markdown }, ...(projection ? { projected: true } : {}) });
    }

    throw new WorldMapError(`未知的空间查询类型「${body.kind}」。`, "WORLD_MAP_INVALID_INPUT", {
      what: "kind 必须是 route / context / continuity / brief 之一。",
      why: "统一查询入口按 kind 分发到不同的确定性算法。",
      next: "检查 kind 拼写后重试。",
    });
  });

  // -------------------------------------------------------------------------
  // 剧情舞台卡：换地图候选（初筛 + 卷纲推导）、否决记忆写入、卷纲一致性体检
  // -------------------------------------------------------------------------
  app.post("/api/books/:bookId/world-map/stage-candidates", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    const fromChapter = isRecord(body) && typeof body.fromChapter === "number" && Number.isInteger(body.fromChapter) && body.fromChapter > 0
      ? body.fromChapter
      : undefined;
    const toChapter = isRecord(body) && typeof body.toChapter === "number" && Number.isInteger(body.toChapter) && body.toChapter > 0
      ? body.toChapter
      : undefined;
    const protagonistName = isRecord(body) && typeof body.protagonistName === "string" && body.protagonistName.trim()
      ? body.protagonistName.trim()
      : undefined;
    const windowSize = isRecord(body) && typeof body.windowSize === "number" && Number.isInteger(body.windowSize) && body.windowSize >= 1
      ? body.windowSize
      : undefined;

    const storage = await resolveStorage();
    const detected = await detectBookStageCandidates({
      bookId,
      bookRoot: resolveBookRoot(bookId),
      storage,
      ...(fromChapter !== undefined ? { fromChapter } : {}),
      ...(toChapter !== undefined ? { toChapter } : {}),
      ...(protagonistName ? { protagonistName } : {}),
      ...(windowSize !== undefined ? { windowSize } : {}),
    });
    return c.json({
      ok: true,
      candidates: detected.candidates,
      outlineCandidates: detected.outlineCandidates,
      rejectedCount: detected.rejectedCount,
    });
  });

  app.post("/api/books/:bookId/world-map/stage-candidates/reject", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    const text = isRecord(body) && typeof body.text === "string" ? body.text.trim() : "";
    const rawKey = isRecord(body) && typeof body.key === "string" ? body.key.trim() : "";
    if (!text && !rawKey) {
      throw new WorldMapError("否决换图候选需要提供 text（或 key）。", "WORLD_MAP_INVALID_INPUT", {
        what: "请求体缺少候选说明 text 与键 key。",
        why: "否决记忆需要稳定的规范化键，后续才能自动过滤掉同一条候选。",
        next: "提交 { text: \"候选名称\", key?: \"candidate.rejectionKey\", chapterNumber?: 201 }。",
      });
    }
    const chapterNumberRaw = isRecord(body) ? body.chapterNumber : undefined;
    if (chapterNumberRaw !== undefined && (typeof chapterNumberRaw !== "number" || !Number.isInteger(chapterNumberRaw) || chapterNumberRaw < 1)) {
      throw new WorldMapError("chapterNumber 必须是正整数。", "WORLD_MAP_INVALID_INPUT");
    }
    const chapterNumber = typeof chapterNumberRaw === "number" ? chapterNumberRaw : undefined;
    const key = rawKey || stageShiftCandidateRejectionKey(text, chapterNumber ? { chapter: chapterNumber } : undefined);
    const storage = await resolveStorage();
    const rejection = recordAuthorRejection(storage, {
      bookId,
      kind: "stage-shift-candidate",
      key,
      text: text || rawKey,
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    });
    return c.json({ ok: true, rejection });
  });

  app.get("/api/books/:bookId/world-map/stages/audit", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const loaded = await loadWorldMap(resolveBookRoot(bookId));
    const includeCandidates = c.req.query("includeCandidates") === "1";
    let volumes: ReturnType<typeof loadCurrentVolumeContext>["volumes"] = [];
    try {
      const storage = await resolveStorage();
      volumes = loadCurrentVolumeContext(storage, bookId).volumes;
    } catch {
      volumes = [];
    }
    const report = auditStagesAgainstOutline(loaded.map, volumes, { includeCandidates });
    return c.json({
      ok: true,
      auditedStageCount: report.auditedStageCount,
      auditedVolumeCount: report.auditedVolumeCount,
      items: report.items,
      audit: report,
    });
  });

  // -------------------------------------------------------------------------
  // 自定义底图二进制安全上传与读取（PNG / JPEG / WebP，≤ 8 MiB）
  // -------------------------------------------------------------------------
  app.post("/api/books/:bookId/world-map/basemap-assets", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const contentLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BASEMAP_ASSET_BYTES + 1024 * 64) {
      throw new WorldMapError("自定义底图体积不能超过 8 MiB。", "WORLD_MAP_PAYLOAD_TOO_LARGE");
    }
    const contentType = c.req.header("content-type") ?? "";
    let bytes: Uint8Array;
    let originalFileName = "";
    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!file || typeof file === "string") {
        throw new WorldMapError("请使用 multipart/form-data 的 file 字段上传图片。", "WORLD_MAP_INVALID_INPUT");
      }
      bytes = new Uint8Array(await file.arrayBuffer());
      originalFileName = typeof file.name === "string" ? file.name : "";
    } else {
      bytes = new Uint8Array(await c.req.arrayBuffer());
    }
    const bookRoot = resolveBookRoot(bookId);
    // 格式魔数校验 + 尺寸解析（复用底图安全校验，拒绝 SVG/脚本；与媒体库的白名单互为双保险）。
    const detected = detectSafeBasemapImage(bytes);
    if (!detected) {
      throw new WorldMapError(
        "不支持的底图格式：仅允许 PNG、JPEG 或 WebP 光栅图片。",
        "WORLD_MAP_INVALID_INPUT",
        {
          what: "上传的文件不是有效的 PNG / JPEG / WebP 图片。",
          why: "为防止脚本注入与渲染异常，底图只接受经过文件头校验的安全光栅图片。",
          next: "将地图导出为 PNG、JPG 或 WebP 后重新上传。",
        },
      );
    }
    if (bytes.byteLength > MAX_BASEMAP_ASSET_BYTES) {
      throw new WorldMapError("自定义底图体积不能超过 8 MiB。", "WORLD_MAP_PAYLOAD_TOO_LARGE");
    }

    // 上传底图统一进媒体资产库（story/media-assets）：assetId 直接可作 MapVersion.assetId，
    // 存进地图文档随 PUT 持久化，前端不再依赖易丢的内存态/旧目录副本。
    const now = Date.now();
    const assetId = generateMediaAssetId(now);
    const titleBase = originalFileName.replace(/\.[a-zA-Z0-9]{2,5}$/u, "").trim().slice(0, 200);
    const written = await writeMediaAssetBinary(bookRoot, assetId, bytes, "image");
    try {
      await upsertMediaAssetRecord(bookRoot, {
        assetId,
        bookId,
        kind: "image",
        title: titleBase || "作者上传的地图底图",
        status: "ready",
        revision: 1,
        prompt: "",
        providerId: "author-upload",
        protocol: "author-upload",
        model: "",
        fingerprint: computeMediaFingerprint({
          bookId,
          kind: "image",
          providerId: "author-upload",
          model: "",
          prompt: `upload:${assetId}`,
        }),
        fileName: written.fileName,
        mimeType: written.mimeType,
        byteSize: written.byteSize,
        ...(detected.width !== undefined && detected.height !== undefined
          ? { width: detected.width, height: detected.height }
          : {}),
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // 登记失败时清掉孤儿二进制，避免媒体库出现无法管理的残留文件。
      await removeMediaAssetBlob(bookRoot, written.fileName).catch(() => {});
      throw error;
    }
    return c.json({
      ok: true,
      assetId,
      asset: {
        fileName: written.fileName,
        mimeType: written.mimeType,
        size: written.byteSize,
        ...(detected.width !== undefined && detected.height !== undefined
          ? { width: detected.width, height: detected.height }
          : {}),
      },
      url: `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(assetId)}/content`,
    }, 201);
  });

  app.get("/api/books/:bookId/world-map/basemap-assets/:fileName", async (c) => {
    const bookId = c.req.param("bookId");
    const fileName = c.req.param("fileName");
    assertBookId(bookId);
    const asset = await readWorldMapBasemapAsset(resolveBookRoot(bookId), fileName);
    return new Response(new Uint8Array(asset.bytes), {
      status: 200,
      headers: {
        "Content-Type": asset.mimeType,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  return app;
}
