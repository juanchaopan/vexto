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
- `vexto-deploy` 在它自己身上有 `iam.serviceAccountTokenCreator`：冒烟测试的步骤已经以 `vexto-deploy` 登录，用 gcloud 扮演它自己取朗读服务的身份令牌，gcloud 扮演之前要先为它取得访问令牌，只能取身份令牌的 `iam.serviceAccountOpenIdTokenCreator` 不够。取到身份令牌后，这一步删掉部署任务现成的 Google 凭据，冒烟测试开始时手里没有现成的 Google 凭据。
- 每个服务账号只拿到它要用的权限。

## 理由

- 两边都是 Vercel 和 Google 官方支持的做法，不存任何长期密钥，泄露不了。
- 认证由 Google 在请求到达服务之前完成。
- 不可变主体带所有者和仓库的编号，改名后别人建的同名仓库，或者删掉重建的仓库，都扮演不了 `vexto-deploy`。
- 冒烟测试只在取身份令牌时用到部署的身份，之后现成的 Google 凭据都被删掉，测试代码和它的依赖拿不到现成的凭据。这是纵深防御，不是隔离，剩下的暴露面见代价。

## 代价

- 配置步骤多，出了问题比较难查。
- Vercel 项目要开启 OIDC 联合。
- `vexto-deploy` 在自己身上的 `iam.serviceAccountTokenCreator` 不只能取身份令牌：用部署任务的凭据运行的代码，还能以 `vexto-deploy` 的身份取访问令牌、签名 blob 和 JWT。冒烟测试在删掉现成的凭据之后才运行，但这不能完全挡住它们，见下一条。
- 冒烟测试步骤的清理只删掉现成的凭据，不隔离测试：`unset` 只改这一步的 shell，同一台运行器上的进程仍能从父进程的环境（`/proc/$PPID/environ`）读到向 GitHub 换取 OIDC 令牌用的两个变量 `ACTIONS_ID_TOKEN_REQUEST_TOKEN` 和 `ACTIONS_ID_TOKEN_REQUEST_URL`，运行器上还能免密码使用 sudo。专门去找的进程拿到这两个变量，就能向 GitHub 要这个环境的 OIDC 令牌，换成 `vexto-deploy`，所以冒烟测试和它用到的包里如果有恶意代码，仍能以 `vexto-deploy` 行事。把冒烟测试放进一个单独的、没有 `id-token: write` 权限的任务，就能堵上这个缺口；部署工作流没有这样拆分。
- 主体里写着仓库的编号，仓库重建后要重新授权 `vexto-deploy` 上的 `iam.workloadIdentityUser`。

## 何时重新考虑

Vercel 或 Google 改变身份联合的支持方式时。

Last changed: #10 (2026-11-30)
