/**
 * 服务端外发请求的共享工具：默认域名解析、内网逃生口与手动重定向。
 *
 * 地址判定（协议白名单、内网网段、DNS 结果逐个核对）复用 net-guard.ts 的 checkPublicHttpEndpoint，
 * 这里只补服务端才有的部分：
 * - defaultResolveHost：node:dns 的 lookup(host, { all: true })，带超时；懒加载 node:dns，
 *   避免把 Node 内置模块带进经 engine / routes barrel 进入浏览器打包的路径。
 * - isPrivateOutboundAllowed：环境变量 NOVELFORK_ALLOW_PRIVATE_OUTBOUND=1 时放行内网目标，
 *   供本机自建的 Webhook 自动化服务使用，默认关闭。
 * - fetchWithManualRedirects：redirect: "manual"，3xx 由调用方决定是失败还是逐跳复核后跟随；
 *   跟随到与授权源不同的 origin 时去掉 Authorization，防止密钥被重定向带走。
 *
 * 适用口径：书籍用户可配置的目标（工作流 Webhook 执行器）必须走公网校验；管理员配置的
 * 媒体 Provider（本机 ComfyUI 127.0.0.1:8188 很常见）只做协议白名单。
 */

import { checkPublicHttpEndpoint, isHttpEndpoint, type HostResolver, type PublicEndpointCheck } from "./net-guard.js";

const DNS_LOOKUP_TIMEOUT_MS = 5_000;

/** 默认域名解析：返回全部地址供逐个核对；超时视为失败（调用方按「不可用」处理）。 */
export const defaultResolveHost: HostResolver = async (hostname) => {
  const { lookup } = await import("node:dns/promises");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answers = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dns lookup timeout")), DNS_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return answers.map((answer) => answer.address);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export const ALLOW_PRIVATE_OUTBOUND_ENV = "NOVELFORK_ALLOW_PRIVATE_OUTBOUND";

/** 内网逃生口：NOVELFORK_ALLOW_PRIVATE_OUTBOUND 为 1 / true 时放行内网目标（仍只允许 http/https）。 */
export function isPrivateOutboundAllowed(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env[ALLOW_PRIVATE_OUTBOUND_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * 书籍用户可配置目标的地址校验：逃生口开启时只做协议白名单，否则走完整公网校验
 * （字面内网地址 + DNS 解析结果逐个核对，解析失败按不可用处理）。
 */
export async function checkUserOutboundUrl(
  url: string,
  options: { readonly resolveHost?: HostResolver; readonly allowPrivate?: boolean } = {},
): Promise<PublicEndpointCheck> {
  const allowPrivate = options.allowPrivate ?? isPrivateOutboundAllowed();
  if (allowPrivate) {
    return isHttpEndpoint(url) ? { ok: true } : { ok: false, reason: "protocol" };
  }
  return checkPublicHttpEndpoint(url, options.resolveHost ?? defaultResolveHost);
}

/** redirect: "manual" 时 Bun/Node 返回原始 3xx；浏览器返回 type 为 opaqueredirect、status 为 0 的响应。 */
export function isRedirectResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

export class OutboundRedirectError extends Error {
  readonly code: "REDIRECT_NOT_ALLOWED" | "TOO_MANY_REDIRECTS" | "REDIRECT_TARGET_REJECTED";
  constructor(code: OutboundRedirectError["code"], message: string) {
    super(message);
    this.name = "OutboundRedirectError";
    this.code = code;
  }
}

/** 两个地址是否同源（协议 + 主机 + 端口）；任一解析失败视为不同源。不用字符串前缀比较。 */
export function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export interface ManualRedirectFetchOptions {
  readonly fetchImpl?: typeof fetch;
  /** 最多跟随的重定向次数；0 表示遇到 3xx 即抛 REDIRECT_NOT_ALLOWED。 */
  readonly maxRedirects?: number;
  /** 每一跳（含首跳）的地址校验，返回 false 时抛 REDIRECT_TARGET_REJECTED（首跳由调用方事先校验）。 */
  readonly validateHop?: (url: string) => boolean | Promise<boolean>;
  /** Authorization 只发往该 origin；跟随到其他 origin 时去掉。未提供时按首跳地址的 origin。 */
  readonly authorizedOrigin?: string;
}

/**
 * 只用于 GET 类请求：手动处理重定向，逐跳校验地址，跨源时去掉 Authorization。
 * 非 GET 请求带请求体，跟随重定向等于把载荷转发到未经授权的地址，调用方应传 maxRedirects: 0。
 */
export async function fetchWithManualRedirects(
  url: string,
  init: RequestInit & { readonly headers?: Record<string, string> },
  options: ManualRedirectFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = Math.max(0, options.maxRedirects ?? 0);
  const authorizedOrigin = options.authorizedOrigin ?? url;
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (!isSameOrigin(current, authorizedOrigin)) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "authorization") delete headers[key];
      }
    }
    const response = await fetchImpl(current, { ...init, headers, redirect: "manual" });
    if (!isRedirectResponse(response)) return response;
    await response.body?.cancel().catch(() => {});
    if (maxRedirects === 0) {
      throw new OutboundRedirectError("REDIRECT_NOT_ALLOWED", `目标返回了重定向（HTTP ${response.status}），已按失败处理。`);
    }
    if (hop >= maxRedirects) {
      throw new OutboundRedirectError("TOO_MANY_REDIRECTS", `重定向超过 ${maxRedirects} 次，已停止跟随。`);
    }
    const location = response.headers.get("location");
    let next: string;
    try {
      next = new URL(location ?? "", current).toString();
    } catch {
      throw new OutboundRedirectError("REDIRECT_TARGET_REJECTED", "重定向地址无法解析，已停止跟随。");
    }
    if (!location || !isHttpEndpoint(next) || (options.validateHop && !(await options.validateHop(next)))) {
      throw new OutboundRedirectError("REDIRECT_TARGET_REJECTED", "重定向目标未通过地址校验，已停止跟随。");
    }
    current = next;
  }
}
