/**
 * publish.check — 投稿风险自检（敏感词线索 / AI 味线索 / 格式 / 连续性）。
 *
 * 包装 engine/compliance 的 checkPublishReadiness；平台仅用于选择写作建议。
 * 结果只用于作者人工复核，不能替代平台审核，也不会阻断正式章节保存。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { StorageDatabase } from "@vivy1024/novelfork-core/storage";

import { checkPublishReadiness, type PublishReadinessChapterInput } from "../engine/compliance/publish-readiness.js";
import type { ComplianceEvidence, PublishReadinessReport, SupportedPlatform } from "../engine/compliance/types.js";
import { checkLoadedBookRegisterGuardrail, loadBookRegisterGuardrailVocabulary, type BookRegisterGuardrailVocabulary, type RegisterGuardrailReport } from "../engine/compliance/register-guardrail.js";
import { detectReferenceProperNounLeaks } from "../engine/reference-guard/proper-noun-leak.js";
import {
  checkPlatformChapterTarget,
  getPlatformProfile,
  isSupportedPlatform,
  resolvePublishPlatform,
  type PlatformProfile,
  type PlatformTargetCheck,
} from "../engine/platform/platform-profile.js";
import { handleChapterRead } from "./chapter-read.js";

export interface PublishCheckInput {
  readonly bookId: string;
  readonly bookRoot: string;
  /** 覆盖平台；缺省用 book.json platform 映射 */
  readonly platform?: string;
  /** 只查单章；缺省查全书已有章节 */
  readonly chapterNumber?: number;
  readonly fromChapter?: number;
  readonly toChapter?: number;
  /** 直接给正文（单章场景，避免重复读盘） */
  readonly content?: string;
  readonly aiTasteScore?: number;
  /** 可信拆书绑定提供的原作专名，与 book.json 中的列表合并。 */
  readonly referenceProperNouns?: readonly string[];
  /** 宿主提供的本书已确认专名，与书名、经纬确认条目合并。 */
  readonly bookAllowedNouns?: readonly string[];
  readonly storage?: StorageDatabase;
}

export interface PublishCheckResult {
  readonly ok: boolean;
  readonly bookId: string;
  readonly platform: SupportedPlatform;
  readonly platformLabel: string;
  readonly profile: PlatformProfile;
  readonly chapterTarget: PlatformTargetCheck | null;
  readonly report: AssembledPublishReport | null;
  readonly status: "ready" | "has-warnings" | "needs-review" | "skipped";
  readonly blockCount: number;
  readonly warnCount: number;
  readonly suggestCount: number;
  readonly checkedChapters: number;
  readonly notes: readonly string[];
  readonly summary: string;
  readonly error?: string;
}

interface BookMeta {
  readonly platform?: unknown;
  readonly publishPlatform?: unknown;
  readonly title?: unknown;
  readonly synopsis?: unknown;
  readonly description?: unknown;
  readonly chapterWordCount?: unknown;
  readonly referenceProperNouns?: unknown;
  readonly bookAllowedNouns?: unknown;
}

export interface AssembledPublishReport extends PublishReadinessReport {
  readonly continuityNote: string;
  readonly registerGuardrail: {
    readonly passed: boolean;
    readonly chapters: ReadonlyArray<RegisterGuardrailReport & { readonly chapterNumber: number }>;
    readonly unavailableSources: readonly string[];
  };
}

export async function readPublishBookMeta(bookRoot: string): Promise<{ meta: BookMeta; readFailed: boolean }> {
  try {
    const raw = await readFile(join(bookRoot, "book.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { meta: parsed as BookMeta, readFailed: false }
      : { meta: {}, readFailed: true };
  } catch {
    return { meta: {}, readFailed: true };
  }
}

type SourceChapterMeta = Pick<PublishReadinessChapterInput, "chapterNumber" | "title" | "status" | "auditIssues" | "aiTasteScore">;

export function normalizePublishChapterMeta(meta: Record<string, unknown>): SourceChapterMeta {
  const chapterNumber = Number(meta.number);
  const scores = [meta.detectionScore, meta.aiTasteScore];
  return {
    chapterNumber,
    title: typeof meta.title === "string" ? meta.title : `第${chapterNumber}章`,
    ...(typeof meta.status === "string" ? { status: meta.status } : {}),
    ...(meta.auditIssues !== undefined ? { auditIssues: meta.auditIssues } : {}),
    aiTasteScore: scores.find((score): score is number => typeof score === "number" && Number.isFinite(score)),
  };
}

async function readChapterIndex(bookRoot: string): Promise<SourceChapterMeta[]> {
  try {
    const raw = await readFile(join(bookRoot, "chapters", "index.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
        .map(normalizePublishChapterMeta)
        .filter(({ chapterNumber }) => Number.isSafeInteger(chapterNumber) && chapterNumber > 0)
        .sort((left, right) => left.chapterNumber - right.chapterNumber)
      : [];
  } catch {
    return [];
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];
}

function explicitReferenceTerms(book: BookMeta, extra?: readonly string[]): string[] {
  return [...stringList(book.referenceProperNouns), ...stringList(extra)]
    .filter((noun) => Array.from(noun).length >= 2);
}

/** 复用发布检查预载的词表与正文，补充可定位的专名证据。 */
function collectPublishReferenceEvidence(
  chapters: readonly PublishReadinessChapterInput[],
  { sourceTerms, exemptions }: BookRegisterGuardrailVocabulary,
  book: BookMeta,
  input?: Pick<PublishCheckInput, "referenceProperNouns" | "bookAllowedNouns">,
): ComplianceEvidence[] {
  const explicitTerms = explicitReferenceTerms(book, input?.referenceProperNouns);
  const sourceTitles = new Map(sourceTerms.map(({ term, sourceTitles }) => [term, sourceTitles]));
  const referenceProperNouns = [...new Set([...explicitTerms, ...sourceTitles.keys()])];
  const allowed = [
    ...stringList(book.bookAllowedNouns), ...stringList(input?.bookAllowedNouns),
    ...(typeof book.title === "string" ? [book.title] : []),
    ...exemptions.ownEntityNames,
  ];
  const evidence: ComplianceEvidence[] = [];
  for (const chapter of referenceProperNouns.length > 0 ? chapters : []) {
    const leaks = detectReferenceProperNounLeaks({ chapterText: chapter.content, referenceProperNouns, bookAllowedNouns: allowed });
    for (const leak of leaks) {
      const titles = sourceTitles.get(leak.noun);
      evidence.push({
        ruleId: "reference:proper-noun-leak",
        source: titles?.length
          ? `本书已接入参考词表：${titles.join("、")}（本地字面匹配）`
          : "参考书专名列表与本书已确认专名白名单（本地字面匹配）",
        severity: "medium",
        chapterNumber: chapter.chapterNumber,
        chapterTitle: chapter.title,
        matchedText: leak.noun,
        message: `疑似原作专名泄漏：“${leak.noun}”出现 ${leak.count} 次，命中参考书专名且不在本书已确认白名单中；请人工核对，不能据此认定抄袭。`,
        context: leak.sampleQuotes.join("\n"),
        suggestion: "请人工核对原句是否误用了原作角色、地点或势力名；确属本书设定时确认经纬条目或补充专名白名单，否则改为本书对应名称。",
      });
    }
  }
  return evidence;
}

/** 手工与叙述者共用一次词表读取和同一套风险结论；不执行全书连续性审计。 */
export async function assemblePublishReport(options: {
  readonly bookId: string;
  readonly bookRoot: string;
  readonly storage?: StorageDatabase | null;
  readonly platform: SupportedPlatform;
  readonly chapters: readonly PublishReadinessChapterInput[];
  readonly book: BookMeta;
  readonly metaReadFailed: boolean;
  readonly synopsis?: string;
  readonly nounOverrides?: Pick<PublishCheckInput, "referenceProperNouns" | "bookAllowedNouns">;
}): Promise<{ report: AssembledPublishReport; sourceNote?: string }> {
  const { bookId, bookRoot, storage, platform, chapters, book } = options;
  const synopsis = options.synopsis ?? (typeof book.synopsis === "string" ? book.synopsis : typeof book.description === "string" ? book.description : undefined);
  const readiness = checkPublishReadiness(bookId, platform, chapters, {
    ...(typeof book.title === "string" ? { title: book.title } : {}),
    ...(synopsis !== undefined ? { synopsis } : {}),
  });
  const vocabulary = await loadBookRegisterGuardrailVocabulary({ bookId, bookRoot, storage });
  const referenceEvidence = collectPublishReferenceEvidence(chapters, vocabulary, book, options.nounOverrides);
  const registerChecks = chapters.map((chapter) => ({
    chapterNumber: chapter.chapterNumber,
    chapterTitle: chapter.title,
    ...checkLoadedBookRegisterGuardrail(chapter.content, vocabulary),
  }));
  // 参考词已经由专名证据统一汇总；不重复计数，也不把正式提交的硬拦改作发布拦截。
  const registerEvidence = registerChecks.flatMap(({ chapterNumber, chapterTitle, asciiAndFormulaHits }) => (
    asciiAndFormulaHits.map((hit): ComplianceEvidence => ({
      ruleId: `register:${hit.kind}`,
      source: "本书语域规则与经纬白名单（本地扫描）",
      severity: "medium",
      chapterNumber,
      chapterTitle,
      paragraph: hit.paragraphIndex,
      matchedText: hit.matched,
      message: `${hit.explanation.whatHappened}${hit.explanation.whyItMatters}`,
      context: hit.paragraphExcerpt,
      suggestion: hit.explanation.suggestedAction,
    }))
  ));
  const failedSources = [...(options.metaReadFailed ? ["书籍配置（book.json）"] : []), ...vocabulary.unavailableSources];
  const sourceNote = failedSources.length > 0
    ? `参考专名检查未完成：${failedSources.map((source) => `${source}读取失败`).join("、")}。语域与专名线索仅依据可读取的规则、词表与白名单扫描，可能有漏报或误报；请核对来源后复查。`
    : undefined;
  const sourceFailures: ComplianceEvidence[] = sourceNote ? [{
    ruleId: "reference:source-unavailable",
    source: "本书参考词表与经纬白名单",
    severity: "medium",
    message: sourceNote,
  }] : [];
  const totalWarnCount = readiness.totalWarnCount + sourceFailures.length + referenceEvidence.length + registerEvidence.length;
  const continuity = readiness.continuity;
  const continuityNote = continuity.status === "unknown"
    ? `${continuity.reason}本次未执行全书连续性检查。`
    : `仅汇总本次范围内已有的 ${continuity.checkedChapterCount} 章审计线索；本次未执行全书连续性检查。`;
  return {
    report: {
      ...readiness,
      // 两个展示都只显示首批证据，覆盖不足与专名/语域线索优先于普通格式提醒。
      evidence: [
        ...sourceFailures,
        ...readiness.evidence.filter((item) => item.severity === "high"),
        ...referenceEvidence,
        ...registerEvidence,
        ...readiness.evidence.filter((item) => item.severity !== "high"),
      ],
      totalWarnCount,
      status: chapters.length === 0 ? "skipped" : readiness.totalBlockCount > 0 ? "needs-review" : totalWarnCount > 0 ? "has-warnings" : "ready",
      continuityNote,
      registerGuardrail: {
        passed: chapters.length > 0 && vocabulary.unavailableSources.length === 0 && registerChecks.every((item) => item.passed),
        chapters: registerChecks.filter((item) => item.violations.length > 0),
        unavailableSources: vocabulary.unavailableSources,
      },
    },
    sourceNote,
  };
}

export async function handlePublishCheck(input: PublishCheckInput): Promise<PublishCheckResult> {
  const bookId = typeof input.bookId === "string" ? input.bookId.trim() : "";
  const { meta, readFailed } = input.bookRoot ? await readPublishBookMeta(input.bookRoot) : { meta: {} as BookMeta, readFailed: true };
  const platform: SupportedPlatform = isSupportedPlatform(input.platform)
    ? input.platform
    : resolvePublishPlatform(meta);
  const profile = getPlatformProfile(platform);

  const base = {
    bookId,
    platform,
    platformLabel: profile.label,
    profile,
    chapterTarget: null as PlatformTargetCheck | null,
    report: null,
    blockCount: 0,
    warnCount: 0,
    suggestCount: 0,
    checkedChapters: 0,
    notes: profile.notes,
  };

  if (!bookId) {
    return { ...base, ok: false, status: "skipped", summary: "缺少 bookId。", error: "missing-book-id" };
  }
  if (!input.bookRoot?.trim()) {
    return { ...base, ok: false, status: "skipped", summary: "缺少可信 bookRoot。", error: "missing-book-root" };
  }

  const chapterWordCount = Number(meta.chapterWordCount);
  const chapterTarget = Number.isFinite(chapterWordCount) && chapterWordCount > 0
    ? checkPlatformChapterTarget({ profile, chapterWordCount })
    : null;

  const chapters: PublishReadinessChapterInput[] = [];
  if (typeof input.chapterNumber === "number" && input.chapterNumber > 0 && typeof input.content === "string") {
    chapters.push({
      chapterNumber: Math.trunc(input.chapterNumber),
      title: `第${Math.trunc(input.chapterNumber)}章`,
      content: input.content,
      ...(typeof input.aiTasteScore === "number" ? { aiTasteScore: input.aiTasteScore } : {}),
    });
  } else {
    const all = await readChapterIndex(input.bookRoot);
    const number = typeof input.chapterNumber === "number" && input.chapterNumber > 0 ? Math.trunc(input.chapterNumber) : undefined;
    const scope = number === undefined
      ? all
      : [all.find(({ chapterNumber }) => chapterNumber === number) ?? normalizePublishChapterMeta({ number })];
    const from = typeof input.fromChapter === "number" ? Math.trunc(input.fromChapter) : undefined;
    const to = typeof input.toChapter === "number" ? Math.trunc(input.toChapter) : undefined;
    const targets = scope
      .filter(({ chapterNumber }) => (from === undefined || chapterNumber >= from) && (to === undefined || chapterNumber <= to))
      .slice(0, 300);

    for (const chapter of targets) {
      const read = await handleChapterRead(
        { bookId, chapterNumber: chapter.chapterNumber },
        undefined,
        { bookRoot: input.bookRoot, storage: input.storage },
      );
      if (!read.ok || !read.data?.content?.trim()) continue;
      chapters.push({ ...chapter, content: read.data.content });
    }
  }

  if (chapters.length === 0) {
    return {
      ...base,
      ok: true,
      chapterTarget,
      status: "skipped",
      summary: `${profile.label}：范围内没有可检查的正文。`,
    };
  }

  const { report, sourceNote } = await assemblePublishReport({
    bookId, bookRoot: input.bookRoot, storage: input.storage, platform, chapters,
    book: meta, metaReadFailed: readFailed, nounOverrides: input,
  });

  const status = report.status;
  const summaryParts = [
    `${profile.label} 投稿风险自检：${status === "ready" ? "未发现明显线索" : status === "has-warnings" ? "有提醒" : "需人工复核"}`,
    `检查 ${chapters.length} 章`,
    `高风险线索 ${report.totalBlockCount} / 提醒 ${report.totalWarnCount} / 建议 ${report.totalSuggestCount}`,
    `规则来源：${report.rulePack.name}（${report.rulePack.confidence} 可信度）`,
  ];
  if (chapterTarget?.message) summaryParts.push(chapterTarget.message);
  if (sourceNote) summaryParts.push(sourceNote);

  return {
    ok: true,
    bookId,
    platform,
    platformLabel: profile.label,
    profile,
    chapterTarget,
    report,
    status,
    blockCount: report.totalBlockCount,
    warnCount: report.totalWarnCount,
    suggestCount: report.totalSuggestCount,
    checkedChapters: chapters.length,
    notes: [...profile.notes, report.continuityNote, ...(sourceNote ? [sourceNote] : [])],
    summary: summaryParts.join("；"),
  };
}
