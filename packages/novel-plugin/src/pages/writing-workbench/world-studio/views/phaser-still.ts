import type { Game, Scene } from "phaser";

interface StillPhaserOptions {
  create: (scene: Scene, phaser: typeof import("phaser")) => void;
  /** 首帧和容器变更时调用，宽高均为画布物理像素。 */
  resize?: (scene: Scene, width: number, height: number, dpr: number) => void;
  onReady?: () => void;
  onError: () => void;
}

/** 工作台静态场景：Phaser 管理相机、显示列表与画布；交互由 React 接管，不注册全页输入或占用音频。 */
export function mountStillPhaser(host: HTMLElement, options: StillPhaserOptions) {
  let game: Game | undefined;
  let scene: Scene | undefined;
  let observer: ResizeObserver | undefined;
  let disposed = false;
  let ready = false;

  function destroy() {
    disposed = true;
    observer?.disconnect();
    window.removeEventListener("resize", resize);
    if (!game) return;
    // 引擎的默认纹理异步解码。此时先移除旧画布，等启动结束再销毁，避免回调触碰已释放的纹理。
    if (!game.isRunning) {
      game.canvas?.remove();
      return;
    }
    game.loop.stop();
    game.destroy(true);
    // Phaser 4.3 的 destroy 仅设 pendingDestroy。手动补一帧，立即释放显示列表、纹理和全局监听。
    game.step(performance.now(), 0);
    game = undefined;
    scene = undefined;
  }

  function fail() {
    if (disposed) return;
    destroy();
    options.onError();
  }

  function render() {
    if (!ready || disposed) return;
    try {
      game?.step(performance.now(), 0);
    } catch {
      fail();
    }
  }

  function resize() {
    if (!game || !scene || disposed) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(host.clientWidth * dpr));
    const height = Math.max(1, Math.round(host.clientHeight * dpr));
    if (ready && game.canvas.width === width && game.canvas.height === height) return;
    try {
      game.scale.resize(width, height);
      options.resize?.(scene, width, height, dpr);
      ready = true;
      render();
    } catch {
      fail();
    }
  }

  void import("phaser").then((phaser) => {
    if (disposed) return;
    // postBoot 在 loop.start 之前触发，微任务在浏览器派发首个自动帧前停止循环。
    function start() {
      if (disposed) return destroy();
      if (!game || !scene) return fail();
      game.loop.stop();
      try {
        options.create(scene, phaser);
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(resize);
          observer.observe(host);
        }
        window.addEventListener("resize", resize);
        resize();
        if (!disposed) options.onReady?.();
      } catch {
        fail();
      }
    }
    game = new phaser.Game({
      type: phaser.CANVAS, parent: host, width: 1, height: 1,
      canvasStyle: "display:block;width:100%;height:100%", transparent: true,
      scale: { expandParent: false }, input: false, audio: { noAudio: true }, autoFocus: false, banner: false,
      scene: { create(this: Scene) { scene = this; } },
      callbacks: { postBoot: () => queueMicrotask(start) },
    });
  }).catch(fail);
  return { render, destroy };
}
