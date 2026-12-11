import { afterEach, describe, expect, it, vi } from "vitest";

import { forgetViewport, readSavedViewport, saveViewport } from "./canvas-viewport";

function memoryStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  return store;
}

afterEach(() => vi.unstubAllGlobals());

describe("画布视口记忆", () => {
  it("按键存取，只存平移与缩放", () => {
    const store = memoryStorage();
    saveViewport("book-1:causal", { x: 12.6, y: -40.2, zoom: 0.71234 });
    expect(readSavedViewport("book-1:causal")).toEqual({ x: 13, y: -40, zoom: 0.712 });
    expect(readSavedViewport("book-2:causal")).toBeNull();
    forgetViewport("book-1:causal");
    expect(store.size).toBe(0);
  });

  it("存的东西坏了、没给键、存储不可用时都退回默认视图，不抛错", () => {
    const store = memoryStorage();
    store.set("novelfork:canvas-viewport:bad", "{not json");
    store.set("novelfork:canvas-viewport:zero", JSON.stringify({ x: 0, y: 0, zoom: 0 }));
    expect(readSavedViewport("bad")).toBeNull();
    expect(readSavedViewport("zero")).toBeNull();
    expect(readSavedViewport(undefined)).toBeNull();

    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); },
    });
    expect(readSavedViewport("any")).toBeNull();
    expect(() => saveViewport("any", { x: 0, y: 0, zoom: 1 })).not.toThrow();
  });
});
