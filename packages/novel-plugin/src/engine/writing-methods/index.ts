/**
 * 写作法公共入口：契约、内置方法数据、注册表（含作者自定义）与阶段判定。
 * pacing-profile/resolve.ts 会动态调用这里导出的 getWritingMethodPacingOverride。
 */
export type * from "./types.js";
export { DEFAULT_WRITING_METHOD_ID } from "./types.js";
export {
  BUILTIN_WRITING_METHODS,
  HEROS_JOURNEY_METHOD,
  KISHOTENKETSU_JU_METHOD,
  MCKEE_THREE_ACT_METHOD,
  SNOWFLAKE_METHOD,
  STORY_ENGINEERING_METHOD,
  TRUBY_22_METHOD,
  WEBNOVEL_QIDIAN_METHOD,
} from "./builtin/index.js";
export {
  AUTHOR_WRITING_METHODS_DIR,
  MAX_LAYER_QUESTIONS,
  WRITING_METHOD_ID_PATTERN,
  WritingMethodSchema,
  getBookWritingMethod,
  getWritingMethod,
  getWritingMethodPacingOverride,
  listWritingMethods,
  validateWritingMethod,
  type BookWritingMethod,
  type WritingMethodList,
  type WritingMethodLoadError,
} from "./registry.js";
export {
  anchorToChapter,
  nextWritingMethodAnchor,
  resolveWritingMethodAnchors,
  resolveWritingMethodStage,
  type AnchorContext,
  type ResolveWritingMethodStageInput,
} from "./stage.js";
export {
  alignVolumeAnchorRatio,
  describeWritingMethodPacingChanges,
  formatPacingValue,
  volumeStageIndex,
  volumeStageLayout,
  writingMethodPacingChanges,
  type VolumeStageLayout,
  type WritingMethodPacingChange,
} from "./pacing.js";
