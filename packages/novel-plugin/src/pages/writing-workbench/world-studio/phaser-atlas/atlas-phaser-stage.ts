/**
 * Phaser 地图舞台：把场景模型画到 WebGL 画布上（框架无关，React 只做包装）。
 *
 * 图层（自下而上）：
 *   0  静态瓦片（底图 / 地形 / 区域 / 路线，按档位烘焙，数据变化才重建）
 *   5  动态线层（选中 / 高亮 / 本章变化路线、角色轨迹）
 *   10 地点图标（对象池，按 M0 视野裁剪与缩放分级）
 *   14 选中与悬停圈
 *   20 中文标签（BitmapText + 动态字形图集，M0 网格避让）
 */

import type { GameObjects, Game, Textures } from "phaser";
import type { Pos2D } from "../world-map-client-types";
import { clientToScreen, createAtlasGesture, worldToPos, type AtlasInputCallbacks, type AtlasStagePoint } from "./atlas-stage-input";
import type { CanvasHighlightKind } from "../../canvas-kit";
import type { AtlasSceneLocation, AtlasSceneModel, AtlasSceneRoute, AtlasSceneTrack } from "./atlas-scene-model";
import { hexToNumber, terrainPaletteFromTheme, type AtlasTheme } from "./atlas-theme";
import {
  computeLodZoom,
  iconAlphaFor,
  iconFrameFor,
  lodOverridesFor,
  pickNearestLocation,
  routeEndpointMinScale,
  routeMinScaleFor,
} from "./atlas-view-model";
import { createAtlasAnnotationTextures, type AtlasAnnotationState } from "./atlas-annotation-textures";
import { CjkGlyphAtlas } from "./cjk-glyph-atlas";
import { paintProjectionFog, projectionFog, projectionTrackLabels } from "./atlas-projection-overlay";
import { layoutAtlasLabels } from "./label-collision";
import { layoutRegionArcs, type AtlasRegionRun } from "./atlas-region-labels";
import { cullAtlasScene } from "./lod-culling";
import type { PhaserModule } from "./phaser-loader";
import {
  bakeStaticTile,
  buildStaticScene,
  chooseTileScale,
  computeStaticLayerSignature,
  pickStaticRoute,
  planVisibleTiles,
  TileLruCache,
  type BakeContext,
  type StaticLayerStyle,
  type StaticScene,
  type StaticTerrainLayer,
  type StaticTile,
} from "./static-layer-cache";

export type { AtlasStagePoint } from "./atlas-stage-input";

export interface AtlasDraftPreview {
  readonly kind: "route" | "zone" | "brush";
  readonly points: readonly Pos2D[];
  readonly radius?: number;
  readonly patches?: readonly (Pos2D & { readonly radius: number })[];
}

export interface AtlasStageData {
  readonly model: AtlasSceneModel;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly terrain: StaticTerrainLayer | null;
  readonly basemap: { readonly key: string; readonly image: CanvasImageSource; readonly width: number; readonly height: number } | null;
  readonly theme: AtlasTheme;
  /** 已按时间轴过滤的角色足迹。 */
  readonly tracks: readonly AtlasSceneTrack[];
  readonly routeColor: (route: AtlasSceneRoute) => string | undefined;
  readonly reducedMotion: boolean;
  readonly thematicColors?: ReadonlyMap<string, string>;
  readonly sketchGrid?: boolean;
}

export interface AtlasStageCallbacks extends AtlasInputCallbacks {
  /** 笔刷、区域等工具接管地点上的拖动时可关闭地点影像。 */
  readonly previewLocationDrag?: boolean;
  readonly onSelectLocation: (id: string | null) => void;
  readonly onDrillIntoMap?: (childMapId: string) => void;
  readonly onSelectRoute?: (routeId: string) => void;
  readonly onHoverLocation?: (id: string | null) => void;
  readonly onError?: (message: string) => void;
}

export interface AtlasStageStats {
  readonly fps: number;
  readonly frameCpuMs: number;
  readonly zoom: number;
  readonly visibleIcons: number;
  readonly visibleLabels: number;
  readonly hiddenLabels: number;
  readonly cachedTiles: number;
  readonly pendingTiles: number;
  readonly tileScale: number;
  readonly lastBakeMs: number;
  readonly staticRebuilds: number;
  readonly glyphs: number;
}

export interface AtlasStageHandle {
  update(data: AtlasStageData): void;
  setCallbacks(callbacks: AtlasStageCallbacks): void;
  clientToPos(clientX: number, clientY: number): Pos2D | null;
  cancelGesture(): void;
  setDraftPreview(preview: AtlasDraftPreview | null): void;
  setAnnotations(state: AtlasAnnotationState | null): void;
  fit(): void;
  zoomBy(factor: number): void;
  panBy(dxScreen: number, dyScreen: number): void;
  /** 相机定位到世界坐标（压测与外部聚焦用）。 */
  view(x: number, y: number, zoom: number): void;
  focusLocation(id: string): void;
  getStats(): AtlasStageStats;
  /** 地点在画布内的屏幕坐标（浮层定位用）；不可见时返回 null。 */
  screenOf(id: string): { x: number; y: number } | null;
  destroy(): void;
}

const ICON_CELL = 64;
const ICON_PX = [20, 14, 11, 8] as const;
const FONT_CELL = 36;
const LABEL_FONT_PX: readonly [number, number, number, number] = [16, 14, 13, 12];
const MAX_ZOOM = 16;
const TILE_CACHE_LIMIT = 40;
const TILE_BAKE_BUDGET_MS = 10;
const ICON_FRAMES = ["t0", "t1", "t2", "t3", "t0i", "t1i", "t2i", "t3i"] as const;

function highlightColor(theme: AtlasTheme, kind: CanvasHighlightKind | undefined): number {
  switch (kind) {
    case "created": return hexToNumber(theme.success);
    case "changed": return hexToNumber(theme.warning);
    case "removed": return hexToNumber(theme.destructive);
    default: return hexToNumber(theme.primary);
  }
}

function tierSignature(locations: readonly AtlasSceneLocation[]): string {
  let h = 0x811c9dc5;
  for (const loc of locations) {
    for (let i = 0; i < loc.id.length; i++) h = Math.imul(h ^ loc.id.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ (48 + loc.tier), 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export async function createAtlasStage(
  phaser: PhaserModule,
  parent: HTMLElement,
  initial: AtlasStageData,
  initialCallbacks: AtlasStageCallbacks,
): Promise<AtlasStageHandle> {
  const Phaser = ((phaser as unknown as { default?: PhaserModule }).default ?? phaser) as PhaserModule;
  let callbacks = initialCallbacks;
  let data = initial;
  let disposed = false;

  // ── 帧耗时统计 ──
  let tPrestep = 0;
  let frameCpuMs = 0;

  class AtlasScene extends Phaser.Scene {
    staticScene: StaticScene | null = null;
    staticRebuilds = 0;
    applyAnnotations?: ReturnType<typeof createAtlasAnnotationTextures>;
    tiles!: TileLruCache<{ image: GameObjects.Image; tile: StaticTile }>;
    tileSeq = 0;
    pendingTiles: StaticTile[] = [];
    shownTileScale = 0;
    lastBakeMs = 0;
    bakeCanvas: HTMLCanvasElement | null = null;
    iconPool: GameObjects.Image[] = [];
    iconCount = 0;
    labelPool: GameObjects.BitmapText[] = [];
    labelCount = 0;
    regionGlyphPool: GameObjects.BitmapText[] = [];
    regionGlyphCount = 0;
    regionLabelCount = 0;
    regionLayout?: { source: AtlasSceneModel["regionLabels"]; width: number; height: number; zoom: number; runs: AtlasRegionRun[] };
    hiddenLabels = 0;
    glyphs = new CjkGlyphAtlas({ maxGlyphs: 2048, cellSize: FONT_CELL, atlasCols: 64 });
    glyphTex: Textures.CanvasTexture | null = null;
    fontData: { font: string; size: number; lineHeight: number; retroFont: boolean; chars: Record<number, unknown> } | null = null;
    themeKey = "";
    overlay!: GameObjects.Graphics;
    trackHeads!: GameObjects.Graphics;
    fog?: GameObjects.Image;
    fogKey = "";
    ring!: GameObjects.Graphics;
    visible: readonly AtlasSceneLocation[] = [];
    lastViewKey = "";
    dataVersion = 0;
    hoveredId: string | null = null;
    selectedId: string | null = null;
    gesture?: ReturnType<typeof createAtlasGesture>;
    detachInput?: () => void;
    draftLayer!: GameObjects.Graphics;
    draft: AtlasDraftPreview | null = null;
    draftKey = "";
    ghost?: GameObjects.Image;
    lastClick: { id: string; at: number } | null = null;
    fitted = false;

    constructor() {
      super("atlas");
    }

    create() {
      this.tiles = new TileLruCache(TILE_CACHE_LIMIT, (key, entry) => {
        entry.image.destroy();
        if (this.textures.exists(key)) this.textures.remove(key);
      });
      this.applyAnnotations = createAtlasAnnotationTextures(this);
      this.overlay = this.add.graphics().setDepth(5);
      this.trackHeads = this.add.graphics().setDepth(12);
      this.ring = this.add.graphics().setDepth(14);
      this.draftLayer = this.add.graphics().setDepth(15);
      this.applyTheme();
      this.applyData();
      this.setupInput();
      this.scale.on("resize", () => {
        this.lastViewKey = "";
        if (!this.fitted) this.fit();
      });
      this.fit();
    }

    // ── 主题资源：背景、图标纹理、字形图集 ──
    applyTheme() {
      const theme = data.theme;
      if (theme.key === this.themeKey) return;
      this.themeKey = theme.key;
      this.cameras.main.setBackgroundColor(theme.dark ? theme.background : theme.card);
      this.buildIconTexture(theme);
      this.buildGlyphFont(theme);
    }

    buildIconTexture(theme: AtlasTheme) {
      const key = "atlas-icons";
      if (this.textures.exists(key)) this.textures.remove(key);
      const canvas = document.createElement("canvas");
      canvas.width = ICON_CELL * ICON_FRAMES.length;
      canvas.height = ICON_CELL;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const ink = theme.foreground;
      const paper = theme.dark ? theme.background : theme.card;
      ICON_FRAMES.forEach((frame, i) => {
        const inferred = frame.endsWith("i");
        const tier = Number(frame[1]);
        ctx.save();
        ctx.translate(i * ICON_CELL + ICON_CELL / 2, ICON_CELL / 2);
        ctx.globalAlpha = inferred ? 0.85 : 1;
        if (tier === 0) {
          ctx.beginPath();
          ctx.arc(0, 0, 26, 0, Math.PI * 2);
          ctx.fillStyle = paper;
          ctx.fill();
          ctx.lineWidth = 5;
          ctx.strokeStyle = theme.destructive;
          ctx.stroke();
          ctx.rotate(Math.PI / 4);
          ctx.fillStyle = theme.destructive;
          ctx.fillRect(-12, -12, 24, 24);
        } else if (tier === 1) {
          ctx.fillStyle = paper;
          ctx.strokeStyle = ink;
          ctx.lineWidth = 7;
          ctx.fillRect(-20, -20, 40, 40);
          ctx.strokeRect(-20, -20, 40, 40);
          ctx.fillStyle = ink;
          ctx.fillRect(-7, -7, 14, 14);
        } else if (tier === 2) {
          ctx.beginPath();
          ctx.arc(0, 0, 20, 0, Math.PI * 2);
          ctx.fillStyle = paper;
          ctx.fill();
          ctx.lineWidth = 8;
          ctx.strokeStyle = ink;
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, 22, 0, Math.PI * 2);
          ctx.fillStyle = ink;
          ctx.fill();
          ctx.lineWidth = 6;
          ctx.strokeStyle = paper;
          ctx.stroke();
        }
        if (inferred) {
          // 推断落位：外圈虚线（warning 色），与作者 / 史料确认的地点区分。
          ctx.rotate(tier === 0 ? -Math.PI / 4 : 0);
          ctx.globalAlpha = 1;
          ctx.setLineDash([7, 6]);
          ctx.lineWidth = 4;
          ctx.strokeStyle = theme.warning;
          ctx.beginPath();
          ctx.arc(0, 0, 30, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      });
      const tex = this.textures.addCanvas(key, canvas);
      ICON_FRAMES.forEach((name, i) => tex?.add(name, 0, i * ICON_CELL, 0, ICON_CELL, ICON_CELL));
      for (const icon of this.iconPool) icon.setTexture(key, "t3");
    }

    buildGlyphFont(theme: AtlasTheme) {
      const texKey = "atlas-cn-tex";
      this.glyphs.clear();
      if (!this.glyphTex) {
        this.glyphTex = this.textures.createCanvas(texKey, this.glyphs.atlasWidth, this.glyphs.atlasHeight);
        this.fontData = { font: "atlas-cn", size: FONT_CELL, lineHeight: FONT_CELL, retroFont: true, chars: {} };
        this.cache.bitmapFont.add("atlas-cn", { data: this.fontData, frame: null, texture: texKey });
      } else {
        this.glyphTex.getContext().clearRect(0, 0, this.glyphs.atlasWidth, this.glyphs.atlasHeight);
        if (this.fontData) this.fontData.chars = {};
      }
      this.glyphInk = theme.foreground;
      this.glyphHalo = theme.dark ? theme.background : theme.card;
      for (const label of this.labelPool) label.setVisible(false);
    }

    glyphInk = "#222222";
    glyphHalo = "#ffffff";

    ensureGlyphs(text: string) {
      if (!this.glyphTex || !this.fontData) return;
      const result = this.glyphs.ensureChars(text);
      if (!result.dirty) return;
      const ctx = this.glyphTex.getContext();
      const W = this.glyphs.atlasWidth;
      const H = this.glyphs.atlasHeight;
      for (const ch of result.evicted) delete this.fontData.chars[ch.charCodeAt(0)];
      ctx.font = `600 26px "Noto Serif SC","Source Han Serif SC","SimSun",serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      for (const g of result.added) {
        ctx.clearRect(g.px, g.py, FONT_CELL, FONT_CELL);
        const cx = g.px + FONT_CELL / 2;
        const cy = g.py + FONT_CELL / 2 + 1;
        ctx.lineWidth = 6;
        ctx.strokeStyle = this.glyphHalo;
        ctx.strokeText(g.char, cx, cy);
        ctx.fillStyle = this.glyphInk;
        ctx.fillText(g.char, cx, cy);
        this.fontData.chars[g.char.charCodeAt(0)] = {
          x: g.px, y: g.py, width: FONT_CELL, height: FONT_CELL,
          centerX: FONT_CELL / 2, centerY: FONT_CELL / 2, xOffset: 0, yOffset: 0, xAdvance: FONT_CELL,
          data: {}, kerning: {},
          u0: g.px / W, v0: 1 - g.py / H, u1: (g.px + FONT_CELL) / W, v1: 1 - (g.py + FONT_CELL) / H,
        };
      }
      this.glyphTex.refresh();
    }

    updateFog() {
      const holes = projectionFog(data.model);
      const { worldWidth: width, worldHeight: height, theme } = data;
      const key = holes ? JSON.stringify([width, height, theme.key, holes]) : "";
      if (key === this.fogKey) return;
      this.fog?.destroy();
      this.fog = undefined;
      if (this.textures.exists("atlas-fog")) this.textures.remove("atlas-fog");
      this.fogKey = key;
      if (!holes) return;
      const canvas = paintProjectionFog(holes, width, height, theme);
      if (canvas && this.textures.addCanvas("atlas-fog", canvas)) {
        this.fog = this.add.image(0, 0, "atlas-fog").setOrigin(0).setDisplaySize(width, height).setDepth(4);
      }
    }

    // ── 数据 ──
    applyData() {
      this.applyTheme();
      this.updateFog();
      const theme = data.theme;
      const palette = terrainPaletteFromTheme(theme);
      const locCount = data.model.locations.length;
      const style = this.staticStyle(theme, palette, locCount);
      const input = {
        worldWidth: data.worldWidth,
        worldHeight: data.worldHeight,
        basemapKey: data.basemap?.key ?? null,
        sketchGrid: data.sketchGrid ?? false,
        terrain: data.terrain,
        regions: data.model.regions,
        routes: data.model.routes,
        // 路线显示档位取决于端点等级：等级分布变化同样需要重建。
        themeKey: `${theme.key}|${style.routeMinScale.join(",")}|${tierSignature(data.model.locations)}`,
      };
      if (!this.staticScene || this.staticScene.signature !== computeStaticLayerSignature(input)) {
        const tierById = new Map(data.model.locations.map((l) => [l.id, l.tier] as const));
        this.staticScene = buildStaticScene(input, (c) => theme.resolve(c, theme.primary), data.routeColor,
          (route) => routeEndpointMinScale(route, tierById, data.worldWidth, locCount));
        this.currentStyle = style;
        this.staticRebuilds++;
        this.tiles.clear();
        this.pendingTiles = [];
        this.shownTileScale = 0;
      }
      const sel = data.model.locations.find((l) => l.selected)?.id ?? null;
      if (sel !== this.selectedId) {
        this.selectedId = sel;
        if (sel) this.ensureOnScreen(sel);
      }
      this.dataVersion++;
      this.lastViewKey = "";
    }

    currentStyle: StaticLayerStyle | null = null;

    staticStyle(theme: AtlasTheme, palette: ReturnType<typeof terrainPaletteFromTheme>, locCount: number): StaticLayerStyle {
      return {
        paper: theme.dark ? theme.background : theme.card,
        ink: theme.foreground, mutedInk: theme.muted,
        sea: palette.sea,
        landLow: palette.landLow,
        landHigh: palette.landHigh,
        coast: palette.coast,
        river: palette.river,
        regionFallback: theme.primary,
        route: [theme.muted, theme.muted, theme.muted],
        routeWidthPx: [2.2, 1.6, 1.1],
        routeMinScale: routeMinScaleFor(locCount, data.worldWidth),
      };
    }

    // ── 相机 ──
    fitZoom() {
      return Math.min(this.scale.width / data.worldWidth, this.scale.height / data.worldHeight) * 0.94;
    }

    fit() {
      if (this.scale.width < 2 || this.scale.height < 2) return;
      this.fitted = true;
      const cam = this.cameras.main;
      cam.setZoom(this.fitZoom());
      cam.centerOn(data.worldWidth / 2, data.worldHeight / 2);
    }

    viewRect() {
      const cam = this.cameras.main;
      const z = cam.zoom;
      const hw = cam.width / 2;
      const hh = cam.height / 2;
      const left = cam.scrollX + hw - hw / z;
      const top = cam.scrollY + hh - hh / z;
      return { left, top, right: left + cam.width / z, bottom: top + cam.height / z, z };
    }

    screenToWorld(sx: number, sy: number) {
      const cam = this.cameras.main;
      const hw = cam.width / 2;
      const hh = cam.height / 2;
      return { x: (sx - hw) / cam.zoom + hw + cam.scrollX, y: (sy - hh) / cam.zoom + hh + cam.scrollY };
    }

    worldToScreen(x: number, y: number) {
      const v = this.viewRect();
      return { x: (x - v.left) * v.z, y: (y - v.top) * v.z };
    }

    clampZoom(z: number) {
      return Math.min(MAX_ZOOM, Math.max(this.fitZoom() * 0.5, z));
    }

    zoomAt(sx: number, sy: number, nz: number) {
      const cam = this.cameras.main;
      const w = this.screenToWorld(sx, sy);
      const z = this.clampZoom(nz);
      cam.setZoom(z);
      const hw = cam.width / 2;
      const hh = cam.height / 2;
      cam.scrollX = w.x - (sx - hw) / z - hw;
      cam.scrollY = w.y - (sy - hh) / z - hh;
    }

    ensureOnScreen(id: string) {
      const loc = data.model.locations.find((l) => l.id === id);
      if (!loc) return;
      const v = this.viewRect();
      const x = loc.u * data.worldWidth;
      const y = loc.v * data.worldHeight;
      const mx = (v.right - v.left) * 0.08;
      const my = (v.bottom - v.top) * 0.08;
      if (x < v.left + mx || x > v.right - mx || y < v.top + my || y > v.bottom - my) this.cameras.main.centerOn(x, y);
    }

    // ── 输入 ──
    screenAt(clientX: number, clientY: number) {
      return clientToScreen(clientX, clientY, this.game.canvas.getBoundingClientRect(), this.scale.width, this.scale.height);
    }

    posAt(screen: { x: number; y: number } | null) {
      return screen && worldToPos(this.screenToWorld(screen.x, screen.y), data.worldWidth, data.worldHeight);
    }

    pointAt({ clientX, clientY }: { clientX: number; clientY: number }, locationId?: string | null): AtlasStagePoint | null {
      const screen = this.screenAt(clientX, clientY);
      const pos = this.posAt(screen);
      if (!screen || !pos) return null;
      return { clientX, clientY, pos, locationId: locationId === undefined ? this.pick(screen.x, screen.y)?.id ?? null : locationId };
    }

    setupInput() {
      const canvas = this.game.canvas, cam = this.cameras.main;
      const gesture = this.gesture = createAtlasGesture({
        callbacks: () => callbacks,
        point: (p, id) => this.pointAt(p, id),
        pan: (dx, dy) => {
          const rect = canvas.getBoundingClientRect();
          if (rect.width && rect.height) {
            cam.scrollX -= dx * this.scale.width / rect.width / cam.zoom;
            cam.scrollY -= dy * this.scale.height / rect.height / cam.zoom;
          }
        },
        select: (point) => {
          const id = point?.locationId ?? null;
          const now = performance.now();
          if (id && this.lastClick?.id === id && now - this.lastClick.at < 350) {
            const child = this.visible.find((l) => l.id === id)?.childMapId;
            if (child) { this.lastClick = null; callbacks.onDrillIntoMap?.(child); return; }
          }
          this.lastClick = id ? { id, at: now } : null;
          if (!id && point && this.staticScene && callbacks.onSelectRoute) {
            const edge = pickStaticRoute(this.staticScene.routeIndex, point.pos.u * data.worldWidth, point.pos.v * data.worldHeight, 6 / cam.zoom, this.shownTileScale);
            if (edge) { callbacks.onSelectRoute(edge); return; }
          }
          callbacks.onSelectLocation(id);
        },
        preview: (point) => {
          const loc = point?.locationId && this.visible.find((l) => l.id === point.locationId);
          if (!loc || !point || callbacks.previewLocationDrag === false) { this.ghost?.setVisible(false); return; }
          this.ghost ??= this.add.image(0, 0, "atlas-icons").setDepth(22).setAlpha(0.85);
          this.ghost.setTexture("atlas-icons", iconFrameFor(loc)).setScale(ICON_PX[loc.tier] / ICON_CELL / cam.zoom)
            .setPosition(point.pos.u * data.worldWidth, point.pos.v * data.worldHeight).setVisible(true);
        },
      });
      const listeners = new AbortController();
      const { signal } = listeners;
      canvas.style.touchAction = "none";
      canvas.style.cursor = "grab";
      const hover = (point: AtlasStagePoint | null) => {
        callbacks.onHoverPoint?.(point);
        const id = point?.locationId ?? null;
        if (id !== this.hoveredId) {
          this.hoveredId = id;
          canvas.style.cursor = id ? "pointer" : "grab";
          callbacks.onHoverLocation?.(id);
          this.lastViewKey = "";
        }
      };
      canvas.addEventListener("pointerdown", (e) => {
        if (!e.isPrimary || e.button !== 0 || gesture.pointerId() !== undefined) return;
        canvas.setPointerCapture(e.pointerId);
        gesture.down(e);
      }, { signal });
      canvas.addEventListener("pointermove", (e) => {
        if (!e.isPrimary) return;
        if (gesture.pointerId() !== undefined) gesture.move(e);
        else if (!e.buttons) hover(this.pointAt(e));
      }, { signal });
      canvas.addEventListener("pointerleave", () => hover(null), { signal });
      canvas.addEventListener("pointerup", (e) => gesture.up(e), { signal });
      const canceled = (e: PointerEvent) => { if (gesture.pointerId() === e.pointerId) gesture.cancel(); };
      canvas.addEventListener("pointercancel", canceled, { signal });
      canvas.addEventListener("lostpointercapture", canceled, { signal });
      window.addEventListener("blur", gesture.cancel, { signal });
      window.addEventListener("keydown", (e) => { if (e.key === "Escape") gesture.cancel(); }, { signal });
      canvas.addEventListener("wheel", (e) => {
        e.preventDefault();
        const p = this.screenAt(e.clientX, e.clientY);
        if (p && gesture.pointerId() === undefined) this.zoomAt(p.x, p.y, cam.zoom * Math.exp(-e.deltaY * 0.0015));
      }, { passive: false, signal });
      this.detachInput = () => { listeners.abort(); gesture.cancel(); };
      this.events.once("shutdown", this.detachInput);
    }

    pick(sx: number, sy: number) {
      const w = this.screenToWorld(sx, sy);
      return pickNearestLocation(this.visible, w.x, w.y, 14 / this.cameras.main.zoom, data.worldWidth, data.worldHeight);
    }

    // ── 每帧 ──
    update(time: number) {
      const v = this.viewRect();
      const key = `${v.left.toFixed(2)}|${v.top.toFixed(2)}|${v.z.toFixed(5)}|${this.scale.width}x${this.scale.height}|${this.dataVersion}`;
      if (key !== this.lastViewKey) {
        this.lastViewKey = key;
        this.refreshView(v);
      }
      if (this.pendingTiles.length > 0) this.bakePending();
      this.drawRing(time);
      const draftKey = `${v.z}|${this.dataVersion}`;
      if (this.draftKey !== draftKey) { this.draftKey = draftKey; this.drawDraft(); }
    }

    refreshView(v: ReturnType<AtlasScene["viewRect"]>) {
      this.planTiles(v);
      const model = data.model;
      const W = data.worldWidth;
      const H = data.worldHeight;
      const lodZoom = computeLodZoom(v.z, W, model.locations.length);
      const hovered = this.hoveredId;
      const culled = cullAtlasScene(
        model,
        { minU: v.left / W, minV: v.top / H, maxU: v.right / W, maxV: v.bottom / H, zoom: lodZoom },
        lodOverridesFor(model.locations.length),
      );
      this.visible = culled.locations;
      this.drawIcons(culled.locations, v.z);
      this.drawRegionLabels(v);
      const labels = hovered ? model.labels.filter((l) => l.id === hovered).map((l) => ({ ...l, hovered: true })) : [];
      const candidates = hovered ? [...labels, ...culled.labels.filter((l) => l.id !== hovered)] : culled.labels;
      const trackLabels = v.z >= this.fitZoom() * 1.25 ? projectionTrackLabels(data.tracks, 40 / (H * v.z)) : [];
      this.drawLabels(trackLabels.length ? [...candidates, ...trackLabels] : candidates, v);
      this.drawOverlay(culled.routes, culled.locations, v.z);
    }

    planTiles(v: ReturnType<AtlasScene["viewRect"]>) {
      if (!this.staticScene) return;
      const scale = chooseTileScale(v.z, Math.min(2, window.devicePixelRatio || 1));
      const plan = planVisibleTiles(data.worldWidth, data.worldHeight, v, scale, { marginTiles: 0 });
      const wanted = new Set(plan.tiles.map((t) => t.key));
      const missing = plan.tiles.filter((t) => !this.tiles.has(t.key));
      // 已缓存的本档瓦片立即显示；缺的进入烘焙队列（视野中心优先）。
      const cx = (v.left + v.right) / 2;
      const cy = (v.top + v.bottom) / 2;
      missing.sort((a, b) => Math.hypot(a.x + a.w / 2 - cx, a.y + a.h / 2 - cy) - Math.hypot(b.x + b.w / 2 - cx, b.y + b.h / 2 - cy));
      this.pendingTiles = missing;
      const keepFallback = missing.length > 0;
      for (const key of this.tiles.keys()) {
        const entry = this.tiles.get(key)!;
        const t = entry.tile;
        const inView = t.x + t.w >= v.left && t.x <= v.right && t.y + t.h >= v.top && t.y <= v.bottom;
        // 本档未烘焙完时，旧档的可见瓦片垫底，避免出现空白。
        const show = wanted.has(key) || (keepFallback && inView && t.scale !== scale);
        entry.image.setVisible(show);
        entry.image.setDepth(t.scale === scale ? 0.5 : 0.1 + Math.min(0.3, t.scale / 100));
      }
      this.shownTileScale = scale;
    }

    bakePending() {
      if (!this.staticScene || !this.currentStyle) return;
      const started = performance.now();
      const pinned = new Set(this.pendingTiles.map((t) => t.key));
      while (this.pendingTiles.length > 0 && performance.now() - started < TILE_BAKE_BUDGET_MS) {
        const tile = this.pendingTiles.shift()!;
        if (this.tiles.has(tile.key)) continue;
        const pxW = Math.max(1, Math.ceil(tile.w * tile.scale));
        const pxH = Math.max(1, Math.ceil(tile.h * tile.scale));
        const canvas = document.createElement("canvas");
        canvas.width = pxW;
        canvas.height = pxH;
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        bakeStaticTile(ctx as unknown as BakeContext, this.staticScene, tile, {
          style: this.currentStyle,
          basemap: data.basemap ? { image: data.basemap.image, width: data.basemap.width, height: data.basemap.height } : null,
          makePath: typeof Path2D === "undefined" ? null : (d) => new Path2D(d),
        });
        if (this.textures.exists(tile.key)) this.textures.remove(tile.key);
        this.textures.addCanvas(tile.key, canvas);
        const image = this.add.image(tile.x, tile.y, tile.key).setOrigin(0, 0).setDisplaySize(tile.w, tile.h).setDepth(0.5);
        this.tiles.set(tile.key, { image, tile }, pinned);
      }
      this.lastBakeMs = performance.now() - started;
      if (this.pendingTiles.length === 0) {
        // 本档全部到位：收起旧档垫底瓦片。
        const scale = this.shownTileScale;
        for (const key of this.tiles.keys()) {
          const entry = this.tiles.get(key)!;
          if (entry.tile.scale !== scale) entry.image.setVisible(false);
        }
      }
    }

    drawIcons(locations: readonly AtlasSceneLocation[], zoom: number) {
      let i = 0;
      for (const loc of locations) {
        let icon = this.iconPool[i];
        if (!icon) {
          icon = this.add.image(0, 0, "atlas-icons", "t3").setDepth(10);
          this.iconPool.push(icon);
        }
        const s = ICON_PX[loc.tier] / ICON_CELL / zoom;
        icon
          .setFrame(iconFrameFor(loc))
          .setPosition(loc.u * data.worldWidth, loc.v * data.worldHeight)
          .setScale(s * (loc.inferred ? 1.25 : 1))
          .setAlpha(iconAlphaFor(loc))
          .setDepth(10 + (3 - loc.tier) * 0.1)
          .setVisible(true);
        i++;
      }
      for (let k = i; k < this.iconCount; k++) this.iconPool[k]?.setVisible(false);
      this.iconCount = i;
    }

    drawRegionLabels(v: ReturnType<AtlasScene["viewRect"]>) {
      const { worldWidth: width, worldHeight: height, model: { regionLabels: source } } = data;
      const cached = this.regionLayout;
      if (!cached || cached.source !== source || cached.width !== width || cached.height !== height || cached.zoom !== v.z) {
        this.regionLayout = { source, width, height, zoom: v.z, runs: layoutRegionArcs(source, width, height, v.z) };
      }
      const visible = this.regionLayout!.runs.filter(({ bounds: b }) => b.right >= v.left && b.left <= v.right && b.top <= v.bottom && b.bottom >= v.top);
      this.regionLabelCount = visible.length;
      if (visible.length) this.ensureGlyphs(visible.map(r => r.glyphs.map(g => g.char).join("")).join(""));
      let i = 0;
      for (const { glyphs, fontSize } of visible) {
        for (const { char, x, y, angle } of glyphs) {
          const glyph = this.regionGlyphPool[i] ?? (this.regionGlyphPool[i] = this.add.bitmapText(0, 0, "atlas-cn", "", FONT_CELL)
            .setOrigin(0.5).setDepth(9).setAlpha(0.72));
          // 现有图集在 36 像素的字格内使用 26 像素宋体；按实际字面大小缩放。
          glyph.setText(char).setPosition(x, y).setRotation(angle).setScale(fontSize / 26).setVisible(true);
          i++;
        }
      }
      for (let k = i; k < this.regionGlyphCount; k++) this.regionGlyphPool[k]!.setVisible(false);
      this.regionGlyphCount = i;
    }

    drawLabels(candidates: Parameters<typeof layoutAtlasLabels>[0], v: ReturnType<AtlasScene["viewRect"]>) {
      const W = data.worldWidth;
      const H = data.worldHeight;
      const layout = layoutAtlasLabels(candidates, {
        width: this.scale.width,
        height: this.scale.height,
        project: (u, vv) => ({ x: (u * W - v.left) * v.z, y: (vv * H - v.top) * v.z }),
        fontSizeByTier: LABEL_FONT_PX,
        offsetY: -10,
        maxLabels: 400,
      });
      this.hiddenLabels = layout.hiddenCount;
      this.ensureGlyphs(layout.placed.map((p) => p.text).join(""));
      const byId = new Map(data.model.locations.map((l) => [l.id, l] as const));
      let i = 0;
      for (const placed of layout.placed) {
        let label = this.labelPool[i];
        if (!label) {
          label = this.add.bitmapText(0, 0, "atlas-cn", "", FONT_CELL).setOrigin(0.5, 1).setDepth(20).setLetterSpacing(-6);
          this.labelPool.push(label);
        }
        const loc = byId.get(placed.id);
        const tint = loc?.selected
          ? hexToNumber(data.theme.destructive)
          : loc?.inferred ? hexToNumber(data.theme.warning) : 0xffffff;
        const w = this.screenToWorld(placed.x, placed.y);
        label
          .setText(placed.text)
          .setPosition(w.x, w.y)
          .setScale(placed.fontSize / FONT_CELL / v.z)
          .setTint(tint)
          .setAlpha(loc?.dimmed ? 0.45 : loc?.disclosureState === "rumored" ? 0.7 : 1)
          .setVisible(true);
        i++;
      }
      for (let k = i; k < this.labelCount; k++) this.labelPool[k]?.setVisible(false);
      this.labelCount = i;
    }

    drawOverlay(routes: readonly AtlasSceneRoute[], locations: readonly AtlasSceneLocation[], zoom: number) {
      const g = this.overlay;
      const theme = data.theme;
      const W = data.worldWidth;
      const H = data.worldHeight;
      g.clear();
      for (const r of routes) {
        if (!(r.selected || r.hovered || r.highlighted || r.highlight)) continue;
        const color = r.highlight ? highlightColor(theme, r.highlight) : hexToNumber(theme.primary);
        g.lineStyle((r.selected ? 4 : 3) / zoom, color, 0.95);
        g.beginPath();
        g.moveTo(r.points[0]!.u * W, r.points[0]!.v * H);
        for (let i = 1; i < r.points.length; i++) g.lineTo(r.points[i]!.u * W, r.points[i]!.v * H);
        g.strokePath();
      }
      const heads = this.trackHeads.clear();
      data.tracks.forEach((track, k) => {
        if (track.points.length === 0) return;
        const color = hexToNumber(theme.charts[k % theme.charts.length] ?? theme.primary);
        g.lineStyle(2.4 / zoom, color, 0.85);
        g.beginPath();
        g.moveTo(track.points[0]!.u * W, track.points[0]!.v * H);
        for (let i = 1; i < track.points.length; i++) {
          const p = track.points[i]!;
          if (p.startsSegment) g.moveTo(p.u * W, p.v * H);
          else g.lineTo(p.u * W, p.v * H);
        }
        g.strokePath();
        const last = track.points[track.points.length - 1]!;
        const stale = last.staleSinceChapter !== undefined;
        const x = last.u * W + 7 / zoom, y = last.v * H + 5 / zoom;
        heads.fillStyle(stale ? hexToNumber(theme.card) : color, 1).fillCircle(x, y, 4.5 / zoom);
        heads.lineStyle((stale ? 2 : 1) / zoom, hexToNumber(stale ? theme.warning : theme.card), 1).strokeCircle(x, y, 4.5 / zoom);
      });
      for (const loc of locations) {
        const tint = data.thematicColors?.get(loc.id);
        if (tint) {
          const color = hexToNumber(theme.resolve(tint));
          g.fillStyle(color, loc.dimmed ? 0.3 : 0.8).fillCircle(loc.u * W, loc.v * H, (ICON_PX[loc.tier] * 0.5 + 2) / zoom);
        }
        if (!loc.highlight) continue;
        g.lineStyle(2.5 / zoom, highlightColor(theme, loc.highlight), 1);
        g.strokeCircle(loc.u * W, loc.v * H, (ICON_PX[loc.tier] * 0.5 + 7) / zoom);
      }
    }

    drawDraft() {
      const g = this.draftLayer.clear();
      const draft = this.draft;
      if (!draft?.points.length) return;
      const W = data.worldWidth, H = data.worldHeight, zoom = this.cameras.main.zoom;
      const color = hexToNumber(data.theme.primary);
      const points = draft.points.map(({ u, v }) => new Phaser.Math.Vector2(u * W, v * H));
      const last = points[points.length - 1]!;
      if (draft.kind === "brush") {
        const side = Math.min(W, H), radius = Math.max(0, draft.radius ?? 0) * side;
        g.fillStyle(color, 0.16);
        // 笔刷是离散采样点，不能把分开的笔势和悬停点连成一道地形。
        if (draft.patches) {
          for (const patch of draft.patches) g.fillCircle(patch.u * W, patch.v * H, patch.radius * side);
        } else if (radius > 0) {
          for (const p of points) g.fillCircle(p.x, p.y, radius);
        }
        if (radius > 0) g.lineStyle(1.5 / zoom, color, 0.95).strokeCircle(last.x, last.y, radius);
        return;
      }
      if (draft.kind === "zone" && points.length >= 3) g.fillStyle(color, 0.16).fillPoints(points, true);
      g.lineStyle(2 / zoom, color, 1);
      if (points.length > 1) g.strokePoints(points, draft.kind === "zone" && points.length >= 3);
      g.fillStyle(color, 1);
      for (const p of points) g.fillCircle(p.x, p.y, 3 / zoom);
    }

    drawRing(time: number) {
      const g = this.ring;
      g.clear();
      const zoom = this.cameras.main.zoom;
      const W = data.worldWidth;
      const H = data.worldHeight;
      const theme = data.theme;
      const pulse = data.reducedMotion ? 1 : 1 + 0.15 * Math.sin(time / 200);
      if (this.selectedId) {
        const loc = this.visible.find((l) => l.id === this.selectedId) ?? data.model.locations.find((l) => l.id === this.selectedId);
        if (loc) {
          g.lineStyle(3 / zoom, hexToNumber(theme.primary), 1);
          g.strokeCircle(loc.u * W, loc.v * H, ((ICON_PX[loc.tier] * 0.5 + 6) * pulse) / zoom);
        }
      }
      if (this.hoveredId && this.hoveredId !== this.selectedId) {
        const loc = this.visible.find((l) => l.id === this.hoveredId);
        if (loc) {
          g.lineStyle(2 / zoom, hexToNumber(theme.muted), 0.9);
          g.strokeCircle(loc.u * W, loc.v * H, (ICON_PX[loc.tier] * 0.5 + 5) / zoom);
        }
      }
    }
  }

  const game: Game = new Phaser.Game({
    type: Phaser.AUTO,
    parent,
    width: Math.max(2, parent.clientWidth),
    height: Math.max(2, parent.clientHeight),
    backgroundColor: initial.theme.card,
    banner: false,
    autoFocus: false,
    audio: { noAudio: true },
    antialias: true,
    scale: { mode: Phaser.Scale.RESIZE },
    input: { keyboard: false, mouse: false, touch: false },
    disableContextMenu: false,
  });

  await new Promise<void>((resolve) => {
    game.events.once(Phaser.Core.Events.READY, () => resolve());
  });
  if (disposed) {
    game.destroy(true);
    throw new Error("舞台已卸载");
  }
  game.events.on(Phaser.Core.Events.PRE_STEP, () => { tPrestep = performance.now(); });
  game.events.on(Phaser.Core.Events.POST_RENDER, () => { frameCpuMs = performance.now() - tPrestep; });
  game.scene.add("atlas", AtlasScene, true);
  const scene = () => game.scene.getScene("atlas") as AtlasScene | null;

  const handle: AtlasStageHandle = {
    update(next) {
      const s = scene();
      if (s && (next.model.mapId !== data.model.mapId || next.model.perspectiveMode !== data.model.perspectiveMode)) {
        s.gesture?.cancel();
        s.draft = null;
        s.lastClick = null;
      }
      data = next;
      s?.applyData();
    },
    setCallbacks(next) {
      if ((callbacks.onDragStart && !next.onDragStart) || (callbacks.onPoint && !next.onPoint)) scene()?.gesture?.cancel();
      callbacks = next;
    },
    clientToPos(clientX, clientY) {
      const s = !disposed && scene();
      return s ? s.posAt(s.screenAt(clientX, clientY)) : null;
    },
    cancelGesture() { if (!disposed) scene()?.gesture?.cancel(); },
    setAnnotations(state) { if (!disposed) scene()?.applyAnnotations?.(state); },
    setDraftPreview(preview) {
      const s = !disposed && scene();
      if (s) { s.draft = preview; s.draftKey = ""; }
    },
    fit() {
      scene()?.fit();
    },
    zoomBy(factor) {
      const s = scene();
      if (!s) return;
      s.zoomAt(s.scale.width / 2, s.scale.height / 2, s.cameras.main.zoom * factor);
    },
    panBy(dx, dy) {
      const s = scene();
      if (!s) return;
      const cam = s.cameras.main;
      cam.scrollX += dx / cam.zoom;
      cam.scrollY += dy / cam.zoom;
    },
    view(x, y, zoom) {
      const s = scene();
      if (!s) return;
      s.cameras.main.setZoom(s.clampZoom(zoom));
      s.cameras.main.centerOn(x, y);
    },
    focusLocation(id) {
      scene()?.ensureOnScreen(id);
    },
    getStats() {
      const s = scene();
      return {
        fps: game.loop.actualFps,
        frameCpuMs,
        zoom: s?.cameras.main.zoom ?? 0,
        visibleIcons: s?.iconCount ?? 0,
        visibleLabels: (s?.labelCount ?? 0) + (s?.regionLabelCount ?? 0),
        hiddenLabels: s?.hiddenLabels ?? 0,
        cachedTiles: s?.tiles.size ?? 0,
        pendingTiles: s?.pendingTiles.length ?? 0,
        tileScale: s?.shownTileScale ?? 0,
        lastBakeMs: s?.lastBakeMs ?? 0,
        staticRebuilds: s?.staticRebuilds ?? 0,
        glyphs: s?.glyphs.size ?? 0,
      };
    },
    screenOf(id) {
      const s = scene();
      if (!s) return null;
      const loc = data.model.locations.find((l) => l.id === id);
      if (!loc) return null;
      const p = s.worldToScreen(loc.u * data.worldWidth, loc.v * data.worldHeight);
      if (p.x < 0 || p.y < 0 || p.x > s.scale.width || p.y > s.scale.height) return null;
      return p;
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      scene()?.detachInput?.();
      scene()?.tiles.clear();
      game.loop.stop();
      game.destroy(true);
      // Phaser 4.3 的 destroy 只标记 pendingDestroy，补一帧立即释放纹理与监听（同 phaser-still）。
      try {
        game.step(performance.now(), 0);
      } catch {
        // 已释放
      }
    },
  };
  return handle;
}

