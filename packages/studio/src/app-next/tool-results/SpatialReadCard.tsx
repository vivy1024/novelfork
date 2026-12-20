import { MapPinned } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ToolResultSurface } from "./ToolResultSurface";
import { asRecord, getNumber, getString, getStringArray, unwrapTruncatedToolPayload, type ToolResultRenderer, type ToolResultRendererContext } from "./types";

const titles: Record<string, string> = {
  scene: "场景摘要", evidence: "情报依据", changes: "章节变化", path: "路线查询", location: "地点详情",
  overview: "地图总览", tree: "地图层级", audit: "空间连续性体检", read_scope: "制图范围",
};

const positionSources: Record<string, string> = {
  author: "作者手标", "narrative-memory": "叙事记忆", "derived-pin": "派生锚点",
};

type Row = Record<string, unknown>;
type OpenArtifact = ToolResultRendererContext["onOpenArtifact"];

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(asRecord).filter((row) => row !== null) : [];
}

function chapter(value: unknown): number | null {
  const n = getNumber(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

function observerLabel(data: Row) {
  if (data.observer === "author") return "作者视角";
  if (data.observer === "reader") return "读者视角";
  if (data.observer === "character") return ["角色视角", getString(data.povCharacter)].filter(Boolean).join("：");
  return "";
}

function recordLabel(row: Row, author: boolean) {
  const claim = asRecord(row.claim);
  const character = getString(asRecord(row.observer)?.characterId);
  const owner = row.observer === "objective" ? "客观记录" : row.observer === "reader" ? "读者" : character && `角色：${character}`;
  const source = getString(row.sourceCharacterId);
  const occurred = chapter(row.occurredChapter);
  return [
    author && owner,
    getString(claim?.routeId) && `路线：${claim?.routeId}`,
    getString(claim?.locationId) && `地点：${claim?.locationId}`,
    author && source && `来自：${source}`,
    author && occurred && `发生于第${occurred}章`,
  ].filter(Boolean).join(" · ");
}

function PageHint({ page, count }: { page: Row; count: number }) {
  const total = getNumber(page.total);
  if (total === null) return null;
  const offset = getNumber(page.offset);
  const limit = getNumber(page.limit);
  const next = getNumber(page.nextOffset);
  // 工具允许任意偏移；旧结果也可能没有页长，不能按默认页长猜页码。
  const start = offset ?? (next ?? total) - count;
  let range = "本页无情报";
  if (count > 0) {
    range = limit !== null && limit > 0 && start % limit === 0
      ? `第 ${start / limit + 1} / ${Math.ceil(total / limit)} 页`
      : `第 ${start + 1}–${start + count} 条`;
  }
  return (
    <p data-slot="spatial-pagination" className="text-muted-foreground">
      {range} · 共 {total} 条{next !== null && ` · 下一页从第 ${next + 1} 条开始`}
    </p>
  );
}

function LastKnown({ page, author }: { page: Row; author: boolean }) {
  const positions = rows(page.positions ?? page.lastKnown);
  const total = getNumber(page.totalLastKnown);
  const stale = author && Array.isArray(page.staleChapters) ? page.staleChapters.map(chapter).filter((n) => n !== null) : [];
  return (
    <>
      {positions.length > 0 && (
        <div>
          <p className="text-muted-foreground">上次记录{total !== null && total > positions.length && `（显示 ${positions.length} / ${total} 人）`}</p>
          <ul>
            {positions.map((pin, index) => {
              const last = chapter(pin.chapterNumber);
              const since = author && chapter(pin.staleSinceChapter);
              const source = getString(pin.source);
              return (
                <li key={index}>
                  {[getString(pin.characterName), getString(pin.locationName), last && `第${last}章`,
                    Object.hasOwn(positionSources, source) && positionSources[source], since && `第${since}章起待核对`].filter(Boolean).join(" · ")}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {stale.length > 0 && <p>待重结算：第{stale.join("、")}章</p>}
    </>
  );
}

function Snapshot({ page, label, headline, author, onOpenArtifact }: {
  page: Row; label?: string; headline?: string; author: boolean; onOpenArtifact?: OpenArtifact;
}) {
  const records = rows(page.records);
  const cutoff = chapter(page.chapter);
  return (
    <section data-slot="spatial-snapshot" className="flex min-w-0 flex-col gap-1.5">
      {label && <h4 className="font-medium">{label}{cutoff && ` · 第${cutoff}章`}</h4>}
      {records.length > 0 && (
        <ul className="flex flex-col gap-2">
          {records.map((row, index) => {
            const title = recordLabel(row, author);
            const quote = author ? getString(row.evidenceText) : "";
            const chapterNumber = chapter(row.chapterNumber);
            // 服务端合成的说法已含来源和获悉章，首条通常也是一句话答案。不要从原句推断角色认知。
            const text = getString(row.summary);
            const repeated = index === 0 && headline?.endsWith(text);
            return (
              <li key={index} className="flex min-w-0 flex-col gap-0.5">
                {title && <p className="text-muted-foreground">{title}</p>}
                {text && !repeated && <p>{text}</p>}
                {quote && <blockquote data-slot="spatial-evidence" className="whitespace-pre-wrap rounded-md bg-muted/50 px-2 py-1">{quote}</blockquote>}
                {author && onOpenArtifact && chapterNumber && (!cutoff || chapterNumber <= cutoff) && (
                  <Button
                    type="button"
                    variant="link"
                    className="self-start"
                    onClick={() => onOpenArtifact({
                      kind: "chapter", id: `chapter:${chapterNumber}`, title: `第${chapterNumber}章`, chapterNumber,
                      ...(quote ? { locateQuote: quote } : {}),
                    })}
                  >
                    查看第{chapterNumber}章依据
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <PageHint page={page} count={records.length} />
      <LastKnown page={page} author={author} />
    </section>
  );
}

function LocationDetails({ location, author }: { location: Row; author: boolean }) {
  const recent = author ? asRecord(location.recent) : null;
  const last = chapter(recent?.lastConfirmedChapter);
  const changes = getStringArray(recent?.openChanges);
  const routes = asRecord(location.reachability);
  const direct = rows(routes?.oneHop).map((r) => getString(r.name)).filter(Boolean);
  const via = rows(routes?.twoHop).map((r) => getString(r.name)).filter(Boolean);
  return (
    <>
      {last && <p>上次确认：第{last}章</p>}
      {getString(recent?.latestStateSummary) && <p>{getString(recent?.latestStateSummary)}</p>}
      {changes.map((change, index) => <p key={index}>{change}</p>)}
      <LastKnown page={location} author={author} />
      {direct.length > 0 && <p>已知直达：{direct.join("、")}</p>}
      {via.length > 0 && <p>中转一次：{via.join("、")}</p>}
    </>
  );
}

/** 只读工具返回的视角切片；不挂载工作台地图，不对缺页、地点或角色再发查询。 */
export const SpatialReadCard: ToolResultRenderer = ({ result, onOpenArtifact }) => {
  const { unwrapped: root, isTruncated } = unwrapTruncatedToolPayload(result);
  if (!root) return null;
  const data = asRecord(root.data) ?? root;
  const action = getString(data.action);
  const summary = getString(root.summary) || getString(data.summary);
  // 失败响应没有 action；保留处理器的说明，不映射错误码或展示原始载荷。
  if (!Object.hasOwn(titles, action)) {
    if (!summary || !(root.ok === false || (isTruncated && !root.data))) return null;
    return <ToolResultSurface title="经纬读取" testId="tool-result-jingwei-notice"><p className="text-xs">{summary}</p></ToolResultSurface>;
  }
  const author = data.observer === "author";
  const detail = asRecord(data[action]);
  const cutoff = chapter(data.asOfChapter) ?? chapter(detail?.asOfChapter) ?? chapter(detail?.chapter);
  const scope = [observerLabel(data), cutoff ? `截至第${cutoff}章` : author && "未指定截止章"].filter(Boolean).join(" · ");
  const before = asRecord(detail?.before);
  const after = asRecord(detail?.after);
  const stops = rows(detail?.routePath).map((stop) => getString(stop.name)).filter(Boolean);
  return (
    <ToolResultSurface
      title={titles[action]}
      testId="tool-result-spatial-read"
      icon={<MapPinned aria-hidden className="size-4 shrink-0 text-primary" />}
      contentClassName="min-w-0 text-xs leading-relaxed tabular-nums [overflow-wrap:anywhere]"
    >
      {summary && <p className="whitespace-pre-line">{summary}</p>}
      {scope && <p className="text-muted-foreground">{scope}</p>}
      {(action === "scene" || action === "evidence") && detail && (
        <Snapshot page={detail} headline={summary} author={author} onOpenArtifact={onOpenArtifact} />
      )}
      {action === "changes" && before && <Snapshot label="对比章" page={before} author={author} onOpenArtifact={onOpenArtifact} />}
      {action === "changes" && after && <Snapshot label="截止章" page={after} author={author} onOpenArtifact={onOpenArtifact} />}
      {action === "location" && detail && <LocationDetails location={detail} author={author} />}
      {action === "path" && stops.length > 0 && <p>已知路线：{stops.join(" → ")}</p>}
      {action === "path" && author && detail?.reachable === true && getStringArray(detail.blockedNotes).map((note, index) => <p key={index}>{note}</p>)}
    </ToolResultSurface>
  );
};
