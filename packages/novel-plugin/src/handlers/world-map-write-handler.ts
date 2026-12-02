import { randomBytes } from "node:crypto";
import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { getMediaAssetRecord, mediaAssetContentUrl } from "../engine/media-assets/index.js";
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
import { loadWorldMap, saveWorldMap, withWorldMapWrite, WorldMapError } from "../engine/world-map/store.js";
import {
  type MapLocationRecognition,
  type MapVersion,
  type WorldMapDocument,
} from "../engine/world-map/types.js";
import { handleJingweiWrite } from "./jingwei-write-handler.js";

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
  | "save_map_version";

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
  readonly location?: MapLocationUpsertInput;
  readonly route?: MapRouteUpsertInput;
  readonly child?: string;
  readonly parent?: string | null;
  readonly map?: CreateMapInput;
  readonly wrap?: WrapRootMapInput;
  readonly place?: PlaceLocationInput;
  readonly voyage?: UpsertVoyageInput;
  readonly stage?: UpsertStageInput;
  readonly rebuild?: RebuildLayerInput;
  readonly scopeLocationId?: string;
  readonly includeLocationIds?: readonly string[];
  readonly style?: string;
  readonly label?: string;
  readonly assetId?: string;
  readonly activate?: boolean;
  readonly expectedRevision?: string | null;
  readonly reason: string;
  readonly toolUseId?: string;
}

export interface WorldMapWriteDeps {
  readonly bookRoot: string;
  readonly storage?: StorageDatabase;
}

export type WorldMapWriteResponse =
  | {
      readonly ok: true;
      readonly renderer: "generic";
      readonly summary: string;
      readonly data: {
        readonly revision: string | null;
        readonly applied: readonly string[];
        readonly rejected: readonly MapWriteRejection[];
        readonly createdJingweiEntryId?: string;
        readonly cartographyPlan?: {
          readonly planToken: string;
          readonly expiresAt: number;
          readonly scopeLocationId: string;
          readonly scopeName: string;
          readonly includeLocationIds: readonly string[];
          readonly expectedNames: readonly string[];
          readonly prompt: string;
          readonly style: string;
        };
        readonly mapVersion?: MapVersion;
      };
    }
  | {
      readonly ok: false;
      readonly renderer: "generic";
      readonly error: string;
      readonly summary: string;
      readonly data?: {
        readonly revision?: string | null;
        readonly applied?: readonly string[];
        readonly rejected?: readonly MapWriteRejection[];
        readonly explanation?: { readonly what: string; readonly why: string; readonly next: string };
      };
    };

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
    case "create_map":
      if (!input.map || typeof input.map.name !== "string" || !input.map.name.trim()) {
        return { error: "mapAction=create_map 时必须提供 map.name、map.scaleTier 与 map.kind。" };
      }
      return { op: { kind: "create_map", map: input.map } };
    case "wrap_root_map":
      if (!input.wrap || typeof input.wrap.name !== "string" || !input.wrap.name.trim()) {
        return { error: "mapAction=wrap_root_map 时必须提供 wrap.name、wrap.scaleTier 与 wrap.kind。" };
      }
      return { op: { kind: "wrap_root_map", wrap: input.wrap } };
    case "place_location":
      if (!input.place || typeof input.place.location !== "string" || !input.place.location.trim()) {
        return { error: "mapAction=place_location 时必须提供 place.location（地点名称或 ID）。" };
      }
      return { op: { kind: "place_location", place: input.place } };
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
    case "rebuild_layer":
      if (!input.rebuild || !input.rebuild.mapId || !input.rebuild.kind) {
        return { error: "mapAction=rebuild_layer 时必须提供 rebuild.mapId 与 rebuild.kind。" };
      }
      return { op: { kind: "rebuild_layer", rebuild: input.rebuild } };
    default:
      return { error: `未知的 mapAction：${String(input.mapAction)}。支持 upsert_location | upsert_route | set_parent | create_map | wrap_root_map | place_location | upsert_voyage | upsert_stage | rebuild_layer | propose_cartography_plan | save_map_version。` };
  }
}

function resolveScopeLocations(
  map: WorldMapDocument,
  scopeLocationId: string,
): { readonly ok: true; readonly scopeName: string; readonly children: readonly WorldMapDocument["locations"][number][]; readonly targetMapId: string }
  | { readonly ok: false; readonly error: string } {
  // v2：scope 既接受地图 id（优先），也兼容 v1 的地点 id / "root" 写法。
  if (scopeLocationId !== "root" && map.maps.some((node) => node.id === scopeLocationId)) {
    const node = map.maps.find((item) => item.id === scopeLocationId)!;
    return {
      ok: true,
      scopeName: node.name,
      targetMapId: node.id,
      children: map.locations.filter((loc) => loc.placement?.mapId === node.id),
    };
  }
  if (scopeLocationId === "root") {
    return {
      ok: true,
      scopeName: "世界顶层",
      targetMapId: map.rootMapId,
      children: map.locations.filter((loc) => !loc.parentLocationId),
    };
  }
  const parent = map.locations.find((loc) => loc.id === scopeLocationId);
  if (!parent) {
    return { ok: false, error: `找不到父地点「${scopeLocationId}」，无法作为制图层级。` };
  }
  const childMap = map.maps.find((node) => node.representsLocationId === parent.id);
  return {
    ok: true,
    scopeName: parent.name,
    targetMapId: childMap?.id ?? map.rootMapId,
    children: map.locations.filter((loc) => loc.parentLocationId === scopeLocationId),
  };
}

async function handleProposeCartographyPlan(
  input: WorldMapWriteInput,
  deps: WorldMapWriteDeps,
): Promise<WorldMapWriteResponse> {
  const loaded = await loadWorldMap(deps.bookRoot);
  const scopeKey = input.scopeLocationId?.trim() || "root";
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
    summary: `已为「${resolved.scopeName}」签发 15 分钟一次性制图令牌（包含 ${expectedNames.length} 个授权地名）。请调用 media.manage(action="generate", planToken="${plan.token}") 在作者确认后生成底图；生成后不可声称已视觉核验地名，须交作者人工逐字确认。`,
    data: {
      revision: loaded.revision,
      applied: [`签发制图方案令牌 ${plan.token}`],
      rejected: [],
      cartographyPlan: {
        planToken: plan.token,
        expiresAt: plan.expiresAt,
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
    if (input.expectedRevision !== undefined && input.expectedRevision !== loaded.revision) {
      return {
        ok: false as const,
        renderer: "generic" as const,
        error: "WORLD_MAP_REVISION_CONFLICT",
        summary: "世界地图已在别处更新，请重新读取最新版本后再保存底图版本。",
        data: { revision: loaded.revision },
      };
    }

    const scopeKey = input.scopeLocationId?.trim() || "root";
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
    // v2：图版本写入目标 MapNode（权威）；layers 字典仅作 v1 前端过渡镜像（scope 键）。
    const existingLayer = loaded.map.layers?.[scopeKey] ?? { versions: [] };
    const nextVersion: MapVersion = {
      versionId,
      assetId: asset.assetId,
      label: input.label?.trim() || `${resolved.scopeName} v${existingLayer.versions.length + 1}`,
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
    const targetNode = loaded.map.maps.find((node) => node.id === resolved.targetMapId);
    let nextMap: WorldMapDocument = {
      ...loaded.map,
      layers: {
        ...(loaded.map.layers ?? {}),
        [scopeKey]: {
          activeVersionId: activate ? versionId : (existingLayer.activeVersionId ?? versionId),
          versions: [nextVersion, ...existingLayer.versions].slice(0, 60),
        },
      },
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
    });

    return {
      ok: true as const,
      renderer: "generic" as const,
      summary: `已为「${resolved.scopeName}」保存底图版本「${nextVersion.label}」（${mediaAssetContentUrl(input.bookId, asset.assetId)}），并生成 ${recognitions.length} 条待人工核验地名项（状态均为 uncertain，请作者在「地图版本」抽屉逐字确认）。`,
      data: {
        revision: saved.revision,
        applied: [`保存底图版本 ${nextVersion.versionId}`],
        rejected: [],
        mapVersion: nextVersion,
      },
    };
  });
}

/**
 * AI 地图写入处理器（通过 jingwei.write action="map" 调用）。
 * - 统一经 withWorldMapWrite 串行执行 loadWorldMap → applyMapWriteOps → saveWorldMap；
 * - 显式支持新建世界地图文件与乐观锁 expectedRevision；
 * - 可选同步创建 dynamic/needs-review 经纬地点条目并回填 jingweiEntryId。
 */
export async function handleWorldMapWrite(
  input: WorldMapWriteInput,
  deps: WorldMapWriteDeps,
): Promise<WorldMapWriteResponse> {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) {
    return {
      ok: false,
      renderer: "generic",
      error: "missing-reason",
      summary: "修改世界地图时 reason 必填，请简述变更原因。",
    };
  }
  if (input.mapAction === "propose_cartography_plan") {
    return handleProposeCartographyPlan(input, deps);
  }
  if (input.mapAction === "save_map_version") {
    return handleSaveMapVersion(input, deps);
  }
  const built = buildOp(input);
  if (!built.op) {
    return {
      ok: false,
      renderer: "generic",
      error: "invalid-map-input",
      summary: built.error ?? "世界地图写入参数无效。",
    };
  }

  try {
    return await withWorldMapWrite(deps.bookRoot, async () => {
      const loaded = await loadWorldMap(deps.bookRoot);
      if (input.expectedRevision !== undefined && input.expectedRevision !== loaded.revision) {
        return {
          ok: false as const,
          renderer: "generic" as const,
          error: "WORLD_MAP_REVISION_CONFLICT",
          summary: "世界地图已在别处更新，请先通过 jingwei.read(scope=\"spatial\") 获取最新版本后再提交。",
          data: { revision: loaded.revision },
        };
      }

      const appliedResult = applyMapWriteOps(loaded.map, [built.op!], {
        ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
        reason,
      });

      if (appliedResult.applied.length === 0) {
        const firstReason = appliedResult.rejected[0]?.explanation.whatHappened ?? "未应用任何变更。";
        return {
          ok: false as const,
          renderer: "generic" as const,
          error: appliedResult.rejected[0]?.code ?? "map-write-rejected",
          summary: `地图写入被拒绝：${firstReason}`,
          data: {
            revision: loaded.revision,
            applied: appliedResult.applied,
            rejected: appliedResult.rejected,
          },
        };
      }

      let finalMap = appliedResult.map;
      let createdJingweiEntryId: string | undefined;

      // 可选同步创建经纬 locations 条目（严格遵循机器产物 layer=dynamic + status=needs-review）
      if (
        built.op!.kind === "upsert_location"
        && built.op!.location.createJingweiEntry
        && appliedResult.touchedLocationIds.length === 1
      ) {
        const targetId = appliedResult.touchedLocationIds[0]!;
        const targetLoc = finalMap.locations.find((loc) => loc.id === targetId);
        if (targetLoc && !targetLoc.jingweiEntryId) {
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
            createdJingweiEntryId = jwResult.data.entryId;
            finalMap = {
              ...finalMap,
              locations: finalMap.locations.map((loc) =>
                loc.id === targetId ? { ...loc, jingweiEntryId: createdJingweiEntryId } : loc,
              ),
            };
          }
        }
      }

      const saved = await saveWorldMap(deps.bookRoot, {
        map: finalMap,
        expectedRevision: loaded.revision,
        enforceRevision: true,
        alreadyLocked: true,
      });

      const jwSuffix = createdJingweiEntryId
        ? `；并已创建待审经纬地点条目（${createdJingweiEntryId}）`
        : "";
      return {
        ok: true as const,
        renderer: "generic" as const,
        summary: `${appliedResult.applied.join("；")}${jwSuffix}。`,
        data: {
          revision: saved.revision,
          applied: appliedResult.applied,
          rejected: appliedResult.rejected,
          ...(createdJingweiEntryId ? { createdJingweiEntryId } : {}),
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
        data: { explanation: error.explanation },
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
