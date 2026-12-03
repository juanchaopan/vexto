# 0020 登录 Google Cloud 和调用朗读服务的身份

## 背景

GitHub 的部署任务要推送镜像、更新 Cloud Run 和写 Secret Manager；Web 应用（Vercel）要调用朗读服务。朗读服务不能让别人随便调用，否则费用算在项目所有者头上。项目所有者要求用 Google 官方的认证方式。

## 比较过的方案

- 朗读服务：
  - 自己生成一个共享密钥；
  - Cloud Run 的 IAM 认证，Web 应用保存服务账号的 JSON 密钥；
  - Cloud Run 的 IAM 认证，Web 应用用 Vercel 的 OIDC 令牌经 Google 身份联合换取身份令牌。
- 部署任务：Workload Identity Federation；服务账号的 JSON 密钥。

## 决定

- 朗读服务和结算保护设成需要认证，只有拿到 Run Invoker 权限的服务账号能调用。
- Web 应用用 Vercel 的 OIDC 令牌，经身份联合换成只有 `vexto-tts` 调用权限的服务账号；提供方只接受团队 `juanchaopan1` 的项目 `vexto-staging` 的 Production 环境。
- 部署任务用 Workload Identity Federation，提供方只接受本仓库、GitHub 环境 `staging` 的令牌。仓库的 OIDC 设置 `use_immutable_subject` 是打开的，GitHub 给本仓库签发的令牌用带所有者和仓库编号的不可变主体；提供方接受这种主体，只有主体 `repo:juanchaopan@21237599/vexto@1467057535:environment:staging` 能扮演部署用的服务账号 `vexto-deploy`。
- `vexto-deploy` 在它自己身上有 `iam.serviceAccountTokenCreator`：部署任务以 `vexto-deploy` 登录后，用 gcloud 扮演它自己取 `vexto-tts` 的身份令牌（gcloud 扮演之前要先为它取得访问令牌，只能取身份令牌的 `iam.serviceAccountOpenIdTokenCreator` 不够）。
- 冒烟测试独立成部署工作流里的 `smoke` 任务，不授予 `id-token: write`，在单独的运行器上运行。`deploy` 任务取得 `vexto-tts` 的身份令牌后，用目标 GitHub 环境里已有的 `S3_SECRET_ACCESS_KEY` 经 HKDF-SHA256 派生一次性密钥，以 AES-256-GCM 认证加密（AAD 绑定仓库、运行 ID、尝试次数和目标名），将 Base64 密文经 job outputs 交给 `smoke`；`smoke` 解密并经 `::add-mask::` 遮罩后再交给测试。
- 每个服务账号只拿到它要用的权限。

## 理由

- 两边都是 Vercel 和 Google 官方支持的做法，不存任何长期密钥，泄露不了。
- 认证由 Google 在请求到达服务之前完成。
- 不可变主体带所有者和仓库的编号，改名后别人建的同名仓库，或者删掉重建的仓库，都扮演不了 `vexto-deploy`。
- 冒烟测试跑在独立的、没有 `id-token: write` 的任务中，测试代码及其依赖在运行器上拿不到任何能换取 `vexto-deploy` 身份的 OIDC 变量或 Google 凭据，实现与部署身份的真正隔离。
- 用目标环境已有的 `S3_SECRET_ACCESS_KEY` 经 HKDF 派生密钥做认证加密，既避免在公开仓库的 job outputs 中暴露令牌或触发 GitHub 的 secret output 拦截，又无需在每个环境里额外维护新密钥或清理临时存储对象，重跑失败的 `smoke` 任务在令牌 1 小时有效期内也能直接解密。

## 代价

- 配置步骤多，出了问题比较难查。
- Vercel 项目要开启 OIDC 联合。
- `vexto-deploy` 在自己身上的 `iam.serviceAccountTokenCreator` 不只能取身份令牌：在 `deploy` 任务内部运行的代码还能以 `vexto-deploy` 的身份取访问令牌、签名 blob 和 JWT；冒烟测试已拆到独立任务，但 `deploy` 任务本身仍需控制其执行的代码范围。
- 加密传递经 HKDF 域分离复用了 `S3_SECRET_ACCESS_KEY` 作为密钥派生材料，而非完全独立的加密密钥；另外重跑失败的 `smoke` 任务若超过身份令牌 1 小时有效期，需要重新触发部署。
- 主体里写着仓库的编号，仓库重建后要重新授权 `vexto-deploy` 上的 `iam.workloadIdentityUser`。

## 何时重新考虑

Vercel 或 Google 改变身份联合的支持方式时，或需要把冒烟令牌加密密钥与对象存储密钥完全分离时。

Last changed: #12 (2026-12-03)
