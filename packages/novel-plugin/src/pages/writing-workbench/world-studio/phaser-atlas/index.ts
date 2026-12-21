export {
  getLoadedPhaser,
  loadPhaser,
  PhaserLoaderError,
  resetPhaserLoader,
  setPhaserImporter,
  type PhaserImportFn,
  type PhaserModule,
} from "./phaser-loader";

export {
  ATLAS_TIER_NAMES,
  buildAtlasSceneModel,
  DASHED_TERRAINS,
  deriveLocationTier,
  deriveRouteTier,
  type AtlasSceneInput,
  type AtlasSceneLabel,
  type AtlasSceneLocation,
  type AtlasSceneModel,
  type AtlasSceneRegion,
  type AtlasSceneRoute,
  type AtlasSceneTrack,
  type AtlasSceneTrackPoint,
  type AtlasSelection,
  type AtlasTier,
} from "./atlas-scene-model";

export {
  cullAtlasScene,
  DEFAULT_LOD_THRESHOLDS,
  type AtlasViewport,
  type LodCullingResult,
  type LodThresholds,
} from "./lod-culling";

export {
  layoutAtlasLabels,
  type LabelLayoutOptions,
  type LabelLayoutResult,
  type PlacedAtlasLabel,
} from "./label-collision";

export {
  CjkGlyphAtlas,
  type CjkGlyphAtlasOptions,
  type CjkGlyphAtlasStats,
  type GlyphEntry,
  type GlyphUpdateResult,
} from "./cjk-glyph-atlas";
