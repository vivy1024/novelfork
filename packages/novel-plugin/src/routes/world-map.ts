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
import { parseWorldObserver } from "../engine/world-map/world-observer.js";
import { readWorldMapCollab, worldMapSelectionStore } from "../engine/world-map/collab-ledger.js";
import { undoWorldMapAgentWrite } from "../engine/world-map/collab-undo.js";
import { readWorldEvidence } from "../engine/world-map/world-evidence.js";
import { CBDB_BYTES } from "../engine/world-map/cbdb-release.js";
import { cbdbLibrary } from "../engine/world-map/cbdb-library.js";
import { StandardMapDownloadError, standardMapImage } from "../engine/world-map/standard-map.js";
import { streetAction } from "../engine/world-map/street-contract.js";
import { streetLibraryFor } from "../engine/world-map/street-library.js";
import { StreetError } from "../engine/world-map/street-source.js";
import { resolveDefaultReadChapter } from "../engine/jingwei/context/default-read-chapter.js";
import { confirmedWorldMap, readWorldSnapshot } from "../engine/world-map/world-snapshot.js";
import { buildLocationMemoryProjection } from "../engine/world-map/location-memory-projection.js";
import {
  auditStagesAgainstOutline,
  buildSpatialBriefForChapter,
  collectJingweiSyncCandidates,
  deleteMapNode,
  detectSafeBasemapImage,
  findShortestPath,
  listWorldMapHistory,
  loadWorldMap,
  MAP_KINDS,
  MAX_BASEMAP_ASSET_BYTES,
  queryRegionAndFactionContext,
  readWorldMapBasemapAsset,
  rebuildMapLayer,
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
// 统一处理 HTTP 的 pov 和工具协议的 povCharacter，显式空值或相互冲突的参数不能降级到作者。
function observerArgs(url: string, body?: Record<string, unknown>) {
  const params = new URL(url).searchParams;
  const unique = (...values: unknown[]) => {
    const supplied = [...new Set(values.filter((value) => value !== undefined))];
    if (supplied.length > 1 || (supplied.length && typeof supplied[0] !== "string")) {
      throw new WorldMapError("视角参数冲突。请只指定一个观察者和对应的角色。", "WORLD_MAP_INVALID_INPUT");
    }
    return supplied[0] as string | undefined;
  };
  return {
    observer: unique(...params.getAll("observer"), body?.observer),
    povCharacter: unique(...params.getAll("pov"), ...params.getAll("povCharacter"), body?.pov, body?.povCharacter),
  };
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

  async function assertMapResourceAccess(bookId: string, url: string) {
    assertBookId(bookId);
    const { observer, povCharacter } = observerArgs(url);
    if ((observer ?? "author") !== "author" || povCharacter != null) {
      throw new WorldMapError("仅作者可管理地球参考包。", "WORLD_MAP_INVALID_INPUT");
    }
    await assertBookExists(bookId);
  }
  app.on(["GET", "POST"], "/api/books/:bookId/world-map/standard-map", async (c) => {
    c.header("Cache-Control", "no-store");
    await assertMapResourceAccess(c.req.param("bookId"), c.req.url);
    if (Object.keys(c.req.query()).some((key) => key !== "observer") || (await c.req.arrayBuffer()).byteLength) {
      throw new WorldMapError("标准地图只接受固定的官方原图。", "WORLD_MAP_INVALID_INPUT", {
        what: "请求带有额外参数或文件。", why: "下载来源和版本由应用固定。", next: "请在「标准地图」中直接下载原图。",
      });
    }
    try {
      const image = await standardMapImage(c.req.method === "POST");
      if (!image) {
        const what = "本地未找到通过校验的标准地图原图。";
        return c.json({ error: what, code: "WORLD_MAP_NOT_FOUND", explanation: {
          what, why: "查看地图不会自动联网。", next: "请在「标准地图」中下载原图。",
        } }, 404);
      }
      return new Response(new Uint8Array(image), { headers: {
        "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      } });
    } catch (error) {
      const failedDownload = error instanceof StandardMapDownloadError;
      const what = failedDownload ? error.message : "无法读写本地标准地图原图。";
      return c.json({ error: what, code: "STANDARD_MAP_UNAVAILABLE", explanation: {
        what, why: "仅展示与审图号一致且通过完整性校验的官方原图。",
        next: failedDownload ? "请检查网络后重试；如官网已换版，请更新应用。" : "请检查地图目录权限和可用空间后重试。",
      } }, failedDownload ? 502 : 500);
    }
  });
  const cbdbPath = "/api/books/:bookId/world-map/cbdb";
  app.get(cbdbPath, async (c) => {
    await assertMapResourceAccess(c.req.param("bookId"), c.req.url);
    c.header("Cache-Control", "no-store");
    return c.json({ cbdb: await cbdbLibrary().status() });
  });
  app.post(cbdbPath, async (c) => {
    await assertMapResourceAccess(c.req.param("bookId"), c.req.url);
    const body = await c.req.json().catch(() => null);
    if (body?.action !== "install" || Object.keys(body).length !== 1) {
      throw new WorldMapError("古地名包仅支持安装或重试。", "WORLD_MAP_INVALID_INPUT");
    }
    return c.json({ cbdb: await cbdbLibrary().install() });
  });
  app.post(`${cbdbPath}/import`, async (c) => {
    await assertMapResourceAccess(c.req.param("bookId"), c.req.url);
    const body = c.req.raw.body;
    const length = c.req.header("content-length");
    if (!body || c.req.header("content-type") !== "application/zip" || (length !== undefined && Number(length) !== CBDB_BYTES)) {
      throw new WorldMapError("请选择本版官网下载的 latest.zip 原文件，不用解压。", "WORLD_MAP_INVALID_INPUT", {
        what: "未收到匹配的古地名压缩包。", why: "版本或文件大小不符，无法保证资料完整。", next: "从地图资源面板的官方下载链接重新保存 latest.zip，再选「从本地文件导入」。",
      });
    }
    return c.json({ cbdb: await cbdbLibrary().importZip(body) });
  });
  async function streets(bookId: string, url: string) {
    await assertMapResourceAccess(bookId, url);
    return streetLibraryFor(resolveBookRoot(bookId));
  }
  const streetPath = "/api/books/:bookId/world-map/streets";
  app.get(streetPath, async (c) => {
    const library = await streets(c.req.param("bookId"), c.req.url);
    c.header("Cache-Control", "no-store");
    return c.json(await library.status());
  });
  app.post(streetPath, async (c) => {
    const library = await streets(c.req.param("bookId"), c.req.url);
    const input = streetAction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new WorldMapError("地图包参数无效，请检查范围、精度或版本。", "WORLD_MAP_INVALID_INPUT");
    return c.json(await library.act(input.data));
  });
  app.get(`${streetPath}/:id/:sha`, async (c) => {
    const library = await streets(c.req.param("bookId"), c.req.url);
    return library.range(c.req.param("id"), c.req.param("sha"), c.req.header("Range"))
      .catch(() => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } }));
  });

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
    if (c.req.path.endsWith("/world-map/streets") && !(error instanceof WorldMapError)) {
      const what = error instanceof StreetError ? error.message : "无法读取本地地图清单，请检查存储目录。";
      return c.json({ error: what, code: "STREET_PACK_UNAVAILABLE", explanation: {
        what, why: "仅发布完整且通过校验的地图包。", next: "检查版本和空间后重试；作品地点不受影响。",
      } }, 400);
    }
    if (c.req.path.endsWith("/world-map/rehearsal")) {
      const safe = error instanceof WorldMapError && ["WORLD_MAP_INVALID_INPUT", "WORLD_MAP_REVISION_CONFLICT"].includes(error.code);
      const what = safe ? error.explanation?.what ?? error.message : "当前无法载入角色试演。";
      const why = (safe && error.explanation?.why) || "为了避免混用不同稿本，本次未返回场景。";
      const next = (safe && error.explanation?.next) || "请返回地图，重新选择角色、章节和已知地点。";
      return c.json({ error: what, code: safe ? error.code : "REHEARSAL_UNAVAILABLE",
        explanation: { what, why, next, whatHappened: why, suggestedAction: next } },
        safe ? errorStatus(error.code) : 400);
    }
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
    const { observer, povCharacter } = observerArgs(c.req.url);
    if (povCharacter !== undefined || (observer ?? "author") !== "author") {
      throw new WorldMapError("编辑原图仅供作者使用。请按章使用地图投影。", "WORLD_MAP_INVALID_INPUT");
    }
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
    const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
    const progress = c.req.query("project") === "1"
      ? await resolveDefaultReadChapter({ storage: await resolveStorage(), bookId, bookRoot })
      : undefined;
    const projection = c.req.query("project") === "1" && loaded.map.locations.length > 0
      ? await readWorldSnapshot({ storage: await resolveStorage(), bookRoot, bookId, map: loaded.map, asOfChapter })
      : undefined;

    const collab = await readWorldMapCollab(bookRoot, loaded.revision);
    return c.json({
      ok: true,
      map: loaded.map,
      revision: loaded.revision,
      collab: collabSummary(collab),
      ...(syncCandidates ? { syncCandidates } : {}),
      ...(progress ? { latestWrittenChapter: progress.latestWrittenChapter } : {}),
      ...(projection ? { projection } : {}),
    });
  });

  function collabSummary(collab: Awaited<ReturnType<typeof readWorldMapCollab>>) {
    return {
      revision: collab.revision,
      updatedBy: collab.updatedBy,
      updatedAt: collab.updatedAt,
      versions: collab.versions.map(({ changes: _changes, contentHash: _hash, ...rest }) => rest),
    };
  }

  /** 不能把出错的历史查询当作全书查询。 */
  function parseAsOfChapter(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
      throw new WorldMapError("asOfChapter 必须是正整数。", "WORLD_MAP_INVALID_INPUT");
    }
    return Number(raw);
  }

  // 新入口要求显式视角；参数拼错或遗漏时不能静默切到作者全书。
  app.get("/api/books/:bookId/world-map/evidence", async (c) => {
    c.header("Cache-Control", "no-store");
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const params = new URL(c.req.url).searchParams;
    const allowed = new Set(["locationId", "routeId", "observer", "pov", "povCharacter", "asOfChapter", "offset"]);
    for (const key of params.keys()) {
      if (!allowed.has(key) || params.getAll(key).length !== 1) {
        throw new WorldMapError("地图证据参数未知或重复，请核对视角、对象与章号。", "WORLD_MAP_INVALID_INPUT");
      }
    }
    const locationId = params.get("locationId")?.trim();
    const routeId = params.get("routeId")?.trim();
    const id = locationId || routeId;
    if (params.has("locationId") === params.has("routeId") || !id || id.length > 120) {
      throw new WorldMapError("请只选择一个有效的地点或路线。", "WORLD_MAP_INVALID_INPUT");
    }
    const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
    const { observer, povCharacter } = observerArgs(c.req.url);
    if (!observer) throw new WorldMapError("请明确选择作者、读者或角色视角。", "WORLD_MAP_INVALID_INPUT");
    const view = parseWorldObserver(observer, povCharacter, asOfChapter);
    const raw = params.get("offset") ?? "0";
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new WorldMapError("offset 必须是非负整数。", "WORLD_MAP_INVALID_INPUT");
    }
    await assertBookExists(bookId);
    const bookRoot = resolveBookRoot(bookId);
    const { map } = await loadWorldMap(bookRoot);
    const evidence = await readWorldEvidence({
      storage: await resolveStorage(), bookRoot, bookId, map, asOfChapter, view,
      target: locationId ? { locationId } : { routeId: id }, offset: Number(raw),
    });
    return c.json({ ok: true, ...evidence });
  });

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
    const { observer, povCharacter } = observerArgs(c.req.url);
    if (parseWorldObserver(observer, povCharacter, asOfChapter).kind !== "author") {
      throw new WorldMapError("原文回看仅供作者使用。请查看本视角的地点情报。", "WORLD_MAP_INVALID_INPUT");
    }
    const bookRoot = resolveBookRoot(bookId);
    const { map } = await loadWorldMap(bookRoot);
    const storage = await resolveStorage();
    const projection = await readWorldSnapshot({ storage, bookId, bookRoot, map, asOfChapter });
    const projections = buildLocationMemoryProjection({
      storage, bookId, locationId, asOfChapter, map: { ...map, characterPins: projection.map.characterPins }, staleChapters: projection.staleChapters,
    });
    return c.json({
      ok: true,
      memory: projections[0] ?? null,
      staleChapters: projection.staleChapters ?? [],
    });
  });

  // -------------------------------------------------------------------------
  // 独立投影端点：GET /api/books/:bookId/world-map/projection?asOfChapter=N
  // -------------------------------------------------------------------------
  app.get("/api/books/:bookId/world-map/projection", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const bookRoot = resolveBookRoot(bookId);
    const loaded = await loadWorldMap(bookRoot);
    const asOfChapter = parseAsOfChapter(c.req.query("asOfChapter"));
    const { observer, povCharacter } = observerArgs(c.req.url);
    const view = parseWorldObserver(observer, povCharacter, asOfChapter);
    if (view.kind === "author" && loaded.map.locations.length === 0) {
      return c.json({ ok: true, projection: null, empty: true });
    }
    const projection = await readWorldSnapshot({
      bookRoot,
      storage: await resolveStorage(),
      bookId,
      map: loaded.map,
      observer, povCharacter, asOfChapter,
    });
    c.header("Cache-Control", "no-store");
    if (view.kind !== "author") {
      const { map, maxChapter, characterPositions, characterTracks, timelineTicks, disclosure, byMapId, beliefs } = projection;
      return c.json({ ok: true, projection: { map, asOfChapter, maxChapter, characterPositions, characterTracks,
        timelineTicks, disclosure, byMapId, beliefs, activeVoyages: [], factionRelations: [] } });
    }
    return c.json({ ok: true, projection });
  });

  // 试演端只知当前场景的短期取图凭据；失效和无权统一为无正文的 404。
  app.get("/api/books/:bookId/world-map/rehearsal/illustration", async (c) => {
    const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    try {
      const bookId = c.req.param("bookId");
      assertBookId(bookId);
      const { token, asOfChapter, ...query } = c.req.query();
      if (!token || Object.values(c.req.queries()).some((values) => values.length !== 1)) return missing();
      await assertBookExists(bookId);
      const { openRehearsalIllustration } = await import("../engine/world-map/rehearsal.js");
      const image = await openRehearsalIllustration({
        storage: await resolveStorage(), bookId, bookRoot: resolveBookRoot(bookId),
        request: { ...query, asOfChapter: parseAsOfChapter(asOfChapter) },
      }, token);
      if (!image) return missing();
      return new Response(new Uint8Array(image.bytes), { headers: {
        "Content-Type": image.mimeType, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      } });
    } catch {
      return missing();
    }
  });
  // 试演只接受受限请求，书根与正史来自可信路由，不接收客户端构造的世界快照。
  app.post("/api/books/:bookId/world-map/rehearsal", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    assertPayloadWithinLimit(c);
    const request: unknown = await c.req.json().catch(() => null);
    assertBodyWithinLimit(request);
    await assertBookExists(bookId);
    c.header("Cache-Control", "no-store");
    const { runWorldRehearsal } = await import("../engine/world-map/rehearsal.js");
    const scene = await runWorldRehearsal({ storage: await resolveStorage(), bookRoot: resolveBookRoot(bookId), bookId, request });
    return c.json({ ok: true, scene });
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
    return c.json({
      ok: true,
      map: saved.map,
      revision: saved.revision,
      ...(saved.collab ? { collab: { revision: saved.collab.state.revision, updatedBy: saved.collab.state.updatedBy, updatedAt: saved.collab.state.updatedAt } } : {}),
    });
  });

  // -------------------------------------------------------------------------
  // 协作：修订号 / 版本表 / 撤销一次 AI 写入 / 作者选区
  // -------------------------------------------------------------------------
  /** 轻量轮询：面板据 revision 判断 AI 是否改过地图，再拉整图做合并高亮。 */
  app.get("/api/books/:bookId/world-map/collab", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const bookRoot = resolveBookRoot(bookId);
    const loaded = await loadWorldMap(bookRoot);
    return c.json({ ok: true, contentRevision: loaded.revision, ...collabSummary(await readWorldMapCollab(bookRoot, loaded.revision)) });
  });

  app.post("/api/books/:bookId/world-map/undo", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.versionId !== "string" || !body.versionId.trim()) {
      throw new WorldMapError("撤销 AI 修改必须提供 versionId。", "WORLD_MAP_INVALID_INPUT");
    }
    const result = await undoWorldMapAgentWrite(resolveBookRoot(bookId), body.versionId);
    if (!result.ok) {
      const e = result.explanation;
      return c.json({
        ok: false,
        error: result.error,
        code: result.reason,
        explanation: { what: e.whatHappened, why: e.whyItMatters, next: e.suggestedAction, ...e },
      }, result.reason === "not_found" ? 404 : 409);
    }
    return c.json({ ok: true, revision: result.revision, changes: result.changes, undoneVersionId: result.undoneVersionId, ...(result.versionId ? { versionId: result.versionId } : {}) });
  });

  /** 作者选区（进程内 5 分钟有效，超限拒绝不截断）。AI 经 jingwei.read(scope="spatial") 读到。 */
  app.put("/api/books/:bookId/world-map/selection", async (c) => {
    const bookId = c.req.param("bookId");
    assertBookId(bookId);
    const body = await c.req.json().catch(() => null);
    const ids = isRecord(body) && Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : null;
    if (!ids) throw new WorldMapError("选区请求体必须是 { ids: string[] }。", "WORLD_MAP_INVALID_INPUT");
    if (ids.length === 0) {
      worldMapSelectionStore.clear(bookId);
      return c.json({ ok: true, selection: null });
    }
    const selection = worldMapSelectionStore.set(bookId, ids);
    if (!selection) {
      return c.json({
        ok: false,
        error: "选区过大，未上报。",
        code: "invalid",
        explanation: { what: "选中的元素超过上报上限，没有把选区交给 AI。", why: "截断选区会让 AI 只看到一部分而误判作者意图。", next: "缩小选区后再试。" },
      }, 413);
    }
    return c.json({ ok: true, selection });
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
    if (typeof body.expectedRevision !== "string" && body.expectedRevision !== null) {
      throw new WorldMapError("请重新加载地图，带上当前修订号再恢复历史版本。", "WORLD_MAP_INVALID_INPUT");
    }
    const restored = await restoreWorldMapFromHistory(resolveBookRoot(bookId), body.historyId, body.expectedRevision);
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
    const bookRoot = resolveBookRoot(bookId);
    const loaded = await loadWorldMap(bookRoot);

    if (body.asOfChapter !== undefined
      && (typeof body.asOfChapter !== "number" || !Number.isSafeInteger(body.asOfChapter) || body.asOfChapter < 1)) {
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

    const { observer, povCharacter: pov } = observerArgs(c.req.url, body);
    const view = parseWorldObserver(observer, pov, asOfChapter);
    if (view.kind !== "author" && body.kind !== "route" && body.kind !== "context") {
      throw new WorldMapError("体检与全图简报仅供作者使用。请按当前视角查询地点或路径。", "WORLD_MAP_INVALID_INPUT");
    }
    const projection = await readWorldSnapshot({
      ...(body.kind === "continuity" && (body.characterName || body.maxReasonableSpeedMultiplier || mode) ? {
        audit: {
          ...(typeof body.characterName === "string" ? { characterName: body.characterName } : {}),
          ...(typeof body.maxReasonableSpeedMultiplier === "number" ? { maxReasonableSpeedMultiplier: body.maxReasonableSpeedMultiplier } : {}),
          mode,
        },
      } : {}),
      observer, povCharacter: view.kind === "character" ? view.ref : undefined,
      storage: await resolveStorage(), bookId, bookRoot, map: loaded.map, asOfChapter,
    });
    const map = confirmedWorldMap(projection);
    if (body.kind === "route") {
      if (typeof body.fromLocationId !== "string" || typeof body.toLocationId !== "string") {
        throw new WorldMapError("路线查询需要 fromLocationId 与 toLocationId。", "WORLD_MAP_INVALID_INPUT");
      }
      const result = findShortestPath(map, {
        fromLocationId: body.fromLocationId,
        toLocationId: body.toLocationId,
        ...(mode ? { mode } : {}),
        ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        explicitRoutesOnly: view.kind !== "author",
        allowBlocked: view.kind === "author" && body.allowBlocked === true,
      });
      return c.json({ ok: true, kind: "route", result });
    }

    if (body.kind === "context") {
      if (typeof body.locationId !== "string") {
        throw new WorldMapError("上下文查询需要 locationId。", "WORLD_MAP_INVALID_INPUT");
      }
      const result = queryRegionAndFactionContext(map, body.locationId, { asOfChapter, mode, explicitRoutesOnly: view.kind !== "author" });
      if (!result) {
        throw new WorldMapError(`地点「${body.locationId}」不在世界地图上。`, "WORLD_MAP_NOT_FOUND");
      }
      return c.json({ ok: true, kind: "context", result });
    }

    if (body.kind === "continuity") {
      return c.json({ ok: true, kind: "continuity", result: projection.continuity, projected: true, staleChapters: projection.staleChapters ?? [] });
    }

    if (body.kind === "brief") {
      const locationIds = Array.isArray(body.locationIds)
        ? body.locationIds.filter((id): id is string => typeof id === "string")
        : [];
      const characterNames = Array.isArray(body.characterNames)
        ? body.characterNames.filter((name): name is string => typeof name === "string")
        : undefined;
      const markdown = buildSpatialBriefForChapter(map, {
        locationIds,
        ...(characterNames ? { characterNames } : {}),
        ...(asOfChapter !== undefined ? { asOfChapter } : {}),
        ...(mode ? { mode } : {}),
      });
      return c.json({ ok: true, kind: "brief", result: { markdown }, projected: true, staleChapters: projection.staleChapters ?? [] });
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
