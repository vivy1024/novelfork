/**
 * 批内别名：同一批操作里先建的元素可以起个别名（alias），后续操作用 `$别名` 引用它，
 * 不必等这一批落盘拿到真实 id 再提交第二批。
 *
 * 规则：
 * - 别名只在本批内有效，形如 `[A-Za-z_][A-Za-z0-9_-]{0,40}`；
 * - 引用写成 `$别名`；引用未定义的别名、重复定义同一别名都整批拒绝；
 * - 不以 `$` 开头的引用原样返回（按真实 id 或名称解析）。
 */

const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,40}$/u;

export class CanvasAliasError extends Error {
  constructor(message: string, readonly alias: string) {
    super(message);
    this.name = "CanvasAliasError";
  }
}

export interface CanvasAliasRegistry {
  /** 登记别名 → 真实 id。 */
  define(alias: string, id: string): void;
  /** 解析引用：`$别名` 换成真实 id，其他原样返回。 */
  resolve(ref: string): string;
  /** 引用是否形如 `$别名`。 */
  isAliasRef(ref: string): boolean;
  entries(): ReadonlyArray<readonly [string, string]>;
}

export function isValidAlias(alias: string): boolean {
  return ALIAS_PATTERN.test(alias);
}

export function createAliasRegistry(): CanvasAliasRegistry {
  const map = new Map<string, string>();
  return {
    define(alias, id) {
      const name = alias.trim().replace(/^\$/u, "");
      if (!isValidAlias(name)) {
        throw new CanvasAliasError(`别名「${alias}」不合法：只能用字母、数字、下划线和连字符，且以字母或下划线开头。`, alias);
      }
      if (map.has(name)) {
        throw new CanvasAliasError(`别名「${name}」在本批内重复定义。`, name);
      }
      map.set(name, id);
    },
    resolve(ref) {
      const trimmed = ref.trim();
      if (!trimmed.startsWith("$")) return trimmed;
      const name = trimmed.slice(1);
      const id = map.get(name);
      if (id === undefined) {
        throw new CanvasAliasError(`引用了未定义的别名「$${name}」：别名必须在本批更早的操作里用 alias 定义。`, name);
      }
      return id;
    },
    isAliasRef(ref) {
      return ref.trim().startsWith("$");
    },
    entries() {
      return [...map.entries()];
    },
  };
}
