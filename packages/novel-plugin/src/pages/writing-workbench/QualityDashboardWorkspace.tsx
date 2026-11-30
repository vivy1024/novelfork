/**
 * 全书体检与质检工作台（精简 3 平级 Tab，消除 7 Tab 套二层 Tab 叠床架屋）：
 * - 全书体检（质量趋势 + 健康四指标 + 一致性检查）
 * - 节奏张力（章节张力柱状图，点击跳章）
 * - 投稿自检（敏感词与平台规范风险自检）
 *
 * 原冗余项「全书治理体检」「故事状态总览」已移除，「历史与备份」归入本书设置。
 */

import { lazy, Suspense, useState } from "react";
import {
  Activity,
  FileCheck2,
  Loader2,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { QualityCenterPanel } from "./panels/QualityCenterPanel";

const TensionCurvePanel = lazy(() => import("./TensionCurvePanel").then((m) => ({ default: m.TensionCurvePanel })));
const CompliancePanel = lazy(() => import("./CompliancePanel").then((m) => ({ default: m.CompliancePanel })));

export type QualityDashboardTabId = "quality" | "tension" | "compliance";

export interface QualityDashboardWorkspaceProps {
  readonly bookId: string;
  readonly bookPlatform?: string;
  readonly repositoryPath?: string;
  readonly currentChapter?: number;
  readonly initialTab?: QualityDashboardTabId;
  readonly onJumpToChapter?: (chapterNumber: number) => void;
  readonly onOpenJingweiEntry?: (entryId: string) => boolean;
}

const DASHBOARD_TABS: readonly {
  readonly id: QualityDashboardTabId;
  readonly label: string;
  readonly icon: LucideIcon;
}[] = [
  { id: "quality", label: "全书体检", icon: SlidersHorizontal },
  { id: "tension", label: "节奏张力", icon: Activity },
  { id: "compliance", label: "投稿自检", icon: FileCheck2 },
];

function LoadingFallback() {
  return (
    <div className="flex items-center justify-center py-12 text-xs text-muted-foreground">
      <Loader2 className="mr-2 size-4 animate-spin" />
      加载中…
    </div>
  );
}

export function QualityDashboardWorkspace({
  bookId,
  bookPlatform,
  currentChapter,
  initialTab = "quality",
  onJumpToChapter,
  onOpenJingweiEntry,
}: QualityDashboardWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<QualityDashboardTabId>(initialTab);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="quality-dashboard-workspace">
      <nav
        className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-card/70 px-4 py-2"
        role="tablist"
        aria-label="全书体检"
      >
        {DASHBOARD_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              data-testid={`quality-dashboard-tab-${tab.id}`}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors",
                active
                  ? "bg-primary/12 font-semibold text-primary shadow-2xs"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <Icon className="size-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1160px]">
          {activeTab === "quality" ? (
            <QualityCenterPanel
              bookId={bookId}
              currentChapter={currentChapter}
              onJumpToChapter={onJumpToChapter}
              onOpenJingweiEntry={onOpenJingweiEntry}
            />
          ) : null}
          {activeTab === "tension" ? (
            <Suspense fallback={<LoadingFallback />}>
              <TensionCurvePanel bookId={bookId} onJumpToChapter={onJumpToChapter} />
            </Suspense>
          ) : null}
          {activeTab === "compliance" ? (
            <Suspense fallback={<LoadingFallback />}>
              <CompliancePanel bookId={bookId} bookPlatform={bookPlatform} />
            </Suspense>
          ) : null}
        </div>
      </div>
    </div>
  );
}
