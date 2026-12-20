import type { MediaAssetRecord } from "../media-assets/types.js";

/** 只允许本地点的插图和独立场景图，不允许地图层、其他地点和未就绪的素材。 */
export function canIllustrateLocation(asset: MediaAssetRecord, bookId: string, locationId: string) {
  const ref = asset.boundEntityRef;
  return asset.bookId === bookId && asset.kind === "image" && asset.status === "ready"
    && ["image/png", "image/jpeg", "image/webp"].includes(asset.mimeType ?? "")
    && asset.fileName?.startsWith(`${asset.assetId}.`) === true
    && (ref?.scope === "scene" || (ref?.scope === "location" && ref.entityId === locationId));
}

export function rehearsalImageUrl(bookId: string, image: Pick<MediaAssetRecord, "assetId" | "revision">) {
  return `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(image.assetId)}/content?rehearsalRevision=${image.revision}`;
}

/** 浏览器与服务端共用的试演白名单，不传书根、作者地图、证据或预判结果。 */
export interface RehearsalStart {
  readonly povCharacter: string;
  readonly asOfChapter: number;
  /** 分支起点。移动后仍传起点，当前位置由服务端依据选择重建。 */
  readonly locationId: string;
  readonly branch: "a" | "b";
}

export type RehearsalRequest = RehearsalStart & (
  | { readonly action: "open" }
  | ({ readonly baseRevision: string; readonly version: number } & (
      | { readonly action: "choose"; readonly choiceId: string }
      | { readonly action: "undo" | "save" | "load" | "restart" }
    ))
);

export interface RehearsalChoice {
  readonly id: string;
  readonly kind: "move" | "observe";
  readonly label: string;
  readonly hint: string;
}

export interface RehearsalScene extends RehearsalStart {
  readonly baseRevision: string;
  readonly version: number;
  readonly characterName: string;
  readonly location: { readonly id: string; readonly name: string };
  readonly cast: readonly string[];
  /** 仅返回绑定本次场景的取图凭据，不把媒体库标识交给玩家。 */
  readonly illustration?: string;
  readonly environment: string;
  readonly dialogue: string;
  readonly choices: readonly RehearsalChoice[];
  readonly outcome: { readonly kind: "arrived" | "blocked" | "observed"; readonly text: string } | null;
  readonly step: number;
  readonly canUndo: boolean;
  readonly canLoad: boolean;
  /** 改稿后起点已不再可见时，必须返回地图另选起点。 */
  readonly canRestart?: boolean;
  /** 正史变更时不回放旧选择。仅允许用本响应的基准、版本明确 restart。 */
  readonly stale: boolean;
  readonly notice?: string;
}

export function rehearsalSceneImageUrl(bookId: string, scene: RehearsalScene) {
  const { branch, povCharacter, locationId, asOfChapter, illustration } = scene;
  const query = new URLSearchParams({ branch, povCharacter, locationId, asOfChapter: String(asOfChapter), token: illustration ?? "" });
  return `/api/books/${encodeURIComponent(bookId)}/world-map/rehearsal/illustration?${query}`;
}
