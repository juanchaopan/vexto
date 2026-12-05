# 0025 本机导入本地文章与离线朗读合成

## 背景

项目所有者需要将本机准备好的英文阅读文章批量导入到目标环境（`staging` 或 `production`）的文章库，并归属到纯展示用的静态来源。这些文章属于一次性导入，不适合为它们配置定时动态采集源；公开仓库、配置、提交记录与 issue 评论中也绝不能包含本地路径或文章正文；同时文章数量较多且包含超过 1000 词的长文，不应消耗 Google Cloud Run 收集任务的月度免费合成预算。

本机导入命令需要解决两个架构问题：

1. 如何安全地取得目标环境的 PostgreSQL 连接串与 Neon 对象存储（S3）凭据，且不将任何密钥写入文件、命令行参数或日志；
2. 如何在 Windows、macOS 和 Linux 本机用与 Cloud Run 一致的 `lame` 参数编码单声道 32 kbps MP3（Windows 开发机上通常未原生安装 `lame`，但已安装 Docker）。

## 比较过的方案

对象存储凭据获取：

- **通过 `neonctl` 读取目标分支已有 S3 凭据到内存**：在 `scripts/neon-targets.json` 补充目标的非敏感对象存储元数据（存储桶、端点、区域、凭据名称），命令运行时调用 `neonctl credentials list` 与 `neonctl credentials reveal` 直接在进程内存中取得 `S3_ACCESS_KEY_ID` 和 `S3_SECRET_ACCESS_KEY`，与决策 `0021` 获取数据库连接串的方式完全一致。
- **每次运行用 `neonctl credentials create` 创建临时凭据并在结束时撤销**：避免读取长期凭据，但若导入进程异常中断或断网，可能残留未撤销的临时凭据，需要额外人工清理。
- **由操作者通过本机环境变量或未提交的 env 文件手动提供 `S3_*`**：不依赖 `neonctl` 凭据命令，但需要人工复制与保管密钥文件，违背决策 `0021` 密钥不经人手和文件的原则。

本机 `lame` MP3 编码方式：

- **优先本机 `lame`（支持 `LAME_BIN`），未安装时自动回退到本机 Docker 里的 `vexto-worker` 镜像**：先探测本机 `LAME_BIN` / `lame`；不可用时通过 `docker run --rm -i --entrypoint lame <镜像>` 经标准输入/输出流式编码，使用与 Cloud Run 镜像完全相同的 `lame` 版本与参数，且不新增 npm 依赖。
- **仅使用本机原生 `lame`**：不依赖 Docker，但在 Windows 上运行导入前必须额外手动安装 `lame` 并配置 `PATH`。
- **固定使用 Docker 镜像里的 `lame`**：跨平台一致，但即使本机已安装原生 `lame` 也强制要求启动 Docker。

## 决定

- 新增本机运维命令 `task import-articles`（入口脚本 `scripts/import-articles.ts`，核心领域与服务端逻辑归入 `src/features/collection/`，复用既有切句、正文规范化、Supertonic 3 推理和 `audio_assets` / `articles` 表结构），不新增部署组件、不新增 npm 运行时依赖、不新增云端环境变量或密钥。
- 目标环境的数据库与对象存储凭据统一由 `neonctl`（固定版本在 `Taskfile.yml`，通过 `pnpm dlx` 临时运行）按 `scripts/neon-targets.json` 中的非敏感目标配置直接读入脚本内存，不打印、不落盘、不进入命令行参数。
- 本机 MP3 编码优先使用本机 `lame`（可通过 `LAME_BIN` 覆盖）；本机未安装时自动回退到本机 `vexto-worker` Docker 镜像内的 `lame` 流式编码（镜像缺失时给出明确提示，引导执行 `task build-worker` 或安装 `lame`）。
- 数据库通过一条增量 SQL 迁移放宽 `articles.source_url` 允许为空，并新增区分动态采集与手动导入的列，使存储达到 95% 上限时的自动淘汰豁免手动导入文章；已有音频与模型不迁移。

## 理由

- 沿用决策 `0021` 的 `neonctl` 内存直读模式，操作者只需登录一次 `neonctl`，`staging` 与 `production` 使用同一套命令，无密钥落盘、无临时凭据泄露或残留风险。
- 优先本机 `lame` + 自动回退 `vexto-worker` Docker 镜像兼顾性能与开箱即用：Linux/macOS 有原生 `lame` 时零容器开销，Windows 上无需手工安装 `lame` 即可直接产出与 Cloud Run 字节级一致的 32 kbps 单声道 MP3（含 AI 声音 ID3 注释）。
- 在本机完成 Supertonic 3 合成与上传，不调用 `vexto-collect` / `vexto-tts`，完全不消耗 Cloud Run 月度免费合成额度，也不写 `synthesis_cpu_months`。
- 将核心逻辑归入 `src/features/collection/` 并通过 `index.ts` 暴露，符合既有依赖规则，最大程度复用 `#39` 切句与文章发布不变量。

## 代价

- 操作者本机需要事先完成 `task model-download`（约 399 MB 模型）、保持 `neonctl` 登录，并具备本机 `lame` 或已构建的 `vexto-worker` Docker 镜像。
- 离线合成占用本机 CPU，批量导入大量长文时需要一定本地运行时间（支持按正文哈希断点续传）。

## 何时重新考虑

需要支持非项目所有者的普通成员在网页端上传文章，或导入规模大到需要独立的云端批处理流水线时。

Last changed: #41 (2026-12-05)
