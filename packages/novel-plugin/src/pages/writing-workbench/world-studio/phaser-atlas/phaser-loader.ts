/**
 * Phaser 4 按需加载器（单例）。
 *
 * - 通过动态 `import("phaser")` 延迟加载约 2 MB 的渲染引擎，避免阻塞首屏。
 * - 加载失败时清理失败缓存并抛出中文错误，允许调用方重试。
 * - 供后续架空世界地图视图、回放与试演共同复用（M0 仅提供，不改现有调用方）。
 */

export type PhaserModule = typeof import("phaser");
export type PhaserImportFn = () => Promise<PhaserModule>;

export class PhaserLoaderError extends Error {
  readonly causeError: unknown;

  constructor(message: string, causeError?: unknown) {
    super(message);
    this.name = "PhaserLoaderError";
    this.causeError = causeError;
  }
}

let cachedModule: PhaserModule | null = null;
let inflightPromise: Promise<PhaserModule> | null = null;
let customImporter: PhaserImportFn | null = null;

function defaultImporter(): Promise<PhaserModule> {
  return import("phaser");
}

function formatLoadErrorMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error ?? "未知错误");
  return `Phaser 渲染引擎加载失败：${detail}`;
}

/**
 * 注入自定义动态导入函数（主要用于单元测试），传 `null` 恢复默认 `import("phaser")`。
 */
export function setPhaserImporter(importer: PhaserImportFn | null): void {
  customImporter = importer;
}

/**
 * 返回已加载的 Phaser 模块；尚未加载时返回 `null`。
 */
export function getLoadedPhaser(): PhaserModule | null {
  return cachedModule;
}

/**
 * 按需加载 Phaser 4 模块（并发调用共享同一 Promise）。
 * 失败时会重置 inflight 状态，便于用户重试。
 */
export function loadPhaser(): Promise<PhaserModule> {
  if (cachedModule) {
    return Promise.resolve(cachedModule);
  }
  if (inflightPromise) {
    return inflightPromise;
  }

  const importer = customImporter ?? defaultImporter;
  inflightPromise = Promise.resolve()
    .then(() => importer())
    .then((mod) => {
      cachedModule = mod;
      return mod;
    })
    .catch((error: unknown) => {
      inflightPromise = null;
      throw new PhaserLoaderError(formatLoadErrorMessage(error), error);
    });

  return inflightPromise;
}

/**
 * 重置加载器缓存与进行中的 Promise（仅供测试或显式重载场景使用）。
 */
export function resetPhaserLoader(): void {
  cachedModule = null;
  inflightPromise = null;
  customImporter = null;
}
