import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";
import { z } from "zod";

import { readBookConfigFile } from "../book-config/book-config-lock.js";
import { readInvalidSettlementChapters } from "../narrative-memory/settlement-freshness.js";
import { readMediaAssetContent } from "../media-assets/store.js";
import { canIllustrateLocation } from "./rehearsal-contract.js";
import type { RehearsalChoice, RehearsalRequest, RehearsalScene, RehearsalStart } from "./rehearsal-contract.js";
import {
  digest, fingerprint, invalidBranch, manuscriptRevision, MAX_STEPS, readRehearsalBranch, readRehearsalImage, RehearsalError,
  type RehearsalBranch, verifyRehearsalSources, writeRehearsalBranch,
} from "./rehearsal-store.js";
import { edgeVisibleAt, travelHoursForEdge } from "./spatial-query.js";
import { loadWorldMap, withWorldMapWrite } from "./store.js";
import type { WorldMapDocument, WorldRouteEdge } from "./types.js";
import { identifyObserver } from "./world-observer.js";
import { readWorldSnapshot, type WorldSnapshot } from "./world-snapshot.js";

const startSchema = z.object({
  povCharacter: z.string().trim().min(1).max(512),
  asOfChapter: z.number().int().positive(),
  locationId: z.string().trim().min(1).max(120),
  branch: z.enum(["a", "b"]),
}).strict();
const mutation = startSchema.extend({ baseRevision: fingerprint, version: z.number().int().nonnegative() });
const requestSchema = z.discriminatedUnion("action", [
  startSchema.extend({ action: z.literal("open") }),
  mutation.extend({ action: z.literal("choose"), choiceId: fingerprint }),
  mutation.extend({ action: z.enum(["undo", "save", "load", "restart"]) }),
]);

interface RehearsalInput {
  readonly storage: StorageDatabase;
  readonly bookRoot: string;
  readonly bookId: string;
  readonly request: unknown;
}

function conflict(): never {
  throw new RehearsalError("原稿基准或分支版本已变化。", "旧画面不能覆盖新进度。", "请重新进入试演，核对后再选择。", "WORLD_MAP_REVISION_CONFLICT");
}

function unavailable(): never {
  throw new RehearsalError("当前视角无法在此处试演。", "该章尚不能确认角色或地点。", "请核对章末、角色和可见地点后再进入。");
}

/** 只判定选中的单条显式路线，不能替玩家另寻一条隐藏的路。 */
function destination(map: WorldMapDocument, edge: WorldRouteEdge, from: string, chapter: number) {
  if (!edgeVisibleAt(edge, chapter) || !Number.isFinite(travelHoursForEdge(map, edge, "walk"))) return;
  if (edge.fromLocationId === from) return edge.toLocationId;
  if (edge.bidirectional && edge.toLocationId === from) return edge.fromLocationId;
}

interface Option {
  readonly choice: RehearsalChoice;
  readonly move?: { readonly edgeId: string; readonly to: string; readonly name: string };
}

/** 选项、场景和回放只接受角色白名单切片。路线名、封锁说明、人物备注和底图都可能包含剧透。 */
function stageFor(view: WorldSnapshot, start: RehearsalStart, key: string) {
  const places = new Map(view.map.locations.map(({ id, name }) => [id, { id, name }]));
  const reports = new Map<string, string>();
  const routes = new Map<string, string>();
  for (const { claim, summary } of view.beliefs?.current ?? []) {
    if ("routeId" in claim) routes.set(claim.routeId, summary);
    else reports.set(claim.locationId, summary);
  }
  const byPlace = new Map<string, Option[]>();
  const knownClosures = new Map<string, string>();
  for (const edge of view.map.edges) {
    const hint = routes.get(edge.id);
    if (!hint) continue;
    for (const from of new Set([edge.fromLocationId, edge.toLocationId])) {
      if (edge.terrain === "blocked") {
        const to = from === edge.fromLocationId ? edge.toLocationId : edge.bidirectional ? edge.fromLocationId : undefined;
        const neighbor = to && places.get(to);
        if (neighbor && !knownClosures.has(from)) knownClosures.set(from, `通往${neighbor.name}的路，${hint}。`);
        continue;
      }
      const to = destination(view.map, edge, from, start.asOfChapter);
      const target = to && places.get(to);
      if (!target || !places.has(from)) continue;
      const moves = byPlace.get(from) ?? [];
      moves.push({
        choice: { id: digest([key, from, edge.id]), kind: "move", label: `步行前往${target.name}`, hint },
        move: { edgeId: edge.id, to: target.id, name: target.name },
      });
      byPlace.set(from, moves);
    }
  }

  function replay(choices: RehearsalBranch["choices"]) {
    let at = start.locationId;
    let outcome: RehearsalScene["outcome"] = null;
    const blocked = new Set<string>();
    const options = (): Option[] => [
      ...(byPlace.get(at) ?? []).filter(({ move }) => move && !blocked.has(move.edgeId)),
      { choice: { id: digest([key, at]), kind: "observe", label: "留在原地观察", hint: "停下脚步，理一理手头的线索。" } },
    ];
    for (const { id, result } of choices) {
      const option = options().find(({ choice }) => choice.id === id);
      if (!option || (option.choice.kind === "observe") !== (result === "observed")) invalidBranch();
      if (!option.move) {
        const place = places.get(at);
        if (!place) invalidBranch();
        outcome = { kind: "observed", text: reports.get(at) ?? `在${place.name}停留片刻，暂时没有新的线索。` };
      } else if (result === "blocked") {
        blocked.add(option.move.edgeId);
        outcome = { kind: "blocked", text: `走近才发现，这条去${option.move.name}的路走不通。只好折回。` };
      } else {
        at = option.move.to;
        outcome = { kind: "arrived", text: `沿着这条路，抵达了${option.move.name}。` };
      }
    }
    const location = places.get(at);
    if (!location) unavailable();
    const rumored = view.disclosure.pov?.byLocation[at]?.state === "rumored";
    const assumption = `试演假设：此刻身在${location.name}。${rumored ? "原稿中这里仅有传闻。" : ""}`;
    const environment = [assumption, reports.get(at), knownClosures.get(at)].filter(Boolean).join(" ");
    const available = options();
    const goal = available[0]?.move?.name;
    const dialogue = outcome?.kind === "blocked" ? "走不通了。得再想想办法。"
      : goal ? `去${goal}，要不要走一趟？` : "先留在这里，看看周围的动静。";
    return { location, environment, dialogue, available, outcome };
  }
  return { origin: places.get(start.locationId), replay };
}

type InternalScene = RehearsalScene & { readonly media?: { assetId: string; revision: number } };

async function runBranch({ storage, bookId, bookRoot }: RehearsalInput, request: RehearsalRequest): Promise<InternalScene> {
  const { asOfChapter, branch, locationId, povCharacter } = request;
  const start = { asOfChapter, branch, locationId, povCharacter };
  await verifyRehearsalSources(bookRoot);
  const book = await readBookConfigFile(bookRoot);
  if (book?.id !== undefined && book.id !== bookId) {
    throw new RehearsalError("无法核对作品。", "不能跨书读取试演。", "请从本书地图重新进入。", "BOOK_NOT_FOUND");
  }
  const [{ map, revision }, invalid] = await Promise.all([
    loadWorldMap(bookRoot), readInvalidSettlementChapters(storage, bookId, bookRoot),
  ]);
  const staleChapters = invalid.filter((chapter) => chapter <= asOfChapter);
  const source = { storage, bookId, bookRoot, map, asOfChapter, staleChapters };
  let actor;
  try {
    actor = identifyObserver(storage, bookId, map, povCharacter, asOfChapter, staleChapters);
  } catch {
    unavailable();
  }
  const key = digest([bookId, actor.id ? ["id", actor.id] : ["name", actor.name], asOfChapter, locationId, branch]);
  const [stored, manuscript, view] = await Promise.all([
    readRehearsalBranch(bookRoot, key), manuscriptRevision(storage, bookId, bookRoot, asOfChapter),
    readWorldSnapshot({ ...source, observer: "character", povCharacter: actor.id ?? actor.name }),
  ]);
  const baseRevision = digest([key, revision, manuscript, staleChapters, actor.name,
    view.map.locations.map(({ id, name }) => [id, name]), view.disclosure.pov?.byLocation, view.beliefs?.current]);
  const stage = stageFor(view, start, key);
  const version = stored?.version ?? 0;
  const common = { ...start, characterName: actor.name, cast: [actor.name], baseRevision, version };
  if (request.action !== "open") {
    if (version !== request.version) conflict();
    if (request.baseRevision !== baseRevision && request.baseRevision !== stored?.baseRevision) conflict();
  }
  if (stored && stored.baseRevision !== baseRevision && request.action !== "restart") {
    return {
      ...common, stale: true, location: stage.origin ?? { id: locationId, name: "原试演起点" },
      choices: [], step: 0, canUndo: false, canLoad: false, canRestart: Boolean(stage.origin), outcome: null, dialogue: "", environment: "",
      notice: stage.origin ? "原稿基准已变化，旧选择和存档已暂停。请核对后重新开始此分支。"
        : "原稿基准已变化，当前角色无法再从这里起步。请返回地图选择其他地点。",
    };
  }
  if (!stage.origin) unavailable();
  const state: RehearsalBranch = stored ?? { schemaVersion: 1, baseRevision, version, choices: [], saved: null };
  if (request.action === "restart") {
    if (request.baseRevision !== baseRevision) conflict();
    state.baseRevision = baseRevision;
    state.choices = [];
    state.saved = null;
  } else if (request.action === "undo") {
    if (!state.choices.pop()) throw new RehearsalError("已经回到起点。", "没有更早的选择。", "请从当前场景继续。");
  } else if (request.action === "save") {
    state.saved = [...state.choices];
  } else if (request.action === "load") {
    if (!state.saved) throw new RehearsalError("本分支尚未存档。", "不能借用其他分支的进度。", "请先在本分支存档。");
    state.choices = [...state.saved];
  } else if (request.action === "choose") {
    const current = stage.replay(state.choices);
    const option = current.available.find(({ choice }) => choice.id === request.choiceId);
    if (!option || state.choices.length >= MAX_STEPS) {
      throw new RehearsalError("当前不能执行这个选择。", "只能使用本场景列出的行动。", "请重新进入试演后再选择。");
    }
    if (option.move) {
      // 到这里才允许世界判定。只写结果差异，不保存客观投影、原句或受阻原因。
      const { edgeId, to } = option.move;
      const { map: world } = await readWorldSnapshot({ ...source, observer: "author" });
      const edge = world.edges.find((route) => route.id === edgeId);
      const passed = edge && destination(world, edge, current.location.id, asOfChapter) === to;
      state.choices.push({ id: option.choice.id, result: passed ? "arrived" : "blocked" });
    } else {
      state.choices.push({ id: option.choice.id, result: "observed" });
    }
  }
  const { location, environment, dialogue, available, outcome } = stage.replay(state.choices);
  if (request.action !== "open") {
    if (await manuscriptRevision(storage, bookId, bookRoot, asOfChapter) !== manuscript) conflict();
    state.version++;
    await writeRehearsalBranch(bookRoot, key, state);
  }
  const full = state.choices.length >= MAX_STEPS;
  // 只为角色已亲见的当前位置取图；传闻、未核对的稿本、仅有名字的旧角色均不用作者素材。
  const illustration = actor.id && !staleChapters.length && view.disclosure.pov?.byLocation[location.id]?.state === "revealed"
    ? await readRehearsalImage(bookRoot, bookId, map.locations.find((loc) => loc.id === location.id), actor.id, asOfChapter)
    : undefined;
  return {
    ...common, location, environment, dialogue, outcome, version: state.version, stale: false,
    ...(illustration ? { media: illustration, illustration: digest([baseRevision, state.version, illustration]) } : {}),
    step: state.choices.length, canUndo: !!state.choices.length, canLoad: state.saved !== null,
    choices: full ? [] : available.map(({ choice }) => choice),
    ...(full ? { notice: "本分支的选择记录已满，请回退或重新开始。" } : {}),
  };
}

/** 作品与书根只接受宿主的绑定；玩家请求严格拒绝额外字段。打开场景不创建文件。 */
export async function runWorldRehearsal(input: RehearsalInput): Promise<RehearsalScene> {
  const request = requestSchema.safeParse(input.request);
  if (!request.success) throw new RehearsalError("试演参数不完整或不适用。", "无法定位本次选择。", "请从地图重新进入试演。");
  try {
    const { media: _private, ...scene } = await withWorldMapWrite(input.bookRoot, () => runBranch(input, request.data));
    return scene;
  } catch (error) {
    if (error instanceof RehearsalError) throw error;
    throw new RehearsalError("暂时无法完成试演。", "未能核对原稿或读写分支。", "请检查作品和试演记录后重试。", "WORLD_MAP_CORRUPTED");
  }
}

/** 读取时复核可见性和分支版本。只允许 open，绝不接受客户端传入的素材号或文件路径。 */
export async function openRehearsalIllustration(input: RehearsalInput, token: string) {
  const start = startSchema.safeParse(input.request);
  if (!start.success || !fingerprint.safeParse(token).success) return;
  return withWorldMapWrite(input.bookRoot, async () => {
    const scene = await runBranch(input, { ...start.data, action: "open" });
    if (!scene.media || scene.illustration !== token) return;
    const { record, bytes } = await readMediaAssetContent(input.bookRoot, scene.media.assetId);
    if (record.revision !== scene.media.revision || !canIllustrateLocation(record, input.bookId, scene.location.id)) return;
    return { bytes, mimeType: record.mimeType! };
  });
}
