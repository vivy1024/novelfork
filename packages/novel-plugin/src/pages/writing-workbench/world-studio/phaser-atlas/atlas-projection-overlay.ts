import type { AtlasSceneLabel, AtlasSceneModel, AtlasSceneTrack } from "./atlas-scene-model";
import type { AtlasTheme } from "./atlas-theme";

/** 雾面只从场景里已经披露的落点开孔，不按未披露地点的位置画雾。 */
export function projectionFog(model: AtlasSceneModel) {
  if (model.perspectiveMode !== "pov") return null;
  return model.locations.flatMap(({ disclosureState: state, kind, u, v }) => {
    if (state !== "revealed" && state !== "rumored") return [];
    const radius = kind === "capital" ? 185 : kind === "city" || kind === "sect" ? 145 : kind === "port" || kind === "landmark" ? 125 : 110;
    return [{ u, v, radius, rumored: state === "rumored" }];
  });
}

/** 软雾不需要瓦片级分辨率；长边限幅，避免大地图创建巨型纹理。 */
export function paintProjectionFog(holes: NonNullable<ReturnType<typeof projectionFog>>, width: number, height: number, theme: AtlasTheme) {
  const scale = Math.min(1, 1024 / Math.max(1, width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.scale(canvas.width / width, canvas.height / height);
  ctx.fillStyle = theme.dark ? theme.background : theme.foreground;
  ctx.globalAlpha = 0.56;
  ctx.fillRect(0, 0, width, height);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "destination-out";
  for (const hole of holes) {
    const x = hole.u * width, y = hole.v * height, r = hole.radius * (hole.rumored ? 0.78 : 1);
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, `rgba(0,0,0,${hole.rumored ? 0.62 : 1})`);
    gradient.addColorStop(0.68, `rgba(0,0,0,${hole.rumored ? 0.48 : 0.96})`);
    gradient.addColorStop(1, "transparent");
    ctx.fillStyle = gradient;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.strokeStyle = theme.warning;
  ctx.globalAlpha = 0.65;
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 5]);
  for (const hole of holes) {
    if (!hole.rumored) continue;
    ctx.beginPath();
    ctx.arc(hole.u * width, hole.v * height, hole.radius * 0.58, 0, Math.PI * 2);
    ctx.stroke();
  }
  return canvas;
}

/** 近景在图标下侧标出角色和记录章号；空心标识表示上次记录，而非断言仍在此地。 */
export function projectionTrackLabels(tracks: readonly AtlasSceneTrack[], offsetV: number): AtlasSceneLabel[] {
  return tracks.flatMap(({ characterName, points }, index) => {
    const last = points.at(-1);
    if (!last) return [];
    const note = last.staleSinceChapter === undefined ? "" : last.staleSinceChapter === last.chapterNumber ? " · 手标待复核" : " · 上次确认";
    return [{ id: `\0track:${index}`, text: `${characterName} · 第${last.chapterNumber}章${note}`, u: last.u, v: last.v + offsetV,
      selected: false, hovered: false, tier: 2 as const, priority: last.staleSinceChapter !== undefined ? -2 : -1 }];
  });
}
