# 0013 评审标准和风险规则

## 背景

- 中、高风险的 PR 需要人工审批。
- AI 评审只在本机做。
- 开发可以用 Claude Code、Codex 或 Antigravity，三种代理自带的检查不一样：Claude Code 有精简、正确性评审和安全评审三个命令；Codex 只有正确性评审 `codex review`，没有级别，用 `--base` 时不能带自定义说明，只读 `AGENTS.md`；Antigravity 三项都没有，无界面模式 `agy -p` 要用交互式登录缓存下来的凭据，不能在 CI 里运行。
- Codex 的设置、技能、子代理和 hook 在 `.codex/`，Antigravity 的在 `.agents/`，Antigravity 还读 `GEMINI.md`；代理也读子目录里的 `AGENTS.md`、`CLAUDE.md` 和 `GEMINI.md`。改了它们，就改了代理写代码和做检查的方式。
- 参考项目 lingocurrent 暴露过几个问题：密钥出现在命令行参数里，AI 评审从来没有真正运行过。

## 比较过的方案

- 正确性评审的级别：high、medium、xhigh。
- Codex 和 Antigravity 缺少的检查：由新的子代理按 dev-workflow 的说明 `review-simplify.md`、`review-correctness.md`、`review-security.md` 做；或者只认 Claude Code 的三个命令。
- Codex 的正确性评审：用它自带的 `codex review --base origin/main`；或者也按 `review-correctness.md` 由子代理做。
- Antigravity 读的规则：只用 `AGENTS.md`；或者另建 `GEMINI.md`、`.agents/rules/`。
- CI 里的 AI 评审：不跑；或者装 Claude GitHub App、设 API 密钥。
- `REVIEW.md` 里写哪些规则，逐项确认。
- 风险路径：按参考表的标准列表；或者再把订阅源配置、AI 提示词也加进高风险；Codex 和 Antigravity 的目录和规则文件算高风险，还是按中风险。

## 决定

- 开 PR 前在本机做三项 AI 检查，每项由一个新的代理先读 `REVIEW.md` 和 `AGENTS.md` 再做，正确性评审的级别是 medium：

  | 代理        | 精简                                                 | 正确性评审                                                          | 安全评审                                             |
  | ----------- | ---------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
  | Claude Code | `/simplify`                                          | `/code-review medium`                                               | `/security-review`                                   |
  | Codex       | 新的子代理按 dev-workflow 的 `review-simplify.md` 做 | `git fetch origin` 后 `codex review --base origin/main`（没有级别） | 新的子代理按 dev-workflow 的 `review-security.md` 做 |
  | Antigravity | 新的子代理按 dev-workflow 的 `review-simplify.md` 做 | 新的子代理按 dev-workflow 的 `review-correctness.md` 以 medium 做   | 新的子代理按 dev-workflow 的 `review-security.md` 做 |

- 内置命令照原样用，不改写它们的提示词。
- `AGENTS.md` 写出这张表和 dev-workflow 说明的位置，并写明评审标准在 `REVIEW.md`；`codex review --base origin/main` 靠这句话读到 `REVIEW.md`。
- Antigravity 只读 `AGENTS.md`，不另建 `GEMINI.md` 或 `.agents/rules/`。
- CI 里不跑 AI 评审：不装 Claude GitHub App，不设 API 密钥。
- `REVIEW.md` 写这几条规则，评审评论用中文并标明级别：
  - 代码结构；
  - 代码像一次写成；
  - 不写死个人情况；
  - 外部调用不放在事务里；
  - AI 输入输出的安全；
  - 密钥不进命令行；
  - 每个用户只碰自己的数据。
- 风险规则按 `.docs/architecture.md` 的列表，写在 `.github/risk-rules.txt`。三种代理的设置和规则文件都算高风险：`.claude/**`、`.codex/**`、`.agents/**`、`**/AGENTS.md`、`**/CLAUDE.md`、`**/GEMINI.md`、`REVIEW.md`。订阅源配置和 AI 提示词不算高风险。

## 理由

- medium 只报把握较大的问题，省时间、省用量。
- 不管用哪种代理，开 PR 前都做同样的三项检查、按同一份评审标准，换代理不会少做一项。
- 有内置命令的用内置命令，它们的做法固定、由代理的厂商维护；没有的才由子代理按 dev-workflow 的说明补上。
- 一个人维护，不为 CI 里的评审多管一个 App 和一份 API 密钥；Antigravity 本来也不能在 CI 里运行。
- `AGENTS.md` 三种代理都读，规则只写一份，不会互相矛盾。
- 代理的设置、技能、hook 和规则文件决定代码怎样写、检查怎样做，改它们等于改流程，要有人看过。`GEMINI.md`、子目录里的 `AGENTS.md` 和 `CLAUDE.md` 也是代理读的规则，加或改它们的 PR 要审批。
- `REVIEW.md` 的几条规则工具查不出来，而且 lingocurrent 在其中几条上出过问题。

## 代价

- medium 可能漏掉一些不太确定的问题。
- `codex review` 没有级别，严格程度不一定和 medium 相同；子代理按说明做的检查没有内置命令那样固定，结果更依赖代理本身。
- 子代理用的说明在 dev-workflow 插件里，不在仓库里，`AGENTS.md` 写明了它们的位置。
- 订阅源配置和提示词按中风险处理，改动仍然要人工审批。

## 何时重新考虑

评审漏掉的问题变多时，提高级别；Codex 或 Antigravity 有了内置的精简或安全评审命令时，改用内置命令；改用新的代理，或者出现新的敏感区域时，补充风险路径。

Last changed: #13 (2026-12-01)
