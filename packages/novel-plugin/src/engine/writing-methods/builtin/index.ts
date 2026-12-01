import type { WritingMethod } from "../types.js";
import { HEROS_JOURNEY_METHOD } from "./heros-journey.js";
import { KISHOTENKETSU_JU_METHOD } from "./kishotenketsu-ju.js";
import { MCKEE_THREE_ACT_METHOD } from "./mckee-three-act.js";
import { SNOWFLAKE_METHOD } from "./snowflake.js";
import { STORY_ENGINEERING_METHOD } from "./story-engineering.js";
import { TRUBY_22_METHOD } from "./truby-22.js";
import { WEBNOVEL_QIDIAN_METHOD } from "./webnovel-qidian.js";

/** 内置写作法（默认方法排第一）。 */
export const BUILTIN_WRITING_METHODS: readonly WritingMethod[] = [
  WEBNOVEL_QIDIAN_METHOD,
  KISHOTENKETSU_JU_METHOD,
  SNOWFLAKE_METHOD,
  MCKEE_THREE_ACT_METHOD,
  STORY_ENGINEERING_METHOD,
  TRUBY_22_METHOD,
  HEROS_JOURNEY_METHOD,
];

export {
  HEROS_JOURNEY_METHOD,
  KISHOTENKETSU_JU_METHOD,
  MCKEE_THREE_ACT_METHOD,
  SNOWFLAKE_METHOD,
  STORY_ENGINEERING_METHOD,
  TRUBY_22_METHOD,
  WEBNOVEL_QIDIAN_METHOD,
};
