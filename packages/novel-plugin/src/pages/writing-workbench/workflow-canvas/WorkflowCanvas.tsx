/**
 * 工作流画布：编辑与执行监视用同一张图。
 *
 * 受控组件：图结构由父组件持有，画布上的结构改动（连线、删除）换算成编辑指令交给 onOps，
 * 拖动只改排版位置（onMoveNode）。只读模式用于运行中的叠加监视与 AI 提议差异审阅。
 *
 * - 视口按「作品 + 视图 + 方案」记在浏览器里（viewportKey）：有记忆时直接回到原处，不再每次 fitView；
 *   只有没有记忆、或作者点自动排版 / 适配时才适配全图。
 * - 视口过渡时长走画布动效令牌，减少动效时为 0。
 * - highlights 给节点 / 连线挂三色高亮类（新增 / 修改 / 删除）；被删的幽灵节点不可拖、不可删。
 * - 可编辑时把作者选中的元素防抖上报到 selectionEndpoint，叙述者读取方案时附带。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  ReactFlow,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

import type {
  WorkflowGraphIssue,
  WorkflowGraphOp,
  WorkflowNodePosition,
} from "../../../engine/workflows/workflow-graph.js";
import {
  connectionToOp,
  isValidWorkflowConnection,
  toCanvasEdges,
  toCanvasNodes,
  type CanvasRunStep,
  type CanvasSelection,
  type WorkflowGraphShape,
  type WorkflowCanvasEdge,
  type WorkflowCanvasNode,
} from "./workflow-canvas-model";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { workflowEdgeTypes, workflowNodeTypes } from "./WorkflowCanvasNodes";
import { canvasHighlightClass, type CanvasHighlightKind } from "../canvas-kit/highlight";
import { useCanvasMotion } from "../canvas-kit/motion";
import { useCanvasSelectionReporter } from "../canvas-kit/selection-reporter";
import { usePersistentViewport } from "../canvas-kit/viewport";

export interface WorkflowCanvasProps {
  readonly recipe: WorkflowGraphShape;
  readonly issues: readonly WorkflowGraphIssue[];
  readonly editable: boolean;
  readonly runSteps?: readonly CanvasRunStep[];
  /** 执行者 id → 可读名；不传时节点上只显示 id。 */
  readonly agentLabels?: ReadonlyMap<string, string>;
  readonly selection?: CanvasSelection;
  readonly onSelect?: (selection: CanvasSelection) => void;
  readonly onOps?: (ops: WorkflowGraphOp[]) => void;
  readonly onMoveNode?: (id: string, position: WorkflowNodePosition) => void;
  /** 变化时重新适配视口（作者点自动排版 / 适配之后）。 */
  readonly fitViewKey?: number;
  /** 外部请求把视口移到某个节点（新加节点、审阅清单点选）。 */
  readonly focusRequest?: { readonly id: string; readonly seq: number } | null;
  /** 视口记忆键（canvasViewportKey(bookId, "workflow", recipeId)）；不传时每次打开适配全图。 */
  readonly viewportKey?: string;
  /** 节点 / 连线 id → 高亮类别（差异审阅常驻三色）。 */
  readonly highlights?: ReadonlyMap<string, CanvasHighlightKind>;
  /** 作者选区上报地址；只在可编辑时上报。 */
  readonly selectionEndpoint?: string | null;
  readonly className?: string;
}

const FIT_VIEW_PADDING = { padding: 0.15, maxZoom: 1 };

/** 放在 ReactFlow 里面才能拿到视口控制。 */
function ViewportController({
  signal,
  focusRequest,
  viewportMs,
  focusMs,
}: {
  signal: number | undefined;
  focusRequest?: { readonly id: string; readonly seq: number } | null;
  viewportMs: number;
  focusMs: number;
}) {
  const { fitView, getNode, setCenter, getZoom } = useReactFlow();
  useEffect(() => {
    if (signal === undefined || signal === 0) return;
    // 等新节点量完尺寸再平滑适配。
    const timer = setTimeout(() => void fitView({ ...FIT_VIEW_PADDING, duration: viewportMs }), 50);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在信号变化时适配
  }, [signal, fitView]);

  useEffect(() => {
    if (!focusRequest) return;
    const timer = setTimeout(() => {
      const node = getNode(focusRequest.id);
      if (!node) return;
      const width = node.measured?.width ?? 208;
      const height = node.measured?.height ?? 72;
      void setCenter(
        node.position.x + width / 2,
        node.position.y + height / 2,
        { zoom: Math.max(0.85, Math.min(1.15, getZoom())), duration: focusMs },
      );
    }, 30);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在请求变化时聚焦
  }, [focusRequest, getNode, setCenter, getZoom]);
  return null;
}

const defaultEdgeOptions = { markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 } };

export function WorkflowCanvas({
  recipe,
  issues,
  editable,
  runSteps,
  agentLabels,
  selection = null,
  onSelect,
  onOps,
  onMoveNode,
  fitViewKey,
  focusRequest: externalFocus = null,
  viewportKey,
  highlights,
  selectionEndpoint,
  className,
}: WorkflowCanvasProps) {
  const colorMode = useColorScheme();
  const motion = useCanvasMotion();
  const viewport = usePersistentViewport(viewportKey);
  const selectedId = selection?.id ?? null;
  const derivedNodes = useMemo(
    () => toCanvasNodes(recipe, issues, { editable, runSteps, selectedId, agentLabels }).map((node) => {
      const kind = highlights?.get(node.id);
      if (!kind) return node;
      const ghost = kind === "removed";
      return {
        ...node,
        className: canvasHighlightClass(kind),
        ...(ghost ? { draggable: false, deletable: false, connectable: false } : {}),
      };
    }),
    [recipe, issues, editable, runSteps, selectedId, agentLabels, highlights],
  );
  const derivedEdges = useMemo(
    () => toCanvasEdges(recipe, issues, { editable, runSteps, selectedId }).map((edge) => {
      const kind = highlights?.get(edge.id);
      return {
        ...edge,
        ...defaultEdgeOptions,
        ...(kind ? { className: canvasHighlightClass(kind), ...(kind === "removed" ? { deletable: false } : {}) } : {}),
      };
    }),
    [recipe, issues, editable, runSteps, selectedId, highlights],
  );

  // 画布内部状态只为拖动时的流畅；图结构一变就以父组件为准重新派生。
  const [nodes, setNodes] = useState<WorkflowCanvasNode[]>(derivedNodes);
  const [edges, setEdges] = useState<WorkflowCanvasEdge[]>(derivedEdges);
  useEffect(() => setNodes(derivedNodes), [derivedNodes]);
  useEffect(() => setEdges(derivedEdges), [derivedEdges]);

  // 作者选区上报：只读视角（运行监视、版本预览、差异审阅）不报；删掉的元素立即摘除。
  const existingIds = useMemo(
    () => new Set([...recipe.nodes.map((node) => node.id), ...recipe.edges.map((edge) => edge.id)]),
    [recipe],
  );
  useCanvasSelectionReporter({
    endpoint: editable ? selectionEndpoint ?? null : null,
    selectedIds: selection ? [selection.id] : [],
    existingIds,
  });

  const onNodesChange = useCallback((changes: NodeChange<WorkflowCanvasNode>[]) => {
    // 删除走 onDelete 统一换算成一批指令；这里只处理位置、尺寸与选中。
    setNodes((current) => applyNodeChanges(changes.filter((change) => change.type !== "remove"), current));
  }, []);
  const onEdgesChange = useCallback((changes: EdgeChange<WorkflowCanvasEdge>[]) => {
    setEdges((current) => applyEdgeChanges(changes.filter((change) => change.type !== "remove"), current));
  }, []);

  const onConnect = useCallback((connection: Connection) => {
    const op = connectionToOp(connection);
    if (op) onOps?.([op]);
  }, [onOps]);

  const isValidConnection = useCallback(
    (connection: Edge | Connection) => isValidWorkflowConnection(recipe, connection),
    [recipe],
  );

  const onDelete = useCallback(({ nodes: removedNodes, edges: removedEdges }: { nodes: WorkflowCanvasNode[]; edges: WorkflowCanvasEdge[] }) => {
    const removedNodeIds = new Set(removedNodes.map((node) => node.id));
    const ops: WorkflowGraphOp[] = [
      // 挂在被删节点上的线会随节点一起删掉，不再单独断开。
      ...removedEdges
        .filter((edge) => !removedNodeIds.has(edge.source) && !removedNodeIds.has(edge.target))
        .map((edge): WorkflowGraphOp => ({ op: "disconnect", id: edge.id })),
      ...removedNodes.map((node): WorkflowGraphOp => ({ op: "remove_node", id: node.id })),
    ];
    if (ops.length > 0) {
      onOps?.(ops);
      onSelect?.(null);
    }
  }, [onOps, onSelect]);

  // 内外两路聚焦请求（双击节点 / 父组件请求）合成一路：谁最近谁生效。
  const [activeFocus, setActiveFocus] = useState<{ readonly id: string; readonly seq: number } | null>(null);
  useEffect(() => {
    if (!externalFocus) return;
    setActiveFocus((prev) => ({ id: externalFocus.id, seq: (prev?.seq ?? 0) + 1 }));
  }, [externalFocus]);

  return (
    <div className={`nf-canvas-animated ${className ?? "h-[600px] w-full"}`} data-testid="workflow-canvas">
      <ReactFlow<WorkflowCanvasNode, WorkflowCanvasEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={workflowNodeTypes}
        edgeTypes={workflowEdgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={editable ? onConnect : undefined}
        isValidConnection={editable ? isValidConnection : undefined}
        onDelete={editable ? onDelete : undefined}
        onNodeClick={(_, node) => onSelect?.({ kind: "node", id: node.id })}
        onNodeDoubleClick={(_, node) => setActiveFocus((prev) => ({ id: node.id, seq: (prev?.seq ?? 0) + 1 }))}
        onEdgeClick={(_, edge) => onSelect?.({ kind: "edge", id: edge.id })}
        onPaneClick={() => {
          setActiveFocus(null);
          onSelect?.(null);
        }}
        onNodeDragStop={(_, node) => onMoveNode?.(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) })}
        onMoveEnd={viewport.onMoveEnd}
        nodesDraggable={editable}
        nodesConnectable={editable}
        elementsSelectable
        deleteKeyCode={editable ? ["Backspace", "Delete"] : null}
        colorMode={colorMode}
        fitView={viewport.shouldFitView}
        fitViewOptions={FIT_VIEW_PADDING}
        {...(viewport.savedViewport ? { defaultViewport: viewport.savedViewport } : {})}
        minZoom={0.25}
        maxZoom={1.6}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--muted-foreground)" style={{ opacity: 0.2 }} />
        <Controls
          showInteractive={false}
          fitViewOptions={{ ...FIT_VIEW_PADDING, duration: motion.viewportMs }}
          className="!rounded-xl !border !border-[var(--nf-hairline)] !bg-card/90 !shadow-sm !backdrop-blur-md"
        />
        <ViewportController
          signal={fitViewKey}
          focusRequest={activeFocus}
          viewportMs={motion.viewportMs}
          focusMs={motion.focusMs}
        />
      </ReactFlow>
    </div>
  );
}
