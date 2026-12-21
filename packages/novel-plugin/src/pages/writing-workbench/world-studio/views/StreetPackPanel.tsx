import { useId, useRef, useState } from "react";
import { Crosshair, MapPin } from "lucide-react";
import type { Map as MapLibreMap } from "maplibre-gl";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { SimpleSelect } from "@/components/ui/simple-select";
import {
  STREET_TILE_LIMIT, streetRegion, streetTileCount,
  type StreetAction, type StreetBounds, type StreetBuild, type StreetRegion, type StreetStatus,
} from "../../../../engine/world-map/street-contract";
import { CBDB_OFFICIAL_URL, CBDB_BYTES } from "../../../../engine/world-map/cbdb-release.js";
import { streetPresets } from "./street-presets";
import { useCbdbPack } from "./useStreetPacks";

interface StreetPackProps {
  path?: string;
  status?: StreetStatus;
  busy: boolean;
  error?: string;
  onAction: (action: StreetAction) => void;
  map?: MapLibreMap;
}

type Controls = Pick<StreetPackProps, "busy" | "onAction">;
type Job = NonNullable<StreetStatus["job"]>;
const phases = { planning: "准备下载", downloading: "正在下载", verifying: "正在校验", paused: "已暂停", failed: "下载失败" };
const coordinates = ["西界经度", "南界纬度", "东界经度", "北界纬度"];
const zoomOptions = Array.from({ length: 9 }, (_, i) => {
  const z = 15 - i;
  const detail = z >= 15 ? "街道与建筑" : z >= 13 ? "街区路网" : z >= 11 ? "城市干道" : z >= 9 ? "城镇概览" : "大区概览";
  return { value: String(z), label: `Z${z} · ${detail}` };
});

function bytes(value: number) {
  const unit = value >= 1e9 ? 3 : value >= 1e6 ? 2 : value >= 1e3 ? 1 : 0;
  return `${Number((value / 1000 ** unit).toFixed(2))} ${["B", "KB", "MB", "GB"][unit]}`;
}

function version({ key, version }: StreetBuild) {
  return `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)} · v${version}`;
}

function locate(map: MapLibreMap, region: StreetRegion) {
  // 留出右侧面板占用的宽度，窄窗口则以关闭面板后的完整视野为准。
  const padding = map.getContainer?.().clientWidth > 480 ? { left: 24, right: 344, top: 24, bottom: 24 } : 24;
  map.fitBounds(region.bounds, { maxZoom: region.maxZoom, padding, duration: 0 });
}

function ConfirmAction({ label, note, disabled, onConfirm, download = false }: {
  label: string; note: string; disabled: boolean; onConfirm: () => void; download?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant={download ? "outline" : "ghost"} disabled={disabled}
        aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "取消" : label}</Button>
      {open && <>
        <p className="basis-full" role="status">{note}</p>
        <Button type="button" variant={download ? "secondary" : "destructive"} disabled={disabled}
          onClick={() => { setOpen(false); onConfirm(); }}>确认{label}</Button>
      </>}
    </>
  );
}

function PackProgress({ downloaded, total, label }: { downloaded: number; total: number; label: string }) {
  const percent = total > 0 ? Math.min(100, Math.floor(downloaded / total * 1000) / 10) : null;
  if (percent === null) return <p>已下载 {bytes(downloaded)}</p>;
  return <>
    <Progress value={percent} aria-valuenow={percent} aria-label={label} className="motion-reduce:[&>*]:transition-none" />
    <p className="flex flex-wrap justify-between gap-1"><span>{bytes(downloaded)} / {bytes(total)}</span>{percent}%</p>
  </>;
}

const cbdbPhases = { missing: "未安装", downloading: "正在下载", verifying: "正在校验", ready: "已安装", failed: "安装失败" };

const cbdbSources = { official: "Hugging Face 官方源", mirror: "hf-mirror.com 镜像", local: "本地文件" };

function CbdbPack({ path }: { path: string }) {
  const { cbdb, pending, error, refresh } = useCbdbPack(path);
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string>();
  const phase = cbdb?.status;
  const canInstall = phase === "missing" || phase === "failed";
  const explanation = cbdb?.explanation;
  const phaseLabel = pending === "import" ? "正在导入并校验本地文件…" : pending ? "正在提交安装请求…"
    : phase === "downloading" && cbdb?.source === "local" ? "正在导入"
      : phase ? cbdbPhases[phase] : error ? "状态未知" : "正在读取本地状态…";
  return (
    <section aria-label="CBDB 古地名" className="flex flex-col gap-2">
      <h4 className="text-sm font-medium">CBDB 古地名 · 仅限非商用，约{Math.round(CBDB_BYTES / 1e6)} MB</h4>
      <p className="text-muted-foreground">优先从 Hugging Face 官方源下载整包，失败后自动尝试 hf-mirror.com 镜像，不发送地名。需 3 GiB 可用空间（含 2 GiB 预留），提取后约占 5.6 MiB。</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status">{phaseLabel}{!pending && cbdb?.source && ` · ${cbdbSources[cbdb.source]}`}</p>
        {canInstall && (
          <Button type="button" variant="outline" disabled={!!pending} onClick={() => { setFileError(undefined); void refresh({ action: "install" }); }}>
            {phase === "failed" ? "重试安装" : "安装"} CBDB 古地名
          </Button>
        )}
      </div>
      {cbdb?.status === "downloading" && <PackProgress downloaded={cbdb.bytes} total={cbdb.total}
        label={cbdb.source === "local" ? "CBDB 导入进度" : "CBDB 下载进度"} />}
      {!pending && explanation && <Alert><AlertDescription>
        <p>{explanation.what}</p><p>{explanation.why}</p><p>{explanation.next}</p>
      </AlertDescription></Alert>}
      {!pending && error && <Alert><AlertDescription>{error}</AlertDescription></Alert>}
      {canInstall && <>
        <p className="text-muted-foreground">自动下载不成功？请用浏览器打开
          <a className="text-primary underline underline-offset-2" href={CBDB_OFFICIAL_URL} target="_blank" rel="noopener noreferrer">官方下载链接</a>，
          保存 latest.zip，无需解压，直接选择该 ZIP 文件导入。
        </p>
        <input ref={fileInput} type="file" hidden accept=".zip,application/zip" aria-label="选择 CBDB ZIP 文件" disabled={!!pending}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            if (!/\.zip$/i.test(file.name) || file.size !== CBDB_BYTES) {
              setFileError(`文件格式或大小不符。请选择完整的官方 latest.zip（${CBDB_BYTES.toLocaleString("zh-CN")} 字节），无需解压。`);
              return;
            }
            setFileError(undefined);
            void refresh(file);
          }} />
        <Button type="button" variant="outline" disabled={!!pending} onClick={() => fileInput.current?.click()}>从本地文件导入</Button>
        {fileError && <Alert><AlertDescription>{fileError}</AlertDescription></Alert>}
      </>}
    </section>
  );
}

function JobProgress({ job, busy, onAction }: Controls & { job: Job }) {
  const { phase, id, downloaded, bytes: total } = job;
  return (
    <section aria-label="当前任务" className="flex flex-col gap-2 rounded-md bg-muted p-3">
      <h4 className="text-sm font-medium" role="status">{job.region?.name ?? "全球包"} · {phases[phase]}</h4>
      <p>{version(job.build)}{job.region && ` · Z${job.region.maxZoom}`}</p>
      {total > 0 && <PackProgress downloaded={downloaded} total={total} label={phase === "verifying" ? "校验进度" : "下载进度"} />}
      {job.error && <Alert><AlertDescription>{job.error}</AlertDescription></Alert>}
      {phase === "verifying" ? <p>请等待校验结果。</p> : phase === "paused" || phase === "failed" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" disabled={busy} onClick={() => onAction({ action: "resume", id })}>续传</Button>
          <ConfirmAction label="放弃下载" note="放弃后将删除这次下载的临时文件，不能再续传。" disabled={busy}
            onConfirm={() => onAction({ action: "discard", id })} />
        </div>
      ) : <Button type="button" variant="outline" disabled={busy} onClick={() => onAction({ action: "pause", id })}>暂停</Button>}
    </section>
  );
}

function draftOf({ name, bounds, maxZoom }: StreetRegion) {
  return { name, bounds: bounds.map(String), maxZoom };
}

function viewRegion(map: MapLibreMap): StreetRegion {
  const box = map.getBounds();
  // 世界可水平重复。只平移整圈，不把跨日界线的窄视野误选为横跨世界的大矩形。
  const shift = Math.floor((box.getWest() + 180) / 360) * 360;
  const round = (n: number) => Number(n.toFixed(6));
  const bounds: StreetBounds = [round(box.getWest() - shift), Math.max(-85.051128, round(box.getSouth())),
    round(box.getEast() - shift), Math.min(85.051128, round(box.getNorth()))];
  // 默认按小包选择精度；仍可手动提高到服务端允许的上限。
  let maxZoom = 15;
  while (maxZoom > 7 && streetTileCount({ bounds, maxZoom }) > 2000) maxZoom--;
  return { name: "当前视野", bounds, maxZoom };
}

function RegionPicker({ map, busy, onAction, status, hasSpace }: Controls & {
  map?: MapLibreMap; status: StreetStatus; hasSpace: boolean;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState(() => draftOf(streetPresets[0].region));
  if (status.job) return null;
  const search = query.trim().toLowerCase();
  const matches = streetPresets.filter((item) => item.search.includes(search));
  const bounds = draft.bounds.map((v) => v === "" ? NaN : Number(v));
  const name = draft.name || `自选区域 · ${bounds[0].toFixed(3)}, ${bounds[1].toFixed(3)}`;
  const result = streetRegion.safeParse({ name, bounds, maxZoom: draft.maxZoom });
  const region = result.data;
  const count = region ? streetTileCount(region) : 0;
  const invalid = !region || count > STREET_TILE_LIMIT;
  const exists = region && status.installed.some((item) => item.region?.maxZoom === region.maxZoom
    && item.region.bounds.every((v, i) => v === region.bounds[i]));
  const { latest } = status;
  function choose(next: StreetRegion) {
    setQuery("");
    setDraft(draftOf(next));
  }
  return (
    <section aria-label="区域包" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h4 className="text-sm font-medium">区域包 · {draft.name || "自选区域"}</h4>
        <Button type="button" variant="ghost" disabled={!map || busy} onClick={() => map && choose(viewRegion(map))}>
          <Crosshair data-icon="inline-start" />使用当前视野
        </Button>
      </div>
      <FieldGroup className="gap-2">
        <Field>
          <FieldLabel htmlFor={`${id}-search`} className="sr-only">搜索常用地名</FieldLabel>
          <Input id={`${id}-search`} type="search" autoComplete="off" value={query} disabled={busy}
            placeholder="搜索常用地名，如上海、广东省、日本" onChange={(e) => setQuery(e.target.value)} />
        </Field>
        {search && (matches.length ? (
          <ul aria-label="本地预设" className="max-h-32 overflow-auto rounded-md bg-muted">
            {matches.map(({ region }) => <li key={region.name}>
              <Button type="button" variant="ghost" className="w-full justify-between" disabled={busy} onClick={() => choose(region)}>
                {region.name}<span className="text-xs text-muted-foreground">Z{region.maxZoom}</span>
              </Button>
            </li>)}
          </ul>
        ) : <p role="status">没有匹配的预设，请改用当前视野或手填经纬度。</p>)}
        <p className="text-muted-foreground">预设是近似矩形，不代表行政边界。可手动调整 WGS84 经纬度。</p>
        <FieldGroup className="grid grid-cols-2 gap-2">
          {coordinates.map((label, i) => (
            <Field key={label} data-invalid={!region}>
              <FieldLabel htmlFor={`${id}-${i}`}>{label}</FieldLabel>
              <Input id={`${id}-${i}`} type="number" step="any" value={draft.bounds[i]} aria-invalid={!region} disabled={busy}
                onChange={(e) => {
                  setQuery("");
                  setDraft({ ...draft, name: "", bounds: draft.bounds.map((value, index) => i === index ? e.target.value : value) });
                }} />
            </Field>
          ))}
        </FieldGroup>
        <Field orientation="horizontal">
          <span>最高精度</span>
          <SimpleSelect aria-label="最高精度" className="ml-auto" options={zoomOptions} value={String(draft.maxZoom)}
            disabled={busy} onValueChange={(value) => setDraft({ ...draft, maxZoom: Number(value) })} />
        </Field>
      </FieldGroup>
      {!region ? <p role="alert" className="text-destructive">请填写完整矩形：经度 ±180°，纬度 ±85.051128°，西小于东、南小于北。跨日界线请分两次下载。</p>
        : invalid ? <p role="alert" className="text-destructive">范围超过 {STREET_TILE_LIMIT.toLocaleString("zh-CN")} 块瓦片上限，请降低精度或缩小矩形。</p>
        : exists ? <p role="status">此范围和精度已安装，请在已安装列表中管理。</p>
        : <p className="text-muted-foreground">约 {count.toLocaleString("zh-CN")} 块瓦片，实际大小在下载前计算。区域包限 4 GiB，超限请缩小范围或降低精度。</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant={latest ? "default" : "outline"} disabled={busy || !latest || !hasSpace || invalid || exists || !!search}
          onClick={() => region && latest && onAction({ action: "install", key: latest.key, region })}>安装区域包</Button>
        <Button type="button" variant="ghost" disabled={!map || !region || busy || !!search}
          onClick={() => map && region && locate(map, region)}><MapPin data-icon="inline-start" />预览范围</Button>
      </div>
    </section>
  );
}

export default function StreetPackPanel({ path, ...streets }: StreetPackProps) {
  return (
    <div data-slot="street-pack-panel" className="flex flex-col gap-3 text-xs leading-relaxed tabular-nums [overflow-wrap:anywhere]">
      {path && <><CbdbPack key={path} path={path.replace(/\/streets$/, "/cbdb")} /><Separator /></>}
      <StreetResources {...streets} />
    </div>
  );
}

function StreetResources({ status, busy, error, onAction, map }: StreetPackProps) {
  const failure = error && <Alert><AlertDescription>{error}</AlertDescription></Alert>;
  if (!status) return failure || <p role="status" className="text-xs">正在读取本地地图包…</p>;
  const { latest, job, locations, installed, location, reserve } = status;
  const current = locations.find((item) => item.id === location);
  const space = (current?.free ?? 0) - reserve;
  const locked = !!job || installed.length > 0;
  const planet = installed.find((item) => !item.region);
  const globalAction = latest && (!planet || latest.key > planet.build.key) && (
    <div className="flex flex-wrap items-center gap-2">
      <ConfirmAction key={`${location}-${latest.key}`} label={planet ? "更新全球包" : "安装全球包"} download
        disabled={busy || space < latest.size} onConfirm={() => onAction({ action: "install", key: latest.key })}
        note={`将完整下载 ${bytes(latest.size)}（${latest.size.toLocaleString("zh-CN")} 字节），请确认流量和磁盘空间充足。`} />
      <span>{bytes(latest.size)}</span>
      {space < latest.size && <p className="text-muted-foreground">扣除预留空间后不足以下载全球包，请释放空间或改装区域包。</p>}
    </div>
  );
  return (
    <>
      <p className="text-muted-foreground">仅检查版本、安装、更新或续传时连接 Protomaps。区域包向官方请求文件分段，可能透露所选范围；不上传作品内容或搜索词。</p>
      {failure}
      {busy ? <p role="status">正在处理地图请求…</p> : status.message && <p role="status">{status.message}</p>}
      {job ? <JobProgress key={job.id} job={job} busy={busy} onAction={onAction} /> : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">{latest ? version(latest) : "检查版本后可安装"}</h4>
            <p>全球包 {latest ? bytes(latest.size) : "约 140 GB"}</p>
          </div>
          <Button type="button" variant={latest ? "outline" : "default"} disabled={busy} onClick={() => onAction({ action: "check" })}>检查版本</Button>
        </div>
      )}
      <section aria-label="地图存储" className="flex flex-col gap-1">
        {!locked && locations.length > 1 ? (
          <Field orientation="horizontal">
            <span className="shrink-0">存储位置</span>
            <SimpleSelect aria-label="存储位置" className="min-w-0 flex-1" options={locations.map(({ id, label }) => ({ value: id, label }))}
              disabled={busy} value={location} onValueChange={(value) => onAction({ action: "storage", location: value })} />
          </Field>
        ) : <p>存储位置 · {current?.label ?? "不可用"}</p>}
        <p>可用 {bytes(current?.free ?? 0)} · 需预留 {bytes(reserve)}</p>
        {space <= 0 && <p role="alert" className="text-destructive">剩余空间不足，请先释放磁盘空间。</p>}
        <p className="text-muted-foreground">仅无地图包和任务时可切换位置。自定义目录请设置 NOVELFORK_MAPS_DIR 后重启。</p>
      </section>
      {!job && <>
        {installed.length > 0 && <section aria-label="已安装" className="flex flex-col gap-2">
          <h4 className="text-sm font-medium">已安装 · {installed.length}</h4>
          {installed.map(({ id, region, build, bytes: size, invalid }) => (
            <div key={id} role="group" aria-label={region?.name ?? "全球包"} className="flex flex-col gap-1 rounded-md bg-muted px-2 py-1.5">
              <p>{region ? `${region.name} · Z${region.maxZoom}` : "全球包"} · {bytes(size)}</p>
              {region && <p className="text-muted-foreground">{region.bounds.slice(0, 2).join(", ")} 至 {region.bounds.slice(2).join(", ")}</p>}
              <p className="text-muted-foreground">{version(build)}{latest?.key === build.key && " · 已是最新"}</p>
              {invalid && <p role="alert" className="text-destructive">校验未通过，已停用。请重新校验或卸载后安装。</p>}
              <div className="flex flex-wrap items-center gap-1">
                {region && <Button type="button" variant="ghost" disabled={busy || !map || invalid} onClick={() => map && locate(map, region)}>定位</Button>}
                <Button type="button" variant="ghost" disabled={busy} onClick={() => onAction({ action: "verify", id })}>校验</Button>
                {region && latest && latest.key > build.key && <Button type="button" variant="outline" disabled={busy || space <= 0}
                  onClick={() => onAction({ action: "install", key: latest.key, region })}>更新</Button>}
                <ConfirmAction label="卸载" note={`将移除本地${region?.name ?? "全球"}地图包。作品中的地点和路线不受影响。`} disabled={busy}
                  onConfirm={() => onAction({ action: "remove", id })} />
              </div>
              {!region && globalAction}
            </div>
          ))}
        </section>}
        <Separator />
      </>}
      <RegionPicker map={map} status={status} busy={busy || !!job} onAction={onAction} hasSpace={space > 0} />
      {!job && !planet && globalAction && <><Separator />{globalAction}</>}
    </>
  );
}
