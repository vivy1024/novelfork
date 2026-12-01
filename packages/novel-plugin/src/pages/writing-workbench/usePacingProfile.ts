/**
 * 本书节奏档案（GET /api/books/:bookId/pacing-profile）的前端 Hook。
 *
 * 组件不写节奏数字：断档、冷场、伏笔阈值都从这里拿到的档案换算。
 * 加载前、加载失败或没有 bookId 时返回规则默认档案，界面照常渲染；需要区分「真读到了」的界面
 * （如书籍设置的节奏档案分区）看 status。
 * 同一 bookId 的在途请求去重。作者改了覆写或每章字数后派发写作进度事件（writing-progress-event），
 * 同一工作台里所有用到本 Hook 的组件都会重读；也可以直接调用 reload。
 */

import { useCallback, useEffect, useState } from "react";

import { DEFAULT_PACING_PROFILE } from "../../engine/pacing-profile/profile.js";
import { pacingProfileFromPayload, type PacingProfilePayload } from "../../engine/pacing-profile/payload.js";
import type { PacingProfile } from "../../engine/pacing-profile/types.js";
import { WRITING_PROGRESS_EVENT, writingProgressBookId } from "./writing-progress-event";

/** loading：首次读取中；ready：已读到本书档案（或没有 bookId）；error：读取失败，profile 为规则默认。 */
export type PacingProfileStatus = "loading" | "ready" | "error";

interface PacingProfileFetchResult {
  readonly profile: PacingProfile;
  readonly ok: boolean;
}

const inFlight = new Map<string, Promise<PacingProfileFetchResult>>();

async function fetchPacingProfile(bookId: string): Promise<PacingProfileFetchResult> {
  const existing = inFlight.get(bookId);
  if (existing) return existing;
  const promise = (async (): Promise<PacingProfileFetchResult> => {
    try {
      const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/pacing-profile`);
      if (!res.ok) return { profile: DEFAULT_PACING_PROFILE, ok: false };
      return { profile: pacingProfileFromPayload((await res.json()) as PacingProfilePayload), ok: true };
    } catch {
      return { profile: DEFAULT_PACING_PROFILE, ok: false };
    } finally {
      inFlight.delete(bookId);
    }
  })();
  inFlight.set(bookId, promise);
  return promise;
}

interface PacingProfileState {
  readonly bookId: string;
  readonly profile: PacingProfile;
  readonly status: PacingProfileStatus;
}

export function usePacingProfile(bookId: string | undefined): {
  readonly profile: PacingProfile;
  readonly status: PacingProfileStatus;
  readonly reload: () => void;
} {
  const key = bookId?.trim() ?? "";
  const [state, setState] = useState<PacingProfileState>({
    bookId: key,
    profile: DEFAULT_PACING_PROFILE,
    status: key ? "loading" : "ready",
  });
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (!key) {
      setState({ bookId: "", profile: DEFAULT_PACING_PROFILE, status: "ready" });
      return;
    }
    // 换书时先回到默认档案并标记读取中，不把上一本书的数沿用过来；同书重读时保留旧值，不闪。
    setState((current) => (current.bookId === key ? current : { bookId: key, profile: DEFAULT_PACING_PROFILE, status: "loading" }));
    let cancelled = false;
    void fetchPacingProfile(key).then((result) => {
      if (cancelled) return;
      setState((current) => ({
        bookId: key,
        // 重读失败时保留已读到的档案，只把状态标成 error。
        profile: result.ok || current.bookId !== key || current.status !== "ready" ? result.profile : current.profile,
        status: result.ok ? "ready" : "error",
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [key, nonce]);

  // 改节奏档案、改每章字数、写章结算推进到新卷，都会派发写作进度事件；同书档案据此重读，不必刷新页面。
  useEffect(() => {
    if (!key || typeof window === "undefined") return;
    const handler = (event: Event) => {
      const eventBookId = writingProgressBookId(event);
      if (eventBookId && eventBookId !== key) return;
      reload();
    };
    window.addEventListener(WRITING_PROGRESS_EVENT, handler);
    return () => window.removeEventListener(WRITING_PROGRESS_EVENT, handler);
  }, [key, reload]);

  const current = state.bookId === key ? state : { profile: DEFAULT_PACING_PROFILE, status: key ? "loading" as const : "ready" as const };
  return { profile: current.profile, status: current.status, reload };
}
