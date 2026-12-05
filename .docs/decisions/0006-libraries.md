# 0006 库

## 背景

参考项目 lingocurrent 选好了一套库，它的架构规则和设计也是按这些库写的。收集、正文整理和朗读要另外几个库。项目的许可证检查只允许宽松的许可证，不允许 GPL 和 LGPL。

## 比较过的方案

- 数据访问：Drizzle ORM、Prisma、Kysely。
- 其余 Web 应用的库：沿用 lingocurrent 的选择，或者等各功能 issue 再一个个选。
- 解析 RSS：fast-xml-parser；rss-parser（2023 年以后没有新版）。
- 正文提取：@mozilla/readability 加 jsdom；@mozilla/readability 加 linkedom（更轻，但 Readability 没在它上面测试过）。
- 句子切分：Node 自带的 `Intl.Segmenter`（缺少英文缩写词表，会在 `U.S.`、`(p. 42).` 等处误切）；`sentencex`（Wikimedia 维护，MIT，带预编译 Rust 原生扩展和英文缩写词表）；`sentence-splitter`（textlint-rule 维护，MIT，纯 JS，默认英文缩写词表较精简）；`compromise`（MIT，体积较大的全量 NLP 库）；`sbd`（MIT，已停止维护）；纯自研 TypeScript 规则引擎。
- 朗读：Supertonic 官方的 Node.js 版本加 onnxruntime-node；Python 的 supertonic 包。
- MP3 编码：镜像里的 ffmpeg 命令；镜像里的 lame 命令；lamejs、@breezystack/lamejs（LGPL，停止维护）；@mediabunny/mp3-encoder（MPL-2.0，内含 LGPL 的 LAME）；ffmpeg-static（GPL）。
- 端到端测试里的登录：@clerk/testing（连 Clerk 云端开发实例）；或者容器内自建本地 Clerk 替身（离线运行，不需要云端密钥）。

## 决定

- 数据访问用 Drizzle ORM 和 postgres.js 驱动，接口输入、AI 输出、外部数据和配置都用 Zod 校验。
- 其余 Web 应用的库沿用 lingocurrent 的选择：
  - TanStack Query 和 Zustand；
  - Tailwind CSS；
  - Clerk 的 Next.js SDK；
  - AWS S3 SDK，用来访问 Neon 对象存储；
  - `@vercel/otel`；
  - `server-only`。
- 再加上 OpenAI 官方 SDK。
- 收集和朗读：fast-xml-parser、@mozilla/readability 加 jsdom、`sentencex`（搭配 `collection/domain` 的纯 TypeScript 后处理完成独立分句分号切分与边界校正，词数统计继续用 `Intl.Segmenter` 按词切分）、onnxruntime-node；Supertonic 官方仓库的 Node.js 推理代码（MIT）复制进项目，保留版权声明并标明改动。`sentencex` 与 `jsdom`、`@mozilla/readability`、`onnxruntime-node` 一同由架构规则挡在 `app` 之外，只在收集任务与迁移脚本里使用。
- MP3 用镜像里的 lame 命令编码。
- Cloud Run 的镜像只装它的入口用到的库，只给 Web 应用用的库不进镜像。
- 调用朗读服务：google-auth-library 和 @vercel/oidc。
- 端到端测试里的登录不引入 `@clerk/testing`，在 Playwright 容器内运行本地 Clerk 替身 `e2e/support/clerk-double.ts`（见 0010）。
- 各个库由第一个用到它的 issue 安装。

## 理由

- Drizzle 轻量，在无服务器环境里启动快，自带生成迁移脚本的工具。
- 沿用 lingocurrent 的库，就能直接借用它定稿的设计和架构规则。
- Readability 就是 Firefox 阅读模式用的库，jsdom 是它官方测试用的 DOM。
- `sentencex` 专为维基百科、机器翻译与朗读场景的句子边界识别而建，内置持续维护的英文缩写词表、零 JS 传递依赖且各平台可选包均为 MIT，由 `collection/server` 调用并向纯 `domain` 注入，既满足规则纯度又避免在 `domain` 重复维护庞大的缩写词典；常规切句库不切分独立分句分号，这部分由轻量纯 TypeScript 后处理在 `domain` 内完成。
- 全项目只用 TypeScript 一种语言，收集和整理的代码可以和 Web 应用共用测试和检查。
- Node 里能编码 MP3 的库都是 GPL 或 LGPL，过不了许可证检查；lame 作为系统程序装在私有镜像里，由代码调用，不是项目的依赖。
- Artifact Registry 免费存 0.5 GB，要放下最近两个版本的镜像。Debian 的 ffmpeg 包连同它带进来的库压缩后约 170 MB，装 ffmpeg 的镜像约 390 MB，两个版本就超出免费额度；lame 只做 MP3 编码，连同它的库不到 10 MB。Web 应用的库（Next.js 和它的平台编译器、React、Clerk 等）在 Cloud Run 里用不到，不装它们，压缩后的镜像又少约 100 MB。

## 代价

- Drizzle 还没到 1.0。
- 库多了以后，升级的工作量也会变大。
- Supertonic 的仓库已经归档，复制进来的推理代码要自己维护。
- jsdom、sentencex 只能在 Cloud Run 与本机迁移脚本里用，由架构规则挡在 Web 应用之外；`sentencex` 的 Linux 原生扩展约 4 MB，在 Artifact Registry 0.5 GB 免费额度内可控。

## 何时重新考虑

某个库停止维护，或者一个功能 issue 发现它不合适时，在那个 issue 的 architect 步骤里重新选。

Last changed: #39 (2026-12-05)
