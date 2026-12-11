import { describe, expect, it } from "vitest";

import { formatHumanReadableModelError } from "./human-model-errors";

const cases = [
  ["DefaultModelNotConfigured", "还没有配置写作模型", "open-model-settings"],
  ["No default model is configured", "还没有配置写作模型", "open-model-settings"],
  ["401", "模型密钥无效或已过期", "open-model-settings"],
  ["403", "模型密钥无效或已过期", "open-model-settings"],
  ["invalid_api_key", "模型密钥无效或已过期", "open-model-settings"],
  ["authentication failed", "模型密钥无效或已过期", "open-model-settings"],
  ["PERMISSION_DENIED", "模型密钥无效或已过期", "open-model-settings"],
  ["402", "模型服务商额度或余额不足", "open-model-settings"],
  ["insufficient_quota", "模型服务商额度或余额不足", "open-model-settings"],
  ["balance", "模型服务商额度或余额不足", "open-model-settings"],
  ["insufficient_balance", "模型服务商额度或余额不足", "open-model-settings"],
  ["余额不足", "模型服务商额度或余额不足", "open-model-settings"],
  ["429", "请求太频繁触发服务商限流", "retry"],
  ["rate_limit", "请求太频繁触发服务商限流", "retry"],
  ["RESOURCE_EXHAUSTED", "请求太频繁触发服务商限流", "retry"],
  ["context_length_exceeded", "当前对话上下文太长，超出模型上限", "compact-context"],
  ["maximum context length", "当前对话上下文太长，超出模型上限", "compact-context"],
  ["prompt is too long", "当前对话上下文太长，超出模型上限", "compact-context"],
  ["ECONNREFUSED", "连不上模型服务（网络超时或本地 Ollama/代理未启动）", "retry"],
  ["ETIMEDOUT", "连不上模型服务（网络超时或本地 Ollama/代理未启动）", "retry"],
  ["fetch failed", "连不上模型服务（网络超时或本地 Ollama/代理未启动）", "retry"],
  ["timeout", "连不上模型服务（网络超时或本地 Ollama/代理未启动）", "retry"],
  ["finishReason=length", "模型思考耗时过长占满了输出上限，正文未生成完", "open-model-settings"],
  ['{"finishReason":"length"}', "模型思考耗时过长占满了输出上限，正文未生成完", "open-model-settings"],
  ["reasoning exhausted", "模型思考耗时过长占满了输出上限，正文未生成完", "open-model-settings"],
] as const;

describe("模型异常中文解释", () => {
  it.each(cases)("识别 %s", (raw, title, actionKind) => {
    expect(formatHumanReadableModelError(raw)).toMatchObject({ title, actionKind });
    expect(formatHumanReadableModelError(new Error(raw))).toEqual(formatHumanReadableModelError(raw));
  });

  it("辨认嵌套服务商响应、错误码、错误名与原因", () => {
    expect(formatHumanReadableModelError({ error: { code: "invalid_api_key" }, status: 401 }).title).toBe("模型密钥无效或已过期");
    expect(formatHumanReadableModelError({ errorCode: "DEFAULT_MODEL_NOT_CONFIGURED" }).title).toBe("还没有配置写作模型");
    expect(formatHumanReadableModelError(new Error("生成失败", { cause: new Error("fetch failed") })).actionKind).toBe("retry");
    expect(formatHumanReadableModelError({ finishReason: "length" }).title).toContain("正文未生成完");
    expect(formatHumanReadableModelError({ status: 403, error: "insufficient_quota" }).title).toContain("额度或余额不足");
  });

  it("未知或循环数据不会泄露原始响应、密钥或堆栈", () => {
    const circular: Record<string, unknown> = { error: "ProviderCrash: secret-key-123\n at provider.ts:42" };
    circular.cause = circular;
    const unreadable = Object.defineProperty({}, "message", { get() { throw new Error("unreadable secret-key"); } });
    for (const value of [undefined, null, 42, {}, Symbol("error"), circular, unreadable]) {
      const human = formatHumanReadableModelError(value);
      expect(human.title).toBe("模型暂时未能完成请求");
      expect(JSON.stringify(human)).not.toMatch(/secret-key|ProviderCrash|provider\.ts|\bat\b/u);
      expect(human.advice).toContain("作品数据不受影响");
    }
  });

  it("上下文过长明确说明作品不会丢失", () => {
    expect(formatHumanReadableModelError("context_length_exceeded").advice).toContain("作品数据不会丢失");
  });
});
