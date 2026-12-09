# 0027 每次部署后清空 Artifact Registry Docker 镜像

## 背景

Google Cloud Artifact Registry 的免费存储额度只有 0.5 GB。此前部署工作流（`.github/workflows/deploy-target.yml`）每次部署都会推送带提交 SHA 的镜像并同时更新 `:latest` 标签，仓库清理策略保留最近两个版本。实际运行中，多次部署产生的镜像层与历史清单在清理策略生效前仍会超出 0.5 GB 免费额度，导致 `vexto-staging` 产生持续的镜像存储费用（2026 年 12 月已累计产生 0.17 CAD）。

同时，Cloud Run 在执行 `gcloud run deploy` 和 `gcloud run jobs deploy` 更新服务与任务时，会将目标镜像解析为摘要并复制到 Cloud Run 内部托管存储中。更新完成后，已部署的 Cloud Run 服务修订版本与任务（含冷启动和新实例扩容）均不再依赖 Artifact Registry 中的镜像即可正常运行。

## 比较过的方案

- 保留原有策略：推送 `:latest` 复用构建缓存，靠 Artifact Registry 清理策略保留最近 2 个版本。
  - 优点：后续部署可复用远程缓存层。
  - 缺点：高频部署下层与多版本清单容易超出 0.5 GB 免费额度并持续产生存储费用。
- 每次部署更新 Cloud Run 后由部署工作流主动清空整个 `vexto` 仓库（不再推送 `:latest`），并用兜底清理策略删除遗留超过 1 小时的镜像。
  - `vexto-deploy` 在 `vexto` 仓库上的权限对比：
    - 仓库级预定义角色 `roles/artifactregistry.repoAdmin`（替换原有的 `roles/artifactregistry.writer`）：仅作用于 `vexto` 仓库本身，覆盖推送和删除镜像/标签，无需为每个环境额外创建和维护自定义角色；
    - 保留 `roles/artifactregistry.writer` 并新建项目级自定义删除角色绑定到 `vexto` 仓库：权限略窄，但需要在每个 Google Cloud 环境单独创建与维护自定义 IAM 角色。

## 决定

- **规则**：每次部署完成后必须清空目标 Artifact Registry 仓库 `vexto` 中的全部 Docker 镜像和标签；部署不再推送或拉取 `:latest` 缓存标签。
- **部署自动化**：
  - `.github/workflows/deploy-target.yml` 的 `Build and push the worker image` 步骤只构建并推送当前提交 SHA 对应的镜像（`<region>-docker.pkg.dev/<project>/vexto/worker:<commit>`），不再使用 `CACHE_FROM` 拉取或推送 `:latest`。
  - 在 `deploy` 任务末尾（`Deploy the web application` 与 `Seal the speech service identity token for smoke tests` 之后）运行清理步骤（`node scripts/cleanup-artifact-registry.ts`），枚举并尽力删除目标 `vexto` 仓库中全部 Docker 镜像摘要及其标签（遇单条删除失败不提前中止，并在结束后重查一次仓库以幂等容忍与 1 小时兜底策略并发触发的 `NOT_FOUND`）；该步骤在工作流未被取消且已完成 gcloud 登录的条件下运行（无论构建推送、Cloud Run 更新、Vercel 部署还是令牌签发失败，都会尽力清理残留镜像；同时清理自身失败时不会跳过 Vercel 部署造成 Web 应用与 Cloud Run 版本分裂，作业仍以失败显式暴露问题）。
- **权限与兜底策略**：
  - `vexto-deploy` 在 `vexto` Artifact Registry 仓库上的角色由 `roles/artifactregistry.writer` 调整为 `roles/artifactregistry.repoAdmin`（仍然只绑定在 `vexto` 仓库级别，不授予项目级 Artifact Registry 权限）。
  - 将 `vexto` 仓库的服务端清理策略调整为删除超过 1 小时（`3600s`）的全部版本，避免与进行中的部署竞态，同时作为部署作业被强制取消时的服务端兜底清理。
- **手动核查与清理命令**（以目标项目和地区替换 `<GCP_PROJECT_ID>`、`<GCP_REGION>`）：

  ```bash
  # 查看仓库内全部镜像与标签（期望结果为空）
  gcloud artifacts docker images list \
    <GCP_REGION>-docker.pkg.dev/<GCP_PROJECT_ID>/vexto \
    --include-tags

  # 删除指定镜像摘要及其全部标签
  gcloud artifacts docker images delete \
    <GCP_REGION>-docker.pkg.dev/<GCP_PROJECT_ID>/vexto/worker@<DIGEST> \
    --delete-tags --quiet
  ```

## 理由

- 部署完成后仓库内日常镜像占用始终为 0，从根本上消除 Artifact Registry 镜像存储费用。
- Cloud Run 在部署时已将镜像复制到内部存储，清空仓库不影响 `vexto-collect`、`vexto-tts` 和 `vexto-billing-guard` 的正常运行与冷启动。
- 清理步骤放在 `deploy` 任务末尾并覆盖失败场景，既避免清理自身瞬时异常阻断 Vercel 部署导致版本分裂，又能确保异常中断不留下孤立镜像；1 小时兜底清理策略覆盖工作流被强行取消的极端情况。
- 仓库级 `roles/artifactregistry.repoAdmin` 是 Google Cloud 官方提供的最小预定义读写删角色，且权限严格限制在单个 `vexto` 仓库内。

## 代价

- 无法从 Artifact Registry 复用 `:latest` 远程层缓存，每次部署在 GitHub 运行器上完整构建并推送 worker 镜像会多耗时数十秒。
- 回滚到旧版本时不能直接复用 Artifact Registry 里的旧镜像，需通过手动部署工作流（`deploy`）指定 `main` 上的历史版本标签或提交 SHA 重新构建推送。

## 何时重新考虑

愿意为 Artifact Registry 镜像存储付费，或部署频率高到远程层缓存带来的构建提速显著大于存储费用时。

Last changed: #71 (2026-12-09)
