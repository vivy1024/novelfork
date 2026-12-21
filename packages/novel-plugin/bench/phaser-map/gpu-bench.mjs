// 补充对照：用本机 Chrome 无头模式（开启 GPU）跑同一套压测，不弹窗口。
// 只用 Node 自带的 fetch / WebSocket 走 CDP，不依赖额外库。
// 前提：小样已在 http://127.0.0.1:5391 运行（vite preview）。
// 用法：node packages/novel-plugin/bench/phaser-map/gpu-bench.mjs [chrome路径]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chrome = process.argv[2] ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const port = 9333;
const profile = mkdtempSync(join(tmpdir(), "phaser-map-gpu-"));
const proc = spawn(chrome, [
	"--headless=new",
	`--remote-debugging-port=${port}`,
	`--user-data-dir=${profile}`,
	"--window-size=1280,900",
	"--enable-gpu",
	"--use-angle=d3d11",
	"--ignore-gpu-blocklist",
	"--enable-precise-memory-info",
	"--no-first-run",
	"--no-default-browser-check",
	"about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
	for (let i = 0; i < 50; i++) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/json/list`);
			const list = await res.json();
			const page = list.find((t) => t.type === "page");
			if (page) return page;
		} catch {}
		await sleep(200);
	}
	throw new Error("连不上 Chrome 调试端口");
}

let ws;
let seq = 0;
const pending = new Map();
function send(method, params = {}) {
	const id = ++seq;
	ws.send(JSON.stringify({ id, method, params }));
	return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
async function evaluate(expr) {
	const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
	if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
	return r.result.value;
}

const results = {};
try {
	const page = await targets();
	ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((r) => (ws.onopen = r));
	ws.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.id && pending.has(msg.id)) {
			const p = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
		}
	};
	await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
	for (const scale of [1, 2]) {
		await send("Page.navigate", { url: `http://127.0.0.1:5391/?scale=${scale}` });
		await sleep(4000);
		const info = await evaluate("bench.info()");
		const runs = [];
		const list = scale === 1
			? ["bench.staticFull(5000)", "bench.panFull(5000)", "bench.panMid(5000)", "bench.zoomIn(5000)", "bench.trajectory(10000)"]
			: ["bench.panFull(5000)", "bench.staticFull(5000)"];
		for (const call of list) runs.push(await evaluate(call));
		results[`scale${scale}`] = { info, runs };
	}
} finally {
	try { ws?.close(); } catch {}
	proc.kill();
	await sleep(800);
	try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(JSON.stringify(results, null, 1));
