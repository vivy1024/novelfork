/**
 * 画布协作契约：地图与工作流两块画布共用的类型与上限。
 *
 * 字段名与失败语义对齐上游 NarraFork `shared/drawio.ts`（v0.9.17 起内置的 draw.io 画布工具），
 * 让叙述者在 draw.io 与 NovelFork 画布之间用同一种工作方式：
 * - 每次成功写入 `revision` 单调加一，写操作必须带 `base_revision`；
 * - 失败分 `not_found` / `stale` / `user_edited` / `invalid` 四类，都附当前 revision，绝不静默覆盖；
 * - 记录 `updatedBy`（agent / user / restore）；版本只在 AI 写入与恢复时追加，作者连续手改不刷版本；
 * - 批量操作全成功或全失败，超出上限明确报错，绝不截断；
 * - 作者选区只是提示（5 分钟内有效），不参与并发判定。
 *
 * 与上游的差异：
 * - 上游选区字段是 `cellIds`（draw.io 的 cell）；这里的元素是地点、路线、工序节点，统一叫 `ids`。
 * - 上游失败只带英文 `error`；这里另附三段式 `explanation`（发生了什么 / 为什么要看 / 建议怎么做），
 *   这是本仓库所有拦截与告警的统一要求。
 *
 * 本文件必须保持无副作用、无 Node 专有导入：前端 bundle 与服务端都会加载它。
 */

// ---------------------------------------------------------------------------
// 上限（超限一律报错，绝不截断）
// ---------------------------------------------------------------------------

/** 一次批量写入允许的操作条数（与上游 DRAWIO_MAX_OPERATIONS 一致）。 */
export const CANVAS_MAX_OPERATIONS = 200;

/** 一次写入回传给前端的改动 id 数量上限（与上游 DRAWIO_MAX_CHANGED_CELL_IDS 一致）；计数仍按全量。 */
export const CANVAS_MAX_CHANGED_IDS = 100;

/** 每份画布保留的 AI/恢复版本条数（与上游 DRAWIO_MAX_VERSIONS 一致）。 */
export const CANVAS_MAX_VERSIONS = 20;

/** 选区新鲜度窗口；更早的选区视为不可得（与上游 DRAWIO_SELECTION_TTL_MS 一致）。 */
export const CANVAS_SELECTION_TTL_MS = 5 * 60 * 1000;

/** 单次上报的选区 id 数上限；超限报错，不截断。 */
export const CANVAS_MAX_SELECTION_IDS = 200;

/** 默认单文档体积上限（UTF-8 字节）。各画布可按自身数据规模传入更大的值。 */
export const CANVAS_DEFAULT_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 会话与版本
// ---------------------------------------------------------------------------

/** 最近一次写入的来源。 */
export type CanvasUpdatedBy = "agent" | "user" | "restore";

export const CANVAS_UPDATED_BY_LABELS: Readonly<Record<CanvasUpdatedBy, string>> = {
  agent: "AI 写入",
  user: "作者手改",
  restore: "恢复版本",
};

/** 三段式说明：发生了什么 / 为什么要看 / 建议怎么做。 */
export interface CanvasExplanation {
  readonly whatHappened: string;
  readonly whyItMatters: string;
  readonly suggestedAction: string;
}

/** 面板上报的作者当前选区；只是提示，不参与并发校验。 */
export interface CanvasSelection {
  readonly ids: readonly string[];
  /** 采集时间（epoch ms）。 */
  readonly at: number;
}

/** 一次写入的增删改 id 三组（对齐 drawai 的 created/changed/removed）。 */
export interface CanvasChangeSet {
  readonly created: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

/** 版本摘要：只记计数与元信息，快照本身不随列表返回。 */
export interface CanvasVersionSummary {
  readonly id: string;
  /** 产生该版本时的 revision。 */
  readonly revision: number;
  readonly at: number;
  readonly author: CanvasUpdatedBy;
  readonly label?: string;
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  /** 写入前那一刻的快照 id；撤销即恢复到它。 */
  readonly writeBeforeRevisionId?: string;
}

/** 画布当前协作状态摘要。 */
export interface CanvasCollabState {
  /** 单调递增的修订号；从 0（尚未有任何写入）开始。 */
  readonly revision: number;
  readonly updatedBy: CanvasUpdatedBy;
  readonly updatedAt: number;
}

// ---------------------------------------------------------------------------
// 乐观并发
// ---------------------------------------------------------------------------

/**
 * 写入失败的统一原因（与上游 DrawioWriteFailureReason 一致）。
 *
 * - `not_found`：目标画布或元素不存在。
 * - `stale`：base_revision 落后于服务端；调用方应重新读取再重试。
 * - `user_edited`：作者刚刚手改过，revision 已变；同样要求重新读取。
 * - `invalid`：操作本身不合法（含超限、缺 base_revision）。
 */
export type CanvasWriteFailureReason = "not_found" | "stale" | "user_edited" | "invalid";

/** 写入成功的结果。 */
export interface CanvasWriteSuccess {
  readonly ok: true;
  readonly revision: number;
  readonly changes: CanvasChangeSet;
  /** changes 里 id 是否因 CANVAS_MAX_CHANGED_IDS 被省略（计数仍准确）。 */
  readonly changesTruncated?: boolean;
}

/** 写入失败的结果；`revision` 是服务端当前值，便于调用方判断差距。 */
export interface CanvasWriteFailure {
  readonly ok: false;
  readonly reason: CanvasWriteFailureReason;
  readonly revision?: number;
  readonly updatedBy?: CanvasUpdatedBy;
  readonly error: string;
  readonly explanation: CanvasExplanation;
}

export type CanvasWriteResult = CanvasWriteSuccess | CanvasWriteFailure;
