import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  ExternalLink,
  Eye,
  Filter,
  LoaderCircle,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  TrendingUp,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { fetchJson } from "@/lib/api-client";
import {
  MARKET_LEXICON_API_PATH,
  MARKET_RANKS_CUSTOM_API_PATH,
  MARKET_RANKS_PROBE_API_PATH,
  MARKET_SAMPLE_PUBLIC_CHAPTERS_API_PATH,
  MARKET_SCAN_API_PATH,
  MARKET_SCAN_PREFS_API_PATH,
  buildMarketCustomRankApiPath,
} from "../backend-contract/api-paths";
import { notify } from "@/lib/notify";
import { useApi } from "@/hooks/use-api";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface RankConfig {
  readonly key: string;
  readonly name: string;
}

interface CustomRankConfig extends RankConfig {
  readonly platform: "qidian" | "fanqie";
  readonly url: string;
}

interface RankRegistryPayload {
  readonly qidian: RankConfig[];
  readonly fanqie: RankConfig[];
  readonly custom?: CustomRankConfig[];
}

interface RankRecord {
  readonly platform: "qidian" | "fanqie";
  readonly book_id: string;
  readonly rank_type: string;
  readonly category: string;
  readonly rank: number;
  readonly title: string;
  readonly author: string;
  readonly observed_at: string;
  readonly source_status: "ok" | "parse_fail" | "empty";
  readonly word_count?: number;
  readonly intro?: string;
  readonly source?: string;
}

interface BookSnapshot {
  readonly snapshot_id: string;
  readonly platform: "qidian" | "fanqie";
  readonly rank_type: string;
  readonly observed_at: string;
  readonly records: readonly RankRecord[];
}

interface AnalysisReport {
  readonly platform: string;
  readonly generated_at: string;
  readonly summary: {
    readonly total_books: number;
    readonly total_snapshots: number;
    readonly top_categories: readonly string[];
  };
  readonly markdown: string;
}

interface RankScanReport {
  readonly platform: "qidian" | "fanqie";
  readonly rankType: string;
  readonly source: string;
  readonly observedAt: string;
  readonly health: "ok" | "stale" | "parse_fail" | "empty";
  readonly bookCount: number;
  readonly reason: string;
}

interface SnapshotQuery {
  readonly snapshots: readonly BookSnapshot[];
  readonly latest?: readonly BookSnapshot[];
  readonly ranks?: readonly RankScanReport[];
  readonly analysis?: AnalysisReport;
}

interface MarketLexicon {
  readonly aliases: Readonly<Record<string, readonly string[]>>;
}

interface ServerScanPrefs {
  readonly platform?: "all" | "qidian" | "fanqie";
  readonly rankTypes?: readonly string[];
  readonly categories?: readonly string[];
  readonly limit?: number;
}

interface PublicChapterSample {
  readonly book_id: string;
  readonly chapter_id: string;
  readonly title: string;
  readonly chapter_word_count: number;
  readonly paragraph_count: number;
  readonly dialogue_ratio: number;
  readonly question_mark_count: number;
  readonly exclamation_mark_count: number;
  readonly system_word_hits: number;
  readonly conflict_word_hits: number;
  readonly golden_finger_hits: number;
  readonly structural_summary: string;
}

const PLATFORM_LABEL: Record<string, string> = {
  qidian: "起点",
  fanqie: "番茄",
  all: "起点 + 番茄",
};

const MARKET_SCAN_PREFS_KEY = "novelfork.market.scan-prefs";
const MARKET_SPLIT_RATIO_KEY = "novelfork.market.split-ratio";
const MAX_SCAN_LIMIT = 200;
const DEFAULT_SCAN_LIMIT = 20;
const GENRE_PRESETS = [
  "玄幻",
  "仙侠",
  "都市",
  "历史",
  "科幻",
  "游戏",
  "悬疑",
  "诸天",
  "无限",
  "现实",
  "武侠",
  "奇幻",
  "末世",
  "重生",
  "穿越",
] as const;

interface MarketScanPrefs {
  readonly platform: "all" | "qidian" | "fanqie";
  readonly rankKeys: string[];
  readonly categories: string[];
  readonly limit: number;
}

function clampLimit(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SCAN_LIMIT;
  return Math.min(MAX_SCAN_LIMIT, Math.max(1, Math.trunc(value)));
}

function pagesForLimit(limit: number): number {
  return Math.min(5, Math.max(1, Math.ceil(limit / 20)));
}

function expandMatchTerms(categories: readonly string[], lexicon?: MarketLexicon): string[] {
  const terms = new Set<string>();
  for (const item of categories) {
    const term = item.trim();
    if (!term) continue;
    terms.add(term);
    if (!lexicon) continue;
    const direct = lexicon.aliases[term];
    if (direct) for (const alias of direct) terms.add(alias);
    for (const [canonical, aliases] of Object.entries(lexicon.aliases)) {
      if (canonical === term || aliases.includes(term)) {
        terms.add(canonical);
        for (const alias of aliases) terms.add(alias);
      }
    }
  }
  return [...terms];
}

function recordMatchesCategories(
  category: string,
  categories: readonly string[],
  lexicon?: MarketLexicon,
): boolean {
  if (categories.length === 0) return true;
  const haystack = category.trim();
  if (!haystack) return false;
  return expandMatchTerms(categories, lexicon).some((item) => haystack.includes(item) || item.includes(haystack));
}

function bookUrl(platform: "qidian" | "fanqie", bookId: string): string | null {
  if (!bookId) return null;
  if (platform === "qidian") return `https://www.qidian.com/info/${bookId}`;
  if (platform === "fanqie") return `https://fanqienovel.com/page/${bookId}`;
  return null;
}

function loadLocalScanPrefs(): Partial<MarketScanPrefs> {
  try {
    const raw = globalThis.localStorage?.getItem(MARKET_SCAN_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<MarketScanPrefs>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveLocalScanPrefs(prefs: MarketScanPrefs): void {
  try {
    globalThis.localStorage?.setItem(MARKET_SCAN_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

function loadSplitRatio(): number {
  try {
    const raw = globalThis.localStorage?.getItem(MARKET_SPLIT_RATIO_KEY);
    if (raw) {
      const val = Number(raw);
      if (Number.isFinite(val) && val >= 30 && val <= 75) return val;
    }
  } catch {
    // ignore
  }
  return 60;
}

function saveSplitRatio(val: number): void {
  try {
    globalThis.localStorage?.setItem(MARKET_SPLIT_RATIO_KEY, String(val));
  } catch {
    // ignore
  }
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function defaultRankKeys(platform: "all" | "qidian" | "fanqie"): string[] {
  return platform === "fanqie" ? ["male_read"] : ["newbook"];
}

type DecoratedRankRecord = RankRecord & { readonly source: string };

const MarketRankSnapshotTable = memo(function MarketRankSnapshotTable({
  records,
  expandedIntros,
  searchQuery,
  onToggleIntro,
  onSampleChapters,
}: {
  readonly records: readonly DecoratedRankRecord[];
  readonly expandedIntros: Readonly<Record<string, boolean>>;
  readonly searchQuery: string;
  readonly onToggleIntro: (key: string) => void;
  readonly onSampleChapters: (record: RankRecord) => void;
}) {
  if (records.length === 0) {
    return (
      <Empty className="py-16">
        <EmptyHeader>
          <EmptyTitle className="text-sm">未找到匹配的书籍快照</EmptyTitle>
          <EmptyDescription className="text-xs">
            {searchQuery ? "可尝试清空搜索关键词或重置题材筛选" : "点右上角「扫一次并留存」，结果将缓存在本机。"}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="border-b border-[var(--nf-hairline)] hover:bg-transparent">
            <TableHead className="w-10 text-2xs font-medium text-muted-foreground">#</TableHead>
            <TableHead className="w-44 text-2xs font-medium text-muted-foreground">作品</TableHead>
            <TableHead className="w-24 text-2xs font-medium text-muted-foreground">作者</TableHead>
            <TableHead className="w-20 text-2xs font-medium text-muted-foreground">题材</TableHead>
            <TableHead className="text-2xs font-medium text-muted-foreground">简介</TableHead>
            <TableHead className="w-24 text-2xs font-medium text-muted-foreground">来源</TableHead>
            <TableHead className="w-16 text-right text-2xs font-medium text-muted-foreground">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((record) => {
            const rowKey = `${record.platform}-${record.rank_type}-${record.book_id}-${record.rank}`;
            const targetUrl = bookUrl(record.platform, record.book_id);
            const isExpanded = expandedIntros[rowKey] ?? false;
            const isTop3 = record.rank <= 3;

            return (
              <TableRow key={rowKey} className="group border-b border-[var(--nf-hairline)] transition-colors hover:bg-muted/25">
                <TableCell className={`font-mono text-xs tabular-nums ${isTop3 ? "font-semibold text-primary" : "text-muted-foreground"}`}>
                  {record.rank}
                </TableCell>
                <TableCell>
                  <div className="flex flex-col gap-0.5">
                    {targetUrl ? (
                      <a
                        href={targetUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex items-center gap-1 font-medium text-foreground transition-colors hover:text-primary hover:underline"
                      >
                        <span className="truncate">{record.title}</span>
                        <ExternalLink className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60" />
                      </a>
                    ) : (
                      <span className="font-medium text-foreground">{record.title}</span>
                    )}
                    {record.word_count ? (
                      <span className="text-2xs text-muted-foreground tabular-nums">
                        {record.word_count > 10000 ? `${(record.word_count / 10000).toFixed(1)}万字` : `${record.word_count}字`}
                      </span>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{record.author || "—"}</TableCell>
                <TableCell>
                  <span className="inline-flex items-center rounded-md bg-muted/60 px-1.5 py-0.5 text-2xs text-foreground/85">
                    {record.category || "未分类"}
                  </span>
                </TableCell>
                <TableCell className="text-xs">
                  {record.intro?.trim() ? (
                    <div
                      role="button"
                      tabIndex={0}
                      className="cursor-pointer select-text rounded-md px-1 py-0.5 transition-colors hover:bg-muted/40"
                      onClick={() => onToggleIntro(rowKey)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onToggleIntro(rowKey); }}
                    >
                      <p className={isExpanded ? "whitespace-pre-wrap leading-relaxed text-foreground/90" : "line-clamp-2 leading-snug text-muted-foreground"}>
                        {record.intro}
                      </p>
                      <div className="mt-0.5 inline-flex items-center gap-0.5 text-2xs text-primary/85">
                        {isExpanded ? (
                          <><span>收起</span><ChevronUp className="size-3" /></>
                        ) : (
                          <><span>展开完整简介</span><ChevronDown className="size-3" /></>
                        )}
                      </div>
                    </div>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-2xs text-muted-foreground">{record.source}</TableCell>
                <TableCell className="text-right">
                  {record.platform === "fanqie" ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="h-6 gap-1 px-1.5 text-2xs text-muted-foreground hover:text-foreground"
                      onClick={() => onSampleChapters(record)}
                    >
                      <Sparkles className="size-3 text-warning" />
                      采样
                    </Button>
                  ) : (
                    <span className="text-2xs text-muted-foreground">—</span>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
});

const MarketAnalysisPane = memo(function MarketAnalysisPane({
  markdown,
  totalBooks,
  totalSnapshots,
}: {
  readonly markdown: string;
  readonly totalBooks: number;
  readonly totalSnapshots: number;
}) {
  return (
    <div
      className="flex min-w-[280px] flex-1 flex-col overflow-auto bg-muted/10 px-5 py-4"
      data-testid="market-analysis-panel"
    >
      <div className="mb-3 flex items-center justify-between border-b border-[var(--nf-hairline)] pb-2.5">
        <div className="flex items-center gap-2">
          <BarChart3 className="size-4 text-primary" />
          <h2 className="text-sm font-semibold text-foreground">市场分析</h2>
        </div>
        <div className="flex items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
          <span>{totalBooks} 本书</span>
          <span>·</span>
          <span>{totalSnapshots} 份快照</span>
        </div>
      </div>

      {markdown ? (
        <div className="prose prose-sm dark:prose-invert max-w-none leading-relaxed prose-headings:font-semibold prose-h1:text-base prose-h1:mb-2 prose-h2:mt-4 prose-h2:mb-1.5 prose-h2:text-xs prose-p:text-xs prose-li:text-xs">
          <MarkdownRenderer content={markdown} />
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-center text-muted-foreground">
          <BarChart3 className="size-7 stroke-1 opacity-35" />
          <p className="text-xs">还没有分析数据，点右上角扫一次榜即可生成趋势报告。</p>
        </div>
      )}
    </div>
  );
});

export function MarketResearchPage() {
  const storedPrefs = useMemo(() => loadLocalScanPrefs(), []);
  const [platform, setPlatform] = useState<"all" | "qidian" | "fanqie">(storedPrefs.platform ?? "qidian");
  const ranksQuery = useApi<RankRegistryPayload>("/market/ranks");
  const snapshotsQuery = useApi<SnapshotQuery>("/market/snapshots?analyze=true");
  const prefsQuery = useApi<{ ok: boolean; prefs: ServerScanPrefs | null }>("/market/scan-prefs");
  const lexiconQuery = useApi<{ ok: boolean; lexicon: MarketLexicon }>("/market/lexicon");

  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanSummary, setScanSummary] = useState<string | null>(null);
  const [rankKeys, setRankKeys] = useState<string[]>(storedPrefs.rankKeys?.length ? storedPrefs.rankKeys : ["newbook"]);
  const [categories, setCategories] = useState<string[]>(storedPrefs.categories ?? []);
  const [limit, setLimit] = useState(clampLimit(storedPrefs.limit ?? DEFAULT_SCAN_LIMIT));
  const [customGenre, setCustomGenre] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedIntros, setExpandedIntros] = useState<Record<string, boolean>>({});

  // 拖动分栏宽度比（左侧百分比，30 - 75）
  const [splitRatio, setSplitRatio] = useState<number>(() => loadSplitRatio());
  const isDraggingSplitter = useRef(false);
  const splitterContainerRef = useRef<HTMLDivElement | null>(null);

  // 自定义榜单表单与探测
  const [rankForm, setRankForm] = useState({
    platform: "qidian" as "qidian" | "fanqie",
    key: "",
    name: "",
    url: "",
  });
  const [rankBusy, setRankBusy] = useState(false);
  const [rankError, setRankError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<{ ok: boolean; sampleBooks?: RankRecord[]; error?: string } | null>(null);
  const [probing, setProbing] = useState(false);

  // 词库状态
  const [lexiconCanonical, setLexiconCanonical] = useState("");
  const [lexiconAlias, setLexiconAlias] = useState("");
  const [lexiconBusy, setLexiconBusy] = useState(false);
  const [lexiconError, setLexiconError] = useState<string | null>(null);

  // 公开章节指标采样弹层
  const [sampleBookId, setSampleBookId] = useState<string | null>(null);
  const [sampleBookTitle, setSampleBookTitle] = useState("");
  const [samples, setSamples] = useState<PublicChapterSample[]>([]);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);

  const hydratedFromServer = useRef(false);
  const skipNextPrefsPut = useRef(true);

  const customRanks = ranksQuery.data?.custom ?? [];
  const lexicon = lexiconQuery.data?.lexicon;

  const rankOptions = useMemo(() => {
    const qidian = ranksQuery.data?.qidian ?? [];
    const fanqie = ranksQuery.data?.fanqie ?? [];
    const decorate = (builtin: RankConfig[], plat: "qidian" | "fanqie"): RankConfig[] => [
      ...builtin,
      ...customRanks
        .filter((rank) => rank.platform === plat)
        .map((rank) => ({ key: rank.key, name: `${rank.name}（自定义）` })),
    ];
    if (platform === "qidian") return decorate(qidian, "qidian");
    if (platform === "fanqie") return decorate(fanqie, "fanqie");
    return [...decorate(qidian, "qidian"), ...decorate(fanqie, "fanqie")];
  }, [customRanks, platform, ranksQuery.data]);

  const ranks = snapshotsQuery.data?.ranks ?? [];
  const latestSnapshots = snapshotsQuery.data?.latest ?? [];
  const healthByKey = useMemo(() => {
    const map = new Map<string, RankScanReport>();
    for (const rank of ranks) map.set(`${rank.platform}-${rank.rankType}`, rank);
    return map;
  }, [ranks]);

  const snapshotCategories = useMemo(() => {
    const seen = new Set<string>();
    for (const snapshot of latestSnapshots) {
      for (const record of snapshot.records) {
        const category = record.category.trim();
        if (category) seen.add(category);
      }
    }
    return [...seen].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [latestSnapshots]);

  const genreOptions = useMemo(() => {
    const seen = new Set<string>([
      ...GENRE_PRESETS,
      ...Object.keys(lexicon?.aliases ?? {}),
      ...snapshotCategories,
      ...categories,
    ]);
    return [...seen];
  }, [categories, lexicon, snapshotCategories]);

  const latestRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return latestSnapshots
      .filter((snapshot) => {
        const health = healthByKey.get(`${snapshot.platform}-${snapshot.rank_type}`)?.health;
        if (!health) {
          return snapshot.records.some((record) => record.source_status === "ok" && record.book_id);
        }
        return health === "ok";
      })
      .flatMap((snapshot) => {
        const source = healthByKey.get(`${snapshot.platform}-${snapshot.rank_type}`)?.source
          ?? `${PLATFORM_LABEL[snapshot.platform] ?? snapshot.platform} · ${snapshot.rank_type}`;
        return snapshot.records
          .filter((record) => record.source_status === "ok" && record.book_id)
          .filter((record) => recordMatchesCategories(record.category, categories, lexicon))
          .filter((record) => {
            if (!q) return true;
            return (
              record.title.toLowerCase().includes(q)
              || record.author.toLowerCase().includes(q)
              || (record.intro?.toLowerCase().includes(q) ?? false)
              || record.category.toLowerCase().includes(q)
            );
          })
          .map((record) => ({ ...record, source }));
      })
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit);
  }, [categories, healthByKey, latestSnapshots, lexicon, limit, searchQuery]);

  const failedRanks = ranks.filter((rank) => rank.health !== "ok");
  const lexiconEntries = useMemo(() => (
    Object.entries(lexicon?.aliases ?? {}).sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
  ), [lexicon]);

  // 从服务端同步偏好
  useEffect(() => {
    const prefs = prefsQuery.data?.prefs;
    if (!prefs || hydratedFromServer.current) return;
    hydratedFromServer.current = true;
    skipNextPrefsPut.current = true;
    if (prefs.platform) setPlatform(prefs.platform);
    if (prefs.rankTypes?.length) setRankKeys([...prefs.rankTypes]);
    if (prefs.categories) setCategories([...prefs.categories]);
    if (typeof prefs.limit === "number") setLimit(clampLimit(prefs.limit));
  }, [prefsQuery.data]);

  // 本地持久化与服务端防抖更新
  useEffect(() => {
    saveLocalScanPrefs({ platform, rankKeys, categories, limit });
  }, [categories, limit, platform, rankKeys]);

  useEffect(() => {
    if (skipNextPrefsPut.current) {
      skipNextPrefsPut.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchJson(MARKET_SCAN_PREFS_API_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          rankTypes: rankKeys,
          categories,
          limit,
        }),
      }).catch(() => undefined);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [categories, limit, platform, rankKeys]);

  // 拖动分栏宽度控制（rAF 合帧 + 仅松手时落盘 localStorage）
  const splitterRafRef = useRef<number | null>(null);
  const latestRatioRef = useRef(splitRatio);
  latestRatioRef.current = splitRatio;

  const handleSplitterMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingSplitter.current = true;
    const container = splitterContainerRef.current;
    if (!container) return;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingSplitter.current) return;
      const clientX = moveEvent.clientX;
      if (splitterRafRef.current !== null) return;
      splitterRafRef.current = window.requestAnimationFrame(() => {
        splitterRafRef.current = null;
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const newLeftPct = Math.round(((clientX - rect.left) / rect.width) * 100);
        const clamped = Math.min(75, Math.max(30, newLeftPct));
        latestRatioRef.current = clamped;
        setSplitRatio(clamped);
      });
    };

    const onMouseUp = () => {
      isDraggingSplitter.current = false;
      if (splitterRafRef.current !== null) {
        window.cancelAnimationFrame(splitterRafRef.current);
        splitterRafRef.current = null;
      }
      saveSplitRatio(latestRatioRef.current);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }, []);

  function toggleCategory(category: string) {
    setCategories((current) => (
      current.includes(category)
        ? current.filter((item) => item !== category)
        : [...current, category]
    ));
  }

  function selectAllCategories() {
    setCategories([...genreOptions]);
  }

  function clearAllCategories() {
    setCategories([]);
  }

  function invertCategories() {
    setCategories((current) => genreOptions.filter((g) => !current.includes(g)));
  }

  function addCustomGenre() {
    const value = customGenre.trim();
    if (!value) return;
    setCategories((current) => current.includes(value) ? current : [...current, value]);
    setCustomGenre("");
  }

  const toggleIntro = useCallback((key: string) => {
    setExpandedIntros((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  async function scanNow() {
    setScanning(true);
    setScanError(null);
    setScanSummary(null);
    try {
      const result = await fetchJson<{ ok: boolean; summary?: string; error?: string }>(MARKET_SCAN_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          rankTypes: rankKeys.slice(0, 2),
          maxPages: pagesForLimit(limit),
          categories: categories.length > 0 ? categories : undefined,
          limit,
        }),
      });
      if (result.ok === false) {
        setScanError(result.summary ?? result.error ?? "这次没有扫到有效榜。");
      } else {
        setScanSummary(result.summary ?? "扫榜完成，已写入本机快照。");
      }
      await snapshotsQuery.refetch();
    } catch (error) {
      setScanError(errorText(error));
    } finally {
      setScanning(false);
    }
  }

  async function probeCustomRank() {
    if (!rankForm.url.trim()) {
      setRankError("请先输入榜单 URL 再探测");
      return;
    }
    setProbing(true);
    setProbeResult(null);
    setRankError(null);
    try {
      const res = await fetchJson<{ ok: boolean; sampleBooks?: RankRecord[]; error?: string }>(MARKET_RANKS_PROBE_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: rankForm.platform,
          url: rankForm.url.trim(),
        }),
      });
      setProbeResult(res);
      if (res.ok) {
        notify.success("探测成功", { description: `已解析出前 ${res.sampleBooks?.length ?? 0} 本书` });
      } else {
        notify.warning("探测未通过", { description: res.error });
      }
    } catch (error) {
      setRankError(errorText(error));
    } finally {
      setProbing(false);
    }
  }

  async function addCustomRank() {
    setRankBusy(true);
    setRankError(null);
    try {
      await fetchJson(MARKET_RANKS_CUSTOM_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: rankForm.platform,
          key: rankForm.key.trim(),
          name: rankForm.name.trim(),
          url: rankForm.url.trim(),
        }),
      });
      setRankForm({ platform: rankForm.platform, key: "", name: "", url: "" });
      setProbeResult(null);
      notify.success("自定义榜已保存");
      await ranksQuery.refetch();
    } catch (error) {
      setRankError(errorText(error));
    } finally {
      setRankBusy(false);
    }
  }

  async function removeCustomRank(key: string) {
    setRankBusy(true);
    setRankError(null);
    try {
      await fetchJson(buildMarketCustomRankApiPath(key), { method: "DELETE" });
      setRankKeys((current) => current.filter((item) => item !== key));
      notify.success("已删除自定义榜");
      await ranksQuery.refetch();
    } catch (error) {
      setRankError(errorText(error));
    } finally {
      setRankBusy(false);
    }
  }

  async function persistLexicon(next: Record<string, string[]>) {
    setLexiconBusy(true);
    setLexiconError(null);
    try {
      await fetchJson(MARKET_LEXICON_API_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aliases: next }),
      });
      await lexiconQuery.refetch();
    } catch (error) {
      setLexiconError(errorText(error));
    } finally {
      setLexiconBusy(false);
    }
  }

  async function addLexiconAlias() {
    const canonical = lexiconCanonical.trim();
    const alias = lexiconAlias.trim();
    if (!canonical || !alias) return;
    const next: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(lexicon?.aliases ?? {})) next[key] = [...values];
    next[canonical] = [...new Set([...(next[canonical] ?? [canonical]), alias])];
    setLexiconAlias("");
    await persistLexicon(next);
  }

  async function removeLexiconAlias(canonical: string, alias: string) {
    const next: Record<string, string[]> = {};
    for (const [key, values] of Object.entries(lexicon?.aliases ?? {})) {
      next[key] = key === canonical ? values.filter((item) => item !== alias) : [...values];
    }
    await persistLexicon(next);
  }

  const sampleChapters = useCallback(async (record: RankRecord) => {
    setSampleBookId(record.book_id);
    setSampleBookTitle(record.title);
    setSampling(true);
    setSampleError(null);
    setSamples([]);
    try {
      const res = await fetchJson<{ ok: boolean; samples: PublicChapterSample[]; error?: string }>(MARKET_SAMPLE_PUBLIC_CHAPTERS_API_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fanqieBookId: record.book_id, maxChapters: 3 }),
      });
      if (res.ok) {
        setSamples(res.samples ?? []);
        notify.success(`《${record.title}》采样完成`, { description: `已提取 ${res.samples.length} 章黄金节奏指标` });
      } else {
        setSampleError(res.error || "采样失败");
      }
    } catch (error) {
      setSampleError(errorText(error));
    } finally {
      setSampling(false);
    }
  }, []);

  const handleSampleChapters = useCallback((record: RankRecord) => {
    void sampleChapters(record);
  }, [sampleChapters]);

  const analysis = snapshotsQuery.data?.analysis;

  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-auto bg-card" data-testid="market-research-page">
      <div className="mx-auto flex w-full max-w-[1680px] flex-1 flex-col gap-4 px-5 py-4 sm:px-6">
        {/* 顶栏与紧凑扫榜控制带（首屏直接展现下方榜单与报告主舞台） */}
        <header className="space-y-3 border-b border-[var(--nf-hairline)] pb-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h1 className="nf-display flex items-center gap-2 text-lg font-semibold tracking-tight text-foreground">
                <TrendingUp className="size-4 text-primary" />
                市场风向
              </h1>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {analysis?.summary.total_books ?? 0} 本书 · {analysis?.summary.total_snapshots ?? 0} 份本机快照
                {latestRecords[0] ? ` · 最近观察 ${latestRecords[0].observed_at}` : ""}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* 平台分段胶囊 */}
              <div className="inline-flex rounded-lg bg-muted/60 p-0.5 text-xs" role="group" aria-label="目标平台">
                {(["qidian", "fanqie", "all"] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={platform === item}
                    onClick={() => {
                      setPlatform(item);
                      setRankKeys(defaultRankKeys(item));
                    }}
                    className={`h-7 rounded-md px-2.5 font-medium transition-colors ${
                      platform === item ? "bg-card text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {PLATFORM_LABEL[item]}
                  </button>
                ))}
              </div>

              {/* 保留本数紧凑控制 */}
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--nf-hairline)] bg-muted/20 px-2 py-0.5 text-xs">
                <label htmlFor="market-scan-limit" className="shrink-0 text-2xs text-muted-foreground">每榜</label>
                <Input
                  id="market-scan-limit"
                  aria-label="每个榜保留多少本"
                  type="number"
                  min={1}
                  max={MAX_SCAN_LIMIT}
                  value={limit}
                  onChange={(event) => setLimit(clampLimit(Number(event.target.value)))}
                  className="h-6 w-14 border-0 bg-transparent px-1 text-center text-xs tabular-nums shadow-none focus-visible:ring-0"
                />
                <span className="h-3.5 w-px bg-[var(--nf-hairline)]" aria-hidden />
                <div className="hidden items-center gap-0.5 sm:flex">
                  {[10, 20, 50, 100, 200].map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => setLimit(num)}
                      className={`h-6 rounded px-1.5 text-2xs tabular-nums transition-colors ${
                        limit === num ? "bg-primary/12 font-medium text-primary" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      {num} 本
                    </button>
                  ))}
                </div>
              </div>

              <Button size="sm" className="h-8 gap-1.5 px-3 text-xs" onClick={() => void scanNow()} disabled={scanning}>
                {scanning ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
                {scanning ? "正在扫榜…" : "扫一次并留存"}
              </Button>
            </div>
          </div>

          {/* 榜单与题材筛选紧凑条 */}
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-2xs font-medium text-muted-foreground">榜单（至多 2 个）</span>
              {rankOptions.map((rank) => {
                const active = rankKeys.includes(rank.key);
                return (
                  <button
                    key={rank.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setRankKeys((current) => {
                        if (current.includes(rank.key)) return current.filter((key) => key !== rank.key);
                        return [...current, rank.key].slice(-2);
                      });
                    }}
                    className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors ${
                      active
                        ? "bg-primary/12 text-primary"
                        : "bg-muted/45 text-muted-foreground hover:bg-muted/75 hover:text-foreground"
                    }`}
                  >
                    {active ? <Check className="size-3" /> : null}
                    {rank.name}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-0.5 text-2xs font-medium text-muted-foreground">
                  关注题材（已选中 {categories.length} 个）
                </span>
                <div className="flex flex-wrap items-center gap-1" data-testid="market-genre-options">
                  {genreOptions.map((genre) => {
                    const active = categories.includes(genre);
                    return (
                      <Button
                        key={genre}
                        size="xs"
                        variant={active ? "secondary" : "ghost"}
                        aria-pressed={active}
                        className={`h-6 rounded-md px-2 text-2xs ${
                          active ? "bg-primary/12 text-primary hover:bg-primary/18" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        }`}
                        onClick={() => toggleCategory(genre)}
                      >
                        {active ? <Check className="mr-0.5 size-3" /> : null}
                        {genre}
                      </Button>
                    );
                  })}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <Button type="button" size="xs" variant="ghost" className="h-6 px-1.5 text-2xs text-muted-foreground" onClick={selectAllCategories}>全选</Button>
                <Button type="button" size="xs" variant="ghost" className="h-6 px-1.5 text-2xs text-muted-foreground" onClick={clearAllCategories}>清空</Button>
                <Button type="button" size="xs" variant="ghost" className="h-6 px-1.5 text-2xs text-muted-foreground" onClick={invertCategories}>反选</Button>
                <span className="mx-0.5 h-3.5 w-px bg-[var(--nf-hairline)]" aria-hidden />
                <Input
                  aria-label="自定义题材"
                  value={customGenre}
                  placeholder="自定义题材…"
                  className="h-6 w-28 rounded-md border-[var(--nf-hairline)] bg-muted/20 px-2 text-2xs"
                  onChange={(event) => setCustomGenre(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addCustomGenre();
                    }
                  }}
                />
                <Button type="button" size="xs" variant="ghost" className="h-6 gap-0.5 px-1.5 text-2xs" onClick={addCustomGenre}>
                  <Plus className="size-3" />
                  添加
                </Button>
              </div>
            </div>
          </div>

          {scanSummary ? (
            <Alert className="border-success/30 bg-success/5 py-2" data-testid="market-scan-summary">
              <AlertTitle className="text-xs">扫榜已完成</AlertTitle>
              <AlertDescription className="text-xs">{scanSummary}</AlertDescription>
            </Alert>
          ) : null}
          {scanError ? (
            <Alert className="border-destructive/35 bg-destructive/5 py-2" data-testid="market-scan-error">
              <AlertTitle className="text-xs">扫榜出现问题</AlertTitle>
              <AlertDescription className="text-xs">{scanError}</AlertDescription>
            </Alert>
          ) : null}
          {failedRanks.length > 0 ? (
            <Alert className="border-warning/30 bg-warning/5 py-2" data-testid="market-rank-health">
              <AlertTitle className="text-xs">来源与时效状态</AlertTitle>
              <AlertDescription className="text-2xs">
                <ul className="mt-0.5 flex flex-wrap gap-x-4 gap-y-0.5">
                  {failedRanks.map((rank) => (
                    <li key={`${rank.platform}-${rank.rankType}`}>· {rank.reason}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
        </header>

        {/* 核心主舞台：可拖拽双栏（左侧高密度榜单快照 vs 右侧深度分析阅读） */}
        <div
          ref={splitterContainerRef}
          className="relative flex min-h-[540px] w-full items-stretch overflow-hidden rounded-xl border border-[var(--nf-hairline)] bg-card"
          data-testid="market-splitter-container"
        >
          {/* 左栏：快照书单 */}
          <div
            className="flex min-w-[300px] flex-col overflow-auto px-4 py-3.5"
            style={{ width: `${splitRatio}%` }}
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h2 className="text-sm font-semibold text-foreground">最新公开榜单快照</h2>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  共 {latestRecords.length} 本{latestRecords[0] ? ` · ${latestRecords[0].observed_at}` : ""}
                </span>
              </div>
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-7 rounded-md border-[var(--nf-hairline)] bg-muted/25 pl-8 text-xs focus:bg-card"
                  placeholder="搜书名 / 作者 / 简介…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            </div>

            <MarketRankSnapshotTable
              records={latestRecords}
              expandedIntros={expandedIntros}
              searchQuery={searchQuery}
              onToggleIntro={toggleIntro}
              onSampleChapters={handleSampleChapters}
            />
          </div>

          {/* 精致细线分割手柄 */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-valuenow={splitRatio}
            tabIndex={0}
            aria-label="左右拖动调整宽度，双击重置为 60:40"
            className="group relative flex w-1.5 cursor-col-resize select-none items-center justify-center transition-colors hover:bg-primary/15 active:bg-primary/25"
            onMouseDown={handleSplitterMouseDown}
            onDoubleClick={() => {
              setSplitRatio(60);
              latestRatioRef.current = 60;
              saveSplitRatio(60);
            }}
          >
            <div className="h-full w-px bg-[var(--nf-hairline)] transition-colors group-hover:bg-primary" />
          </div>

          {/* 右栏：Markdown 深度市场分析 */}
          <MarketAnalysisPane
            markdown={analysis?.markdown ?? ""}
            totalBooks={analysis?.summary.total_books ?? 0}
            totalSnapshots={analysis?.summary.total_snapshots ?? 0}
          />
        </div>

        {/* 快速采样结果面板（番茄前 3 章结构指标） */}
        {sampleBookId ? (
          <section className="shrink-0 rounded-xl border border-primary/30 bg-card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-foreground">《{sampleBookTitle}》公开前 3 章结构采样</h3>
                <p className="text-2xs text-muted-foreground">对话比例、问叹句、金手指与冲突词命中</p>
              </div>
              <Button size="xs" variant="ghost" onClick={() => setSampleBookId(null)}>关闭</Button>
            </div>
            {sampling ? (
              <div className="flex items-center justify-center p-6 text-xs text-muted-foreground">
                <LoaderCircle className="mr-2 size-4 animate-spin" />
                正在采样公开免费前 3 章结构指标，请稍候…
              </div>
            ) : sampleError ? (
              <Alert className="border-destructive/35 bg-destructive/5"><AlertTitle>采样失败</AlertTitle><AlertDescription>{sampleError}</AlertDescription></Alert>
            ) : samples.length === 0 ? (
              <p className="text-xs text-muted-foreground">未提取到章节采样数据</p>
            ) : (
              <div className="grid gap-3 md:grid-cols-3">
                {samples.map((s, idx) => (
                  <div key={s.chapter_id || idx} className="rounded-xl border border-[var(--nf-hairline)] bg-muted/15 p-3 text-xs">
                    <p className="font-semibold text-foreground">第 {idx + 1} 章：{s.title}</p>
                    <div className="mt-2 space-y-1 text-muted-foreground tabular-nums">
                      <div>字数：{s.chapter_word_count} 字 · 段落：{s.paragraph_count}</div>
                      <div>对话比：{(s.dialogue_ratio * 100).toFixed(1)}%</div>
                      <div>问叹句：问号 {s.question_mark_count} / 感叹号 {s.exclamation_mark_count}</div>
                      <div>金手指命中：{s.golden_finger_hits} 次 · 冲突词：{s.conflict_word_hits} 次</div>
                      {s.structural_summary ? (
                        <p className="mt-2 rounded-md bg-card p-2 text-xs leading-relaxed text-foreground">
                          {s.structural_summary}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : null}

        {/* 底部双列数据源与词库管理（主舞台之后，首屏专注看榜与趋势，向下即管数据源） */}
        <div className="grid gap-4 pb-2 xl:grid-cols-2">
          {/* 自定义榜单 */}
          <section className="flex flex-col gap-3 rounded-xl border border-[var(--nf-hairline)] bg-muted/15 p-4" data-testid="market-rank-manager">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-foreground">自定义榜单</h2>
                <p className="mt-0.5 text-2xs text-muted-foreground">添加起点或番茄的榜单链接，保存前可先「探测链接」核验。</p>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {(ranksQuery.data?.qidian ?? []).map((rank) => (
                  <Badge key={`qidian-${rank.key}`} variant="outline" className="border-[var(--nf-hairline)] text-2xs font-normal">起点 · {rank.name}</Badge>
                ))}
                {(ranksQuery.data?.fanqie ?? []).map((rank) => (
                  <Badge key={`fanqie-${rank.key}`} variant="outline" className="border-[var(--nf-hairline)] text-2xs font-normal">番茄 · {rank.name}</Badge>
                ))}
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-[112px_1fr_1fr]" data-testid="market-custom-rank-form">
              <select
                aria-label="自定义榜平台"
                className="h-8 rounded-md border border-[var(--nf-hairline)] bg-card px-2 text-xs outline-none focus:border-primary"
                value={rankForm.platform}
                onChange={(event) => {
                  const next = event.target.value as "qidian" | "fanqie";
                  setRankForm((current) => ({ ...current, platform: next }));
                }}
              >
                <option value="qidian">起点</option>
                <option value="fanqie">番茄</option>
              </select>
              <Input
                aria-label="自定义榜 key"
                placeholder="key（字母/数字/下划线）"
                className="h-8 border-[var(--nf-hairline)] bg-card text-xs"
                value={rankForm.key}
                onChange={(event) => {
                  const key = event.target.value;
                  setRankForm((current) => ({ ...current, key }));
                }}
              />
              <Input
                aria-label="自定义榜名称"
                placeholder="榜单显示名"
                className="h-8 border-[var(--nf-hairline)] bg-card text-xs"
                value={rankForm.name}
                onChange={(event) => {
                  const name = event.target.value;
                  setRankForm((current) => ({ ...current, name }));
                }}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="自定义榜 URL"
                placeholder="https://www.qidian.com/rank/..."
                className="h-8 min-w-[200px] flex-1 border-[var(--nf-hairline)] bg-card text-xs"
                value={rankForm.url}
                onChange={(event) => {
                  const url = event.target.value;
                  setRankForm((current) => ({ ...current, url }));
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 border-[var(--nf-hairline)] bg-card text-xs"
                disabled={probing || !rankForm.url.trim()}
                onClick={() => void probeCustomRank()}
              >
                {probing ? <LoaderCircle className="mr-1 size-3.5 animate-spin" /> : <Eye className="mr-1 size-3.5" />}
                探测链接
              </Button>
              <Button type="button" size="sm" className="h-8 text-xs" disabled={rankBusy} onClick={() => void addCustomRank()}>
                <Plus className="mr-1 size-3.5" />
                添加榜
              </Button>
            </div>

            {probeResult ? (
              <div className="rounded-lg border border-[var(--nf-hairline)] bg-card p-3 text-xs">
                <div className="flex items-center justify-between font-medium">
                  <span>探测结果：{probeResult.ok ? "解析成功" : "解析未命中"}</span>
                  {probeResult.error ? <span className="text-destructive">{probeResult.error}</span> : null}
                </div>
                {probeResult.sampleBooks && probeResult.sampleBooks.length > 0 ? (
                  <ul className="mt-2 space-y-1">
                    {probeResult.sampleBooks.map((b, i) => (
                      <li key={b.book_id || i} className="text-muted-foreground">
                        第 {i + 1} 本：《{b.title}》· 作者：{b.author || "未知"} · 题材：{b.category || "未分类"}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {rankError ? <Alert className="border-destructive/35 bg-destructive/5"><AlertTitle>榜单操作失败</AlertTitle><AlertDescription>{rankError}</AlertDescription></Alert> : null}

            {customRanks.length === 0 ? (
              <p className="text-2xs text-muted-foreground">当前还没有自定义榜。添加并通过探测后，可直接在上方勾选抓取。</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--nf-hairline)] bg-card">
                <Table>
                  <TableHeader>
                    <TableRow className="border-b border-[var(--nf-hairline)] hover:bg-transparent">
                      <TableHead className="text-2xs">平台</TableHead>
                      <TableHead className="text-2xs">key</TableHead>
                      <TableHead className="text-2xs">名称</TableHead>
                      <TableHead className="text-2xs">抓取 URL</TableHead>
                      <TableHead className="w-12" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {customRanks.map((rank) => (
                      <TableRow key={rank.key} className="border-b border-[var(--nf-hairline)] last:border-b-0">
                        <TableCell><Badge variant="outline" className="border-[var(--nf-hairline)] text-2xs">{PLATFORM_LABEL[rank.platform]}</Badge></TableCell>
                        <TableCell className="font-mono text-2xs">{rank.key}</TableCell>
                        <TableCell className="text-xs font-medium">{rank.name}</TableCell>
                        <TableCell className="max-w-[200px] truncate text-2xs text-muted-foreground">{rank.url}</TableCell>
                        <TableCell>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={rankBusy}
                            aria-label={`删除自定义榜 ${rank.name}`}
                            onClick={() => void removeCustomRank(rank.key)}
                          >
                            <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>

          {/* 题材词库 */}
          <section className="flex flex-col gap-3 rounded-xl border border-[var(--nf-hairline)] bg-muted/15 p-4" data-testid="market-lexicon-manager">
            <div>
              <h2 className="text-sm font-semibold text-foreground">题材别名</h2>
              <p className="mt-0.5 text-2xs text-muted-foreground">给题材加别名，不同平台叫法不同时也能归并统计。</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="词库标准类目"
                placeholder="标准类目（如 诸天）"
                className="h-8 min-w-[140px] flex-1 border-[var(--nf-hairline)] bg-card text-xs"
                value={lexiconCanonical}
                onChange={(event) => setLexiconCanonical(event.target.value)}
              />
              <Input
                aria-label="词库别名"
                placeholder="新增别名（如 无限流）"
                className="h-8 min-w-[140px] flex-1 border-[var(--nf-hairline)] bg-card text-xs"
                value={lexiconAlias}
                onChange={(event) => setLexiconAlias(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void addLexiconAlias();
                  }
                }}
              />
              <Button type="button" size="sm" variant="outline" className="h-8 border-[var(--nf-hairline)] bg-card text-xs" disabled={lexiconBusy} onClick={() => void addLexiconAlias()}>
                <Plus className="mr-1 size-3.5" />
                添加别名
              </Button>
            </div>

            {lexiconError ? <Alert className="border-destructive/35 bg-destructive/5"><AlertTitle>词库未保存</AlertTitle><AlertDescription>{lexiconError}</AlertDescription></Alert> : null}

            <div className="flex flex-col gap-2">
              {lexiconEntries.map(([canonical, aliases]) => (
                <div key={canonical} className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" className="text-2xs font-medium">{canonical}</Badge>
                  {aliases.filter((alias) => alias !== canonical).map((alias) => (
                    <span
                      key={`${canonical}-${alias}`}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--nf-hairline)] bg-card py-0.5 pl-2 pr-1 text-2xs text-foreground/85"
                    >
                      {alias}
                      <button
                        type="button"
                        disabled={lexiconBusy}
                        aria-label={`删除别名 ${alias}`}
                        className="rounded p-0.5 hover:bg-muted"
                        onClick={() => void removeLexiconAlias(canonical, alias)}
                      >
                        <Trash2 className="size-2.5 text-muted-foreground hover:text-destructive" />
                      </button>
                    </span>
                  ))}
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
