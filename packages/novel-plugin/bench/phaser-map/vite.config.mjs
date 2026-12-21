// 仅供本压测小样使用的独立 Vite 配置，不接入产品构建。
// 启动（仓库根目录）：
//   packages/studio/node_modules/.bin/vite --config packages/novel-plugin/bench/phaser-map/vite.config.mjs
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

export default {
	root: here,
	// 预构建缓存与产物都留在本目录内，不写到包的 node_modules
	cacheDir: resolve(here, ".vite-cache"),
	build: { outDir: resolve(here, "dist"), emptyOutDir: true },
	worker: { format: "es" },
	server: { port: 5391, strictPort: true, host: "127.0.0.1", open: false },
	preview: { port: 5391, strictPort: true, host: "127.0.0.1" },
};
