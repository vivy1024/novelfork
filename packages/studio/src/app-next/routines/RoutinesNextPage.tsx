import { useEffect, useState } from "react";

import { RuntimePageMount } from "../runtime/RuntimePageMount";
import { RUNTIME_PAGE_SECTIONS } from "../runtime/runtime-page-sections";
import type { RoutinesRoute, ShellBookItem } from "../shell/shell-route";
import { NOVELFORK_ROUTINES_EXTENSION } from "./novelfork-routines-extension";

const RUNTIME_ROUTINES_ROOT = RUNTIME_PAGE_SECTIONS.routines;

export interface RoutinesNextPageProps {
	readonly route: RoutinesRoute;
	readonly onNavigate: (route: RoutinesRoute) => void;
	/** Runtime 原页要去 /routines 以外的 Runtime 路径（叙述者、设置……），由外壳决定去哪。 */
	readonly onNavigateRuntimePath: (path: string) => void;
	/** 兼容保留，书内工作流已统一收口到单书「工作流编排」。 */
	readonly books?: readonly ShellBookItem[];
	readonly selectedBookId?: string | null;
	readonly onSelectBook?: (bookId: string) => void;
}

/**
 * 通用套路页（Runtime 原生套路页）。
 *
 * 按书的写章工作流已统一收口到单书内的「工作流编排」，此处不再提供重复的选书工作流页签。
 */
export function RoutinesNextPage({
	route,
	onNavigate,
	onNavigateRuntimePath,
}: RoutinesNextPageProps) {
	const routeRuntimePath = "path" in route && route.path ? route.path : RUNTIME_ROUTINES_ROOT;
	const [lastRuntimePath, setLastRuntimePath] = useState(routeRuntimePath);

	useEffect(() => {
		setLastRuntimePath(routeRuntimePath);
	}, [routeRuntimePath]);

	return (
		<section aria-label="通用套路" data-testid="routines-page" className="flex h-full min-h-0 w-full flex-col">
			<h1 className="sr-only">通用套路</h1>
			<div className="min-h-0 flex-1" data-testid="routines-runtime-page">
				<RuntimePageMount
					section="routines"
					hostExtension={NOVELFORK_ROUTINES_EXTENSION}
					path={routeRuntimePath ?? lastRuntimePath}
					onPathChange={(path) => onNavigate({ kind: "routines", path })}
					onNavigateOutside={onNavigateRuntimePath}
				/>
			</div>
		</section>
	);
}
