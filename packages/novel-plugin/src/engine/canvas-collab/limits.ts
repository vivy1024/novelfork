/**
 * 上限校验：单次 ops 条数与单文档体积。超限返回失败，调用方必须整批拒绝，绝不截断。
 */

import { invalidCanvasFailure } from "./revision.js";
import {
  CANVAS_DEFAULT_MAX_DOCUMENT_BYTES,
  CANVAS_MAX_OPERATIONS,
  CANVAS_MAX_SELECTION_IDS,
  type CanvasCollabState,
  type CanvasWriteFailure,
} from "./types.js";

type StateLike = Pick<CanvasCollabState, "revision" | "updatedBy"> | undefined;

/** 检查一批操作：必须是非空数组，且条数不超过上限。 */
export function checkOperationBatch(
  operations: unknown,
  state?: StateLike,
  max: number = CANVAS_MAX_OPERATIONS,
): CanvasWriteFailure | undefined {
  if (!Array.isArray(operations)) {
    return invalidCanvasFailure("ops 必须是数组。", {
      whatHappened: "批量操作 ops 不是数组，本次写入未执行。",
      whyItMatters: "批量操作需要逐条校验后整批生效，格式不对无法判断要改什么。",
      suggestedAction: "把操作写成数组，例如 ops=[{\"op\":\"upsert_location\",...}]。",
    }, state);
  }
  if (operations.length === 0) {
    return invalidCanvasFailure("ops 至少要包含一条操作。", {
      whatHappened: "批量操作 ops 是空数组，没有可执行的内容。",
      whyItMatters: "空提交不会改变画布，却会让人以为已经改好。",
      suggestedAction: "补上要执行的操作后再提交。",
    }, state);
  }
  if (operations.length > max) {
    return invalidCanvasFailure(`一次最多 ${max} 条操作，收到 ${operations.length} 条。`, {
      whatHappened: `这批操作有 ${operations.length} 条，超过单次上限 ${max} 条，整批未执行（没有截断执行前 ${max} 条）。`,
      whyItMatters: "截断执行会留下半套改动，画布处于谁都没想要的中间状态。",
      suggestedAction: `把操作拆成每批不超过 ${max} 条，逐批提交，每批用上一批返回的 revision 作为 base_revision。`,
    }, state);
  }
  return undefined;
}

/** UTF-8 字节数（不依赖 Node Buffer，前后端通用）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** 检查序列化后的文档体积。 */
export function checkDocumentSize(
  serialized: string,
  canvasLabel: string,
  state?: StateLike,
  maxBytes: number = CANVAS_DEFAULT_MAX_DOCUMENT_BYTES,
): CanvasWriteFailure | undefined {
  const bytes = utf8ByteLength(serialized);
  if (bytes <= maxBytes) return undefined;
  const kb = (n: number) => `${Math.ceil(n / 1024)} KB`;
  return invalidCanvasFailure(`${canvasLabel}写入后约 ${kb(bytes)}，超过上限 ${kb(maxBytes)}。`, {
    whatHappened: `这次写入会让${canvasLabel}达到约 ${kb(bytes)}，超过单文档上限 ${kb(maxBytes)}，未执行（没有截断保存）。`,
    whyItMatters: "截断保存会得到一份残缺、无法打开的文档，比失败更糟。",
    suggestedAction: "精简过长的说明文字或拆分内容后再写；确实需要更多元素时考虑拆成多张图或多个方案。",
  }, state);
}

/** 检查选区上报的 id 列表。 */
export function checkSelectionIds(ids: unknown): CanvasWriteFailure | undefined {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 200)) {
    return invalidCanvasFailure("选区 ids 必须是非空字符串数组。", {
      whatHappened: "上报的选区格式不对，未记录。",
      whyItMatters: "选区只用来告诉叙述者作者正在看哪些元素，格式错了会指错对象。",
      suggestedAction: "传入 { ids: [\"元素 id\", ...] }；清空选区传空数组。",
    });
  }
  if (ids.length > CANVAS_MAX_SELECTION_IDS) {
    return invalidCanvasFailure(`选区最多 ${CANVAS_MAX_SELECTION_IDS} 个元素，收到 ${ids.length} 个。`, {
      whatHappened: `选中了 ${ids.length} 个元素，超过上限 ${CANVAS_MAX_SELECTION_IDS} 个，未记录。`,
      whyItMatters: "选区过大时叙述者无法据此判断作者关注点，也会撑大上下文。",
      suggestedAction: "缩小选择范围后再试。",
    });
  }
  return undefined;
}
