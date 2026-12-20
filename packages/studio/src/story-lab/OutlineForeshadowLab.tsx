import { useMemo, useState } from "react";
import { GitBranch, Layers, Link2, Minus, Plus, RotateCcw, Sparkles } from "lucide-react";
import { CAUSAL_NODES, FORESHADOW_ITEMS, SAMPLE_BOOK, SAMPLE_CHAPTERS } from "./sample-book-data";
import type { EvidenceRef, FactStatus } from "./types";

interface OutlineForeshadowLabProps {
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

type ZoomLevel = "volume" | "chapter" | "scene";
type StatusFilter = "all" | "occurred" | "planned";
type TrackFilter = "all" | "main" | "sub_chen" | "long_su";

const TRACK_LABELS: Record<TrackFilter, string> = {
  all: "全部线索",
  main: "主线 · 雾钟与准归",
  sub_chen: "支线 · 老陈旧债",
  long_su: "长线 · 苏晚帕角钟纹",
};

function StatusTag({ status }: { status: FactStatus }) {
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

export function OutlineForeshadowLab({ onOpenEvidence }: OutlineForeshadowLabProps) {
  const [zoomLevel, setZoomLevel] = useState<ZoomLevel>("chapter");
  const [scalePercent, setScalePercent] = useState<number>(100);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [trackFilter, setTrackFilter] = useState<TrackFilter>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>("n-ch1-name");

  const filteredNodes = useMemo(() => {
    return CAUSAL_NODES.filter((node) => {
      if (statusFilter !== "all" && node.status !== statusFilter) return false;
      if (trackFilter !== "all" && node.track !== trackFilter) return false;
      return true;
    });
  }, [statusFilter, trackFilter]);

  const relatedNodeIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedNodeId) return set;
    set.add(selectedNodeId);
    const selected = CAUSAL_NODES.find((n) => n.id === selectedNodeId);
    if (selected) {
      for (const target of selected.causes) set.add(target);
    }
    for (const node of CAUSAL_NODES) {
      if (node.causes.includes(selectedNodeId)) set.add(node.id);
    }
    return set;
  }, [selectedNodeId]);

  const selectedNode = CAUSAL_NODES.find((n) => n.id === selectedNodeId) ?? null;

  return (
    <section aria-label="B3 大纲与伏笔实验" className="space-y-5">
      {/* 顶部控制栏：语义缩放 + 比例缩放 + 状态/线索筛选 */}
      <div className="story-lab-surface p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="story-lab-display text-lg font-semibold">
                B3 · 可缩放卷章因果与伏笔网
              </h2>
              <span className="story-badge-occurred rounded-full px-2 py-0.5 text-xs">
                实线 = 已发生
              </span>
              <span className="story-badge-planned rounded-full px-2 py-0.5 text-xs">
                虚线 = 规划
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              切换卷级 / 章节因果 / 场景与伏笔粒度，点击节点高亮上下游因果，并直达《雾港巡夜人》原文证据。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* 语义缩放 */}
            <div
              role="group"
              aria-label="结构粒度缩放"
              className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--muted)] p-0.5"
            >
              {(
                [
                  ["volume", "卷级总览"],
                  ["chapter", "章节因果"],
                  ["scene", "场景与伏笔"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={zoomLevel === id}
                  onClick={() => setZoomLevel(id)}
                  className={`story-lab-hit story-transition rounded-md px-2.5 text-xs font-medium ${
                    zoomLevel === id
                      ? "bg-[var(--primary)] text-[var(--primary-foreground)]"
                      : "text-[var(--foreground)] hover:bg-[var(--accent)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* 比例缩放 */}
            <div
              role="group"
              aria-label="画布比例缩放"
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--card)] px-1.5 py-0.5"
            >
              <button
                type="button"
                aria-label="缩小画布"
                onClick={() => setScalePercent((v) => Math.max(80, v - 10))}
                className="story-lab-hit inline-flex items-center justify-center rounded px-1.5 hover:bg-[var(--accent)]"
              >
                <Minus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span
                className="story-lab-mono min-w-[42px] text-center text-xs font-medium"
                data-testid="outline-zoom-percent"
              >
                {scalePercent}%
              </span>
              <button
                type="button"
                aria-label="放大画布"
                onClick={() => setScalePercent((v) => Math.min(120, v + 10))}
                className="story-lab-hit inline-flex items-center justify-center rounded px-1.5 hover:bg-[var(--accent)]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="重置缩放"
                onClick={() => setScalePercent(100)}
                className="story-lab-hit inline-flex items-center justify-center rounded px-1.5 text-[var(--muted-foreground)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* 筛选条 */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
          <span className="text-xs font-medium text-[var(--muted-foreground)]">状态筛选：</span>
          {(
            [
              ["all", "全部"],
              ["occurred", "仅已发生 (1–3章)"],
              ["planned", "仅规划 (第4章)"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={statusFilter === id}
              onClick={() => setStatusFilter(id)}
              className={`story-transition min-h-[32px] rounded-md px-2.5 text-xs font-medium ${
                statusFilter === id
                  ? "bg-[var(--secondary)] text-[var(--foreground)] ring-1 ring-[var(--primary)]"
                  : "border border-[var(--border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
              }`}
            >
              {label}
            </button>
          ))}

          <span className="ml-2 text-xs font-medium text-[var(--muted-foreground)]">线索：</span>
          {(Object.keys(TRACK_LABELS) as TrackFilter[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={trackFilter === key}
              onClick={() => setTrackFilter(key)}
              className={`story-transition min-h-[32px] rounded-md px-2.5 text-xs font-medium ${
                trackFilter === key
                  ? "bg-[var(--secondary)] text-[var(--foreground)] ring-1 ring-[var(--primary)]"
                  : "border border-[var(--border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
              }`}
            >
              {TRACK_LABELS[key]}
            </button>
          ))}
        </div>
      </div>

      {/* 可缩放结构画布 */}
      <div className="story-canvas-grid overflow-x-auto rounded-xl border border-[var(--border)] p-4 sm:p-5">
        <div
          style={{
            transform: `scale(${scalePercent / 100})`,
            transformOrigin: "top left",
            width: `${Math.round((10000 / scalePercent))}%`,
          }}
          className="space-y-4"
        >
          {/* 卷级总览卡片（始终显示，卷级模式展开） */}
          <div className="story-lab-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                <h3 className="story-lab-display text-base font-semibold">
                  {SAMPLE_BOOK.volumeTitle}（第1–4章）
                </h3>
              </div>
              <span className="story-lab-mono text-xs text-[var(--muted-foreground)]">
                已完成 3 / 4 章 · 待写 1 章
              </span>
            </div>
            <p className="mt-1.5 text-xs leading-6 text-[var(--muted-foreground)]">
              卷目标：查清雾钟与准归名册的交易，拒绝用下一个人的命替旧债。核心命题：只有承认旧债并拒绝把代价转嫁给无辜者，才可能从循环里救人。
            </p>
          </div>

          {/* 卷级模式：紧凑4章卡片 */}
          {zoomLevel === "volume" ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              {SAMPLE_CHAPTERS.filter(
                (ch) => statusFilter === "all" || ch.status === statusFilter,
              ).map((ch) => (
                <article
                  key={ch.number}
                  className={`rounded-xl border p-4 ${
                    ch.status === "occurred" ? "story-status-occurred" : "story-status-planned"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="story-lab-mono text-xs font-semibold">第{ch.number}章</span>
                    <StatusTag status={ch.status} />
                  </div>
                  <h4 className="story-lab-display mt-1 text-base font-semibold">{ch.title}</h4>
                  <p className="mt-2 text-xs leading-5 text-[var(--foreground)]/90">
                    <strong>目标：</strong>
                    {ch.goal}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                    <strong>钩子：</strong>
                    {ch.hook}
                  </p>
                </article>
              ))}
            </div>
          ) : (
            /* 章节因果 / 场景与伏笔模式：按章分栏展示因果节点 */
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
              {SAMPLE_CHAPTERS.filter(
                (ch) => statusFilter === "all" || ch.status === statusFilter,
              ).map((ch) => {
                const nodes = filteredNodes.filter((n) => n.chapterNumber === ch.number);
                return (
                  <div
                    key={ch.number}
                    className={`rounded-xl border p-3.5 ${
                      ch.status === "occurred"
                        ? "border-[var(--border)] bg-[var(--card)]/90"
                        : "border-dashed border-[var(--info)]/50 bg-[var(--card)]/75"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
                      <div>
                        <span className="story-lab-mono text-xs font-semibold text-[var(--primary)]">
                          第{ch.number}章
                        </span>
                        <h4 className="story-lab-display text-sm font-semibold">{ch.title}</h4>
                      </div>
                      <StatusTag status={ch.status} />
                    </div>

                    <div className="mt-3 space-y-2.5">
                      {nodes.length === 0 ? (
                        <p className="text-xs text-[var(--muted-foreground)]">
                          当前筛选条件下本章无节点。
                        </p>
                      ) : (
                        nodes.map((node) => {
                          const isSelected = node.id === selectedNodeId;
                          const isRelated = relatedNodeIds.has(node.id);
                          const dimmed = Boolean(selectedNodeId && !isRelated);
                          return (
                            <div
                              key={node.id}
                              className={`story-transition rounded-lg border p-3 ${
                                node.status === "planned"
                                  ? "story-status-planned"
                                  : "story-status-occurred"
                              } ${isSelected ? "ring-2 ring-[var(--primary)]" : ""} ${
                                dimmed ? "opacity-45" : "opacity-100"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedNodeId((prev) => (prev === node.id ? null : node.id))
                                }
                                className="w-full text-left"
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="text-xs font-semibold text-[var(--foreground)]">
                                    {node.title}
                                  </span>
                                </div>
                                <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                                  {node.summary}
                                </p>
                              </button>

                              {zoomLevel === "scene" && node.causes.length > 0 ? (
                                <div className="mt-2 flex items-center gap-1 text-2xs text-[var(--primary)]">
                                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  <span>
                                    触发下游 {node.causes.length} 处因果
                                  </span>
                                </div>
                              ) : null}

                              {node.evidence ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenEvidence(node.evidence!)}
                                  className="story-transition mt-2 inline-flex min-h-[32px] items-center gap-1 rounded border border-[var(--border)] bg-[var(--card)] px-2 py-0.5 text-2xs font-medium text-[var(--foreground)] hover:border-[var(--primary)] hover:bg-[var(--accent)]"
                                >
                                  <Link2 className="h-3 w-3 text-[var(--primary)]" aria-hidden="true" />
                                  <span>{node.evidence.label}</span>
                                </button>
                              ) : null}
                            </div>
                          );
                        })
                      )}

                      {/* 第4章规划场景列表（仅场景粒度展示） */}
                      {zoomLevel === "scene" && ch.scenes ? (
                        <div className="story-status-planned rounded-lg border p-2.5">
                          <div className="text-2xs font-semibold text-[var(--info)]">
                            规划场景拆解（未成文）
                          </div>
                          <ul className="mt-1.5 space-y-1 text-2xs leading-5 text-[var(--foreground)]/85">
                            {ch.scenes.map((scene, idx) => (
                              <li key={idx}>
                                {idx + 1}. {scene}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 选中节点的因果链摘要 */}
          {selectedNode ? (
            <div className="story-lab-surface flex flex-wrap items-center justify-between gap-3 p-3.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
                <span className="font-semibold">当前聚焦因果：</span>
                <span>{selectedNode.title}</span>
                <StatusTag status={selectedNode.status} />
                <span className="text-[var(--muted-foreground)]">
                  （已高亮关联节点 {relatedNodeIds.size} 个）
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                className="story-transition min-h-[32px] rounded-md border border-[var(--border)] bg-[var(--secondary)] px-2.5 text-xs hover:bg-[var(--accent)]"
              >
                清除因果聚焦
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {/* 伏笔埋设与兑现追踪表 */}
      <div className="story-lab-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--primary)]" aria-hidden="true" />
            <h3 className="story-lab-display text-base font-semibold">
              伏笔埋设、兑现与连续性追踪
            </h3>
          </div>
          <span className="text-xs text-[var(--muted-foreground)]">
            明确区分已呼应、规划回收、无实证长线与连续性误差
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          {FORESHADOW_ITEMS.map((item) => (
            <article
              key={item.id}
              className={`rounded-xl border p-4 ${
                item.factStatus === "occurred"
                  ? "story-status-occurred"
                  : item.factStatus === "planned"
                    ? "story-status-planned"
                    : "story-status-no-evidence"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-[var(--foreground)]">{item.title}</h4>
                <div className="flex items-center gap-1.5">
                  {item.status === "continuity_bug" ? (
                    <span className="story-badge-warning rounded-full px-2 py-0.5 text-2xs font-medium">
                      连续性误差
                    </span>
                  ) : null}
                  <StatusTag status={item.factStatus} />
                </div>
              </div>
              <p className="story-lab-mono mt-1 text-2xs text-[var(--muted-foreground)]">
                埋设：第{item.plantedChapter}章 · 目标：{item.payoffTarget}
              </p>
              <p className="mt-2 text-xs leading-5 text-[var(--foreground)]/90">
                {item.plantedNote}
              </p>
              <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">
                进展：{item.currentProgress}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onOpenEvidence(item.plantedEvidence)}
                  className="story-transition inline-flex min-h-[32px] items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--card)] px-2.5 text-xs hover:border-[var(--primary)] hover:bg-[var(--accent)]"
                >
                  <Link2 className="h-3 w-3 text-[var(--primary)]" aria-hidden="true" />
                  <span>{item.plantedEvidence.label}</span>
                </button>
                {item.progressEvidence ? (
                  <button
                    type="button"
                    onClick={() => onOpenEvidence(item.progressEvidence!)}
                    className="story-transition inline-flex min-h-[32px] items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--card)] px-2.5 text-xs hover:border-[var(--primary)] hover:bg-[var(--accent)]"
                  >
                    <Link2 className="h-3 w-3 text-[var(--primary)]" aria-hidden="true" />
                    <span>{item.progressEvidence.label}</span>
                  </button>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
