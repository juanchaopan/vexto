# 0022 目标 Vercel 项目上由集成管理的变量

## 背景

- Web 应用读的值以 GitHub 环境为准，部署时经标准输入写进目标 Vercel 项目的 Production 环境，每个值只在一个地方修改（见 0015）。
- Vercel 团队 `juanchaopan1` 装着 Neon 集成。它是连接项目所有者自己的 Neon 组织 `juanchao` 的那种（Neon 管理），选中了团队的全部项目，能读写每个项目的环境变量；它在 `vexto-staging` 的 Production 环境里加了 `DATABASE_URL` 和 `DATABASE_URL_UNPOOLED`。
- 由集成管理的变量，`vercel env add --force` 也覆盖不了：Vercel 报告同名的变量已经存在，staging 的第一次部署因此在同步 Vercel 的一步失败。
- staging 的数据库里没有要保留的数据。

## 比较过的方案

- Web 应用的数据库地址取自 Neon 集成，同步时跳过这些名字。
- Web 应用读的每个值都只来自 GitHub 环境：目标 Vercel 项目上不留由集成管理、和运行时值同名的变量，卸载 Neon 集成；同步在写值之前检查，遇到这样的名字就停下。

## 决定

- Web 应用读的每个值都只来自 GitHub 环境。目标 Vercel 项目上不留由集成管理、和运行时值同名的变量，也不装会往目标项目写这类变量的集成。
- 删掉 `vexto-staging` 的 Production 环境里 Neon 集成加的 `DATABASE_URL` 和 `DATABASE_URL_UNPOOLED`，从 Vercel 团队 `juanchaopan1` 卸载 Neon 集成。Neon 项目 `vexto-staging-db`、它的分支、数据库和存储桶都保留，GitHub 环境里的连接地址照常可用。
- 部署同步 Vercel 的值时，写任何值之前先检查目标 Vercel 项目：要写的名字里有由集成管理的，就报出这些名字并失败，一个值都不写。

## 理由

- 地址取自集成，数据库地址就有两份：Web 应用用集成的，收集任务和迁移用 GitHub 环境的。换地址要改两处，两份还可能不一致，违背每个值只在一个地方修改的规则。
- 集成装着就可能把变量再加回来；卸载了它，目标项目里就只有部署写的值。
- 这个 Neon 集成连接的是项目所有者自己的 Neon 组织，卸载它不删除 Neon 项目和里面的数据。
- 写值之前检查，在一个值都没写的时候就停下，并说清是哪个名字；Vercel 上不会留下一半新、一半旧的值。

## 代价

- 用不了 Neon 集成在 Vercel 上提供的功能，比如在 Vercel 网页上管理数据库、给预览部署自动建数据库分支。
- 以后在 Vercel 团队上装集成之前，要先确认它不往目标项目写和运行时值同名的变量；写了的话，部署会在同步这一步停下，要删掉这些变量或者卸载这个集成。
- 每次部署多一次读取 Vercel 项目环境变量的调用。

## 何时重新考虑

Vercel 允许覆盖由集成管理的变量时，或者要用到只有集成才提供的功能（比如给预览部署建数据库分支）时。

Last changed: #8 (2026-11-30)
