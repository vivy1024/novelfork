// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { mountStillPhaser } from "./phaser-still";

// 只模拟 Phaser 的异步启动边界：手动结束纹理解码，检验回调与停帧销毁顺序。
const engine = vi.hoisted(() => ({ start: undefined as (() => void) | undefined, log: [] as string[] }));
vi.mock("phaser", () => ({
  CANVAS: 1,
  Game: class {
    canvas = document.createElement("canvas");
    isRunning = false;
    loop = { stop: () => engine.log.push("stop") };
    scale = { resize: (width: number, height: number) => { this.canvas.width = width; this.canvas.height = height; } };
    pendingDestroy = false;
    constructor(config: { parent: HTMLElement; scene: { create(): void }; callbacks: { postBoot(): void } }) {
      config.parent.append(this.canvas);
      engine.start = () => {
        config.scene.create();
        this.isRunning = true;
        config.callbacks.postBoot();
        engine.log.push("start");
      };
    }
    destroy() { this.pendingDestroy = true; }
    step() {
      if (this.pendingDestroy) this.canvas.remove();
      engine.log.push(this.pendingDestroy ? "destroy" : "render");
    }
  },
}));

beforeEach(() => { engine.log.length = 0; engine.start = undefined; });

function mount() {
  const host = document.createElement("div");
  const view = mountStillPhaser(host, {
    create: () => engine.log.push("create"),
    resize: () => engine.log.push("resize"),
    onReady: () => engine.log.push("ready"),
    onError: () => engine.log.push("error"),
  });
  return { host, view };
}

it("首帧前停止自动循环，只有显式请求才再画一帧；销毁后不响应重绘或窗口事件", async () => {
  const { host, view } = mount();
  await vi.waitFor(() => expect(engine.start).toBeDefined());
  engine.start!();
  await Promise.resolve();
  expect(engine.log).toEqual(["start", "stop", "create", "resize", "render", "ready"]);
  view.render();
  view.destroy();
  view.destroy();
  view.render();
  window.dispatchEvent(new Event("resize"));
  expect(engine.log.slice(6)).toEqual(["render", "stop", "destroy"]);
  expect(host.childElementCount).toBe(0);
});

it("纹理解码尚未完成时切走，立即移除画布，迟到启动只释放引擎", async () => {
  const { host, view } = mount();
  await vi.waitFor(() => expect(engine.start).toBeDefined());
  view.destroy();
  expect(host.childElementCount).toBe(0);
  engine.start!();
  await Promise.resolve();
  expect(engine.log).toEqual(["start", "stop", "destroy"]);
});
