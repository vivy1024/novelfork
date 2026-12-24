import { vi } from "vitest";
import type { AtlasStageCallbacks, AtlasStageData, AtlasStageHandle } from "./phaser-atlas/atlas-phaser-stage";
import { clientToScreen, worldToPos } from "./phaser-atlas/atlas-stage-input";

// jsdom 没有 WebGL。只暴露真正发给舞台的命中对象，不读取外壳草稿或自行推导权限。
const frames = new WeakMap<Element, AtlasStageData>();
export function stageFrame(): AtlasStageData {
  const stage = document.querySelector('[data-testid="test-atlas-stage"]');
  const frame = stage && frames.get(stage);
  if (!frame) throw new Error("地图舞台尚未就绪");
  return frame;
}

export function createAtlasStage(_phaser: unknown, host: HTMLElement, data: AtlasStageData, callbacks: AtlasStageCallbacks): AtlasStageHandle {
  const stage = document.createElement("div");
  stage.dataset.testid = "test-atlas-stage";
  host.append(stage);
  let zoom = 1;
  function update(next: AtlasStageData) {
    data = next;
    frames.set(stage, next);
    stage.replaceChildren();
    function target(type: string, id: string) {
      const hit = document.createElement("span");
      hit.dataset.testid = `stage-${type}-${id}`;
      stage.append(hit);
      return hit;
    }
    for (const loc of next.model.locations) {
      const hit = target("location", loc.id);
      hit.onclick = () => {
        host.focus();
        if (!callbacks.onPoint?.({ locationId: loc.id, pos: loc, clientX: loc.u * next.worldWidth, clientY: loc.v * next.worldHeight })) callbacks.onSelectLocation(loc.id);
      };
      hit.ondblclick = () => { if (loc.childMapId) callbacks.onDrillIntoMap?.(loc.childMapId); };
    }
    for (const route of next.model.routes) target("route", route.id).onclick = () => callbacks.onSelectRoute?.(route.id);
  }
  update(data);
  return {
    update, setCallbacks(next) { callbacks = next; },
    clientToPos(x, y) {
      const point = clientToScreen(x, y, host.getBoundingClientRect(), data.worldWidth, data.worldHeight);
      return point && worldToPos(point, data.worldWidth, data.worldHeight);
    },
    fit() { zoom = 1; }, zoomBy(factor) { zoom *= factor; },
    getStats: () => ({ zoom, fps: 0, frameCpuMs: 0, visibleIcons: data.model.locations.length, visibleLabels: data.model.labels.length, hiddenLabels: 0, cachedTiles: 0, pendingTiles: 0, tileScale: 1, lastBakeMs: 0, staticRebuilds: 0, glyphs: 0 }),
    cancelGesture: vi.fn(), setDraftPreview: vi.fn(), setAnnotations: vi.fn(), panBy: vi.fn(), view: vi.fn(), focusLocation: vi.fn(), screenOf: () => null,
    destroy() { frames.delete(stage); stage.remove(); },
  };
}
