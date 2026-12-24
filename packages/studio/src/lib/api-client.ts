import { clearRuntimeAuthentication, getRuntimeToken } from "@/app-next/runtime/auth";

const BASE = "/api";

export class ApiRequestError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, options?: { code?: string; status?: number }) {
    super(message);
    this.name = "ApiRequestError";
    this.code = options?.code;
    this.status = options?.status;
  }
}

export function buildApiUrl(path: string): string | null {
  const normalized = String(path ?? "").trim();
  if (!normalized) return null;
  if (normalized.startsWith(`${BASE}/`) || normalized === BASE) {
    return normalized;
  }
  return normalized.startsWith("/") ? `${BASE}${normalized}` : `${BASE}/${normalized}`;
}

export function deriveInvalidationPaths(path: string): ReadonlyArray<string> {
  const normalized = buildApiUrl(path);
  if (!normalized) return [];

  if (normalized === "/api/books/create") {
    return ["/api/books"];
  }

  if (normalized === "/api/project") {
    return ["/api/project"];
  }

  if (normalized.startsWith("/api/project/")) {
    return ["/api/project", normalized];
  }

  const bookAction = normalized.match(/^\/api\/books\/([^/]+)\/write-next$/);
  if (bookAction) {
    return ["/api/books", `/api/books/${bookAction[1]}`];
  }

  const chapterAction = normalized.match(/^\/api\/books\/([^/]+)\/chapters\/\d+\/(approve|reject)$/);
  if (chapterAction) {
    return ["/api/books", `/api/books/${chapterAction[1]}`];
  }

  if (/^\/api\/daemon\/(start|stop)$/.test(normalized)) {
    return ["/api/daemon"];
  }

  return [];
}

/**
 * 服务端解释有两种形态：一句话字符串，或项目约定的三段式对象
 * （whatHappened / whyItMatters / suggestedAction）。对象形态取「发生了什么 + 建议怎么做」。
 */
function formatExplanation(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!value || typeof value !== "object") return null;
  const record = value as {
    whatHappened?: unknown;
    suggestedAction?: unknown;
    what?: unknown;
    next?: unknown;
  };
  const parts = [record.whatHappened ?? record.what, record.suggestedAction ?? record.next]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map((part) => part.trim());
  return parts.length > 0 ? parts.join(" ") : null;
}

async function readErrorDetails(res: Response): Promise<{ message: string; code?: string }> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      // 优先用 explanation（发生了什么/建议怎么做），不要只丢短 error 标题。
      // 否则「套路不存在」会覆盖 fork 失败、冷启动超时、格式非法等多种情况。
      const json = await res.json() as {
        error?: unknown;
        explanation?: unknown;
        summary?: unknown;
        code?: unknown;
      };
      const explanation = formatExplanation(json.explanation);
      if (typeof json.error === "string" && json.error.trim()) {
        const errText = json.error.trim();
        const isMachineSlug = /^[a-z0-9_.-]+$/i.test(errText);
        return {
          message: explanation
            ? isMachineSlug || explanation === errText
              ? explanation
              : `${errText}：${explanation}`
            : errText,
          code:
            typeof json.code === "string" && json.code.trim()
              ? json.code
              : isMachineSlug
                ? errText
                : undefined,
        };
      }
      if (json.error && typeof json.error === "object") {
        const structured = json.error as { code?: unknown; message?: unknown };
        if (typeof structured.message === "string" && structured.message.trim()) {
          return {
            message: explanation
              ? `${structured.message.trim()}：${explanation}`
              : structured.message.trim(),
            code: typeof structured.code === "string" && structured.code.trim()
              ? structured.code
              : undefined,
          };
        }
      }
      if (explanation) {
        return {
          message: explanation,
          code: typeof json.code === "string" && json.code.trim() ? json.code : undefined,
        };
      }
      if (typeof json.summary === "string" && json.summary.trim()) {
        return {
          message: json.summary.trim(),
          code: typeof json.code === "string" && json.code.trim() ? json.code : undefined,
        };
      }
    } catch {
      // fall through
    }
  }
  return { message: `${res.status} ${res.statusText}`.trim() };
}

export async function fetchAuthorizedResponse(
  path: string,
  init: RequestInit = {},
  deps?: { readonly fetchImpl?: typeof fetch },
): Promise<Response> {
  const url = buildApiUrl(path);
  if (!url) {
    throw new Error("API path is required");
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const headers = new Headers(init.headers);
  const token = getRuntimeToken();
  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`);
  }

  const res = await fetchImpl(url, { ...init, headers });

  if (res.status === 401) {
    clearRuntimeAuthentication("unauthorized");
  }

  if (!res.ok) {
    const error = await readErrorDetails(res);
    throw new ApiRequestError(error.message, { code: error.code, status: res.status });
  }

  return res;
}

export async function fetchJson<T>(
  path: string,
  init: RequestInit = {},
  deps?: { readonly fetchImpl?: typeof fetch },
): Promise<T> {
  const res = await fetchAuthorizedResponse(path, init, deps);
  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await res.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  return await res.json() as T;
}

/**
 * 带 Bearer 鉴权拉取受保护的二进制媒体资源并返回 Object URL。
 * 供 `<img>` / `<video>` 使用，避免浏览器原生资源标签不带 Authorization 头而触发 401。
 */
export async function fetchAuthorizedMediaBlobUrl(
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const url = buildApiUrl(path);
  if (!url) return null;
  const headers = new Headers();
  const token = getRuntimeToken();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const res = await fetch(url, { headers, signal });
  if (!res.ok) return null;
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/** 鉴权读取本地大文件；不跟随重定向，也不接受整包降级。 */
export async function fetchAuthorizedRange(path: string, start: number, end: number, size: number, signal: AbortSignal) {
  const url = buildApiUrl(path);
  if (!url || start < 0 || end < start || end >= size) throw new Error("本地分段越界");
  const headers = new Headers({ Range: `bytes=${start}-${end}` });
  const token = getRuntimeToken();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(url, { headers, signal, redirect: "error", mode: "same-origin" });
  if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${start}-${end}/${size}`) {
    await response.body?.cancel();
    throw new Error("本地文件分段不匹配");
  }
  const data = await response.arrayBuffer();
  if (data.byteLength !== end - start + 1) throw new Error("本地文件分段不完整");
  return data;
}

/** react-query 缓存键：`["api", "/api/..."]`。前缀 ["api"] 可整树失效。 */
export function apiQueryKey(url: string): readonly ["api", string] {
  return ["api", url] as const;
}
