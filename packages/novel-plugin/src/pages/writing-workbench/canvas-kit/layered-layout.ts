/**
 * 自研分层布局（Sugiyama 简化版，不引入 dagre / elk 依赖）：
 *
 * 1. 去回边：按节点顺序做 DFS，指向递归栈内节点的边视为回边，临时反向；
 * 2. 分层：最长路径分层（每个节点的层 = 所有前驱层 + 1 的最大值）；
 * 3. 长边打断：跨多层的边在中间每层插入虚拟节点，占一条空道，连线不从卡片背后穿过；
 * 4. 减少交叉：上下交替做重心（barycenter）排序若干轮，保留交叉数最少的一次；
 * 5. 坐标：层内等距排开并整体居中。
 *
 * pinned（作者手动摆放过）的节点保持原坐标、不参与重排；自动排出的节点若与 pinned 节点
 * 重叠，会沿层内方向让开一个车道。
 */

export interface LayeredLayoutNode {
  readonly id: string;
  /** 节点标称宽度；用于把节点中心对齐到车道线上。缺省取 options.defaultWidth。 */
  readonly width?: number;
  readonly height?: number;
  /** 作者手动摆放过：保持 position 不动。 */
  readonly pinned?: boolean;
  /** 现有左上角坐标；pinned 节点必须提供。 */
  readonly position?: { readonly x: number; readonly y: number };
}

export interface LayeredLayoutEdge {
  readonly source: string;
  readonly target: string;
}

export interface LayeredLayoutOptions {
  /** TB：自上而下（默认）；LR：自左而右。 */
  readonly direction?: "TB" | "LR";
  /** 相邻层之间的距离（层方向）。 */
  readonly rankGap?: number;
  /** 同层相邻节点中心距（层内方向）。 */
  readonly laneGap?: number;
  /** 重心排序轮数（上下各一次算一轮）。 */
  readonly sweeps?: number;
  readonly defaultWidth?: number;
  readonly defaultHeight?: number;
}

export interface LayeredLayoutResult {
  readonly positions: Record<string, { x: number; y: number }>;
  /** 每个节点所在层。 */
  readonly ranks: Record<string, number>;
  /** 被临时反向的回边（source→target 原方向）。 */
  readonly reversedEdges: readonly LayeredLayoutEdge[];
  /** 最终排序下的边交叉数（含虚拟节点段）。 */
  readonly crossings: number;
}

interface LayerItem {
  readonly id: string;
  readonly virtual: boolean;
}

/** 去回边：返回无环边集与被反向的原边。 */
export function removeCycles(
  nodeIds: readonly string[],
  edges: readonly LayeredLayoutEdge[],
): { readonly acyclic: LayeredLayoutEdge[]; readonly reversed: LayeredLayoutEdge[] } {
  const out = new Map<string, LayeredLayoutEdge[]>();
  for (const edge of edges) out.set(edge.source, [...(out.get(edge.source) ?? []), edge]);
  const state = new Map<string, 0 | 1 | 2>();
  const reversedSet = new Set<LayeredLayoutEdge>();
  for (const root of nodeIds) {
    if (state.get(root)) continue;
    // 迭代式 DFS，避免深链递归爆栈
    const stack: Array<{ id: string; index: number }> = [{ id: root, index: 0 }];
    state.set(root, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const outgoing = out.get(frame.id) ?? [];
      if (frame.index >= outgoing.length) {
        state.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const edge = outgoing[frame.index++]!;
      const s = state.get(edge.target) ?? 0;
      if (s === 1) reversedSet.add(edge);
      else if (s === 0) {
        state.set(edge.target, 1);
        stack.push({ id: edge.target, index: 0 });
      }
    }
  }
  const acyclic = edges.map((edge) => (reversedSet.has(edge) ? { source: edge.target, target: edge.source } : edge));
  return { acyclic, reversed: [...reversedSet] };
}

/** 最长路径分层（输入须无环）。 */
export function longestPathRanks(nodeIds: readonly string[], edges: readonly LayeredLayoutEdge[]): Map<string, number> {
  const indegree = new Map(nodeIds.map((id) => [id, 0]));
  const out = new Map<string, string[]>();
  for (const edge of edges) {
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    out.set(edge.source, [...(out.get(edge.source) ?? []), edge.target]);
  }
  const rank = new Map(nodeIds.map((id) => [id, 0]));
  const queue = nodeIds.filter((id) => (indegree.get(id) ?? 0) === 0);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    for (const next of out.get(id) ?? []) {
      rank.set(next, Math.max(rank.get(next) ?? 0, (rank.get(id) ?? 0) + 1));
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  return rank;
}

/** 计算相邻两层之间的边交叉数。 */
function crossingsBetween(upper: readonly LayerItem[], lower: readonly LayerItem[], segments: ReadonlyMap<string, readonly string[]>): number {
  const lowerIndex = new Map(lower.map((item, index) => [item.id, index]));
  const pairs: Array<[number, number]> = [];
  upper.forEach((item, upperIdx) => {
    for (const target of segments.get(item.id) ?? []) {
      const lowerIdx = lowerIndex.get(target);
      if (lowerIdx !== undefined) pairs.push([upperIdx, lowerIdx]);
    }
  });
  let count = 0;
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      const [a1, b1] = pairs[i]!;
      const [a2, b2] = pairs[j]!;
      if ((a1 - a2) * (b1 - b2) < 0) count++;
    }
  }
  return count;
}

export function countLayerCrossings(layers: readonly (readonly LayerItem[])[], segments: ReadonlyMap<string, readonly string[]>): number {
  let total = 0;
  for (let level = 0; level + 1 < layers.length; level++) {
    total += crossingsBetween(layers[level]!, layers[level + 1]!, segments);
  }
  return total;
}

export function layeredLayout(
  nodes: readonly LayeredLayoutNode[],
  edges: readonly LayeredLayoutEdge[],
  options: LayeredLayoutOptions = {},
): LayeredLayoutResult {
  const direction = options.direction ?? "TB";
  const rankGap = options.rankGap ?? 110;
  const laneGap = options.laneGap ?? 260;
  const sweeps = Math.max(0, options.sweeps ?? 4);
  const defaultWidth = options.defaultWidth ?? 200;
  const defaultHeight = options.defaultHeight ?? 64;

  const nodeIds = nodes.map((node) => node.id);
  const known = new Set(nodeIds);
  const cleanEdges = edges.filter((edge) => known.has(edge.source) && known.has(edge.target) && edge.source !== edge.target);
  const { acyclic, reversed } = removeCycles(nodeIds, cleanEdges);
  const rank = longestPathRanks(nodeIds, acyclic);

  // 长边打断：每段只连相邻两层。
  const segments = new Map<string, string[]>();
  const upward = new Map<string, string[]>();
  const addSegment = (from: string, to: string) => {
    segments.set(from, [...(segments.get(from) ?? []), to]);
    upward.set(to, [...(upward.get(to) ?? []), from]);
  };
  const layerOf = new Map<string, number>(rank);
  const order = new Map(nodeIds.map((id, index) => [id, index]));
  let virtualSeq = 0;
  for (const edge of acyclic) {
    const from = rank.get(edge.source)!;
    const to = rank.get(edge.target)!;
    let previous = edge.source;
    for (let level = from + 1; level < to; level++) {
      const virtualId = `\u0000v${virtualSeq++}`;
      layerOf.set(virtualId, level);
      order.set(virtualId, (order.get(edge.source) ?? 0) + 0.5);
      addSegment(previous, virtualId);
      previous = virtualId;
    }
    addSegment(previous, edge.target);
  }

  const maxRank = Math.max(0, ...layerOf.values());
  let layers: LayerItem[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const [id, level] of layerOf) layers[level]!.push({ id, virtual: id.startsWith("\u0000") });
  for (const layer of layers) layer.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  // 重心排序：向下用上层邻居、向上用下层邻居；保留交叉最少的一次。
  let best = layers.map((layer) => [...layer]);
  let bestCrossings = countLayerCrossings(best, segments);
  const reorder = (layer: LayerItem[], neighborLayer: readonly LayerItem[], neighbors: ReadonlyMap<string, readonly string[]>) => {
    const position = new Map(neighborLayer.map((item, index) => [item.id, index]));
    const keyed = layer.map((item, index) => {
      const linked = (neighbors.get(item.id) ?? []).map((id) => position.get(id)).filter((v): v is number => v !== undefined);
      const bary = linked.length > 0 ? linked.reduce((sum, v) => sum + v, 0) / linked.length : index;
      return { item, bary, index };
    });
    keyed.sort((a, b) => a.bary - b.bary || a.index - b.index);
    return keyed.map((entry) => entry.item);
  };
  for (let sweep = 0; sweep < sweeps && bestCrossings > 0; sweep++) {
    for (let level = 1; level < layers.length; level++) layers[level] = reorder(layers[level]!, layers[level - 1]!, upward);
    for (let level = layers.length - 2; level >= 0; level--) layers[level] = reorder(layers[level]!, layers[level + 1]!, segments);
    const crossings = countLayerCrossings(layers, segments);
    if (crossings < bestCrossings) {
      bestCrossings = crossings;
      best = layers.map((layer) => [...layer]);
    }
  }
  layers = best;

  // 坐标：层内居中；pinned 节点原样保留，自动节点让开 pinned 占用的位置。
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const positions: Record<string, { x: number; y: number }> = {};
  const pinnedBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const node of nodes) {
    if (node.pinned && node.position) {
      positions[node.id] = { x: node.position.x, y: node.position.y };
      pinnedBoxes.push({ x: node.position.x, y: node.position.y, w: node.width ?? defaultWidth, h: node.height ?? defaultHeight });
    }
  }
  const widest = Math.max(1, ...layers.map((layer) => layer.length));
  const overlapsPinned = (x: number, y: number, w: number, h: number) =>
    pinnedBoxes.some((box) => x < box.x + box.w && x + w > box.x && y < box.y + box.h && y + h > box.y);

  layers.forEach((layer, level) => {
    const offset = ((widest - layer.length) * laneGap) / 2;
    layer.forEach((item, lane) => {
      if (item.virtual) return;
      const node = byId.get(item.id)!;
      if (node.pinned && node.position) return;
      const w = node.width ?? defaultWidth;
      const h = node.height ?? defaultHeight;
      let laneCenter = offset + lane * laneGap;
      let x = 0;
      let y = 0;
      // 最多让开 widest+1 个车道，避免极端情况下死循环
      for (let attempt = 0; attempt <= widest + 1; attempt++) {
        if (direction === "TB") {
          x = laneCenter - w / 2;
          y = level * rankGap;
        } else {
          x = level * rankGap;
          y = laneCenter - h / 2;
        }
        if (!overlapsPinned(x, y, w, h)) break;
        laneCenter += laneGap;
      }
      positions[item.id] = { x: Math.round(x), y: Math.round(y) };
    });
  });

  const ranks: Record<string, number> = {};
  for (const id of nodeIds) ranks[id] = rank.get(id) ?? 0;
  return { positions, ranks, reversedEdges: reversed, crossings: bestCrossings };
}
