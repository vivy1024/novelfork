/**
 * 中文字形图集管理器（纯逻辑，支持按需扩充、上限控制与 LRU 槽位回收）。
 *
 * 与渲染层解耦：调用方在 `ensureChars` 返回 `added` / `evicted` 变更后，
 * 仅对新增槽位调用 Canvas 绘制并重新上传纹理（jsdom 单测无需 WebGL）。
 */

export interface CjkGlyphAtlasOptions {
  /** 图集最大可容纳字符数，默认 2048。 */
  readonly maxGlyphs?: number;
  /** 单个字形槽位边长（像素），默认 36。 */
  readonly cellSize?: number;
  /** 图集每行槽位数，默认 64。 */
  readonly atlasCols?: number;
}

export interface GlyphEntry {
  readonly char: string;
  readonly slot: number;
  readonly col: number;
  readonly row: number;
  /** 槽位在图集画布中的像素坐标（左上角）。 */
  readonly px: number;
  readonly py: number;
  /** 归一化 UV 坐标 ∈ [0, 1]。 */
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

export interface GlyphUpdateResult {
  readonly added: readonly GlyphEntry[];
  readonly evicted: readonly string[];
  /** 单次调用去重后的字符数超过容量时，未能放入图集的溢出字符。 */
  readonly overflow: readonly string[];
  /** 是否需要上传更新后的图集纹理。 */
  readonly dirty: boolean;
}

export interface CjkGlyphAtlasStats {
  readonly count: number;
  readonly maxGlyphs: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly totalEvictions: number;
}

export class CjkGlyphAtlas {
  readonly maxGlyphs: number;
  readonly cellSize: number;
  readonly atlasCols: number;
  readonly atlasRows: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;

  /** Map 保持插入顺序，作为 LRU 队列（队头最久未使用，队尾最新使用）。 */
  private readonly entries = new Map<string, GlyphEntry>();
  private readonly freeSlots: number[] = [];
  private nextSlot = 0;
  private totalEvictions = 0;

  constructor(options: CjkGlyphAtlasOptions = {}) {
    this.maxGlyphs = Math.max(1, options.maxGlyphs ?? 2048);
    this.cellSize = Math.max(8, options.cellSize ?? 36);
    this.atlasCols = Math.max(1, options.atlasCols ?? 64);
    this.atlasRows = Math.max(1, Math.ceil(this.maxGlyphs / this.atlasCols));
    this.atlasWidth = this.atlasCols * this.cellSize;
    this.atlasHeight = this.atlasRows * this.cellSize;
  }

  get size(): number {
    return this.entries.size;
  }

  hasChar(char: string): boolean {
    return this.entries.has(char);
  }

  /** 读取字形并刷新 LRU 访问顺序。 */
  getGlyph(char: string): GlyphEntry | undefined {
    const entry = this.entries.get(char);
    if (!entry) return undefined;
    this.entries.delete(char);
    this.entries.set(char, entry);
    return entry;
  }

  /**
   * 按需将文本中的新字符加入图集。
   * - 本次调用涉及的字符不会被本次回收；
   * - 超过 `maxGlyphs` 时仅回收本次未涉及的最久未使用槽位；
   * - 若单次文本去重后本身超过 `maxGlyphs`，多余字符写入 `overflow` 返回，不静默错位。
   */
  ensureChars(text: string): GlyphUpdateResult {
    const added: GlyphEntry[] = [];
    const evicted: string[] = [];
    const overflow: string[] = [];
    const protectedChars = new Set<string>();
    const uniqueChars: string[] = [];

    for (const ch of text) {
      if (ch === "\n" || ch === "\r" || ch === "\t") continue;
      if (!protectedChars.has(ch)) {
        protectedChars.add(ch);
        uniqueChars.push(ch);
      }
    }

    // 先刷新本次已命中字符的 LRU 顺序，确保它们不会被后续回收。
    for (const ch of uniqueChars) {
      const existing = this.entries.get(ch);
      if (existing) {
        this.entries.delete(ch);
        this.entries.set(ch, existing);
      }
    }

    for (const ch of uniqueChars) {
      if (this.entries.has(ch)) continue;

      let slot: number;
      if (this.entries.size >= this.maxGlyphs) {
        let oldestKey: string | undefined;
        for (const key of this.entries.keys()) {
          if (!protectedChars.has(key)) {
            oldestKey = key;
            break;
          }
        }
        if (oldestKey === undefined) {
          overflow.push(ch);
          continue;
        }
        const oldest = this.entries.get(oldestKey)!;
        this.entries.delete(oldestKey);
        slot = oldest.slot;
        evicted.push(oldestKey);
        this.totalEvictions++;
      } else if (this.freeSlots.length > 0) {
        slot = this.freeSlots.pop()!;
      } else {
        slot = this.nextSlot++;
      }

      const col = slot % this.atlasCols;
      const row = Math.floor(slot / this.atlasCols);
      const px = col * this.cellSize;
      const py = row * this.cellSize;
      const entry: GlyphEntry = {
        char: ch,
        slot,
        col,
        row,
        px,
        py,
        u0: px / this.atlasWidth,
        v0: py / this.atlasHeight,
        u1: (px + this.cellSize) / this.atlasWidth,
        v1: (py + this.cellSize) / this.atlasHeight,
      };

      this.entries.set(ch, entry);
      added.push(entry);
    }

    return {
      added,
      evicted,
      overflow,
      dirty: added.length > 0 || evicted.length > 0,
    };
  }

  /** 清空全部字形并重置槽位池。 */
  clear(): void {
    this.entries.clear();
    this.freeSlots.length = 0;
    this.nextSlot = 0;
  }

  getStats(): CjkGlyphAtlasStats {
    return {
      count: this.entries.size,
      maxGlyphs: this.maxGlyphs,
      atlasWidth: this.atlasWidth,
      atlasHeight: this.atlasHeight,
      totalEvictions: this.totalEvictions,
    };
  }
}
