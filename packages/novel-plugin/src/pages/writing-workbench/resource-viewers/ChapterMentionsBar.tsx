/**
 * ChapterMentionsBar —— 稿纸底部的实体提及圆片条。
 *
 * 纯前端匹配：宿主传入的实体名单（规范名 + 别名）对当前正文做一次扫描，
 * 毫秒级出结果，零网络零 Token。按 人物 / 地点 / 势力·物品 分组展示胶囊；
 * 点击在右栏开设定卡（不切走稿纸），长按需求外的次要操作「定位到正文」
 * 合并进右键之外的第二颗小按钮——保持每颗胶囊单职责。
 */

import { useMemo } from "react";
import { Crosshair, User, MapPin, Shield } from "lucide-react";
import type { MentionEntity } from "../ide/EntityMentionExtension";

export interface ChapterMentionsBarProps {
  readonly entities: readonly MentionEntity[];
  readonly content: string;
  /** 点击胶囊：在右栏设定卡打开该实体（host 决定开卡方式）。 */
  readonly onOpenEntity?: (entity: MentionEntity) => void;
  /** 点击定位：滚动到正文中该实体第一次出现的位置。 */
  readonly onLocateEntity?: (entity: MentionEntity) => void;
}

export interface MentionMatch {
  readonly entity: MentionEntity;
  /** 正文中第一次出现的字符偏移（用于排序与定位）。 */
  readonly firstOffset: number;
  readonly count: number;
}

/** 正文中的提及匹配：规范化名 + 全部别名，按首次出现位置排序。 */
export function matchMentionsInText(
  content: string,
  entities: readonly MentionEntity[],
): readonly MentionMatch[] {
  if (!content || entities.length === 0) return [];
  const matches: MentionMatch[] = [];
  for (const entity of entities) {
    const names = [entity.name, ...(entity.aliases ?? [])].filter((name) => name && name.length >= 2);
    let firstOffset = -1;
    let count = 0;
    for (const name of names) {
      let at = content.indexOf(name);
      while (at !== -1) {
        count += 1;
        if (firstOffset === -1 || at < firstOffset) firstOffset = at;
        at = content.indexOf(name, at + name.length);
      }
    }
    if (count > 0 && firstOffset !== -1) {
      matches.push({ entity, firstOffset, count });
    }
  }
  return matches.sort((a, b) => a.firstOffset - b.firstOffset);
}

type MentionGroup = "character" | "location" | "faction-item";

function groupOf(entity: MentionEntity): MentionGroup {
  const raw = (entity.entityType ?? "").toLowerCase();
  if (raw === "location" || raw === "place" || raw === "geography") return "location";
  if (raw === "faction" || raw === "organization" || raw === "item" || raw === "prop") return "faction-item";
  return "character";
}

const GROUP_META: Record<MentionGroup, { readonly label: string; readonly Icon: typeof User }> = {
  character: { label: "人物", Icon: User },
  location: { label: "地点", Icon: MapPin },
  "faction-item": { label: "势力·物品", Icon: Shield },
};

export function ChapterMentionsBar({
  entities,
  content,
  onOpenEntity,
  onLocateEntity,
}: ChapterMentionsBarProps) {
  const matches = useMemo(() => matchMentionsInText(content, entities), [content, entities]);

  const grouped = useMemo(() => {
    const buckets: Record<MentionGroup, MentionMatch[]> = { character: [], location: [], "faction-item": [] };
    for (const match of matches) buckets[groupOf(match.entity)].push(match);
    return buckets;
  }, [matches]);

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto" aria-label="本章提及" data-testid="chapter-mentions-bar">
      <span className="shrink-0 text-muted-foreground">本章提及</span>
      {matches.length === 0 ? (
        <span className="text-muted-foreground/70">暂无已登记的提及</span>
      ) : (
        (Object.keys(GROUP_META) as MentionGroup[]).map((group) => {
          const bucket = grouped[group];
          if (bucket.length === 0) return null;
          const { label, Icon } = GROUP_META[group];
          return (
            <span key={group} className="inline-flex shrink-0 items-center gap-1">
              <span className="inline-flex items-center gap-0.5 text-muted-foreground/80">
                <Icon className="size-3" strokeWidth={1.65} />
                <span className="text-2xs">{label}</span>
              </span>
              {bucket.map((match) => (
                <span
                  key={match.entity.name}
                  className="inline-flex shrink-0 items-center rounded-full bg-primary/6 ring-1 ring-primary/15 transition-colors hover:bg-primary/10"
                  data-testid={`mention-chip-${match.entity.name}`}
                >
                  <button
                    type="button"
                    className="inline-flex h-6 items-center gap-1 rounded-l-full pl-2 pr-1 text-2xs text-primary"
                    onClick={() => onOpenEntity?.(match.entity)}
                    title={`在右栏打开「${match.entity.name}」设定卡（本章出现 ${match.count} 次）`}
                  >
                    {match.entity.name}
                    {/* 计数不进可访问名：胶囊的名字保持干净的实体名，次数交给 title 说明 */}
                    <span aria-hidden="true" className="tabular-nums text-primary/60">×{match.count}</span>
                  </button>
                  {onLocateEntity ? (
                    <button
                      type="button"
                      aria-label={`定位到正文中的${match.entity.name}`}
                      className="inline-flex h-6 items-center rounded-r-full pr-1.5 text-primary/50 transition-colors hover:text-primary"
                      onClick={() => onLocateEntity(match.entity)}
                    >
                      <Crosshair className="size-3" strokeWidth={1.65} />
                    </button>
                  ) : null}
                </span>
              ))}
            </span>
          );
        })
      )}
    </div>
  );
}
