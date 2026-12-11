/** 本书设置的写作技能与手动文风管理，沿用各自的保存通道。 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Feather, FileCode2, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { WritingSkillsPanel } from "../WritingSkillsPanel";
import { SidebarPageHead } from "./SidebarPageHead";
import { fetchJson, putApi } from "@/hooks/use-api";
import { toast } from "@/components/ui/toast";
import { SENTENCE_LENGTH_BUCKETS, type DistilledStyleProfile } from "../../../engine/tools/import/style-distiller";
import type { StyleMemoryPreview, StyleMemorySceneType } from "../../../engine/writing-layers/style-memory";
import type { LoadedStylePreset, StylePresetHistoryEntry } from "../../../engine/writing-layers/style-preset-store";
import {
  importTavernPreset,
  TavernPresetImportError,
  type TavernPresetImportResult,
} from "../../../engine/writing-skills/sillytavern-preset";

type SettingsView = "writing-skills" | "style";

export interface SkillsAndStyleSidebarPanelProps {
  bookId?: string;
  /** 文风管理仅嵌入书籍设置主舞台，不另挂侧栏入口。 */
  embedded?: boolean;
  initialView?: SettingsView;
  sectionFocusSeq?: number;
  /** 保留旧宿主回调签名；本区不承载待确认聚合或模型蒸馏。 */
  onOpenJingweiEntry?: (entryId: string) => void;
  onOpenVoiceReview?: (entryId: string) => void;
  onOpenDistill?: () => void;
  onOpenEvents?: () => void;
  onOpenVault?: () => void;
  onOpenChapter?: (chapterNumber: number) => void;
}

export function SkillsAndStyleSidebarPanel({ bookId, embedded = false, initialView = "writing-skills", sectionFocusSeq }: SkillsAndStyleSidebarPanelProps) {
  if (!bookId) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-xs text-muted-foreground">
        先打开一本书，再查看写作技能。
      </div>
    );
  }
  return embedded
    ? <BookSkillsAndStyle key={bookId} bookId={bookId} initialView={initialView} sectionFocusSeq={sectionFocusSeq} />
    : <BookWritingSkillsPanel key={bookId} bookId={bookId} embedded={false} />;
}

function BookSkillsAndStyle({ bookId, initialView, sectionFocusSeq }: { bookId: string; initialView: SettingsView; sectionFocusSeq?: number }) {
  const [view, setView] = useState(initialView);
  const [visited, setVisited] = useState<Partial<Record<SettingsView, true>>>({ [initialView]: true });
  const viewTabs = useRef<Partial<Record<SettingsView, HTMLButtonElement | null>>>({});
  const lastFocusSeq = useRef<number | undefined>(undefined);
  const selectView = useCallback((next: string) => {
    if (next !== "writing-skills" && next !== "style") return;
    setView(next);
    setVisited((current) => current[next] ? current : { ...current, [next]: true });
  }, []);

  useEffect(() => { selectView(initialView); }, [initialView, selectView]);
  useEffect(() => {
    if (sectionFocusSeq === undefined || sectionFocusSeq === lastFocusSeq.current) return;
    lastFocusSeq.current = sectionFocusSeq;
    selectView(initialView);
    const tab = viewTabs.current[initialView];
    tab?.scrollIntoView?.({ block: "nearest" });
    tab?.focus({ preventScroll: true });
  }, [initialView, sectionFocusSeq, selectView]);

  return (
    <Tabs value={view} onValueChange={selectView} className="min-w-0 gap-0">
      <TabsList variant="line" aria-label="技能与文风分区" className="mx-6 mt-3">
        <TabsTrigger value="writing-skills" ref={(node) => { viewTabs.current["writing-skills"] = node; }} className="min-h-8 px-3">写作技能</TabsTrigger>
        <TabsTrigger value="style" ref={(node) => { viewTabs.current.style = node; }} className="min-h-8 px-3">文风预设</TabsTrigger>
      </TabsList>
      <TabsContent value="writing-skills" forceMount hidden={view !== "writing-skills"} data-settings-section="writing-skills">
        {visited["writing-skills"] && <BookWritingSkillsPanel bookId={bookId} embedded />}
      </TabsContent>
      <TabsContent value="style" forceMount hidden={view !== "style"} data-settings-section="style">
        {visited.style && <StylePresetSection bookId={bookId} />}
      </TabsContent>
    </Tabs>
  );
}

function BookWritingSkillsPanel({ bookId, embedded }: { bookId: string; embedded: boolean }) {
  const [showTavernImport, setShowTavernImport] = useState(false);
  return (
    <div className="flex h-full flex-col overflow-hidden bg-card text-xs">
      {!embedded ? (
        <SidebarPageHead icon={Feather} title="写作技能" purpose="选叙述者要用的写作技能" />
      ) : null}
      <div className={embedded ? "flex shrink-0 flex-col gap-3 px-6 py-3" : "flex shrink-0 flex-col gap-3 p-3"}>
        <p className="text-xs leading-relaxed text-muted-foreground">
          常用技能在下方启用；临时调用时，在对话输入 /，从命令菜单选择技能。
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setShowTavernImport((value) => !value)}
          className="min-h-8 self-start"
        >
          <FileCode2 data-icon="inline-start" />
          导入酒馆预设
        </Button>
      </div>
      {showTavernImport && (
        <TavernPresetImportSection
          bookId={bookId}
          onClose={() => setShowTavernImport(false)}
          onSuccess={() => {
            setShowTavernImport(false);
            toast("酒馆预设已转换为写作技能并导入。", "success");
          }}
        />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={embedded ? "p-6" : "p-3"}>
          <WritingSkillsPanel bookId={bookId} />
        </div>
      </div>
    </div>
  );
}

const SCENE_LABELS: Record<StyleMemorySceneType, string> = {
  general: "通用", dialogue: "对话", action: "动作", description: "描写", interiority: "心理", transition: "过渡",
};
const STYLE_ACTION_CLASS = "min-h-8 self-start tabular-nums";
const isStyleConflict = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "STYLE_PRESET_CONFLICT";
const errorMessage = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

function postStyle<T>(path: string, body: unknown) {
  return fetchJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function StylePresetSection({ bookId }: { bookId: string }) {
  const base = `/api/books/${encodeURIComponent(bookId)}/style`;
  const sampleId = useId();
  const [read, setRead] = useState<{ data: LoadedStylePreset } | { error: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sampleText, setSampleText] = useState("");
  const [baselineNotice, setBaselineNotice] = useState<string | null>(null);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const reload = () => {
    setRead(null);
    setRefresh((version) => version + 1);
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<LoadedStylePreset>(`${base}/preset`, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setRead({ data }); },
      (cause) => { if (!controller.signal.aborted) setRead({ error: errorMessage(cause, "读取文风预设失败。") }); },
    );
    return () => controller.abort();
  }, [base, refresh]);

  const loaded = read && "data" in read ? read.data : null;
  const loadError = read && "error" in read ? read.error : null;
  const didWrite = () => {
    reload();
    window.dispatchEvent(new CustomEvent("novelfork:style-preset-updated", { detail: { bookId } }));
  };
  const updateBaseline = async () => {
    if (saving || !loaded || !sampleText.trim()) return;
    setSaving(true);
    setBaselineError(null);
    setBaselineNotice(null);
    try {
      const data = await postStyle<{ persisted: boolean }>(`${base}/distill`, { samples: [sampleText] });
      if (!data.persisted) {
        setBaselineError("已提取统计，但没有保存为本书基线。");
        return;
      }
      setSampleText("");
      setBaselineNotice("已更新本书统计基线。原有写法规则和例句不变。");
      didWrite();
    } catch (cause) {
      setBaselineError(errorMessage(cause, "更新统计基线失败。"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="本书文风管理" className="flex flex-col gap-6 px-6 py-5 text-sm">
      <header className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">本书文风预设</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">查看文风、提取统计基线和采纳写法均不调用模型。需要整本提炼时，请在本书对话里交给叙述者。</p>
        {read === null && <p role="status" className="text-xs text-muted-foreground">正在读取文风预设…</p>}
        {loadError && (
          <div className="flex flex-col gap-2">
            <p role="alert" className="text-xs text-destructive">{loadError}</p>
            <Button size="sm" variant="outline" className={STYLE_ACTION_CLASS} onClick={reload}>重新载入文风预设</Button>
          </div>
        )}
        {loaded?.source === "legacy" && <p className="text-xs text-muted-foreground">当前使用旧版文风基线（只读）。显式保存后会写入本书当前预设，不改动旧文件。</p>}
        {loaded?.source === "none" && <p className="text-xs text-muted-foreground">本书尚未保存文风预设。</p>}
        {loaded?.source === "preset" && loaded.preset && (
          <details className="rounded-md bg-muted/30 px-3 py-1.5">
            <summary className="min-h-8 cursor-pointer py-1.5 font-medium">当前预设：{loaded.preset.name}</summary>
            <div className="flex flex-col gap-2 pb-2 text-xs leading-relaxed">
              {loaded.guideText && <p className="whitespace-pre-wrap break-words">{loaded.guideText}</p>}
              {loaded.preset.customConstraints.length > 0 && (
                <div>
                  <p className="font-medium">作者硬约束</p>
                  <ul className="list-inside list-disc">{loaded.preset.customConstraints.map((rule, index) => <li key={index}>{rule}</li>)}</ul>
                </div>
              )}
              {loaded.preset.sources.map((source) => (
                <details key={source.id} className="rounded-md bg-muted/40 px-2">
                  <summary className="min-h-8 cursor-pointer py-1.5 tabular-nums">{source.title} · {source.rules.length} 条规则 · {source.samples.length} 条例句</summary>
                  <ul className="flex flex-col gap-1 pb-2">
                    {source.rules.map((rule, index) => <li key={`rule-${index}`} className="break-words">规则：{rule.text}{rule.status === "needs-review" ? "（未确认）" : ""}</li>)}
                    {source.samples.map((sample) => <li key={sample.id} className="break-words">例句（{SCENE_LABELS[sample.sceneType]}）：{sample.text}{sample.status === "needs-review" ? "（未确认）" : ""}</li>)}
                  </ul>
                </details>
              ))}
              {!loaded.guideText && !loaded.preset.customConstraints.length && !loaded.preset.sources.length && <p className="text-muted-foreground">当前预设没有写法规则或例句。</p>}
            </div>
          </details>
        )}
        <details className="rounded-md bg-muted/30 px-3 py-1.5" onToggle={(event) => setShowHistory(event.currentTarget.open)}>
          <summary className="min-h-8 cursor-pointer py-1.5 text-xs font-medium">历史预设版本（只读）</summary>
          {showHistory && <StylePresetHistory key={refresh} path={`${base}/preset/history`} />}
        </details>
      </header>

      <section className="flex flex-col gap-2 rounded-md bg-muted/30 p-3">
        <h3 className="text-sm font-semibold">当前统计基线</h3>
        {loaded?.preset?.fingerprint && <StyleFingerprintSummary profile={loaded.preset.fingerprint} />}
        {loaded && !loaded.preset?.fingerprint && <p className="text-xs text-muted-foreground">尚未建立统计基线。</p>}
        <details>
          <summary className="min-h-8 cursor-pointer py-1.5 text-xs font-medium">从参考样文更新统计基线</summary>
          <FieldGroup className="gap-2 pb-1">
            <Field>
              <FieldLabel htmlFor={sampleId}>参考样文</FieldLabel>
              <Textarea id={sampleId} placeholder="贴入参考正文，仅统计句长、对话密度等" value={sampleText} onChange={(event) => setSampleText(event.target.value)} disabled={saving} />
            </Field>
            <Button size="sm" variant="outline" className={STYLE_ACTION_CLASS} disabled={!loaded || saving || !sampleText.trim()} onClick={() => void updateBaseline()}>
              {saving ? "正在提取…" : "提取并设为基线"}
            </Button>
          </FieldGroup>
        </details>
        {baselineNotice && <p role="status" className="text-xs text-success">{baselineNotice}</p>}
        {baselineError && <p role="alert" className="text-xs text-destructive">{baselineError}</p>}
      </section>

      <StyleMemorySection base={base} revision={loaded?.revision} onWritten={didWrite} reload={reload} />
    </section>
  );
}

function StylePresetHistory({ path }: { path: string }) {
  const [read, setRead] = useState<{ history: StylePresetHistoryEntry[] } | { error: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<{ history: StylePresetHistoryEntry[] }>(path, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setRead(data); },
      (cause) => { if (!controller.signal.aborted) setRead({ error: errorMessage(cause, "读取历史预设失败。") }); },
    );
    return () => controller.abort();
  }, [path]);
  if (!read) return <p role="status" className="pb-2 text-xs text-muted-foreground">正在读取历史版本…</p>;
  if ("error" in read) return <p role="alert" className="pb-2 text-xs text-destructive">{read.error}</p>;
  if (!read.history.length) return <p className="pb-2 text-xs text-muted-foreground">没有历史版本。</p>;
  return (
    <ul className="flex flex-col gap-1 pb-2 text-xs tabular-nums text-muted-foreground">
      {read.history.map((entry) => (
        <li key={entry.id} className="flex flex-wrap gap-x-2">
          {entry.savedAt ? <time dateTime={entry.savedAt}>{new Date(entry.savedAt).toLocaleString("zh-CN")}</time> : null}
          <span>版本 {entry.revision.slice(0, 8)}</span>
        </li>
      ))}
    </ul>
  );
}

function StyleFingerprintSummary({ profile }: { profile: Partial<DistilledStyleProfile> }) {
  const values = [
    ["平均句长", profile.avgSentenceLength, " 字"], ["句长标准差", profile.sentenceLengthStdDev],
    ["句长爆发度", profile.sentenceLengthBurstiness], ["平均段长", profile.avgParagraphLength, " 字"],
    ["词汇丰富度", profile.vocabularyDiversity], ["弱副词／千字", profile.weakAdverbPer1000],
    ["短句占比", typeof profile.shortSentenceRatio === "number" ? Math.round(profile.shortSentenceRatio * 100) : undefined, "%"],
    ["长句占比", typeof profile.longSentenceRatio === "number" ? Math.round(profile.longSentenceRatio * 100) : undefined, "%"],
    ["对话占比", typeof profile.dialogueRatio === "number" ? Math.round(profile.dialogueRatio * 100) : undefined, "%"],
  ] as const;
  const buckets = Array.isArray(profile.sentenceLengthBuckets) ? profile.sentenceLengthBuckets : [];
  const counts = SENTENCE_LENGTH_BUCKETS.map((_, index) => {
    const count = buckets[index];
    return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
  });
  const max = Math.max(...counts);
  return (
    <>
      <dl className="grid grid-cols-2 gap-2 text-xs tabular-nums sm:grid-cols-3">
        {values.map(([label, value, unit]) => typeof value === "number" && (
          <div key={label} className="rounded-md bg-muted/50 p-2">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1 font-medium">{value}{unit}</dd>
          </div>
        ))}
      </dl>
      {max > 0 && (
        <figure className="mt-1 text-xs tabular-nums">
          <figcaption className="text-muted-foreground">句长分布（共 {counts.reduce((sum, value) => sum + value, 0)} 句）</figcaption>
          <dl className="mt-2 grid max-w-xs grid-cols-6 gap-1 text-center">
            {SENTENCE_LENGTH_BUCKETS.map(({ label }, index) => (
              <div key={label} className="flex min-w-0 flex-col-reverse gap-1">
                <dt className="text-muted-foreground">{label} 字</dt>
                <dd className="flex flex-col items-center gap-0.5">
                  <span>{counts[index]}</span>
                  <span aria-hidden="true" className="flex h-8 w-full items-end justify-center">
                    <span className="w-2/3 rounded-t-sm bg-primary/60" style={{ height: `${counts[index]! / max * 100}%` }} />
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        </figure>
      )}
    </>
  );
}

function StyleMemorySection({ base, revision, onWritten, reload }: {
  base: string;
  revision: string | null | undefined;
  onWritten: () => void;
  reload: () => void;
}) {
  const noteId = useId();
  const textId = useId();
  const [draft, setDraft] = useState({ note: "", text: "" });
  const [preview, setPreview] = useState<StyleMemoryPreview | null>(null);
  const [checkedRules, setCheckedRules] = useState<ReadonlySet<number>>(new Set());
  const [checkedSamples, setCheckedSamples] = useState<ReadonlySet<number>>(new Set());
  const [scenes, setScenes] = useState<Record<number, StyleMemorySceneType>>({});
  const [busy, setBusy] = useState<"preview" | "confirm" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictedRevision, setConflictedRevision] = useState<string | null>();
  const [notice, setNotice] = useState<string | null>(null);
  const needsReload = conflictedRevision !== undefined && conflictedRevision === revision;
  const selectedCount = checkedRules.size + checkedSamples.size;
  const changeDraft = (field: "note" | "text", value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setPreview(null);
    setError(null);
    setNotice(null);
  };
  const toggle = (current: ReadonlySet<number>, index: number) => {
    const next = new Set(current);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  };

  const previewMemory = async () => {
    if (busy || !draft.text.trim()) return;
    setBusy("preview");
    setError(null);
    setNotice(null);
    try {
      const data = await postStyle<StyleMemoryPreview>(`${base}/memories/preview`, draft);
      setPreview(data);
      setCheckedRules(new Set());
      setCheckedSamples(new Set());
      setScenes({});
    } catch (cause) {
      setError(errorMessage(cause, "预览写法失败。"));
    } finally {
      setBusy(null);
    }
  };

  const adoptMemory = async () => {
    if (!preview || !selectedCount || busy || revision === undefined || needsReload) return;
    setBusy("confirm");
    setError(null);
    const rules = preview.rules.flatMap((rule, index) => checkedRules.has(index) ? [{ text: rule.text, evidence: rule.evidence }] : []);
    const samples = preview.samples.flatMap((sample, index) => checkedSamples.has(index) ? [{ text: sample.text, sceneType: scenes[index] ?? sample.sceneType }] : []);
    try {
      await postStyle(`${base}/memories/confirm`, { expectedRevision: revision, rules, samples });
      setDraft({ note: "", text: "" });
      setPreview(null);
      setConflictedRevision(undefined);
      setNotice(`已采纳 ${rules.length} 条规则、${samples.length} 条例句。`);
      onWritten();
    } catch (cause) {
      if (isStyleConflict(cause)) setConflictedRevision(revision);
      setError(errorMessage(cause, "保存写法失败，未写入文风预设。"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">记住这种写法</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">贴入一段你认可的正文，预览候选规则与例句，只保存你选中的条目。</p>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor={noteId}>写法注解（选填）</FieldLabel>
          <Input id={noteId} placeholder="为什么要记住这种写法" value={draft.note} disabled={busy !== null} onChange={(event) => changeDraft("note", event.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor={textId}>写法示例文本</FieldLabel>
          <Textarea id={textId} placeholder="贴入一段示例正文" value={draft.text} disabled={busy !== null} onChange={(event) => changeDraft("text", event.target.value)} />
        </Field>
      </FieldGroup>
      {!preview && <Button size="sm" variant="outline" className={STYLE_ACTION_CLASS} disabled={busy !== null || !draft.text.trim()} onClick={() => void previewMemory()}>{busy === "preview" ? "预览中…" : "预览写法"}</Button>}
      {preview && (
        <div className="flex flex-col gap-4 rounded-md bg-muted/30 p-3" aria-label="写法预览">
          <p className="text-xs tabular-nums text-muted-foreground">共 {preview.stats.sentenceCount} 句 · 平均句长 {preview.stats.avgSentenceLength} 字 · 对话占比 {Math.round(preview.stats.dialogueRatio * 100)}%</p>
          {preview.rules.length > 0 && (
            <FieldSet disabled={busy !== null} className="gap-1.5">
              <FieldLegend variant="label">写法规则</FieldLegend>
              {preview.rules.map((rule, index) => (
                <label key={index} className="flex min-h-8 cursor-pointer items-start gap-2 py-1 text-xs">
                  <input className="mt-0.5 accent-primary" type="checkbox" checked={checkedRules.has(index)} aria-label={`选中规则 ${index + 1}：${rule.text}`} onChange={() => setCheckedRules((current) => toggle(current, index))} />
                  <span className="min-w-0 break-words">
                    <Badge variant="secondary" className="mr-1">{rule.origin === "note" ? "注解" : "推断"}</Badge>{rule.text}
                    <span className="block text-muted-foreground">{rule.evidence}</span>
                  </span>
                </label>
              ))}
            </FieldSet>
          )}
          {preview.samples.length > 0 && (
            <FieldSet disabled={busy !== null} className="gap-1.5">
              <FieldLegend variant="label">例句</FieldLegend>
              {preview.samples.map((sample, index) => (
                <div key={index} className="flex flex-wrap items-center gap-x-3">
                  <label className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-start gap-2 py-1 text-xs">
                    <input className="mt-0.5 accent-primary" type="checkbox" checked={checkedSamples.has(index)} aria-label={`选中例句 ${index + 1}：${sample.text}`} onChange={() => setCheckedSamples((current) => toggle(current, index))} />
                    <span className="min-w-0 break-words">{sample.text}</span>
                  </label>
                  <select className="min-h-8 rounded-md border border-input bg-background px-2 text-xs" aria-label={`例句 ${index + 1} 的场景类型`} disabled={!checkedSamples.has(index)} value={scenes[index] ?? sample.sceneType} onChange={(event) => setScenes((current) => ({ ...current, [index]: event.target.value as StyleMemorySceneType }))}>
                    {Object.entries(SCENE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
              ))}
            </FieldSet>
          )}
          {preview.warnings.length > 0 && <ul className="list-inside list-disc text-xs text-warning">{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
          <Button size="sm" className={STYLE_ACTION_CLASS} disabled={busy !== null || !selectedCount || revision === undefined || needsReload} onClick={() => void adoptMemory()}>
            {busy === "confirm" ? "采纳中…" : `确认采纳（${selectedCount} 项）`}
          </Button>
        </div>
      )}
      {notice && <p role="status" className="text-xs text-success">{notice}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {needsReload && <Button size="sm" variant="outline" className={STYLE_ACTION_CLASS} onClick={reload}>重新载入文风预设，保留已勾选项</Button>}
    </section>
  );
}

function TavernPresetImportSection({
  bookId,
  onClose,
  onSuccess,
}: {
  bookId: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [jsonText, setJsonText] = useState("");
  const [parsedResult, setParsedResult] = useState<TavernPresetImportResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleParse = () => {
    setParseError(null);
    setParsedResult(null);
    if (!jsonText.trim()) return;
    try {
      const result = importTavernPreset(jsonText, "sillytavern-preset.json");
      setParsedResult(result);
    } catch (e) {
      setParseError(e instanceof TavernPresetImportError ? e.message : "JSON 解析失败，请确认是否为酒馆预设");
    }
  };

  const handleConfirmImport = async () => {
    if (!parsedResult || saving) return;
    setSaving(true);
    try {
      await putApi(`/api/books/${encodeURIComponent(bookId)}/writing-skills/${encodeURIComponent(parsedResult.skill.slug)}`, {
        content: parsedResult.skill.content,
      });
      onSuccess();
    } catch (e) {
      setParseError(e instanceof Error ? e.message : "保存 Skill 失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5 border-b border-border bg-muted/30 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <FileCode2 className="size-3.5 text-primary" />
          <span>导入酒馆预设 (SillyTavern Preset)</span>
        </div>
        <Button size="sm" variant="ghost" aria-label="关闭" onClick={onClose} className="min-h-8 min-w-8 p-0"><X data-icon="inline-start" /></Button>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        粘贴酒馆预设内容，会转换成一个写作技能。
      </p>
      {parseError && <p role="alert" className="text-xs text-destructive">{parseError}</p>}
      {!parsedResult ? (
        <div className="flex flex-col gap-2">
          <Textarea
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            placeholder='在此粘贴酒馆预设 JSON 文本（{"prompts": [...], "prompt_order": [...]}）...'
            aria-label="酒馆预设 JSON"
            className="min-h-[90px] font-mono text-xs"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={onClose}>取消</Button>
            <Button size="sm" onClick={handleParse} disabled={!jsonText.trim()}>解析预设</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 pt-1">
          <div className="flex flex-col gap-1.5 rounded border border-border bg-card p-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold">{parsedResult.skill.name}</span>
              <Badge variant="secondary" className="text-2xs">{parsedResult.skill.slug}</Badge>
            </div>
            <div className="grid grid-cols-3 gap-1 pt-1 text-2xs tabular-nums text-muted-foreground">
              <span>有效提示词: {parsedResult.stats.importedPrompts} 条</span>
              <span>跳过标记项: {parsedResult.stats.skippedMarkers} 个</span>
              <span>破限提纯: {parsedResult.stats.jailbreakCount} 处</span>
            </div>
            {parsedResult.warnings.length > 0 && (
              <div className="flex flex-col gap-0.5 pt-1 text-xs text-warning">
                {parsedResult.warnings.map((warning, index) => <p key={index}>• {warning}</p>)}
              </div>
            )}
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setParsedResult(null)}>返回重填</Button>
            <Button size="sm" onClick={() => void handleConfirmImport()} disabled={saving}>
              {saving ? <Loader2 data-icon="inline-start" className="animate-spin" /> : null}
              确认导入为技能
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
