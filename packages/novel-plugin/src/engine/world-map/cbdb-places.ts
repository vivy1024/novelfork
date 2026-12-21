import { createRequire } from "node:module";
import { z } from "zod";
import { toSimplifiedText } from "../text/zh-variants.js";

const period = { first: z.number().int().nullable(), last: z.number().int().nullable() };
const name = z.string().min(1).max(255);
const row = z.object({
  id: z.number().int(), name, aliases: z.string().nullable(), ...period,
  type: z.string().nullable(), code: z.number().int(), lon: z.number().nullable(), lat: z.number().nullable(),
});
const parent = z.object({ id: z.number().int(), name, ...period });
export const cbdbIndex = z.object({
  version: z.string().regex(/^cbdb_\d{8}$/),
  places: z.array(row).min(1).max(100_000), parents: z.array(parent).max(500_000),
});
type Index = z.infer<typeof cbdbIndex>;
type Place = Index["places"][number];

/** 只读外部数据库，不执行迁移，也不将人物、笔记等写入本地索引。 */
export function extractCbdbPlaces(path: string, version: string): Index {
  const require = createRequire(import.meta.url);
  const bun = !!process.versions.bun;
  const Database = bun ? require("bun:sqlite").Database : require("node:sqlite").DatabaseSync;
  const db = new Database(path, bun ? { readonly: true } : { readOnly: true });
  const rows = (sql: string) => {
    const statement = db.prepare(sql);
    try { return statement.all(); } finally { if (bun) statement.finalize(); }
  };
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    return cbdbIndex.parse({
      version,
      places: rows(`SELECT c_addr_id AS id, c_name_chn AS name, c_alt_names AS aliases,
        c_firstyear AS first, c_lastyear AS last, c_admin_type AS type, c_admin_cat_code AS code,
        x_coord AS lon, y_coord AS lat FROM ADDR_CODES WHERE c_addr_id > 0 AND c_name_chn <> '' LIMIT 100001`),
      parents: rows(`SELECT b.c_addr_id AS id, p.c_name_chn AS name, b.c_firstyear AS first, b.c_lastyear AS last
        FROM ADDR_BELONGS_DATA b JOIN ADDR_CODES p ON p.c_addr_id = b.c_belongs_to
        WHERE p.c_addr_id > 0 AND p.c_name_chn <> '' LIMIT 500001`),
    });
  } finally { db.close(); }
}

// 类别代码并非层级序号。按大区、府州、县、其他分档，同档只按资料库 ID 稳定展示。
const admin = new Map<number, [string, number]>([
  [137, ["省", 0]], [188, ["行省", 0]], [24, ["道", 0]], [112, ["路", 0]],
  [62, ["府", 1]], [215, ["州", 1]], [212, ["直隶州", 1]], [95, ["郡", 1]], [93, ["军", 1]],
  [21, ["县", 2]], [160, ["厅", 2]], [176, ["卫", 2]], [140, ["市", 2]],
]);
function covers({ first, last }: Pick<Place, "first" | "last">, year: number) {
  return first != null && last != null && first <= year && year <= last;
}
function posOf({ lat, lon }: Place) {
  return lat != null && lon != null && Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && (lat || lon) ? { lat, lon } : null;
}

export class CbdbPlaces {
  private readonly byName = new Map<string, Set<Place>>();
  private readonly byId = new Map<number, Place>();
  private readonly parents = new Map<number, Index["parents"]>();
  constructor(private readonly index: Index) {
    for (const p of index.places) {
      this.byId.set(p.id, p);
      const label = admin.get(p.code)?.[0];
      const base = toSimplifiedText(p.name.trim());
      const names = [base, ...(p.aliases ?? "").split(/[;；、]/).map((s) => toSimplifiedText(s.trim()))];
      if (label) {
        if (base.endsWith(label) && base.length > label.length) names.push(base.slice(0, -label.length));
        else names.push(base + label);
      }
      for (const key of names) {
        if (!key) continue;
        const set = this.byName.get(key) ?? new Set<Place>();
        set.add(p);
        this.byName.set(key, set);
      }
    }
    for (const item of index.parents) {
      const list = this.parents.get(item.id) ?? [];
      list.push(item);
      this.parents.set(item.id, list);
    }
  }

  lookup(location: string, year: number) {
    const all = [...(this.byName.get(toSimplifiedText(location.trim())) ?? [])];
    const matching = all.filter((p) => covers(p, year));
    // 异代记录只提示存在，绝不把下一朝的坐标当作当年的查证结果。
    const candidates = matching.sort((a, b) => (admin.get(a.code)?.[1] ?? 3) - (admin.get(b.code)?.[1] ?? 3) || a.id - b.id)
      .map((p) => ({
        name: p.name, id: p.id, admin: admin.get(p.code)?.[0] ?? p.type, first: p.first, last: p.last,
        parents: [...new Set(this.parents.get(p.id)?.filter((r) => covers(r, year)).map((r) => r.name))],
        pos: posOf(p), source: "cbdb", reference: `${this.index.version}:${p.id}:${year}`,
      }));
    return { location, year, candidates, otherPeriods: all.length - matching.length };
  }

  /** 防止手填坐标或借用别的年代冒充资料库结果。 */
  matches(reference: string, pos: { lat: number; lon: number }) {
    const [version, id, year] = reference.split(":");
    const p = this.byId.get(Number(id));
    return !!p && version === this.index.version && reference === `${version}:${p.id}:${Number(year)}`
      && Number.isSafeInteger(Number(year)) && Number(year) !== 0 && covers(p, Number(year))
      && !!posOf(p) && p.lat === pos.lat && p.lon === pos.lon;
  }
}
