export interface HumanReadableModelError {
  readonly title: string;
  readonly advice: string;
  readonly actionKind: "open-model-settings" | "retry" | "compact-context" | "none";
}

/** 只取诊断字段来辨认原因；原始响应、密钥和堆栈绝不返回给界面。 */
function diagnosticText(value: unknown, seen = new Set<object>(), depth = 0): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!value || typeof value !== "object" || seen.has(value) || depth > 5) return "";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => diagnosticText(item, seen, depth + 1)).join(" ");
  const record = value as Record<string, unknown>;
  return ["name", "message", "error", "errorCode", "code", "status", "statusCode", "reason", "finishReason", "cause", "details"]
    .map((key) => `${key}=${diagnosticText(record[key], seen, depth + 1)}`).join(" ");
}

/** 模型错误统一翻成人话；未知错误也只给安全的中文兜底，不透传英文或服务商响应。 */
export function formatHumanReadableModelError(rawError: string | Error | unknown): HumanReadableModelError {
  let text = "";
  try { text = diagnosticText(rawError); } catch { /* 异常对象的属性也可能不可读，仍给安全的中文兜底。 */ }
  if (/DefaultModelNotConfigured|NarratorModelNotConfigured|DEFAULT_MODEL_NOT_CONFIGURED|MODEL_NOT_CONFIGURED|No default model is configured|未配.*默认模型|还没有配置写作模型|没有配置默认模型/iu.test(text)) {
    return {
      title: "还没有配置写作模型",
      advice: "AI 暂时无法回应。去「设置 › 模型」选择一个写作模型就能用。",
      actionKind: "open-model-settings",
    };
  }
  if (/context_length_exceeded|maximum context length|prompt is too long|context window|上下文.{0,8}(过长|太长|超出)/iu.test(text)) {
    return {
      title: "当前对话上下文太长，超出模型上限",
      advice: "请先压缩会话，或新开对话继续写；作品数据不会丢失。",
      actionKind: "compact-context",
    };
  }
  if (/finishReason["'\s:=]+length|reasoning[\s_-]+exhausted|ReasoningExhausted|推理.{0,8}耗尽|输出额度全花在推理/iu.test(text)) {
    return {
      title: "模型思考耗时过长占满了输出上限，正文未生成完",
      advice: "请在模型设置中调大最大输出长度，或换用较低思考强度的模型。",
      actionKind: "open-model-settings",
    };
  }
  if (/\b402\b|insufficient_quota|balance|余额不足|额度不足/iu.test(text)) {
    return {
      title: "模型服务商额度或余额不足",
      advice: "请到服务商处充值，或在模型设置中切换其他可用模型。",
      actionKind: "open-model-settings",
    };
  }
  if (/\b(?:401|403)\b|invalid_api_key|authentication|PERMISSION_DENIED|密钥.{0,8}(无效|过期)/iu.test(text)) {
    return {
      title: "模型密钥无效或已过期",
      advice: "请到「设置 › 模型」检查服务商 API Key 是否正确、有效且有模型访问权限。",
      actionKind: "open-model-settings",
    };
  }
  if (/\b429\b|rate[_ -]?limit|RESOURCE_EXHAUSTED|限流|请求太频繁/iu.test(text)) {
    return {
      title: "请求太频繁触发服务商限流",
      advice: "请稍等十几秒再试，或到模型设置切换备用模型。",
      actionKind: "retry",
    };
  }
  if (/ECONNREFUSED|ETIMEDOUT|fetch failed|timeout|timed out|network (?:down|error)|网络超时|连接被拒绝/iu.test(text)) {
    return {
      title: "连不上模型服务（网络超时或本地 Ollama/代理未启动）",
      advice: "请检查网络与代理；使用本地模型时，确认模型服务已经启动后重试。",
      actionKind: "retry",
    };
  }
  return {
    title: "模型暂时未能完成请求",
    advice: "请稍后重试；若反复出现，请到「设置 › 模型」检查服务连接或切换模型。已有作品数据不受影响。",
    actionKind: "retry",
  };
}
