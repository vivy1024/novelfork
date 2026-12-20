/**
 * 地图目录树（左侧可折叠面板，约 220px，返工计划 §4.0 & §2 Goink 孤儿提根）。
 *
 * - 展示 `parentMapId` 父子钻入树；同一位置（同 parentMapId + 同 representsLocationId）的多张叠层
 *   在目录树里保留为同级项并带叠层标签徽章，或按 stack.order 排序；
 * - 孤儿提根：若某张图的 `parentMapId` 不在 `doc.maps` 中（极端损坏或并发过渡态），自动提为根节点展示，绝不静默丢弃；
 * - 完整键盘无障碍：ArrowUp / ArrowDown 切换选中项，ArrowRight 展开或进入子级，ArrowLeft 折叠或回到父级，
 *   Enter 选中打开该地图，`aria-expanded` 标示展开状态；
 * - 底部提供「＋ 新建地图」入口与当前根图「在顶层上方补一层」操作（wrap-root）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Image as ImageIcon,
  Layers,
  Map as MapIcon,
  Mountain,
  PanelLeftClose,
  Plus,
  Sparkles,
  SquareArrowUp,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { ATLAS_TREE_WIDTH } from "./atlas-layout";
import {
  MAP_KIND_LABELS,
  SCALE_TIER_LABELS,
  type MapKind,
  type MapNode,
  type WorldAtlasDocument,
  type WorldProjectionResult,
} from "./world-map-client-types";

export interface MapTreeItem {
  readonly map: MapNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly isOrphanPromoted: boolean;
  readonly isRoot: boolean;
  readonly locationCount: number;
  readonly stackCount: number;
}

export interface BuiltMapTree {
  readonly roots: readonly MapTreeNode[];
  readonly parentById: ReadonlyMap<string, string | undefined>;
}

export interface MapTreeNode {
  readonly map: MapNode;
  readonly isOrphanPromoted: boolean;
  readonly children: readonly MapTreeNode[];
}

/** 两遍扫描构建地图目录树：找不到父节点的孤儿图自动提为根节点展示，不静默丢弃。 */
export function buildMapTree(doc: WorldAtlasDocument): BuiltMapTree {
  const byId = new Map(doc.maps.map((m) => [m.id, m]));
  const childrenMap = new Map<string, MapNode[]>();
  const parentById = new Map<string, string | undefined>();
  const orphanIds = new Set<string>();
  const rootNodes: MapNode[] = [];

  for (const node of doc.maps) {
    if (!node.parentMapId) {
      rootNodes.push(node);
      parentById.set(node.id, undefined);
      continue;
    }
    if (!byId.has(node.parentMapId) || node.parentMapId === node.id) {
      // 孤儿提根
      orphanIds.add(node.id);
      rootNodes.push(node);
      parentById.set(node.id, undefined);
      continue;
    }
    parentById.set(node.id, node.parentMapId);
    const list = childrenMap.get(node.parentMapId) ?? [];
    list.push(node);
    childrenMap.set(node.parentMapId, list);
  }

  // 根图排最前，同级按 stack.order 与文档顺序排列
  const sortSiblings = (list: MapNode[]): MapNode[] =>
    [...list].sort((a, b) => {
      if (a.id === doc.rootMapId) return -1;
      if (b.id === doc.rootMapId) return 1;
      const oa = a.stack?.order ?? 0;
      const ob = b.stack?.order ?? 0;
      if (oa !== ob) return oa - ob;
      return 0;
    });

  const visited = new Set<string>();
  const toTreeNode = (node: MapNode): MapTreeNode => {
    visited.add(node.id);
    const kids = sortSiblings(childrenMap.get(node.id) ?? []).filter((child) => !visited.has(child.id));
    return {
      map: node,
      isOrphanPromoted: orphanIds.has(node.id),
      children: kids.map(toTreeNode),
    };
  };

  const roots = sortSiblings(rootNodes).map(toTreeNode);
  // 防环残余节点也提根，绝不丢弃
  for (const node of doc.maps) {
    if (!visited.has(node.id)) {
      orphanIds.add(node.id);
      parentById.set(node.id, undefined);
      roots.push(toTreeNode(node));
    }
  }

  return { roots, parentById };
}

function kindIcon(kind: MapKind) {
  switch (kind) {
    case "star-map-3d":
      return <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />;
    case "planet-3d":
      return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
    case "terrain-2d":
      return <Mountain className="size-3.5 shrink-0 text-muted-foreground" />;
    case "picture-2d":
      return <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />;
    default:
      return <MapIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export interface WorldMapTreeProps {
  readonly doc: WorldAtlasDocument;
  readonly activeMapId: string;
  readonly onSelectMap: (mapId: string) => void;
  readonly onOpenCreateWizard: (preset?: {
    readonly mode: "child" | "stack" | "wrap-root";
    readonly parentMapId?: string;
    readonly representsLocationId?: string;
  }) => void;
  readonly onCollapse?: () => void;
  /** 世界投影结果（可选）。主角视角下用于按探索度隐藏未披露的子图。 */
  readonly projection?: WorldProjectionResult | null;
  /** 视角模式；仅 "pov"（主角视角）下启用按投影隐藏，作者视角行为不变。 */
  readonly perspectiveMode?: string;
  /** 可拖拽目录树宽度（px），默认 ATLAS_TREE_WIDTH。 */
  readonly width?: number;
  /** 折叠时只隐藏不卸载，以保留展开/焦点状态。 */
  readonly collapsed?: boolean;
  readonly id?: string;
}

/**
 * 主角视角下的隐藏判据（与 Plane2DView 保持一致）：
 * 一张非根子图被隐藏，当且仅当它在父图投影中的探索度为 hidden，
 * 或其代表地点在 POV 披露表里为 hidden（兜底，覆盖投影未覆盖该父图的情况）。
 * 根图与被提根的孤儿图不参与隐藏——它们是导航骨架，丢掉会让目录断层。
 */
function computePovHiddenMapIds(doc: WorldAtlasDocument, projection: WorldProjectionResult | null | undefined): ReadonlySet<string> {
  const hidden = new Set<string>();
  if (!projection) return hidden;
  const povByLocation = projection.disclosure.pov?.byLocation ?? {};
  const parentById = new Map(doc.maps.map((m) => [m.id, m.parentMapId]));
  for (const node of doc.maps) {
    if (!node.parentMapId || node.id === doc.rootMapId) continue;
    const parentId = parentById.get(node.id);
    if (!parentId || !doc.maps.some((m) => m.id === parentId)) continue; // 孤儿提根，按骨架保留
    const exploration = projection.byMapId[parentId]?.childMaps.find((c) => c.childMapId === node.id)?.exploration;
    if (exploration === "hidden") {
      hidden.add(node.id);
      continue;
    }
    if (node.representsLocationId && povByLocation[node.representsLocationId]?.state === "hidden") {
      hidden.add(node.id);
    }
  }
  return hidden;
}

export function WorldMapTree({
  doc,
  activeMapId,
  onSelectMap,
  onOpenCreateWizard,
  onCollapse,
  projection,
  perspectiveMode,
  width = ATLAS_TREE_WIDTH,
  collapsed = false,
  id,
}: WorldMapTreeProps) {
  const isPovMode = perspectiveMode === "pov";
  const hiddenMapIds = useMemo(
    () => (isPovMode ? computePovHiddenMapIds(doc, projection) : new Set<string>()),
    [doc, isPovMode, projection],
  );
  const povHiddenLocationIds = useMemo(() => {
    if (!isPovMode) return new Set<string>();
    const ids = new Set<string>();
    const povByLocation = projection?.disclosure.pov?.byLocation ?? {};
    for (const [locationId, entry] of Object.entries(povByLocation)) {
      if (entry.state === "hidden") ids.add(locationId);
    }
    return ids;
  }, [isPovMode, projection]);
  const tree = useMemo(() => buildMapTree(doc), [doc]);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedId, setFocusedId] = useState<string>(activeMapId);
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // 选中地图变化时自动展开其所有祖先
  useEffect(() => {
    setFocusedId(activeMapId);
    setCollapsedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set(prev);
      let cursor = tree.parentById.get(activeMapId);
      while (cursor) {
        if (next.delete(cursor)) changed = true;
        cursor = tree.parentById.get(cursor);
      }
      return changed ? next : prev;
    });
  }, [activeMapId, tree.parentById]);

  const locationCountByMapId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const loc of doc.locations) {
      if (!loc.placement) continue;
      // 主角视角下未披露地点不计入数量徽章，避免「看不见的地点」从计数里漏出存在性
      if (isPovMode && povHiddenLocationIds.has(loc.id)) continue;
      counts.set(loc.placement.mapId, (counts.get(loc.placement.mapId) ?? 0) + 1);
    }
    return counts;
  }, [doc.locations, isPovMode, povHiddenLocationIds]);

  const stackCountByKey = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of doc.maps) {
      const key = `${m.parentMapId ?? ""}|${m.representsLocationId ?? ""}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [doc.maps]);

  const visibleItems = useMemo<MapTreeItem[]>(() => {
    const out: MapTreeItem[] = [];
    const walk = (node: MapTreeNode, depth: number) => {
      // 主角视角：隐藏子图整棵子树都不进目录（暗桩若可见，整片场景等于没藏住）
      if (hiddenMapIds.has(node.map.id)) return;
      const hasChildren = node.children.length > 0;
      const stackKey = `${node.map.parentMapId ?? ""}|${node.map.representsLocationId ?? ""}`;
      out.push({
        map: node.map,
        depth,
        hasChildren,
        isOrphanPromoted: node.isOrphanPromoted,
        isRoot: node.map.id === doc.rootMapId,
        locationCount: locationCountByMapId.get(node.map.id) ?? 0,
        stackCount: stackCountByKey.get(stackKey) ?? 1,
      });
      if (hasChildren && !collapsedIds.has(node.map.id)) {
        for (const child of node.children) {
          walk(child, depth + 1);
        }
      }
    };
    for (const root of tree.roots) {
      walk(root, 0);
    }
    return out;
  }, [collapsedIds, doc.rootMapId, hiddenMapIds, locationCountByMapId, stackCountByKey, tree.roots]);

  const visibleMapCount = useMemo(() => {
    if (!isPovMode) return doc.maps.length;
    let count = 0;
    const walk = (node: MapTreeNode) => {
      if (hiddenMapIds.has(node.map.id)) return;
      count += 1;
      for (const child of node.children) walk(child);
    };
    for (const root of tree.roots) walk(root);
    return count;
  }, [doc.maps.length, hiddenMapIds, isPovMode, tree.roots]);

  const toggleExpand = useCallback((mapId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(mapId)) next.delete(mapId);
      else next.add(mapId);
      return next;
    });
  }, []);

  const focusItem = useCallback((mapId: string) => {
    setFocusedId(mapId);
    const el = itemRefs.current.get(mapId);
    el?.focus();
  }, []);

  const handleTreeKeyDown = useCallback((event: React.KeyboardEvent, item: MapTreeItem, index: number) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = visibleItems[index + 1];
      if (next) focusItem(next.map.id);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = visibleItems[index - 1];
      if (prev) focusItem(prev.map.id);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      if (item.hasChildren) {
        if (collapsedIds.has(item.map.id)) {
          toggleExpand(item.map.id);
        } else {
          const firstChild = visibleItems[index + 1];
          if (firstChild && firstChild.depth > item.depth) focusItem(firstChild.map.id);
        }
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (item.hasChildren && !collapsedIds.has(item.map.id)) {
        toggleExpand(item.map.id);
      } else {
        const parentId = tree.parentById.get(item.map.id);
        if (parentId) focusItem(parentId);
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectMap(item.map.id);
    }
  }, [collapsedIds, focusItem, onSelectMap, toggleExpand, tree.parentById, visibleItems]);

  return (
    <aside
      id={id}
      hidden={collapsed}
      style={collapsed ? { display: "none" } : { width: `${width}px` }}
      className="flex h-full shrink-0 flex-col border-r border-border bg-card/70"
      aria-label="地图目录树"
      data-testid="world-map-tree"
      data-collapsed={collapsed ? "true" : "false"}
      data-width={width}
    >
      <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <Layers className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">地图目录</span>
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">({visibleMapCount})</span>
        </div>
        {onCollapse ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onCollapse}
            aria-label="收起地图目录"
            title="收起地图目录"
            className="motion-reduce:transition-none"
          >
            <PanelLeftClose className="size-3.5" />
          </Button>
        ) : null}
      </div>

      <div
        role="tree"
        aria-label="分层世界地图目录"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2"
      >
        {visibleItems.map((item, index) => {
          const isActive = item.map.id === activeMapId;
          const isExpanded = item.hasChildren && !collapsedIds.has(item.map.id);
          const indentPx = Math.min(item.depth, 6) * 14;
          return (
            <div
              key={item.map.id}
              ref={(el) => {
                if (el) itemRefs.current.set(item.map.id, el);
                else itemRefs.current.delete(item.map.id);
              }}
              role="treeitem"
              aria-selected={isActive}
              aria-level={item.depth + 1}
              aria-expanded={item.hasChildren ? isExpanded : undefined}
              tabIndex={focusedId === item.map.id ? 0 : -1}
              data-testid={`map-tree-item-${item.map.id}`}
              data-orphan-promoted={item.isOrphanPromoted ? "true" : "false"}
              onClick={() => onSelectMap(item.map.id)}
              onKeyDown={(e) => handleTreeKeyDown(e, item, index)}
              style={{ paddingLeft: `${indentPx + 6}px` }}
              className={`group flex min-h-8 cursor-pointer items-center gap-1 rounded-md pr-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
                isActive
                  ? "bg-primary/12 font-medium text-foreground"
                  : "text-foreground/85 hover:bg-muted/70"
              }`}
              title={`${item.map.name} · ${SCALE_TIER_LABELS[item.map.scaleTier]} · ${MAP_KIND_LABELS[item.map.kind]}`}
            >
              {item.hasChildren ? (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={isExpanded ? `收起 ${item.map.name}` : `展开 ${item.map.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpand(item.map.id);
                  }}
                  className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                </button>
              ) : (
                <span className="size-4 shrink-0" />
              )}

              {kindIcon(item.map.kind)}

              <span className="min-w-0 flex-1 truncate">{item.map.name}</span>

              {item.map.stack ? (
                <span className="shrink-0 rounded bg-muted px-1 text-2xs text-muted-foreground">
                  {item.map.stack.label}
                </span>
              ) : null}

              {item.isOrphanPromoted ? (
                <span
                  className="shrink-0 rounded bg-warning/15 px-1 text-2xs text-warning"
                  title="上级地图已不存在，已自动提为根层展示"
                >
                  提根
                </span>
              ) : null}

              {item.locationCount > 0 ? (
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {item.locationCount}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      {!isPovMode && <div className="space-y-1.5 border-t border-border p-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 w-full justify-start gap-1.5 text-xs"
          onClick={() => onOpenCreateWizard({ mode: "child", parentMapId: activeMapId })}
          data-testid="map-tree-create-btn"
        >
          <Plus className="size-3.5" />
          新建地图
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 w-full justify-start gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => onOpenCreateWizard({ mode: "wrap-root" })}
          data-testid="map-tree-wrap-root-btn"
          title="在当前根图上方新增更高尺度的父图（原根图与落点完整保留）"
        >
          <SquareArrowUp className="size-3.5" />
          在顶层上方补一层
        </Button>
      </div>}
    </aside>
  );
}
