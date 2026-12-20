/** 设置页和叙述者共用；在同一把 book.json 锁内停用或恢复原有自定义。 */
import { BookConfigUnreadableError, updateBookConfig } from "../book-config/book-config-lock.js";
import type { PacingPresetSelection } from "./presets.js";
import { capturePacingCustom, normalizeLegacyPacingConfig, readInactivePacingCustom, resolvePacingPresetSelection, restoreInactivePacingCustom } from "./profile.js";

export type SavePacingPresetResult =
  | {
      readonly ok: true;
      readonly previous: PacingPresetSelection;
      readonly selection: PacingPresetSelection;
      readonly hasInactiveCustomPacing: boolean;
    }
  | { readonly ok: false; readonly code: string; readonly explanation: string };

export async function savePacingPreset(bookRoot: string, selection: PacingPresetSelection): Promise<SavePacingPresetResult> {
  let previous: PacingPresetSelection | undefined;
  try {
    const written = await updateBookConfig(bookRoot, (raw) => {
      if (!raw) return null;
      const current = normalizeLegacyPacingConfig(raw);
      previous = resolvePacingPresetSelection(current);
      if (selection === "custom") {
        if (previous === "custom") return null;
        const restored = restoreInactivePacingCustom(current);
        return restored ? { ...restored, updatedAt: new Date().toISOString() } : null;
      }
      const active = capturePacingCustom(current);
      const { pacingOverrides, ...rest } = current;
      return {
        ...rest,
        pacingPreset: selection,
        ...(active ? { inactivePacingCustom: active } : {}),
        updatedAt: new Date().toISOString(),
      };
    });
    if (written && previous) {
      return {
        ok: true,
        previous,
        selection: resolvePacingPresetSelection(written),
        hasInactiveCustomPacing: readInactivePacingCustom(written) !== undefined,
      };
    }
    if (previous === "custom") return { ok: true, previous, selection: previous, hasInactiveCustomPacing: false };
    if (previous) {
      return { ok: false, code: "no-custom-pacing", explanation: "没有保留过可恢复的自定义节奏，本书节奏未改动。请选用现有档位。" };
    }
    return { ok: false, code: "book-not-found", explanation: "找不到这本书的 book.json，本书节奏没有保存。请从书架重新打开这本书。" };
  } catch (error) {
    if (error instanceof BookConfigUnreadableError) return { ok: false, code: error.code, explanation: error.message };
    throw error;
  }
}
