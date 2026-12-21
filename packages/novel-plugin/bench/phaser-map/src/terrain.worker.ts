/// <reference lib="webworker" />
import { SEA_LEVEL, colorAt, heightAt } from "./terrain";

interface TerrainRequest {
	width: number;
	height: number;
	seed: number;
	aspect: number;
}

self.onmessage = (event: MessageEvent<TerrainRequest>) => {
	const t0 = performance.now();
	const { width, height, seed, aspect } = event.data;
	const heights = new Float32Array(width * height);
	for (let y = 0; y < height; y++) {
		const ny = (y + 0.5) / height;
		for (let x = 0; x < width; x++) {
			heights[y * width + x] = heightAt((x + 0.5) / width, ny, seed, aspect);
		}
	}
	const tHeight = performance.now();

	// 着色 + 山体阴影（光从西北来）
	const pixels = new Uint8ClampedArray(width * height * 4);
	const rgb: [number, number, number] = [0, 0, 0];
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = y * width + x;
			const h = heights[i];
			colorAt(h, rgb);
			let shade = 1;
			if (h > SEA_LEVEL) {
				const hl = heights[y * width + Math.max(0, x - 1)];
				const hu = heights[Math.max(0, y - 1) * width + x];
				const slope = (h - hl) + (h - hu);
				shade = Math.min(1.25, Math.max(0.6, 1 + slope * 38));
			} else {
				// 近岸浅水泛白
				const coast = Math.max(0, 1 - (SEA_LEVEL - h) / 0.05);
				shade = 1 + coast * 0.12;
			}
			const o = i * 4;
			pixels[o] = rgb[0] * shade;
			pixels[o + 1] = rgb[1] * shade;
			pixels[o + 2] = rgb[2] * shade;
			pixels[o + 3] = 255;
		}
	}
	const t1 = performance.now();
	(self as unknown as Worker).postMessage(
		{ width, height, pixels, heightMs: tHeight - t0, totalMs: t1 - t0 },
		[pixels.buffer],
	);
};
