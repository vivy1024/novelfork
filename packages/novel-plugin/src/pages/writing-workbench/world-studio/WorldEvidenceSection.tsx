import { useEffect, useState } from "react";
import { BookOpen, ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ApiRequestError, fetchJson } from "@/hooks/use-api";
import type { WorldBeliefView } from "../../../engine/world-map/world-beliefs";
import type { WorldObserver } from "../../../engine/world-map/world-observer";
import type { EvidenceSource } from "../../../engine/writing-resource/evidence-source";
import type { AtlasSelection } from "./atlas-view-contracts";
import type { DisclosureResolution, WorldProjectionResult } from "./world-map-client-types";

type Belief = Omit<WorldBeliefView, "evidenceText">;
type EvidenceRecord = Partial<EvidenceSource> & (
  | ({ kind: "belief" } & Belief)
  | { kind: "event" | "fact" | "pin"; id: string; summary: string; chapterNumber: number }
);
interface EvidencePage {
  ok: boolean;
  target: { locationId: string } | { routeId: string };
  observer: WorldObserver["kind"];
  asOfChapter: number | null;
  current: Belief[];
  records: EvidenceRecord[];
  nextOffset: number | null;
  disclosure?: DisclosureResolution;
  locationLinks?: { locationId: string; entryId: string }[];
  characterEntryIds?: string[];
  foreshadowEntryIds?: string[];
}

interface Props {
  bookId: string;
  selection: NonNullable<AtlasSelection>;
  title: string;
  observer: WorldObserver["kind"];
  povId?: string;
  asOfChapter: number | null;
  projection: WorldProjectionResult;
  onOpenEntry?: (entryId: string, title: string) => void;
  onOpenForeshadow?: (entryId: string) => void;
  onOpenChapter?: (chapter: number, quote?: string) => void;
}

const groupNames = { objective: "客观事实", reader: "读者已知", character: "角色认知" };
const memoryNames = { event: "地点事件", fact: "地点事实", pin: "到访记录" };
function beliefLabel({ observer, observerName }: Belief) {
  return typeof observer === "string" ? groupNames[observer] : observerName || groupNames.character;
}

/** 由检查器按书、选中对象、章末和观察者重新挂载；翻页只延长历史，不覆盖当前判断。 */
export function WorldEvidenceSection({ bookId, selection, title, observer, povId, asOfChapter, projection,
  onOpenEntry, onOpenForeshadow, onOpenChapter }: Props) {
  const pov = povId || projection.disclosure.pov?.character;
  const [page, setPage] = useState<EvidencePage>();
  const [request, setRequest] = useState({ offset: 0 });
  const [status, setStatus] = useState<"loading" | "ready" | { error: string }>("loading");
  const author = observer === "author";
  const { kind, id } = selection;
  const load = (offset: number) => {
    setStatus("loading");
    setRequest({ offset });
  };
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ observer, [kind === "edge" ? "routeId" : "locationId"]: id });
    if (asOfChapter !== null) params.set("asOfChapter", String(asOfChapter));
    if (observer === "character" && pov) params.set("pov", pov);
    if (request.offset) params.set("offset", String(request.offset));
    void fetchJson<EvidencePage>(`/api/books/${encodeURIComponent(bookId)}/world-map/evidence?${params}`, { signal })
      .then((data) => {
        if (signal.aborted) return;
        const target = "routeId" in data.target ? kind === "edge" && data.target.routeId === id
          : kind === "location" && data.target.locationId === id;
        if (!data.ok || !target || data.observer !== observer || data.asOfChapter !== asOfChapter
          || !Array.isArray(data.current) || !Array.isArray(data.records)
          || (data.nextOffset !== null && (!Number.isSafeInteger(data.nextOffset) || data.nextOffset <= request.offset))) {
          throw new Error("地图证据与请求范围不符");
        }
        const inRange = ({ chapterNumber }: { chapterNumber: number }) => Number.isSafeInteger(chapterNumber)
          && chapterNumber > 0 && (asOfChapter === null || chapterNumber <= asOfChapter);
        const visible = (item: Belief) => {
          if (!inRange(item)) return false;
          if (kind === "edge" ? !("routeId" in item.claim && item.claim.routeId === id)
            : !("locationId" in item.claim && item.claim.locationId === id)) return false;
          if (author) return true;
          if (observer === "reader") return item.observer === "reader";
          return typeof item.observer === "object" && (!povId || item.observer.characterId === povId);
        };
        const records = data.records.filter((item) => item.kind === "belief" ? visible(item) : author && inRange(item));
        setPage((previous) => previous && request.offset
          ? { ...previous, records: [...previous.records, ...records], nextOffset: data.nextOffset }
          : { ...data, current: data.current.filter(visible), records });
        setStatus("ready");
      }).catch((error) => {
        if (signal.aborted) return;
        if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status ?? 0)) setPage(undefined);
        setStatus({ error: error instanceof ApiRequestError && error.message
          ? error.message : "地图证据读取失败，请核对视角与章节后重试。" });
      });
    return () => controller.abort();
  }, [bookId, kind, id, observer, pov, povId, asOfChapter, request, author]);

  const groups = (Object.keys(groupNames) as (keyof typeof groupNames)[]).map((key) => ({
    key, items: page?.current.filter((item) => key === "character" ? typeof item.observer === "object" : item.observer === key) ?? [],
  })).filter((group) => group.items.length > 0);
  const currentIds = new Set(page?.current.map((item) => item.eventId));
  const locations = author ? page?.locationLinks ?? [] : [];
  const characters = author ? page?.characterEntryIds ?? [] : [];
  const foreshadows = author && asOfChapter === null ? page?.foreshadowEntryIds ?? [] : [];
  const stale = author ? projection.staleChapters ?? [] : [];
  return (
    <section aria-label="地图证据" aria-busy={status === "loading"} data-testid="inspector-world-evidence"
      className="mb-3 flex min-w-0 flex-col gap-2 rounded-lg bg-muted/25 p-2.5 tabular-nums [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-semibold">{title} · {author ? "分视角证据" : "本视角的说法"}</span>
        <span className="text-2xs text-muted-foreground">{asOfChapter === null ? "全书" : `截至第 ${asOfChapter} 章`}</span>
      </div>
      {stale.length > 0 && <p className="text-2xs text-warning">{stale.map((n) => `第${n}章待重结算`).join("、")}</p>}
      {page && <>
        <div className="flex flex-col gap-2" data-testid={author ? "inspector-perspective-comparison" : "inspector-restricted-claims"}>
          {!author && page.disclosure && <span className="text-muted-foreground">
            {page.disclosure.state === "rumored" ? "仅有传闻" : page.disclosure.state === "revealed" ? "已揭示" : "尚未揭示"}
          </span>}
          {!groups.length && <p className="text-muted-foreground">当前认知未知</p>}
          {groups.map(({ key, items }) => (
            <div className="flex flex-col gap-1" key={key} data-testid={`perspective-group-${key}`}>
              <span className="text-2xs font-semibold text-muted-foreground">{groupNames[key]}</span>
              {items.map((item, index) => (
                <div key={item.eventId ?? index} className="rounded-md bg-card p-2">
                  <span className="text-2xs text-muted-foreground">
                    {author && key === "character" && `${beliefLabel(item)} · `}第 {item.chapterNumber} 章
                  </span>
                  <p>{item.summary}</p>
                </div>
              ))}
            </div>
          ))}
          {author && groups.length > 0 && groups.length < 3 && <p className="text-2xs text-muted-foreground" data-testid="perspective-partial-hint">
            其他视角暂无记录。
          </p>}
        </div>
        {!!(locations.length || characters.length || foreshadows.length) && (
          <div className="flex flex-wrap gap-1" data-testid="world-evidence-links">
            {locations.map(({ locationId, entryId }, i) => {
              const name = projection.map.locations.find((loc) => loc.id === locationId)?.name || `地点 ${i + 1}`;
              return <Button key={locationId} size="sm" type="button" variant="outline" className="min-h-8 max-w-full" disabled={!onOpenEntry}
                onClick={() => onOpenEntry?.(entryId, name)}><ExternalLink data-icon="inline-start" /><span className="truncate">地点 · {name}</span></Button>;
            })}
            {characters.map((entryId, i) => {
              const name = projection.map.characterPins.find((pin) => pin.jingweiEntryId === entryId)?.characterName || `人物 ${i + 1}`;
              return <Button key={entryId} size="sm" type="button" variant="outline" className="min-h-8 max-w-full" disabled={!onOpenEntry}
                onClick={() => onOpenEntry?.(entryId, name)}><ExternalLink data-icon="inline-start" /><span className="truncate">曾到访 · {name}</span></Button>;
            })}
            {foreshadows.map((entryId, i) => (
              <Button key={entryId} size="sm" type="button" variant="outline" className="min-h-8" disabled={!onOpenForeshadow}
                onClick={() => onOpenForeshadow?.(entryId)}><ExternalLink data-icon="inline-start" />关联伏笔 {i + 1}</Button>
            ))}
          </div>
        )}
        {page.records.length === 0 ? <p className="text-muted-foreground">暂无可见证据。</p> : (
          <div className="flex max-h-56 flex-col gap-2 overflow-y-auto" data-testid="world-evidence-records">
            <span className="font-medium">按章记录</span>
            {page.records.map((item, index) => {
              const { chapterNumber } = item;
              const available = author && item.chapterAvailable === true;
              const quote = available && item.quote?.trim() ? item.quote : undefined;
              const label = item.kind === "belief" ? (author ? beliefLabel(item) : "认知") : memoryNames[item.kind];
              return (
                <div key={index} className="flex flex-col items-start gap-1 rounded-md bg-card p-2">
                  <span className="text-2xs text-muted-foreground">第 {chapterNumber} 章 · {label}
                    {author && item.kind === "belief" && item.eventId && currentIds.has(item.eventId) && " · 当前有效"}
                  </span>
                  <p>{item.summary}</p>
                  {quote && <blockquote className="border-l-2 border-primary/40 pl-1.5 text-muted-foreground">「{quote}」</blockquote>}
                  {available && onOpenChapter && <Button type="button" variant="ghost" size="sm" className="min-h-8"
                    data-testid="world-evidence-open-chapter" onClick={() => quote ? onOpenChapter(chapterNumber, quote) : onOpenChapter(chapterNumber)}>
                    <BookOpen data-icon="inline-start" />{quote ? `回看第${chapterNumber}章原句` : `打开第${chapterNumber}章`}
                  </Button>}
                </div>
              );
            })}
          </div>
        )}
      </>}
      {status === "loading" ? <p role="status">正在读取地图证据…</p> : typeof status === "object" ? (
        <div role="alert" className="text-warning">{status.error}
          <Button type="button" size="sm" variant="ghost" className="min-h-8" onClick={() => load(page?.nextOffset ?? 0)}>重试</Button>
        </div>
      ) : page?.nextOffset != null && (
        <Button type="button" variant="ghost" size="sm" className="min-h-8" data-testid="world-evidence-more"
          onClick={() => load(page.nextOffset!)}>加载更早记录</Button>
      )}
    </section>
  );
}
