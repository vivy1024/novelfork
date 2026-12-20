import { edgeVisibleAt } from "../../../../engine/world-map/spatial-query";
import {
  getPlane2DCanvasSize,
  isPos2D,
  pos2DToCanvas,
  type MapNode,
  type Pos2D,
  type ProjectedCharacterLocation,
  type WorldProjectionResult,
} from "../world-map-client-types";

export interface PlaybackPoint { readonly x: number; readonly y: number }

export interface PlaybackSite {
  readonly id: string;
  readonly name: string;
  readonly point?: PlaybackPoint;
  readonly major: boolean;
  readonly residents: string[];
  readonly visits: { name: string; chapter: number; staleSince?: number }[];
}

interface PlaybackRoad {
  readonly from: PlaybackSite;
  readonly to: PlaybackSite;
  readonly blocked: boolean;
  readonly bidirectional: boolean;
}

interface PlaybackTrack {
  readonly name: string;
  readonly from: PlaybackSite;
  readonly to: PlaybackSite;
}

export interface PlaybackScene {
  readonly width: number;
  readonly height: number;
  readonly chapter: number;
  readonly fog: boolean;
  readonly sites: ReadonlyMap<string, PlaybackSite>;
  readonly markers: readonly (PlaybackSite & { point: PlaybackPoint })[];
  readonly roads: readonly PlaybackRoad[];
  readonly tracks: readonly PlaybackTrack[];
  readonly zones: readonly { name: string; color?: string; points: PlaybackPoint[] }[];
}

/** 只从本次服务端投影挑选展示字段。当前图仅用于寻址，不能从编辑器的地图取回被裁掉的落点或底图。 */
export function buildWorldPlaybackScene(projection: WorldProjectionResult, { id }: Pick<MapNode, "id">): PlaybackScene {
  const { map, disclosure, asOfChapter, maxChapter } = projection;
  const node = map.maps.find((item) => item.id === id);
  const sites = new Map<string, PlaybackSite>();
  const markers: PlaybackScene["markers"][number][] = [];
  const roads: PlaybackRoad[] = [];
  const tracks: PlaybackTrack[] = [];
  const zones: PlaybackScene["zones"][number][] = [];
  const chapter = asOfChapter ?? maxChapter;
  const size = node ? getPlane2DCanvasSize(node) : { width: 0, height: 0 };
  const scene = { ...size, chapter, fog: Boolean(disclosure.pov), sites, markers, roads, tracks, zones };
  if (node?.frame.kind !== "2d") return scene;
  const convert = (pos: Pos2D) => pos2DToCanvas(pos, size.width, size.height);
  const pov = disclosure.pov;
  for (const { id: locationId, name, placement, kind } of map.locations) {
    const state = (pov ? pov.byLocation : disclosure.reader)[locationId];
    if (pov && (!state || state.retired || state.state === "hidden")) continue;
    const position = placement?.mapId === id && isPos2D(placement.pos) && (!pov || state.state === "revealed")
      ? placement.pos : undefined;
    // 只知地名的传闻可在根图查阅，不能推测其坐标或借此透露所属子图。
    const rumor = id === map.rootMapId && state?.state === "rumored" && (!placement || pov);
    if (!position && !rumor) continue;
    const site: PlaybackSite = {
      id: locationId, name, residents: [], visits: [],
      major: kind === "capital" || kind === "city" || kind === "port" || kind === "sect",
    };
    if (position) {
      const marker = { ...site, point: convert(position) };
      markers.push(marker);
      sites.set(locationId, marker);
    } else {
      sites.set(locationId, site);
    }
  }
  for (const edge of map.edges) {
    if (!edgeVisibleAt(edge, asOfChapter)) continue;
    const from = sites.get(edge.fromLocationId);
    const to = sites.get(edge.toLocationId);
    if (from && to) roads.push({ from, to, blocked: edge.terrain === "blocked", bidirectional: edge.bidirectional });
  }

  const stale = new Set(projection.staleChapters);
  function anchor(pin: ProjectedCharacterLocation) {
    if (pin.chapterNumber > chapter || stale.has(pin.chapterNumber) || pin.mapId !== id
      || (pov && pin.characterName !== pov.character)) return;
    const site = sites.get(pin.locationId);
    return site?.point ? site : undefined;
  }
  for (const pin of projection.characterPositions) {
    if (pin.staleSinceChapter === undefined) anchor(pin)?.residents.push(pin.characterName);
  }
  for (const pins of Object.values(projection.characterTracks)) {
    let previous: PlaybackSite | undefined;
    for (const pin of [...pins].sort((a, b) => a.chapterNumber - b.chapterNumber)) {
      const site = anchor(pin);
      if (site) {
        site.visits.push({ name: pin.characterName, chapter: pin.chapterNumber, staleSince: pin.staleSinceChapter });
        if (previous && previous !== site) tracks.push({ name: pin.characterName, from: previous, to: site });
      }
      // 跨图、位置不明或待重结算时断开轨迹，不虚构两地间的行程。
      previous = pin.staleSinceChapter === undefined ? site : undefined;
    }
  }
  if (!pov && map.zones.length) {
    const factions = new Map(map.factions.map((faction) => [faction.id, faction]));
    for (const zone of map.zones) {
      if (zone.mapId !== id || (asOfChapter !== undefined &&
        (asOfChapter < (zone.validFromChapter ?? 0) || asOfChapter > (zone.validUntilChapter ?? Infinity)))) continue;
      const faction = factions.get(zone.factionId);
      zones.push({ name: zone.label || faction?.name || "", color: zone.color || faction?.color, points: zone.points.map(convert) });
    }
  }
  return scene;
}

/** 焦点必须在当前图上；旧选中 ID 不能影响新视角的亮度和邻接关系。 */
export function playbackSpotlight(scene: PlaybackScene, id?: string) {
  if (!id || !scene.sites.get(id)?.point) return;
  const related = new Set([id]);
  for (const lines of [scene.roads, scene.tracks]) {
    for (const { from, to } of lines) {
      if (from.id === id) related.add(to.id);
      if (to.id === id) related.add(from.id);
    }
  }
  return related;
}
