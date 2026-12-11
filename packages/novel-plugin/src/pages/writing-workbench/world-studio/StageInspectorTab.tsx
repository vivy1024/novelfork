/**
 * 右侧检查器 · 剧情舞台卡标签页（返工计划 §3.8 & §4.0）。
 *
 * 展示并支持新增、编辑、切换与删除 `doc.stages` 条目（含莲花图 main / hub / petal 角色、
 * 章节范围、主角境界、战力范围、核心资源、升级办法、回原图理由 returnHook 及与当前地图的关联）。
 */

import { useMemo, useState } from "react";
import { Bookmark, Check, Plus, Sparkles, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  STAGE_ROLE_LABELS,
  type MapNode,
  type StageCard,
  type WorldAtlasDocument,
} from "./world-map-client-types";

export interface StageInspectorTabProps {
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly onUpdateDocument: (updater: (prev: WorldAtlasDocument) => WorldAtlasDocument) => void;
  readonly onSelectMap: (mapId: string) => void;
}

export function StageInspectorTab({
  doc,
  currentMap,
  onUpdateDocument,
  onSelectMap,
}: StageInspectorTabProps) {
  const [selectedStageId, setSelectedStageId] = useState<string>(() => {
    const linked = doc.stages.find((s) => s.mapIds.includes(currentMap.id));
    return linked?.id ?? doc.stages[0]?.id ?? "";
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newFromChapter, setNewFromChapter] = useState("1");

  const activeStage = useMemo(
    () => doc.stages.find((s) => s.id === selectedStageId) ?? doc.stages.find((s) => s.mapIds.includes(currentMap.id)) ?? doc.stages[0],
    [currentMap.id, doc.stages, selectedStageId],
  );

  const handleCreateStage = () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const fromChapter = Math.max(1, Number.parseInt(newFromChapter, 10) || 1);
    const id = `stage-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
    const created: StageCard = {
      id,
      name: trimmed,
      status: "confirmed",
      source: "author",
      mapIds: [currentMap.id],
      role: "main",
      chapterRange: { from: fromChapter },
      factions: [],
      resources: [],
      rivals: [],
      coreEvents: [],
      evidenceChapters: [],
      provenance: { source: "author", status: "confirmed" },
      authorLocked: true,
    };
    onUpdateDocument((prev) => ({
      ...prev,
      stages: [...prev.stages, created],
      maps: prev.maps.map((m) =>
        m.id === currentMap.id
          ? { ...m, stageIds: [...new Set([...(m.stageIds ?? []), id])] }
          : m,
      ),
    }));
    setSelectedStageId(id);
    setNewName("");
  };

  const updateStage = (stageId: string, patch: Partial<StageCard>) => {
    onUpdateDocument((prev) => ({
      ...prev,
      stages: prev.stages.map((s) => (s.id === stageId ? { ...s, ...patch, authorLocked: true } : s)),
    }));
  };

  const toggleMapLink = (stage: StageCard, mapId: string) => {
    const linked = stage.mapIds.includes(mapId);
    const nextMapIds = linked
      ? stage.mapIds.filter((id) => id !== mapId)
      : [...stage.mapIds, mapId];
    onUpdateDocument((prev) => ({
      ...prev,
      stages: prev.stages.map((s) => (s.id === stage.id ? { ...s, mapIds: nextMapIds, authorLocked: true } : s)),
      maps: prev.maps.map((m) => {
        if (m.id !== mapId) return m;
        const currentIds = m.stageIds ?? [];
        const nextStageIds = linked
          ? currentIds.filter((id) => id !== stage.id)
          : [...new Set([...currentIds, stage.id])];
        return { ...m, stageIds: nextStageIds.length > 0 ? nextStageIds : undefined };
      }),
    }));
  };

  const handleDeleteStage = (stageId: string) => {
    onUpdateDocument((prev) => ({
      ...prev,
      stages: prev.stages.filter((s) => s.id !== stageId),
      maps: prev.maps.map((m) =>
        m.stageIds?.includes(stageId)
          ? { ...m, stageIds: m.stageIds.filter((id) => id !== stageId) }
          : m,
      ),
    }));
    setConfirmDeleteId(null);
    setSelectedStageId("");
  };

  return (
    <div className="space-y-3" data-testid="stage-inspector-tab">
      {/* 新增舞台卡 */}
      <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Bookmark className="size-3.5 text-primary" />
          <span>新增剧情舞台卡</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            aria-label="新舞台名称"
            value={newName}
            onChange={(e) => setNewName(e.currentTarget.value)}
            placeholder="例如：寒门助修 · 樊川"
            className="h-8 flex-1 text-xs"
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCreateStage();
            }}
          />
          <Input
            aria-label="起始章"
            type="number"
            min={1}
            value={newFromChapter}
            onChange={(e) => setNewFromChapter(e.currentTarget.value)}
            className="h-8 w-16 text-xs tabular-nums"
            title="起始章"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 shrink-0 px-2 text-xs"
            onClick={handleCreateStage}
            disabled={!newName.trim()}
            data-testid="stage-create-btn"
          >
            <Plus className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* 舞台列表切换 */}
      {doc.stages.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
          还没有剧情舞台卡。舞台卡记录本阶段地图的章节范围、主角境界、战力天花板、核心资源与回原图钩子；确认后的舞台卡会自动注入写前上下文。
        </p>
      ) : (
        <div className="space-y-1.5">
          <div className="text-2xs font-medium text-muted-foreground">
            全书舞台（<span className="tabular-nums">{doc.stages.length}</span>）
          </div>
          <div className="flex flex-wrap gap-1.5">
            {doc.stages.map((stage) => {
              const isSelected = stage.id === activeStage?.id;
              const isLinkedToCurrent = stage.mapIds.includes(currentMap.id);
              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={() => setSelectedStageId(stage.id)}
                  data-testid={`stage-chip-${stage.id}`}
                  className={`flex items-center gap-1 rounded-md border px-2 py-1 text-2xs transition-colors ${
                    isSelected
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <span>{stage.name}</span>
                  <span className="tabular-nums opacity-75">
                    第{stage.chapterRange.from}{stage.chapterRange.to ? `–${stage.chapterRange.to}` : "+"}章
                  </span>
                  {isLinkedToCurrent ? <span className="size-1.5 rounded-full bg-primary" title="关联当前地图" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 选中舞台编辑区 */}
      {activeStage ? (
        <div className="space-y-2.5 rounded-lg border border-border bg-card p-3 text-xs" data-testid="stage-editor">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Badge variant={activeStage.status === "confirmed" ? "default" : "secondary"} className="text-2xs">
                {activeStage.status === "confirmed" ? "已确认" : "候选"}
              </Badge>
              <Badge variant="outline" className="text-2xs">
                {STAGE_ROLE_LABELS[activeStage.role]}
              </Badge>
            </div>
            <div className="flex items-center gap-1">
              {activeStage.status === "candidate" ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-7 gap-1 text-2xs"
                  onClick={() => updateStage(activeStage.id, { status: "confirmed" })}
                >
                  <Check className="size-3" />
                  确认生效
                </Button>
              ) : null}
              {confirmDeleteId === activeStage.id ? (
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    className="h-7 px-2 text-2xs"
                    onClick={() => handleDeleteStage(activeStage.id)}
                  >
                    确认删
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-7 px-1.5 text-2xs"
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="删除舞台卡"
                  onClick={() => setConfirmDeleteId(activeStage.id)}
                >
                  <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                </Button>
              )}
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-2xs text-muted-foreground">舞台名称</span>
            <Input
              aria-label="舞台名称"
              value={activeStage.name}
              onChange={(e) => updateStage(activeStage.id, { name: e.currentTarget.value })}
              className="h-8 text-xs"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">起始章</span>
              <Input
                aria-label="舞台起始章"
                type="number"
                min={1}
                value={activeStage.chapterRange.from}
                onChange={(e) => {
                  const from = Math.max(1, Number.parseInt(e.currentTarget.value, 10) || 1);
                  updateStage(activeStage.id, {
                    chapterRange: {
                      ...activeStage.chapterRange,
                      from,
                      ...(activeStage.chapterRange.to !== undefined && activeStage.chapterRange.to < from ? { to: from } : {}),
                    },
                  });
                }}
                className="h-8 text-xs tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">结束章（可选）</span>
              <Input
                aria-label="舞台结束章"
                type="number"
                min={activeStage.chapterRange.from}
                value={activeStage.chapterRange.to ?? ""}
                placeholder="持续中"
                onChange={(e) => {
                  const raw = e.currentTarget.value.trim();
                  if (!raw) {
                    updateStage(activeStage.id, { chapterRange: { from: activeStage.chapterRange.from } });
                    return;
                  }
                  const to = Math.max(activeStage.chapterRange.from, Number.parseInt(raw, 10) || activeStage.chapterRange.from);
                  updateStage(activeStage.id, { chapterRange: { from: activeStage.chapterRange.from, to } });
                }}
                className="h-8 text-xs tabular-nums"
              />
            </label>
          </div>

          <div className="space-y-1">
            <span className="text-2xs text-muted-foreground">舞台结构角色（莲花图）</span>
            <div className="flex gap-1">
              {(["main", "hub", "petal"] as const).map((role) => (
                <button
                  key={role}
                  type="button"
                  onClick={() => updateStage(activeStage.id, { role })}
                  className={`flex-1 rounded-md border py-1 text-2xs transition-colors ${
                    activeStage.role === role
                      ? "border-primary bg-primary/10 font-medium text-primary"
                      : "border-border text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {STAGE_ROLE_LABELS[role]}
                </button>
              ))}
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-2xs text-muted-foreground">主角境界区间</span>
            <Input
              aria-label="主角境界区间"
              value={activeStage.protagonistStage ?? ""}
              placeholder="例如：胎息 → 练气三层"
              onChange={(e) => updateStage(activeStage.id, { protagonistStage: e.currentTarget.value || undefined })}
              className="h-8 text-xs"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">战力下限</span>
              <Input
                aria-label="战力下限"
                value={activeStage.powerRange?.low ?? ""}
                placeholder="例如：凡人"
                onChange={(e) => updateStage(activeStage.id, {
                  powerRange: {
                    low: e.currentTarget.value,
                    high: activeStage.powerRange?.high ?? "",
                    ...(activeStage.powerRange?.topCount ? { topCount: activeStage.powerRange.topCount } : {}),
                  },
                })}
                className="h-8 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-2xs text-muted-foreground">战力天花板</span>
              <Input
                aria-label="战力天花板"
                value={activeStage.powerRange?.high ?? ""}
                placeholder="例如：筑基初期"
                onChange={(e) => updateStage(activeStage.id, {
                  powerRange: {
                    low: activeStage.powerRange?.low ?? "",
                    high: e.currentTarget.value,
                    ...(activeStage.powerRange?.topCount ? { topCount: activeStage.powerRange.topCount } : {}),
                  },
                })}
                className="h-8 text-xs"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-2xs text-muted-foreground">升级路径 / 核心收获</span>
            <Textarea
              aria-label="升级路径"
              rows={2}
              value={activeStage.upgradePath ?? ""}
              placeholder="主角在本舞台如何突破、拿到哪些关键资源"
              onChange={(e) => updateStage(activeStage.id, { upgradePath: e.currentTarget.value || undefined })}
              className="text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-2xs text-muted-foreground">回原图钩子（防换图断联）</span>
            <Input
              aria-label="回原图钩子"
              value={activeStage.returnHook ?? ""}
              placeholder="例如：师门旧账 / 留守亲友 / 未开启秘境"
              onChange={(e) => updateStage(activeStage.id, { returnHook: e.currentTarget.value || undefined })}
              className="h-8 text-xs"
            />
          </label>

          {/* 关联地图切换 */}
          <div className="space-y-1.5 border-t border-border pt-2">
            <div className="flex items-center justify-between">
              <span className="text-2xs text-muted-foreground">关联地图（点名称可跳转）</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-6 px-2 text-2xs"
                onClick={() => toggleMapLink(activeStage, currentMap.id)}
              >
                <Sparkles className="mr-1 size-3" />
                {activeStage.mapIds.includes(currentMap.id) ? "取消关联当前图" : "关联当前图"}
              </Button>
            </div>
            <div className="flex flex-wrap gap-1">
              {activeStage.mapIds.length === 0 ? (
                <span className="text-2xs text-muted-foreground">尚未关联地图</span>
              ) : (
                activeStage.mapIds.map((mapId) => {
                  const target = doc.maps.find((m) => m.id === mapId);
                  if (!target) return null;
                  return (
                    <button
                      key={mapId}
                      type="button"
                      onClick={() => onSelectMap(mapId)}
                      className="rounded border border-border bg-muted/50 px-2 py-0.5 text-2xs text-foreground hover:border-primary"
                    >
                      {target.name}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
