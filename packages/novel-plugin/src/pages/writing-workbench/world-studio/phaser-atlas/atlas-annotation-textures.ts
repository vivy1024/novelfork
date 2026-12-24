import type { GameObjects, Scene, Textures } from "phaser";
import type { WorldMapAnnotation } from "../world-map-client-types";
import { paintPhaserAnnotations } from "./PhaserAtlasAnnotations";

export interface AtlasAnnotationState {
  readonly annotations: readonly WorldMapAnnotation[];
  readonly draft: WorldMapAnnotation | null;
  readonly width: number;
  readonly height: number;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly dark: boolean;
}

/** 历史标注与正在编辑的一笔独立缓存。相机只变换精灵，不触发重画或上传。 */
export function createAtlasAnnotationTextures(scene: Scene) {
  function layer(key: string, depth: number) {
    let texture: Textures.CanvasTexture | null = null;
    let sprite: GameObjects.Image | null = null;
    let previous: readonly WorldMapAnnotation[] | WorldMapAnnotation | null = null;
    let dark: boolean | undefined;
    function clear() {
      sprite?.destroy(); sprite = null;
      if (texture) scene.textures.remove(key);
      texture = null; previous = null;
    }
    return (items: AtlasAnnotationState["annotations"] | AtlasAnnotationState["draft"], state: AtlasAnnotationState | null) => {
      if (!items || !state || (Array.isArray(items) && !items.length)) { if (texture) clear(); return; }
      if (texture && (texture.width !== state.width || texture.height !== state.height)) clear();
      if (!texture) {
        texture = scene.textures.createCanvas(key, state.width, state.height);
        if (!texture) return;
        sprite = scene.add.image(0, 0, key).setOrigin(0, 0).setDepth(depth);
      }
      sprite?.setDisplaySize(state.worldWidth, state.worldHeight);
      if (items === previous && state.dark === dark) return;
      paintPhaserAnnotations(texture.canvas, Array.isArray(items) ? items : [items as WorldMapAnnotation], state.dark);
      texture.refresh(); previous = items; dark = state.dark;
    };
  }
  const committed = layer("atlas-annotations", 2);
  const preview = layer("atlas-annotation-preview", 3);
  return (state: AtlasAnnotationState | null) => {
    committed(state?.annotations ?? null, state);
    preview(state?.draft ?? null, state);
  };
}
