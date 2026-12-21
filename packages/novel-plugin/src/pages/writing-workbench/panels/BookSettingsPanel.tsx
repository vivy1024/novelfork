import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ArrowLeft, Loader2, AlertCircle } from "lucide-react";
import { fetchJson } from "@/hooks/use-api";
import { BookPacingSection } from "./BookPacingSection";
import { SkillsAndStyleSidebarPanel } from "../ide/SkillsAndStyleSidebarPanel";
import { clearNewBookGuideCompleted } from "../new-book-guide-state";
import { DEFAULT_CHAPTER_WORD_COUNT } from "../../../engine/pacing-profile/convert";
import { dispatchWritingProgress } from "../writing-progress-event";

/**
 * 每章字数下限：与 core BookConfigSchema 的 chapterWordCount.min(1000) 保持一致（core 未导出该模型给前端，故在此对齐）。
 * 低于它的值不保存，就地说明原因。
 */
const MIN_CHAPTER_WORD_COUNT = 1_000;

function checkChapterWordCount(text: string): { ok: true; value: number } | { ok: false; explanation: string } {
  const trimmed = text.trim();
  const value = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_CHAPTER_WORD_COUNT) {
    return {
      ok: false,
      explanation: `每章字数要填不少于 ${MIN_CHAPTER_WORD_COUNT.toLocaleString("zh-CN")} 的整数；本书节奏的各种提醒按它换算成章数。没改对之前不会保存。`,
    };
  }
  return { ok: true, value };
}

interface BookConfig {
  title: string;
  genre: string;
  platform: "tomato" | "feilu" | "qidian" | "other";
  language: "zh" | "en";
  targetChapters: number | null;
  chapterWordCount: number;
  customSensitiveWords: string;
  /** 严格验收（默认关）：新章触犯蓝图禁区或仍有严重审计问题时不保存。 */
  strictAcceptance: boolean;
  /** 没写到也拦（默认关）：蓝图要求的内容没写到时新章不保存。工作流工序可覆盖。 */
  blockUnfulfilledBlueprint: boolean;
  /** 写前提示本卷目标（默认关）。工作流工序可覆盖。 */
  volumeGoalReminder: boolean;
}

interface BookRuleSummary {
  id: string;
  title: string;
  content: string;
}

interface LayerNotice {
  field: "currentFocus" | "bookRules";
  message: string;
  legacyText?: string;
}

interface BookWritingLayers {
  authorIntent: string;
  /** 只读：来自创作罗盘（唯一来源）。 */
  currentFocus: string;
  /** 只读：来自经纬卷纲的导出。 */
  volumeOutline: string;
  /** 只读：设定里已确认的写作规则（唯一来源）。 */
  bookRules: BookRuleSummary[];
  notices: LayerNotice[];
}

/**
 * 书籍设置里唯一可编辑的层字段是作者意图。
 * 当前聚焦只在创作罗盘改，本书规则只在设定的「写作规则」里改，卷纲只在「卷纲/大纲」里改；这里只显示。
 */
type EditableLayerField = "authorIntent";

function readRevisions(value: unknown): Partial<Record<EditableLayerField, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  return typeof record.authorIntent === "string" ? { authorIntent: record.authorIntent } : {};
}

function readRules(value: unknown): BookRuleSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if (typeof record.content !== "string" || !record.content.trim()) return [];
    return [{
      id: typeof record.id === "string" ? record.id : record.content,
      title: typeof record.title === "string" ? record.title : "",
      content: record.content,
    }];
  });
}

function readNotices(value: unknown): LayerNotice[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if ((record.field !== "currentFocus" && record.field !== "bookRules") || typeof record.message !== "string") return [];
    return [{
      field: record.field,
      message: record.message,
      ...(typeof record.legacyText === "string" && record.legacyText ? { legacyText: record.legacyText } : {}),
    }];
  });
}

/** 可被外部直接定位的分区（写作视图一键修用）。 */
export type BookSettingsSection =
  | "basic"
  | "narrative-memory"
  | "writing-layers"
  | "writing-skills"
  | "style"
  | "pacing"
  | "version-history";

/** 本面板实际存在的、可被滚动定位的分区。 */
const KNOWN_SECTIONS: readonly BookSettingsSection[] = [
  "basic",
  "pacing",
  "writing-layers",
  "version-history",
];

export interface BookSettingsPanelProps {
  bookId: string;
  repositoryPath?: string;
  /** 仅在作者展开高级设置时挂载，读写与权限检查由宿主的原生项目设置负责。 */
  projectSettingsSlot?: ReactNode;
  onBack: () => void;
  /** 打开时滚动定位到指定分区；缺省停在顶部。 */
  initialSection?: BookSettingsSection;
  /** 同一分区再次收到定位请求时更新；不重置面板草稿。 */
  sectionFocusSeq?: number;
  /** 打开创作罗盘（当前聚焦的唯一编辑处）。缺省时只显示去哪里改的说明。 */
  onOpenCompass?: () => void;
  /** 打开设定的「写作规则」分类（本书规则的唯一编辑处）。 */
  onOpenBookRules?: () => void;
  /** 重新打开开书向导 */
  onOpenNewBookGuide?: () => void;
  /** 打开「套路 › 工作流」改本书默认工作流。缺省时只显示去哪里改的说明。 */
  onOpenWorkflows?: () => void;
}

const PLATFORM_OPTIONS = [
  { value: "tomato", label: "番茄小说" },
  { value: "feilu", label: "飞卢小说" },
  { value: "qidian", label: "起点中文网" },
  { value: "other", label: "其他" },
] as const;
const LANGUAGE_OPTIONS = [{ value: "zh", label: "中文" }, { value: "en", label: "英文" }] as const;

function useDebounce<T extends (...args: never[]) => unknown>(fn: T, delay: number): T {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return useCallback((...args: Parameters<T>) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => fnRef.current(...args), delay);
  }, [delay]) as unknown as T;
}

export function BookSettingsPanel({ bookId, repositoryPath, projectSettingsSlot, onBack, initialSection, sectionFocusSeq, onOpenCompass, onOpenBookRules, onOpenNewBookGuide, onOpenWorkflows }: BookSettingsPanelProps) {
  // 本书默认工作流：读取当前默认与本书方案列表，直接在这里切换并保存（book.json 的 defaultWorkflowRecipeId）。
  const [defaultWorkflow, setDefaultWorkflow] = useState<{
    recipeId: string | null;
    name: string | null;
    notice: string | null;
  } | null>(null);
  const [workflowRecipes, setWorkflowRecipes] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [savingDefaultWorkflow, setSavingDefaultWorkflow] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setDefaultWorkflow(null);
    setWorkflowRecipes([]);
    Promise.all([
      fetchJson<{ recipeId?: string | null; recipeName?: string | null; notice?: { what?: string } }>(`/api/books/${encodeURIComponent(bookId)}/workflow-default`),
      fetchJson<{ recipes?: Array<{ id?: unknown; name?: unknown; status?: unknown }> }>(`/api/books/${encodeURIComponent(bookId)}/workflow-recipes`).catch(() => ({ recipes: [] })),
    ])
      .then(([data, recipeList]) => {
        if (cancelled) return;
        setDefaultWorkflow({
          recipeId: typeof data?.recipeId === "string" && data.recipeId ? data.recipeId : null,
          name: data?.recipeId && typeof data.recipeName === "string" ? data.recipeName : null,
          notice: typeof data?.notice?.what === "string" ? data.notice.what : null,
        });
        const items = Array.isArray(recipeList?.recipes)
          ? recipeList.recipes.flatMap((r) =>
              r && typeof r.id === "string" && typeof r.name === "string" && r.status === "published"
                ? [{ id: r.id, name: r.name, status: "published" }]
                : [],
            )
          : [];
        setWorkflowRecipes(items);
      })
      .catch(() => { if (!cancelled) setDefaultWorkflow({ recipeId: null, name: null, notice: null }); });
    return () => { cancelled = true; };
  }, [bookId]);
  const [config, setConfig] = useState<BookConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);
  // error 态带着失败信息一直留到下次保存动作，不再静默落回 idle。
  const [saveStatus, setSaveStatus] = useState<{ state: "idle" | "saving" | "saved" } | { state: "error"; message: string }>({ state: "idle" });
  // 每章字数的输入框文本：允许中途清空或填错，校验通过才保存。
  const [chapterWordCountText, setChapterWordCountText] = useState("");
  const [layers, setLayers] = useState<BookWritingLayers>({
    authorIntent: "",
    currentFocus: "",
    volumeOutline: "",
    bookRules: [],
    notices: [],
  });
  // 防抖保存读这几个 ref：保存时只取「改过的字段」的最新值和读取时拿到的 revision。
  const layersRef = useRef<BookWritingLayers>(layers);
  const layerRevisionsRef = useRef<Partial<Record<EditableLayerField, string>>>({});
  const dirtyLayerFieldsRef = useRef<Set<EditableLayerField>>(new Set());
  const [layerConflict, setLayerConflict] = useState(false);
  const [layersReloadToken, setLayersReloadToken] = useState(0);
  const sectionRefs = useRef<Partial<Record<BookSettingsSection, HTMLElement | null>>>({});

  const skillsAndStyle = initialSection === "writing-skills" || initialSection === "style";
  const [activeTab, setActiveTab] = useState<"basic" | "skills">(skillsAndStyle ? "skills" : "basic");
  const [openedSkills, setOpenedSkills] = useState(skillsAndStyle);

  useEffect(() => {
    if (!initialSection) return;
    if (skillsAndStyle) setOpenedSkills(true);
    setActiveTab(skillsAndStyle ? "skills" : "basic");
  }, [initialSection, sectionFocusSeq, skillsAndStyle]);

  useEffect(() => {
    if (activeTab !== "basic" || !initialSection || !KNOWN_SECTIONS.includes(initialSection)) return;
    sectionRefs.current[initialSection]?.scrollIntoView?.({ block: "start" });
  }, [activeTab, initialSection, sectionFocusSeq]);

  useEffect(() => {
    let cancelled = false;
    setConfigLoading(true);
    setConfigError(null);
    fetchJson<Record<string, unknown>>(`/api/books/${encodeURIComponent(bookId)}`)
      .then((data) => {
        if (cancelled) return;
        const book = data && typeof data === "object" && "book" in data && data.book && typeof data.book === "object"
          ? data.book as Record<string, unknown> : data as Record<string, unknown>;
        const chapterWordCount = typeof book.chapterWordCount === "number" ? book.chapterWordCount : DEFAULT_CHAPTER_WORD_COUNT;
        setChapterWordCountText(String(chapterWordCount));
        setConfig({
          title: typeof book.title === "string" ? book.title : "",
          genre: typeof book.genre === "string" ? book.genre : "",
          platform: book.platform === "tomato" || book.platform === "feilu" || book.platform === "qidian" || book.platform === "other" ? book.platform : "other",
          language: book.language === "en" ? "en" : "zh",
          targetChapters: typeof book.targetChapters === "number" ? book.targetChapters : null,
          chapterWordCount,
          customSensitiveWords: typeof book.customSensitiveWords === "string" ? book.customSensitiveWords : "",
          strictAcceptance: book.strictAcceptance === true,
          blockUnfulfilledBlueprint: book.blockUnfulfilledBlueprint === true,
          volumeGoalReminder: book.volumeGoalReminder === true,
        });
        setConfigLoading(false);
      })
      .catch((cause) => {
        if (!cancelled) { setConfigError(cause instanceof Error ? cause.message : "加载失败"); setConfigLoading(false); }
      });
    return () => { cancelled = true; };
  }, [bookId]);

  useEffect(() => {
    let cancelled = false;
    fetchJson<Record<string, unknown>>(`/api/books/${encodeURIComponent(bookId)}/writing-layers`)
      .then((data) => {
        if (cancelled || !data) return;
        const design = data.bookDesign && typeof data.bookDesign === "object" ? data.bookDesign as Record<string, unknown> : {};
        const next: BookWritingLayers = {
          authorIntent: typeof design.authorIntent === "string" ? design.authorIntent : "",
          currentFocus: typeof design.currentFocus === "string" ? design.currentFocus : "",
          volumeOutline: typeof design.volumeOutline === "string" ? design.volumeOutline : "",
          bookRules: readRules(data.bookRules),
          notices: readNotices(data.notices),
        };
        layersRef.current = next;
        layerRevisionsRef.current = readRevisions(data.revisions);
        dirtyLayerFieldsRef.current = new Set();
        setLayers(next);
      })
      .catch(() => {
        // 存量书可能还没有独立层文件，保持空表单。
      });
    return () => { cancelled = true; };
  }, [bookId, layersReloadToken]);

  /** 防抖窗口内尚未保存的设置补丁（合并多项改动）。 */
  const pendingPatchRef = useRef<Partial<BookConfig>>({});
  const saveConfig = useCallback(async (partial: Partial<BookConfig>) => {
    pendingPatchRef.current = {};
    setSaveStatus({ state: "saving" });
    try {
      await fetchJson(`/api/books/${encodeURIComponent(bookId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(partial),
      });
      setSaveStatus({ state: "saved" });
      setTimeout(() => setSaveStatus({ state: "idle" }), 1500);
      // 每章字数 / 目标章数决定节奏档案的章数换算：通知已打开的看板、侧栏与伏笔中心重读。
      if ("chapterWordCount" in partial || "targetChapters" in partial) {
        dispatchWritingProgress({ reason: "book-settings", bookId });
      }
    } catch (cause) {
      setSaveStatus({ state: "error", message: cause instanceof Error ? cause.message : "未知错误" });
    }
  }, [bookId]);
  const debouncedSave = useDebounce(saveConfig, 1000);
  // 防抖期间改了多项（比如连拨几个开关）要合并成一次补丁，否则只会存下最后一项。
  const updateConfig = useCallback((key: keyof BookConfig, value: string | number | boolean | null) => {
    setConfig((current) => current ? { ...current, [key]: value } : current);
    pendingPatchRef.current = { ...pendingPatchRef.current, [key]: value };
    const patch = pendingPatchRef.current;
    void debouncedSave(patch);
  }, [debouncedSave]);
  const chapterWordCountCheck = checkChapterWordCount(chapterWordCountText);
  const updateChapterWordCount = useCallback((text: string) => {
    setChapterWordCountText(text);
    const checked = checkChapterWordCount(text);
    if (checked.ok) updateConfig("chapterWordCount", checked.value);
  }, [updateConfig]);

  const handleDefaultWorkflowChange = useCallback(async (nextRecipeId: string) => {
    const recipeId = nextRecipeId === "__none__" ? null : nextRecipeId;
    setSavingDefaultWorkflow(true);
    setSaveStatus({ state: "saving" });
    try {
      const saved = await fetchJson<{ recipeId?: string | null; recipeName?: string | null; notice?: { what?: string } }>(
        `/api/books/${encodeURIComponent(bookId)}/workflow-default`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ recipeId }),
        },
      );
      setDefaultWorkflow({
        recipeId: typeof saved?.recipeId === "string" && saved.recipeId ? saved.recipeId : null,
        name: saved?.recipeId && typeof saved.recipeName === "string" ? saved.recipeName : null,
        notice: typeof saved?.notice?.what === "string" ? saved.notice.what : null,
      });
      setSaveStatus({ state: "saved" });
      setTimeout(() => setSaveStatus({ state: "idle" }), 1500);
    } catch (cause) {
      setSaveStatus({ state: "error", message: cause instanceof Error ? cause.message : "默认工作流保存失败" });
    } finally {
      setSavingDefaultWorkflow(false);
    }
  }, [bookId]);

  // 只提交真正改过的字段，并带上读取时的 revision；服务端发现别处改过就拒绝，不覆盖。
  const flushLayers = useCallback(async () => {
    const fields = [...dirtyLayerFieldsRef.current];
    if (fields.length === 0) return;
    dirtyLayerFieldsRef.current = new Set();
    const values = layersRef.current;
    const design: Partial<Record<EditableLayerField, string>> = {};
    if (fields.includes("authorIntent")) design.authorIntent = values.authorIntent;
    const revisions = Object.fromEntries(fields
      .filter((field) => layerRevisionsRef.current[field] !== undefined)
      .map((field) => [field, layerRevisionsRef.current[field]]));
    setSaveStatus({ state: "saving" });
    try {
      const response = await fetchJson<Record<string, unknown> | undefined>(`/api/books/${encodeURIComponent(bookId)}/writing-layers`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(Object.keys(design).length > 0 ? { bookDesign: design } : {}),
          revisions,
        }),
      });
      layerRevisionsRef.current = { ...layerRevisionsRef.current, ...readRevisions(response?.revisions) };
      setSaveStatus({ state: "saved" });
      setTimeout(() => setSaveStatus({ state: "idle" }), 1500);
    } catch (cause) {
      // 失败的字段仍算未保存，下次改动时一并重试；冲突时保留作者手上的内容，等作者决定重新载入。
      for (const field of fields) dirtyLayerFieldsRef.current.add(field);
      if ((cause as { code?: unknown } | null)?.code === "WRITING_LAYER_REVISION_CONFLICT") setLayerConflict(true);
      setSaveStatus({ state: "error", message: cause instanceof Error ? cause.message : "未知错误" });
    }
  }, [bookId]);
  const saveLayers = useDebounce(flushLayers, 1000);
  const updateLayers = useCallback((key: EditableLayerField, value: string) => {
    dirtyLayerFieldsRef.current.add(key);
    layersRef.current = { ...layersRef.current, [key]: value };
    setLayers(layersRef.current);
    void saveLayers();
  }, [saveLayers]);
  // 旧版迁移提示：作者点「知道了」后收起，服务端只改迁移记账，不动内容。
  const dismissNotice = useCallback(async (field: LayerNotice["field"]) => {
    const next = layersRef.current.notices.filter((notice) => notice.field !== field);
    layersRef.current = { ...layersRef.current, notices: next };
    setLayers(layersRef.current);
    try {
      await fetchJson(`/api/books/${encodeURIComponent(bookId)}/writing-layers/notices/${field}/dismiss`, { method: "POST" });
    } catch {
      // 收起失败只是下次打开还会再提示一次，不打断作者。
    }
  }, [bookId]);
  const reloadLayers = useCallback(() => {
    setLayerConflict(false);
    setSaveStatus({ state: "idle" });
    setLayersReloadToken((token) => token + 1);
  }, []);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center gap-3 border-b border-border px-4 py-2.5">
        <Button variant="ghost" size="sm" aria-label="返回" onClick={onBack} className="shrink-0"><ArrowLeft className="size-4" /></Button>
        <h1 className="text-sm font-semibold text-foreground">书籍设置</h1>
        <div role="tablist" aria-label="书籍设置分类" className="ml-2 flex items-center gap-1">
          {([
            ["basic", "基础与节奏"],
            ["skills", "技能与文风"],
          ] as const).map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              data-testid={`book-settings-tab-${tab}`}
              onClick={() => {
                if (tab === "skills") setOpenedSkills(true);
                setActiveTab(tab);
              }}
              className={`min-h-8 rounded-md px-2.5 text-xs font-medium transition-colors ${
                activeTab === tab
                  ? "bg-primary/10 text-primary font-semibold"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {saveStatus.state === "saving" && <span className="text-2xs text-muted-foreground">保存中...</span>}
          {saveStatus.state === "saved" && <span className="text-2xs text-success">已保存</span>}
          {saveStatus.state === "error" && (
            <span role="alert" data-testid="book-settings-save-error" className="text-xs text-destructive" title={saveStatus.message}>
              保存失败：{saveStatus.message}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              clearNewBookGuideCompleted(bookId);
              if (onOpenNewBookGuide) onOpenNewBookGuide();
              else onBack();
            }}
          >
            重新打开开书向导
          </Button>
        </div>
      </div>

      {openedSkills && (
        <div className="min-h-0 flex-1 overflow-y-auto" hidden={activeTab !== "skills"}>
          <div className="mx-auto flex min-h-full max-w-4xl flex-col">
            <SkillsAndStyleSidebarPanel
              bookId={bookId}
              embedded
              initialView={initialSection === "style" ? "style" : "writing-skills"}
              sectionFocusSeq={activeTab === "skills" && skillsAndStyle ? sectionFocusSeq : undefined}
            />
          </div>
        </div>
      )}
      {activeTab === "basic" && (
      <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-6 px-6 py-6">
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <section
          className="space-y-3"
          data-settings-section="basic"
          ref={(node) => { sectionRefs.current.basic = node; }}
        >
          <h2 className="text-sm font-semibold text-foreground">基本信息</h2>
          {configLoading ? <div className="flex justify-center py-6"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div> : configError ? (
            <div className="flex items-center gap-2 rounded-xl border border-border bg-card p-4"><AlertCircle className="size-4 text-destructive" /><span className="text-sm text-muted-foreground">{configError}</span></div>
          ) : config ? <div className="grid grid-cols-1 gap-4 rounded-xl border border-border bg-card p-5 sm:grid-cols-2">
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">书名<Input value={config.title} onChange={(event) => updateConfig("title", event.target.value)} placeholder="输入书名" /></label>
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">流派<Input value={config.genre} onChange={(event) => updateConfig("genre", event.target.value)} placeholder="如：都市、玄幻、科幻" /></label>
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">平台<Select value={config.platform} onValueChange={(value) => updateConfig("platform", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{PLATFORM_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent></Select></label>
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">语言<Select value={config.language} onValueChange={(value) => updateConfig("language", value)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{LANGUAGE_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent></Select></label>
          </div> : null}
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-foreground">写作参数</h2>
          {config && <div className="space-y-4 rounded-xl border border-border bg-card p-5">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">目标总章数<Input type="number" min={1} value={config.targetChapters ?? ""} onChange={(event) => updateConfig("targetChapters", event.target.value ? Number(event.target.value) : null)} /></label>
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">每章字数<Input
              type="number"
              min={MIN_CHAPTER_WORD_COUNT}
              step={500}
              value={chapterWordCountText}
              aria-invalid={!chapterWordCountCheck.ok || undefined}
              aria-describedby={!chapterWordCountCheck.ok ? "chapter-word-count-error" : undefined}
              data-testid="book-settings-chapter-word-count"
              onChange={(event) => updateChapterWordCount(event.target.value)}
            /></label>
            </div>
            {!chapterWordCountCheck.ok ? (
              <p id="chapter-word-count-error" className="flex items-start gap-1 text-xs text-destructive" data-testid="book-settings-chapter-word-count-error">
                <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                <span>{chapterWordCountCheck.explanation}</span>
              </p>
            ) : null}
            <label className="block space-y-1 text-xs text-muted-foreground">敏感词（每行一个）<Textarea value={config.customSensitiveWords} onChange={(event) => updateConfig("customSensitiveWords", event.target.value)} className="min-h-20" /></label>
            <div className="flex min-h-8 items-start justify-between gap-3 text-xs" data-testid="book-settings-strict-acceptance">
              <div className="min-w-0 space-y-0.5">
                <span id="strict-acceptance-label" className="font-medium text-foreground">严格验收</span>
                <p id="strict-acceptance-hint" className="text-muted-foreground">
                  {config.strictAcceptance
                    ? "已开启：新章正文触犯蓝图禁区、或仍有严重审计问题时不保存；蓝图必须写清小节拍、信息增量与价值翻转。"
                    : "关闭时只给修改建议，正文照常保存。工作流的落盘工序可以单独开关；本书从没设过这项时，工作流入库默认按严格验收处理。"}
                </p>
              </div>
              <Switch
                checked={config.strictAcceptance}
                onCheckedChange={(checked) => updateConfig("strictAcceptance", checked)}
                aria-label={config.strictAcceptance ? "关闭严格验收" : "开启严格验收"}
                className="mt-0.5"
              />
            </div>
            <div className="flex min-h-8 items-start justify-between gap-3 text-xs" data-testid="book-settings-block-unfulfilled">
              <div className="min-w-0 space-y-0.5">
                <span className="font-medium text-foreground">没写到也拦</span>
                <p className="text-muted-foreground">
                  {config.blockUnfulfilledBlueprint
                    ? "已开启：蓝图里定好要写的内容（每场结果、情绪转折、要交代的信息、章末钩子等）没写到，新章不保存，先补再交。"
                    : "关闭时没写到的内容只提醒补写，正文照常保存。工作流里的落盘工序可以单独开关，优先于这里。"}
                </p>
              </div>
              <Switch
                checked={config.blockUnfulfilledBlueprint}
                onCheckedChange={(checked) => updateConfig("blockUnfulfilledBlueprint", checked)}
                aria-label={config.blockUnfulfilledBlueprint ? "关闭没写到也拦" : "开启没写到也拦"}
                className="mt-0.5"
              />
            </div>
            <div className="flex min-h-8 items-start justify-between gap-3 text-xs" data-testid="book-settings-volume-goal-reminder">
              <div className="min-w-0 space-y-0.5">
                <span className="font-medium text-foreground">写前提示「本卷目标」</span>
                <p className="text-muted-foreground">
                  {config.volumeGoalReminder
                    ? "已开启：每章动笔前，把这一卷要达成的目标、主线节点和本章在卷里的位置放进写作资料最前面。"
                    : "关闭时不额外提示本卷目标。工作流里的写前工序可以单独开关，优先于这里。"}
                </p>
              </div>
              <Switch
                checked={config.volumeGoalReminder}
                onCheckedChange={(checked) => updateConfig("volumeGoalReminder", checked)}
                aria-label={config.volumeGoalReminder ? "关闭写前提示本卷目标" : "开启写前提示本卷目标"}
                className="mt-0.5"
              />
            </div>
            <div className="space-y-1.5 text-xs text-muted-foreground" data-testid="book-settings-default-workflow">
              <div className="flex items-center justify-between gap-2">
                <span className="whitespace-nowrap shrink-0">默认工作流</span>
                {onOpenWorkflows ? (
                  <Button type="button" variant="outline" size="xs" onClick={onOpenWorkflows}>编辑/管理工作流</Button>
                ) : null}
              </div>
              {workflowRecipes.length > 0 ? (
                <Select
                  value={defaultWorkflow?.recipeId ?? "__none__"}
                  disabled={savingDefaultWorkflow}
                  onValueChange={(value) => void handleDefaultWorkflowChange(value)}
                >
                  <SelectTrigger aria-label="默认工作流" className="w-full">
                    <SelectValue placeholder="未设置（写章时自己选）" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">未设置（写章时自己选）</SelectItem>
                    {workflowRecipes.map((recipe) => (
                      <SelectItem key={recipe.id} value={recipe.id}>{recipe.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-foreground">{defaultWorkflow?.name ?? "未设置（写章时自己选）"}</span>
                  {!onOpenWorkflows ? <span>在「套路 › 工作流」里修改</span> : null}
                </div>
              )}
              {defaultWorkflow?.notice ? <div className="text-warning">{defaultWorkflow.notice}</div> : null}
            </div>
          </div>}
        </section>
        </div>

        <section
          data-settings-section="pacing"
          ref={(node) => { sectionRefs.current.pacing = node; }}
        >
          <BookPacingSection key={bookId} bookId={bookId} />
        </section>

        <section
          className="space-y-3"
          data-settings-section="writing-layers"
          ref={(node) => { sectionRefs.current["writing-layers"] = node; }}
        >
          <h2 className="text-sm font-semibold text-foreground">长期创作意图</h2>
          {layerConflict && (
            <div role="alert" data-testid="writing-layers-conflict" className="flex items-start gap-2 rounded-lg border border-destructive/40 p-3 text-xs">
              <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
              <div className="space-y-2">
                <p className="text-foreground">这部分内容在你打开设置后被别处改过，刚才的改动没有保存，磁盘上的内容也没有被覆盖。</p>
                <p className="text-muted-foreground">先复制你的改动，再重新载入查看最新内容后合并进去。</p>
                <Button type="button" size="sm" variant="outline" onClick={reloadLayers}>重新载入最新内容</Button>
              </div>
            </div>
          )}
          {layers.notices.map((notice) => (
            <div key={notice.field} role="status" data-testid={`writing-layers-notice-${notice.field}`} className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <p className="text-foreground">{notice.message}</p>
              {notice.legacyText ? (
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-border bg-background p-2 font-sans text-foreground">{notice.legacyText}</pre>
              ) : null}
              <Button type="button" size="sm" variant="outline" onClick={() => void dismissNotice(notice.field)}>知道了</Button>
            </div>
          ))}
          <div className="rounded-xl border border-border bg-card p-5">
            <Textarea
              aria-label="作者意图"
              value={layers.authorIntent}
              onChange={(event) => updateLayers("authorIntent", event.target.value)}
              className="min-h-24"
              placeholder="本书全书主线、终局追求和不可动摇的核心承诺。"
            />
          </div>
        </section>

        {projectSettingsSlot != null && (
          <Accordion key={bookId} collapsible>
            <AccordionItem value="runtime-project">
              <AccordionTrigger className="motion-reduce:[&_svg]:transition-none">高级设置</AccordionTrigger>
              <AccordionContent className="flex flex-col gap-3">
                <h2 className="text-sm font-semibold text-foreground">书籍运行环境</h2>
                <p className="text-xs text-muted-foreground">工具、技能与权限只对本书生效，默认由 AI 管理，通常无需修改。</p>
                {projectSettingsSlot}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        )}
      </div>
      </div>
      )}
    </div>
  );
}
