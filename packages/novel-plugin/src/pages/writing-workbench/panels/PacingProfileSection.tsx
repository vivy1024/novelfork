/**
 * 书籍设置 › 节奏档案：列出本书全部节奏规则，展示当前值、来源层级（作者覆写 / 写作法 / 默认）与出处，
 * 作者可以改值或恢复默认。
 *
 * - 取值来自 GET /api/books/:bookId/pacing-profile（经 usePacingProfile），组件里不写任何节奏数字；
 *   范围、单位、默认值都读规则注册表。
 * - 保存走 PUT /api/books/:bookId/pacing-overrides：{ overrides: { 规则 id: 数值 | null } }，null = 删掉作者覆写。
 * - 保存成功后重读档案，并派发写作进度事件，同一工作台里用 usePacingProfile 的面板跟着刷新。
 * - 旧的「伏笔提醒阈值（章）」字段已并入这里的「伏笔留意线 / 伏笔逾期线」两条规则（按字数存，按每章字数换算章数）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchJson } from "@/hooks/use-api";

import { wordsToChapters } from "../../../engine/pacing-profile/convert";
import { pacingProfileFromPayload, type PacingProfilePayload } from "../../../engine/pacing-profile/payload";
import { PACING_RULE_IDS } from "../../../engine/pacing-profile/rules";
import type {
  PacingProfile,
  PacingResolvedValue,
  PacingRule,
  PacingRuleGroup,
  PacingRuleId,
  PacingRuleSource,
  PacingValueOrigin,
} from "../../../engine/pacing-profile/types";
import { usePacingProfile } from "../usePacingProfile";
import { dispatchWritingProgress } from "../writing-progress-event";

export interface PacingProfileSectionProps {
  readonly bookId: string;
}

const ORIGIN_LABEL: Readonly<Record<PacingValueOrigin, string>> = {
  author: "作者覆写",
  preset: "本书节奏档位",
  method: "写作法",
  default: "默认",
};

const ORIGIN_CLASS: Readonly<Record<PacingValueOrigin, string>> = {
  author: "border-primary/40 bg-primary/10 text-primary",
  preset: "border-border bg-secondary text-secondary-foreground",
  method: "border-border bg-secondary text-secondary-foreground",
  default: "border-border text-muted-foreground",
};

const GROUP_META: Readonly<Record<PacingRuleGroup, { readonly title: string; readonly hint: string }>> = {
  writing: { title: "写作规律", hint: "有写作出处的节奏规律；字数类按本书每章字数换算成章数。" },
  engineering: { title: "工程参数", hint: "提醒条数、展示截断这类上限，与写作规律无关，一般不用改。" },
};

const SAVED_NOTICE_MS = 2500;

function trimNumber(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

/** 字数展示：满一万按「万字」写，否则写千分位字数。 */
export function formatPacingWords(words: number): string {
  if (words >= 10_000) return `${trimNumber(words / 10_000, 2)} 万字`;
  return `${words.toLocaleString("zh-CN")} 字`;
}

function formatPercent(ratio: number): string {
  return `${trimNumber(ratio * 100, 1)}%`;
}

function formatValue(rule: PacingRule, value: number, chapterWordCount: number): string {
  if (rule.unit === "words") return `${formatPacingWords(value)}（约 ${wordsToChapters(value, chapterWordCount)} 章）`;
  if (rule.unit === "ratio") return formatPercent(value);
  return String(value);
}

function rangeText(rule: PacingRule): string {
  if (rule.unit === "words") return `${rule.min.toLocaleString("zh-CN")}～${rule.max.toLocaleString("zh-CN")} 字`;
  if (rule.unit === "ratio") return `${trimNumber(rule.min * 100, 1)}%～${trimNumber(rule.max * 100, 1)}%`;
  return `${rule.min}～${rule.max}`;
}

function toInputText(rule: PacingRule, value: number): string {
  return rule.unit === "ratio" ? trimNumber(value * 100, 1) : String(value);
}

const UNIT_SUFFIX: Readonly<Record<PacingRule["unit"], string>> = { words: "字", ratio: "%", count: "" };

export type PacingInputCheck =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly explanation: string };

/** 把输入框文本换成规则值（比例按百分数填），并按规则范围校验。 */
export function parsePacingInput(rule: PacingRule, text: string): PacingInputCheck {
  const trimmed = text.trim();
  const numeric = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(numeric)) return { ok: false, explanation: `请填数字，范围 ${rangeText(rule)}。` };
  if (rule.unit === "ratio") {
    const ratio = Math.round(numeric * 10) / 1000;
    if (ratio < rule.min || ratio > rule.max) return { ok: false, explanation: `要在 ${rangeText(rule)} 之间。` };
    return { ok: true, value: ratio };
  }
  if (!Number.isInteger(numeric)) return { ok: false, explanation: `要填整数，范围 ${rangeText(rule)}。` };
  if (numeric < rule.min || numeric > rule.max) return { ok: false, explanation: `要在 ${rangeText(rule)} 之间。` };
  return { ok: true, value: numeric };
}

type Drafts = Partial<Record<PacingRuleId, string>>;
type Checks = Partial<Record<PacingRuleId, PacingInputCheck>>;

/** 逐项校验草稿；伏笔留意线必须小于逾期线，否则伏笔会跳过「留意」直接判逾期。 */
function checkDrafts(drafts: Drafts, profile: PacingProfile): Checks {
  const checks: Checks = {};
  for (const id of PACING_RULE_IDS) {
    const text = drafts[id];
    if (text !== undefined) checks[id] = parsePacingInput(profile.values[id].rule, text);
  }
  const watchCheck = checks.foreshadowWatchWords;
  const overdueCheck = checks.foreshadowOverdueWords;
  if ((watchCheck || overdueCheck) && watchCheck?.ok !== false && overdueCheck?.ok !== false) {
    const watch = watchCheck?.ok ? watchCheck.value : profile.values.foreshadowWatchWords.value;
    const overdue = overdueCheck?.ok ? overdueCheck.value : profile.values.foreshadowOverdueWords.value;
    if (watch >= overdue) {
      const target: PacingRuleId = overdueCheck ? "foreshadowOverdueWords" : "foreshadowWatchWords";
      checks[target] = {
        ok: false,
        explanation: `「伏笔留意线」（${formatPacingWords(watch)}）要小于「伏笔逾期线」（${formatPacingWords(overdue)}），否则伏笔会跳过「留意」直接判逾期。`,
      };
    }
  }
  return checks;
}

type SaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

function SourceLine({ title, source }: { readonly title: string; readonly source: PacingRuleSource }) {
  return (
    <div className="space-y-0.5">
      <p>
        <span className="text-foreground">{title}：</span>
        {source.book}
        {source.section ? ` · ${source.section}` : ""}
      </p>
      {source.quote ? <p className="text-muted-foreground">「{source.quote}」</p> : null}
    </div>
  );
}

interface PacingRuleRowProps {
  readonly entry: PacingResolvedValue;
  readonly chapterWordCount: number;
  readonly draft: string | undefined;
  readonly check: PacingInputCheck | undefined;
  readonly disabled: boolean;
  readonly resetting: boolean;
  readonly onChange: (id: PacingRuleId, text: string) => void;
  readonly onReset: (id: PacingRuleId) => void;
}

function PacingRuleRow({ entry, chapterWordCount, draft, check, disabled, resetting, onChange, onReset }: PacingRuleRowProps) {
  const { rule, value, origin } = entry;
  const inputId = `pacing-rule-input-${rule.id}`;
  const errorId = `pacing-rule-error-${rule.id}`;
  const invalid = check !== undefined && !check.ok;
  const changed = check?.ok === true && check.value !== value;
  const suffix = UNIT_SUFFIX[rule.unit];
  return (
    <li
      className={`space-y-2 rounded-md border p-3 ${changed ? "border-primary/40 bg-primary/5" : "border-border"}`}
      data-testid={`pacing-rule-${rule.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={inputId} className="text-sm font-medium text-foreground">{rule.label}</label>
            <Badge variant="outline" className={ORIGIN_CLASS[origin]} data-testid={`pacing-rule-origin-${rule.id}`}>
              {ORIGIN_LABEL[origin]}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{rule.description}</p>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm tabular-nums text-foreground" data-testid={`pacing-rule-value-${rule.id}`}>
            {formatValue(rule, value, chapterWordCount)}
          </p>
          <p className="text-2xs tabular-nums text-muted-foreground">规则默认 {formatValue(rule, rule.defaultValue, chapterWordCount)}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5">
          <Input
            id={inputId}
            type="number"
            inputMode={rule.unit === "ratio" ? "decimal" : "numeric"}
            min={rule.unit === "ratio" ? rule.min * 100 : rule.min}
            max={rule.unit === "ratio" ? rule.max * 100 : rule.max}
            step={rule.unit === "words" ? 500 : 1}
            className="h-8 w-36 tabular-nums"
            value={draft ?? toInputText(rule, value)}
            disabled={disabled}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            data-testid={`pacing-rule-field-${rule.id}`}
            onChange={(event) => onChange(rule.id, event.target.value)}
          />
          {suffix ? <span className="text-xs text-muted-foreground">{suffix}</span> : null}
        </div>
        {rule.unit === "words" && check?.ok ? (
          <span className="text-xs tabular-nums text-muted-foreground">约合 {wordsToChapters(check.value, chapterWordCount)} 章</span>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          disabled={disabled || origin !== "author" || resetting}
          title={origin === "author" ? "删掉作者覆写，回到写作法锚点或规则默认" : "当前没有作者覆写"}
          data-testid={`pacing-rule-reset-${rule.id}`}
          onClick={() => onReset(rule.id)}
        >
          {resetting ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          恢复默认
        </Button>
      </div>
      {invalid ? (
        <p id={errorId} className="flex items-start gap-1 text-xs text-destructive" data-testid={`pacing-rule-error-${rule.id}`}>
          <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>{check.explanation}</span>
        </p>
      ) : null}
      {rule.source || entry.methodSource ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">出处</summary>
          <div className="mt-1.5 space-y-1.5 border-l-2 border-border pl-2">
            {rule.source ? <SourceLine title="规则默认" source={rule.source} /> : null}
            {entry.methodSource ? (
              <SourceLine title={`写作法锚点${entry.methodId ? `（${entry.methodId}）` : ""}`} source={entry.methodSource} />
            ) : null}
          </div>
        </details>
      ) : null}
    </li>
  );
}

function useWritingMethodName(bookId: string, methodId: string, enabled: boolean): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setName(null);
    fetchJson<{ methods?: Array<{ id?: unknown; name?: unknown }> }>(`/api/books/${encodeURIComponent(bookId)}/writing-methods`)
      .then((data) => {
        if (cancelled) return;
        const found = Array.isArray(data?.methods) ? data.methods.find((method) => method?.id === methodId) : undefined;
        setName(typeof found?.name === "string" && found.name.trim() ? found.name.trim() : null);
      })
      .catch(() => {
        // 读不到写作法列表时只显示 id，不影响节奏档案本身。
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, methodId, enabled]);
  return name;
}

export function PacingProfileSection({ bookId }: PacingProfileSectionProps) {
  const { profile: loadedProfile, status, reload } = usePacingProfile(bookId);
  // PUT 的返回就是新档案：先用它，等 Hook 重读完再回到 Hook 的值，避免保存后输入框闪回旧值。
  const [freshProfile, setFreshProfile] = useState<PacingProfile | null>(null);
  useEffect(() => {
    setFreshProfile(null);
  }, [loadedProfile]);
  const profile = freshProfile ?? loadedProfile;

  const [drafts, setDrafts] = useState<Drafts>({});
  const [saveState, setSaveState] = useState<SaveState>({ kind: "idle" });
  const [resettingId, setResettingId] = useState<PacingRuleId | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
  }, []);
  useEffect(() => {
    setDrafts({});
    setSaveState({ kind: "idle" });
  }, [bookId]);

  const methodName = useWritingMethodName(bookId, profile.writingMethodId, status !== "loading");
  const checks = useMemo(() => checkDrafts(drafts, profile), [drafts, profile]);
  const pending = useMemo(() => {
    const changes: Partial<Record<PacingRuleId, number>> = {};
    for (const id of PACING_RULE_IDS) {
      const check = checks[id];
      if (check?.ok && check.value !== profile.values[id].value) changes[id] = check.value;
    }
    return changes;
  }, [checks, profile]);
  const pendingCount = Object.keys(pending).length;
  const invalidCount = PACING_RULE_IDS.filter((id) => checks[id]?.ok === false).length;
  const editable = status === "ready";
  const busy = saveState.kind === "saving" || resettingId !== null;

  const showSaved = useCallback((message: string) => {
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    setSaveState({ kind: "saved", message });
    savedTimerRef.current = setTimeout(() => setSaveState({ kind: "idle" }), SAVED_NOTICE_MS);
  }, []);

  const putOverrides = useCallback(async (overrides: Partial<Record<PacingRuleId, number | null>>): Promise<boolean> => {
    try {
      const payload = await fetchJson<PacingProfilePayload | undefined>(`/api/books/${encodeURIComponent(bookId)}/pacing-overrides`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overrides }),
      });
      if (payload && payload.ok === true && Array.isArray(payload.items)) setFreshProfile(pacingProfileFromPayload(payload));
      reload();
      // 同一工作台里的伏笔看板、推进看板、张力曲线、侧栏据此重读节奏档案。
      dispatchWritingProgress({ reason: "pacing-profile", bookId });
      return true;
    } catch (cause) {
      setSaveState({ kind: "error", message: cause instanceof Error && cause.message ? cause.message : "保存没有成功，请稍后再试。" });
      return false;
    }
  }, [bookId, reload]);

  const handleChange = useCallback((id: PacingRuleId, text: string) => {
    setDrafts((current) => ({ ...current, [id]: text }));
    setSaveState((current) => (current.kind === "error" ? { kind: "idle" } : current));
  }, []);

  const handleSave = useCallback(async () => {
    if (pendingCount === 0 || invalidCount > 0 || busy || !editable) return;
    setSaveState({ kind: "saving" });
    const saved = await putOverrides(pending);
    if (!saved) return;
    setDrafts({});
    showSaved(`已保存 ${pendingCount} 项，节奏档案已更新。`);
  }, [busy, editable, invalidCount, pending, pendingCount, putOverrides, showSaved]);

  const handleReset = useCallback(async (id: PacingRuleId) => {
    if (busy || !editable) return;
    setResettingId(id);
    setSaveState({ kind: "idle" });
    const saved = await putOverrides({ [id]: null });
    setResettingId(null);
    if (!saved) return;
    setDrafts((current) => {
      const { [id]: _dropped, ...rest } = current;
      return rest;
    });
    showSaved(`「${profile.values[id].rule.label}」已恢复默认。`);
  }, [busy, editable, profile, putOverrides, showSaved]);

  const discard = useCallback(() => {
    setDrafts({});
    setSaveState({ kind: "idle" });
  }, []);

  const groups = useMemo(() => {
    const byGroup: Record<PacingRuleGroup, PacingResolvedValue[]> = { writing: [], engineering: [] };
    for (const id of PACING_RULE_IDS) byGroup[profile.values[id].rule.group].push(profile.values[id]);
    return byGroup;
  }, [profile]);

  if (status === "loading") {
    return (
      <div className="flex items-center justify-center gap-2 rounded-lg border border-border p-6 text-xs text-muted-foreground" data-testid="pacing-profile-loading">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        正在读取本书节奏档案…
      </div>
    );
  }

  const renderGroup = (group: PacingRuleGroup) => {
    const entries = groups[group];
    const overridden = entries.filter((entry) => entry.origin === "author").length;
    const list = (
      <ul className="space-y-2">
        {entries.map((entry) => (
          <PacingRuleRow
            key={entry.id}
            entry={entry}
            chapterWordCount={profile.chapterWordCount}
            draft={drafts[entry.id]}
            check={checks[entry.id]}
            disabled={!editable || saveState.kind === "saving"}
            resetting={resettingId === entry.id}
            onChange={handleChange}
            onReset={(id) => void handleReset(id)}
          />
        ))}
      </ul>
    );
    const heading = (
      <span className="flex flex-wrap items-baseline gap-2">
        <span className="text-sm font-semibold text-foreground">{GROUP_META[group].title}</span>
        <span className="text-2xs tabular-nums text-muted-foreground">{entries.length} 项{overridden > 0 ? ` · 已覆写 ${overridden} 项` : ""}</span>
      </span>
    );
    // 工程参数默认收起；有草稿或校验错误时不能藏起来。
    if (group === "engineering") {
      const hasDraft = entries.some((entry) => drafts[entry.id] !== undefined);
      return (
        <details className="space-y-2" data-testid="pacing-group-engineering" open={hasDraft || undefined}>
          <summary className="cursor-pointer select-none space-y-0.5">
            {heading}
            <span className="block text-xs text-muted-foreground">{GROUP_META[group].hint}</span>
          </summary>
          <div className="pt-2">{list}</div>
        </details>
      );
    }
    return (
      <div className="space-y-2" data-testid="pacing-group-writing">
        <div className="space-y-0.5">
          {heading}
          <p className="text-xs text-muted-foreground">{GROUP_META[group].hint}</p>
        </div>
        {list}
      </div>
    );
  };

  return (
    <form
      className="space-y-4"
      data-testid="pacing-profile-section"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      <div className="space-y-2 rounded-lg border border-border p-4 text-xs text-muted-foreground">
        <p className="text-sm text-foreground" data-testid="pacing-profile-method">
          当前写作法：<span className="font-medium">{methodName ?? profile.writingMethodId}</span>
          {methodName ? <span className="text-xs text-muted-foreground">（{profile.writingMethodId}）</span> : null}
        </p>
        <p>
          取值顺序：作者覆写 &gt; 写作法锚点 &gt; 规则默认。写作法锚点是所选写作法按自己的节奏口径给部分规则定的数（带出处），没有作者覆写时生效；
          在这里改的值记为「作者覆写」，点「恢复默认」删掉覆写后，回到写作法锚点或规则默认。
        </p>
        <p className="tabular-nums">
          字数类规则按本书每章 {profile.chapterWordCount.toLocaleString("zh-CN")} 字换算章数，改了「每章字数」章数会跟着变。
          约定了回收章的伏笔按自己的回收窗口判定，不受「伏笔留意线 / 逾期线」影响。
        </p>
      </div>

      {status === "error" ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 p-3 text-xs" data-testid="pacing-profile-load-error">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <div className="flex-1 space-y-2">
            <p className="text-foreground">没读到本书的节奏档案，下面暂按规则默认显示，修改已停用。</p>
            <Button type="button" size="sm" variant="outline" onClick={reload}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              重新读取
            </Button>
          </div>
        </div>
      ) : null}

      {renderGroup("writing")}
      {renderGroup("engineering")}

      {saveState.kind === "error" ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 p-3 text-xs" data-testid="pacing-profile-save-error">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <p className="text-foreground">保存没有成功：{saveState.message}</p>
        </div>
      ) : null}
      {saveState.kind === "saved" ? (
        <p role="status" className="flex items-center gap-1.5 text-xs text-success" data-testid="pacing-profile-saved">
          <CheckCircle2 className="size-3.5" aria-hidden="true" />
          {saveState.message}
        </p>
      ) : null}

      {pendingCount > 0 || invalidCount > 0 ? (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3" data-testid="pacing-profile-save-bar">
          <span className="text-xs text-muted-foreground tabular-nums">
            {invalidCount > 0 ? `有 ${invalidCount} 项不在允许范围内，改正后才能保存。` : `改了 ${pendingCount} 项，还没保存。`}
          </span>
          <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={saveState.kind === "saving"} onClick={discard}>
            放弃修改
          </Button>
          <Button type="submit" size="sm" disabled={pendingCount === 0 || invalidCount > 0 || busy || !editable} data-testid="pacing-profile-save">
            {saveState.kind === "saving" ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {saveState.kind === "saving" ? "保存中…" : `保存 ${pendingCount} 项修改`}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
