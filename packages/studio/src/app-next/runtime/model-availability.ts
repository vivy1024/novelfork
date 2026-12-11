import type { RuntimeNarratorSummary } from "./product-contract";

/** 作者点了 AI 按钮却没有可用模型时的提示（发生了什么 + 怎么办）。 */
export const MODEL_NOT_CONFIGURED_MESSAGE = "还没有配置写作模型，AI 暂时无法回应。去「设置 › 模型」配一个就能用。";

/** 发送前就知道没有可用模型时抛出：消息没有发出，也没有进 Runtime 的排队。 */
export class NarratorModelNotConfiguredError extends Error {
  constructor() {
    super(MODEL_NOT_CONFIGURED_MESSAGE);
    this.name = "NarratorModelNotConfiguredError";
  }
}

/**
 * 产品服务端按叙述者给出的 `capabilities.send`（`canSendToConfiguredModel`）：
 * 只有服务端明确说「发不出去」才拦；缺字段时不猜，交给 Runtime 自己判。
 */
export function narratorCannotSend(narrator: Pick<RuntimeNarratorSummary, "capabilities"> | null | undefined): boolean {
  return narrator?.capabilities.send === false;
}
