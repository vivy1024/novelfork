import { useMemo, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Columns2,
  Link2,
  PenTool,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import {
  DECONSTRUCT_TECHNIQUES,
  PRACTICE_PROMPTS,
  SAMPLE_CHAPTERS,
} from "./sample-book-data";
import type { EvidenceRef } from "./types";

interface DeconstructPracticeLabProps {
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

interface FeedbackCheck {
  id: string;
  label: string;
  passed: boolean;
  severity: "ok" | "warn";
  detail: string;
}

const EVIDENCE_KEYWORDS = ["铜哨", "铜牌", "更三", "怀表", "乳牙", "黑线", "名册", "铜印", "准归", "防风灯", "帕子", "钟纹"];
const PREACHING_PHRASES = ["由此可见", "深刻明白", "命运的真相", "归根结底", "人生就是"];

function evaluatePracticeDraft(draft: string): FeedbackCheck[] {
  const trimmed = draft.trim();
  const matchedProps = EVIDENCE_KEYWORDS.filter((kw) => trimmed.includes(kw));
  const hasRightWristTrap = trimmed.includes("右腕");
  const hasLeftWrist = trimmed.includes("左腕");
  const cutsBlackThread = /剪断.*黑线|切断.*黑线|拉断.*黑线/.test(trimmed);
  const foundPreaching = PREACHING_PHRASES.filter((p) => trimmed.includes(p));

  return [
    {
      id: "chk-evidence",
      label: "物证驱动（让怪异服从物证）",
      passed: matchedProps.length >= 2,
      severity: matchedProps.length >= 2 ? "ok" : "warn",
      detail:
        matchedProps.length >= 2
          ? `已锚定 ${matchedProps.length} 项前文物证：${matchedProps.join("、")}。`
          : `当前仅命中 ${matchedProps.length} 项物证，建议至少用 2 项已出场物件推进（如铜哨、更三铜牌、怀表、名册）。`,
    },
    {
      id: "chk-wrist",
      label: "连续性核验（铜哨左腕锚点）",
      passed: !hasRightWristTrap,
      severity: hasRightWristTrap ? "warn" : "ok",
      detail: hasRightWristTrap
        ? "检测到“右腕”：与第1、2章“挂左腕，右手留着拿灯”冲突，请统一为左腕。"
        : hasLeftWrist
          ? "已正确使用“左腕”，与第1、2章连续性锚点一致。"
          : "未触发右腕误差（若写到铜哨位置，请保持左腕）。",
    },
    {
      id: "chk-thread",
      label: "怀表乳牙黑线约束",
      passed: !cutsBlackThread,
      severity: cutsBlackThread ? "warn" : "ok",
      detail: cutsBlackThread
        ? "检测到直接剪断/切断黑线：第4章规划明确要求“乳牙仍连着黑线，不可直接写成剪断”。"
        : "未违反乳牙黑线连续性约束。",
    },
    {
      id: "chk-restraint",
      label: "克制留白（避免主题说教）",
      passed: foundPreaching.length === 0,
      severity: foundPreaching.length === 0 ? "ok" : "warn",
      detail:
        foundPreaching.length === 0
          ? "未出现抽象总结词，保持了冷雾悬疑的克制语调。"
          : `检测到说教式总结词（${foundPreaching.join("、")}），建议改用具体动作或短对话落点。`,
    },
  ];
}

export function DeconstructPracticeLab({ onOpenEvidence }: DeconstructPracticeLabProps) {
  const [sourceChapterNum, setSourceChapterNum] = useState<number>(1);
  const [selectedTechId, setSelectedTechId] = useState<string>(DECONSTRUCT_TECHNIQUES[0].id);
  const [selectedPromptId, setSelectedPromptId] = useState<string>(PRACTICE_PROMPTS[0].id);
  const [draftsByPrompt, setDraftsByPrompt] = useState<Record<string, string>>(() => ({
    [PRACTICE_PROMPTS[0].id]: PRACTICE_PROMPTS[0].starterDraft,
    [PRACTICE_PROMPTS[1].id]: PRACTICE_PROMPTS[1].starterDraft,
  }));
  const [compareMode, setCompareMode] = useState<boolean>(false);

  const currentPrompt =
    PRACTICE_PROMPTS.find((p) => p.id === selectedPromptId) ?? PRACTICE_PROMPTS[0];
  const currentDraft = draftsByPrompt[currentPrompt.id] ?? "";
  const sourceChapter =
    SAMPLE_CHAPTERS.find((c) => c.number === sourceChapterNum) ?? SAMPLE_CHAPTERS[0];
  const selectedTech =
    DECONSTRUCT_TECHNIQUES.find((t) => t.id === selectedTechId) ?? DECONSTRUCT_TECHNIQUES[0];

  const feedbackChecks = useMemo(() => evaluatePracticeDraft(currentDraft), [currentDraft]);
  const charCount = currentDraft.replace(/\s+/g, "").length;

  return (
    <section aria-label="B4 拆书与练笔实验" className="space-y-5">
      {/* 顶部隔离声明与模式控制 */}
      <div className="story-lab-surface p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="story-lab-display text-lg font-semibold">
                B4 · 拆书与隔离练笔台
              </h2>
              <span
                className="story-badge-occurred inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
                data-testid="isolation-badge"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                练笔沙盒已隔离 · 不写入正式稿
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              左侧对照《雾港巡夜人》只读原文与可核验拆书卡片，右侧在隔离沙盒中练笔并获得实时规则反馈。
            </p>
          </div>

          <button
            type="button"
            aria-pressed={compareMode}
            onClick={() => setCompareMode((v) => !v)}
            className={`story-lab-hit story-transition inline-flex items-center gap-1.5 rounded-lg border px-3 text-xs font-medium ${
              compareMode
                ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-foreground)]"
                : "border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] hover:bg-[var(--accent)]"
            }`}
          >
            <Columns2 className="h-4 w-4" aria-hidden="true" />
            <span>{compareMode ? "已开启：原文对照模式" : "开启原文对照模式"}</span>
          </button>
        </div>
      </div>

      {/* 主体：拆书分析 + 隔离练笔 */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* 左栏：拆书技法与引用核验 */}
        <div className="space-y-4 xl:col-span-5">
          <div className="story-lab-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="story-lab-display flex items-center gap-1.5 text-sm font-semibold">
                <BookOpen className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                拆书技法卡片（带原文引用核验）
              </h3>
              <span className="story-lab-mono text-2xs text-[var(--muted-foreground)]">
                共 {DECONSTRUCT_TECHNIQUES.length} 条
              </span>
            </div>

            <div className="mt-3 space-y-2.5">
              {DECONSTRUCT_TECHNIQUES.map((tech) => {
                const active = tech.id === selectedTech.id;
                return (
                  <article
                    key={tech.id}
                    className={`story-transition rounded-xl border p-3.5 ${
                      active
                        ? "border-[var(--primary)] bg-[var(--accent)]"
                        : "border-[var(--border)] bg-[var(--card)] hover:bg-[var(--muted)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedTechId(tech.id);
                        setSourceChapterNum(tech.chapterNumber);
                      }}
                      className="w-full text-left"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-[var(--foreground)]">
                          {tech.title}
                        </span>
                        <span className="story-badge-occurred rounded-full px-2 py-0.5 text-2xs">
                          {tech.category}
                        </span>
                      </div>
                      <blockquote className="mt-2 border-l-2 border-[var(--primary)] pl-2.5 text-xs italic text-[var(--foreground)]/85">
                        “{tech.quote}”
                      </blockquote>
                      <p className="mt-2 text-xs leading-5 text-[var(--muted-foreground)]">
                        {tech.analysis}
                      </p>
                    </button>

                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
                      <span className="text-2xs text-[var(--foreground)]/80">
                        迁移规则：{tech.transferRule}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenEvidence({
                            chapterNumber: tech.chapterNumber,
                            quote: tech.quote,
                            label: `第${tech.chapterNumber}章 · ${tech.title}`,
                            status: "occurred",
                          })
                        }
                        className="story-transition inline-flex min-h-[32px] items-center gap-1 rounded border border-[var(--border)] bg-[var(--card)] px-2 text-2xs font-medium hover:border-[var(--primary)]"
                      >
                        <Link2 className="h-3 w-3 text-[var(--primary)]" aria-hidden="true" />
                        <span>核验第{tech.chapterNumber}章原文</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>

          {/* 对比模式下显示只读原文节选 */}
          {compareMode ? (
            <div className="story-lab-surface p-4" data-testid="readonly-source-compare">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
                <span className="text-xs font-semibold text-[var(--foreground)]">
                  正式稿只读对照 · 第{sourceChapter.number}章 {sourceChapter.title}
                </span>
                <div className="flex gap-1">
                  {[1, 2, 3].map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => setSourceChapterNum(num)}
                      className={`min-h-[28px] rounded px-2 text-2xs font-medium ${
                        sourceChapterNum === num
                          ? "bg-[var(--primary)] text-[var(--primary-foreground)]"
                          : "border border-[var(--border)] bg-[var(--card)]"
                      }`}
                    >
                      第{num}章
                    </button>
                  ))}
                </div>
              </div>
              <div className="story-lab-paper mt-3 max-h-64 overflow-y-auto rounded-lg border border-[var(--border)] p-3 text-xs leading-7">
                {sourceChapter.paragraphs.slice(1, 7).map((p, i) => (
                  <p key={i} className="mb-2">
                    {p}
                  </p>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {/* 右栏：隔离练笔区 + 实时规则反馈 */}
        <div className="space-y-4 xl:col-span-7">
          <div className="story-lab-surface p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="story-lab-display flex items-center gap-1.5 text-sm font-semibold">
                <PenTool className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                隔离练笔沙盒
              </h3>
              <span className="story-lab-mono text-xs text-[var(--muted-foreground)]">
                练笔字数：{charCount} 字（仅本页内存）
              </span>
            </div>

            {/* 题目切换 */}
            <div className="mt-3 flex flex-wrap gap-2">
              {PRACTICE_PROMPTS.map((prompt) => {
                const active = prompt.id === currentPrompt.id;
                return (
                  <button
                    key={prompt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedPromptId(prompt.id)}
                    className={`story-lab-hit story-transition rounded-lg px-3 py-1.5 text-xs font-medium ${
                      active
                        ? "bg-[var(--primary)] text-[var(--primary-foreground)]"
                        : "border border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] hover:bg-[var(--accent)]"
                    }`}
                  >
                    {prompt.title}
                  </button>
                );
              })}
            </div>

            <div className="story-lab-subsurface mt-3 p-3 text-xs leading-5 text-[var(--muted-foreground)]">
              <strong className="text-[var(--foreground)]">练笔约束：</strong>
              {currentPrompt.constraintSummary}
            </div>

            <label htmlFor="story-lab-practice-editor" className="sr-only">
              隔离练笔输入框
            </label>
            <textarea
              id="story-lab-practice-editor"
              value={currentDraft}
              onChange={(e) =>
                setDraftsByPrompt((prev) => ({
                  ...prev,
                  [currentPrompt.id]: e.target.value,
                }))
              }
              rows={8}
              className="story-lab-paper mt-3 w-full resize-y rounded-xl border border-[var(--border)] p-4 text-base leading-8 focus:border-[var(--primary)] focus:outline-none"
              placeholder="在此输入练笔草稿，所有修改仅保留在隔离沙盒中，绝不影响正式稿…"
            />

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--muted-foreground)]">
                正式稿《雾港巡夜人》第1–3章处于只读锁定状态，本区不会触发任何保存或覆盖。
              </span>
              <button
                type="button"
                onClick={() =>
                  setDraftsByPrompt((prev) => ({
                    ...prev,
                    [currentPrompt.id]: currentPrompt.starterDraft,
                  }))
                }
                className="story-lab-hit story-transition inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--secondary)] px-3 text-xs font-medium hover:bg-[var(--accent)]"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重置示例草稿</span>
              </button>
            </div>
          </div>

          {/* 实时隔离反馈面板 */}
          <div className="story-lab-surface p-4 sm:p-5" aria-live="polite">
            <h3 className="story-lab-display text-sm font-semibold">
              本地规则与物证即时反馈（零外发、不打总分）
            </h3>
            <ul className="mt-3 space-y-2.5">
              {feedbackChecks.map((chk) => (
                <li
                  key={chk.id}
                  className={`rounded-lg border p-3 text-xs ${
                    chk.passed ? "story-status-occurred" : "story-badge-warning"
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold">
                    {chk.passed ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" aria-hidden="true" />
                    ) : (
                      <AlertCircle className="h-4 w-4 shrink-0 text-[var(--warning)]" aria-hidden="true" />
                    )}
                    <span>{chk.label}</span>
                  </div>
                  <p className="mt-1 leading-5 opacity-90">{chk.detail}</p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
