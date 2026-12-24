import { Component, type ReactNode } from "react";
import { ChevronDown, Earth, Map as MapIcon, Play, Theater } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type AtlasView = "map" | "earth" | "playback" | "rehearsal";

const labels = { map: "地图", earth: "离线地球", playback: "二维回放", rehearsal: "角色试演" };

export function AtlasViewMenu({ view, onChange, allowEarth, playbackHint, rehearsalHint }: {
  view: AtlasView;
  onChange: (view: AtlasView) => void;
  allowEarth: boolean;
  playbackHint?: string;
  rehearsalHint?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" aria-label={`切换视图：${labels[view]}`}>
          {labels[view]}<ChevronDown data-icon="inline-end" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>查看方式</DropdownMenuLabel>
        <DropdownMenuGroup>
          <DropdownMenuItem className="min-h-8" onSelect={() => onChange("map")}><MapIcon />世界地图</DropdownMenuItem>
          {allowEarth && <DropdownMenuItem className="min-h-8" onSelect={() => onChange("earth")}><Earth />离线地球</DropdownMenuItem>}
          <DropdownMenuItem className="min-h-8" disabled={!!playbackHint} onSelect={() => onChange("playback")}>
            <Play />二维回放{playbackHint && <span className="text-xs">· {playbackHint}</span>}
          </DropdownMenuItem>
          <DropdownMenuItem className="min-h-8" disabled={!!rehearsalHint} onSelect={() => onChange("rehearsal")}>
            <Theater />角色试演{rehearsalHint && <span className="text-xs">· {rehearsalHint}</span>}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 可选图形模块加载失败不应卸下地图编辑器的草稿和命令栈。 */
export class AtlasViewBoundary extends Component<{ children: ReactNode } & ({ onExit: () => void; onRetry?: never } | { onRetry: () => void; onExit?: never }), { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-sm">
        画布加载失败，未保存的地图改动仍在。
        <Button type="button" variant="outline" onClick={this.props.onRetry ?? this.props.onExit}>{this.props.onRetry ? "重新加载画布" : "返回地图"}</Button>
      </div>
    ) : this.props.children;
  }
}
