/**
 * 世界地图模块公共出口（阶段 3A）。
 *
 * 由 engine/index.ts 统一 re-export 之前，下游可以直接从本路径导入；
 * 不要把空间查询逻辑复制到别处。
 */

export {
  createDefaultWorldMapBasemap,
  createDefaultWorldMapScale,
  createEmptyWorldMap,
  CharacterLocationPinSchema,
  FANTASY_LANDFORM_PRESETS,
  FactionRelationSchema,
  FactionTerritorySchema,
  FACTION_STANCE_LABELS,
  FACTION_STANCES,
  LOCATION_KINDS,
  TERRAIN_LABELS,
  TERRAIN_TYPES,
  TRAVEL_MODE_LABELS,
  TRAVEL_MODES,
  WORLD_MAP_BASEMAP_MODES,
  WORLD_MAP_DISTANCE_UNITS,
  WORLD_MAP_VISUAL_STYLES,
  WorldLocationGeoSchema,
  WorldLocationNodeSchema,
  WorldLocationVisualAnchorSchema,
  WorldMapBasemapSchema,
  WorldMapDocumentSchema,
  WorldMapScaleSchema,
  WorldRegionSchema,
  WorldRouteEdgeSchema,
  type CharacterLocationPin,
  type FactionRelation,
  type FactionStance,
  type FactionTerritory,
  type FantasyLandformPreset,
  type TravelMode,
  type WorldLocationGeo,
  type WorldLocationKind,
  type WorldLocationNode,
  type WorldLocationVisualAnchor,
  type WorldMapBasemap,
  type WorldMapBasemapMode,
  type WorldMapDistanceUnit,
  type WorldMapDocument,
  type WorldMapScale,
  type WorldMapVisualStyle,
  type WorldRegion,
  type WorldRouteEdge,
  type WorldRouteTerrain,
} from "./types.js";

export {
  collectJingweiSyncCandidates,
  listWorldMapHistory,
  loadWorldMap,
  restoreWorldMapFromHistory,
  saveWorldMap,
  syncLocationsAndFactionsFromJingwei,
  withWorldMapWrite,
  WorldMapError,
  WORLD_MAP_RELATIVE_PATH,
  type JingweiSyncEntry,
  type JingweiSyncResult,
  type LoadedWorldMap,
  type WorldMapErrorCode,
  type WorldMapHistoryEntry,
} from "./store.js";

export {
  buildSpatialBriefForChapter,
  collectHierarchyEdges,
  detectSpatialContinuityIssues,
  findShortestPath,
  formatTravelDuration,
  getLocationAncestors,
  getLocationDescendants,
  haversineDistanceKm,
  isLocationInside,
  PORTAL_TRAVEL_HOURS,
  queryRegionAndFactionContext,
  travelHoursForEdge,
  type FindShortestPathInput,
  type LocationContextResult,
  type ReachableRingEntry,
  type ShortestPathLeg,
  type ShortestPathResult,
  type SpatialContinuityIssue,
  type SpatialContinuityReport,
  type SpatialIssueKind,
} from "./spatial-query.js";

export {
  resolveWorldProjection,
  type ProjectedCharacterLocation,
  type ProjectedFactionRelation,
  type ResolveWorldProjectionInput,
  type WorldProjectionResult,
  type WorldTimelineChapterTick,
} from "./world-projection.js";

export {
  buildPreflightSpatialSummary,
  extractLocationMovement,
  resolveLocationForObject,
  syncCharacterPinsFromEvents,
  type PreflightCharacterLocation,
  type PreflightSpatialSummary,
  type SpatialPinSyncResult,
  type SpatialSyncEvent,
} from "./spatial-memory-sync.js";

export {
  canvasToGeo,
  EARTH_CONTINENT_POLYGONS,
  EARTH_PRESET_CITIES,
  EARTH_REFERENCE_RIVERS,
  findEarthCityByName,
  geoToCanvas,
  haversineKm,
  searchEarthCities,
  type CanvasPoint,
  type EarthLandPolygon,
  type EarthPresetCity,
  type GeoPoint,
} from "./earth-data.js";

export {
  computeFactionVoronoiGrid,
  generateFantasyField,
  inferEdgeTerrainOnFantasy,
  sampleFantasyElevationAt,
  sampleFantasyTerrainAt,
  type FactionTerritorySeed,
  type FactionVoronoiGrid,
  type FantasyMountainPeak,
  type FantasyTerrainBiome,
  type FantasyTerrainField,
} from "./fantasy-terrain.js";

export {
  generateSmartMapLayout,
  type SmartLayoutEntryInput,
  type SmartLayoutResult,
} from "./smart-layout.js";

export {
  deleteWorldMapBasemapAsset,
  detectSafeBasemapImage,
  isSafeBasemapAssetName,
  MAX_BASEMAP_ASSET_BYTES,
  mimeTypeForBasemapAssetName,
  readWorldMapBasemapAsset,
  saveWorldMapBasemapAsset,
  WORLD_MAP_ASSETS_RELATIVE_DIR,
  type DetectedBasemapImage,
  type SavedBasemapAsset,
} from "./basemap-assets.js";
