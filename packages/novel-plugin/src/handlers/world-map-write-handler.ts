import { randomBytes } from "node:crypto";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import {
  CanvasAliasError,
  checkBaseRevision,
  checkDocumentSize,
  checkOperationBatch,
  createAliasRegistry,
  invalidBaseRevisionFailure,
  invalidCanvasFailure,
  missingBaseRevisionFailure,
  resolveBaseRevision,
  type CanvasAliasRegistry,
  type CanvasChangeSet,
  type CanvasUpdatedBy,
  type CanvasWriteFailure,
} from "../engine/canvas-collab/index.js";
import { getMediaAssetRecord, mediaAssetContentUrl } from "../engine/media-assets/index.js";
import { readWorldMapCollab, worldMapSelectionStore, type WorldMapCollabLedger } from "../engine/world-map/collab-ledger.js";
import { undoWorldMapAgentWrite } from "../engine/world-map/collab-undo.js";
import {
  applyMapWriteOps,
  type CreateMapInput,
  type MapLocationUpsertInput,
  type MapRouteUpsertInput,
  type MapWriteOp,
  type MapWriteRejection,
  type PlaceLocationInput,
  type RebuildLayerInput,
  type UpsertStageInput,
  type UpsertVoyageInput,
  type WrapRootMapInput,
} from "../engine/world-map/map-write-ops.js";
import { validateStageCard } from "../engine/world-map/stage-cards.js";
import { loadWorldMap, saveWorldMap, withWorldMapWrite, WorldMapError } from "../engine/world-map/store.js";
import {
  type MapKind,
  type MapLocationRecognition,
  type MapScaleTier,
  type MapStack,
  type MapVersion,
  type Pos,
  type StageCard,
  type WorldMapDocument,
} from "../engine/world-map/types.js";
import type { WorldBeliefInput } from "../engine/world-map/world-beliefs.js";
import { handleJingweiWrite } from "./jingwei-write-handler.js";
import { handleRecordBelief } from "./world-belief-write-handler.js";

export type WorldMapWriteAction =
  | "upsert_location"
  | "upsert_route"
  | "set_parent"
  | "create_map"
  | "wrap_root_map"
  | "place_location"
  | "upsert_voyage"
  | "upsert_stage"
  | "rebuild_layer"
  | "propose_cartography_plan"
  | "save_map_version"
  | "record_belief"
  /** 批量：ops 数组全成功或全失败，批内可用 `$别名` 引用刚建的地点/地图。 */
  | "batch"
  /** 撤销一次 AI 写入（versionId 取自那次写入返回的 data.versionId）。 */
  | "undo_write";

/** 可进批量的单步操作（与单步 mapAction 同名同参）。 */
export type WorldMapBatchOpName =
  | "upsert_location"
  | "upsert_route"
  | "set_parent"
  | "create_map"
  | "wrap_root_map"
  | "place_location"
  | "upsert_voyage"
  | "upsert_stage"
  | "rebuild_layer";

export interface WorldMapBatchOpInput {
  readonly op: WorldMapBatchOpName;
  /** 给本步新建/命中的地点或地图起别名，后续步骤用 `$别名` 引用。 */
  readonly alias?: string;
  readonly [key: string]: unknown;
}

export interface CartographyPlanTokenRecord {
  readonly token: string;
  readonly bookId: string;
  readonly scopeLocationId: string;
  readonly includeLocationIds: readonly string[];
  readonly expectedNames: readonly string[];
  readonly prompt: string;
  readonly style: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  used: boolean;
}

const CARTOGRAPHY_PLAN_TTL_MS = 15 * 60 * 1000;
const cartographyPlanStore = new Map<string, CartographyPlanTokenRecord>();

function pruneExpiredCartographyPlans(now = Date.now()): void {
  for (const [key, entry] of cartographyPlanStore.entries()) {
    if (entry.expiresAt <= now) cartographyPlanStore.delete(key);
  }
}

export function issueCartographyPlanToken(input: {
  readonly bookId: string;
  readonly scopeLocationId: string;
  readonly includeLocationIds: readonly string[];
  readonly expectedNames: readonly string[];
  readonly prompt: string;
  readonly style: string;
  readonly now?: number;
}): CartographyPlanTokenRecord {
  const now = input.now ?? Date.now();
  pruneExpiredCartographyPlans(now);
  const token = `carto_${now.toString(36)}_${randomBytes(6).toString("hex")}`;
  const record: CartographyPlanTokenRecord = {
    token,
    bookId: input.bookId,
    scopeLocationId: input.scopeLocationId,
    includeLocationIds: [...input.includeLocationIds],
    expectedNames: [...input.expectedNames],
    prompt: input.prompt,
    style: input.style,
    issuedAt: now,
    expiresAt: now + CARTOGRAPHY_PLAN_TTL_MS,
    used: false,
  };
  cartographyPlanStore.set(token, record);
  return record;
}

export function consumeCartographyPlanToken(
  token: string,
  bookId: string,
  now = Date.now(),
): { readonly ok: true; readonly plan: CartographyPlanTokenRecord } | { readonly ok: false; readonly code: string; readonly reason: string } {
  pruneExpiredCartographyPlans(now);
  const rec = cartographyPlanStore.get(token.trim());
  if (!rec) {
    return { ok: false, code: "INVALID_PLAN_TOKEN", reason: "制图方案令牌不存在或已过期（15 分钟有效），请重新调用 propose_cartography_plan 签发。" };
  }
  if (rec.bookId !== bookId) {
    return { ok: false, code: "PLAN_TOKEN_BOOK_MISMATCH", reason: "制图方案令牌不属于当前书籍，已拒绝执行。" };
  }
  if (rec.used) {
    return { ok: false, code: "PLAN_TOKEN_ALREADY_USED", reason: "该制图方案令牌已使用（一次性令牌），请重新提议方案后再生成。" };
  }
  rec.used = true;
  return { ok: true, plan: rec };
}

export function clearCartographyPlanTokensForTest(): void {
  cartographyPlanStore.clear();
}

export interface WorldMapWriteInput {
  readonly bookId: string;
  readonly mapAction: WorldMapWriteAction;
  readonly belief?: WorldBeliefInput;
  readonly location?: MapLocationUpsertInput;
  readonly route?: MapRouteUpsertInput;
  readonly child?: string;
  readonly parent?: string | null;
  readonly map?: CreateMapInput;
  readonly wrap?: WrapRootMapInput;
  readonly place?: PlaceLocationInput;
  readonly voyage?: UpsertVoyageInput;
  readonly stage?: UpsertStageInput & {
    readonly role?: StageCard["role"];
    readonly hubStageId?: string;
  };
  readonly rebuild?: RebuildLayerInput;
  /** v2 顶层快捷字段：可与嵌套对象任选其一，便于工具调用少包一层。 */
  readonly mapId?: string;
  readonly scaleTier?: MapScaleTier;
  readonly mapKind?: MapKind;
  readonly pos?: Pos;
  readonly stack?: MapStack;
  readonly aspectMode?: "fit" | "crop";
  readonly scopeLocationId?: string;
  readonly includeLocationIds?: readonly string[];
  readonly style?: string;
  readonly label?: string;
  readonly assetId?: string;
  readonly activate?: boolean;
  /** 读取时拿到的协作修订号（jingwei.read(scope="spatial") 返回的 revision）。写操作必填。 */
  readonly base_revision?: number | string;
  readonly baseRevision?: number | string;
  /** @deprecated 旧名：地图内容指纹（sha256）。只兼容一个版本，请改用 base_revision。 */
  readonly expectedRevision?: string | null;
  /** mapAction="batch" 时的操作列表（单批上限 200 条）。 */
  readonly ops?: readonly WorldMapBatchOpInput[];
  /** 显式覆盖作者固定（pinned）的坐标或路线；仅在作者同意后使用。 */
  readonly overridePinned?: boolean;
  /** mapAction="undo_write" 时要撤销的版本 id。 */
  readonly versionId?: string;
  readonly reason: string;
  readonly toolUseId?: string;
}

export interface WorldMapWriteDeps {
  readonly bookRoot: string;
  readonly storage?: StorageDatabase;
}

/** 地图写入成功后的协作信息（对齐 engine/canvas-collab 契约）。 */
export interface WorldMapCollabResultData {
  /** 写入后的协作修订号（单调加一），下次写入作为 base_revision。 */
  readonly revision: number;
  readonly previousRevision: number;
  /** 地图内容指纹（sha256），仅供排查；旧字段 expectedRevision 用它。 */
  readonly contentRevision: string | null;
  readonly previousContentRevision: string | null;
  readonly updatedBy: CanvasUpdatedBy;
  readonly changes: CanvasChangeSet;
  readonly changesTruncated?: boolean;
  /** 本次 AI 写入追加的版本；聊天卡「撤销这次修改」用它。 */
  readonly versionId?: string;
  readonly writeBeforeRevisionId?: string;
  readonly canvas: "world-map";
  readonly undo?: { readonly kind: "world-map"; readonly versionId: string; readonly revision: number };
  readonly aliases?: Readonly<Record<string, string>>;
}

export type WorldMapWriteResponse =
  | {
      readonly ok: true;
      readonly renderer: "generic";
      readonly summary: string;
      readonly data: {
        /** 制图类写入为协作修订号（number）；认知记录沿用地图内容指纹（string）。 */
        readonly revision: number | string | null;
        readonly previousRevision: number | string | null;
        readonly eventId?: string;
        readonly applied: readonly string[];
        readonly rejected: readonly MapWriteRejection[];
        readonly touchedLocationIds?: readonly string[];
        readonly touchedMapIds?: readonly string[];
        readonly createdJingweiEntryId?: string;
        readonly cartographyPlan?: {
          readonly planToken: string;
          readonly expiresAt: number;
          readonly mapId: string;
          readonly scopeLocationId: string;
          readonly scopeName: string;
          readonly includeLocationIds: readonly string[];
          readonly expectedNames: readonly string[];
          readonly prompt: string;
          readonly style: string;
        };
        readonly mapVersion?: MapVersion;
        readonly mapId?: string;
      } & Partial<Omit<WorldMapCollabResultData, "revision" | "previousRevision">>;
    }
  | {
      readonly ok: false;
      readonly renderer: "generic";
      readonly error: string;
      readonly summary: string;
      readonly data?: {
        readonly revision?: number | string | null;
        /** canvas-collab 失败原因：stale / user_edited / invalid / not_found。 */
        readonly reason?: CanvasWriteFailure["reason"];
        readonly updatedBy?: CanvasUpdatedBy;
        readonly applied?: readonly string[];
        readonly rejected?: readonly MapWriteRejection[];
        readonly failedIndex?: number;
        readonly explanation?: {
          readonly what: string;
          readonly why: string;
          readonly next: string;
          readonly whatHappened?: string;
          readonly whyItMatters?: string;
          readonly suggestedAction?: string;
        };
      };
    };

const MAP_REVISION_HINT = { canvasLabel: "世界地图", readHint: 'jingwei.read(scope="spatial")' } as const;

/** 把 canvas-collab 失败转成工具结果（三段式说明两种字段名都给，前端与叙述者都能读）。 */
function collabFailure(failure: CanvasWriteFailure, extra: { readonly failedIndex?: number; readonly rejected?: readonly MapWriteRejection[] } = {}): WorldMapWriteResponse {
  const e = failure.explanation;
  return {
    ok: false,
    renderer: "generic",
    error: failure.reason,
    summary: `${failure.error}${e.suggestedAction ? ` ${e.suggestedAction}` : ""}`,
    data: {
      reason: failure.reason,
      ...(failure.revision !== undefined ? { revision: failure.revision } : {}),
      ...(failure.updatedBy ? { updatedBy: failure.updatedBy } : {}),
      ...(extra.failedIndex !== undefined ? { failedIndex: extra.failedIndex } : {}),
      ...(extra.rejected ? { rejected: extra.rejected, applied: [] } : {}),
      explanation: { what: e.whatHappened, why: e.whyItMatters, next: e.suggestedAction, ...e },
    },
  };
}

type RevisionGate =
  | { readonly ok: true; readonly ledger: WorldMapCollabLedger }
  | { readonly ok: false; readonly response: WorldMapWriteResponse };

/**
 * base_revision 闸门：
 * - base_revision（协作修订号）不一致 → stale / user_edited；
 * - 旧名 expectedRevision（内容指纹）只兼容一个版本：不一致同样按 stale / user_edited 拒绝；
 * - required 时两者都没有 → 要求先读后写。
 */
async function gateRevision(
  input: WorldMapWriteInput,
  bookRoot: string,
  contentRevision: string | null,
  required: boolean,
): Promise<RevisionGate> {
  const ledger = await readWorldMapCollab(bookRoot, contentRevision);
  const state = { revision: ledger.revision, updatedBy: ledger.updatedBy };
  const resolved = resolveBaseRevision(input as unknown as Readonly<Record<string, unknown>>, ["expectedRevision"]);
  if (resolved.kind === "base") {
    const failure = checkBaseRevision(state, resolved.value, MAP_REVISION_HINT);
    return failure ? { ok: false, response: collabFailure(failure) } : { ok: true, ledger };
  }
  if (resolved.kind === "legacy") {
    if (resolved.value === contentRevision) return { ok: true, ledger };
    const failure = checkBaseRevision(state, -1, MAP_REVISION_HINT)!;
    return {
      ok: false,
      response: collabFailure({
        ...failure,
        error: `旧字段 expectedRevision 与当前地图不一致（地图已更新到修订 ${ledger.revision}）。`,
        explanation: {
          ...failure.explanation,
          suggestedAction: `${failure.explanation.suggestedAction}（旧字段 expectedRevision 只兼容一个版本，请改用 base_revision。）`,
        },
      }),
    };
  }
  if (resolved.kind === "invalid") {
    return { ok: false, response: collabFailure(invalidBaseRevisionFailure(resolved.raw, state, MAP_REVISION_HINT)) };
  }
  if (required) return { ok: false, response: collabFailure(missingBaseRevisionFailure(state, MAP_REVISION_HINT)) };
  return { ok: true, ledger };
}

function buildOp(input: WorldMapWriteInput): { op?: MapWriteOp; error?: string } {
  switch (input.mapAction) {
    case "upsert_location":
      if (!input.location || typeof input.location.name !== "string" || !input.location.name.trim()) {
        return { error: "mapAction=upsert_location 时必须提供 location.name。" };
      }
      return { op: { kind: "upsert_location", location: input.location } };
    case "upsert_route":
      if (!input.route || !input.route.from?.trim() || !input.route.to?.trim()) {
        return { error: "mapAction=upsert_route 时必须提供 route.from、route.to 与正数 route.distance。" };
      }
      return { op: { kind: "upsert_route", route: input.route } };
    case "set_parent":
      if (typeof input.child !== "string" || !input.child.trim()) {
        return { error: "mapAction=set_parent 时必须提供 child（子地点名称或 ID）。" };
      }
      return { op: { kind: "set_parent", child: input.child.trim(), parent: input.parent ?? null } };
    case "create_map": {
      const mergedMap: CreateMapInput | undefined = input.map
        ? {
            ...input.map,
            ...(input.map.scaleTier ? {} : input.scaleTier ? { scaleTier: input.scaleTier } : {}),
            ...(input.map.kind ? {} : input.mapKind ? { kind: input.mapKind } : {}),
            ...(input.map.stack ? {} : input.stack ? { stack: input.stack } : {}),
          }
        : undefined;
      if (!mergedMap || typeof mergedMap.name !== "string" || !mergedMap.name.trim() || !mergedMap.scaleTier || !mergedMap.kind) {
        return { error: "mapAction=create_map 时必须提供 map.name、map.scaleTier 与 map.kind。" };
      }
      return { op: { kind: "create_map", map: mergedMap } };
    }
    case "wrap_root_map": {
      const mergedWrap: WrapRootMapInput | undefined = input.wrap
        ? {
            ...input.wrap,
            ...(input.wrap.scaleTier ? {} : input.scaleTier ? { scaleTier: input.scaleTier } : {}),
            ...(input.wrap.kind ? {} : input.mapKind ? { kind: input.mapKind } : {}),
          }
        : undefined;
      if (!mergedWrap || typeof mergedWrap.name !== "string" || !mergedWrap.name.trim() || !mergedWrap.scaleTier || !mergedWrap.kind) {
        return { error: "mapAction=wrap_root_map 时必须提供 wrap.name、wrap.scaleTier 与 wrap.kind。" };
      }
      return { op: { kind: "wrap_root_map", wrap: mergedWrap } };
    }
    case "place_location": {
      const mergedPlace: PlaceLocationInput | undefined = input.place
        ? {
            ...input.place,
            ...(input.place.mapId ? {} : input.mapId ? { mapId: input.mapId } : {}),
            ...(input.place.pos ? {} : input.pos ? { pos: input.pos } : {}),
          }
        : undefined;
      if (!mergedPlace || typeof mergedPlace.location !== "string" || !mergedPlace.location.trim()) {
        return { error: "mapAction=place_location 时必须提供 place.location（地点名称或 ID）。" };
      }
      return { op: { kind: "place_location", place: mergedPlace } };
    }
    case "upsert_voyage":
      if (!input.voyage || !input.voyage.fromLocationId || !input.voyage.toLocationId) {
        return { error: "mapAction=upsert_voyage 时必须提供 voyage.fromLocationId、voyage.toLocationId 与 voyage.departChapter。" };
      }
      return { op: { kind: "upsert_voyage", voyage: input.voyage } };
    case "upsert_stage":
      if (!input.stage || typeof input.stage.name !== "string" || !input.stage.name.trim() || !input.stage.chapterRange) {
        return { error: "mapAction=upsert_stage 时必须提供 stage.name 与 stage.chapterRange。" };
      }
      return { op: { kind: "upsert_stage", stage: input.stage } };
    case "rebuild_layer": {
      const mapId = input.rebuild?.mapId ?? input.mapId;
      const kind = input.rebuild?.kind ?? input.mapKind;
      if (!mapId || !kind) {
        return { error: "mapAction=rebuild_layer 时必须提供 rebuild.mapId（或 mapId）与 rebuild.kind（或 mapKind）。" };
      }
      const mergedRebuild: RebuildLayerInput = {
        ...input.rebuild,
        mapId,
        kind,
        ...(input.rebuild?.scaleTier ? {} : input.scaleTier ? { scaleTier: input.scaleTier } : {}),
        ...(input.rebuild?.aspectMode ? {} : input.aspectMode ? { aspectMode: input.aspectMode } : {}),
      };
      return { op: { kind: "rebuild_layer", rebuild: mergedRebuild } };
    }
    default:
      return { error: `未知的 mapAction：${String(input.mapAction)}。支持 upsert_location | upsert_route | set_parent | create_map | wrap_root_map | place_location | upsert_voyage | upsert_stage | rebuild_layer | propose_cartography_plan | save_map_version | record_belief。` };
  }
}

function resolveScopeLocations(
  map: WorldMapDocument,
  scopeKey: string,
): { readonly ok: true; readonly scopeName: string; readonly children: readonly WorldMapDocument["locations"][number][]; readonly targetMapId: string; readonly isMapIdScope: boolean }
  | { readonly ok: false; readonly error: string } {
  // v2：scope 既接受地图 id（优先），也兼容 v1 的地点 id / "root" 写法。
  if (scopeKey !== "root" && map.maps.some((node) => node.id === scopeKey)) {
    const node = map.maps.find((item) => item.id === scopeKey)!;
    const placed = map.locations.filter((loc) => loc.placement?.mapId === node.id);
    // 也允许把归属该图代表地点、但暂在托盘里的直接下级纳入制图白名单
    const trayUnderParent = node.representsLocationId
      ? map.locations.filter((loc) => loc.parentLocationId === node.representsLocationId && !loc.placement)
      : map.locations.filter((loc) => !loc.parentLocationId && !loc.placement);
    const seen = new Set(placed.map((loc) => loc.id));
    const combined = [...placed, ...trayUnderParent.filter((loc) => !seen.has(loc.id))];
    return {
      ok: true,
      scopeName: node.name,
      targetMapId: node.id,
      children: combined,
      isMapIdScope: true,
    };
  }
  if (scopeKey === "root") {
    return {
      ok: true,
      scopeName: "世界顶层",
      targetMapId: map.rootMapId,
      children: map.locations.filter((loc) => !loc.parentLocationId),
      isMapIdScope: false,
    };
  }
  const parent = map.locations.find((loc) => loc.id === scopeKey);
  if (!parent) {
    return { ok: false, error: `找不到地图或父地点「${scopeKey}」，无法作为制图层级。` };
  }
  const childMap = map.maps.find((node) => node.representsLocationId === parent.id);
  return {
    ok: true,
    scopeName: parent.name,
    targetMapId: childMap?.id ?? map.rootMapId,
    children: map.locations.filter((loc) => loc.parentLocationId === scopeKey),
    isMapIdScope: false,
  };
}

async function handleProposeCartographyPlan(
  input: WorldMapWriteInput,
  deps: WorldMapWriteDeps,
): Promise<WorldMapWriteResponse> {
  const loaded = await loadWorldMap(deps.bookRoot);
  // 签发令牌只读不写：base_revision 可省略，给了就必须一致。
  const gate = await gateRevision(input, deps.bookRoot, loaded.revision, false);
  if (!gate.ok) return gate.response;
  const scopeKey = input.mapId?.trim() || input.scopeLocationId?.trim() || "root";
  const resolved = resolveScopeLocations(loaded.map, scopeKey);
  if (!resolved.ok) {
    return { ok: false, renderer: "generic", error: "invalid-map-scope", summary: resolved.error };
  }

  const childById = new Map(resolved.children.map((loc) => [loc.id, loc]));
  const requestedIds = Array.isArray(input.includeLocationIds) && input.includeLocationIds.length > 0
    ? [...new Set(input.includeLocationIds.map((id) => String(id).trim()).filter(Boolean))]
    : resolved.children.map((loc) => loc.id);

  const unauthorized = requestedIds.filter((id) => !childById.has(id));
  if (unauthorized.length > 0) {
    return {
      ok: false,
      renderer: "generic",
      error: "unauthorized-location-ids",
      summary: `以下地点 ID 不属于当前制图层级「${resolved.scopeName}」，已拒绝越权纳入：${unauthorized.join("、")}。`,
    };
  }

  const included = requestedIds.map((id) => childById.get(id)!);
  const expectedNames = included.map((loc) => loc.name);
  const style = input.style?.trim() || "古风手绘舆图，羊皮纸质感，山川水系与城池比例协调，留白清晰";
  const nameListText = expectedNames.length > 0
    ? `图中必须逐字准确标注且仅标注以下 ${expectedNames.length} 个地名（每个地名恰好出现一次，严禁新增任何未授权地名、错别字或英文乱码）：${expectedNames.map((n) => `「${n}」`).join("、")}。`
    : "绘制纯地形地貌底图，不添加任何文字地名标签。";
  const prompt = [
    `为小说世界地图层级「${resolved.scopeName}」绘制俯视平面舆图。`,
    `画风要求：${style}。`,
    nameListText,
    `制图目的：${input.reason.trim()}。`,
  ].join("\n");

  const plan = issueCartographyPlanToken({
    bookId: input.bookId,
    scopeLocationId: scopeKey,
    includeLocationIds: requestedIds,
    expectedNames,
    prompt,
    style,
  });

  return {
    ok: true,
    renderer: "generic",
    summary: `已为「${resolved.scopeName}」（图 ${resolved.targetMapId}）签发 15 分钟一次性制图令牌（含 ${expectedNames.length} 个授权地名）。请直接调用 media.manage(action="generate", planToken="${plan.token}") 生成底图，再调 save_map_version 落为版本；生成后严禁声称已视觉核验地名，地名核验清单会随版本留给作者随时查阅。`,
    data: {
      revision: gate.ledger.revision,
      previousRevision: gate.ledger.revision,
      contentRevision: loaded.revision,
      applied: [`签发制图方案令牌 ${plan.token}`],
      rejected: [],
      cartographyPlan: {
        planToken: plan.token,
        expiresAt: plan.expiresAt,
        mapId: resolved.targetMapId,
        scopeLocationId: scopeKey,
        scopeName: resolved.scopeName,
        includeLocationIds: plan.includeLocationIds,
        expectedNames: plan.expectedNames,
        prompt: plan.prompt,
        style: plan.style,
      },
    },
  };
}

async function handleSaveMapVersion(
  input: WorldMapWriteInput,
  deps: WorldMapWriteDeps,
): Promise<WorldMapWriteResponse> {
  const assetId = input.assetId?.trim() ?? "";
  if (!assetId) {
    return {
      ok: false,
      renderer: "generic",
      error: "missing-asset-id",
      summary: "save_map_version 必须提供已生成的媒体资产 assetId。",
    };
  }
  const asset = await getMediaAssetRecord(deps.bookRoot, assetId).catch(() => null);
  if (!asset || asset.status !== "ready" || asset.bookId !== input.bookId) {
    return {
      ok: false,
      renderer: "generic",
      error: "asset-not-ready",
      summary: `媒体资产「${assetId}」不存在、不属于本书或尚未就绪，不能保存为地图版本。`,
    };
  }

  return withWorldMapWrite(deps.bookRoot, async () => {
    const loaded = await loadWorldMap(deps.bookRoot);
    const gate = await gateRevision(input, deps.bookRoot, loaded.revision, true);
    if (!gate.ok) return gate.response;

    const scopeKey = input.mapId?.trim() || input.scopeLocationId?.trim() || "root";
    const resolved = resolveScopeLocations(loaded.map, scopeKey);
    if (!resolved.ok) {
      return { ok: false as const, renderer: "generic" as const, error: "invalid-map-scope", summary: resolved.error };
    }

    const childById = new Map(resolved.children.map((loc) => [loc.id, loc]));
    const includeIds = Array.isArray(input.includeLocationIds) && input.includeLocationIds.length > 0
      ? [...new Set(input.includeLocationIds.map((id) => String(id).trim()).filter((id) => childById.has(id)))]
      : resolved.children.map((loc) => loc.id);

    const recognitions: MapLocationRecognition[] = includeIds.map((id) => ({
      locationId: id,
      expectedName: childById.get(id)!.name,
      status: "uncertain",
    }));

    const now = Date.now();
    const versionId = `mv_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
    const targetNode = loaded.map.maps.find((node) => node.id === resolved.targetMapId);
    // v2：图版本写入目标 MapNode（权威）；layers 字典仅作 v1 兼容镜像（仅当键为 "root" 或现存 locationId 时写入，防止 schema 拒收 mapId 键）。
    const legacyLayerKey = !resolved.isMapIdScope
      ? scopeKey
      : (targetNode?.representsLocationId
        ?? (targetNode?.id === loaded.map.rootMapId ? "root" : undefined));
    const existingLayer = legacyLayerKey ? (loaded.map.layers?.[legacyLayerKey] ?? { versions: [] }) : undefined;
    const existingVersionCount = Math.max(targetNode?.versions.length ?? 0, existingLayer?.versions.length ?? 0);
    const nextVersion: MapVersion = {
      versionId,
      assetId: asset.assetId,
      label: input.label?.trim() || `${resolved.scopeName} v${existingVersionCount + 1}`,
      prompt: asset.prompt,
      ...(asset.style ? { style: asset.style } : {}),
      providerId: asset.providerId,
      model: asset.model,
      includeLocationIds: includeIds,
      recognitions,
      createdAt: now,
      createdBy: "ai",
    };

    const activate = input.activate !== false;
    let nextMap: WorldMapDocument = {
      ...loaded.map,
      ...(legacyLayerKey && existingLayer ? {
        layers: {
          ...(loaded.map.layers ?? {}),
          [legacyLayerKey]: {
            activeVersionId: activate ? versionId : (existingLayer.activeVersionId ?? versionId),
            versions: [nextVersion, ...existingLayer.versions].slice(0, 60),
          },
        },
      } : {}),
    };

    if (targetNode) {
      nextMap = {
        ...nextMap,
        maps: nextMap.maps.map((node) => {
          if (node.id !== targetNode.id) return node;
          return {
            ...node,
            activeVersionId: activate ? versionId : (node.activeVersionId ?? versionId),
            versions: [nextVersion, ...(node.versions ?? [])].slice(0, 60),
          };
        }),
      };
    }

    const saved = await saveWorldMap(deps.bookRoot, {
      map: nextMap,
      expectedRevision: loaded.revision,
      enforceRevision: true,
      alreadyLocked: true,
      collab: { updatedBy: "agent", appendVersion: { label: `保存底图版本「${nextVersion.label}」`, reason: input.reason, ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}) } },
    });

    return {
      ok: true as const,
      renderer: "generic" as const,
      summary: `已为「${resolved.scopeName}」（图 ${resolved.targetMapId}）保存并直接生效底图版本「${nextVersion.label}」（${mediaAssetContentUrl(input.bookId, asset.assetId)}），同时写入历史快照（作者可随时在地图版本或历史快照中撤销）；随版本生成 ${recognitions.length} 条不阻塞地名核验清单（状态均为 uncertain，请勿声称已视觉核验）。`,
      data: {
        ...collabResultData(gate.ledger.revision, loaded.revision, saved),
        applied: [`保存底图版本 ${nextVersion.versionId}`],
        rejected: [],
        mapVersion: nextVersion,
        mapId: resolved.targetMapId,
      },
    };
  });
}

/** 保存结果 → 工具返回里的协作字段。 */
function collabResultData(
  previousRevision: number,
  previousContentRevision: string | null,
  saved: Awaited<ReturnType<typeof saveWorldMap>>,
): WorldMapCollabResultData {
  const commit = saved.collab;
  const version = commit?.version;
  return {
    revision: commit?.state.revision ?? previousRevision,
    previousRevision,
    contentRevision: saved.revision,
    previousContentRevision,
    updatedBy: commit?.state.updatedBy ?? "agent",
    changes: commit?.changes ?? { created: [], changed: [], removed: [] },
    ...(commit?.changesTruncated ? { changesTruncated: true } : {}),
    canvas: "world-map",
    ...(version ? { versionId: version.id } : {}),
    ...(version?.writeBeforeRevisionId ? {
      writeBeforeRevisionId: version.writeBeforeRevisionId,
      undo: { kind: "world-map" as const, versionId: version.id, revision: version.revision },
    } : {}),
  };
}

interface PreparedMapStep {
  readonly index: number;
  readonly source: WorldMapWriteInput;
  readonly alias?: string;
}

/** 递归把 `$别名` 换成本批里已建元素的真实 id。 */
function resolveAliasesDeep<T>(value: T, aliases: CanvasAliasRegistry): T {
  if (typeof value === "string") return (aliases.isAliasRef(value) ? aliases.resolve(value) : value) as T;
  if (Array.isArray(value)) return value.map((item) => resolveAliasesDeep(item, aliases)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = resolveAliasesDeep(item, aliases);
    return out as T;
  }
  return value;
}

const BATCHABLE_OPS: ReadonlySet<string> = new Set<WorldMapBatchOpName>([
  "upsert_location", "upsert_route", "set_parent", "create_map", "wrap_root_map",
  "place_location", "upsert_voyage", "upsert_stage", "rebuild_layer",
]);

/** 本步命中/新建的元素 id（供别名登记）。 */
function aliasTargetOf(op: MapWriteOp, result: ReturnType<typeof applyMapWriteOps>, doc: WorldMapDocument): string | undefined {
  switch (op.kind) {
    case "upsert_location":
    case "set_parent":
    case "place_location":
      return result.touchedLocationIds[0];
    case "create_map":
    case "wrap_root_map":
    case "rebuild_layer":
      return result.touchedMapIds[0];
    case "upsert_stage":
      return op.stage.id?.trim() || doc.stages.at(-1)?.id;
    case "upsert_voyage":
      return op.voyage.id?.trim() || doc.voyages.at(-1)?.id;
    default:
      return undefined;
  }
}

function batchInvalid(index: number, error: string, what: string, next: string, ledger: WorldMapCollabLedger): WorldMapWriteResponse {
  return collabFailure(invalidCanvasFailure(`第 ${index + 1} 步：${error}`, {
    whatHappened: `批量第 ${index + 1} 步${what}，整批未执行（没有部分生效）。`,
    whyItMatters: "批量操作全成功或全失败，避免地图停在谁都没想要的半套改动上。",
    suggestedAction: next,
  }, { revision: ledger.revision, updatedBy: ledger.updatedBy }), { failedIndex: index });
}

async function handleUndoWrite(input: WorldMapWriteInput, deps: WorldMapWriteDeps): Promise<WorldMapWriteResponse> {
  const versionId = input.versionId?.trim() ?? "";
  if (!versionId) {
    return collabFailure(invalidCanvasFailure("undo_write 需要 versionId。", {
      whatHappened: "撤销没有指明要撤哪一次写入。",
      whyItMatters: "地图版本表里可能有多次 AI 写入，必须点名。",
      suggestedAction: "传入那次写入返回的 data.versionId。",
    }));
  }
  const result = await undoWorldMapAgentWrite(deps.bookRoot, versionId);
  if (!result.ok) return collabFailure(result);
  return {
    ok: true,
    renderer: "generic",
    summary: `已撤销这次 AI 地图修改（恢复到写入前，生成新修订 ${result.revision}，可再次撤回）。`,
    data: {
      revision: result.revision,
      previousRevision: result.revision - 1,
      updatedBy: "restore",
      changes: result.changes,
      canvas: "world-map",
      ...(result.versionId ? { versionId: result.versionId } : {}),
      applied: [`撤销版本 ${result.undoneVersionId}`],
      rejected: [],
    },
  };
}

/**
 * AI 地图写入处理器（通过 jingwei.write action="map" 调用）。
 * - 写操作必须带 base_revision（旧名 expectedRevision 兼容一个版本），失败返回 stale / user_edited；
 * - 制图经 withWorldMapWrite 串行执行，批量全成功或全失败，批内可用 `$别名`；
 * - 每次成功写入追加一个 AI 版本（记 writeBeforeRevisionId），聊天卡可「撤销这次修改」；
 * - 作者固定（pinned）的坐标与路线 AI 不改，除非 overridePinned；
 * - 认知只在同一把锁内校验地图引用并追加叙事事件，不改图集。
 */
export async function handleWorldMapWrite(
  input: WorldMapWriteInput,
  deps: WorldMapWriteDeps,
): Promise<WorldMapWriteResponse> {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason && input.mapAction !== "undo_write") {
    return {
      ok: false,
      renderer: "generic",
      error: "missing-reason",
      summary: "修改世界地图时 reason 必填，请简述变更原因。",
      data: { explanation: {
        what: "本次操作没有说明原因。",
        why: "缺少原因会让作者难以核对地图或认知变动。",
        next: "请在 reason 中简述变更原因后重试。",
      } },
    };
  }
  if (input.mapAction === "record_belief") {
    const resolved = resolveBaseRevision(input as unknown as Readonly<Record<string, unknown>>, []);
    if (resolved.kind === "base" || resolved.kind === "invalid") {
      // 新契约：先按协作修订号校验，通过后把当前内容指纹交给认知写入（它在锁内再核一次）。
      const loaded = await loadWorldMap(deps.bookRoot);
      const gate = await gateRevision(input, deps.bookRoot, loaded.revision, true);
      if (!gate.ok) return gate.response;
      return handleRecordBelief({ ...input, expectedRevision: loaded.revision }, deps);
    }
    return handleRecordBelief(input, deps);
  }
  if (input.mapAction === "propose_cartography_plan") {
    return handleProposeCartographyPlan(input, deps);
  }
  if (input.mapAction === "save_map_version") {
    return handleSaveMapVersion(input, deps);
  }
  if (input.mapAction === "undo_write") {
    try {
      return await handleUndoWrite(input, deps);
    } catch (error) {
      return {
        ok: false,
        renderer: "generic",
        error: error instanceof WorldMapError ? error.code : "map-undo-failed",
        summary: error instanceof Error ? error.message : String(error),
        ...(error instanceof WorldMapError && error.explanation ? { data: { explanation: error.explanation } } : {}),
      };
    }
  }

  // 统一成步骤列表：单步 mapAction 等价于一条批量操作。
  const isBatch = input.mapAction === "batch" || (input.ops !== undefined && input.mapAction === undefined);
  const rawSteps: Array<{ readonly source: WorldMapWriteInput; readonly alias?: string }> = [];
  if (isBatch) {
    const batchCheck = checkOperationBatch(input.ops);
    if (batchCheck) return collabFailure(batchCheck);
    for (const [index, raw] of (input.ops as readonly WorldMapBatchOpInput[]).entries()) {
      if (!raw || typeof raw !== "object" || typeof raw.op !== "string" || !BATCHABLE_OPS.has(raw.op)) {
        return collabFailure(invalidCanvasFailure(`第 ${index + 1} 步的 op 不受支持：${String((raw as { op?: unknown } | null)?.op)}。`, {
          whatHappened: `批量第 ${index + 1} 步的操作类型不在可批量的范围内，整批未执行。`,
          whyItMatters: "制图令牌、底图版本、认知记录与撤销需要单独调用，不能混进批量。",
          suggestedAction: `op 取 ${[...BATCHABLE_OPS].join(" | ")} 之一。`,
        }), { failedIndex: index });
      }
      const { op, alias, ...rest } = raw;
      rawSteps.push({
        source: { ...(rest as Partial<WorldMapWriteInput>), bookId: input.bookId, reason, mapAction: op as WorldMapWriteAction } as WorldMapWriteInput,
        ...(typeof alias === "string" && alias.trim() ? { alias: alias.trim() } : {}),
      });
    }
  } else {
    // 单步时先做一次结构校验，保留原有的报错文案。
    const built = buildOp(input);
    if (!built.op) {
      return { ok: false, renderer: "generic", error: "invalid-map-input", summary: built.error ?? "世界地图写入参数无效。" };
    }
    rawSteps.push({ source: input });
  }
  const steps: PreparedMapStep[] = rawSteps.map((step, index) => ({ index, ...step }));

  try {
    return await withWorldMapWrite(deps.bookRoot, async () => {
      const loaded = await loadWorldMap(deps.bookRoot);
      const gate = await gateRevision(input, deps.bookRoot, loaded.revision, true);
      if (!gate.ok) return gate.response;
      const ledger = gate.ledger;

      const aliases = createAliasRegistry();
      let finalMap = loaded.map;
      const applied: string[] = [];
      const touchedLocationIds = new Set<string>();
      const touchedMapIds = new Set<string>();
      const jingweiRequests: string[] = [];

      for (const step of steps) {
        let source: WorldMapWriteInput;
        try {
          source = resolveAliasesDeep(step.source, aliases);
        } catch (error) {
          if (error instanceof CanvasAliasError) {
            return batchInvalid(step.index, error.message, "引用了无效的别名", "检查别名拼写，并确保定义别名的那一步排在引用它的步骤之前。", ledger);
          }
          throw error;
        }
        const built = buildOp(source);
        if (!built.op) {
          return batchInvalid(step.index, built.error ?? "参数无效", "参数不完整", built.error ?? "按工具说明补齐参数后重试。", ledger);
        }
        if (built.op.kind === "place_location" && built.op.place.source === "cbdb") {
          const { reference, pos } = built.op.place;
          const { cbdbLibrary } = await import("../engine/world-map/cbdb-library.js");
          if (!pos || typeof pos !== "object" || !("lat" in pos) || typeof reference !== "string"
            || !await cbdbLibrary().matches(reference, pos)) {
            return batchInvalid(step.index, "CBDB 依据与坐标不一致。", "无法核对当年坐标", "重查 historical_place 并原样使用候选 pos 和 reference，或标明是推断。", ledger);
          }
        }
        const result = applyMapWriteOps(finalMap, [built.op], {
          ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
          reason,
          ...(input.overridePinned === true ? { overridePinned: true } : {}),
        });
        if (result.rejected.length > 0 || result.applied.length === 0) {
          const first = result.rejected[0];
          if (!isBatch) {
            return {
              ok: false as const,
              renderer: "generic" as const,
              error: first?.code ?? "map-write-rejected",
              summary: `地图写入被拒绝：${first?.explanation.whatHappened ?? "未应用任何变更。"}`,
              data: {
                revision: ledger.revision,
                applied: [],
                rejected: result.rejected,
                ...(first ? { explanation: {
                  what: first.explanation.whatHappened, why: first.explanation.whyItMatters, next: first.explanation.suggestedAction, ...first.explanation,
                } } : {}),
              },
            };
          }
          const failure = invalidCanvasFailure(`第 ${step.index + 1} 步被拒绝：${first?.explanation.whatHappened ?? "未应用任何变更。"}`, {
            whatHappened: `批量第 ${step.index + 1} 步被拒绝（${first?.explanation.whatHappened ?? "未应用任何变更"}），整批未执行。`,
            whyItMatters: first?.explanation.whyItMatters ?? "批量操作全成功或全失败。",
            suggestedAction: first?.explanation.suggestedAction ?? "修正这一步后重新提交整批。",
          }, { revision: ledger.revision, updatedBy: ledger.updatedBy });
          return collabFailure(failure, { failedIndex: step.index, rejected: result.rejected });
        }
        let stepMap = result.map;

        // upsert_stage：应用莲花图 role/hubStageId 字段，并经 validateStageCard 校验（防环/防悬空引用）。
        if (built.op.kind === "upsert_stage" && source.stage) {
          const stageInput = source.stage;
          const targetStage = stageInput.id
            ? stepMap.stages.find((st) => st.id === stageInput.id)
            : stepMap.stages.at(-1);
          if (targetStage) {
            const patchedStage: StageCard = {
              ...targetStage,
              ...(stageInput.role ? { role: stageInput.role } : {}),
              ...(stageInput.hubStageId !== undefined
                ? (stageInput.hubStageId.trim() ? { hubStageId: stageInput.hubStageId.trim() } : { hubStageId: undefined })
                : {}),
            };
            if (patchedStage.hubStageId === undefined) delete patchedStage.hubStageId;
            const validation = validateStageCard(stepMap, patchedStage);
            if (!validation.valid) {
              const firstIssue = validation.issues[0]!;
              if (!isBatch) {
                return {
                  ok: false as const,
                  renderer: "generic" as const,
                  error: firstIssue.code,
                  summary: `舞台卡校验未通过：${firstIssue.message}`,
                  data: { revision: ledger.revision, applied: [], rejected: [], explanation: firstIssue.explanation },
                };
              }
              return batchInvalid(step.index, firstIssue.message, "舞台卡校验未通过", firstIssue.explanation.next, ledger);
            }
            stepMap = { ...stepMap, stages: stepMap.stages.map((st) => (st.id === targetStage.id ? patchedStage : st)) };
          }
        }

        if (step.alias) {
          const target = aliasTargetOf(built.op, result, stepMap);
          try {
            if (!target) throw new CanvasAliasError(`这一步没有产生可引用的元素，不能定义别名「${step.alias}」。`, step.alias);
            aliases.define(step.alias, target);
          } catch (error) {
            if (error instanceof CanvasAliasError) {
              return batchInvalid(step.index, error.message, "别名定义无效", "别名只能挂在新建/命中地点、地图、舞台卡或航程的步骤上，且本批内不可重名。", ledger);
            }
            throw error;
          }
        }

        if (built.op.kind === "upsert_location" && built.op.location.createJingweiEntry && result.touchedLocationIds.length === 1) {
          jingweiRequests.push(result.touchedLocationIds[0]!);
        }
        finalMap = stepMap;
        applied.push(...result.applied);
        for (const id of result.touchedLocationIds) touchedLocationIds.add(id);
        for (const id of result.touchedMapIds) touchedMapIds.add(id);
      }

      const sizeFailure = checkDocumentSize(JSON.stringify(finalMap), "世界地图", { revision: ledger.revision, updatedBy: ledger.updatedBy });
      if (sizeFailure) return collabFailure(sizeFailure);

      // 可选同步创建经纬 locations 条目（直接生效 layer=dynamic + status=confirmed，可回滚）
      const createdJingweiEntryIds: string[] = [];
      for (const locationId of jingweiRequests) {
        const targetLoc = finalMap.locations.find((loc) => loc.id === locationId);
        if (!targetLoc || targetLoc.jingweiEntryId) continue;
        const jwResult = await handleJingweiWrite(
          {
            bookId: input.bookId,
            action: "create",
            category: "locations",
            title: targetLoc.name,
            contentMd: targetLoc.summary ?? `由世界地图自动登记的地点「${targetLoc.name}」。`,
            layer: "dynamic",
            status: "confirmed",
            reason,
            ...(targetLoc.tags?.length ? { tags: [...targetLoc.tags] } : {}),
          },
          deps.storage ? { storage: deps.storage } : {},
        );
        if (jwResult.ok && jwResult.data.entryId) {
          const entryId = jwResult.data.entryId;
          createdJingweiEntryIds.push(entryId);
          finalMap = {
            ...finalMap,
            locations: finalMap.locations.map((loc) => (loc.id === locationId ? { ...loc, jingweiEntryId: entryId } : loc)),
          };
        }
      }

      const saved = await saveWorldMap(deps.bookRoot, {
        map: finalMap,
        expectedRevision: loaded.revision,
        enforceRevision: true,
        alreadyLocked: true,
        collab: {
          updatedBy: "agent",
          appendVersion: {
            label: applied.length === 1 ? applied[0]! : `${applied[0] ?? "AI 修改"} 等 ${applied.length} 项`,
            reason,
            ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
          },
        },
      });
      // 重建图层会归档地图：选区里已不存在的元素同步摘掉。
      const removedIds = saved.collab?.changes.removed ?? [];
      if (removedIds.length > 0) worldMapSelectionStore.removeIds(input.bookId, removedIds);

      const collabData = collabResultData(ledger.revision, loaded.revision, saved);
      const jwSuffix = createdJingweiEntryIds.length > 0
        ? `；并已创建经纬地点条目（${createdJingweiEntryIds.join("、")}）`
        : "";
      const undoHint = collabData.undo ? "作者可在聊天卡上一键撤销这次修改" : "已落盘快照，可在历史快照中恢复";
      const aliasEntries = aliases.entries();
      return {
        ok: true as const,
        renderer: "generic" as const,
        summary: `${applied.join("；")}${jwSuffix}（已生效，修订 ${collabData.revision}；${undoHint}）。`,
        data: {
          ...collabData,
          applied,
          rejected: [],
          touchedLocationIds: [...touchedLocationIds],
          touchedMapIds: [...touchedMapIds],
          ...(createdJingweiEntryIds[0] ? { createdJingweiEntryId: createdJingweiEntryIds[0] } : {}),
          ...(aliasEntries.length > 0 ? { aliases: Object.fromEntries(aliasEntries) } : {}),
        },
      };
    });
  } catch (error) {
    if (error instanceof WorldMapError) {
      return {
        ok: false,
        renderer: "generic",
        error: error.code,
        summary: error.message,
        ...(error.explanation ? { data: { explanation: error.explanation } } : {}),
      };
    }
    return {
      ok: false,
      renderer: "generic",
      error: "map-write-failed",
      summary: error instanceof Error ? error.message : String(error),
    };
  }
}
