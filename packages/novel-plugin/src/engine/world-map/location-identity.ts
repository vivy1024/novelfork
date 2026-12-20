import type { WorldLocationNode } from "./types.js";

interface LocationEntry {
  readonly id: string;
  readonly title: string;
  readonly aliases: readonly string[];
}

interface LocationEntity {
  readonly id: string;
  readonly entryId: string | null;
  readonly name: string;
  readonly aliases: readonly string[];
}

function nameKey(value: string): string {
  return value.trim().toLowerCase();
}

/** 一旦碰到不同地点就永久标为歧义，不能被第三次写入重新变回唯一。 */
function uniqueIndex() {
  const values = new Map<string, string>();
  const ambiguous = new Set<string>();
  function add(key: string, locationId: string) {
    if (!key || ambiguous.has(key)) return;
    const previous = values.get(key);
    if (previous && previous !== locationId) {
      ambiguous.add(key);
      values.delete(key);
    } else {
      values.set(key, locationId);
    }
  }
  return { values, ambiguous, add };
}

/**
 * 在完整地图上判定唯一性，再裁剪目标地点。旧磁盘名、经纬正名、别名平等参与消歧；
 * ID 不折叠大小写。无绑定的旧图可用唯一名称补位，绝不以文字覆盖冲突的条目绑定。
 */
export function createLocationIdentityIndex(
  locations: readonly WorldLocationNode[],
  entries: readonly LocationEntry[] = [],
  entities: readonly LocationEntity[] = [],
) {
  const entryById = new Map(entries.map((entry) => [entry.id, entry]));
  const nameById = new Map<string, string>();
  const unbound = new Set<string>();
  const ids = uniqueIndex();
  const names = uniqueIndex();
  for (const location of locations) {
    const { id, jingweiEntryId } = location;
    const entry = jingweiEntryId ? entryById.get(jingweiEntryId) : undefined;
    nameById.set(id, entry?.title.trim() || location.name.trim());
    ids.add(id, id);
    if (jingweiEntryId) ids.add(jingweiEntryId, id);
    else unbound.add(id);
    names.add(nameKey(location.name), id);
    if (entry) {
      names.add(nameKey(entry.title), id);
      for (const alias of entry.aliases) names.add(nameKey(alias), id);
    }
  }

  function resolve(text: string, entryId?: string | null): string | null {
    const binding = entryId?.trim();
    const value = text.trim();
    const stableId = binding || value;
    if (ids.ambiguous.has(stableId)) return null;
    const byId = ids.values.get(stableId);
    if (byId) return byId;
    const byName = names.values.get(nameKey(value));
    if (!byName || (binding && !unbound.has(byName))) return null;
    return byName;
  }

  // 先统一定位，再纳入实体别名，避免先读到的别名改变后续实体的归属。
  const bindings = entities.map((entity) => resolve(entity.name, entity.entryId));
  entities.forEach((entity, i) => {
    const locationId = bindings[i];
    if (!locationId) return;
    ids.add(entity.id, locationId);
    names.add(nameKey(entity.name), locationId);
    for (const alias of entity.aliases) names.add(nameKey(alias), locationId);
  });

  return { resolve, nameById, aliasToLocationId: names.values, idToLocationId: ids.values };
}
