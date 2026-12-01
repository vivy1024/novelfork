**版本**: v0.1.1
**创建日期**: 2026-06-25
**更新日期**: 2026-12-01
**状态**: current
**文档类型**: current

# NovelFork 文档

产品行为的事实来源是**当前源码**；这里是与之配套的说明。开发约定、硬边界与验证纪律见仓库根 [CLAUDE.md](../CLAUDE.md)，项目介绍见根 [README.md](../README.md)。

## 当前事实入口

- [架构总览](./architecture/README.md)：包与职责、27 个叙述者工具、单一权威源
- [写作闭环](./architecture/写作闭环.md)：一章从写前召回到章后结算的真实链路与已知断点
- [节奏档案与写作法](./architecture/节奏档案.md)：节奏规则、取值优先级与未接通清单
- [路线与任务](./planning/路线与任务.md)：阶段任务与完成标准
- [学习中心](./learning/)：面向作者的「用 NovelFork 写书」与「网文写作课」

## 目录

| 目录 | 内容 | 性质 |
|---|---|---|
| [architecture/](./architecture/) | 架构、写作闭环、节奏档案、角色内核、前端信息架构对照板 | 现行说明，随代码更新 |
| [maintainer/](./maintainer/) | Runtime 升级、发版流程、视频制作 | 维护者操作手册 |
| [planning/](./planning/) | 路线与任务、写作功能方案、PostgreSQL 核查 | 规划，不自动构成待办 |
| [research/](./research/) | 参考项目、长篇记忆论文、竞品观察、插件评估 | 调研背景 |
| [archive/](./archive/) | 已执行完毕的 Runtime 升级评估、已落地的原型 | 只供历史排查 |
| [learning/](./learning/) | 产品教程与写作课，生成后贡献给应用内学习中心 | 手写，路径固定（见下） |
| [market/](./market/) | 外部模板仓 `vivy1024/novelfork-templates` 用的索引副本 | 静态数据，仓内无代码引用 |
| `codegraph/` | `pnpm codegraph` 生成的代码导航索引 | 生成物，未生成时不存在 |

## 维护规则

- 新文档放进上表对应目录，并在该目录 README 里登记；`pnpm docs:verify` 会检查治理头、目录登记与相对链接。
- 治理头五个字段：`**版本**`、`**创建日期**`、`**更新日期**`、`**状态**`、`**文档类型**`（current / planning / reference / archived / deprecated）。
- 已执行完毕或被取代的文档移到 `archive/` 并把文档类型改为 archived，不删除。
- `learning/` 的路径被测试与生成脚本固定引用：`scripts/generate-learning-contribution.ts` 从这里生成 `packages/novel-plugin/src/learning-contribution.generated.ts`，`writing-docs-parity` 与 `platform-doc-parity` 测试逐字核对。改完文档要重新生成，目录不要挪。
- `learning/` 与 `codegraph/` 不受治理头约束（前者是带 YAML frontmatter 的学习中心文章，后者是生成物）。

> 历史上这里还有 01-codewiki 到 08-测试与质量 共 8 个分类目录，已在 `7696334e` 随退役产物清理。2026-12-01 把 `design/`、`90-参考资料/` 拆入 architecture / planning / research / archive，并从根 CLAUDE.md 下沉了 Runtime 升级、发版、视频三份长流程。
