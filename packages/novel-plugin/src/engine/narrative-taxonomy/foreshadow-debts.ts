/**
     * 伏笔债务算法与定义（独立领域纯函数）。
     *
     * 从 UI 组件中剥离，成为全书叙事结构聚合读模型的一级产物。
     * 组件只负责渲染，计算逻辑与判定口径统一在此收口。
     */

    import { parseChapterRange, type ChapterRange } from "../narrative-memory/foreshadow-ledger.js";
    import { DEFAULT_PACING_PROFILE, pacingChapters, resolvePacingProfile } from "../pacing-profile/profile.js";
    import type { PacingProfile } from "../pacing-profile/types.js";
    import { resolveForeshadowPhase } from "./foreshadow-states.js";

    export type ForeshadowDebtStatus = "planted" | "triggered" | "paid_off" | "unknown";
    export type ForeshadowDebtUrgency = "ok" | "watch" | "overdue";

    export interface ForeshadowDebt {
      readonly id: string;
      readonly title: string;
      readonly entryId: string;
      readonly plantedChapter?: number;
      readonly payoffChapter?: number;
      readonly status: ForeshadowDebtStatus;
      /** 已悬置章数（仅未回收且有埋设章时给出）。 */
      readonly chaptersPending?: number;
      /** 约定回收区间（有则按它判定 urgency）。 */
      readonly targetRange?: ChapterRange;
      readonly urgency: ForeshadowDebtUrgency;
      /** 给作者看的一句话理由。 */
      readonly reason: string;
    }

    export interface ForeshadowJingweiEntryLike {
      readonly id: string;
      readonly title?: string;
      readonly fields?: Record<string, unknown> | null;
      readonly lifecycle?: string;
      readonly status?: string;
      readonly relatedChapterNumbers?: readonly unknown[];
    }

    /**
     * 伏笔债务阈值：没有约定回收章的伏笔，悬置达到 watchChapters 进入「临近」，达到 overdueChapters 判「超期」。
     * 约定了回收章（fields.targetRange / targetChapter）的伏笔按自己的窗口判定：
     * 回收起点前 dueWindowChapters 章进入「临近」，过了回收区间终点判「超期」。
     * 数值来自节奏档案（foreshadowWatchWords / foreshadowOverdueWords / foreshadowDueWindowWords 按每章字数换算），
     * 作者覆写存于 book.json 的 pacingOverrides（旧字段 foreshadowDebtThresholds 仍兼容）。
     */
    export interface ForeshadowDebtThresholds {
      readonly watchChapters: number;
      readonly overdueChapters: number;
      /** 约定回收章前多少章进入「临近」；缺省按节奏档案规则默认。 */
      readonly dueWindowChapters?: number;
    }

    /** 从节奏档案换算伏笔债务阈值（保证 overdue > watch，避免跳过临近直接超期）。 */
    export function foreshadowDebtThresholdsFromProfile(profile?: PacingProfile): ForeshadowDebtThresholds {
      const watchChapters = pacingChapters(profile, "foreshadowWatchWords");
      const overdueChapters = Math.max(watchChapters + 1, pacingChapters(profile, "foreshadowOverdueWords"));
      return { watchChapters, overdueChapters, dueWindowChapters: pacingChapters(profile, "foreshadowDueWindowWords") };
    }

    /**
     * 旧字段 foreshadowDebtThresholds 整组校验（watch 必须小于 overdue）；不合法时整组忽略，不让坏配置关掉提醒。
     * 同步路径与 loadForeshadowDebtThresholds（foreshadow-debts-load.ts）共用。
     */
    export function sanitizeLegacyForeshadowThresholds(bookConfig: object | null | undefined): Record<string, unknown> {
      const raw = (bookConfig ?? {}) as Record<string, unknown>;
      const legacy = raw.foreshadowDebtThresholds;
      return legacy !== undefined && !checkForeshadowDebtThresholds(legacy).ok
        ? { ...raw, foreshadowDebtThresholds: undefined }
        : raw;
    }

    /**
     * 直接从 book.json 对象换算伏笔债务阈值（同步、无 IO）：pacingOverrides > 旧字段 foreshadowDebtThresholds > 规则默认，
     * 并按本书每章字数换算章数。跳过写作法锚点层，只给前端 / 纯函数用；服务端按书判定请用
     * foreshadow-debts-load.ts 的 loadForeshadowDebtThresholds（含写作法层）。
     */
    export function foreshadowDebtThresholdsForBook(bookConfig: object | null | undefined): ForeshadowDebtThresholds {
      return foreshadowDebtThresholdsFromProfile(resolvePacingProfile({ bookId: "", bookConfig: sanitizeLegacyForeshadowThresholds(bookConfig) }));
    }

    /** 规则默认（每章 3000 字）下的伏笔债务阈值：留意 4 章 / 逾期 10 章 / 到期提前 2 章。 */
    export const DEFAULT_FORESHADOW_DEBT_THRESHOLDS: ForeshadowDebtThresholds = foreshadowDebtThresholdsFromProfile(DEFAULT_PACING_PROFILE);

    /** @deprecated 规则默认派生的兼容别名；按书取值用 `foreshadowDebtThresholdsFromProfile(profile).watchChapters`。 */
    export const DEBT_WATCH_CHAPTERS = DEFAULT_FORESHADOW_DEBT_THRESHOLDS.watchChapters;
    /** @deprecated 规则默认派生的兼容别名；按书取值用 `foreshadowDebtThresholdsFromProfile(profile).overdueChapters`。 */
    export const DEBT_OVERDUE_CHAPTERS = DEFAULT_FORESHADOW_DEBT_THRESHOLDS.overdueChapters;

    /** 阈值允许的章数上限；再大就等于关掉提醒，不如直接不看。 */
    export const FORESHADOW_THRESHOLD_MAX_CHAPTERS = 1000;

    export type ForeshadowThresholdCheck =
      | { readonly ok: true; readonly value: ForeshadowDebtThresholds }
      | { readonly ok: false; readonly explanation: string };

    function isChapterCount(value: unknown): value is number {
      return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= FORESHADOW_THRESHOLD_MAX_CHAPTERS;
    }

    /** 校验作者填写的阈值；书籍设置界面与保存接口共用这一条规则。 */
    export function checkForeshadowDebtThresholds(raw: unknown): ForeshadowThresholdCheck {
      const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const watch = value.watchChapters;
      const overdue = value.overdueChapters;
      if (!isChapterCount(watch) || !isChapterCount(overdue)) {
        return {
          ok: false,
          explanation: `两个阈值都要填 1～${FORESHADOW_THRESHOLD_MAX_CHAPTERS} 之间的整数章数。它们决定伏笔悬置多少章后开始提醒、多少章后判为超期。`,
        };
      }
      if (watch >= overdue) {
        return {
          ok: false,
          explanation: `「临近提醒」（${watch} 章）必须小于「超期」（${overdue} 章），否则伏笔会直接跳过临近提醒被判超期。请把临近提醒调小，或把超期调大。`,
        };
      }
      return { ok: true, value: { watchChapters: watch, overdueChapters: overdue } };
    }

    function text(value: unknown): string {
      return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    }

    function toChapter(value: unknown): number | undefined {
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
      return parsed;
    }

    function chapterFromTitle(title: string | undefined): number | undefined {
      if (!title) return undefined;
      const match = /第\s*(\d+)\s*章/u.exec(title);
      return match ? toChapter(match[1]) : undefined;
    }

    function fields(entry: ForeshadowJingweiEntryLike): Record<string, unknown> {
      return entry.fields && typeof entry.fields === "object" ? entry.fields : {};
    }

    export function trimTitle(value: string | undefined, maxLength = 28): string {
      const normalized = text(value);
      if (!normalized) return "未命名";
      return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
    }

    /**
     * 伏笔状态：状态词表与阶段读模型共用 resolveForeshadowPhase（中英两套写法都认：
     * 进度账本写「已埋设 / 部分揭示 / 已回收 / 已废弃」，工具与旧数据写 planted / paid_off）。
     * 此前这里只认英文，账本里标了「已回收」的伏笔仍被当成未还的债，排进下一章建议。
     * 脏值/缺失 → 用章号二次推断，推不出记 unknown。部分揭示仍是未还的债，按 planted 计。
     */
    export function resolveDebtStatus(entry: ForeshadowJingweiEntryLike): ForeshadowDebtStatus {
      const phase = resolveForeshadowPhase(fields(entry));
      if (phase === "paid_off" || phase === "abandoned") return "paid_off";
      if (phase === "triggered") return "triggered";
      if (phase === "planted" || phase === "reinforced") return "planted";
      return "unknown";
    }

    /** 作者标了「已废弃」的伏笔不是债：不进债务清单，也不算「已回收」。 */
    function isAbandoned(entry: ForeshadowJingweiEntryLike): boolean {
      return resolveForeshadowPhase(fields(entry)) === "abandoned";
    }

    export function debtUrgency(
      status: ForeshadowDebtStatus,
      chaptersPending: number | undefined,
      thresholds: ForeshadowDebtThresholds = DEFAULT_FORESHADOW_DEBT_THRESHOLDS,
    ): ForeshadowDebtUrgency {
      if (status === "paid_off") return "ok";
      if (status === "triggered") return "overdue";
      if (chaptersPending === undefined) return "watch";
      if (chaptersPending >= thresholds.overdueChapters) return "overdue";
      if (chaptersPending >= thresholds.watchChapters) return "watch";
      return "ok";
    }

    /** 约定回收章的伏笔按自己的窗口判定：过了区间终点判超期，进入区间或起点前 dueWindow 章内为临近。 */
    export function debtUrgencyByTargetRange(
      status: ForeshadowDebtStatus,
      targetRange: ChapterRange,
      currentChapter: number,
      thresholds: ForeshadowDebtThresholds = DEFAULT_FORESHADOW_DEBT_THRESHOLDS,
    ): ForeshadowDebtUrgency {
      if (status === "paid_off") return "ok";
      if (status === "triggered") return "overdue";
      if (currentChapter > targetRange.to) return "overdue";
      const dueWindow = thresholds.dueWindowChapters ?? DEFAULT_FORESHADOW_DEBT_THRESHOLDS.dueWindowChapters ?? 0;
      if (currentChapter >= targetRange.from - dueWindow) return "watch";
      return "ok";
    }

    function formatRange(range: ChapterRange): string {
      return range.from === range.to ? `第 ${range.from} 章` : `第 ${range.from}–${range.to} 章`;
    }

    export function debtReason(
      status: ForeshadowDebtStatus,
      plantedChapter: number | undefined,
      payoffChapter: number | undefined,
      chaptersPending: number | undefined,
    ): string {
      if (status === "paid_off") {
        return payoffChapter !== undefined ? `已在第 ${payoffChapter} 章回收` : "已标记回收";
      }
      if (status === "triggered") {
        return "触发条件已满足，尚未兑现——本章应推进或回收";
      }
      if (status === "unknown") {
        return "状态未标注，无法判断是否已回收——建议补一次状态";
      }
      if (plantedChapter === undefined) return "已埋设，但没有记录埋在第几章";
      if (chaptersPending === undefined) return `埋于第 ${plantedChapter} 章`;
      if (chaptersPending <= 0) return `刚埋于第 ${plantedChapter} 章`;
      return `埋于第 ${plantedChapter} 章，已悬 ${chaptersPending} 章未回收`;
    }

    export function buildForeshadowDebts(
      entries: readonly ForeshadowJingweiEntryLike[],
      currentChapter: number,
      thresholds: ForeshadowDebtThresholds = DEFAULT_FORESHADOW_DEBT_THRESHOLDS,
    ): ForeshadowDebt[] {
      const debts: ForeshadowDebt[] = [];
      for (const entry of entries) {
        if (entry.lifecycle === "archived" || entry.lifecycle === "retired") continue;
        if (isAbandoned(entry)) continue;
        const f = fields(entry);
        const plantedChapter = toChapter(f.plantedChapter) ?? chapterFromTitle(entry.title);
        const payoffChapter = toChapter(f.payoffChapter);
        const status = resolveDebtStatus(entry);
        const chaptersPending =
          status !== "paid_off" && plantedChapter !== undefined
            ? Math.max(0, currentChapter - plantedChapter)
            : undefined;
        // 伏笔自身数据优先：约定了回收章（targetRange / targetChapter）就按它的窗口判定，否则用悬置章数阈值。
        const targetRange = status !== "paid_off" && status !== "unknown"
          ? parseChapterRange(f.targetRange) ?? parseChapterRange(f.targetChapter)
          : undefined;
        const urgency = targetRange
          ? debtUrgencyByTargetRange(status, targetRange, currentChapter, thresholds)
          : debtUrgency(status, chaptersPending, thresholds);
        const baseReason = debtReason(status, plantedChapter, payoffChapter, chaptersPending);
        const reason = targetRange && status === "planted"
          ? `${baseReason}；约定${formatRange(targetRange)}回收${currentChapter > targetRange.to ? "，已过期" : ""}`
          : baseReason;
        debts.push({
          id: `debt:${entry.id}`,
          title: trimTitle(entry.title, 34),
          entryId: entry.id,
          ...(plantedChapter !== undefined ? { plantedChapter } : {}),
          ...(payoffChapter !== undefined ? { payoffChapter } : {}),
          status,
          ...(chaptersPending !== undefined ? { chaptersPending } : {}),
          ...(targetRange ? { targetRange } : {}),
          urgency,
          reason,
        });
      }
      const urgencyRank: Record<ForeshadowDebtUrgency, number> = { overdue: 0, watch: 1, ok: 2 };
      return debts.sort(
        (left, right) =>
          urgencyRank[left.urgency] - urgencyRank[right.urgency] ||
          (right.chaptersPending ?? -1) - (left.chaptersPending ?? -1) ||
          left.title.localeCompare(right.title),
      );
    }
