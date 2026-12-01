import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Image as ImageIcon, Loader2, RefreshCw, Video } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useAuthorizedMediaUrl } from "@/hooks/use-api";
import { createMediaProvidersClient } from "../runtime-admin/media-providers";
import { asRecord, getNumber, getString, getToolResultData, type ToolResultRenderer, type ToolResultRendererContext } from "./types";

const mediaClient = createMediaProvidersClient();

interface ReceiptView {
  readonly assetId: string;
  readonly kind: string;
  readonly status: string;
  readonly revision: number;
  readonly title: string;
  readonly url?: string;
  readonly mimeType?: string;
  readonly providerId?: string;
  readonly protocol?: string;
  readonly model?: string;
  readonly jobId?: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly explanation?: {
      readonly whatHappened?: string;
      readonly whyItMatters?: string;
      readonly suggestedAction?: string;
    };
  };
}

function parseReceipt(value: unknown): ReceiptView | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const assetId = getString(rec.assetId);
  if (!assetId) return null;
  const errRec = asRecord(rec.error);
  const explRec = asRecord(errRec?.explanation);
  return {
    assetId,
    kind: getString(rec.kind, "image"),
    status: getString(rec.status, "queued"),
    revision: getNumber(rec.revision) ?? 1,
    title: getString(rec.title, assetId),
    ...(getString(rec.url) ? { url: getString(rec.url) } : {}),
    ...(getString(rec.mimeType) ? { mimeType: getString(rec.mimeType) } : {}),
    ...(getString(rec.providerId) ? { providerId: getString(rec.providerId) } : {}),
    ...(getString(rec.protocol) ? { protocol: getString(rec.protocol) } : {}),
    ...(getString(rec.model) ? { model: getString(rec.model) } : {}),
    ...(getString(rec.jobId) ? { jobId: getString(rec.jobId) } : {}),
    ...(errRec
      ? {
          error: {
            code: getString(errRec.code, "ERROR"),
            message: getString(errRec.message, "生成失败"),
            ...(explRec
              ? {
                  explanation: {
                    whatHappened: getString(explRec.whatHappened),
                    whyItMatters: getString(explRec.whyItMatters),
                    suggestedAction: getString(explRec.suggestedAction),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

function extractBookIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const match = /\/api\/books\/([^/]+)\/media-assets\//u.exec(url);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/**
 * 列表缩略图：媒体资产地址是受鉴权保护的 /api 路径，`<img src>` 直接加载不会带 Bearer 头（401），
 * 经 useAuthorizedMediaUrl 取回 blob URL 后再渲染；加载完成前显示占位底。
 */
function MediaAssetThumbnail({ url, revision, title }: { url: string; revision: number; title: string }) {
  const resolved = useAuthorizedMediaUrl(`${url}?rev=${revision}`);
  if (!resolved) {
    return <div className="h-28 w-full rounded bg-muted/40" aria-hidden="true" data-testid="media-asset-thumbnail-placeholder" />;
  }
  return <img src={resolved} alt={title} className="h-28 w-full rounded object-cover" loading="lazy" />;
}

function MediaAssetCardBody({ context }: { context: ToolResultRendererContext }) {
  const data = asRecord(getToolResultData(context.result));
  const initialAsset = parseReceipt(data?.asset);
  const initialAssets = Array.isArray(data?.assets)
    ? data.assets.map(parseReceipt).filter((x): x is ReceiptView => x !== null)
    : [];
  const providers = Array.isArray(data?.providers)
    ? data.providers.map(asRecord).filter((x): x is Record<string, unknown> => x !== null)
    : [];
  const jobRec = asRecord(data?.job);

  const [liveAsset, setLiveAsset] = useState<ReceiptView | null>(initialAsset);
  const [progressPct, setProgressPct] = useState<number>(getNumber(jobRec?.progressPct) ?? 0);
  const [stageLabel, setStageLabel] = useState<string>(getString(jobRec?.stageLabel));
  const [retrying, setRetrying] = useState(false);
  const [retryErr, setRetryErr] = useState<string | null>(null);

  const bookId = getString(asRecord(data?.asset)?.bookId)
    || getString(asRecord(data?.job)?.bookId)
    || extractBookIdFromUrl(liveAsset?.url);

  useEffect(() => {
    setLiveAsset(initialAsset);
  }, [initialAsset?.assetId, initialAsset?.status, initialAsset?.revision]);

  // 运行中/排队中的媒体资产自动轮询刷新进度与成品
  useEffect(() => {
    if (!liveAsset || !bookId) return;
    if (liveAsset.status !== "queued" && liveAsset.status !== "running") return;
    let active = true;
    const timer = setInterval(() => {
      void mediaClient
        .getBookAsset(bookId, liveAsset.assetId)
        .then((res) => {
          if (!active) return;
          const next = parseReceipt(res.receipt);
          if (next) setLiveAsset(next);
          if (typeof res.job?.progressPct === "number") setProgressPct(res.job.progressPct);
          if (typeof res.job?.stageLabel === "string") setStageLabel(res.job.stageLabel);
        })
        .catch(() => {});
    }, 2_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [liveAsset?.assetId, liveAsset?.status, bookId]);

  async function handleRetry() {
    if (!liveAsset || !bookId) return;
    setRetrying(true);
    setRetryErr(null);
    try {
      const res = await mediaClient.retryBookAsset(bookId, liveAsset.assetId);
      const next = parseReceipt(res.receipt);
      if (next) setLiveAsset(next);
    } catch (error) {
      setRetryErr(error instanceof Error ? error.message : String(error));
    } finally {
      setRetrying(false);
    }
  }

  const resolvedAssetUrl = useAuthorizedMediaUrl(
    liveAsset?.status === "ready" && liveAsset.url
      ? `${liveAsset.url}?rev=${liveAsset.revision}`
      : null,
  );

  if (liveAsset) {
    const isVideo = liveAsset.kind === "video" || liveAsset.mimeType?.startsWith("video/");
    const isActive = liveAsset.status === "queued" || liveAsset.status === "running";
    const isFailed = liveAsset.status === "failed";
    return (
      <div className="space-y-2.5 rounded-lg border bg-card/70 p-3 text-xs" data-testid="media-asset-tool-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            {isVideo ? <Video className="size-3.5 text-primary" /> : <ImageIcon className="size-3.5 text-primary" />}
            <span>{liveAsset.title}</span>
            <Badge variant="outline" className="text-2xs">v{liveAsset.revision}</Badge>
          </div>
          <Badge variant={isFailed ? "destructive" : isActive ? "secondary" : "default"} className="text-2xs">
            {liveAsset.status === "ready"
              ? "已就绪"
              : liveAsset.status === "failed"
                ? "生成失败"
                : liveAsset.status === "cancelled"
                  ? "已取消"
                  : "生成中"}
          </Badge>
        </div>

        {isActive ? (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
              <span className="flex items-center gap-1">
                <Loader2 className="size-3 animate-spin" />
                {stageLabel || "正在生成媒体资产…"}
              </span>
              <span>{progressPct}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${Math.min(100, Math.max(8, progressPct))}%` }} />
            </div>
          </div>
        ) : null}

        {liveAsset.status === "ready" && resolvedAssetUrl ? (
          isVideo ? (
            <video src={resolvedAssetUrl} controls className="max-h-72 w-full rounded border bg-black" />
          ) : (
            <img
              src={resolvedAssetUrl}
              alt={liveAsset.title}
              className="max-h-80 w-full rounded border object-contain bg-muted/20"
            />
          )
        ) : null}

        {isFailed && liveAsset.error ? (
          <div className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-destructive">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>{liveAsset.error.explanation?.whatHappened || liveAsset.error.message}</span>
            </div>
            {liveAsset.error.explanation?.whyItMatters ? (
              <p className="text-2xs opacity-90">{liveAsset.error.explanation.whyItMatters}</p>
            ) : null}
            {liveAsset.error.explanation?.suggestedAction ? (
              <p className="text-2xs opacity-90">建议：{liveAsset.error.explanation.suggestedAction}</p>
            ) : null}
          </div>
        ) : null}

        {retryErr ? <p className="text-2xs text-destructive">{retryErr}</p> : null}

        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span>
            {liveAsset.assetId}
            {liveAsset.providerId ? ` · ${liveAsset.providerId}` : ""}
            {liveAsset.model ? ` (${liveAsset.model})` : ""}
          </span>
          {(isFailed || liveAsset.status === "cancelled") && bookId ? (
            <Button type="button" size="xs" variant="outline" disabled={retrying} onClick={() => void handleRetry()}>
              <RefreshCw className={`mr-1 size-3 ${retrying ? "animate-spin" : ""}`} />
              {retrying ? "重试中…" : "重试生成"}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (initialAssets.length > 0) {
    return (
      <div className="grid gap-2 sm:grid-cols-2" data-testid="media-asset-tool-list">
        {initialAssets.slice(0, 6).map((item) => (
          <div key={item.assetId} className="space-y-1.5 rounded-lg border bg-card/70 p-2 text-xs">
            <div className="flex items-center justify-between gap-1">
              <span className="truncate font-medium">{item.title}</span>
              <Badge variant="outline" className="text-2xs">{item.status}</Badge>
            </div>
            {item.status === "ready" && item.url ? (
              <MediaAssetThumbnail url={item.url} revision={item.revision} title={item.title} />
            ) : null}
            <div className="truncate text-2xs text-muted-foreground">{item.assetId} · v{item.revision}</div>
          </div>
        ))}
      </div>
    );
  }

  if (providers.length > 0) {
    return (
      <div className="space-y-1.5 rounded-lg border bg-card/70 p-3 text-xs" data-testid="media-providers-tool-list">
        <div className="font-medium text-foreground">已配置的多模态媒体 Provider</div>
        <ul className="space-y-1">
          {providers.map((p, idx) => (
            <li key={getString(p.id, String(idx))} className="flex items-center justify-between gap-2 text-2xs">
              <span className="flex items-center gap-1.5">
                <CheckCircle2 className="size-3 text-success" />
                <span>{getString(p.name, getString(p.id))}</span>
                <span className="text-muted-foreground">({getString(p.protocol)})</span>
              </span>
              <Badge variant={p.enabled ? "default" : "secondary"} className="text-2xs">
                {p.enabled ? "已启用" : "已停用"}
              </Badge>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card/60 p-3 text-xs text-muted-foreground" data-testid="media-asset-tool-empty">
      {getString(asRecord(context.result)?.summary, "多模态媒体操作已完成。")}
    </div>
  );
}

export const MediaAssetToolCard: ToolResultRenderer = (context) => <MediaAssetCardBody context={context} />;
