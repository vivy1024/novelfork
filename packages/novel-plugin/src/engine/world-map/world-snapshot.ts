import { readInvalidSettlementChapters } from "../narrative-memory/settlement-freshness.js";
import { detectSpatialContinuityIssues } from "./spatial-query.js";
import { currentWorldBeliefsAt, readWorldBeliefs, type WorldBeliefSnapshot, type WorldBeliefView } from "./world-beliefs.js";
import { identifyObserver, parseWorldObserver, restrictWorldProjection } from "./world-observer.js";
import { resolveWorldProjection, type ResolveWorldProjectionInput, type WorldProjectionResult } from "./world-projection.js";
import type { WorldMapDocument, WorldRouteEdge } from "./types.js";

export interface WorldSnapshot extends WorldProjectionResult {
  readonly beliefs?: WorldBeliefSnapshot;
}

type AuditOptions = Pick<NonNullable<Parameters<typeof detectSpatialContinuityIssues>[1]>, "mode" | "characterName" | "maxReasonableSpeedMultiplier">;

/** 只改派生图，不把断桥状态写回作者的路线底稿。 */
function objectiveMap(map: WorldMapDocument, current: readonly WorldBeliefView[]): WorldMapDocument {
  const passable = new Map<string, boolean>();
  for (const { observer, claim } of current) {
    if (observer === "objective" && "routeId" in claim) passable.set(claim.routeId, claim.passable);
  }
  if (!passable.size) return map;
  const edges = map.edges.map((edge): WorldRouteEdge => {
    if (!passable.has(edge.id)) return edge;
    if (!passable.get(edge.id)) return { ...edge, terrain: "blocked", blockedReason: "当前已有不可通行的记录" };
    if (edge.terrain !== "blocked") return edge;
    return { ...edge, terrain: "road", blockedReason: undefined };
  });
  return { ...map, edges };
}

/** 回看包含截止章；写作传 N−1。未传截止章仅用于作者的全书查询。 */
export async function readWorldSnapshot(input: ResolveWorldProjectionInput & {
  readonly bookRoot: string;
  readonly observer?: unknown;
  readonly includeHistory?: boolean;
  readonly audit?: AuditOptions;
}): Promise<WorldSnapshot> {
  const { bookRoot, storage, bookId, asOfChapter } = input;
  const observer = parseWorldObserver(input.observer, input.povCharacter, asOfChapter);
  const invalid = input.staleChapters ?? (storage
    ? await readInvalidSettlementChapters(storage, bookId, bookRoot)
    : []);
  const staleChapters = invalid.filter((ch) => asOfChapter === undefined || ch <= asOfChapter);
  const character = observer.kind === "character"
    ? { ...identifyObserver(storage, bookId, input.map, observer.ref, asOfChapter!, staleChapters), ref: observer.ref }
    : undefined;
  const source = await resolveWorldProjection({ ...input, staleChapters, povCharacter: character?.id ?? character?.name });
  const identity = observer.kind === "character" ? (character?.id ? { characterId: character.id } : null) : observer.kind;
  const { current, history } = storage && identity ? readWorldBeliefs({
    storage, bookId, observer: identity, asOfChapter, staleChapters,
  }) : { current: [], history: [] };
  const beliefs = { current, history: input.includeHistory ? history : [] };
  if (observer.kind !== "author") {
    const restricted = await restrictWorldProjection(source, bookId, asOfChapter!, character, current);
    return { ...restricted, beliefs };
  }

  const changes = history.filter(({ observer, claim }) => observer === "objective" && "routeId" in claim);
  const map = objectiveMap(source.map, current);
  const context = source.continuityContext;
  const continuity = !input.audit && !changes.length ? source.continuity : detectSpatialContinuityIssues(confirmedWorldMap(source), {
    ...input.audit, asOfChapter,
    chapterStoryDays: new Map(Object.entries(context.chapterStoryDays).map(([key, day]) => [Number(key), day])),
    simultaneousChapters: new Set(context.simultaneousChapterPairs),
    characterFactions: new Map(Object.entries(context.characterFactions)),
    ...(changes.length ? { routesAt: (chapter: number) => objectiveMap(source.map, currentWorldBeliefsAt(changes, chapter)) } : {}),
  });
  return { ...source, map, continuity, beliefs };
}

/** 待核手标仍供作者查看，不得作为已确认的在场证据或重算体检的起止点。 */
export function confirmedWorldMap(projection: WorldProjectionResult): WorldMapDocument {
  const { map, staleChapters } = projection;
  if (!staleChapters?.length) return map;
  const excluded = new Set(staleChapters);
  return { ...map, characterPins: map.characterPins.filter((pin) => !excluded.has(pin.chapterNumber)) };
}
