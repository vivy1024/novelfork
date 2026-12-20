import type { Cameras, Renderer } from "phaser";
import { mountStillPhaser } from "./phaser-still";
import { playbackSpotlight, type PlaybackPoint, type PlaybackScene } from "./world-playback-scene";

type Camera = Cameras.Scene2D.Camera;

/** Phaser CanvasRenderer 已应用主相机变换。单个显示对象批绘，避免为数千个地名各分配一张纹理。 */
function drawPlayback(ctx: CanvasRenderingContext2D, camera: Camera, host: HTMLElement, model: PlaybackScene,
  dpr: number, fitZoom: number, focus?: string) {
  const style = getComputedStyle(host);
  const color = (token: string) => style.getPropertyValue(`--${token}`).trim() || style.color;
  const paper = color("card");
  const ink = color("foreground");
  const secondary = color("muted-foreground");
  const accent = color("primary");
  const blocked = color("destructive");
  const trail = color("chart-2");
  const related = playbackSpotlight(model, focus);
  const unit = dpr / camera.zoom;
  const view = camera.worldView;
  const { width, height } = model;
  const visible = ({ x, y }: PlaybackPoint) => x >= view.x - 16 * unit && x <= view.right + 16 * unit
    && y >= view.y - 16 * unit && y <= view.bottom + 16 * unit;
  ctx.save();
  ctx.fillStyle = model.fog ? color("muted") : paper;
  ctx.fillRect(0, 0, width, height);
  // 受限视角只在已知坐标周围揭开纸面，绝不把完整带字底图藏在遮罩下。
  if (model.fog) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    ctx.fillStyle = paper;
    for (const { point, major } of model.markers) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, major ? 145 : 110, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  ctx.lineWidth = unit;
  ctx.strokeStyle = secondary;
  ctx.globalAlpha = 0.12;
  ctx.beginPath();
  const grid = width / 16;
  for (let x = 0; x <= width; x += grid) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
  for (let y = 0; y <= height; y += grid) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
  ctx.stroke();
  ctx.strokeRect(0, 0, width, height);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `${14 * unit}px ${style.fontFamily}`;
  for (const zone of model.zones) {
    if (!zone.points.length) continue;
    ctx.beginPath();
    let cx = 0, cy = 0;
    for (const { x, y } of zone.points) {
      ctx.lineTo(x, y);
      cx += x;
      cy += y;
    }
    ctx.closePath();
    ctx.fillStyle = accent;
    if (zone.color) ctx.fillStyle = zone.color;
    ctx.globalAlpha = 0.12;
    ctx.fill();
    ctx.globalAlpha = related ? 0.2 : 0.6;
    ctx.fillStyle = ink;
    ctx.fillText(zone.name, cx / zone.points.length, cy / zone.points.length, unit * 144);
  }

  ctx.lineJoin = "round";
  for (const road of model.roads) {
    const a = road.from.point, b = road.to.point;
    if (!a || !b) continue;
    const hit = road.from.id === focus || road.to.id === focus;
    ctx.globalAlpha = hit ? 1 : related ? 0.18 : road.blocked ? 0.95 : 0.58;
    ctx.strokeStyle = road.blocked ? blocked : hit ? accent : secondary;
    ctx.lineWidth = (hit || road.blocked ? 2 : 1.25) * unit;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    if (!road.bidirectional || road.blocked) {
      ctx.save();
      ctx.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
      ctx.scale(unit, unit);
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (road.blocked) {
        ctx.moveTo(-5, -5); ctx.lineTo(5, 5);
        ctx.moveTo(-5, 5); ctx.lineTo(5, -5);
      } else {
        ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
        ctx.moveTo(-3, -4); ctx.lineTo(3, 0); ctx.lineTo(-3, 4);
      }
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.setLineDash([5 * unit, 4 * unit]);
  const trackColors = new Map<string, string>();
  const palette = [trail, color("chart-3"), color("chart-4"), color("chart-5")];
  ctx.lineWidth = 2 * unit;
  for (const { name, from, to } of model.tracks) {
    const a = from.point, b = to.point;
    if (!a || !b) continue;
    if (!trackColors.has(name)) trackColors.set(name, palette[trackColors.size % palette.length]!);
    ctx.strokeStyle = trackColors.get(name)!;
    ctx.globalAlpha = related && from.id !== focus && to.id !== focus ? 0.18 : 0.95;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo((a.x + b.x) / 2 + 12 * unit, (a.y + b.y) / 2 - 24 * unit, b.x, b.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const labels: PlaybackScene["markers"][number][] = [];
  for (const marker of model.markers) {
    const { id, point, major, residents, visits } = marker;
    if (!visible(point)) continue;
    const { x, y } = point;
    const selected = id === focus;
    const occupied = residents.length > 0;
    ctx.globalAlpha = related && !related.has(id) ? 0.2 : 1;
    ctx.fillStyle = selected || occupied ? accent : visits.length ? trail : ink;
    ctx.beginPath();
    ctx.arc(x, y, (selected || occupied ? 6 : major ? 4.5 : 3) * unit, 0, 2 * Math.PI);
    ctx.fill();
    if (selected || occupied) {
      ctx.lineWidth = 2 * unit;
      ctx.strokeStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, (selected ? 11 : 8.5) * unit, 0, 2 * Math.PI);
      ctx.stroke();
    }
    if (related ? related.has(id) : major || occupied || model.markers.length <= 24 || camera.zoom > fitZoom * 1.35) {
      labels.push(marker);
    }
  }
  // 同一屏格优先给选中点、在场人物、主城，避免远景地名挤成墨团。
  const priority = (site: typeof labels[number]) => site.id === focus ? 3 : site.residents.length ? 2 : site.major ? 1 : 0;
  labels.sort((a, b) => priority(b) - priority(a));
  const used = new Set<string>();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 4 * unit;
  ctx.strokeStyle = paper;
  ctx.font = `${13 * unit}px ${style.fontFamily}`;
  for (const { name, id, point: { x, y }, residents } of labels) {
    const key = `${Math.round(x / (unit * 88))}:${Math.round(y / (unit * 38))}`;
    if (used.has(key)) continue;
    used.add(key);
    ctx.fillStyle = id === focus ? accent : ink;
    const text = residents.length ? `${name} · ${residents[0]}${residents.length > 1 ? ` 等${residents.length}人` : ""}` : name;
    const ty = y + 22 * unit;
    ctx.strokeText(text, x, ty, 156 * unit);
    ctx.fillText(text, x, ty, 156 * unit);
  }
  ctx.restore();
}

export function mountPlaybackCanvas(host: HTMLElement, options: {
  onReady: () => void;
  onError: () => void;
  onSelect: (id: string) => void;
}) {
  let camera: Camera | undefined;
  let model: PlaybackScene;
  let selected: string | undefined;
  let hover: string | undefined;
  let drag: { pointerId: number; x: number; y: number; moved: boolean } | undefined;
  let dpr = 1, fitZoom = 1, frame = 0;
  const game = mountStillPhaser(host, {
    create(scene, phaser) {
      camera = scene.cameras.main.setOrigin(0, 0);
      class MapLayer extends phaser.GameObjects.GameObject {
        renderCanvas(renderer: Renderer.Canvas.CanvasRenderer) {
          if (camera) drawPlayback(renderer.currentContext, camera, host, model, dpr, fitZoom, hover ?? selected);
        }
      }
      scene.add.existing(new MapLayer(scene, "WorldPlayback"));
    },
    resize(_scene, width, height, pixelRatio) {
      dpr = pixelRatio;
      camera?.setSize(width, height);
      fit();
    },
    onReady: options.onReady,
    onError: options.onError,
  });

  function fit() {
    if (!camera) return;
    const { width, height } = camera;
    fitZoom = Math.min(width / model.width, height / model.height) * 0.85;
    camera.setZoom(fitZoom).setScroll((model.width - width / fitZoom) / 2, (model.height - height / fitZoom) / 2);
  }
  function redraw() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; game.render(); });
  }
  function pan(x: number, y: number) {
    if (!camera) return;
    const scale = dpr / camera.zoom;
    camera.setScroll(camera.scrollX + x * scale, camera.scrollY + y * scale);
    redraw();
  }
  function zoom(factor: number, x = host.clientWidth / 2, y = host.clientHeight / 2) {
    if (!camera) return;
    const next = Math.min(fitZoom * 24, Math.max(fitZoom * 0.5, camera.zoom * factor));
    const shift = dpr * (1 / camera.zoom - 1 / next);
    camera.setScroll(camera.scrollX + x * shift, camera.scrollY + y * shift).setZoom(next);
    redraw();
  }
  function hit(event: PointerEvent) {
    if (!camera) return;
    const rect = host.getBoundingClientRect();
    const scale = dpr / camera.zoom;
    const x = camera.scrollX + (event.clientX - rect.left) * scale;
    const y = camera.scrollY + (event.clientY - rect.top) * scale;
    let distance = (16 * scale) ** 2;
    let id: string | undefined;
    for (const marker of model.markers) {
      const d = (marker.point.x - x) ** 2 + (marker.point.y - y) ** 2;
      if (d < distance) { distance = d; id = marker.id; }
    }
    return id;
  }
  function highlight(id?: string) {
    if (hover === id) return;
    hover = id;
    host.style.cursor = id ? "pointer" : "grab";
    redraw();
  }
  const controls = new AbortController();
  const { signal } = controls;
  host.addEventListener("wheel", (event) => {
    if (!camera || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const rect = host.getBoundingClientRect();
    const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16);
    zoom(Math.exp(-Math.max(-200, Math.min(200, delta)) * 0.002), event.clientX - rect.left, event.clientY - rect.top);
  }, { signal, passive: false });
  host.addEventListener("pointerdown", (event) => {
    if (!camera || !event.isPrimary || event.button !== 0) return;
    host.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  }, { signal });
  host.addEventListener("pointermove", (event) => {
    if (!drag) return highlight(hit(event));
    if (drag.pointerId !== event.pointerId) return;
    const x = drag.x - event.clientX, y = drag.y - event.clientY;
    if (!drag.moved && x * x + y * y < 16) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: true };
    highlight();
    host.style.cursor = "grabbing";
    pan(x, y);
  }, { signal });
  host.addEventListener("pointerup", (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const id = !drag.moved && hit(event);
    drag = undefined;
    if (id) options.onSelect(id);
  }, { signal });
  host.addEventListener("lostpointercapture", () => { drag = undefined; host.style.cursor = "grab"; }, { signal });
  host.addEventListener("pointerleave", () => highlight(), { signal });
  const theme = new MutationObserver(redraw);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-nf-style", "style"] });
  return {
    update(next: PlaybackScene, id?: string) {
      const resized = !model || model.width !== next.width || model.height !== next.height;
      if (next !== model) { hover = undefined; drag = undefined; host.style.cursor = "grab"; }
      model = next;
      selected = id && model.sites.get(id)?.point ? id : undefined;
      if (resized) fit();
      // 切时点同步重绘，不让上一帧在新角色视角下闪现。
      game.render();
    },
    fit() { fit(); redraw(); },
    pan,
    zoom,
    destroy() {
      controls.abort();
      theme.disconnect();
      if (frame) cancelAnimationFrame(frame);
      game.destroy();
    },
  };
}
