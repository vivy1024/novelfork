/** Filters for a passive listener on Runtime's existing narrator connection. */
export interface NarratorWsListenerOptions {
	narratorIds?: string[];
	types?: string[];
}

/** Opaque to consumers; pass it back to removeListener. */
export interface NarratorWsListenerHandle {
	/** @internal */ readonly _id: number;
}

export interface NarratorWsSubscriptionHandle {
	/** @internal */ readonly _id: number;
}

export interface NarratorWsManagerContract {
	addListener(
		options: NarratorWsListenerOptions,
		callback: (data: Record<string, unknown>) => void,
	): NarratorWsListenerHandle;
	removeListener(handle: NarratorWsListenerHandle): void;
	/**
	 * "list" 级订阅：让该叙述者频道的实时帧送达本连接，但不拉消息快照、不动游标。
	 * 返回句柄必须交还 unsubscribe()；订阅是引用计数的，与 Dock 的订阅不冲突。
	 */
	subscribe(narratorIds: string[]): NarratorWsSubscriptionHandle;
	unsubscribe(handle: NarratorWsSubscriptionHandle): void;
}

/** Compile-time contract; Vite and Vitest use the same singleton as NarratorDock. */
export declare const narratorWSManager: NarratorWsManagerContract;
