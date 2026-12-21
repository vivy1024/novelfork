/**
 * AI/叙述者空间写操作（v2，分层地图树）。
 *
 * v2 关键变化（返工计划 §3.5/§9.1）：
 * - 删掉 v1 的 hashPlacement / geo 分支：AI 写入的地点没给坐标时一律进「待放置」托盘（无 placement），
 *   绝不编造坐标；要落位必须显式调用 place_location 给出 mapId + pos；
 * - 新增 create_map / wrap_root_map / place_location / upsert_voyage / upsert_stage / rebuild_layer：
 *   叙述者直接建图、落位、登记航程与舞台卡、重建图层，全部直接生效（不经 candidate 待审批），
 *   store 层的快照与 archivedMaps 保证可撤销；
 * - 地点包含树变更（set_parent / upsert_location 换父）若使现有落点违反
 *   「落点所在图代表的地点必须等于 parentLocationId」约束，落点自动清回托盘——
 *   宁可托盘也不让文档校验失败。
 */

import { createHash, randomUUID } from "node:crypto";

import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import { earthToPlane } from "./geo-registration.js";
import { checkKindAllowed, familyOfKind, familyOfPos } from "./map-kinds.js";
import { resolveLocationForObject } from "./spatial-memory-sync.js";
import { rebuildMapLayer, wrapRootMapAbove, type RebuildMapLayerOptions } from "./store.js";
import {
  getMapNodeById,
  MAP_KINDS,
  SCALE_TIERS,
  type MapFrame,
  type MapKind,
  type MapProvenance,
  type MapScaleTier,
  type MapStack,
  type Pos,
  type StageCard,
  type Voyage,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapDistanceUnit,
  type WorldMapDocument,
  type WorldRouteEdge,
  type WorldRouteTerrain,
  type TravelMode,
} from "./types.js";

// ---------------------------------------------------------------------------
// 输入类型
// ---------------------------------------------------------------------------

export interface MapLocationUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly kind?: WorldLocationKind;
  readonly parent?: string | null;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly jingweiEntryId?: string;
  readonly createJingweiEntry?: boolean;
  readonly isVehicle?: boolean;
  readonly attributes?: Readonly<Record<string, number>>;
}

export interface MapRouteUpsertInput {
  readonly from: string;
  readonly to: string;
  readonly terrain?: WorldRouteTerrain;
  readonly distance: number;
  readonly distanceUnit?: WorldMapDistanceUnit;
  readonly travelHoursByMode?: Readonly<Partial<Record<TravelMode, number>>>;
  readonly bidirectional?: boolean;
  readonly validFromChapter?: number;
  readonly validUntilChapter?: number;
  readonly label?: string;
}

export interface CreateMapInput {
  readonly id?: string;
  readonly name: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
  readonly parentMapId?: string;
  readonly representsLocationId?: string;
  readonly stack?: MapStack;
  readonly frame?: MapFrame;
}

export interface WrapRootMapInput {
  readonly id?: string;
  readonly name: string;
  readonly scaleTier: MapScaleTier;
  readonly kind: MapKind;
  readonly frame?: MapFrame;
  /** 原根图改挂后代表的地点（通常是新图上的「地球」之类）。 */
  readonly oldRootRepresentsLocationId?: string;
}

export interface PlaceLocationInput {
  readonly location: string;
  /** 目标图 id 或名称；缺省表示「放回托盘」。 */
  readonly mapId?: string;
  readonly pos?: Pos;
  readonly source?: "cbdb" | "web" | "inferred";
  readonly reference?: string;
  /** 显式放回托盘（与 mapId/pos 互斥）。 */
  readonly toTray?: boolean;
}

export interface UpsertVoyageInput {
  readonly id?: string;
  readonly name?: string;
  readonly vesselLocationId?: string;
  readonly passengers?: readonly string[];
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly departChapter: number;
  readonly arriveChapter?: number;
  readonly departStoryHours?: number;
  readonly durationHours?: number;
}

export interface UpsertStageInput {
  readonly id?: string;
  readonly name: string;
  readonly status?: "candidate" | "confirmed";
  readonly source?: "author" | "dissect" | "outline";
  readonly mapIds?: readonly string[];
  readonly chapterRange: { readonly from: number; readonly to?: number };
  readonly protagonistStage?: string;
  readonly powerRange?: { readonly low: string; readonly high: string; readonly topCount?: string };
  readonly upgradePath?: string;
  readonly resources?: readonly string[];
  readonly coreEvents?: readonly string[];
  readonly returnHook?: string;
}

export interface RebuildLayerInput {
  readonly mapId: string;
  readonly kind: MapKind;
  readonly scaleTier?: MapScaleTier;
  readonly name?: string;
  readonly frame?: MapFrame;
  readonly aspectMode?: "fit" | "crop";
}

export type MapWriteOp =
  | { readonly kind: "upsert_location"; readonly location: MapLocationUpsertInput }
  | { readonly kind: "upsert_route"; readonly route: MapRouteUpsertInput }
  | { readonly kind: "set_parent"; readonly child: string; readonly parent: string | null }
  | { readonly kind: "create_map"; readonly map: CreateMapInput }
  | { readonly kind: "wrap_root_map"; readonly wrap: WrapRootMapInput }
  | { readonly kind: "place_location"; readonly place: PlaceLocationInput }
  | { readonly kind: "upsert_voyage"; readonly voyage: UpsertVoyageInput }
  | { readonly kind: "upsert_stage"; readonly stage: UpsertStageInput }
  | { readonly kind: "rebuild_layer"; readonly rebuild: RebuildLayerInput };

export type MapWriteRejectionCode =
  | "author-locked-position"
  | "author-locked-stage"
  | "jingwei-owned-name"
  | "ambiguous-name"
  | "parent-cycle"
  | "unknown-location"
  | "invalid-input"
  | "map-not-found"
  | "kind-not-allowed"
  | "placement-parent-mismatch"
  | "invalid-pos";

export interface MapWriteRejection {
  readonly target: string;
  readonly code: MapWriteRejectionCode;
  readonly explanation: DiagnosticExplanation;
}

export interface ApplyMapWriteResult {
  readonly map: WorldMapDocument;
  readonly applied: readonly string[];
  readonly rejected: readonly MapWriteRejection[];
  readonly touchedLocationIds: readonly string[];
  readonly touchedMapIds: readonly string[];
}

function stableId(prefix: string, seed: string): string {
  return `${prefix}_${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 10)}`;
}

function findLocationCandidates(map: WorldMapDocument, rawRef: string): {
  exact?: WorldLocationNode;
  ambiguous: readonly WorldLocationNode[];
} {
  const ref = rawRef.trim();
  if (!ref) return { ambiguous: [] };
  const exact = map.locations.find((loc) => loc.id === ref || loc.name === ref);
  if (exact) return { exact, ambiguous: [] };
  const resolved = resolveLocationForObject(map, ref);
  if (resolved) return { exact: resolved, ambiguous: [] };
  const contained = map.locations.filter((loc) => ref.includes(loc.name) || loc.name.includes(ref));
  const unique = [...new Map(contained.map((loc) => [loc.id, loc])).values()];
  return { ambiguous: unique.length > 1 ? unique : [] };
}

function findMapByRef(doc: WorldMapDocument, rawRef: string): WorldMapDocument["maps"][number] | undefined {
  const ref = rawRef.trim();
  if (!ref) return undefined;
  return doc.maps.find((node) => node.id === ref || node.name === ref);
}

function createsParentCycle(locations: readonly WorldLocationNode[], childId: string, parentId: string): boolean {
  if (childId === parentId) return true;
  const byId = new Map(locations.map((loc) => [loc.id, loc]));
  const visited = new Set<string>([childId]);
  let cursor: string | undefined = parentId;
  while (cursor) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentLocationId;
  }
  return false;
}

function rejection(target: string, code: MapWriteRejectionCode, explanation: DiagnosticExplanation): MapWriteRejection {
  return { target, code, explanation };
}

/**
 * 落点一致性修复（纯函数）：地点的 placement 所在图代表的地点与 parentLocationId 不一致时，
 * 落点失效清回托盘（宁可托盘也不让 v2 文档校验失败）。
 */
function clearPlacementIfInconsistent(
  location: WorldLocationNode,
  doc: Pick<WorldMapDocument, "maps">,
): WorldLocationNode {
  if (!location.placement) return location;
  const mapNode = getMapNodeById(doc as WorldMapDocument, location.placement.mapId);
  if (!mapNode) return { ...location, placement: undefined };
  if ((mapNode.representsLocationId ?? undefined) !== (location.parentLocationId ?? undefined)) {
    return { ...location, placement: undefined };
  }
  return location;
}

function defaultFrameForKind(kind: MapKind, scaleTier: MapScaleTier): MapFrame {
  if (familyOfKind(kind) === "planet") {
    return { kind: "planet", radiusKm: 6371, textureKind: "procedural" };
  }
  if (familyOfKind(kind) === "space") {
    return scaleTier === "galaxy"
      ? { kind: "space", unit: "ly", extent: 50_000 }
      : { kind: "space", unit: "AU", extent: 60 };
  }
  return { kind: "2d", aspect: 2, northUp: true };
}

/**
 * 纯函数：把 AI/叙述者空间写操作安全地应用到 WorldMapDocument 上。
 * 严格遵守经纬改名保护、环检测、同名歧义拒绝、落点一致性约束与尺度图种绑定。
 */
export function applyMapWriteOps(
  inputMap: WorldMapDocument,
  ops: readonly MapWriteOp[],
  ctx: {
    readonly toolUseId?: string;
    readonly reason: string;
    /** 显式覆盖作者 pinned 的坐标/路线；缺省 false：pinned 元素 AI 不动。 */
    readonly overridePinned?: boolean;
  },
): ApplyMapWriteResult {
  let doc: WorldMapDocument = inputMap;
  const applied: string[] = [];
  const rejected: MapWriteRejection[] = [];
  const touchedLocationIds = new Set<string>();
  const touchedMapIds = new Set<string>();

  const aiProvenance: MapProvenance = {
    source: "ai",
    status: "needs-review",
    ...(ctx.toolUseId ? { toolUseId: ctx.toolUseId } : {}),
    reason: ctx.reason,
  };

  const setLocations = (next: readonly WorldLocationNode[]) => {
    doc = { ...doc, locations: next.map((loc) => clearPlacementIfInconsistent(loc, doc)) };
  };

  for (const op of ops) {
    // ------------------------------------------------------------------
    // 地点元数据 upsert（绝不携带坐标：落位走 place_location）
    // ------------------------------------------------------------------
    if (op.kind === "upsert_location") {
      const locInput = op.location;
      const name = locInput.name.trim();
      if (!name) {
        rejected.push(rejection("(空地点名)", "invalid-input", {
          whatHappened: "试图写入地点，但地点名称为空。",
          whyItMatters: "无名称地点无法在地图与叙事记忆中被引用。",
          suggestedAction: "提供非空的地点名称（如「青云城」）后重试。",
        }));
        continue;
      }

      let existing: WorldLocationNode | undefined;
      if (locInput.id?.trim()) {
        existing = doc.locations.find((item) => item.id === locInput.id!.trim());
      }
      if (!existing) {
        const lookup = findLocationCandidates(doc, name);
        if (lookup.ambiguous.length > 0) {
          rejected.push(rejection(name, "ambiguous-name", {
            whatHappened: `名称「${name}」同时模糊匹配到多个已有地点：${lookup.ambiguous.map((item) => item.name).join("、")}。`,
            whyItMatters: "盲目合并会把不同地点的属性混在一起，破坏空间拓扑。",
            suggestedAction: "改用精确完整的地名或先读取 jingwei.read(scope=\"spatial\") 获取准确地点 ID 后重试。",
          }));
          continue;
        }
        existing = lookup.exact;
      }

      // 解析 parent（若提供）
      let resolvedParentId: string | undefined | null = undefined;
      if (locInput.parent !== undefined) {
        if (locInput.parent === null || locInput.parent.trim() === "") {
          resolvedParentId = null;
        } else {
          const parentLookup = findLocationCandidates(doc, locInput.parent);
          if (parentLookup.ambiguous.length > 0) {
            rejected.push(rejection(name, "ambiguous-name", {
              whatHappened: `父地点「${locInput.parent}」同时匹配到多个地点：${parentLookup.ambiguous.map((item) => item.name).join("、")}。`,
              whyItMatters: `无法确定应将「${name}」挂入哪个父级。`,
              suggestedAction: "传入父地点的精确名称或 ID 后重试。",
            }));
            continue;
          }
          if (!parentLookup.exact) {
            rejected.push(rejection(name, "unknown-location", {
              whatHappened: `指定的父地点「${locInput.parent}」尚不存在于世界地图中。`,
              whyItMatters: "父子地点必须指向地图里已有节点，否则会形成悬空层级。",
              suggestedAction: `先创建父地点「${locInput.parent}」，再将「${name}」设为它的子地点。`,
            }));
            continue;
          }
          resolvedParentId = parentLookup.exact.id;
        }
      }

      if (existing) {
        if (existing.jingweiEntryId && existing.name !== name) {
          rejected.push(rejection(existing.name, "jingwei-owned-name", {
            whatHappened: `地点「${existing.name}」已绑定经纬条目（${existing.jingweiEntryId}），地图工具不能将其改名为「${name}」。`,
            whyItMatters: "已绑定经纬的地点名称以经纬为唯一权威源，地图侧单方改名会造成双源分裂。",
            suggestedAction: `请使用 jingwei.write 修改条目 ${existing.jingweiEntryId} 的标题，地图投影会自动同步新名称。`,
          }));
          continue;
        }
        if (resolvedParentId && createsParentCycle(doc.locations, existing.id, resolvedParentId)) {
          rejected.push(rejection(existing.name, "parent-cycle", {
            whatHappened: `将「${existing.name}」设为「${locInput.parent}」的子地点会形成循环包含关系。`,
            whyItMatters: "地点包含树必须是有向无环树，成环会导致子图钻取与在场继承死循环。",
            suggestedAction: "检查两地的上下级关系，选择真正的上级地点作为父节点。",
          }));
          continue;
        }

        const updated: WorldLocationNode = {
          ...existing,
          ...(locInput.kind ? { kind: locInput.kind } : {}),
          ...(resolvedParentId === null
            ? { parentLocationId: undefined }
            : resolvedParentId !== undefined
              ? { parentLocationId: resolvedParentId }
              : {}),
          ...(locInput.summary !== undefined ? { summary: locInput.summary.trim() || undefined } : {}),
          ...(locInput.tags !== undefined ? { tags: [...new Set(locInput.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
          ...(locInput.jingweiEntryId && !existing.jingweiEntryId ? { jingweiEntryId: locInput.jingweiEntryId } : {}),
          ...(locInput.isVehicle !== undefined ? { isVehicle: locInput.isVehicle } : {}),
          ...(locInput.attributes !== undefined ? { attributes: { ...locInput.attributes } } : {}),
        };
        if (updated.parentLocationId === undefined) delete updated.parentLocationId;
        if (updated.summary === undefined) delete updated.summary;
        setLocations(doc.locations.map((item) => (item.id === existing!.id ? updated : item)));
        touchedLocationIds.add(updated.id);
        applied.push(`更新地点「${updated.name}」（${updated.id}）`);
      } else {
        // 新增地点：一律进托盘（无 placement），绝不编造坐标（v1 hashPlacement 已删除）。
        const targetParentId = resolvedParentId ?? undefined;
        let newId = locInput.id?.trim() || stableId("loc", `${targetParentId ?? "root"}:${name}`);
        let suffix = 2;
        while (doc.locations.some((item) => item.id === newId)) {
          newId = `${stableId("loc", `${targetParentId ?? "root"}:${name}`)}_${suffix++}`;
        }
        const created: WorldLocationNode = {
          id: newId,
          name,
          kind: locInput.kind ?? "city",
          ...(targetParentId ? { parentLocationId: targetParentId } : {}),
          ...(locInput.jingweiEntryId ? { jingweiEntryId: locInput.jingweiEntryId } : {}),
          ...(locInput.summary?.trim() ? { summary: locInput.summary.trim() } : {}),
          ...(locInput.tags?.length ? { tags: [...new Set(locInput.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
          ...(locInput.isVehicle ? { isVehicle: true } : {}),
          ...(locInput.attributes ? { attributes: { ...locInput.attributes } } : {}),
          provenance: { ...aiProvenance },
        };
        setLocations([...doc.locations, created]);
        touchedLocationIds.add(created.id);
        applied.push(`新增待审地点「${created.name}」（${created.id}，已进待放置托盘）`);
      }
      continue;
    }

    // ------------------------------------------------------------------
    // 包含树调整（落点失配自动回托盘）
    // ------------------------------------------------------------------
    if (op.kind === "set_parent") {
      const childLookup = findLocationCandidates(doc, op.child);
      if (childLookup.ambiguous.length > 0) {
        rejected.push(rejection(op.child, "ambiguous-name", {
          whatHappened: `子地点「${op.child}」匹配到多个节点：${childLookup.ambiguous.map((i) => i.name).join("、")}。`,
          whyItMatters: "目标不唯一，无法安全变更所属层级。",
          suggestedAction: "传入子地点的精确名称或 ID 后重试。",
        }));
        continue;
      }
      const child = childLookup.exact;
      if (!child) {
        rejected.push(rejection(op.child, "unknown-location", {
          whatHappened: `地图中找不到子地点「${op.child}」。`,
          whyItMatters: "只能调整地图里已有地点的包含关系。",
          suggestedAction: `先创建地点「${op.child}」，或用 jingwei.read(scope="spatial") 核对现有地名。`,
        }));
        continue;
      }

      if (op.parent === null || op.parent.trim() === "") {
        const updated: WorldLocationNode = { ...child };
        delete updated.parentLocationId;
        const hadPlacement = updated.placement !== undefined;
        const fixed = clearPlacementIfInconsistent(updated, doc);
        setLocations(doc.locations.map((item) => (item.id === child.id ? fixed : item)));
        touchedLocationIds.add(child.id);
        applied.push(`解除「${child.name}」的父级归属${hadPlacement && !fixed.placement ? "（原落点已失效，回到待放置托盘）" : ""}`);
        continue;
      }

      const parentLookup = findLocationCandidates(doc, op.parent);
      if (parentLookup.ambiguous.length > 0) {
        rejected.push(rejection(op.parent, "ambiguous-name", {
          whatHappened: `父地点「${op.parent}」匹配到多个节点：${parentLookup.ambiguous.map((i) => i.name).join("、")}。`,
          whyItMatters: "无法确定应归属到哪一个上级地点。",
          suggestedAction: "传入父地点的精确名称或 ID 后重试。",
        }));
        continue;
      }
      const parent = parentLookup.exact;
      if (!parent) {
        rejected.push(rejection(op.parent, "unknown-location", {
          whatHappened: `地图中找不到父地点「${op.parent}」。`,
          whyItMatters: "不能把地点挂到不存在的上级节点上。",
          suggestedAction: `先创建父地点「${op.parent}」再设置包含关系。`,
        }));
        continue;
      }
      if (createsParentCycle(doc.locations, child.id, parent.id)) {
        rejected.push(rejection(child.name, "parent-cycle", {
          whatHappened: `将「${child.name}」挂到「${parent.name}」下会形成循环包含关系。`,
          whyItMatters: "成环会破坏子图钻取和跨层寻路。",
          suggestedAction: "确认上下级顺序后重新设置父节点。",
        }));
        continue;
      }

      const updated: WorldLocationNode = { ...child, parentLocationId: parent.id };
      const hadPlacement = updated.placement !== undefined;
      const fixed = clearPlacementIfInconsistent(updated, doc);
      setLocations(doc.locations.map((item) => (item.id === child.id ? fixed : item)));
      touchedLocationIds.add(child.id);
      applied.push(`设置「${child.name}」归属于「${parent.name}」${hadPlacement && !fixed.placement ? "（原落点与新父级不一致，已回到待放置托盘）" : ""}`);
      continue;
    }

    // ------------------------------------------------------------------
    // 路线/航线/通道/跃迁 upsert
    // ------------------------------------------------------------------
    if (op.kind === "upsert_route") {
      const r = op.route;
      if (!(typeof r.distance === "number" && Number.isFinite(r.distance) && r.distance > 0)) {
        rejected.push(rejection(`${r.from}→${r.to}`, "invalid-input", {
          whatHappened: `路线「${r.from} → ${r.to}」的距离无效（${String(r.distance)}）。`,
          whyItMatters: "空间寻路与跨章赶路耗时检测依赖正数里程。",
          suggestedAction: "传入大于 0 的距离数值（单位 km/li/AU/ly/day_walk）。",
        }));
        continue;
      }
      if (r.terrain === "jump") {
        const hasExplicitHours = r.travelHoursByMode !== undefined
          && Object.values(r.travelHoursByMode).some((hours) => typeof hours === "number" && hours > 0);
        if (!hasExplicitHours) {
          rejected.push(rejection(`${r.from}→${r.to}`, "invalid-input", {
            whatHappened: `跃迁路线「${r.from} → ${r.to}」没有登记显式耗时。`,
            whyItMatters: "跃迁没有默认速度：不写耗时寻路就无法使用这条航线，等于白登记。",
            suggestedAction: "在 travelHoursByMode 里登记耗时（小时），例如 { ship: 0.5 }。",
          }));
          continue;
        }
      }
      const fromLookup = findLocationCandidates(doc, r.from);
      const toLookup = findLocationCandidates(doc, r.to);
      if (fromLookup.ambiguous.length > 0 || toLookup.ambiguous.length > 0) {
        rejected.push(rejection(`${r.from}→${r.to}`, "ambiguous-name", {
          whatHappened: `路线端点存在同名歧义（起点匹配 ${fromLookup.ambiguous.length} 处，终点匹配 ${toLookup.ambiguous.length} 处）。`,
          whyItMatters: "端点不明确会连出错误的交通拓扑。",
          suggestedAction: "改用精确地点名称或 ID 后重试。",
        }));
        continue;
      }
      if (!fromLookup.exact || !toLookup.exact) {
        const missing = [!fromLookup.exact ? r.from : null, !toLookup.exact ? r.to : null].filter(Boolean).join("、");
        rejected.push(rejection(`${r.from}→${r.to}`, "unknown-location", {
          whatHappened: `路线端点尚不存在于地图中：${missing}。`,
          whyItMatters: "路网只能连接地图里已登记的地点节点。",
          suggestedAction: `先使用 mapAction="upsert_location" 补登「${missing}」，再连接路线。`,
        }));
        continue;
      }
      if (fromLookup.exact.id === toLookup.exact.id) {
        rejected.push(rejection(`${r.from}→${r.to}`, "invalid-input", {
          whatHappened: `路线的起点与终点都是「${fromLookup.exact.name}」。`,
          whyItMatters: "地点不能连向自己形成自环路线。",
          suggestedAction: "指定两个不同的地点作为路线端点。",
        }));
        continue;
      }

      const fromId = fromLookup.exact.id;
      const toId = toLookup.exact.id;
      const bidirectional = r.bidirectional ?? true;
      const existingEdge = doc.edges.find(
        (edge) =>
          (edge.fromLocationId === fromId && edge.toLocationId === toId)
          || (bidirectional && edge.bidirectional && edge.fromLocationId === toId && edge.toLocationId === fromId),
      );

      if (existingEdge?.pinned && !ctx.overridePinned) {
        rejected.push(rejection(`${fromLookup.exact.name}→${toLookup.exact.name}`, "author-locked-position", {
          whatHappened: `路线「${fromLookup.exact.name} ↔ ${toLookup.exact.name}」已被作者固定，AI 写入没有改动它的里程、地形与耗时。`,
          whyItMatters: "作者确认过的路线是行程描写的依据，自动改写会让已写章节的赶路时间对不上。",
          suggestedAction: "保留现有路线；确需修改时先征得作者同意，再携带 overridePinned=true 重新提交。",
        }));
        continue;
      }

      if (existingEdge) {
        const updatedEdge: WorldRouteEdge = {
          ...existingEdge,
          bidirectional,
          distance: r.distance,
          ...(r.distanceUnit ? { distanceUnit: r.distanceUnit } : {}),
          ...(r.travelHoursByMode ? { travelHoursByMode: { ...r.travelHoursByMode } } : {}),
          terrain: r.terrain ?? existingEdge.terrain,
          ...(r.label !== undefined ? { label: r.label.trim() || undefined } : {}),
          ...(r.validFromChapter !== undefined ? { validFromChapter: r.validFromChapter } : {}),
          ...(r.validUntilChapter !== undefined ? { validUntilChapter: r.validUntilChapter } : {}),
          provenance: existingEdge.provenance && existingEdge.provenance.source === "author"
            ? existingEdge.provenance
            : { ...aiProvenance },
        };
        if (updatedEdge.label === undefined) delete updatedEdge.label;
        doc = { ...doc, edges: doc.edges.map((item) => (item.id === existingEdge.id ? updatedEdge : item)) };
        applied.push(`更新路线「${fromLookup.exact.name} ↔ ${toLookup.exact.name}」（${r.distance}${r.distanceUnit ?? inputMap.scale.unit}）`);
      } else {
        const edgeId = stableId("edge", `${fromId}->${toId}:${r.label ?? ""}:${doc.edges.length}`);
        const createdEdge: WorldRouteEdge = {
          id: edgeId,
          fromLocationId: fromId,
          toLocationId: toId,
          bidirectional,
          distance: r.distance,
          ...(r.distanceUnit ? { distanceUnit: r.distanceUnit } : {}),
          ...(r.travelHoursByMode ? { travelHoursByMode: { ...r.travelHoursByMode } } : {}),
          terrain: r.terrain ?? "road",
          ...(r.label?.trim() ? { label: r.label.trim() } : {}),
          ...(r.validFromChapter !== undefined ? { validFromChapter: r.validFromChapter } : {}),
          ...(r.validUntilChapter !== undefined ? { validUntilChapter: r.validUntilChapter } : {}),
          provenance: { ...aiProvenance },
        };
        doc = { ...doc, edges: [...doc.edges, createdEdge] };
        applied.push(`新增待审路线「${fromLookup.exact.name} ↔ ${toLookup.exact.name}」（${r.distance}${r.distanceUnit ?? inputMap.scale.unit}）`);
      }
      continue;
    }

    // ------------------------------------------------------------------
    // 建图（叙述者直接生效；尺度图种绑定在入口处拒绝）
    // ------------------------------------------------------------------
    if (op.kind === "create_map") {
      const spec = op.map;
      const name = spec.name.trim();
      if (!name) {
        rejected.push(rejection("(空图名)", "invalid-input", {
          whatHappened: "试图建图，但图名称为空。",
          whyItMatters: "无名称的图无法在目录树与面包屑中识别。",
          suggestedAction: "提供非空的图名称（如「樊川区」「太阳系」）后重试。",
        }));
        continue;
      }
      if (!SCALE_TIERS.includes(spec.scaleTier) || !MAP_KINDS.includes(spec.kind)) {
        rejected.push(rejection(name, "invalid-input", {
          whatHappened: `尺度「${String(spec.scaleTier)}」或图种「${String(spec.kind)}」不是合法枚举值。`,
          whyItMatters: "图种与尺度必须在建图时从受支持的组合中选择。",
          suggestedAction: `尺度取 ${SCALE_TIERS.join("/")}；图种取 ${MAP_KINDS.join("/")}。`,
        }));
        continue;
      }
      const binding = checkKindAllowed(spec.scaleTier, spec.kind, spec.stack !== undefined);
      if (!binding.ok) {
        rejected.push(rejection(name, "kind-not-allowed", {
          whatHappened: binding.reason ?? "图种与尺度不匹配。",
          whyItMatters: "尺度决定可选图种是分层地图的核心约束：星球只能是球、星区只能是星图，乱绑会让坐标失去意义。",
          suggestedAction: "按尺度选允许列表里的图种；确实需要别的画法时走「重建这一层」。",
        }));
        continue;
      }
      const parentMapId = spec.parentMapId ?? doc.rootMapId;
      if (!getMapNodeById(doc, parentMapId)) {
        rejected.push(rejection(name, "map-not-found", {
          whatHappened: `父图「${parentMapId}」不存在。`,
          whyItMatters: "子图必须挂在一张在用的图上，悬空挂载会让钻入路径断裂。",
          suggestedAction: "先建父图，或改用现有图的 id。",
        }));
        continue;
      }
      if (spec.representsLocationId !== undefined && !doc.locations.some((loc) => loc.id === spec.representsLocationId)) {
        rejected.push(rejection(name, "unknown-location", {
          whatHappened: `这张图代表的地点「${spec.representsLocationId}」不存在。`,
          whyItMatters: "图代表的地点是父图上钻入框的锚点，必须指向真实地点。",
          suggestedAction: "先创建该地点，或不填 representsLocationId。",
        }));
        continue;
      }
      const newId = spec.id?.trim() || `map-${randomUUID().slice(0, 8)}`;
      if (doc.maps.some((m) => m.id === newId) || doc.archivedMaps.some((m) => m.id === newId)) {
        rejected.push(rejection(name, "invalid-input", {
          whatHappened: `地图 id「${newId}」已被占用。`,
          whyItMatters: "地图 id 是跨图引用的唯一锚点，重复会让撤销与寻路失去确定性。",
          suggestedAction: "换一个 id，或不传 id 让系统自动生成。",
        }));
        continue;
      }
      const node = {
        id: newId,
        name,
        parentMapId,
        ...(spec.representsLocationId !== undefined ? { representsLocationId: spec.representsLocationId } : {}),
        scaleTier: spec.scaleTier,
        kind: spec.kind,
        ...(spec.stack ? { stack: { ...spec.stack } } : {}),
        frame: spec.frame ?? defaultFrameForKind(spec.kind, spec.scaleTier),
        versions: [],
        provenance: { ...aiProvenance },
        createdAt: Date.now(),
      } as WorldMapDocument["maps"][number];
      // 默认不挂根之下时 parentMapId 处理：rootMapId 本身除外
      if (parentMapId === doc.rootMapId && newId !== doc.rootMapId) {
        node.parentMapId = parentMapId;
      }
      doc = { ...doc, maps: [...doc.maps, node] };
      touchedMapIds.add(newId);
      applied.push(`新建地图「${name}」（${newId}，${spec.scaleTier}/${spec.kind}）`);
      continue;
    }

    // ------------------------------------------------------------------
    // 在最顶层上方补一层（§3.4 审阅补充）
    // ------------------------------------------------------------------
    if (op.kind === "wrap_root_map") {
      const wrap = op.wrap;
      try {
        const nextDoc = wrapRootMapAbove(doc, {
          ...(wrap.id ? { id: wrap.id } : {}),
          name: wrap.name,
          scaleTier: wrap.scaleTier,
          kind: wrap.kind,
          ...(wrap.frame ? { frame: wrap.frame } : {}),
        });
        let finalDoc = nextDoc;
        if (wrap.oldRootRepresentsLocationId !== undefined) {
          if (!finalDoc.locations.some((loc) => loc.id === wrap.oldRootRepresentsLocationId)) {
            rejected.push(rejection(wrap.name, "unknown-location", {
              whatHappened: `原根图要代表的地点「${wrap.oldRootRepresentsLocationId}」不存在。`,
              whyItMatters: "上层图建好后，原根图通常代表其上的一个地点（如「地球」），该地点必须先存在。",
              suggestedAction: "先创建该地点再执行 wrap_root_map。",
            }));
            continue;
          }
          const oldRootId = doc.rootMapId;
          finalDoc = {
            ...finalDoc,
            maps: finalDoc.maps.map((m) =>
              m.id === oldRootId ? { ...m, representsLocationId: wrap.oldRootRepresentsLocationId } : m),
          };
        }
        const newRootId = finalDoc.rootMapId;
        doc = finalDoc;
        touchedMapIds.add(newRootId);
        applied.push(`在最顶层上方补一层「${wrap.name}」（新根图 ${newRootId}），原根图与全部落点原样保留`);
      } catch (error) {
        rejected.push(rejection(wrap.name, "invalid-input", {
          whatHappened: error instanceof Error ? error.message : String(error),
          whyItMatters: "补上层失败，地图结构未变。",
          suggestedAction: "检查尺度图种绑定与 id 冲突后重试。",
        }));
      }
      continue;
    }

    // ------------------------------------------------------------------
    // 落位 / 回托盘
    // ------------------------------------------------------------------
    if (op.kind === "place_location") {
      const place = op.place;
      const lookup = findLocationCandidates(doc, place.location);
      if (lookup.ambiguous.length > 0) {
        rejected.push(rejection(place.location, "ambiguous-name", {
          whatHappened: `地点「${place.location}」匹配到多个节点：${lookup.ambiguous.map((i) => i.name).join("、")}。`,
          whyItMatters: "目标不唯一，无法安全落位。",
          suggestedAction: "传入地点的精确名称或 ID 后重试。",
        }));
        continue;
      }
      const location = lookup.exact;
      if (!location) {
        rejected.push(rejection(place.location, "unknown-location", {
          whatHappened: `地图中找不到地点「${place.location}」。`,
          whyItMatters: "只能给已登记的地点落位。",
          suggestedAction: "先用 upsert_location 创建该地点。",
        }));
        continue;
      }

      if (location.pinned && location.placement && !ctx.overridePinned) {
        rejected.push(rejection(location.name, "author-locked-position", {
          whatHappened: `「${location.name}」的位置是作者在画布上亲手摆放的（已固定），AI 写入没有改动它的坐标。`,
          whyItMatters: "作者手工摆放的位置往往对应正文里的方位描写，自动改坐标会冲掉作者的安排。",
          suggestedAction: "保留现有位置；确需移动时先征得作者同意，再携带 overridePinned=true 重新提交。",
        }));
        continue;
      }

      if (place.toTray === true || (!place.mapId && !place.pos)) {
        if (!location.placement) {
          applied.push(`「${location.name}」本就在待放置托盘，无需调整`);
          continue;
        }
        setLocations(doc.locations.map((item) => (item.id === location.id ? { ...item, placement: undefined } : item)));
        touchedLocationIds.add(location.id);
        applied.push(`已将「${location.name}」放回待放置托盘`);
        continue;
      }

      if (!place.mapId || !place.pos || typeof place.pos !== "object") {
        rejected.push(rejection(location.name, "invalid-input", {
          whatHappened: "落位必须同时给出 mapId 与 pos（或显式 toTray=true 放回托盘）。",
          whyItMatters: "v2 里坐标只在所属那张图内有意义：只有坐标没有图，或只有图没有坐标，都不是有效落点。",
          suggestedAction: "传入 { mapId, pos }；2D 图 pos 是 { u, v }（0–1），星球是 { lat, lon }，星图是 { x, y, z }。",
        }));
        continue;
      }

      const targetMap = findMapByRef(doc, place.mapId);
      if (!targetMap) {
        rejected.push(rejection(location.name, "map-not-found", {
          whatHappened: `找不到地图「${place.mapId}」。`,
          whyItMatters: "落点必须落在一张在用的图上。",
          suggestedAction: "用 jingwei.read(scope=\"spatial\") 查看现有地图 id，或先 create_map。",
        }));
        continue;
      }

      if ((targetMap.representsLocationId ?? undefined) !== (location.parentLocationId ?? undefined)) {
        rejected.push(rejection(location.name, "placement-parent-mismatch", {
          whatHappened: `「${location.name}」的父地点是「${location.parentLocationId ?? "无"}」，但图「${targetMap.name}」代表的地点是「${targetMap.representsLocationId ?? "无"}」，二者不一致。`,
          whyItMatters: "落点所在图必须与地点包含树一致，否则钻入路径与寻路层级会对不上（这是 v2 的入口校验约束）。",
          suggestedAction: `先用 set_parent 把「${location.name}」挂到正确父级，或改落到代表其父级的图。`,
        }));
        continue;
      }

      const geographic = !!targetMap.geoRegistration || targetMap.frame.kind === "planet";
      const source = place.source ?? (geographic ? "inferred" : undefined);
      const reference = typeof place.reference === "string" ? place.reference.trim() : "";
      if ((source !== undefined && !["cbdb", "web", "inferred"].includes(source)) || reference.length > 400
        || (source === "web" && !/^https?:\/\/[^\s/]+/i.test(reference))
        || (source === "cbdb" && (!reference || !("lat" in place.pos)))) {
        rejected.push(rejection(location.name, "invalid-pos", {
          whatHappened: "落位来源或依据无效。", whyItMatters: "作者需要区分已查证和推断坐标。",
          suggestedAction: "资料库传原始经纬度及 reference，联网传页面 URL；推断用 inferred。",
        }));
        continue;
      }
      const pos = targetMap.geoRegistration && "lat" in place.pos
        ? earthToPlane(targetMap.geoRegistration, [place.pos.lon, place.pos.lat]) : place.pos;
      if (!pos || familyOfPos(pos) !== familyOfKind(targetMap.kind)) {
        rejected.push(rejection(location.name, "invalid-pos", {
          whatHappened: pos ? `坐标形状与图「${targetMap.name}」的图种不匹配：2D 图用 { u, v }（0–1），星球或地理配准图可用 { lat, lon }，星图用 { x, y, z }。` : `经纬度超出「${targetMap.name}」的配准范围。`,
          whyItMatters: "坐标只在所属那张图的坐标系里有意义，形状错了落点就没有任何解释力。",
          suggestedAction: `按 ${targetMap.kind} 的坐标系重传 pos。`,
        }));
        continue;
      }

      const placement = { mapId: targetMap.id, pos, ...(source ? { source } : {}), ...(reference && source ? { reference } : {}) };
      setLocations(doc.locations.map((item) => item.id === location.id ? { ...item, placement } : item));
      touchedLocationIds.add(location.id);
      touchedMapIds.add(targetMap.id);
      applied.push(`已将「${location.name}」落位到「${targetMap.name}」`);
      continue;
    }

    // ------------------------------------------------------------------
    // 航程登记
    // ------------------------------------------------------------------
    if (op.kind === "upsert_voyage") {
      const voyageInput = op.voyage;
      const endpointIds = [voyageInput.fromLocationId, voyageInput.toLocationId];
      const missing = endpointIds.filter((id) => !doc.locations.some((loc) => loc.id === id));
      if (missing.length > 0) {
        rejected.push(rejection(voyageInput.name ?? voyageInput.id ?? "(航程)", "unknown-location", {
          whatHappened: `航程端点不存在：${missing.join("、")}。`,
          whyItMatters: "航程连接的是地图上的真实地点（星球/站点），悬空端点无法参与航程检查与轨迹回放。",
          suggestedAction: "先创建端点地点（飞船本身也可以用 isVehicle 登记为地点）。",
        }));
        continue;
      }
      if (!Number.isInteger(voyageInput.departChapter) || voyageInput.departChapter < 1) {
        rejected.push(rejection(voyageInput.name ?? "(航程)", "invalid-input", {
          whatHappened: `出发章「${String(voyageInput.departChapter)}」不是正整数。`,
          whyItMatters: "航程检查靠章节号对齐剧情时间轴。",
          suggestedAction: "传入正整数章节号。",
        }));
        continue;
      }
      const existingVoyage = voyageInput.id ? doc.voyages.find((v) => v.id === voyageInput.id) : undefined;
      const voyage: Voyage = {
        id: voyageInput.id?.trim() || `voy-${randomUUID().slice(0, 8)}`,
        ...(voyageInput.name?.trim() ? { name: voyageInput.name.trim() } : {}),
        ...(voyageInput.vesselLocationId ? { vesselLocationId: voyageInput.vesselLocationId } : {}),
        passengers: [...(voyageInput.passengers ?? existingVoyage?.passengers ?? [])],
        fromLocationId: voyageInput.fromLocationId,
        toLocationId: voyageInput.toLocationId,
        departChapter: voyageInput.departChapter,
        ...(voyageInput.arriveChapter !== undefined ? { arriveChapter: voyageInput.arriveChapter } : {}),
        ...(voyageInput.departStoryHours !== undefined ? { departStoryHours: voyageInput.departStoryHours } : {}),
        ...(voyageInput.durationHours !== undefined ? { durationHours: voyageInput.durationHours } : {}),
        legs: existingVoyage?.legs ?? [],
        provenance: existingVoyage?.provenance ?? { ...aiProvenance },
      };
      doc = {
        ...doc,
        voyages: existingVoyage
          ? doc.voyages.map((v) => (v.id === existingVoyage.id ? voyage : v))
          : [...doc.voyages, voyage],
      };
      applied.push(`${existingVoyage ? "更新" : "登记"}航程「${voyage.name ?? voyage.id}」（${voyageInput.fromLocationId} → ${voyageInput.toLocationId}）`);
      continue;
    }

    // ------------------------------------------------------------------
    // 舞台卡登记（默认 candidate；显式 confirmed 亦可——叙述者直接生效）
    // ------------------------------------------------------------------
    if (op.kind === "upsert_stage") {
      const stageInput = op.stage;
      const name = stageInput.name.trim();
      if (!name || !Number.isInteger(stageInput.chapterRange.from) || stageInput.chapterRange.from < 1) {
        rejected.push(rejection(name || "(空舞台名)", "invalid-input", {
          whatHappened: "舞台卡必须提供名称与正整数的 chapterRange.from。",
          whyItMatters: "舞台卡的章节范围是写前注入与换图体检的锚点。",
          suggestedAction: "补齐 name 与 chapterRange.from 后重试。",
        }));
        continue;
      }
      const mapIds = (stageInput.mapIds ?? []).filter((id) => typeof id === "string" && id.trim());
      const missingMaps = mapIds.filter((id) => !doc.maps.some((m) => m.id === id) && !doc.archivedMaps.some((m) => m.id === id));
      if (missingMaps.length > 0) {
        rejected.push(rejection(name, "map-not-found", {
          whatHappened: `舞台卡引用的地图不存在：${missingMaps.join("、")}。`,
          whyItMatters: "舞台卡与地图的关联决定写前注入该提示哪些硬约束。",
          suggestedAction: "先 create_map 建图，或修正 mapIds。",
        }));
        continue;
      }
      const existingStage = stageInput.id ? doc.stages.find((s) => s.id === stageInput.id) : undefined;
      if (existingStage?.authorLocked) {
        rejected.push(rejection(existingStage.name, "author-locked-stage", {
          whatHappened: `舞台卡「${existingStage.name}」（${existingStage.id}）已被作者手工修改并锁定，AI 写入已跳过，未覆盖作者设定。`,
          whyItMatters: "作者手改过的舞台卡受保护，避免 AI 自动更新冲掉作者的剧情安排。",
          suggestedAction: "保留现有舞台卡；如需补充新舞台请新建一张舞台卡，或由作者在舞台检查器里手动调整。",
        }));
        continue;
      }
      const stage: StageCard = {
        id: stageInput.id?.trim() || `stage-${randomUUID().slice(0, 8)}`,
        name,
        status: stageInput.status ?? existingStage?.status ?? "confirmed",
        source: stageInput.source ?? existingStage?.source ?? "author",
        mapIds: mapIds.length > 0 ? [...mapIds] : (existingStage?.mapIds ?? []),
        role: existingStage?.role ?? "main",
        ...(existingStage?.hubStageId ? { hubStageId: existingStage.hubStageId } : {}),
        chapterRange: {
          from: stageInput.chapterRange.from,
          ...(stageInput.chapterRange.to !== undefined ? { to: stageInput.chapterRange.to } : {}),
        },
        ...(stageInput.protagonistStage?.trim() ? { protagonistStage: stageInput.protagonistStage.trim() } : {}),
        ...(stageInput.powerRange ? { powerRange: { ...stageInput.powerRange } } : {}),
        factions: existingStage?.factions ?? [],
        resources: stageInput.resources ? [...stageInput.resources] : (existingStage?.resources ?? []),
        ...(stageInput.upgradePath?.trim() ? { upgradePath: stageInput.upgradePath.trim() } : {}),
        rivals: existingStage?.rivals ?? [],
        ...(existingStage?.gear ? { gear: existingStage.gear } : {}),
        coreEvents: stageInput.coreEvents ? [...stageInput.coreEvents] : (existingStage?.coreEvents ?? []),
        ...(stageInput.returnHook?.trim() ? { returnHook: stageInput.returnHook.trim() } : {}),
        evidenceChapters: existingStage?.evidenceChapters ?? [],
        provenance: existingStage?.provenance ?? { ...aiProvenance },
      };
      doc = {
        ...doc,
        stages: existingStage
          ? doc.stages.map((s) => (s.id === existingStage.id ? stage : s))
          : [...doc.stages, stage],
      };
      applied.push(`${existingStage ? "更新" : "登记"}舞台卡「${name}」（${stage.status}，第 ${stage.chapterRange.from}${stage.chapterRange.to !== undefined ? `–${stage.chapterRange.to}` : ""} 章）`);
      continue;
    }

    // ------------------------------------------------------------------
    // 重建这一层（§3.5：直接生效，旧图进归档，可一步撤销）
    // ------------------------------------------------------------------
    if (op.kind === "rebuild_layer") {
      const rebuild = op.rebuild;
      const target = findMapByRef(doc, rebuild.mapId);
      if (!target) {
        rejected.push(rejection(rebuild.mapId, "map-not-found", {
          whatHappened: `找不到要重建的地图「${rebuild.mapId}」。`,
          whyItMatters: "重建只能针对在用地图。",
          suggestedAction: "用 jingwei.read(scope=\"spatial\") 查看现有地图 id。",
        }));
        continue;
      }
      try {
        const options: RebuildMapLayerOptions = {
          ...(rebuild.scaleTier ? { scaleTier: rebuild.scaleTier } : {}),
          ...(rebuild.name ? { name: rebuild.name } : {}),
          ...(rebuild.frame ? { frame: rebuild.frame } : {}),
          ...(rebuild.aspectMode ? { aspectMode: rebuild.aspectMode } : {}),
        };
        const result = rebuildMapLayer(doc, target.id, rebuild.kind, options);
        doc = result.doc;
        touchedMapIds.add(result.newMapId);
        applied.push(
          `重建「${target.name}」为 ${rebuild.kind}（新图 ${result.newMapId}）：${result.migratedPlacements} 个落点已换算，${result.trayPlacements} 个回托盘，旧图已归档可撤销`,
        );
      } catch (error) {
        rejected.push(rejection(target.name, "invalid-input", {
          whatHappened: error instanceof Error ? error.message : String(error),
          whyItMatters: "重建失败，地图结构未变。",
          suggestedAction: "检查尺度图种绑定后重试。",
        }));
      }
      continue;
    }
  }

  return {
    map: doc,
    applied,
    rejected,
    touchedLocationIds: [...touchedLocationIds],
    touchedMapIds: [...touchedMapIds],
  };
}
