# 0026 句子语法分析

## 背景

issue #40 在阅读页给每一句提供按需的 AI 中文语法结构分析（主干、从句与修饰关系、长句断句思路）和整句翻译。分析结果全站共用，缓存在服务端 PostgreSQL，跟文章句子绑定，可以手动刷新。要决定两件事：代码放在哪个功能模块，以及 AI 调用用什么参数。

## 比较过的方案

- 代码放在哪里：
  - 新建功能 `grammar`，拥有缓存表、接口处理、AI 结果校验和分析卡片，OpenAI 调用经 `lookup` 的调用模块；
  - 放进现有的 `lookup` 功能，和查词共用调用模块、浮窗样式和表所在的模块；
  - 放进 `reading` 功能，入口就在阅读页。
- AI 调用参数：
  - 在 `config/ai.json` 里单独一节 `grammar`，同样用 `gpt-6-luna`，超时 30 秒、输出上限 4000 token、推理强度 low；
  - 完全沿用查词的参数（超时 15 秒、输出上限 2000 token、推理强度 low）。

## 决定

- 新建功能 `grammar`：`domain` 校验 AI 返回的分析结果，`server` 管缓存表、接口处理和 AI 调用，`ui` 是分析卡片，卡片的宿主像 `LookupHost` 一样挂在 shell 布局里。它引用 `articles`、`lookup`（只用 OpenAI 调用模块）和 `usage` 的 `index.ts`，没有功能引用它。“所有 OpenAI 调用都经过 `lookup` 的调用模块”这条规则不变。
- 缓存表属于 `grammar`，用现有的 drizzle 增量 SQL 迁移建表，随文章句子级联删除；表从空开始，不回填。`usage_records.kind` 的 CHECK 约束用同一种增量迁移扩展。
- AI 调用用 Responses API（严格 JSON schema、`store: false`、不给工具），模型 `gpt-6-luna`；参数放在 `config/ai.json` 的 `grammar` 节：超时 30 秒、输出上限 4000 token、推理强度 low。

## 理由

- `lookup` 已经是最大的功能之一，语法分析的表、接口和卡片自成一体，单独成模块职责清楚。
- 只经 `lookup` 的调用模块访问 OpenAI，SDK 的设置、重试策略和测试替身都只有一处。
- 长句拆解的输出比查词长得多，沿用 15 秒和 2000 token 容易超时或被截断。

## 代价

- `grammar` 依赖 `lookup`，`lookup` 的调用模块改接口时要一起改。
- 单次调用的费用上限约 0.002 美元（4000 输出 token），比查词高；用量照常记录在 `usage_records`。
- 最慢的一次请求要等 30 秒才报超时。

## 何时重新考虑

语法分析经常超时或被截断、分析质量不够，或者 OpenAI 调用模块需要从 `lookup` 移到更通用的位置时。

Last changed: #40 (2026-12-05)
