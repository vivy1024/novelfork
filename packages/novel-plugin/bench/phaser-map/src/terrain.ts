/**
 * 地形高度场：主线程（放置地点时判断海陆）与 Worker（烘焙底图纹理）共用同一份函数，
 * 保证两边结果一致且完全确定（固定种子）。
 */

export const SEA_LEVEL = 0.46;

function hash2(ix: number, iy: number, seed: number): number {
	let h = (ix * 374761393 + iy * 668265263 + seed * 2246822519) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	h = h ^ (h >>> 16);
	return (h >>> 0) / 4294967295;
}

function smooth(t: number): number {
	return t * t * (3 - 2 * t);
}

/** 值噪声，返回 0..1 */
export function valueNoise(x: number, y: number, seed: number): number {
	const ix = Math.floor(x);
	const iy = Math.floor(y);
	const fx = smooth(x - ix);
	const fy = smooth(y - iy);
	const a = hash2(ix, iy, seed);
	const b = hash2(ix + 1, iy, seed);
	const c = hash2(ix, iy + 1, seed);
	const d = hash2(ix + 1, iy + 1, seed);
	return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

export function fbm(x: number, y: number, seed: number, octaves: number): number {
	let sum = 0;
	let amp = 0.5;
	let freq = 1;
	let norm = 0;
	for (let o = 0; o < octaves; o++) {
		sum += valueNoise(x * freq, y * freq, seed + o * 17) * amp;
		norm += amp;
		amp *= 0.5;
		freq *= 2.03;
	}
	return sum / norm;
}

/**
 * nx, ny 为 0..1 的归一化世界坐标；aspect = 宽/高。返回 0..1 的高度。
 */
export function heightAt(nx: number, ny: number, seed: number, aspect: number, octaves = 7): number {
	const x = nx * aspect * 3.2;
	const y = ny * 3.2;
	// 域扭曲让海岸线更自然
	const wx = fbm(x + 11.3, y + 4.7, seed + 101, 3) - 0.5;
	const wy = fbm(x - 7.1, y + 9.2, seed + 202, 3) - 0.5;
	let h = fbm(x + wx * 0.9, y + wy * 0.9, seed, octaves);
	// 大陆形状：中间高、四周沉入海
	const dx = (nx - 0.5) * 2;
	const dy = (ny - 0.5) * 2;
	const edge = Math.max(Math.abs(dx), Math.abs(dy));
	const falloff = Math.max(0, edge - 0.62) / 0.38;
	h = h * 1.08 + 0.06 - falloff * falloff * 0.5;
	// 山脊
	const ridge = 1 - Math.abs(fbm(x * 0.9 + 3, y * 0.9 - 5, seed + 303, 4) * 2 - 1);
	h += Math.max(0, ridge - 0.8) * 0.35 * (h > SEA_LEVEL ? 1 : 0.3);
	return Math.min(1, Math.max(0, h));
}

type RGB = [number, number, number];
const STOPS: Array<[number, RGB]> = [
	[0.0, [22, 46, 82]],
	[0.36, [38, 78, 122]],
	[SEA_LEVEL - 0.005, [86, 140, 170]],
	[SEA_LEVEL, [214, 202, 160]],
	[SEA_LEVEL + 0.02, [150, 172, 104]],
	[0.58, [104, 142, 78]],
	[0.66, [78, 112, 64]],
	[0.74, [128, 116, 88]],
	[0.86, [150, 138, 124]],
	[0.95, [236, 236, 240]],
	[1.0, [255, 255, 255]],
];

export function colorAt(h: number, out: RGB): RGB {
	for (let i = 1; i < STOPS.length; i++) {
		const [h1, c1] = STOPS[i];
		if (h <= h1) {
			const [h0, c0] = STOPS[i - 1];
			const t = (h - h0) / Math.max(1e-6, h1 - h0);
			out[0] = c0[0] + (c1[0] - c0[0]) * t;
			out[1] = c0[1] + (c1[1] - c0[1]) * t;
			out[2] = c0[2] + (c1[2] - c0[2]) * t;
			return out;
		}
	}
	const last = STOPS[STOPS.length - 1][1];
	out[0] = last[0];
	out[1] = last[1];
	out[2] = last[2];
	return out;
}
