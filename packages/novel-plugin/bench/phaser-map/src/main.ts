import Phaser from "phaser";
import { ASPECT, TIER_NAMES, WORLD_H, WORLD_W, collectChars, generateWorld, type Place, type World } from "./world";

// ───────────────────────── 启动参数与计时 ─────────────────────────
const params = new URLSearchParams(location.search);
const SCALE = Math.max(0.2, Number(params.get("scale") ?? "1") || 1);
const TERRAIN_W = Math.min(8192, Number(params.get("terrain") ?? "2048") || 2048);
const TERRAIN_H = Math.round(TERRAIN_W / ASPECT);
const SEED = 20261205;

const timings: Record<string, number> = { scriptStart: performance.now() };

// 地形 Worker 先发出去，与主线程的数据生成并行
const terrainPromise = new Promise<{ canvas: HTMLCanvasElement; workerMs: number; heightMs: number; roundTripMs: number }>((resolve) => {
	const t0 = performance.now();
	const worker = new Worker(new URL("./terrain.worker.ts", import.meta.url), { type: "module" });
	worker.onmessage = (ev: MessageEvent<{ width: number; height: number; pixels: Uint8ClampedArray; heightMs: number; totalMs: number }>) => {
		const { width, height, pixels, totalMs, heightMs } = ev.data;
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		canvas.getContext("2d")!.putImageData(new ImageData(pixels as unknown as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
		worker.terminate();
		resolve({ canvas, workerMs: totalMs, heightMs, roundTripMs: performance.now() - t0 });
	};
	worker.postMessage({ width: TERRAIN_W, height: TERRAIN_H, seed: SEED, aspect: ASPECT });
});

const world = generateWorld(SCALE, SEED);
timings.worldGenMs = world.genMs;

// ───────────────────────── 视觉常量 ─────────────────────────
const ICON_PX = [22, 14, 10, 8];
const ICON_FRAMES = ["capital", "city", "town", "village"];
const ICON_SHOW_ZOOM = [0, 0.11, 0.28, 0.65];
const LABEL_SHOW_ZOOM = [0, 0.16, 0.42, 0.95];
const LABEL_PX = [26, 20, 17, 16];
const ROUTE_SHOW_ZOOM = [0, 0.18, 0.45];
const ROUTE_STYLE = [
	{ px: 2.2, color: 0x7a4a22, alpha: 0.9 },
	{ px: 1.7, color: 0x8f6a3e, alpha: 0.9 },
	{ px: 1.1, color: 0xa88a62, alpha: 0.85 },
];
const FONT_CELL = 36;
const MAX_LABELS = 400;
const MAX_ZOOM = 3;
const CHUNK_COLS = 8;
const CHUNK_ROWS = 6;

interface Chunk {
	g: Phaser.GameObjects.Graphics;
	kind: "region" | "route";
	tier: number;
	items: number[];
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

interface FrameSample {
	dt: number;
	cpu: number;
	draws: number;
	labels: number;
}

// ───────────────────────── 绘制调用计数 ─────────────────────────
let drawCallsThisFrame = 0;
let lastFrameDrawCalls = 0;
function hookDrawCalls(gl: WebGLRenderingContext) {
	const g = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
	for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
		const orig = g[name];
		if (typeof orig !== "function") continue;
		const bound = orig.bind(gl);
		g[name] = (...args: unknown[]) => {
			drawCallsThisFrame++;
			return bound(...args);
		};
	}
}

function rendererString(gl: WebGLRenderingContext): string {
	const ext = gl.getExtension("WEBGL_debug_renderer_info");
	const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
	const ver = gl.getParameter(gl.VERSION);
	return `${r} | ${ver}`;
}

// ───────────────────────── 场景 ─────────────────────────
class MapScene extends Phaser.Scene {
	world!: World;
	terrainCanvas!: HTMLCanvasElement;
	layers: Phaser.GameObjects.SpriteGPULayer[] = [];
	chunks: Chunk[] = [];
	labelShown = new Map<number, Phaser.GameObjects.BitmapText>();
	labelFree: Phaser.GameObjects.BitmapText[] = [];
	labelCount = 0;
	occ!: Uint8Array;
	occCols = 0;
	occRows = 0;
	bucket = -999;
	hl!: Phaser.GameObjects.Graphics;
	trailG!: Phaser.GameObjects.Graphics;
	charLabels: Phaser.GameObjects.BitmapText[] = [];
	selected = -1;
	chapterT = 0;
	playing = false;
	driver: ((elapsed: number, dt: number) => void) | null = null;
	driverStart = 0;
	drag: { x: number; y: number; sx: number; sy: number; moved: number } | null = null;
	rebuilds: number[] = [];
	terrainImg!: Phaser.GameObjects.Image;
	/** 压测用：临时关闭的图层（terrain / regions / routes / icons / labels） */
	off = new Set<string>();

	constructor() {
		super("map");
	}

	init(data: { world: World; terrain: HTMLCanvasElement }) {
		this.world = data.world;
		this.terrainCanvas = data.terrain;
	}

	create() {
		const tCreate = performance.now();
		const cam = this.cameras.main;
		cam.setBackgroundColor("#16263d");

		// 地形底图：Worker 烘焙出的像素 → 一张纹理，拉伸到整个世界
		this.textures.addCanvas("terrain", this.terrainCanvas);
		this.terrainImg = this.add.image(0, 0, "terrain").setOrigin(0, 0).setDisplaySize(WORLD_W, WORLD_H).setDepth(0);

		this.buildIconTexture();
		this.buildFont(collectChars(this.world));

		// 区域与路线：按网格分块的 Graphics，块级视野裁剪
		this.buildChunks();

		// 地点图标：每级一个 SpriteGPULayer（各一次绘制调用）
		const counts = [0, 0, 0, 0];
		for (const p of this.world.places) counts[p.tier]++;
		for (let t = 0; t < 4; t++) {
			const layer = this.add.spriteGPULayer("icons", Math.max(1, counts[t]));
			layer.setDepth(10 + (3 - t));
			this.layers.push(layer);
		}

		this.trailG = this.add.graphics().setDepth(8);
		this.hl = this.add.graphics().setDepth(14);
		for (const c of this.world.characters) {
			const t = this.add.bitmapText(0, 0, "cn", c.name, FONT_CELL).setOrigin(0.5, 1).setDepth(21).setTint(0xffffff);
			this.charLabels.push(t);
		}

		this.fitView();
		this.setupInput();
		this.scale.on("resize", () => this.allocOcc());
		this.allocOcc();
		timings.sceneCreateMs = performance.now() - tCreate;
	}

	// ── 资源 ──
	buildIconTexture() {
		const S = 64;
		const G = 4;
		const canvas = document.createElement("canvas");
		canvas.width = (S + G) * 4;
		canvas.height = S + G;
		const ctx = canvas.getContext("2d")!;
		const cx = (i: number) => i * (S + G) + G / 2 + S / 2;
		const cy = G / 2 + S / 2;
		// 都城：朱红方印 + 金边
		ctx.save();
		ctx.translate(cx(0), cy);
		ctx.beginPath();
		ctx.arc(0, 0, 28, 0, Math.PI * 2);
		ctx.fillStyle = "#f6e7c4";
		ctx.fill();
		ctx.lineWidth = 5;
		ctx.strokeStyle = "#7a1414";
		ctx.stroke();
		ctx.rotate(Math.PI / 4);
		ctx.fillStyle = "#b3261e";
		ctx.fillRect(-13, -13, 26, 26);
		ctx.restore();
		// 城：方框
		ctx.fillStyle = "#fbf4e2";
		ctx.strokeStyle = "#3a2c22";
		ctx.lineWidth = 7;
		ctx.fillRect(cx(1) - 22, cy - 22, 44, 44);
		ctx.strokeRect(cx(1) - 22, cy - 22, 44, 44);
		ctx.fillStyle = "#3a2c22";
		ctx.fillRect(cx(1) - 7, cy - 7, 14, 14);
		// 镇：空心圆
		ctx.beginPath();
		ctx.arc(cx(2), cy, 22, 0, Math.PI * 2);
		ctx.fillStyle = "#fbf4e2";
		ctx.fill();
		ctx.lineWidth = 8;
		ctx.stroke();
		// 村：实心点
		ctx.beginPath();
		ctx.arc(cx(3), cy, 25, 0, Math.PI * 2);
		ctx.fillStyle = "#3a2c22";
		ctx.fill();
		ctx.lineWidth = 6;
		ctx.strokeStyle = "#fbf4e2";
		ctx.stroke();

		const tex = this.textures.addCanvas("icons", canvas)!;
		ICON_FRAMES.forEach((name, i) => tex.add(name, 0, i * (S + G) + G / 2, G / 2, S, S));
	}

	buildFont(chars: string) {
		const cols = 32;
		const rows = Math.ceil(chars.length / cols);
		const canvas = document.createElement("canvas");
		canvas.width = cols * FONT_CELL;
		canvas.height = rows * FONT_CELL;
		const ctx = canvas.getContext("2d")!;
		ctx.font = `bold 28px "KaiTi","STKaiti","Noto Serif SC","SimSun",serif`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.lineJoin = "round";
		for (let i = 0; i < chars.length; i++) {
			const x = (i % cols) * FONT_CELL + FONT_CELL / 2;
			const y = Math.floor(i / cols) * FONT_CELL + FONT_CELL / 2 + 1;
			ctx.lineWidth = 6;
			ctx.strokeStyle = "rgba(251,246,234,0.95)";
			ctx.strokeText(chars[i], x, y);
			ctx.fillStyle = "#2a1f15";
			ctx.fillText(chars[i], x, y);
		}
		this.textures.addCanvas("cnfont", canvas);
		const data = Phaser.GameObjects.RetroFont.Parse(this, {
			image: "cnfont",
			width: FONT_CELL,
			height: FONT_CELL,
			chars,
			charsPerRow: cols,
			"offset.x": 0,
			"offset.y": 0,
			"spacing.x": 0,
			"spacing.y": 0,
			lineSpacing: 0,
		} as unknown as Phaser.Types.GameObjects.BitmapText.RetroFontConfig);
		this.cache.bitmapFont.add("cn", data);
	}

	buildChunks() {
		const cw = WORLD_W / CHUNK_COLS;
		const ch = WORLD_H / CHUNK_ROWS;
		const make = (kind: "region" | "route", tier: number, depth: number) => {
			const list: Chunk[] = [];
			for (let i = 0; i < CHUNK_COLS * CHUNK_ROWS; i++) {
				list.push({ g: this.add.graphics().setDepth(depth), kind, tier, items: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
			}
			return list;
		};
		const regionChunks = make("region", 0, 1);
		const routeChunks = [make("route", 2, 2), make("route", 1, 3), make("route", 0, 4)];
		const put = (list: Chunk[], idx: number, cx: number, cy: number, b: { minX: number; minY: number; maxX: number; maxY: number }) => {
			const c = Math.min(CHUNK_COLS - 1, Math.max(0, Math.floor(cx / cw)));
			const r = Math.min(CHUNK_ROWS - 1, Math.max(0, Math.floor(cy / ch)));
			const k = list[r * CHUNK_COLS + c];
			k.items.push(idx);
			k.minX = Math.min(k.minX, b.minX);
			k.minY = Math.min(k.minY, b.minY);
			k.maxX = Math.max(k.maxX, b.maxX);
			k.maxY = Math.max(k.maxY, b.maxY);
		};
		this.world.regions.forEach((rg, i) => put(regionChunks, i, (rg.minX + rg.maxX) / 2, (rg.minY + rg.maxY) / 2, rg));
		this.world.routes.forEach((rt, i) => put(routeChunks[2 - rt.tier], i, (rt.minX + rt.maxX) / 2, (rt.minY + rt.maxY) / 2, rt));
		this.chunks = [...regionChunks, ...routeChunks.flat()].filter((k) => {
			if (k.items.length === 0) {
				k.g.destroy();
				return false;
			}
			return true;
		});
	}

	allocOcc() {
		this.occCols = Math.ceil(this.scale.width / 12) + 1;
		this.occRows = Math.ceil(this.scale.height / 12) + 1;
		this.occ = new Uint8Array(this.occCols * this.occRows);
	}

	// ── 缩放分档后重建（图标尺寸、线宽保持屏幕像素恒定） ──
	rebuildForBucket(bz: number) {
		const t0 = performance.now();
		const places = this.world.places;
		for (let t = 0; t < 4; t++) {
			const layer = this.layers[t];
			layer.resize(layer.size, true);
		}
		for (const p of places) {
			const s = ICON_PX[p.tier] / 64 / bz;
			this.layers[p.tier].addMember({ x: p.x, y: p.y, frame: ICON_FRAMES[p.tier], scaleX: s, scaleY: s });
		}
		const tIcons = performance.now();
		for (const k of this.chunks) {
			const g = k.g;
			g.clear();
			if (k.kind === "region") {
				for (const idx of k.items) {
					const rg = this.world.regions[idx];
					const pts = rg.points;
					g.fillStyle(rg.color, rg.sea ? 0.03 : 0.16);
					g.lineStyle(1.6 / bz, rg.color, rg.sea ? 0.25 : 0.75);
					g.beginPath();
					g.moveTo(pts[0], pts[1]);
					for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
					g.closePath();
					g.fillPath();
					g.strokePath();
				}
			} else {
				const st = ROUTE_STYLE[k.tier];
				g.lineStyle(st.px / bz, st.color, st.alpha);
				g.beginPath();
				for (const idx of k.items) {
					const pts = this.world.routes[idx].points;
					g.moveTo(pts[0], pts[1]);
					for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
				}
				g.strokePath();
			}
		}
		const t1 = performance.now();
		this.rebuilds.push(t1 - t0);
		timings.lastRebuildIconsMs = tIcons - t0;
		timings.lastRebuildGraphicsMs = t1 - tIcons;
	}

	// ── 视图 ──
	fitZoom() {
		return Math.min(this.scale.width / WORLD_W, this.scale.height / WORLD_H) * 0.96;
	}
	fitView() {
		const cam = this.cameras.main;
		cam.setZoom(this.fitZoom());
		cam.centerOn(WORLD_W / 2, WORLD_H / 2);
	}
	/** 当前视野（世界坐标），不依赖上一帧的 worldView */
	view() {
		const cam = this.cameras.main;
		const z = cam.zoom;
		const hw = cam.width / 2;
		const hh = cam.height / 2;
		const left = cam.scrollX + hw - hw / z;
		const top = cam.scrollY + hh - hh / z;
		return { left, top, right: left + cam.width / z, bottom: top + cam.height / z, z };
	}
	screenToWorld(sx: number, sy: number) {
		const cam = this.cameras.main;
		const hw = cam.width / 2;
		const hh = cam.height / 2;
		return { x: (sx - hw) / cam.zoom + hw + cam.scrollX, y: (sy - hh) / cam.zoom + hh + cam.scrollY };
	}
	zoomAt(sx: number, sy: number, nz: number) {
		const cam = this.cameras.main;
		const w = this.screenToWorld(sx, sy);
		const z = Phaser.Math.Clamp(nz, this.fitZoom() * 0.7, MAX_ZOOM);
		cam.setZoom(z);
		const hw = cam.width / 2;
		const hh = cam.height / 2;
		cam.scrollX = w.x - (sx - hw) / z - hw;
		cam.scrollY = w.y - (sy - hh) / z - hh;
	}

	setupInput() {
		const cam = this.cameras.main;
		this.input.on("pointerdown", (p: Phaser.Input.Pointer) => {
			this.drag = { x: p.x, y: p.y, sx: cam.scrollX, sy: cam.scrollY, moved: 0 };
		});
		this.input.on("pointermove", (p: Phaser.Input.Pointer) => {
			if (!this.drag || !p.isDown) return;
			const dx = p.x - this.drag.x;
			const dy = p.y - this.drag.y;
			this.drag.moved = Math.max(this.drag.moved, Math.hypot(dx, dy));
			cam.scrollX = this.drag.sx - dx / cam.zoom;
			cam.scrollY = this.drag.sy - dy / cam.zoom;
		});
		this.input.on("pointerup", (p: Phaser.Input.Pointer) => {
			if (this.drag && this.drag.moved < 5) this.pickAt(p.x, p.y);
			this.drag = null;
		});
		this.input.on("wheel", (p: Phaser.Input.Pointer, _o: unknown, _dx: number, dy: number) => {
			this.zoomAt(p.x, p.y, cam.zoom * Math.exp(-dy * 0.0015));
		});
	}

	pickAt(sx: number, sy: number) {
		const w = this.screenToWorld(sx, sy);
		const z = this.cameras.main.zoom;
		const r = 14 / z;
		let best = -1;
		let bestD = r * r;
		this.world.grid.query(w.x - r, w.y - r, w.x + r, w.y + r, (id) => {
			const p = this.world.places[id];
			if (z < ICON_SHOW_ZOOM[p.tier]) return;
			const d = (p.x - w.x) ** 2 + (p.y - w.y) ** 2;
			if (d < bestD) {
				bestD = d;
				best = id;
			}
		});
		this.select(best);
	}

	select(id: number) {
		this.selected = id;
		ui.showInfo(id >= 0 ? this.world.places[id] : null);
	}

	// ── 每帧 ──
	update(time: number, delta: number) {
		if (this.driver) this.driver(performance.now() - this.driverStart, delta);
		const v = this.view();
		const z = v.z;
		const bz = Math.pow(2, Math.round(Math.log2(z) * 2) / 2);
		if (bz !== this.bucket) {
			this.bucket = bz;
			this.rebuildForBucket(bz);
		}

		for (let t = 0; t < 4; t++) this.layers[t].setVisible(z >= ICON_SHOW_ZOOM[t] && !this.off.has("icons"));
		this.terrainImg.setVisible(!this.off.has("terrain"));
		const mx = 40 / z;
		for (const k of this.chunks) {
			const tierOk = k.kind === "region" ? !this.off.has("regions") : z >= ROUTE_SHOW_ZOOM[k.tier] && !this.off.has("routes");
			const inView = k.maxX >= v.left - mx && k.minX <= v.right + mx && k.maxY >= v.top - mx && k.minY <= v.bottom + mx;
			k.g.setVisible(tierOk && inView);
		}

		this.updateLabels(v);
		if (this.off.has("labels")) {
			for (const t of this.labelShown.values()) t.setVisible(false);
		}
		this.updateTrajectories(delta, z);
		this.updateHighlight(time, z);
	}

	updateLabels(v: { left: number; top: number; right: number; bottom: number; z: number }) {
		const { z } = v;
		const places = this.world.places;
		const cand: number[] = [];
		const m = 60 / z;
		this.world.grid.query(v.left - m, v.top - m, v.right + m, v.bottom + m, (id) => {
			const p = places[id];
			if (z >= LABEL_SHOW_ZOOM[p.tier] || id === this.selected) cand.push(id);
		});
		cand.sort((a, b) => (a === this.selected ? -1 : b === this.selected ? 1 : places[a].priority - places[b].priority));
		this.occ.fill(0);
		const placed = new Set<number>();
		const C = 12;
		for (const id of cand) {
			if (placed.size >= MAX_LABELS) break;
			const p = places[id];
			const px = LABEL_PX[p.tier];
			const sx = (p.x - v.left) * z;
			const sy = (p.y - v.top) * z;
			const w = p.name.length * px * 0.92;
			const top = sy + ICON_PX[p.tier] * 0.55;
			const x0 = Math.floor((sx - w / 2) / C);
			const x1 = Math.floor((sx + w / 2) / C);
			const y0 = Math.floor(top / C);
			const y1 = Math.floor((top + px) / C);
			if (x1 < 0 || y1 < 0 || x0 >= this.occCols || y0 >= this.occRows) continue;
			let free = true;
			for (let yy = Math.max(0, y0); yy <= Math.min(this.occRows - 1, y1) && free; yy++) {
				for (let xx = Math.max(0, x0); xx <= Math.min(this.occCols - 1, x1); xx++) {
					if (this.occ[yy * this.occCols + xx]) {
						free = false;
						break;
					}
				}
			}
			if (!free && id !== this.selected) continue;
			for (let yy = Math.max(0, y0); yy <= Math.min(this.occRows - 1, y1); yy++) {
				for (let xx = Math.max(0, x0); xx <= Math.min(this.occCols - 1, x1); xx++) this.occ[yy * this.occCols + xx] = 1;
			}
			placed.add(id);
			let t = this.labelShown.get(id);
			if (!t) {
				t = this.labelFree.pop() ?? this.add.bitmapText(0, 0, "cn", "", FONT_CELL).setOrigin(0.5, 0).setDepth(20).setLetterSpacing(-3);
				t.setText(p.name).setVisible(true);
				this.labelShown.set(id, t);
			}
			t.setPosition(p.x, p.y + (ICON_PX[p.tier] * 0.55) / z);
			t.setScale(px / FONT_CELL / z);
			t.setTint(id === this.selected ? 0x9b1c1c : 0xffffff);
		}
		for (const [id, t] of this.labelShown) {
			if (!placed.has(id)) {
				t.setVisible(false);
				this.labelFree.push(t);
				this.labelShown.delete(id);
			}
		}
		this.labelCount = placed.size;
	}

	updateTrajectories(delta: number, z: number) {
		const W = this.world;
		if (this.playing) {
			this.chapterT += (delta / 1000) * 2.5;
			if (this.chapterT >= W.chapterCount - 1) this.chapterT = 0;
		}
		const ci = Math.floor(this.chapterT);
		const f = this.chapterT - ci;
		const e = f * f * (3 - 2 * f);
		const g = this.trailG;
		g.clear();
		W.characters.forEach((c, k) => {
			const a = W.places[c.path[ci]];
			const b = W.places[c.path[Math.min(ci + 1, c.path.length - 1)]];
			const x = a.x + (b.x - a.x) * e;
			const y = a.y + (b.y - a.y) * e;
			g.lineStyle(2.6 / z, c.color, 0.85);
			g.beginPath();
			const p0 = W.places[c.path[0]];
			g.moveTo(p0.x, p0.y);
			for (let i = 1; i <= ci; i++) {
				const p = W.places[c.path[i]];
				g.lineTo(p.x, p.y);
			}
			g.lineTo(x, y);
			g.strokePath();
			g.fillStyle(c.color, 1);
			g.lineStyle(2 / z, 0xffffff, 1);
			g.fillCircle(x, y, 6 / z);
			g.strokeCircle(x, y, 6 / z);
			this.charLabels[k].setPosition(x, y - 9 / z).setScale(15 / FONT_CELL / z);
		});
		ui.setChapter(ci + 1, W.chapterCount);
	}

	updateHighlight(time: number, z: number) {
		const g = this.hl;
		g.clear();
		if (this.selected < 0) return;
		const p = this.world.places[this.selected];
		const pulse = 1 + 0.18 * Math.sin(time / 180);
		g.lineStyle(3 / z, 0xffc93c, 1);
		g.strokeCircle(p.x, p.y, ((ICON_PX[p.tier] * 0.5 + 6) * pulse) / z);
		g.lineStyle(1.5 / z, 0x7a1414, 1);
		g.strokeCircle(p.x, p.y, ((ICON_PX[p.tier] * 0.5 + 9) * pulse) / z);
		const v = this.view();
		ui.placeInfo((p.x - v.left) * z, (p.y - v.top) * z);
	}
}

// ───────────────────────── DOM 界面 ─────────────────────────
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const ui = {
	infoEl: $("#info"),
	showInfo(p: Place | null) {
		if (!p) {
			this.infoEl.hidden = true;
			return;
		}
		const rg = world.regions[p.region];
		const visitors = world.characters.filter((c) => c.path.includes(p.id)).map((c) => `${c.name}（第 ${c.path.indexOf(p.id) + 1} 章）`);
		this.infoEl.innerHTML = `
			<div class="info-head"><span class="tier tier-${p.tier}">${TIER_NAMES[p.tier]}</span><strong>${p.name}</strong>
			<button class="close" aria-label="关闭">×</button></div>
			<dl>
				<dt>所属</dt><dd>${rg ? rg.name : "—"}</dd>
				<dt>人口</dt><dd class="num">${p.population.toLocaleString("zh-CN")}</dd>
				<dt>道路</dt><dd class="num">${p.routes} 条相连</dd>
				<dt>坐标</dt><dd class="num">${Math.round(p.x)}, ${Math.round(p.y)}</dd>
				<dt>到访</dt><dd>${visitors.length ? visitors.join("、") : "暂无角色经过"}</dd>
			</dl>`;
		this.infoEl.hidden = false;
		this.infoEl.querySelector<HTMLButtonElement>(".close")!.onclick = () => scene().select(-1);
	},
	placeInfo(sx: number, sy: number) {
		if (this.infoEl.hidden) return;
		const w = this.infoEl.offsetWidth;
		const h = this.infoEl.offsetHeight;
		let x = sx + 18;
		let y = sy - h / 2;
		if (x + w > innerWidth - 12) x = sx - w - 18;
		y = Math.max(12, Math.min(innerHeight - h - 12, y));
		this.infoEl.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
	},
	chapterEl: $("#chapter"),
	lastChapter: -1,
	setChapter(c: number, total: number) {
		if (c === this.lastChapter) return;
		this.lastChapter = c;
		this.chapterEl.textContent = `第 ${c} / ${total} 章`;
	},
};

// ───────────────────────── 启动 ─────────────────────────
let game: Phaser.Game;
const scene = () => game.scene.getScene("map") as MapScene;
let rendererInfo = "未知";
const samples: FrameSample[] = [];
let recording = false;
let tPrestep = 0;
let tLastPost = 0;
let firstFrameDone = false;

terrainPromise.then(({ canvas, workerMs, heightMs, roundTripMs }) => {
	timings.terrainWorkerMs = workerMs;
	timings.terrainHeightMs = heightMs;
	timings.terrainRoundTripMs = roundTripMs;
	timings.terrainReadyAt = performance.now();
	game = new Phaser.Game({
		type: Phaser.WEBGL,
		parent: "stage",
		backgroundColor: "#16263d",
		banner: false,
		antialias: true,
		scale: { mode: Phaser.Scale.RESIZE, width: innerWidth, height: innerHeight },
		input: { mouse: { preventDefaultWheel: true } },
	});
	game.events.once(Phaser.Core.Events.READY, () => {
		const gl = (game.renderer as Phaser.Renderer.WebGL.WebGLRenderer).gl;
		rendererInfo = rendererString(gl);
		hookDrawCalls(gl);
		game.scene.add("map", MapScene, true, { world, terrain: canvas });
	});
	game.events.on(Phaser.Core.Events.PRE_STEP, () => {
		tPrestep = performance.now();
		drawCallsThisFrame = 0;
	});
	game.events.on(Phaser.Core.Events.POST_RENDER, () => {
		const now = performance.now();
		lastFrameDrawCalls = drawCallsThisFrame;
		const s = game.scene.getScene("map") as MapScene | null;
		if (!firstFrameDone && s && s.layers.length) {
			firstFrameDone = true;
			timings.firstFrameAt = now;
			$("#loading").hidden = true;
		}
		if (recording && tLastPost) samples.push({ dt: now - tLastPost, cpu: now - tPrestep, draws: lastFrameDrawCalls, labels: s?.labelCount ?? 0 });
		tLastPost = now;
		hud.tick(now, s);
	});
});

// ───────────────────────── HUD ─────────────────────────
const hud = {
	el: $("#hud"),
	frames: 0,
	since: 0,
	fps: 0,
	tick(now: number, s: MapScene | null) {
		this.frames++;
		if (!this.since) this.since = now;
		if (now - this.since < 400 || !s) return;
		this.fps = (this.frames * 1000) / (now - this.since);
		this.frames = 0;
		this.since = now;
		const z = s.cameras.main.zoom;
		const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
		this.el.innerHTML = `
			<div class="fps"><span class="num">${this.fps.toFixed(0)}</span><small>帧/秒</small></div>
			<dl>
				<dt>绘制调用</dt><dd class="num">${lastFrameDrawCalls}</dd>
				<dt>地点</dt><dd class="num">${world.places.length.toLocaleString("zh-CN")}</dd>
				<dt>路线</dt><dd class="num">${world.routes.length.toLocaleString("zh-CN")}</dd>
				<dt>区域</dt><dd class="num">${world.regions.length}</dd>
				<dt>显示标签</dt><dd class="num">${s.labelCount}</dd>
				<dt>缩放</dt><dd class="num">${z.toFixed(3)}×</dd>
				<dt>JS 堆</dt><dd class="num">${mem ? (mem.usedJSHeapSize / 1048576).toFixed(0) + " MB" : "未测"}</dd>
			</dl>`;
	},
};

// ───────────────────────── 控件 ─────────────────────────
$("#play").addEventListener("click", () => {
	const s = scene();
	s.playing = !s.playing;
	$("#play").textContent = s.playing ? "暂停轨迹" : "播放轨迹";
});
$("#fit").addEventListener("click", () => scene().fitView());
document.querySelectorAll<HTMLAnchorElement>("[data-scale]").forEach((a) => {
	if (Number(a.dataset.scale) === SCALE) a.setAttribute("aria-current", "true");
});

// ───────────────────────── 压测接口（供自动化调用） ─────────────────────────
function summarize(name: string, list: FrameSample[], durationMs: number, rebuildsBefore: number) {
	const dts = list.map((s) => s.dt).sort((a, b) => a - b);
	const cpus = list.map((s) => s.cpu).sort((a, b) => a - b);
	const pct = (arr: number[], q: number) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] ?? 0;
	const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
	const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
	const rb = scene().rebuilds.slice(rebuildsBefore);
	return {
		场景: name,
		帧数: list.length,
		时长ms: Math.round(durationMs),
		平均帧率: +((list.length * 1000) / durationMs).toFixed(1),
		最低帧率: +(1000 / (dts[dts.length - 1] || 1)).toFixed(1),
		"1%低帧率": +(1000 / (pct(dts, 0.99) || 1)).toFixed(1),
		帧间隔P95ms: +pct(dts, 0.95).toFixed(2),
		最长帧ms: +(dts[dts.length - 1] ?? 0).toFixed(2),
		主线程每帧平均ms: +avg(cpus).toFixed(2),
		主线程每帧P95ms: +pct(cpus, 0.95).toFixed(2),
		平均绘制调用: +avg(list.map((s) => s.draws)).toFixed(1),
		最大绘制调用: Math.max(0, ...list.map((s) => s.draws)),
		平均标签数: +avg(list.map((s) => s.labels)).toFixed(0),
		分档重建次数: rb.length,
		分档重建最长ms: +(Math.max(0, ...rb)).toFixed(2),
		JS堆MB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(1) : "未测",
	};
}

async function record(name: string, ms: number, setup: (s: MapScene) => void, drive: ((s: MapScene, elapsed: number) => void) | null) {
	const s = scene();
	setup(s);
	await new Promise((r) => setTimeout(r, 600)); // 让分档重建等一次性开销先发生
	const rebuildsBefore = s.rebuilds.length;
	samples.length = 0;
	tLastPost = 0;
	s.driverStart = performance.now();
	s.driver = drive ? (elapsed) => drive(s, Math.min(elapsed, ms)) : null;
	recording = true;
	const t0 = performance.now();
	await new Promise((r) => setTimeout(r, ms));
	recording = false;
	s.driver = null;
	return summarize(name, samples.slice(), performance.now() - t0, rebuildsBefore);
}

const bench = {
	info() {
		const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
		return {
			渲染器: rendererInfo,
			Phaser版本: Phaser.VERSION,
			视口: `${innerWidth}×${innerHeight} @${devicePixelRatio}x`,
			地点: world.places.length,
			各级地点: [0, 1, 2, 3].map((t) => world.places.filter((p) => p.tier === t).length),
			路线: world.routes.length,
			各级路线: [0, 1, 2].map((t) => world.routes.filter((r) => r.tier === t).length),
			区域: world.regions.length,
			角色轨迹: world.characters.length,
			地形纹理: `${TERRAIN_W}×${TERRAIN_H}`,
			计时ms: {
				数据生成_主线程: +timings.worldGenMs.toFixed(1),
				地形Worker计算: +timings.terrainWorkerMs.toFixed(1),
				地形Worker往返含回传: +timings.terrainRoundTripMs.toFixed(1),
				场景创建: +(timings.sceneCreateMs ?? 0).toFixed(1),
				首屏出图_自导航起: timings.firstFrameAt ? +timings.firstFrameAt.toFixed(1) : null,
				首次分档重建_图标: +(timings.lastRebuildIconsMs ?? 0).toFixed(1),
				首次分档重建_线面: +(timings.lastRebuildGraphicsMs ?? 0).toFixed(1),
			},
			JS堆MB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(1) : "未测",
		};
	},
	view(x: number, y: number, zoom: number) {
		const s = scene();
		s.cameras.main.setZoom(zoom);
		s.cameras.main.centerOn(x, y);
	},
	fit: () => scene().fitView(),
	select: (id: number) => scene().select(id),
	/** 关闭若干图层，用于定位瓶颈；传空数组恢复 */
	off(kinds: string[]) {
		const s = scene();
		s.off = new Set(kinds);
		if (!s.off.has("labels")) for (const t of s.labelShown.values()) t.setVisible(true);
	},
	screenOf(id: number) {
		const v = scene().view();
		const p = world.places[id];
		return { x: Math.round((p.x - v.left) * v.z), y: Math.round((p.y - v.top) * v.z), name: p.name };
	},
	places: () => world.places,
	staticFull: (ms = 5000) => record("全图静止", ms, (s) => { s.playing = false; s.fitView(); }, null),
	panFull: (ms = 5000) =>
		record("全图级持续平移", ms, (s) => { s.playing = false; s.fitView(); }, (s, t) => {
			const a = (t / 5000) * Math.PI * 2;
			s.cameras.main.centerOn(WORLD_W / 2 + Math.cos(a) * WORLD_W * 0.22, WORLD_H / 2 + Math.sin(a) * WORLD_H * 0.22);
		}),
	panMid: (ms = 5000, zoom = 0.35) =>
		record(`中等缩放(${zoom}×)持续平移`, ms, (s) => { s.playing = false; s.cameras.main.setZoom(zoom); }, (s, t) => {
			const a = (t / 5000) * Math.PI * 2;
			s.cameras.main.centerOn(WORLD_W / 2 + Math.cos(a) * WORLD_W * 0.3, WORLD_H / 2 + Math.sin(a * 2) * WORLD_H * 0.25);
		}),
	zoomIn: (ms = 5000, target = 2.4) => {
		const cap = world.places.find((p) => p.tier === 0)!;
		let z0 = 0.06;
		return record(`全图→街区级缩放(→${target}×)`, ms, (s) => { s.playing = false; s.fitView(); z0 = s.fitZoom(); }, (s, t) => {
			const k = t / ms;
			const z = z0 * Math.pow(target / z0, k);
			s.cameras.main.setZoom(z);
			s.cameras.main.centerOn(WORLD_W / 2 + (cap.x - WORLD_W / 2) * Math.min(1, k * 1.6), WORLD_H / 2 + (cap.y - WORLD_H / 2) * Math.min(1, k * 1.6));
		});
	},
	trajectory: (ms = 10000) =>
		record("轨迹动画播放", ms, (s) => { s.fitView(); s.chapterT = 0; s.playing = true; }, null).then((r) => {
			scene().playing = false;
			return r;
		}),
};
(window as unknown as { bench: typeof bench }).bench = bench;
