/** 观察者认知只由世界地图专用视角查询解读，不能归约为客观事实。 */
export const WORLD_BELIEF_PREDICATE = "world-belief:v1";

export const RESERVED_PREDICATE_EXPLANATION = {
  whatHappened: "普通记忆不能使用角色认知的保留谓词。",
  whyItMatters: "角色的说法需要单独核对观察者、获悉章节和证据，不能当作客观事实。",
  suggestedAction: "请用 jingwei.write 的 action=map、mapAction=record_belief 记录认知，或改用普通事实谓词。",
};
export const RESERVED_PREDICATE_MESSAGE = Object.values(RESERVED_PREDICATE_EXPLANATION).join("");

/** 仅供静态 SQL 片段拼接；在汇总、排序和分页前隔离保留谓词。 */
export const ORDINARY_MEMORY_SQL = `predicate <> '${WORLD_BELIEF_PREDICATE}'`;
