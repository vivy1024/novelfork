import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getLoadedPhaser,
  loadPhaser,
  PhaserLoaderError,
  resetPhaserLoader,
  setPhaserImporter,
  type PhaserModule,
} from "./phaser-loader";

describe("phaser-loader", () => {
  afterEach(() => {
    resetPhaserLoader();
  });

  it("并发多次调用只触发一次动态导入并缓存单例", async () => {
    const fakePhaser = { VERSION: "4.3.0" } as unknown as PhaserModule;
    const importer = vi.fn(async () => fakePhaser);
    setPhaserImporter(importer);

    expect(getLoadedPhaser()).toBeNull();
    const [a, b, c] = await Promise.all([loadPhaser(), loadPhaser(), loadPhaser()]);
    expect(a).toBe(fakePhaser);
    expect(b).toBe(fakePhaser);
    expect(c).toBe(fakePhaser);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(getLoadedPhaser()).toBe(fakePhaser);
  });

  it("加载失败时抛出包含中文说明的 PhaserLoaderError 且下次调用可重试成功", async () => {
    const fakePhaser = { VERSION: "4.3.0" } as unknown as PhaserModule;
    const importer = vi
      .fn<() => Promise<PhaserModule>>()
      .mockRejectedValueOnce(new Error("network offline"))
      .mockResolvedValueOnce(fakePhaser);
    setPhaserImporter(importer);

    await expect(loadPhaser()).rejects.toMatchObject({
      name: "PhaserLoaderError",
      message: expect.stringContaining("Phaser 渲染引擎加载失败"),
    });
    expect(getLoadedPhaser()).toBeNull();

    await expect(loadPhaser()).resolves.toBe(fakePhaser);
    expect(importer).toHaveBeenCalledTimes(2);
    expect(getLoadedPhaser()).toBe(fakePhaser);
  });

  it("resetPhaserLoader 后会清空缓存并重新导入", async () => {
    const first = { VERSION: "4.3.0-a" } as unknown as PhaserModule;
    const second = { VERSION: "4.3.0-b" } as unknown as PhaserModule;
    const importer1 = vi.fn(async () => first);
    const importer2 = vi.fn(async () => second);

    setPhaserImporter(importer1);
    expect(await loadPhaser()).toBe(first);
    expect(importer1).toHaveBeenCalledTimes(1);

    resetPhaserLoader();
    expect(getLoadedPhaser()).toBeNull();

    setPhaserImporter(importer2);
    expect(await loadPhaser()).toBe(second);
    expect(importer2).toHaveBeenCalledTimes(1);
  });
});
