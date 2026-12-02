/**
 * 世界地图对外兼容入口 — WorldMapStudio。
 *
 * 保持 `WorldMapStudio` 及其 props `{ bookId, className?, focusEntryId?, onOpenEntry? }`
 * 与 `CanonicalTreesPanel.tsx` 的挂载签名 100% 兼容，内部装配全新的分层地图外壳 `WorldAtlasShell`。
 */

import { ReactFlowProvider } from "@xyflow/react";

import { WorldAtlasShell, type WorldAtlasShellProps } from "./WorldAtlasShell";

export type WorldMapStudioProps = WorldAtlasShellProps;

export function WorldMapStudio(props: WorldMapStudioProps) {
  return (
    <ReactFlowProvider key={props.bookId}>
      <WorldAtlasShell {...props} />
    </ReactFlowProvider>
  );
}
