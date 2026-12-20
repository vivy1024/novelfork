import { useEffect, useState } from "react";
import type { StudioWorkbenchZone } from "./IdeWorkbench";
import { useSearchReturnHistory } from "./search/return-origin";
import type { SearchNavigateTarget, WorkbenchOriginSnapshot } from "./search/types";

interface Navigation {
  bookId?: string;
  bookTitle?: string;
  sessionId?: string | null;
  tabId: string | null;
  title?: string;
  zone: StudioWorkbenchZone;
  overlay: string | null;
  mapFocus?: string | null;
  openChapter: (chapter: number, quote?: string) => void;
  openEntry: (id: string) => void;
  openMap: (focus: string) => void;
  openSession: (id: string) => void;
  restore: (origin: WorkbenchOriginSnapshot) => void;
  /** 拆书、地图编辑期间不以资料跳转覆盖未保存工作。 */
  referenceOnly: boolean;
}

function activePaper() {
  return Array.from(document.querySelectorAll<HTMLElement>(".chapter-editor-wrapper")).find(
    node => !node.closest('[inert], [data-draft-pane="split"]') && node.getClientRects().length > 0,
  );
}

export function useWorkbenchSearch(nav: Navigation) {
  const history = useSearchReturnHistory();
  const [reference, setReference] = useState<SearchNavigateTarget | null>(null);
  const { clear } = history;
  useEffect(() => {
    clear();
    setReference(null);
  }, [nav.bookId, clear]);

  function captureOrigin() {
    return {
      label: nav.title || nav.bookTitle || "作品总览",
      bookId: nav.bookId ?? null,
      activeTabId: nav.tabId,
      activeZone: nav.zone,
      activeSessionId: nav.sessionId,
      centerOverlay: nav.overlay,
      worldMapEntryId: nav.mapFocus,
      innerScrollTop: activePaper()?.scrollTop,
    };
  }

  function onNavigate(hit: SearchNavigateTarget) {
    if (hit.kind === "knowledge" || hit.bookId !== nav.bookId || nav.referenceOnly) {
      setReference(hit);
      return;
    }
    switch (hit.kind) {
      case "chapter":
        if (hit.chapterNumber) nav.openChapter(hit.chapterNumber, hit.offset !== undefined ? hit.query : undefined);
        else setReference(hit);
        break;
      case "entry": nav.openEntry(hit.entryId); break;
      case "map": nav.openMap(`search:${hit.category === "location" ? "location" : "map"}:${hit.mapId}`); break;
      case "session": nav.openSession(hit.narratorId); break;
      case "media": case "memory": setReference(hit); break;
    }
  }

  function onRestoreOrigin(origin: WorkbenchOriginSnapshot) {
    if (origin.bookId !== nav.bookId) return;
    setReference(null);
    nav.restore(origin);
    const scroll = origin.innerScrollTop;
    if (scroll !== undefined) requestAnimationFrame(() => {
      const paper = activePaper();
      if (paper) paper.scrollTop = scroll;
    });
  }
  return { history, captureOrigin, onNavigate, onRestoreOrigin, reference, closeReference: () => setReference(null) };
}
