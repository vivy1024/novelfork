/**
 * 规律胶囊库的前端读取通道。
 *
 * 胶囊是手写固定的跨题材写作要求，后端一次返回全库（百把条小文本），
 * 这里做一次拉取后按 bookId 缓存、按 stage 分发——内容静态，不需要反复回源。
 * 宿主传了 fetchImpl（runtimeFetch）时优先走它，否则回退到直连 fetchJson。
 */

import { fetchJson } from "@/hooks/use-api";

export type CraftCapsuleStageId =
  | "story-core"
  | "protagonist"
  | "relationship-web"
  | "volume-beats"
  | "chapter-scenes"
  | "outline-global"
  | "outline-section"
  | "outline-opening";

export interface CraftCapsuleLite {
  readonly id: string;
  readonly stage: CraftCapsuleStageId;
  /** 大白话标题：默认只露这一行。 */
  readonly title: string;
  /** 违反这条会怎样坏掉。 */
  readonly whyItBreaks: string;
  /** 自查三问。 */
  readonly selfCheckQuestions: readonly string[];
  /** 给叙述者的提问指令（只追问，不替作者写稿）。 */
  readonly aiCoachPrompt: string;
}

interface CraftCapsuleResponse {
  readonly capsules?: readonly CraftCapsuleLite[];
}

export type CraftCapsuleFetchImpl = (input: string, init?: RequestInit) => Promise<unknown>;

const cache = new Map<string, Promise<readonly CraftCapsuleLite[]>>();

async function loadCapsules(bookId: string, fetchImpl?: CraftCapsuleFetchImpl): Promise<readonly CraftCapsuleLite[]> {
  const path = `/api/books/${encodeURIComponent(bookId)}/craft-capsules`;
  const payload = fetchImpl
    ? ((await fetchImpl(path)) as CraftCapsuleResponse)
    : await fetchJson<CraftCapsuleResponse>(path);
  return payload.capsules ?? [];
}

/** 全库一次拉取并缓存（同书复用同一份在途/已完成的请求）。 */
export function fetchCraftCapsules(
  bookId: string,
  options: { readonly fetchImpl?: CraftCapsuleFetchImpl } = {},
): Promise<readonly CraftCapsuleLite[]> {
  const key = bookId;
  const existing = cache.get(key);
  if (existing) return existing;
  const promise = loadCapsules(bookId, options.fetchImpl).catch((error) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, promise);
  return promise;
}

export function capsulesForStage(all: readonly CraftCapsuleLite[], stage: CraftCapsuleStageId): readonly CraftCapsuleLite[] {
  return all.filter((capsule) => capsule.stage === stage);
}

/** 仅供测试重置缓存。 */
export function resetCraftCapsuleCache(): void {
  cache.clear();
}
