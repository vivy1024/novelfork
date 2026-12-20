import { useEffect, useRef, useState } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { fetchJson, useAuthorizedMediaUrl } from "@/hooks/use-api";
import { HighlightedText } from "./search/highlight";
import type { SearchNavigateTarget } from "./search/types";

function MediaReference({ path, title, kind }: { path: string; title: string; kind: string }) {
  const src = useAuthorizedMediaUrl(`${path}/content`);
  if (!src) return <p role="status">媒体暂不可用</p>;
  if (kind === "audio") return <audio controls src={src} aria-label={title} className="max-w-full" />;
  if (kind === "video") return <video controls src={src} aria-label={title} className="max-w-full" />;
  return <img src={src} alt={title} className="max-h-[60vh] max-w-full object-contain" />;
}

interface Detail { text: string; media?: { path: string; kind: string } }

async function readReference(hit: SearchNavigateTarget, signal: AbortSignal): Promise<Detail> {
  const get = <T,>(url: string) => fetchJson<T>(url, { signal });
  if (hit.kind === "knowledge") {
    const row = await get<{ currentContent: string }>(`/api/knowledge/entries/${encodeURIComponent(hit.entryId)}`);
    return { text: row.currentContent };
  }
  const root = `/api/books/${encodeURIComponent(hit.bookId)}`;
  if ((hit.kind === "chapter" || hit.kind === "memory") && hit.chapterNumber) {
    const row = await get<{ content: string }>(`${root}/chapters/${hit.chapterNumber}`);
    return { text: row.content };
  }
  if (hit.kind === "entry") {
    const { entry } = await get<{ entry: {contentMd: string; summaryMd?: string} }>(`${root}/jingwei/entries/${encodeURIComponent(hit.entryId)}`);
    return { text: entry.contentMd || entry.summaryMd || hit.snippet || "" };
  }
  if (hit.kind === "media") {
    const path = `${root}/media-assets/${encodeURIComponent(hit.mediaId)}`;
    const { asset } = await get<{ asset: { bookId: string; assetId: string; kind: string; prompt?: string } }>(path);
    if (asset.bookId !== hit.bookId || asset.assetId !== hit.mediaId) throw new Error("媒体归属不符");
    return { text: asset.prompt ?? "", media: { path, kind: asset.kind } };
  }
  return { text: hit.snippet ?? "" };
}

/** 跨书只看选中的一条，始终保留当前书的草稿、会话及授权边界。 */
export function SearchReference({ hit, onClose }: { hit: SearchNavigateTarget; onClose: () => void }) {
  const [detail, setDetail] = useState<Detail | null>();
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    setDetail(undefined);
    void readReference(hit, controller.signal).then(
      value => { if (!controller.signal.aborted) setDetail(value); },
      () => { if (!controller.signal.aborted) setDetail(null); },
    );
    return () => controller.abort();
  }, [hit]);
  useEffect(() => { body.current?.querySelector("mark")?.scrollIntoView?.({ block: "center" }); }, [detail]);
  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent className="flex min-h-0 flex-col">
      <SheetHeader>
        <SheetTitle>{hit.title}</SheetTitle>
        <SheetDescription>{hit.kind === "knowledge" ? "知识库" : hit.bookTitle || "作品资料"} · 只读对照</SheetDescription>
      </SheetHeader>
      <div ref={body} className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words px-4 pb-6 text-sm leading-7">
        {detail === undefined ? <p role="status">读取中…</p> : detail === null ? <p role="alert">无法读取这条资料，请确认访问权限或重新搜索。</p> : <>
          {detail.media && <MediaReference {...detail.media} title={hit.title} />}
          <HighlightedText text={detail.text || hit.snippet || "暂无文字内容"} query={hit.query} />
        </>}
      </div>
    </SheetContent>
  </Sheet>;
}
