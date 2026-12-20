import { useEffect, useState } from "react";
import { BookMarked, Moon, Sun } from "lucide-react";
import { CharacterMemoryLab } from "./CharacterMemoryLab";
import { DeconstructPracticeLab } from "./DeconstructPracticeLab";
import { EvidenceDrawer } from "./EvidenceDrawer";
import { OutlineForeshadowLab } from "./OutlineForeshadowLab";
import { ReadingExperiment } from "./ReadingExperiment";
import { SAMPLE_BOOK } from "./sample-book-data";
import type { EvidenceRef, LabTabId, StoryLabThemeId } from "./types";

const LAB_TABS: ReadonlyArray<{ id: LabTabId; code: string; label: string }> = [
  { id: "b2", code: "B2", label: "人物与记忆" },
  { id: "b3", code: "B3", label: "大纲与伏笔" },
  { id: "b4", code: "B4", label: "拆书与练笔" },
  { id: "b5", code: "B5", label: "文学审读对照" },
];

const THEME_OPTIONS: ReadonlyArray<{ id: StoryLabThemeId; label: string }> = [
  { id: "gaozhi", label: "绿格稿纸" },
  { id: "shuhan", label: "书函藏青" },
  { id: "yegeng", label: "夜更烛光" },
  { id: "zhusha", label: "朱砂印谱" },
  { id: "ruyao", label: "天青汝窑" },
];

export function StoryLabApp() {
  const [activeTab, setActiveTab] = useState<LabTabId>("b2");
  const [theme, setTheme] = useState<StoryLabThemeId>("gaozhi");
  const [isDark, setIsDark] = useState<boolean>(false);
  const [activeEvidence, setActiveEvidence] = useState<EvidenceRef | null>(null);

  useEffect(() => {
    document.documentElement.dataset.nfStyle = theme;
    document.documentElement.classList.toggle("dark", isDark);
  }, [theme, isDark]);

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = LAB_TABS.findIndex((t) => t.id === activeTab);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setActiveTab(LAB_TABS[(currentIndex + 1) % LAB_TABS.length].id);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setActiveTab(LAB_TABS[(currentIndex - 1 + LAB_TABS.length) % LAB_TABS.length].id);
    }
  };

  return (
    <div className="story-lab-root flex min-h-screen flex-col">
      {/* 顶栏：品牌、隔离标识、五主题与明暗切换 */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--card)]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <BookMarked className="h-5 w-5 shrink-0 text-[var(--primary)]" aria-hidden="true" />
            <h1 className="story-lab-display text-base font-semibold sm:text-lg">
              NovelFork Story Lab
            </h1>
            <span className="story-badge-occurred rounded-full px-2.5 py-0.5 text-2xs font-medium">
              隔离样书：《{SAMPLE_BOOK.title}》
            </span>
            <span className="story-badge-no-evidence hidden rounded-full px-2 py-0.5 text-2xs sm:inline-block">
              仅 Vite dev 隔离实验 · 构建不发布
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="story-lab-theme-select" className="sr-only">
              切换书房主题
            </label>
            <select
              id="story-lab-theme-select"
              value={theme}
              onChange={(e) => setTheme(e.target.value as StoryLabThemeId)}
              className="story-lab-hit rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 text-xs font-medium text-[var(--foreground)]"
            >
              {THEME_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  主题：{opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setIsDark((v) => !v)}
              aria-pressed={isDark}
              className="story-lab-hit story-transition inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--secondary)] px-3 text-xs font-medium text-[var(--foreground)] hover:bg-[var(--accent)]"
            >
              {isDark ? (
                <>
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>浅色</span>
                </>
              ) : (
                <>
                  <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>深色</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* 实验切换 Tab 栏 */}
        <div className="mx-auto max-w-7xl px-4 pb-2.5 sm:px-6">
          <div
            role="tablist"
            aria-label="设计实验切换"
            onKeyDown={handleTabKeyDown}
            className="flex flex-wrap gap-1.5"
          >
            {LAB_TABS.map((tab) => {
              const active = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`story-lab-hit story-transition inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium sm:text-sm ${
                    active
                      ? "bg-[var(--primary)] text-[var(--primary-foreground)] shadow-sm"
                      : "border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:bg-[var(--accent)]"
                  }`}
                >
                  <span className="story-lab-mono font-semibold">{tab.code}</span>
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* 主内容区 */}
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6 sm:py-6">
        {activeTab === "b2" ? (
          <CharacterMemoryLab onOpenEvidence={setActiveEvidence} />
        ) : null}
        {activeTab === "b3" ? (
          <OutlineForeshadowLab onOpenEvidence={setActiveEvidence} />
        ) : null}
        {activeTab === "b4" ? (
          <DeconstructPracticeLab onOpenEvidence={setActiveEvidence} />
        ) : null}
        {activeTab === "b5" ? (
          <ReadingExperiment
            book={SAMPLE_BOOK}
            theme={theme}
            isDark={isDark}
            onOpenEvidence={setActiveEvidence}
          />
        ) : null}
      </main>

      {/* 全局只读原文证据抽屉 */}
      <EvidenceDrawer evidence={activeEvidence} onClose={() => setActiveEvidence(null)} />
    </div>
  );
}
