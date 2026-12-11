/**
 * 保护预算溢出守卫（T4.7）：受保护的硬核资料降档到顶仍撑爆召回硬上限时，
 * 把「悄悄降级继续」升级成「显式报错」。
 *
 * 规则来自作者拍板：这些资料不许被静默裁掉，宁可停下报错也不丢。
 * 写作注入（memory.read 的 write/revise 用途、pipeline.write 的装配）走这里；
 * 一般浏览目的的 memory.read 保留原样（ok:true + warnings）。
 *
 * 记忆系统零参数化（2026-10-31）：预算是内置固定行为（软预算 24000，硬上限 = 软预算 ×2 = 48000），
 * 没有任何「调大预算」的旋钮——报错只指出哪些必带资料过大、建议精简内容。
 */

export const HARD_OVERFLOW_WARNING_PREFIX = "hard channel exceeds hard cap after degradation";

/** 诊断警告里的硬通道溢出原文；没有返回 null。 */
export function findHardOverflowWarning(warnings: readonly string[] | undefined): string | null {
  if (!warnings) return null;
  return warnings.find((warning) => warning.startsWith(HARD_OVERFLOW_WARNING_PREFIX)) ?? null;
}

/** 给模型/作者看的说明：现状、可选动作、为什么宁可报错。 */
export function hardOverflowExplanation(warning: string, context: "memory-read" | "pipeline-write" = "memory-read"): string {
  const detail = warning.slice(HARD_OVERFLOW_WARNING_PREFIX.length).replace(/^\s*:?\s*/, "");
  // warning 形如 "…: 52000/48000 largest: 《硬规则甲》（hard，约 9000 token）、…"——
  // 拆出总量/上限与点名的大件，直接写进报错，让作者知道该精简哪条。
  const largestMatch = /\blargest:\s*(.+)$/.exec(detail);
  const largest = largestMatch?.[1]?.trim();
  const size = largestMatch ? detail.slice(0, largestMatch.index).trim() : detail;
  const actions = [
    "1. 精简必带档内容：硬设定、写作规则、作者意图、出场角色硬状态与知情边界——把过长的条目改短或拆分；",
    context === "memory-read"
      ? "2. 需要继续召回时，只点名需要的通道重调 memory.read 按需取用，其余硬资料精简后再写。"
      : "2. 精简后在执行画布/叙述者处重开本章写作。",
  ];
  return [
    "写作资料超出召回硬上限，已按规则停下：受保护的硬核资料（硬状态、知情边界、关键伏笔等）",
    `全部降档后仍约 ${size || "?"} 估算 token，超过内置硬上限（软预算 24000 的 2 倍）。这些资料不许被静默裁掉，所以宁可报错也不丢。`,
    ...(largest ? [`占用最大的必带资料：${largest}。`] : []),
    "召回预算是内置固定值，不能调大。可以这样做：",
    ...actions,
  ].join("\n");
}
