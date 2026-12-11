import { useState } from "react";
import { CheckCircle2, HelpCircle, ImagePlus, Layers, Loader2, Sparkles, XCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { fetchJson, useAuthorizedMediaUrl } from "@/hooks/use-api";
import type {
  MapLocationRecognition,
  MapRecognitionStatus,
  MapScopeLayer,
  MapVersion,
  WorldLocationNode,
} from "../../../engine/world-map/types";

export interface WorldMapVersionsDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly bookId: string;
  readonly scopeKey: string;
  readonly scopeName: string;
  readonly scopeLocations: readonly WorldLocationNode[];
  readonly layer?: MapScopeLayer;
  readonly onActivateVersion: (scopeKey: string, version: MapVersion) => void;
  readonly onUpdateRecognition: (
    scopeKey: string,
    versionId: string,
    locationId: string,
    status: MapRecognitionStatus,
  ) => void;
  readonly onAddGeneratedVersion: (scopeKey: string, version: MapVersion) => void;
}

const STATUS_META: Record<MapRecognitionStatus, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  verified: { label: "已核验", variant: "default" },
  uncertain: { label: "待核验", variant: "secondary" },
  mismatch: { label: "错字/偏位", variant: "destructive" },
  missing: { label: "漏标", variant: "outline" },
};

function VersionThumb({ bookId, assetId, label }: { readonly bookId: string; readonly assetId: string; readonly label: string }) {
  const src = useAuthorizedMediaUrl(
    `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(assetId)}/content`,
  );
  if (!src) {
    return <div className="size-14 shrink-0 rounded border bg-muted/60" aria-label={label} />;
  }
  return <img src={src} alt={label} className="size-14 shrink-0 rounded border object-cover bg-muted" />;
}

export function WorldMapVersionsDrawer({
  open,
  onOpenChange,
  bookId,
  scopeKey,
  scopeName,
  scopeLocations,
  layer,
  onActivateVersion,
  onUpdateRecognition,
  onAddGeneratedVersion,
}: WorldMapVersionsDrawerProps) {
  const [stylePrompt, setStylePrompt] = useState("古风手绘舆图，羊皮纸质感，山川水系与城池比例清晰");
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [genStatus, setGenStatus] = useState<string | null>(null);

  const versions = layer?.versions ?? [];
  const activeVersionId = layer?.activeVersionId ?? versions[0]?.versionId;
  const activeVersion = versions.find((v) => v.versionId === activeVersionId) ?? versions[0];

  async function handleGenerateAiBasemap() {
    setGenerating(true);
    setGenError(null);
    setGenStatus("正在向已配置的多模态生图 Provider 提交制图任务…");
    try {
      const names = scopeLocations.map((loc) => loc.name);
      const nameClause = names.length > 0
        ? `图中须逐字准确标注且仅标注以下地名（不得新增未授权地名）：${names.map((n) => `「${n}」`).join("、")}。`
        : "绘制纯地形地貌底图，不添加文字标签。";
      const prompt = `为世界地图层级「${scopeName}」绘制俯视平面舆图。画风：${stylePrompt.trim() || "古风舆图"}。${nameClause}`;

      const created = await fetchJson<{
        job: { id: string; status: string };
        asset: { assetId: string; status: string; providerId: string; model: string; prompt: string };
      }>(`/api/books/${encodeURIComponent(bookId)}/media-assets/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "image",
          capability: "text-to-image",
          title: `${scopeName} AI 底图`,
          prompt,
          style: stylePrompt.trim(),
          size: "1024x1024",
          boundEntityRef: { scope: "world-map-layer", entityId: scopeKey },
        }),
      });

      let finalStatus = created.asset.status;
      let latestAsset = created.asset;
      for (let i = 0; i < 45 && (finalStatus === "queued" || finalStatus === "running"); i += 1) {
        setGenStatus(`正在生成 AI 底图（${i * 2}s）…`);
        await new Promise((r) => setTimeout(r, 1_500));
        const polled = await fetchJson<{
          asset?: { assetId: string; status: string; providerId: string; model: string; prompt: string; error?: { message?: string } };
          job?: { progressPct?: number; stageLabel?: string };
        }>(`/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(created.asset.assetId)}`);
        if (polled.asset) {
          latestAsset = polled.asset;
          finalStatus = polled.asset.status;
          if (polled.job?.stageLabel) {
            setGenStatus(`${polled.job.stageLabel}（${polled.job.progressPct ?? 0}%）`);
          }
        }
      }

      if (finalStatus !== "ready") {
        throw new Error(
          (latestAsset as { error?: { message?: string } }).error?.message
            ?? `生成未就绪（当前状态：${finalStatus}），请稍后在媒体库查看或重试。`,
        );
      }

      const now = Date.now();
      const recognitions: MapLocationRecognition[] = scopeLocations.map((loc) => ({
        locationId: loc.id,
        expectedName: loc.name,
        status: "uncertain",
      }));
      const nextVersion: MapVersion = {
        versionId: `mv_${now.toString(36)}_${Math.random().toString(16).slice(2, 8)}`,
        assetId: latestAsset.assetId,
        label: `${scopeName} AI 底图 v${versions.length + 1}`,
        prompt: latestAsset.prompt,
        style: stylePrompt.trim(),
        providerId: latestAsset.providerId,
        model: latestAsset.model,
        includeLocationIds: scopeLocations.map((l) => l.id),
        recognitions,
        createdAt: now,
        createdBy: "ai",
      };
      onAddGeneratedVersion(scopeKey, nextVersion);
      setGenStatus("AI 底图已生成并切换为当前版本，请在下方逐字人工核验地名。");
    } catch (error) {
      setGenError(error instanceof Error ? error.message : String(error));
      setGenStatus(null);
    } finally {
      setGenerating(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-4 overflow-y-auto sm:max-w-lg"
        data-testid="world-map-versions-drawer"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 text-base">
            <Layers className="size-4 text-primary" />
            底图版本与地名核验 · {scopeName}
          </SheetTitle>
          <SheetDescription className="text-xs">
            本层有 {scopeLocations.length} 个地点。切换版本只换底图，保留当前点位，不会还原已搬迁的地点。要恢复点位等地图状态，请到地图设置中恢复历史快照。各版本的地名核验独立保存。
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-2 rounded-lg border bg-muted/25 p-3">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Sparkles className="size-3.5 text-primary" />
            AI 生成本层新底图（复用统一媒体资产库）
          </div>
          <Input
            aria-label="底图画风描述"
            value={stylePrompt}
            onChange={(e) => setStylePrompt(e.currentTarget.value)}
            placeholder="输入画风要求，如：宋代水墨山水舆图 / 羊皮纸奇幻海图"
            className="h-8 text-xs"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs text-muted-foreground">
              自动将本层 {scopeLocations.length} 个地名写入提示词白名单
            </span>
            <Button type="button" size="sm" disabled={generating} onClick={() => void handleGenerateAiBasemap()}>
              {generating ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <ImagePlus className="mr-1.5 size-3.5" />}
              {generating ? "生成中…" : "生成新版本"}
            </Button>
          </div>
          {genStatus ? <p className="text-2xs text-primary">{genStatus}</p> : null}
          {genError ? <p className="text-2xs text-destructive">{genError}</p> : null}
        </div>

        <div className="space-y-2">
          <div className="text-xs font-semibold">历史底图版本（{versions.length}）</div>
          {versions.length === 0 ? (
            <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
              当前层级尚无保存的 AI 底图版本。可点击上方「生成新版本」，或在对话中让叙述者执行对话制图闭环。
            </p>
          ) : (
            <div className="space-y-2">
              {versions.map((ver) => {
                const isActive = ver.versionId === activeVersionId;
                const verifiedCount = ver.recognitions.filter((r) => r.status === "verified").length;
                return (
                  <div
                    key={ver.versionId}
                    className={`flex items-center gap-3 rounded-lg border p-2.5 text-xs ${isActive ? "border-primary bg-primary/5" : "border-border bg-card"}`}
                  >
                    <VersionThumb bookId={bookId} assetId={ver.assetId} label={ver.label} />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium">{ver.label}</span>
                        {isActive ? <Badge className="text-2xs">当前启用</Badge> : null}
                      </div>
                      <div className="text-2xs text-muted-foreground">
                        已核验 {verifiedCount}/{ver.recognitions.length} · {new Date(ver.createdAt).toLocaleString("zh-CN")}
                      </div>
                    </div>
                    {!isActive ? (
                      <Button type="button" size="xs" variant="outline" onClick={() => onActivateVersion(scopeKey, ver)}>
                        换用此底图
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {activeVersion ? (
          <div className="space-y-2 border-t pt-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold">地名逐字人工核验（{activeVersion.label}）</span>
              <span className="text-2xs text-muted-foreground">仅人工确认可标为「已核验」</span>
            </div>
            {activeVersion.recognitions.length === 0 ? (
              <p className="text-xs text-muted-foreground">该版本未声明地名标注清单。</p>
            ) : (
              <ul className="space-y-1.5">
                {activeVersion.recognitions.map((rec) => {
                  const meta = STATUS_META[rec.status];
                  return (
                    <li key={rec.locationId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium">{rec.expectedName}</span>
                        <Badge variant={meta.variant} className="text-2xs">{meta.label}</Badge>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant={rec.status === "verified" ? "default" : "outline"}
                          onClick={() => onUpdateRecognition(scopeKey, activeVersion.versionId, rec.locationId, "verified")}
                        >
                          <CheckCircle2 className="mr-1 size-3" />
                          已核验
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={rec.status === "mismatch" ? "destructive" : "outline"}
                          onClick={() => onUpdateRecognition(scopeKey, activeVersion.versionId, rec.locationId, "mismatch")}
                        >
                          <XCircle className="mr-1 size-3" />
                          错字
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={rec.status === "missing" ? "secondary" : "outline"}
                          onClick={() => onUpdateRecognition(scopeKey, activeVersion.versionId, rec.locationId, "missing")}
                        >
                          <HelpCircle className="mr-1 size-3" />
                          漏标
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
