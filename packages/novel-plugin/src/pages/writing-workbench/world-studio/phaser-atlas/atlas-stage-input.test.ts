import { describe, expect, it, vi } from "vitest";
import { clientToScreen, createAtlasGesture, worldToPos, type AtlasInputCallbacks, type AtlasStagePoint } from "./atlas-stage-input";

const pointer = (x: number, y = 20, pointerId = 1) => ({ clientX: x, clientY: y, pointerId });
function harness(locationId: string | null = "城") {
  const callbacks = {
    onPoint: vi.fn<NonNullable<AtlasInputCallbacks["onPoint"]>>(),
    onDragStart: vi.fn<NonNullable<AtlasInputCallbacks["onDragStart"]>>(),
    onDragMove: vi.fn(), onDragEnd: vi.fn(), onDragCancel: vi.fn(),
  };
  const host = {
    callbacks: () => callbacks,
    point: (e: ReturnType<typeof pointer>, id = locationId): AtlasStagePoint | null => {
      const pos = worldToPos({ x: e.clientX, y: e.clientY }, 100, 100);
      return pos && { clientX: e.clientX, clientY: e.clientY, locationId: id, pos };
    },
    preview: vi.fn(), pan: vi.fn(), select: vi.fn(),
  };
  const gesture = createAtlasGesture(host);
  return { ...callbacks, ...host, ...gesture };
}

describe("舞台坐标", () => {
  it("按逻辑像素换算带偏移、经过 CSS 缩放的画布，不裁切图外点", () => {
    const rect = { left: 200, top: 50, width: 800, height: 300 };
    expect(clientToScreen(600, 200, rect, 400, 150)).toEqual({ x: 200, y: 75 });
    expect(clientToScreen(1000, 350, rect, 400, 150)).toEqual({ x: 400, y: 150 });
    expect(clientToScreen(1001, 350, rect, 400, 150)).toBeNull();
    expect(clientToScreen(0, 0, { ...rect, width: 0 }, 400, 150)).toBeNull();
    expect(worldToPos({ x: 0, y: 150 }, 400, 150)).toEqual({ u: 0, v: 1 });
    expect(worldToPos({ x: 401, y: 150 }, 400, 150)).toBeNull();
  });
});

describe("工具捕获与默认导航互斥", () => {
  it("小幅抖动仍为点选，可由工具消费；未消费则走默认选择", () => {
    const h = harness(null);
    h.onPoint.mockReturnValueOnce(true);
    h.down(pointer(50)); h.move(pointer(53)); h.up(pointer(52));
    expect(h.onPoint).toHaveBeenCalledWith(expect.objectContaining({ locationId: null, pos: { u: 0.52, v: 0.2 } }));
    expect(h.select).not.toHaveBeenCalled();
    h.down(pointer(50)); h.up(pointer(50));
    expect(h.select).toHaveBeenCalledOnce();
    expect(h.pan).not.toHaveBeenCalled();
    expect(h.onDragStart).not.toHaveBeenCalled();
  });

  it("边缘点击不跨越地图：图外按下或短距离拖出再返回都不派发", () => {
    const h = harness();
    h.down(pointer(-1)); h.up(pointer(1));
    h.down(pointer(1)); h.move(pointer(-1)); h.up(pointer(1));
    expect(h.onPoint).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it("拖动仅预览；松手一次交付终点，不平移或点选", () => {
    const h = harness();
    h.onDragStart.mockReturnValue(true);
    h.down(pointer(50)); h.move(pointer(56)); h.move(pointer(70, 90, 2)); h.up(pointer(75)); h.up(pointer(75));
    expect(h.onDragStart.mock.calls[0]?.[0].pos.u).toBe(0.5);
    expect(h.onDragMove).toHaveBeenCalledTimes(1);
    expect(h.preview.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ locationId: "城", pos: { u: 0.56, v: 0.2 } }));
    expect(h.preview).toHaveBeenLastCalledWith(null);
    expect(h.onDragEnd).toHaveBeenCalledOnce();
    expect(h.onDragEnd).toHaveBeenCalledWith(expect.objectContaining({ pos: { u: 0.75, v: 0.2 } }));
    expect(h.pan).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it.each(["拖出界", "图外松手", "显式取消"])("%s 后返回画布不恢复提交", (action) => {
    const h = harness(); h.onDragStart.mockReturnValue(true);
    h.down(pointer(50)); h.move(pointer(60));
    if (action === "显式取消") h.cancel();
    else if (action === "图外松手") h.up(pointer(130));
    else h.move(pointer(130));
    h.move(pointer(65)); h.up(pointer(65)); h.cancel();
    expect(h.preview).toHaveBeenLastCalledWith(null);
    expect(h.onDragCancel).toHaveBeenCalledOnce();
    expect(h.onDragCancel).toHaveBeenCalledWith(expect.objectContaining({ pos: { u: 0.6, v: 0.2 } }));
    expect(h.onDragEnd).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it("未接管时保留平移；来自画布留白的拖动不启动编辑", () => {
    const h = harness();
    h.down(pointer(10)); h.move(pointer(20)); h.up(pointer(25));
    expect(h.pan.mock.calls).toEqual([[10, 0], [5, 0]]);
    h.down(pointer(-10)); h.up(pointer(10));
    expect(h.onDragStart).toHaveBeenCalledTimes(1);
    expect(h.pan).toHaveBeenLastCalledWith(20, 0);
    expect(h.select).not.toHaveBeenCalled();
  });
});
