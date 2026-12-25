/**
 * 浏览器构建的 node 内置模块桩。
 *
 * 产品前端的模块图会经由 `@vivy1024/novelfork-core` 根入口（如 ai-gate）
 * 拖进少量 server 侧模块（storage/state）。这些模块对 `node:fs/promises`
 * 等的具名导入一旦在 rollup 渲染期幸存（摇树是边际性的，随模块图微涨而
 * 翻转），就会撞上 `__vite-browser-external` 空壳导致整个构建硬崩——
 * v0.0.3 期间已实际发生两次。
 *
 * 因此 vite.config 把这些说明符 alias 到本文件：具名导出一律是"浏览器
 * 不支持"的显式抛错函数。任何真实调用都会立刻得到可诊断的错误，而不是
 * 静默 undefined；同时让构建不再依赖摇树运气。
 */

function unavailable(name: string): () => never {
  return () => {
    throw new Error(`[browser-stub] node:${name} 在浏览器端不可用（该调用应只发生在 server 侧）`);
  };
}

// ── node:fs/promises ────────────────────────────────────────────────
export const access = unavailable("fs/promises.access");
export const appendFile = unavailable("fs/promises.appendFile");
export const copyFile = unavailable("fs/promises.copyFile");
export const cp = unavailable("fs/promises.cp");
export const lstat = unavailable("fs/promises.lstat");
export const mkdir = unavailable("fs/promises.mkdir");
export const mkdtemp = unavailable("fs/promises.mkdtemp");
export const open = unavailable("fs/promises.open");
export const opendir = unavailable("fs/promises.opendir");
export const readdir = unavailable("fs/promises.readdir");
export const readFile = unavailable("fs/promises.readFile");
export const realpath = unavailable("fs/promises.realpath");
export const rename = unavailable("fs/promises.rename");
export const rm = unavailable("fs/promises.rm");
export const stat = unavailable("fs/promises.stat");
export const statfs = unavailable("fs/promises.statfs");
export const unlink = unavailable("fs/promises.unlink");
export const writeFile = unavailable("fs/promises.writeFile");

// ── node:fs ─────────────────────────────────────────────────────────
/** node:fs 的常量表：只在服务端读文件时用，前端拿到空对象不会被调用。 */
export const constants = Object.freeze({}) as Readonly<Record<string, number>>;
export const copyFileSync = unavailable("fs.copyFileSync");
export const createWriteStream = unavailable("fs.createWriteStream");
export const existsSync = unavailable("fs.existsSync") as unknown as (path: string) => boolean;
export const lstatSync = unavailable("fs.lstatSync");
export const mkdirSync = unavailable("fs.mkdirSync");
export const mkdtempSync = unavailable("fs.mkdtempSync");
export const readFileSync = unavailable("fs.readFileSync") as unknown as (path: string) => string;
export const readdirSync = unavailable("fs.readdirSync");
export const realpathSync = unavailable("fs.realpathSync") as unknown as (path: string) => string;
export const renameSync = unavailable("fs.renameSync");
export const rmSync = unavailable("fs.rmSync");
export const statSync = unavailable("fs.statSync");
export const unlinkSync = unavailable("fs.unlinkSync");
export const writeFileSync = unavailable("fs.writeFileSync");

// ── node:crypto ─────────────────────────────────────────────────────
export const createCipheriv = unavailable("crypto.createCipheriv");
export const createDecipheriv = unavailable("crypto.createDecipheriv");
export const createHash = unavailable("crypto.createHash");
export const createHmac = unavailable("crypto.createHmac");
export const randomBytes = unavailable("crypto.randomBytes");
export const randomUUID = unavailable("crypto.randomUUID") as unknown as () => string;

// ── node:module ─────────────────────────────────────────────────────
export const createRequire = unavailable("module.createRequire");

// ── node:os ─────────────────────────────────────────────────────────
// hostname 由书籍锁的「主机 + 进程」判活引入（core/state/manager.ts），
// 经 core 根入口进入前端模块图；缺它会让整个产品构建硬崩。
export const cpus = unavailable("os.cpus");
export const homedir = unavailable("os.homedir") as unknown as () => string;
export const hostname = unavailable("os.hostname") as unknown as () => string;
export const platform = unavailable("os.platform") as unknown as () => string;
export const tmpdir = unavailable("os.tmpdir") as unknown as () => string;
// release / version 是常量而非函数：调用即抛错会掩盖真实语义，这里直接给字符串。
export const release = "browser";
export const version = "browser";

// ── node:events ─────────────────────────────────────────────────────
// MCP stdio/sse transport 经 core 根入口进入模块图；`extends EventEmitter`
// 只要构造器形状，真正 new 才抛错。
export class EventEmitter {
  constructor() {
    throw new Error("[browser-stub] node:events.EventEmitter 在浏览器端不可用（该调用应只发生在 server 侧）");
  }
}

// ── node:zlib ───────────────────────────────────────────────────────
export const createInflateRaw = unavailable("zlib.createInflateRaw");
export const deflateRawSync = unavailable("zlib.deflateRawSync");
export const gunzipSync = unavailable("zlib.gunzipSync");
export const gzipSync = unavailable("zlib.gzipSync");
export const inflateRawSync = unavailable("zlib.inflateRawSync") as unknown as (data: Uint8Array) => Uint8Array;
