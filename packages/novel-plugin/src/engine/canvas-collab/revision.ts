/**
 * base_revision 校验与失败结果构造。
 *
 * 判定规则对齐上游 `server/lib/drawio/session.ts`：
 * - base_revision 与当前 revision 不等即冲突；
 * - 当前版本由作者手改产生（updatedBy=user）时报 `user_edited`，否则报 `stale`；
 *   `user_edited` 是 `stale` 更有信息量的特例：模型据此知道该先重读，而不是和另一个 AI 抢。
 * - 面板（作者自己）回传时一律报 `stale`，见 checkUserBaseRevision。
 */

import {
  CANVAS_UPDATED_BY_LABELS,
  type CanvasCollabState,
  type CanvasExplanation,
  type CanvasWriteFailure,
} from "./types.js";

export interface CanvasRevisionHint {
  /** 画布名，用于拼说明，例如「世界地图」「工作流『标准写章』」。 */
  readonly canvasLabel: string;
  /** 重新读取的具体做法，例如 `jingwei.read(scope="spatial")`。 */
  readonly readHint: string;
}

/** 解析调用方传入的基准修订号；兼容一个版本的旧字段名。 */
export type ResolvedBaseRevision =
  | { readonly kind: "base"; readonly value: number }
  | { readonly kind: "legacy"; readonly name: string; readonly value: unknown }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly raw: unknown };

function isRevisionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 从入参里取基准修订号：优先 `base_revision`，其次 `baseRevision`；
 * 都没有时再看 legacyNames（旧字段名，只兼容一个版本），原样交给调用方按旧语义校验。
 * 数字字符串（"3"）按数字接受，避免模型把数字写成字符串时被误拒。
 */
export function resolveBaseRevision(
  input: Readonly<Record<string, unknown>>,
  legacyNames: readonly string[] = [],
): ResolvedBaseRevision {
  for (const key of ["base_revision", "baseRevision"]) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) continue;
    const raw = input[key];
    if (isRevisionNumber(raw)) return { kind: "base", value: raw };
    if (typeof raw === "string" && /^\d+$/u.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (Number.isSafeInteger(parsed)) return { kind: "base", value: parsed };
    }
    return { kind: "invalid", raw };
  }
  for (const name of legacyNames) {
    if (Object.hasOwn(input, name) && input[name] !== undefined) {
      return { kind: "legacy", name, value: input[name] };
    }
  }
  return { kind: "missing" };
}

function failure(
  reason: CanvasWriteFailure["reason"],
  error: string,
  explanation: CanvasExplanation,
  state?: Pick<CanvasCollabState, "revision" | "updatedBy">,
): CanvasWriteFailure {
  return {
    ok: false,
    reason,
    error,
    explanation,
    ...(state ? { revision: state.revision, updatedBy: state.updatedBy } : {}),
  };
}

/** 模型（AI）写入时的基准校验：不一致返回 stale / user_edited，一致返回 undefined。 */
export function checkBaseRevision(
  state: Pick<CanvasCollabState, "revision" | "updatedBy">,
  baseRevision: number,
  hint: CanvasRevisionHint,
): CanvasWriteFailure | undefined {
  if (baseRevision === state.revision) return undefined;
  if (state.updatedBy === "user") {
    return failure(
      "user_edited",
      `作者刚手改过${hint.canvasLabel}：当前修订 ${state.revision} 已取代你所依据的修订 ${baseRevision}。请先重新读取再写。`,
      {
        whatHappened: `${hint.canvasLabel}在你读取之后被作者手动修改（当前修订 ${state.revision}，你依据的是修订 ${baseRevision}），本次写入未执行。`,
        whyItMatters: "直接按旧版本写入会覆盖作者刚做的调整，作者的手工摆放和修改会丢失。",
        suggestedAction: `先用 ${hint.readHint} 重新读取，核对作者改了什么，再携带 base_revision=${state.revision} 重新提交。`,
      },
      state,
    );
  }
  const by = CANVAS_UPDATED_BY_LABELS[state.updatedBy];
  return failure(
    "stale",
    `base_revision ${baseRevision} 已过期，当前修订是 ${state.revision}（最近一次：${by}）。请先重新读取再写。`,
    {
      whatHappened: `${hint.canvasLabel}已更新到修订 ${state.revision}（最近一次：${by}），你携带的 base_revision=${baseRevision} 落后，本次写入未执行。`,
      whyItMatters: "基于旧版本写入可能引用已经变化或删除的元素，也可能覆盖别处刚完成的修改。",
      suggestedAction: `先用 ${hint.readHint} 重新读取，再携带 base_revision=${state.revision} 重新提交。`,
    },
    state,
  );
}

/** 面板（作者自己）回传时的基准校验：调用方就是作者，无论之前是谁改的都报 stale。 */
export function checkUserBaseRevision(
  state: Pick<CanvasCollabState, "revision" | "updatedBy">,
  baseRevision: number,
  hint: Pick<CanvasRevisionHint, "canvasLabel">,
): CanvasWriteFailure | undefined {
  if (baseRevision === state.revision) return undefined;
  const by = CANVAS_UPDATED_BY_LABELS[state.updatedBy];
  return failure(
    "stale",
    `${hint.canvasLabel}已更新到修订 ${state.revision}（${by}），你手里的是修订 ${baseRevision}。`,
    {
      whatHappened: `${hint.canvasLabel}在你打开之后又被更新（${by}，当前修订 ${state.revision}），这次保存没有写入。`,
      whyItMatters: "直接覆盖会丢掉这次更新带来的改动。",
      suggestedAction: "先合并最新版本、核对差异，再保存你的修改。",
    },
    state,
  );
}

/** 缺少 base_revision：要求先读后写。 */
export function missingBaseRevisionFailure(
  state: Pick<CanvasCollabState, "revision" | "updatedBy">,
  hint: CanvasRevisionHint,
): CanvasWriteFailure {
  return failure(
    "invalid",
    `写${hint.canvasLabel}必须携带 base_revision（读取时拿到的 revision，当前为 ${state.revision}）。`,
    {
      whatHappened: `这次写${hint.canvasLabel}没有携带 base_revision，未执行。`,
      whyItMatters: "没有基准修订号就无法确认你看到的是最新版本，可能覆盖作者或其他会话的修改。",
      suggestedAction: `先用 ${hint.readHint} 读取，把返回的 revision 作为 base_revision 一起提交。`,
    },
    state,
  );
}

/** base_revision 形状不对（不是非负整数）。 */
export function invalidBaseRevisionFailure(
  raw: unknown,
  state: Pick<CanvasCollabState, "revision" | "updatedBy">,
  hint: CanvasRevisionHint,
): CanvasWriteFailure {
  return failure(
    "invalid",
    `base_revision 必须是非负整数，收到 ${JSON.stringify(raw) ?? String(raw)}。`,
    {
      whatHappened: "base_revision 的格式不对，本次写入未执行。",
      whyItMatters: "修订号用来确认你依据的是哪一版画布，格式错了无法判断是否冲突。",
      suggestedAction: `用 ${hint.readHint} 读取，把返回的数字 revision 原样作为 base_revision 提交。`,
    },
    state,
  );
}

/** 操作本身不合法（含超限）。 */
export function invalidCanvasFailure(
  error: string,
  explanation: CanvasExplanation,
  state?: Pick<CanvasCollabState, "revision" | "updatedBy">,
): CanvasWriteFailure {
  return failure("invalid", error, explanation, state);
}

/** 目标不存在。 */
export function notFoundCanvasFailure(
  error: string,
  explanation: CanvasExplanation,
  state?: Pick<CanvasCollabState, "revision" | "updatedBy">,
): CanvasWriteFailure {
  return failure("not_found", error, explanation, state);
}
