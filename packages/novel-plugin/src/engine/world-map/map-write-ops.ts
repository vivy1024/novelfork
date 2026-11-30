import { createHash } from "node:crypto";

import type { DiagnosticExplanation } from "../../handlers/diagnostic-explanation.js";
import { frameToGeo, geoToCanvas, geoToFrame } from "./earth-data.js";
import { resolveLocationForObject } from "./spatial-memory-sync.js";
import {
  createDefaultWorldMapBasemap,
  type MapProvenance,
  type WorldLocationGeo,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldMapDocument,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "./types.js";

export interface RelativePoint {
  readonly x: number;
  readonly y: number;
}

export interface MapLocationUpsertInput {
  readonly id?: string;
  readonly name: string;
  readonly kind?: WorldLocationKind;
  readonly parent?: string | null;
  readonly geo?: WorldLocationGeo;
  readonly rel?: RelativePoint;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly jingweiEntryId?: string;
  readonly createJingweiEntry?: boolean;
}

export interface MapRouteUpsertInput {
  readonly from: string;
  readonly to: string;
  readonly terrain?: WorldRouteTerrain;
  readonly distance: number;
  readonly distanceUnit?: "km" | "li";
  readonly bidirectional?: boolean;
  readonly validFromChapter?: number;
  readonly validUntilChapter?: number;
  readonly label?: string;
}

export type MapWriteOp =
  | { readonly kind: "upsert_location"; readonly location: MapLocationUpsertInput }
  | { readonly kind: "upsert_route"; readonly route: MapRouteUpsertInput }
  | { readonly kind: "set_parent"; readonly child: string; readonly parent: string | null };

export type MapWriteRejectionCode =
  | "author-locked-position"
  | "jingwei-owned-name"
  | "ambiguous-name"
  | "parent-cycle"
  | "unknown-location"
  | "invalid-input";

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
}

const DEFAULT_SUBMAP_FRAME = { width: 1_000, height: 700 } as const;

function stableId(prefix: string, seed: string): string {
  return `${prefix}_${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 10)}`;
}

function isAuthorLocked(provenance: MapProvenance | undefined): boolean {
  return provenance === undefined || provenance.source === "author";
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

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function hashPlacement(name: string, parentNode: WorldLocationNode | undefined, frameWidth: number, frameHeight: number): { x: number; y: number } {
  const digest = createHash("sha256").update(name, "utf8").digest();
  const angle = ((digest[0]! / 255) * Math.PI * 2);
  const radius = 90 + (digest[1]! / 255) * 140;
  if (parentNode && !parentNode.parentLocationId) {
    // 挂在顶层父节点下、未传坐标时落在子图默认画幅中心附近
    const cx = frameWidth * 0.5;
    const cy = frameHeight * 0.5;
    return {
      x: Math.round(Math.max(40, Math.min(frameWidth - 40, cx + Math.cos(angle) * radius))),
      y: Math.round(Math.max(40, Math.min(frameHeight - 40, cy + Math.sin(angle) * radius))),
    };
  }
  // 顶层无坐标：落在东亚/中原陆地中心区附近（避免飘到北极圈或四角）
  const baseX = frameWidth * 0.72;
  const baseY = frameHeight * 0.34;
  return {
    x: Math.round(Math.max(80, Math.min(frameWidth - 80, baseX + Math.cos(angle) * radius * 0.8))),
    y: Math.round(Math.max(80, Math.min(frameHeight - 80, baseY + Math.sin(angle) * radius * 0.6))),
  };
}

function frameDimensionsForParent(map: WorldMapDocument, parentId: string | undefined): { width: number; height: number } {
  if (parentId) {
    const parent = map.locations.find((loc) => loc.id === parentId);
    if (parent?.submap) {
      return { width: parent.submap.frameWidth, height: parent.submap.frameHeight };
    }
    return DEFAULT_SUBMAP_FRAME;
  }
  const basemap = map.basemap ?? createDefaultWorldMapBasemap();
  return { width: basemap.worldWidth, height: basemap.worldHeight };
}

/**
 * 纯函数：把 AI 空间写操作安全地应用到 WorldMapDocument 上。
 * 严格遵守坐标保护、经纬改名保护、环检测、同名歧义拒绝与待审 provenance 标记。
 */
export function applyMapWriteOps(
  inputMap: WorldMapDocument,
  ops: readonly MapWriteOp[],
  ctx: { readonly toolUseId?: string; readonly reason: string },
): ApplyMapWriteResult {
  let locations = inputMap.locations.map((loc) => ({ ...loc }));
  let edges = inputMap.edges.map((edge) => ({ ...edge }));
  const applied: string[] = [];
  const rejected: MapWriteRejection[] = [];
  const touchedLocationIds = new Set<string>();

  const snapshotDoc = (): WorldMapDocument => ({ ...inputMap, locations, edges });

  for (const op of ops) {
    if (op.kind === "upsert_location") {
      const locInput = op.location;
      const name = locInput.name.trim();
      if (!name) {
        rejected.push({
          target: "(空地点名)",
          code: "invalid-input",
          explanation: {
            whatHappened: "试图写入地点，但地点名称为空。",
            whyItMatters: "无名称地点无法在地图与叙事记忆中被引用。",
            suggestedAction: "提供非空的地点名称（如「青云城」）后重试。",
          },
        });
        continue;
      }

      const currentDoc = snapshotDoc();
      // 优先按 id 定位，其次按名称去重
      let existing: WorldLocationNode | undefined;
      if (locInput.id?.trim()) {
        existing = locations.find((item) => item.id === locInput.id!.trim());
      }
      if (!existing) {
        const lookup = findLocationCandidates(currentDoc, name);
        if (lookup.ambiguous.length > 0) {
          rejected.push({
            target: name,
            code: "ambiguous-name",
            explanation: {
              whatHappened: `名称「${name}」同时模糊匹配到多个已有地点：${lookup.ambiguous.map((item) => item.name).join("、")}。`,
              whyItMatters: "盲目合并会把不同地点的坐标与属性混在一起，破坏空间拓扑。",
              suggestedAction: "改用精确完整的地名或先读取 jingwei.read(scope=\"spatial\") 获取准确地点 ID 后重试。",
            },
          });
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
          const parentLookup = findLocationCandidates(currentDoc, locInput.parent);
          if (parentLookup.ambiguous.length > 0) {
            rejected.push({
              target: name,
              code: "ambiguous-name",
              explanation: {
                whatHappened: `父地点「${locInput.parent}」同时匹配到多个地点：${parentLookup.ambiguous.map((item) => item.name).join("、")}。`,
                whyItMatters: "无法确定应将「" + name + "」挂入哪张子图。",
                suggestedAction: "传入父地点的精确名称或 ID 后重试。",
              },
            });
            continue;
          }
          if (!parentLookup.exact) {
            rejected.push({
              target: name,
              code: "unknown-location",
              explanation: {
                whatHappened: `指定的父地点「${locInput.parent}」尚不存在于世界地图中。`,
                whyItMatters: "父子地点必须指向地图里已有节点，否则会形成悬空层级。",
                suggestedAction: `先创建父地点「${locInput.parent}」，再将「${name}」设为它的子地点。`,
              },
            });
            continue;
          }
          resolvedParentId = parentLookup.exact.id;
        }
      }

      if (existing) {
        // 已绑经纬的节点禁止地图工具改名
        if (existing.jingweiEntryId && existing.name !== name) {
          rejected.push({
            target: existing.name,
            code: "jingwei-owned-name",
            explanation: {
              whatHappened: `地点「${existing.name}」已绑定经纬条目（${existing.jingweiEntryId}），地图工具不能将其改名为「${name}」。`,
              whyItMatters: "已绑定经纬的地点名称以经纬为唯一权威源，地图侧单方改名会造成双源分裂。",
              suggestedAction: `请使用 jingwei.write 修改条目 ${existing.jingweiEntryId} 的标题，地图投影会自动同步新名称。`,
            },
          });
          continue;
        }

        // 检查父子成环
        if (resolvedParentId && createsParentCycle(locations, existing.id, resolvedParentId)) {
          rejected.push({
            target: existing.name,
            code: "parent-cycle",
            explanation: {
              whatHappened: `将「${existing.name}」设为「${locInput.parent}」的子地点会形成循环包含关系。`,
              whyItMatters: "地点包含树必须是有向无环树，成环会导致子图钻取与在场继承死循环。",
              suggestedAction: "检查两地的上下级关系，选择真正的上级地点作为父节点。",
            },
          });
          continue;
        }

        const wantsMove = locInput.geo !== undefined || locInput.rel !== undefined;
        if (wantsMove && isAuthorLocked(existing.provenance)) {
          rejected.push({
            target: existing.name,
            code: "author-locked-position",
            explanation: {
              whatHappened: `地点「${existing.name}」的坐标已由作者手动确认或锁定，AI 工具无权移动它的位置。`,
              whyItMatters: "保护作者精心摆放的地理布局不被 AI 静默改乱，避免与手绘地形和既定方位冲突。",
              suggestedAction: "如需补充简介或标签，请去掉 geo/rel 参数再调用；若确实需要改坐标，请由作者在世界地图中手动拖动。",
            },
          });
          continue;
        }

        const targetParentId = resolvedParentId === undefined
          ? existing.parentLocationId
          : (resolvedParentId ?? undefined);
        const parentNodeForMove = targetParentId ? locations.find((item) => item.id === targetParentId) : undefined;
        const frame = frameDimensionsForParent(currentDoc, targetParentId);
        let nextX = existing.x;
        let nextY = existing.y;
        let nextGeo = existing.geo;
        let nextRelativePin = existing.relativePin;
        let nextProvenance: MapProvenance | undefined = existing.provenance;

        if (wantsMove) {
          if (locInput.geo) {
            const pt = parentNodeForMove?.submap?.geoBounds
              ? geoToFrame(locInput.geo, parentNodeForMove.submap.geoBounds, frame)
              : geoToCanvas(locInput.geo, frame.width, frame.height);
            nextX = pt.x;
            nextY = pt.y;
            nextGeo = locInput.geo;
          } else if (locInput.rel) {
            const rx = clamp01(locInput.rel.x);
            const ry = clamp01(locInput.rel.y);
            nextX = rx * frame.width;
            nextY = ry * frame.height;
            if (parentNodeForMove?.submap?.geoBounds) {
              nextGeo = frameToGeo({ x: nextX, y: nextY }, parentNodeForMove.submap.geoBounds, frame);
            } else {
              nextRelativePin = { x: rx, y: ry };
            }
          }
          nextProvenance = {
            source: "ai",
            status: "needs-review",
            ...(ctx.toolUseId ? { toolUseId: ctx.toolUseId } : {}),
            reason: ctx.reason,
          };
        }

        const updated: WorldLocationNode = {
          ...existing,
          ...(locInput.kind ? { kind: locInput.kind } : {}),
          x: nextX,
          y: nextY,
          ...(nextGeo ? { geo: nextGeo } : {}),
          ...(nextRelativePin ? { relativePin: nextRelativePin } : {}),
          ...(resolvedParentId === null
            ? { parentLocationId: undefined }
            : resolvedParentId !== undefined
              ? { parentLocationId: resolvedParentId }
              : {}),
          ...(locInput.summary !== undefined ? { summary: locInput.summary.trim() || undefined } : {}),
          ...(locInput.tags !== undefined ? { tags: [...new Set(locInput.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
          ...(locInput.jingweiEntryId && !existing.jingweiEntryId ? { jingweiEntryId: locInput.jingweiEntryId } : {}),
          ...(nextProvenance ? { provenance: nextProvenance } : {}),
        };
        if (updated.parentLocationId === undefined) delete updated.parentLocationId;
        if (updated.summary === undefined) delete updated.summary;
        locations = locations.map((item) => (item.id === existing!.id ? updated : item));
        touchedLocationIds.add(updated.id);
        applied.push(`更新地点「${updated.name}」（${updated.id}）`);
      } else {
        // 新增地点
        const targetParentId = resolvedParentId ?? undefined;
        const parentNode = targetParentId ? locations.find((item) => item.id === targetParentId) : undefined;
        const frame = frameDimensionsForParent(currentDoc, targetParentId);
        let x: number;
        let y: number;
        let geo: WorldLocationGeo | undefined;
        let relativePin: { x: number; y: number } | undefined;
        let source: "ai" | "layout" = "ai";

        if (locInput.geo) {
          const pt = parentNode?.submap?.geoBounds
            ? geoToFrame(locInput.geo, parentNode.submap.geoBounds, frame)
            : geoToCanvas(locInput.geo, frame.width, frame.height);
          x = pt.x;
          y = pt.y;
          geo = locInput.geo;
        } else if (locInput.rel) {
          const rx = clamp01(locInput.rel.x);
          const ry = clamp01(locInput.rel.y);
          x = rx * frame.width;
          y = ry * frame.height;
          if (parentNode?.submap?.geoBounds) {
            geo = frameToGeo({ x, y }, parentNode.submap.geoBounds, frame);
          } else {
            relativePin = { x: rx, y: ry };
          }
        } else {
          const pt = hashPlacement(name, parentNode, frame.width, frame.height);
          x = pt.x;
          y = pt.y;
          source = "layout";
        }

        let newId = locInput.id?.trim() || stableId("loc", `${targetParentId ?? "root"}:${name}`);
        let suffix = 2;
        while (locations.some((item) => item.id === newId)) {
          newId = `${stableId("loc", `${targetParentId ?? "root"}:${name}`)}_${suffix++}`;
        }

        const created: WorldLocationNode = {
          id: newId,
          name,
          kind: locInput.kind ?? "city",
          x,
          y,
          ...(geo ? { geo } : {}),
          ...(relativePin ? { relativePin } : {}),
          ...(targetParentId ? { parentLocationId: targetParentId } : {}),
          ...(locInput.jingweiEntryId ? { jingweiEntryId: locInput.jingweiEntryId } : {}),
          ...(locInput.summary?.trim() ? { summary: locInput.summary.trim() } : {}),
          ...(locInput.tags?.length ? { tags: [...new Set(locInput.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
          provenance: {
            source,
            status: "needs-review",
            ...(ctx.toolUseId ? { toolUseId: ctx.toolUseId } : {}),
            reason: ctx.reason,
          },
        };
        locations = [...locations, created];
        touchedLocationIds.add(created.id);
        applied.push(`新增待审地点「${created.name}」（${created.id}）`);
      }
      continue;
    }

    if (op.kind === "set_parent") {
      const currentDoc = snapshotDoc();
      const childLookup = findLocationCandidates(currentDoc, op.child);
      if (childLookup.ambiguous.length > 0) {
        rejected.push({
          target: op.child,
          code: "ambiguous-name",
          explanation: {
            whatHappened: `子地点「${op.child}」匹配到多个节点：${childLookup.ambiguous.map((i) => i.name).join("、")}。`,
            whyItMatters: "目标不唯一，无法安全变更所属层级。",
            suggestedAction: "传入子地点的精确名称或 ID 后重试。",
          },
        });
        continue;
      }
      const child = childLookup.exact;
      if (!child) {
        rejected.push({
          target: op.child,
          code: "unknown-location",
          explanation: {
            whatHappened: `地图中找不到子地点「${op.child}」。`,
            whyItMatters: "只能调整地图里已有地点的包含关系。",
            suggestedAction: `先创建地点「${op.child}」，或用 jingwei.read(scope="spatial") 核对现有地名。`,
          },
        });
        continue;
      }

      if (op.parent === null || op.parent.trim() === "") {
        const updated: WorldLocationNode = { ...child };
        delete updated.parentLocationId;
        locations = locations.map((item) => (item.id === child.id ? updated : item));
        touchedLocationIds.add(child.id);
        applied.push(`解除「${child.name}」的父级归属`);
        continue;
      }

      const parentLookup = findLocationCandidates(currentDoc, op.parent);
      if (parentLookup.ambiguous.length > 0) {
        rejected.push({
          target: op.parent,
          code: "ambiguous-name",
          explanation: {
            whatHappened: `父地点「${op.parent}」匹配到多个节点：${parentLookup.ambiguous.map((i) => i.name).join("、")}。`,
            whyItMatters: "无法确定应归属到哪一个上级地点。",
            suggestedAction: "传入父地点的精确名称或 ID 后重试。",
          },
        });
        continue;
      }
      const parent = parentLookup.exact;
      if (!parent) {
        rejected.push({
          target: op.parent,
          code: "unknown-location",
          explanation: {
            whatHappened: `地图中找不到父地点「${op.parent}」。`,
            whyItMatters: "不能把地点挂到不存在的上级节点上。",
            suggestedAction: `先创建父地点「${op.parent}」再设置包含关系。`,
          },
        });
        continue;
      }
      if (createsParentCycle(locations, child.id, parent.id)) {
        rejected.push({
          target: child.name,
          code: "parent-cycle",
          explanation: {
            whatHappened: `将「${child.name}」挂到「${parent.name}」下会形成循环包含关系。`,
            whyItMatters: "成环会破坏子图钻取和跨层寻路。",
            suggestedAction: "确认上下级顺序后重新设置父节点。",
          },
        });
        continue;
      }

      locations = locations.map((item) => (item.id === child.id ? { ...item, parentLocationId: parent.id } : item));
      touchedLocationIds.add(child.id);
      applied.push(`设置「${child.name}」归属于「${parent.name}」`);
      continue;
    }

    if (op.kind === "upsert_route") {
      const r = op.route;
      if (!(typeof r.distance === "number" && Number.isFinite(r.distance) && r.distance > 0)) {
        rejected.push({
          target: `${r.from}→${r.to}`,
          code: "invalid-input",
          explanation: {
            whatHappened: `路线「${r.from} → ${r.to}」的距离无效（${String(r.distance)}）。`,
            whyItMatters: "空间寻路与跨章赶路耗时检测依赖正数里程。",
            suggestedAction: "传入大于 0 的距离数值（单位 km 或 li）。",
          },
        });
        continue;
      }
      const currentDoc = snapshotDoc();
      const fromLookup = findLocationCandidates(currentDoc, r.from);
      const toLookup = findLocationCandidates(currentDoc, r.to);
      if (fromLookup.ambiguous.length > 0 || toLookup.ambiguous.length > 0) {
        rejected.push({
          target: `${r.from}→${r.to}`,
          code: "ambiguous-name",
          explanation: {
            whatHappened: `路线端点存在同名歧义（起点匹配 ${fromLookup.ambiguous.length} 处，终点匹配 ${toLookup.ambiguous.length} 处）。`,
            whyItMatters: "端点不明确会连出错误的交通拓扑。",
            suggestedAction: "改用精确地点名称或 ID 后重试。",
          },
        });
        continue;
      }
      if (!fromLookup.exact || !toLookup.exact) {
        const missing = [!fromLookup.exact ? r.from : null, !toLookup.exact ? r.to : null].filter(Boolean).join("、");
        rejected.push({
          target: `${r.from}→${r.to}`,
          code: "unknown-location",
          explanation: {
            whatHappened: `路线端点尚不存在于地图中：${missing}。`,
            whyItMatters: "路网只能连接地图里已登记的地点节点。",
            suggestedAction: `先使用 mapAction="upsert_location" 补登「${missing}」，再连接路线。`,
          },
        });
        continue;
      }
      if (fromLookup.exact.id === toLookup.exact.id) {
        rejected.push({
          target: `${r.from}→${r.to}`,
          code: "invalid-input",
          explanation: {
            whatHappened: `路线的起点与终点都是「${fromLookup.exact.name}」。`,
            whyItMatters: "地点不能连向自己形成自环路线。",
            suggestedAction: "指定两个不同的地点作为路线端点。",
          },
        });
        continue;
      }

      const fromId = fromLookup.exact.id;
      const toId = toLookup.exact.id;
      const bidirectional = r.bidirectional ?? true;
      const existingEdge = edges.find(
        (edge) =>
          (edge.fromLocationId === fromId && edge.toLocationId === toId)
          || (bidirectional && edge.bidirectional && edge.fromLocationId === toId && edge.toLocationId === fromId),
      );
      const provenance: MapProvenance = {
        source: "ai",
        status: "needs-review",
        ...(ctx.toolUseId ? { toolUseId: ctx.toolUseId } : {}),
        reason: ctx.reason,
      };

      if (existingEdge) {
        const updatedEdge: WorldRouteEdge = {
          ...existingEdge,
          bidirectional,
          distance: r.distance,
          ...(r.distanceUnit ? { distanceUnit: r.distanceUnit } : {}),
          terrain: r.terrain ?? existingEdge.terrain,
          ...(r.label !== undefined ? { label: r.label.trim() || undefined } : {}),
          ...(r.validFromChapter !== undefined ? { validFromChapter: r.validFromChapter } : {}),
          ...(r.validUntilChapter !== undefined ? { validUntilChapter: r.validUntilChapter } : {}),
          provenance: existingEdge.provenance && existingEdge.provenance.source === "author"
            ? existingEdge.provenance
            : provenance,
        };
        if (updatedEdge.label === undefined) delete updatedEdge.label;
        edges = edges.map((item) => (item.id === existingEdge.id ? updatedEdge : item));
        applied.push(`更新路线「${fromLookup.exact.name} ↔ ${toLookup.exact.name}」（${r.distance}${r.distanceUnit ?? inputMap.scale.unit}）`);
      } else {
        const edgeId = stableId("edge", `${fromId}->${toId}:${r.label ?? ""}:${edges.length}`);
        const createdEdge: WorldRouteEdge = {
          id: edgeId,
          fromLocationId: fromId,
          toLocationId: toId,
          bidirectional,
          distance: r.distance,
          ...(r.distanceUnit ? { distanceUnit: r.distanceUnit } : {}),
          terrain: r.terrain ?? "road",
          ...(r.label?.trim() ? { label: r.label.trim() } : {}),
          ...(r.validFromChapter !== undefined ? { validFromChapter: r.validFromChapter } : {}),
          ...(r.validUntilChapter !== undefined ? { validUntilChapter: r.validUntilChapter } : {}),
          provenance,
        };
        edges = [...edges, createdEdge];
        applied.push(`新增待审路线「${fromLookup.exact.name} ↔ ${toLookup.exact.name}」（${r.distance}${r.distanceUnit ?? inputMap.scale.unit}）`);
      }
    }
  }

  return {
    map: { ...inputMap, locations, edges },
    applied,
    rejected,
    touchedLocationIds: [...touchedLocationIds],
  };
}
