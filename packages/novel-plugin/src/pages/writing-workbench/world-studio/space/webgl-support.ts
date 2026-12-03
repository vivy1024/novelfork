/**
 * WebGL 能力探测与渲染异常兜底。
 *
 * - `detectWebGLSupport()`：用临时 canvas 依次尝试 webgl2 / webgl，探测完立即用
 *   `WEBGL_lose_context` 主动释放上下文，避免浏览器因上下文数量上限回收真正的画布；
 *   无 DOM、jsdom、`--disable-webgl` 等环境一律安全返回 `{ supported: false }`。
 * - `WebGLErrorBoundary`：捕获 R3F 渲染期异常（着色器编译失败、驱动崩溃等），渲染降级视图。
 * - `watchWebGLContextLoss()`：监听 `webglcontextlost`，运行中丢失上下文时切到降级视图。
 */

import { Component, type ErrorInfo, type ReactNode } from "react";

export interface WebGLSupportResult {
  readonly supported: boolean;
  readonly version: "webgl2" | "webgl" | null;
  readonly reason?: string;
}

type LoseContextExt = { loseContext: () => void } | null;

function releaseContext(ctx: WebGLRenderingContext | WebGL2RenderingContext | null): void {
  if (!ctx) return;
  try {
    const ext = ctx.getExtension("WEBGL_lose_context") as LoseContextExt;
    ext?.loseContext();
  } catch {
    // 释放失败不影响探测结论。
  }
}

export function detectWebGLSupport(): WebGLSupportResult {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { supported: false, version: null, reason: "当前环境没有 DOM，无法创建 WebGL 画布。" };
  }
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent ?? "")) {
    return { supported: false, version: null, reason: "测试环境（jsdom）不提供 WebGL。" };
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const gl2 = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
    if (gl2) {
      releaseContext(gl2);
      return { supported: true, version: "webgl2" };
    }
    const gl = (canvas.getContext("webgl") ?? canvas.getContext("experimental-webgl")) as WebGLRenderingContext | null;
    if (gl) {
      releaseContext(gl);
      return { supported: true, version: "webgl" };
    }
    return { supported: false, version: null, reason: "显卡或浏览器未开启 WebGL（可能被禁用或驱动不支持）。" };
  } catch (error) {
    return {
      supported: false,
      version: null,
      reason: `创建 WebGL 上下文失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/** 监听画布上的 WebGL 上下文丢失；返回取消监听函数。 */
export function watchWebGLContextLoss(canvas: HTMLCanvasElement, onLost: (reason: string) => void): () => void {
  const handler = (event: Event) => {
    event.preventDefault();
    onLost("显卡上下文已丢失（驱动重置或资源不足）。");
  };
  canvas.addEventListener("webglcontextlost", handler, false);
  return () => canvas.removeEventListener("webglcontextlost", handler, false);
}

interface WebGLErrorBoundaryProps {
  readonly fallback: ReactNode | ((reason: string) => ReactNode);
  readonly onError?: (reason: string) => void;
  readonly children?: ReactNode;
}

interface WebGLErrorBoundaryState {
  readonly reason: string | null;
}

export class WebGLErrorBoundary extends Component<WebGLErrorBoundaryProps, WebGLErrorBoundaryState> {
  override state: WebGLErrorBoundaryState = { reason: null };

  static getDerivedStateFromError(error: unknown): WebGLErrorBoundaryState {
    return { reason: error instanceof Error ? error.message : String(error) };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    this.props.onError?.(error instanceof Error ? error.message : String(error));
  }

  override render(): ReactNode {
    if (this.state.reason !== null) {
      const { fallback } = this.props;
      return typeof fallback === "function" ? fallback(this.state.reason) : fallback;
    }
    return this.props.children ?? null;
  }
}
