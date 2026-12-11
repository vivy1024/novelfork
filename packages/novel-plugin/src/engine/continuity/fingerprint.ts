/**
 * 告警稳定指纹。
 *
 * 豁免按指纹匹配，所以指纹必须满足两条：
 * 1. 同一成因每次检查算出同一个指纹（结果排序、时间戳、随机 id 一律不参与）；
 * 2. 不同成因的指纹尽可能不同（成因字段全部入哈希，宁可窄不可宽）。
 *
 * 指纹只覆盖「成因身份」（检查类型 + 实体 + 章号 + 关键值），不覆盖措辞——
 * 文案日后润色不该让作者的豁免失效。
 */

/** FNV-1a 32 位哈希（确定性、零依赖、毫秒级）；输出 8 位十六进制。 */
export function stableHash32(text: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index);
		// 乘 16777619（FNV prime），用位移保持 32 位整数运算。
		hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

function cleanPart(value: string | number | undefined | null): string {
	if (value === undefined || value === null) return "";
	return String(value).trim().replace(/\s+/gu, " ").toLowerCase();
}

/**
 * 由成因字段计算指纹。parts 顺序固定由调用方保证；空段保留占位，
 * 避免 [a, "", b] 与 [a, b, ""] 撞车（用长度前缀编码）。
 */
export function continuityFingerprint(kind: string, ...parts: ReadonlyArray<string | number | undefined | null>): string {
	const cleaned = parts.map(cleanPart);
	const encoded = cleaned.map((part) => `${part.length}:${part}`).join("|");
	return `${kind}-${stableHash32(encoded)}`;
}
