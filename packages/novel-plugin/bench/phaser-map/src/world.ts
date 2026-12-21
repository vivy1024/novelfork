import { Delaunay } from "d3-delaunay";
import { SEA_LEVEL, heightAt, valueNoise } from "./terrain";

export const WORLD_W = 20000;
export const WORLD_H = 14000;
export const ASPECT = WORLD_W / WORLD_H;

export type Tier = 0 | 1 | 2 | 3; // 0 都城 1 城 2 镇 3 村
export const TIER_NAMES = ["都城", "城", "镇", "村"] as const;

export interface Place {
	id: number;
	name: string;
	tier: Tier;
	x: number;
	y: number;
	population: number;
	region: number;
	routes: number;
	priority: number; // 标签优先级序号，越小越优先
}

export interface Route {
	tier: 0 | 1 | 2; // 0 官道 1 大路 2 小径
	a: number;
	b: number;
	points: Float32Array; // x0,y0,x1,y1...
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

export interface Region {
	id: number;
	name: string;
	color: number;
	sea: boolean;
	points: Float32Array;
	cx: number;
	cy: number;
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

export interface Character {
	name: string;
	color: number;
	path: number[]; // 每章所在地点 id
}

export interface World {
	seed: number;
	places: Place[];
	routes: Route[];
	regions: Region[];
	characters: Character[];
	grid: PlaceGrid;
	chapterCount: number;
	genMs: number;
}

/** 确定性随机数 */
export function mulberry32(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export class PlaceGrid {
	readonly cell: number;
	readonly cols: number;
	readonly rows: number;
	readonly cells: number[][];
	constructor(cell: number) {
		this.cell = cell;
		this.cols = Math.ceil(WORLD_W / cell);
		this.rows = Math.ceil(WORLD_H / cell);
		this.cells = Array.from({ length: this.cols * this.rows }, () => []);
	}
	add(id: number, x: number, y: number) {
		const cx = Math.min(this.cols - 1, Math.max(0, Math.floor(x / this.cell)));
		const cy = Math.min(this.rows - 1, Math.max(0, Math.floor(y / this.cell)));
		this.cells[cy * this.cols + cx].push(id);
	}
	/** 回调遍历矩形内格子中的地点 id */
	query(minX: number, minY: number, maxX: number, maxY: number, fn: (id: number) => void) {
		const c0 = Math.max(0, Math.floor(minX / this.cell));
		const c1 = Math.min(this.cols - 1, Math.floor(maxX / this.cell));
		const r0 = Math.max(0, Math.floor(minY / this.cell));
		const r1 = Math.min(this.rows - 1, Math.floor(maxY / this.cell));
		for (let r = r0; r <= r1; r++) {
			for (let c = c0; c <= c1; c++) {
				const list = this.cells[r * this.cols + c];
				for (let i = 0; i < list.length; i++) fn(list[i]);
			}
		}
	}
}

const NAME_HEAD = "青白云临平安长清宁永昌武定泰兴华明凤龙金玉江河湖山松柏桃柳梅兰竹石岩溪泉月星霜雪春秋东西南北中上下新古丰庆福寿德仁信义广嘉瑞祥英雄苍翠紫丹赤黑黄碧银铁沙风雷雨海川原林";
const NAME_MID = "阳川州宁原陵水山泽岭关门台城谷峰丘湾滨渡桥亭坪塘洲渚浦岗岳";
const SUFFIX: Record<Tier, string[]> = {
	0: ["京", "都", "安", "阙"],
	1: ["城", "州", "府", "郡"],
	2: ["镇", "集", "堡", "驿", "市"],
	3: ["村", "庄", "寨", "坞", "屯", "店"],
};
const REGION_SUFFIX = ["州", "道", "郡", "原", "域"];
const SURNAMES = "林苏沈陆顾萧叶秦楚谢云温";
const GIVEN = ["惊羽", "晚晴", "长歌", "怀瑾", "青崖", "听雪", "明远", "知微", "照夜", "归舟", "望舒", "南星"];
const CHAR_COLORS = [0xe8453c, 0x2f7de1, 0xf2a900, 0x8e44ad, 0x16a085, 0xd35400, 0xc2185b, 0x1abc9c, 0x34495e, 0x7cb342];

function pick<T>(rand: () => number, s: ArrayLike<T>): T {
	return s[Math.floor(rand() * s.length)];
}

export function generateWorld(scale: number, seed = 20261205): World {
	const t0 = performance.now();
	const rand = mulberry32(seed);
	const placeCount = Math.round(5000 * scale);
	const routeTarget = Math.round(4000 * scale);
	const regionCount = 300;
	const tierCounts: number[] = [16, Math.round(284 * scale), Math.round(1200 * scale)];
	tierCounts.push(placeCount - tierCounts[0] - tierCounts[1] - tierCounts[2]);
	const minDist = [1800, 520, 160, 60];

	const h = (x: number, y: number) => heightAt(x / WORLD_W, y / WORLD_H, seed, ASPECT, 5);

	const grid = new PlaceGrid(500);
	const places: Place[] = [];
	const usedNames = new Set<string>();
	const tooClose = (x: number, y: number, d: number) => {
		let hit = false;
		const d2 = d * d;
		grid.query(x - d, y - d, x + d, y + d, (id) => {
			if (hit) return;
			const p = places[id];
			const dx = p.x - x;
			const dy = p.y - y;
			if (dx * dx + dy * dy < d2) hit = true;
		});
		return hit;
	};

	for (let tier = 0 as Tier; tier <= 3; tier = (tier + 1) as Tier) {
		let made = 0;
		let attempts = 0;
		while (made < tierCounts[tier] && attempts < tierCounts[tier] * 400) {
			attempts++;
			const x = 300 + rand() * (WORLD_W - 600);
			const y = 300 + rand() * (WORLD_H - 600);
			const hh = h(x, y);
			if (hh < SEA_LEVEL + 0.008) continue;
			// 越高越不容易有人住
			if (rand() > 1.15 - (hh - SEA_LEVEL) * 2.2) continue;
			const d = attempts > tierCounts[tier] * 200 ? minDist[tier] * 0.5 : minDist[tier];
			if (tooClose(x, y, d)) continue;
			let name = "";
			for (let k = 0; k < 8; k++) {
				name = pick(rand, NAME_HEAD) + (tier <= 1 || rand() < 0.5 ? pick(rand, NAME_MID) : pick(rand, NAME_HEAD)) + pick(rand, SUFFIX[tier]);
				if (!usedNames.has(name)) break;
			}
			usedNames.add(name);
			const popRange: Array<[number, number]> = [[500000, 1200000], [50000, 300000], [5000, 30000], [200, 3000]];
			const [p0, p1] = popRange[tier];
			const id = places.length;
			places.push({ id, name, tier, x, y, population: Math.round(p0 + (p1 - p0) * rand() * rand()), region: -1, routes: 0, priority: 0 });
			grid.add(id, x, y);
			made++;
		}
	}
	const order = places.map((p) => p.id).sort((a, b) => places[a].tier - places[b].tier || places[b].population - places[a].population);
	order.forEach((id, i) => (places[id].priority = i));

	// 区域：300 个种子的 Voronoi，边界做确定性扰动
	const seeds: number[] = [];
	let guard = 0;
	while (seeds.length < regionCount * 2 && guard < 200000) {
		guard++;
		const x = rand() * WORLD_W;
		const y = rand() * WORLD_H;
		if (h(x, y) < SEA_LEVEL && rand() < 0.85) continue;
		let ok = true;
		for (let i = 0; i < seeds.length; i += 2) {
			const dx = seeds[i] - x;
			const dy = seeds[i + 1] - y;
			if (dx * dx + dy * dy < 520 * 520) {
				ok = false;
				break;
			}
		}
		if (ok) seeds.push(x, y);
	}
	const regionDelaunay = new Delaunay(Float64Array.from(seeds));
	const voronoi = regionDelaunay.voronoi([0, 0, WORLD_W, WORLD_H]);
	const regions: Region[] = [];
	const jitter = (x: number, y: number): [number, number] => {
		if (x <= 1 || y <= 1 || x >= WORLD_W - 1 || y >= WORLD_H - 1) return [x, y];
		const ox = (valueNoise(x / 700, y / 700, seed + 900) - 0.5) * 260;
		const oy = (valueNoise(x / 700 + 50, y / 700 - 30, seed + 901) - 0.5) * 260;
		return [x + ox, y + oy];
	};
	for (let i = 0; i < seeds.length / 2; i++) {
		const poly = voronoi.cellPolygon(i);
		if (!poly) continue;
		const pts: number[] = [];
		for (let k = 0; k < poly.length - 1; k++) {
			const [ax, ay] = poly[k];
			const [bx, by] = poly[k + 1];
			for (let s = 0; s < 4; s++) {
				const t = s / 4;
				const [jx, jy] = jitter(ax + (bx - ax) * t, ay + (by - ay) * t);
				pts.push(jx, jy);
			}
		}
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (let k = 0; k < pts.length; k += 2) {
			minX = Math.min(minX, pts[k]); maxX = Math.max(maxX, pts[k]);
			minY = Math.min(minY, pts[k + 1]); maxY = Math.max(maxY, pts[k + 1]);
		}
		const hue = rand();
		regions.push({
			id: regions.length,
			name: pick(rand, NAME_HEAD) + pick(rand, NAME_HEAD) + pick(rand, REGION_SUFFIX),
			color: hslToInt(hue, 0.45 + rand() * 0.25, 0.55),
			sea: h(seeds[i * 2], seeds[i * 2 + 1]) < SEA_LEVEL,
			points: Float32Array.from(pts),
			cx: seeds[i * 2], cy: seeds[i * 2 + 1], minX, minY, maxX, maxY,
		});
	}
	for (const p of places) p.region = regionDelaunay.find(p.x, p.y);

	// 路线：分级 Delaunay 取短边
	const routes: Route[] = [];
	const quotas = [Math.round(routeTarget * 0.15), Math.round(routeTarget * 0.35)];
	quotas.push(routeTarget - quotas[0] - quotas[1]);
	const edgeKey = new Set<string>();
	const buildTier = (rtier: 0 | 1 | 2, maxPlaceTier: Tier, needTier: Tier) => {
		const ids = places.filter((p) => p.tier <= maxPlaceTier).map((p) => p.id);
		const coords = new Float64Array(ids.length * 2);
		ids.forEach((id, i) => { coords[i * 2] = places[id].x; coords[i * 2 + 1] = places[id].y; });
		const d = new Delaunay(coords);
		const edges: Array<[number, number, number]> = [];
		for (let e = 0; e < d.halfedges.length; e++) {
			const opp = d.halfedges[e];
			if (opp !== -1 && opp < e) continue;
			const a = ids[d.triangles[e]];
			const b = ids[d.triangles[e % 3 === 2 ? e - 2 : e + 1]];
			if (rtier > 0 && places[a].tier !== needTier && places[b].tier !== needTier) continue;
			const dx = places[a].x - places[b].x;
			const dy = places[a].y - places[b].y;
			edges.push([a, b, dx * dx + dy * dy]);
		}
		edges.sort((p, q) => p[2] - q[2]);
		let made = 0;
		for (const [a, b] of edges) {
			if (made >= quotas[rtier]) break;
			const key = a < b ? `${a}-${b}` : `${b}-${a}`;
			if (edgeKey.has(key)) continue;
			const pa = places[a];
			const pb = places[b];
			// 过海的边不修路
			let wet = 0;
			for (let s = 1; s < 6; s++) {
				const t = s / 6;
				if (h(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t) < SEA_LEVEL) wet++;
			}
			if (wet > 1) continue;
			edgeKey.add(key);
			routes.push(makeRoute(rtier, pa, pb, seed));
			pa.routes++;
			pb.routes++;
			made++;
		}
	};
	buildTier(0, 1, 1);
	buildTier(1, 2, 2);
	buildTier(2, 3, 3);

	// 角色轨迹：按章节在相邻城镇之间游走
	const chapterCount = 30;
	const characters: Character[] = [];
	const hubs = places.filter((p) => p.tier <= 2);
	for (let c = 0; c < 10; c++) {
		let cur = pick(rand, hubs);
		const path = [cur.id];
		for (let ch = 1; ch < chapterCount; ch++) {
			const R = 1400;
			const near: number[] = [];
			grid.query(cur.x - R, cur.y - R, cur.x + R, cur.y + R, (id) => {
				const p = places[id];
				if (p.tier <= 2 && id !== cur.id && !path.includes(id)) near.push(id);
			});
			if (near.length === 0) {
				path.push(cur.id);
				continue;
			}
			near.sort((a, b) => a - b);
			cur = places[pick(rand, near)];
			path.push(cur.id);
		}
		characters.push({ name: SURNAMES[c] + GIVEN[c], color: CHAR_COLORS[c], path });
	}

	return { seed, places, routes, regions, characters, grid, chapterCount, genMs: performance.now() - t0 };
}

function makeRoute(tier: 0 | 1 | 2, a: Place, b: Place, seed: number): Route {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy);
	const n = Math.max(3, Math.min(16, Math.round(len / 140)));
	const px = -dy / len;
	const py = dx / len;
	const pts = new Float32Array((n + 1) * 2);
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (let i = 0; i <= n; i++) {
		const t = i / n;
		const env = Math.sin(Math.PI * t);
		const mx = a.x + dx * t;
		const my = a.y + dy * t;
		const off = (valueNoise(mx / 400, my / 400, seed + 77) - 0.5) * len * 0.22 * env;
		const x = mx + px * off;
		const y = my + py * off;
		pts[i * 2] = x;
		pts[i * 2 + 1] = y;
		minX = Math.min(minX, x); maxX = Math.max(maxX, x);
		minY = Math.min(minY, y); maxY = Math.max(maxY, y);
	}
	return { tier, a: a.id, b: b.id, points: pts, minX, minY, maxX, maxY };
}

function hslToInt(h: number, s: number, l: number): number {
	const f = (n: number) => {
		const k = (n + h * 12) % 12;
		const a = s * Math.min(l, 1 - l);
		return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
	};
	return (f(0) << 16) | (f(8) << 8) | f(4);
}

/** 所有可能出现在标签里的汉字（用来烘焙位图字库） */
export function collectChars(world: World): string {
	const set = new Set<string>();
	for (const p of world.places) for (const ch of p.name) set.add(ch);
	for (const c of world.characters) for (const ch of c.name) set.add(ch);
	return [...set].join("");
}
