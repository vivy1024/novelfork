import { useState } from "react";
import { AlertTriangle, Compass, Eye, HelpCircle, Link2, MapPin, Target, Users } from "lucide-react";
import { CHARACTER_DOSSIERS } from "./sample-book-data";
import type { EvidenceRef, FactStatus } from "./types";

interface CharacterMemoryLabProps {
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

const CHAPTER_STEPS = [
  { number: 1, label: "第1章", sub: "停摆的雾钟", status: "occurred" as const },
  { number: 2, label: "第2章", sub: "第三盏防风灯", status: "occurred" as const },
  { number: 3, label: "第3章", sub: "守塔人的旧怀表", status: "occurred" as const },
  { number: 4, label: "第4章", sub: "不盖章的天明", status: "planned" as const },
];

function StatusPill({ status }: { status: FactStatus }) {
  if (status === "occurred") {
    return (
      <span className="story-badge-occurred rounded-full px-2 py-0.5 text-2xs font-medium">
        已发生
      </span>
    );
  }
  if (status === "planned") {
    return (
      <span className="story-badge-planned rounded-full px-2 py-0.5 text-2xs font-medium">
        规划
      </span>
    );
  }
  return (
    <span className="story-badge-no-evidence rounded-full px-2 py-0.5 text-2xs font-medium">
      无证据
    </span>
  );
}

function EvidenceButton({
  evidence,
  onOpenEvidence,
}: {
  evidence?: EvidenceRef;
  onOpenEvidence: (ref: EvidenceRef) => void;
}) {
  if (!evidence) return null;
  return (
    <button
      type="button"
      onClick={() => onOpenEvidence(evidence)}
      className="story-transition mt-1.5 inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--secondary)] px-2.5 py-1 text-xs font-medium text-[var(--foreground)] hover:border-[var(--primary)] hover:bg-[var(--accent)]"
    >
      <Link2 className="h-3.5 w-3.5 text-[var(--primary)]" aria-hidden="true" />
      <span>跳转原文 · {evidence.label}</span>
    </button>
  );
}

export function CharacterMemoryLab({ onOpenEvidence }: CharacterMemoryLabProps) {
  const [selectedCharId, setSelectedCharId] = useState<string>(CHARACTER_DOSSIERS[0].id);
  const [chapterNumber, setChapterNumber] = useState<number>(1);

  const character =
    CHARACTER_DOSSIERS.find((c) => c.id === selectedCharId) ?? CHARACTER_DOSSIERS[0];
  const snapshot = character.snapshots[chapterNumber] ?? character.snapshots[1];

  return (
    <section aria-label="B2 人物与记忆实验" className="space-y-5">
      {/* 顶部说明与按章回看滑轨 */}
      <div className="story-lab-surface p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="story-lab-display text-lg font-semibold">
                B2 · 人物与记忆档案
              </h2>
              <span className="story-badge-occurred rounded-full px-2 py-0.5 text-xs">
                1–3章已发生
              </span>
              <span className="story-badge-planned rounded-full px-2 py-0.5 text-xs">
                4章为规划
              </span>
              <span className="story-badge-no-evidence rounded-full px-2 py-0.5 text-xs">
                无证据不补造
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              按章回看人物目标、关系变化、行踪、所知与误信；点击任意证据标签可直达《雾港巡夜人》原句。
            </p>
          </div>

          {/* 按章回看控件 */}
          <div
            role="tablist"
            aria-label="按章回看进度"
            className="flex flex-wrap items-center gap-1.5"
          >
            {CHAPTER_STEPS.map((step) => {
              const active = step.number === chapterNumber;
              return (
                <button
                  key={step.number}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setChapterNumber(step.number)}
                  className={`story-lab-hit story-transition flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                    active
                      ? "bg-[var(--primary)] text-[var(--primary-foreground)] shadow-sm"
                      : step.status === "planned"
                        ? "border border-dashed border-[var(--border)] bg-[var(--muted)] text-[var(--foreground)] hover:bg-[var(--accent)]"
                        : "border border-[var(--border)] bg-[var(--card)] text-[var(--foreground)] hover:bg-[var(--accent)]"
                  }`}
                >
                  <span className="story-lab-mono">{step.label}</span>
                  <span className="hidden sm:inline opacity-85">{step.sub}</span>
                  {step.status === "planned" ? (
                    <span className="rounded bg-black/15 px-1 text-2xs">规划</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 主体：左侧人物选择卡 + 右侧当章档案 */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* 人物选择与立绘徽章 */}
        <div className="space-y-3 lg:col-span-4">
          {CHARACTER_DOSSIERS.map((item) => {
            const active = item.id === character.id;
            const snap = item.snapshots[chapterNumber];
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedCharId(item.id)}
                aria-pressed={active}
                className={`story-transition flex w-full items-start gap-3.5 rounded-xl border p-4 text-left ${
                  active
                    ? "border-[var(--primary)] bg-[var(--accent)] shadow-sm"
                    : "border-[var(--border)] bg-[var(--card)] hover:bg-[var(--muted)]"
                }`}
              >
                {/* 主题令牌化 SVG 立绘徽章 */}
                <div
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--paper,var(--card))]"
                  style={{ color: item.accentVar }}
                  aria-hidden="true"
                >
                  <svg viewBox="0 0 48 48" className="h-10 w-10">
                    <circle
                      cx="24"
                      cy="24"
                      r="20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeDasharray={active ? "none" : "4 3"}
                      opacity="0.7"
                    />
                    <text
                      x="24"
                      y="30"
                      textAnchor="middle"
                      fill="currentColor"
                      fontSize="18"
                      fontFamily="var(--font-display)"
                      fontWeight="600"
                    >
                      {item.emblemGlyph}
                    </text>
                  </svg>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="story-lab-display text-base font-semibold text-[var(--foreground)]">
                      {item.name}
                    </span>
                    {item.alias && chapterNumber >= 3 ? (
                      <span className="story-lab-mono rounded bg-[var(--muted)] px-1.5 py-0.5 text-2xs text-[var(--muted-foreground)]">
                        真名：{item.alias}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--muted-foreground)]">{item.role}</p>
                  <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-[var(--foreground)]/85">
                    {item.tagline}
                  </p>
                  {snap ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-2xs text-[var(--muted-foreground)]">
                      <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">{snap.location}</span>
                    </div>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>

        {/* 右侧：当章状态详情 */}
        <div className="space-y-4 lg:col-span-8">
          {/* 目标与行踪 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <article
              className={`rounded-xl border p-4 ${
                snapshot.locationStatus === "planned"
                  ? "story-status-planned"
                  : "story-status-occurred"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
                  <Compass className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                  第{chapterNumber}章行踪
                </span>
                <StatusPill status={snapshot.locationStatus} />
              </div>
              <p className="mt-2 text-sm font-medium text-[var(--foreground)]">
                {snapshot.location}
              </p>
              <EvidenceButton evidence={snapshot.locationEvidence} onOpenEvidence={onOpenEvidence} />
            </article>

            <article
              className={`rounded-xl border p-4 ${
                snapshot.goalStatus === "planned"
                  ? "story-status-planned"
                  : "story-status-occurred"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
                  <Target className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                  当章目标
                </span>
                <StatusPill status={snapshot.goalStatus} />
              </div>
              <p className="mt-2 text-sm leading-6 text-[var(--foreground)]">{snapshot.goal}</p>
              <EvidenceButton evidence={snapshot.goalEvidence} onOpenEvidence={onOpenEvidence} />
            </article>
          </div>

          {/* 关系变化 */}
          <article className="story-lab-surface p-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
              <Users className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
              <span>关系变化（截至第{chapterNumber}章）</span>
            </div>
            {snapshot.relations.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--muted-foreground)]">
                本章暂无新增关系变动记录（规划阶段待正文补全）。
              </p>
            ) : (
              <ul className="mt-3 space-y-2.5">
                {snapshot.relations.map((rel) => (
                  <li
                    key={`${rel.targetName}-${rel.stance}`}
                    className="story-lab-subsurface p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-[var(--foreground)]">
                        对 {rel.targetName}
                      </span>
                      <StatusPill status={rel.status} />
                    </div>
                    <p className="mt-1 text-xs leading-5 text-[var(--foreground)]/90">
                      {rel.stance}
                    </p>
                    <EvidenceButton evidence={rel.evidence} onOpenEvidence={onOpenEvidence} />
                  </li>
                ))}
              </ul>
            )}
          </article>

          {/* 所知 vs 误信 */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <article className="story-lab-surface p-4">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
                <Eye className="h-4 w-4 text-[var(--success)]" aria-hidden="true" />
                <span>角色所知（有证据）</span>
              </div>
              {snapshot.knownFacts.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--muted-foreground)]">
                  本章无新增已证实信息。
                </p>
              ) : (
                <ul className="mt-3 space-y-2.5">
                  {snapshot.knownFacts.map((fact) => (
                    <li key={fact.id} className="story-lab-subsurface p-3">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs leading-5 text-[var(--foreground)]">{fact.text}</p>
                        <StatusPill status={fact.status} />
                      </div>
                      <EvidenceButton evidence={fact.evidence} onOpenEvidence={onOpenEvidence} />
                    </li>
                  ))}
                </ul>
              )}
            </article>

            <article className="story-lab-surface p-4">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
                <AlertTriangle className="h-4 w-4 text-[var(--warning)]" aria-hidden="true" />
                <span>角色误信 / 认知偏差</span>
              </div>
              {snapshot.misbeliefs.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--muted-foreground)]">
                  本章未记录可证实的角色误信。
                </p>
              ) : (
                <ul className="mt-3 space-y-2.5">
                  {snapshot.misbeliefs.map((mb) => (
                    <li key={mb.id} className="story-lab-subsurface p-3">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-xs leading-5 text-[var(--foreground)]">{mb.text}</p>
                        <StatusPill status={mb.status} />
                      </div>
                      <EvidenceButton evidence={mb.evidence} onOpenEvidence={onOpenEvidence} />
                    </li>
                  ))}
                </ul>
              )}
            </article>
          </div>

          {/* 无证据留白区 */}
          <article className="story-status-no-evidence rounded-xl border p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--foreground)]">
                <HelpCircle className="h-4 w-4 text-[var(--muted-foreground)]" aria-hidden="true" />
                无证据留白（严禁自动补造）
              </span>
              <StatusPill status="no_evidence" />
            </div>
            <ul className="mt-2.5 space-y-1.5">
              {snapshot.noEvidenceGaps.map((gap) => (
                <li key={gap.id} className="text-xs leading-5 text-[var(--muted-foreground)]">
                  • {gap.text}
                </li>
              ))}
            </ul>
          </article>
        </div>
      </div>
    </section>
  );
}
