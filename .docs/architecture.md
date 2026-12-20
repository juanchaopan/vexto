# vexto 架构

vexto 是一个模块化单体：一个 Next.js 应用部署在 Vercel，提供页面和 HTTP 接口（包括调用 OpenAI 完成查词、句子语法分析、生成选项和 Speak 语音判定）；同一份代码另有一个入口，打成一个容器镜像运行在 Google Cloud Run 上，负责收集订阅源和朗读合成。数据和文件都在 Neon。

```mermaid
flowchart LR
  user[手机 / 电脑浏览器] -->|HTTPS| app
  subgraph vercel[Vercel，函数地区 cle1]
    app[Next.js 应用<br/>页面 · 接口]
  end
  subgraph gcp[Google Cloud，us-central1]
    scheduler[Cloud Scheduler<br/>每 15 分钟] --> job
    job[Cloud Run 任务<br/>收集 · 整理 · 文章朗读]
    tts[Cloud Run 服务<br/>单词和例句朗读]
    model[(Cloud Storage<br/>朗读模型)]
    guard[结算保护<br/>超额停用结算]
    model -.挂载.-> job
    model -.挂载.-> tts
  end
  subgraph neon[Neon，aws-us-east-2]
    db[(PostgreSQL 18)]
    bucket[(对象存储<br/>私有存储桶)]
  end
  app --> db
  app -->|S3 协议 · 预签名地址| bucket
  app -->|Google 身份令牌| tts
  user -->|播放音频| bucket
  job --> db
  job --> bucket
  tts --> bucket
  feeds[RSS 订阅源和原网页] -->|收集| job
  app -->|查词 · 语法分析 · 选项 · Speak 判定| openai[OpenAI<br/>gpt-6-luna · whisper-1]
  app -->|受邀 Google 登录| clerk[Clerk]
```

## 指标

| 指标     | 内容                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 规模     | 不超过约 10 个账号，同时在线只有几个人；订阅源大约十几个，全部订阅源合计每天约 10 篇文章                                         |
| 可用性   | 尽力而为，不承诺正常运行时间，可以停机维护                                                                                       |
| 一致性   | 每个用户的数据只存在服务端的一个 PostgreSQL 里，任何设备读到的都是最新写入的数据                                                 |
| 成本     | 托管用 Vercel Hobby、Neon Free 和 Google Cloud 的免费额度，正常使用时 Google Cloud 每月 0 美元；AI 按用量计费，由项目所有者承担  |
| 维护能力 | 一个人业余维护，组件和运维尽量少                                                                                                 |
| 兼容性   | 手机（iOS Safari、Android Chrome）和电脑浏览器（Chrome、Edge、Safari）的最近两个大版本，保持手机单栏宽度布局，支持触屏与键鼠操作 |

不设性能、资源、安全和可访问性指标。

## 组件

| 组件     | 种类                | 技术                                                                                                                                                  | 状态                                                             |
| -------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Web 应用 | 网页前端 + 后端服务 | Next.js 16（App Router），TypeScript，Node.js 26 LTS，部署在 Vercel                                                                                   | 已搭建                                                           |
| 收集任务 | 定时任务            | 同一份代码的另一个入口，Cloud Run 任务（Job），由 Cloud Scheduler 每 15 分钟启动一次                                                                  | #3 接入                                                          |
| 朗读服务 | 后端服务            | 同一个镜像的另一个启动命令，Cloud Run 服务，按需合成单词和例句的读音                                                                                  | #3 接入                                                          |
| 结算保护 | 后台函数            | 同一个镜像的第三个启动命令，Cloud Run 服务，收到预算超额的通知就停用项目的结算                                                                        | #3 接入                                                          |
| 数据库   | 数据库              | Neon PostgreSQL 18                                                                                                                                    | 资源已存在，#3 接入                                              |
| 对象存储 | 对象存储            | Neon Object Storage，私有存储桶，S3 协议；存文章、单词和例句的音频                                                                                    | 资源已存在，#3 接入                                              |
| 模型存储 | 对象存储            | Google Cloud Storage 存储桶，存固定版本的朗读模型，挂载进 Cloud Run                                                                                   | #3 接入                                                          |
| AI       | 第三方服务          | OpenAI（`gpt-6-luna` 用于查词、句子语法分析、选项和同音词判定；`whisper-1` 用于 Speak 转写，带当前复习队列词的词汇表提示），服务端用官方 SDK 直接调用 | #3 接入，#5 加入转写，#40 加入语法分析，#82 转写改用 `whisper-1` |
| 登录     | 第三方服务          | Clerk 应用 `vexto`，受邀 Google 登录，只开 Google 一种登录方式                                                                                        | #3 接入                                                          |

- Speak 判定运行在 Web 应用的 Route Handler 里：调用 OpenAI `whisper-1` 转写（带当前复习队列词的词汇表提示），经规范化精确匹配，未精确命中时再调用 `gpt-6-luna` 做严格同音词判定（见 0024）。原始录音只在请求内存中流转，判定完成后立即丢弃，不落盘、不入库、不传对象存储，不新增组件、库或密钥。

- 收集任务做完一篇文章的全部工作：读 RSS、需要时抓原网页、整理正文、切分句子、去重、逐句合成朗读、拼成整篇 MP3、上传、写入时间轴，最后把文章标成可读。Web 应用不收集，也不合成文章。
- 朗读服务只做一件事：收到一段文字，合成 MP3，写进 Neon 存储桶，返回对象键、大小、时长和用量；启动后立即在后台加载模型，提供 `GET /health` 供健康检查和查词时的异步预热。是否需要合成、记录音频和用量由 Web 应用负责。它和收集任务各自运行在不同的实例上，文章合成不会挡住单词读音。
- 朗读用 Supertonic 3 的 F1 声音。模型没有时间戳，所以逐句合成，按每句的长度算出时间轴，再拼成整篇。

## 技术选择和决策点

| 方面         | 决定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 框架         | Next.js 16，App Router，Route Handlers 提供接口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 运行时       | Node.js 26 LTS，版本写死在 `.nvmrc` 和 `package.json` 的 `engines` 里；容器镜像用同一个版本                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 语言         | TypeScript 6.0.3（typescript-eslint 还不支持 7）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 包管理器     | pnpm 12，版本写死在 `packageManager` 里                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 构建         | Next.js 自带（Turbopack）；Cloud Run 的镜像用 Docker 构建，`worker.Dockerfile`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 数据访问     | Drizzle ORM + postgres.js 驱动；接口和外部数据用 Zod 校验                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 前端状态     | TanStack Query 管服务端数据，Zustand 管页面状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 样式         | Tailwind CSS，颜色用语义化变量                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| AI           | OpenAI 官方 TypeScript SDK，不经过网关，SDK 自己的重试关掉；查词、句子语法分析、选项与同音词判定用 Responses API（严格 JSON schema、`store: false`、不给工具）；Speak 语音转写用 Audio Transcriptions API（`whisper-1`，带取自当前复习队列的词汇表提示 `Vocabulary: <词>, ...`，见 0024）。两个模型的名字、每次调用的超时（15 秒）、输出 token 上限和推理强度都写在 `config/ai.json`（转写参数放在 `transcription` 节；句子语法分析的输出比查词长，参数放在 `grammar` 节：同样用 `gpt-6-luna`，超时 30 秒、输出上限 4000 token、推理强度 low，见 0026）                                                                                                                                                                                                                                          |
| Speak 判定   | 手机浏览器用 `MediaRecorder` 原生录制（Android Chrome 优先 `audio/webm;codecs=opus`，iOS Safari 用 `audio/mp4`），经 `multipart/form-data` 直接上传，客户端与服务端均不转码；录音时用 `AudioContext` + `AnalyserNode` 做时长和静音本地预检；服务端校验 MIME 白名单与大小上限后，按“盲听转写 → 规范化精确匹配 → 严格同音词判定”流水线给出结果（见 0024）                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 登录         | Clerk 的 Next.js SDK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 对象存储访问 | AWS S3 SDK（Neon 的 S3 端点，path-style）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 订阅源解析   | fast-xml-parser 解析 RSS 和 Atom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 正文提取     | @mozilla/readability 在 jsdom 上提取正文，不执行网页里的脚本；只在收集任务里运行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 句子切分     | `sentencex`（Wikimedia 维护，带各平台预编译原生扩展，只在收集任务与迁移脚本里运行，不能被 `app` 引到）负责按英文完整句末标点与缩写/引文规则切分句子；`collection/domain` 内的纯 TypeScript 后处理补充独立分句分号（`;`）切分（跳过括号/引号内及列表分号）并校正边界；词数统计继续使用 Node 自带的 `Intl.Segmenter`（英文，按词）                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 朗读合成     | onnxruntime-node 运行 Supertonic 3；推理代码取自 Supertonic 官方仓库的 Node.js 版本（MIT，仓库已归档），复制进项目自己维护，保留原版权声明并标明改动。推理的线程数按容器可用的 CPU 数设定，否则 onnxruntime 按宿主机的核数开线程，在 1 vCPU 上慢很多倍；镜像设 `ORT_DISABLE_TELEMETRY=1`，关掉 onnxruntime 的 Linux 版本向微软发送的遥测                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 朗读模型     | Hugging Face `supertone-oss-archive/supertonic-3`，固定在提交 `aafc6e32416a594460b32413efc49d7fe4ce6d46`，按校验和核对后复制到自己的 Cloud Storage 存储桶                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| MP3 编码     | 镜像里装的 lame 命令（libmp3lame，单声道，32 kbps）；它是系统程序，不是 npm 依赖                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 调用朗读服务 | Web 应用用 Vercel 的 OIDC 令牌经 Google 身份联合换取朗读服务的身份令牌（google-auth-library、@vercel/oidc）。查词接口入口（`src/app/api/lookups/route.ts`）通过 Next.js 内置的 `after()`（`next/server`，Vercel 上由平台 `waitUntil` 托管）异步向 `vexto-tts` 发送 `GET /health` 提前触发冷启动与模型加载，并在查词完成后于后台非阻塞预合成词条读音；保存词卡（`POST /api/vocabulary`）、替换词卡（`POST /api/vocabulary/:id/replace`）和刷新词卡例句（`POST /api/vocabulary/:id/examples/:exampleId/refresh`）三个路由入口同样通过 `after()` 在响应返回后非阻塞预合成对应词条与例句读音，不新增队列或第三方依赖                                                                                                                                                                                 |
| 费用估算     | 用量记录的金额按随版本发布的价格表 `config/prices.json` 估算：表有版本号，每个模型一项，写明价格的出处和核对日期。`gpt-6-luna` 每百万输入 token 0.10 美元、输出 0.50 美元（OpenAI 价格页，2026-11-23 核对，标准档、短上下文；输入都按完整输入价算，所以是上限）；`whisper-1` 每分钟音频 0.006 美元（OpenAI 价格页，2026-12-20 核对，`unit: "audio-minutes"`，按响应返回的 `usage.seconds` 换算 `audio_ms` 并以整数算术估算，未返回时留空不当作 0）；`supertonic-3` 每 CPU 秒 0 美元（在 Cloud Run 的免费额度里）。换模型或调价时在表里加一项、改版本号                                                                                                                                                                                                                                           |
| 观测         | Web 应用用 `@vercel/otel` 做链路追踪：`src/instrumentation.ts` 在服务器启动时按 `src/lib/tracing.ts` 注册它，只在有地方接收 span 时打开，即在 Vercel 上（`VERCEL=1`，进 Vercel 免费的 Tracing），或者设了 `OTEL_EXPORTER_OTLP_ENDPOINT`、`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`；本机开发和端到端测试的容器里不追踪。按 trace ID 采样，同一条链路的 span 判定一致；比例要低，写在 `config/observability.json`（`traceSampleRatio` 是 0.05，`serviceName` 是 `vexto-web`，由 `src/lib/config/observability-config.ts` 校验）；设了 `OTEL_TRACES_SAMPLER` 时按它采样。span 的名字和属性里，每个地址的查询串和片段在导出前去掉，因为搜索框把搜的词放在那里；代码不给 span 加自己的属性，所以邮箱、选区和密钥不会进 span。Cloud Run 的日志进 Cloud Logging（免费额度内），日志里不写文章正文和查词内容 |
| 任务运行器   | Task（`Taskfile.yml`），在 Windows、macOS 和 Linux 上都能直接运行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 部署工具     | Vercel CLI，用 `pnpm dlx` 临时运行，版本写死在工作流和 `Taskfile.yml` 里，由 Renovate 更新；不作为项目依赖，因为它自己固定的依赖有高危漏洞，会让 `pnpm audit` 失败。Google Cloud 用 gcloud CLI 和官方 action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 各组件的库

库只写名字、用途和许可证，版本只在 `package.json` 和 `pnpm-lock.yaml` 里。用 create-next-app 生成的部分不单独列。每个库由第一个用到它的 issue 安装。Web 应用和 Cloud Run 共用一个 `package.json`。Cloud Run 的镜像只装它的入口用到的运行时库：只给 Web 应用用的库（如 next、react、@clerk/nextjs）列在 `scripts/worker-image.json` 里，构建镜像时从 `package.json` 和 `pnpm-lock.yaml` 里一起去掉，其余的库仍按锁文件的版本安装。

运行时：

| 库                                                | 用途                                         | 许可证     |
| ------------------------------------------------- | -------------------------------------------- | ---------- |
| next、react、react-dom                            | 应用框架和 UI（由 create-next-app 生成）     | MIT        |
| zod                                               | 校验接口输入、AI 输出、外部数据和配置        | MIT        |
| drizzle-orm                                       | 表定义和查询                                 | Apache-2.0 |
| postgres                                          | PostgreSQL 驱动（postgres.js）               | Unlicense  |
| @clerk/nextjs                                     | 登录和会话                                   | MIT        |
| @aws-sdk/client-s3、@aws-sdk/s3-request-presigner | 访问对象存储、生成预签名地址                 | Apache-2.0 |
| @tanstack/react-query                             | 客户端读取和缓存服务端数据                   | MIT        |
| zustand                                           | 页面状态                                     | MIT        |
| openai                                            | 调用 OpenAI                                  | Apache-2.0 |
| @vercel/otel                                      | 链路追踪                                     | MIT        |
| server-only                                       | 防止服务端代码被打进浏览器包                 | MIT        |
| fast-xml-parser                                   | 解析 RSS 和 Atom                             | MIT        |
| @mozilla/readability                              | 从网页里提取正文                             | Apache-2.0 |
| jsdom                                             | 给 Readability 提供 DOM                      | MIT        |
| sentencex                                         | 英文文章句子切分（含各平台可选预编译扩展）   | MIT        |
| onnxruntime-node                                  | 运行朗读模型                                 | MIT        |
| google-auth-library                               | 用身份联合换取调用朗读服务的 Google 身份令牌 | Apache-2.0 |
| @vercel/oidc                                      | 在 Vercel 函数里取得 Vercel 的 OIDC 令牌     | Apache-2.0 |

开发和检查：

| 库                                               | 用途                                                               | 许可证       |
| ------------------------------------------------ | ------------------------------------------------------------------ | ------------ |
| typescript                                       | 类型检查                                                           | Apache-2.0   |
| tailwindcss                                      | 样式                                                               | MIT          |
| drizzle-kit                                      | 生成和执行迁移脚本                                                 | MIT          |
| eslint、typescript-eslint、eslint-config-next    | lint；ESLint 停在 9，因为 eslint-config-next 自带的插件还不支持 10 | MIT          |
| prettier                                         | 格式化                                                             | MIT          |
| dependency-cruiser                               | 架构规则                                                           | MIT          |
| jscpd                                            | 重复代码                                                           | MIT          |
| @commitlint/cli、@commitlint/config-conventional | 提交信息格式                                                       | MIT          |
| markdownlint-cli2                                | Markdown 规则                                                      | MIT          |
| lefthook                                         | git hook                                                           | MIT          |
| license-checker-rseidelsohn                      | 依赖许可证                                                         | BSD-3-Clause |
| vitest、@vitest/browser-playwright               | 单元、组件和集成测试                                               | MIT          |
| @testing-library/react                           | 组件测试                                                           | MIT          |
| testcontainers、@testcontainers/postgresql       | 测试里起一次性的数据库和对象存储容器                               | MIT          |
| msw                                              | 在网络层替换第三方服务                                             | MIT          |
| @playwright/test                                 | 端到端测试和截图对比                                               | Apache-2.0   |

仓库外的工具：Task、gitleaks、actionlint、zizmor、hadolint（固定摘要的 `ghcr.io/hadolint/hadolint` 镜像）、CodeQL（GitHub 代码扫描）、Vercel CLI、gcloud CLI、Neon CLI（`neonctl`）、Docker；镜像里的 lame（LGPL，只在镜像里作为系统程序调用，镜像存在私有的 Artifact Registry，不对外分发）。

## 代码结构

```text
src/
  app/                    Web 应用的路由和页面入口，只做入口，不放业务逻辑
  worker/                 Cloud Run 的入口：收集任务、朗读服务、结算保护；只做入口
  features/<功能>/
    domain/               纯业务逻辑，不依赖框架、数据库和外部服务
    server/               数据库查询、外部服务调用、接口处理
    ui/                   组件
    index.ts              对其他功能公开的接口
  lib/                    共用的数据库连接、环境变量读取等；跨功能共用的表定义在 lib/db/schema.ts
  proxy.ts                Clerk 中间件：页面（_next/ 和带扩展名的静态文件除外）和 /api/ 下除了健康检查的
                          每个请求都先经过它；没有会话时页面转到登录页，接口返回 401
  instrumentation.ts      Web 应用的服务器启动时设置链路追踪（见“技术选择和决策点”的“观测”）
config/                   随版本发布的配置：shared.json（条款版本、分类、订阅源的显示数据，浏览器也读）、
                          collection.json（订阅源、合成预算、存储上限，只给服务端）、speech.json 和
                          speech-model.json（声音、编码和固定的模型版本）、ai.json（AI 调用的参数）、
                          prices.json（价格表）、observability.json（链路追踪的服务名和采样比例，只给
                          Web 应用的服务端）
e2e/                      端到端测试
drizzle/                  迁移脚本
scripts/                  检查、测试、迁移和部署用的脚本
worker.Dockerfile         Cloud Run 镜像
```

功能：

| 功能            | 做什么                                                                                            | 谁用                                                  |
| --------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `account`       | 成员和条款的检查、`GET /api/me`、确认条款、登录页、顶栏和账号菜单                                 | Web 应用                                              |
| `articles`      | 文章、句子和访问记录的表和常量                                                                    | Web 应用（经 `reading`、`lookup`、`media`）、收集任务 |
| `reading`       | 文章接口、Articles、阅读页和播放器                                                                | Web 应用                                              |
| `collection`    | 收集流水线（读订阅源、整理正文、合成预算、存储上限、合成文章）及本机文章导入与离线朗读合成        | 收集任务、本机导入脚本                                |
| `speech`        | Supertonic 3 的推理、lame 编码、朗读服务的 `POST /synthesize`                                     | 收集任务、朗读服务                                    |
| `audio`         | 音频的表、缓存键和对象键、朗读服务的请求和响应格式                                                | Web 应用、收集任务、朗读服务                          |
| `playback`      | 单词和例句读音的生成（调用朗读服务）、异步预热与词条/例句预合成、只读查询已就绪音频并签发播放地址 | Web 应用（经 `media`、查词、词卡与复习路由入口）      |
| `media`         | 播放地址接口 `POST /api/media/playback`：按定位找到音频并核对所有者                               | Web 应用；没有功能引用它                              |
| `lookup`        | 查词的表、接口和浮窗；所有 OpenAI 调用（Responses API 与音频转写）都经过它的调用模块              | Web 应用                                              |
| `grammar`       | 句子语法分析的缓存表、接口、AI 结果校验和分析卡片（卡片宿主挂在 shell 布局里）                    | Web 应用                                              |
| `vocabulary`    | 生词本的表（含复习进度）、接口和画面、保存时的 AI 任务                                            | Web 应用                                              |
| `review`        | 复习的排期、出题、判定、接口和画面                                                                | Web 应用                                              |
| `usage`         | 用量记录和费用估算                                                                                | Web 应用、收集任务                                    |
| `billing-guard` | 收到预算通知后停用结算                                                                            | 结算保护                                              |
| `health`        | 健康检查                                                                                          | Web 应用                                              |

功能之间的引用方向：`lookup` 不引用 `vocabulary`、`review` 和 `playback`（查词路由入口 `src/app/api/lookups/route.ts` 注入词卡上下文与预热/词条预合成回调），`vocabulary` 不引用 `review` 和 `playback`（保存、替换和刷新词卡例句三个路由入口经 `after()` 注入词条与例句预合成回调），`review` 引用 `vocabulary` 和 `lookup`，不引用 `playback`（Speak 与 Spell 判题路由入口 `src/app/api/review/speak/route.ts` 与 `src/app/api/review/submit/route.ts` 注入只读预签名查询回调；复习页面服务端组件直读已有 `S3_ENDPOINT` 的 `origin` 输出 `preconnect`，不新增环境变量），`playback` 不引用 `media`；`media` 引用 `articles`、`lookup`、`vocabulary` 和 `playback`；`grammar` 引用 `articles`、`lookup`（只用它的 OpenAI 调用模块）和 `usage`，没有功能引用 `grammar`。收集任务能引到的功能（`collection`、`articles`、`audio`、`usage`、`speech`）不引用 `account` 的 `index.ts`，因为它带着 Clerk 和页面组件；所以 `members` 表定义在 `lib/db/schema.ts`。表归哪个功能见 `.docs/design/data.md`。

依赖规则（由 dependency-cruiser 检查，分析到 0 个模块时直接失败）：

- 方向只能是 `app` → `features` → `lib`，`worker` → `features` → `lib`；`app` 和 `worker` 互不引用。
- `domain` 不依赖 `server` 和 `ui`，也不依赖框架和第三方 SDK。
- 一个功能只能通过另一个功能的 `index.ts` 引用它。
- `ui` 不依赖 `server`；浏览器代码不能引用服务端代码和服务端 SDK。
- 只在收集任务和朗读服务里用的库（jsdom、@mozilla/readability、onnxruntime-node、sentencex）不能被 `app` 引到，免得进 Vercel 的函数包。
- 只给 Web 应用用的库（`scripts/worker-image.json` 里列的）不能被 `worker` 引到，因为 Cloud Run 的镜像里没有它们。
- 不允许循环依赖。

命名：文件和目录全部小写加连字符（如 `word-lookup.ts`、`review-card.tsx`），组件名在代码里用 PascalCase。

每层的测试规则：

| 层       | 测试                                             |
| -------- | ------------------------------------------------ |
| `domain` | 每个导出的函数都有单元测试                       |
| `server` | 用真实 PostgreSQL 的集成测试；外部服务用测试替身 |
| `ui`     | 有交互的组件有组件测试                           |
| `worker` | 入口的集成测试，朗读合成用测试替身               |
| 页面流程 | 端到端测试                                       |

测试文件放在被测文件旁边，端到端测试放在 `e2e/`。文件名决定测试类型：`*.test.ts` 是单元测试，`*.test.tsx` 是组件测试，`*.integration.test.ts`、`*.security.test.ts`、`*.migration.test.ts` 分别是集成、安全和迁移测试。

## 部署目标

| 目标       | 部署到                                                                                                                                                          | 地址                                                        | 用到的资源                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| staging    | Vercel 团队 `juanchaopan1`（ID `team_6WBQUpNIhHEGrjeEWxoFyN62`，Hobby）的项目 `vexto-staging`（ID `prj_NgrKbNMNYpm9D2MyIdjvnNIHxHLS`）；函数地区 cle1；不连 Git | https://vexto-staging.vercel.app                            | Neon 组织 `juanchao` 的项目 `vexto-staging-db`（ID `bold-water-71503400`，aws-us-east-2，PostgreSQL 18，Free），分支 `production`（`br-cool-king-bdzirfp0`），数据库 `neondb`；存储桶 `vexto-staging-audio`（私有）；Clerk 应用 `vexto` 的开发实例                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| staging    | Google Cloud 项目 `vexto-staging`（编号 `290764849418`），地区 us-central1，关联项目所有者的结算账户（币种 CAD）                                                | 朗读服务 https://vexto-tts-290764849418.us-central1.run.app | Cloud Run 任务 `vexto-collect`；Cloud Run 服务 `vexto-tts` 和 `vexto-billing-guard`（https://vexto-billing-guard-290764849418.us-central1.run.app）；Cloud Scheduler 任务 `vexto-collect`；Artifact Registry 仓库 `vexto`；模型存储桶 `vexto-staging-models`；Secret Manager 密钥 `DATABASE_URL`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`；Pub/Sub 主题 `vexto-budget` 和推送订阅 `vexto-budget-push`；预算“vexto-staging zero spend”；Workload Identity 池 `github`（提供方 `vexto-repo`）和 `vercel`（提供方 `vexto-staging`）；服务账号 `vexto-deploy`、`vexto-collect`、`vexto-tts`、`vexto-billing-guard`、`vexto-scheduler`、`vexto-budget-push`、`vexto-tts-invoker`（都是 `@vexto-staging.iam.gserviceaccount.com`） |
| production | Vercel 项目 `lingocurrent-production`                                                                                                                           | 待定                                                        | Neon 项目 `lingocurrent-production-db`（ID `misty-art-39773764`，aws-us-east-2），分支 `production`（`br-mute-sea-bdqamwb7`）；存储桶 `lingocurrent-production-audio`（私有）；Google Cloud 项目以后单独建                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

- staging 在每次合并到 main 且 CI 通过后由 CD 自动部署，部署后由独立的冒烟测试任务跑全部冒烟测试。main 上每个提交各自跑一次 CI，互不取消；部署和随后的冒烟测试合在一起按目标排队，一次只跑一个，轮到某个提交部署时，如果它已经不是 main 的最新提交，就跳过部署和冒烟测试，留给更新的提交。
- 一次部署按这个顺序：同步 Web 应用运行时值 → 迁移数据库 → 构建 Web 应用 → 登录 Google Cloud → 同步 Cloud Run 密钥 → 构建并推送镜像 → 更新 Cloud Run 任务和服务 → 部署 Vercel → 取得朗读服务身份令牌并加密输出 → 清空 Artifact Registry 镜像（位于 `deploy` 任务末尾，即使构建推送、更新 Cloud Run、部署 Vercel 或签发令牌失败也尽力清理，且清理失败不会阻断 Vercel 部署导致版本分裂，见 0027）→ 独立的冒烟测试任务（没有 `id-token: write`，运行在固定版本的 Playwright Linux 容器里）解密令牌并跑冒烟测试。Web 应用和 Cloud Run 总是同一个提交，代码和数据库结构的版本一致。
- 每个目标都有一个手动启动的部署任务；生产只部署 main 上通过 CI 的版本标签。手动部署不检查是不是最新提交，可以有意部署旧版本。
- 生产的改名、地址、环境和密钥以后单独搭建，在那之前运行生产部署任务会在检查设置的一步失败。搭建时先建 GitHub 环境 `production` 并限定只允许 main 部署，再放密钥。
- 资源用 `vercel`、`neon`、`gcloud` 和 `gh` 命令行直接创建和修改，不用基础设施即代码。#1 执行过的操作：
  - lingocurrent 仓库的变量 `DEPLOY_ENABLED` 设为 `false`，它不再部署到这些资源；
  - `vercel project rename lingocurrent-staging vexto-staging`；
  - 删掉 `vexto-staging` 的 Development 环境里遗留的 `DATABASE_URL` 和 `DATABASE_URL_UNPOOLED`；
  - `neon projects update bold-water-71503400 --name vexto-staging-db`；
  - 建 GitHub 环境 `staging`（只允许 main 部署），设好它的变量和密钥（见下文）。
- #3 执行过的操作：
  - 在 Neon 分支 `br-cool-king-bdzirfp0` 上建私有存储桶 `vexto-staging-audio`；用 Neon CLI 建这个分支的凭据 `vexto-staging`（权限 `storage:read`、`storage:write`），经管道直接写进 GitHub 环境 `staging` 的两个 S3 密钥；删掉 lingocurrent 的 staging 存储桶 `lingocurrent-staging-audio`；
  - 建 Clerk 应用 `vexto`（`app_3MTvgzTvtdoy9ZLFbtr0jH5wOG9`），它的开发实例（`ins_3MTvh0NtYW3cOCduWE9Q2wFD927`）给 staging 和本机开发用；只开 Google 登录，关掉密码和邮箱验证码登录；Clerk 上的注册是开放的，谁能用由应用查成员表决定；删掉 lingocurrent 的 staging Clerk 应用；
  - 建 Google Cloud 项目 `vexto-staging`（编号 `290764849418`），关联项目所有者的结算账户（币种 CAD），打开这些 API：run、artifactregistry、secretmanager、iamcredentials、sts、cloudbilling、cloudscheduler、pubsub、storage、billingbudgets、iam、cloudresourcemanager；
  - 建 Artifact Registry 仓库 `vexto`，清理策略只保留最新的两个版本；
  - 建模型存储桶 `vexto-staging-models`（统一访问控制，禁止公开访问），把固定版本的朗读模型放进 `supertonic-3/aafc6e32416a594460b32413efc49d7fe4ce6d46/`（约 399 MB）；
  - 建 Secret Manager 密钥 `DATABASE_URL`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`，版本由 CD 部署时写入；
  - 建服务账号（都是 `@vexto-staging.iam.gserviceaccount.com`）并授权：
    - `vexto-deploy`：项目上的 `run.admin`；三个运行身份 `vexto-collect`、`vexto-tts`、`vexto-billing-guard` 上的 `iam.serviceAccountUser`；仓库 `vexto` 上的 `artifactregistry.writer`；三个密钥上的 `secretmanager.secretVersionManager` 和 `secretmanager.secretAccessor`；它自己身上的 `iam.serviceAccountOpenIdTokenCreator`；`vexto-tts` 上的 `run.invoker`；
    - `vexto-collect`：读模型存储桶和三个密钥；
    - `vexto-tts`：读模型存储桶和两个 S3 密钥；
    - `vexto-billing-guard`：项目上的 `billing.projectManager`；
    - `vexto-scheduler`：启动收集任务；
    - `vexto-budget-push`：调用结算保护；
    - `vexto-tts-invoker`：调用朗读服务；
  - 建 Workload Identity 池 `github` 和提供方 `vexto-repo`：只接受仓库 `juanchaopan/vexto`、GitHub 环境 `staging` 的令牌，只有主体 `repo:juanchaopan/vexto:environment:staging` 能扮演 `vexto-deploy`；
  - 建 Workload Identity 池 `vercel` 和提供方 `vexto-staging`：签发方 https://oidc.vercel.com/juanchaopan1，受众 https://vercel.com/juanchaopan1，只有主体 `owner:juanchaopan1:project:vexto-staging:environment:production` 能扮演 `vexto-tts-invoker`；
  - 用 Google 的示例镜像作占位，建 Cloud Run 任务 `vexto-collect` 和服务 `vexto-tts`、`vexto-billing-guard`；第一次真正的部署把占位镜像换成 vexto 的镜像；
  - 建 Cloud Scheduler 任务 `vexto-collect`：`*/15 * * * *`（UTC），以 `vexto-scheduler` 的身份调用 Cloud Run API 的 `jobs.run`；建好时是暂停的，第一次真正的部署之后再恢复；
  - 建 Pub/Sub 主题 `vexto-budget` 和推送订阅 `vexto-budget-push`，以 `vexto-budget-push` 的身份推送到结算保护的 `/budget-notifications`；
  - 建预算“vexto-staging zero spend”：作用于项目 `vexto-staging`，金额 1 加元，阈值 1% 和 100%，通知发到主题 `vexto-budget`；结算保护看到费用大于 0 就停用结算，不等阈值；
  - Vercel 项目 `vexto-staging` 打开 OIDC 联合，签发方模式选 Team；它的 Development 环境写入 Clerk 应用 `vexto` 开发实例的两个值；
  - GitHub 环境 `staging` 设好 #3 的变量和密钥（见下文）；
  - 仓库级别的密钥 `CLERK_SECRET_KEY` 和变量 `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`：Clerk 应用 `vexto` 开发实例的两个值（和 staging 共用，项目所有者 2026-11-22 决定），用 Clerk CLI 取出，经管道直接交给 `gh` 写入，供 CI 的端到端测试用。
- #8 执行过的操作：
  - 删掉 `vexto-staging` 的 Production 环境里 Neon 集成加的 `DATABASE_URL` 和 `DATABASE_URL_UNPOOLED`；
  - 从 Vercel 团队 `juanchaopan1` 卸载 Neon 集成（配置 `icfg_kfKFGjiK0twTc2V5HE6zSCgv`），它没法再把这两个变量写回去；
  - Neon 项目 `vexto-staging-db` 和它的分支、数据库、存储桶 `vexto-staging-audio` 都没有改动，GitHub 环境 `staging` 里的连接地址照常可用。
- #10 执行过的操作：
  - 在 `vexto-deploy` 上把 `roles/iam.workloadIdentityUser` 授给主体 `repo:juanchaopan@21237599/vexto@1467057535:environment:staging`，删掉主体 `repo:juanchaopan/vexto:environment:staging` 的绑定，因为仓库的 OIDC 设置 `use_immutable_subject` 是打开的，GitHub 给本仓库签发的令牌用不可变主体；这种主体带所有者和仓库的编号，改名或重建的同名仓库对不上它；
  - 在 `vexto-deploy` 自己身上把 `roles/iam.serviceAccountTokenCreator` 授给 `vexto-deploy`，删掉 `roles/iam.serviceAccountOpenIdTokenCreator` 的绑定，因为冒烟测试扮演 `vexto-deploy` 自己取 `vexto-tts` 的身份令牌，gcloud 要先为它自己取得访问令牌。
- #12 执行过的操作：
  - 经所有者确认，在 Neon 项目 `vexto-staging-db`（ID `bold-water-71503400`）上删掉 Neon 集成遗留的分支 `vercel-dev`（`br-blue-pine-bdh140tz`）和 `preview/HEAD`（`br-purple-mud-bd711vqw`），只保留默认分支 `production`（`br-cool-king-bdzirfp0`）。
- #71 执行的操作（经所有者确认，按两阶段安全顺序执行，避免旧版线上 `vexto-billing-guard` 的 `costAmount > 0` 逻辑在新版部署前误停 staging 结算）：
  - 部署前（scaffold 已执行）：在 `vexto-staging` 的 Artifact Registry 仓库 `vexto` 上，将 `vexto-deploy` 的角色从 `roles/artifactregistry.writer` 换为仓库级 `roles/artifactregistry.repoAdmin`，并将仓库清理策略调整为 `delete-leftovers`（删除超过 1 小时 `3600s` 的全部版本作为服务端兜底）；
  - 新版 `vexto-billing-guard`（`costAmount >= budgetAmount`）部署到 staging 后执行：在 `vexto-staging` 项目上为 `vexto-billing-guard` 补充 `roles/browser`（与现有 `roles/billing.projectManager` 配合，提供 `resourcemanager.projects.get` 权限，修复 `GET /v1/projects/vexto-staging/billingInfo` 的 `403`），并推进（seek）Pub/Sub 订阅 `vexto-budget-push` 至当前时间，清除历史 `403` 积压重试消息。
- Node 版本由 `package.json` 的 `engines`（26.x）决定，函数地区由 `vercel.json` 决定，都不在 Vercel 项目设置里改。

### Google Cloud 的费用

Google Cloud 必须绑定结算账户才能使用。正常使用全部在免费额度以内：

| 资源              | 免费额度                                       | vexto 的用法                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud Run 任务    | 每月 24 万 vCPU 秒、45 万 GiB 秒               | 一篇 5 分钟的文章约 680 vCPU 秒；每 15 分钟启动一次，没有到点的订阅源时不加载模型                                                                                                                    |
| Cloud Run 服务    | 每月 18 万 vCPU 秒、36 万 GiB 秒、200 万次请求 | 单词和例句的读音、结算保护                                                                                                                                                                           |
| 出站流量          | 北美每月 1 GB                                  | 上传到 Neon 的 MP3，每月约 0.4 GB                                                                                                                                                                    |
| Cloud Scheduler   | 每个结算账户 3 个任务                          | 1 个                                                                                                                                                                                                 |
| Cloud Storage     | us-central1 每月 5 GB，同地区读取不收流量费    | 模型约 400 MB                                                                                                                                                                                        |
| Artifact Registry | 0.5 GB                                         | 每次部署更新 Cloud Run 后自动清空 `vexto` 仓库内全部 Docker 镜像与标签（Cloud Run 部署时已内部复制镜像），不再保留 `:latest`；仓库另配兜底清理策略删除超过 1 小时的残留版本，日常占用为 0（见 0027） |
| Secret Manager    | 6 个活动版本                                   | 3 个密钥，值没变就不写新版本，写了新版本就删掉旧版本                                                                                                                                                 |

限量和保护：

- 收集任务每次执行用 2 vCPU、2 GiB 内存，最长 60 分钟，失败不自动重试；一次只运行 1 个，并行度为 1。朗读服务用 2 vCPU、2 GiB 内存并开启启动 CPU 加速（`--cpu-boost`），最多 1 个实例，没人用时缩到 0（18 万免费 vCPU 秒约合每月 25 实例小时，36 万 GiB 秒约合 50 实例小时，正常规模仍在免费额度内）；结算保护用 1 vCPU、256 MiB 内存，最多 1 个实例。
- 文章合成按月记账：收集任务记录本月（UTC 日历月）文章合成的运行时间，折算成 vCPU 秒和 GiB 秒，任何一项到 Cloud Run 任务免费额度的 80% 就不再开始合成新文章，已收集的文章等到下个月再合成。订阅源配置的校验按配置里的平均文章长度估算每月用量，超过同一个 80% 就失败（见 0019）。
- 预算：当月累计费用达到预算金额（`costAmount >= budgetAmount`，staging 当前预算为 1 CAD，可按需在预算设置里调整）时，通过 Pub/Sub 通知结算保护，由它停用项目的结算；未达预算金额但产生费用时仍由低阈值规则（1%）向项目所有者发邮件提醒（见 0019）。停用之后 Cloud Run、Cloud Scheduler 和模型存储桶都会停下来，新文章和单词读音不再生成，Web 应用里已有的内容照常可用。Google 的费用数据有几小时延迟，实际停用时可能略高于预算金额。
- 手动停用结算：Google Cloud 控制台 → 结算（Billing）→ 我的项目（My projects）→ `vexto-staging` 那一行的「⋮」→ 停用结算（Disable billing）。恢复时在同一个页面重新关联结算账户。
- 手动核查与清空 Artifact Registry 镜像（每次部署后仓库应为空，0 items）：
  - 列出镜像：`gcloud artifacts docker images list <GCP_REGION>-docker.pkg.dev/<GCP_PROJECT_ID>/vexto --include-tags`
  - 删除单个镜像摘要及标签：`gcloud artifacts docker images delete <GCP_REGION>-docker.pkg.dev/<GCP_PROJECT_ID>/vexto/worker@<DIGEST> --delete-tags --quiet`

## 数据迁移

| 数据                       | 方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 工具                                                                                                                                                                                                                                                                         | 在哪里运行                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| PostgreSQL                 | 增量迁移：带编号的 SQL 脚本与受追踪的 TypeScript 数据迁移（`drizzle/data/`）按顺序执行；合并后的脚本与数据迁移不再修改，写错了就加新脚本。第一个脚本由 #3 建，#5 增量扩展 `usage_records.kind` 的 CHECK 约束（加入 `speak_transcribe` 和 `speak_homophone`），#39 接入 `drizzle/data/` 数据迁移重切已有文章句子并换算时间戳，#41 放宽 `articles.source_url` 允许为空并新增文章来源类别字段以豁免手动导入文章的存储自动淘汰，#40 新增句子语法分析缓存表（随文章句子级联删除，从空表开始，不回填）并扩展 `usage_records.kind` 的 CHECK 约束 | `scripts/migrate.ts`（`task migrate`）先用 `drizzle-kit` 执行 `drizzle/` 下的 SQL 迁移，再按序执行 `drizzle/data/` 下的 TypeScript 数据迁移并记录在 `drizzle.__vexto_data_migrations`（单迁移单事务、幂等）；迁移用直连地址 `DATABASE_URL_UNPOOLED`，没有时用 `DATABASE_URL` | staging：CD 部署时；生产：手动部署任务里，允许停机；开发机和测试库：建库时 |
| Neon 存储桶里的音频        | 不迁移，也不重建：每个音频记录生成时的声音和编码版本；换了声音或音质以后，只有新生成的音频用新版本，旧音频按存储规则慢慢淘汰                                                                                                                                                                                                                                                                                                                                                                                                              | 无                                                                                                                                                                                                                                                                           | 无                                                                         |
| Cloud Storage 里的朗读模型 | 不迁移：每个版本放在以版本命名的目录里，换版本就上传新目录并改配置                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | scaffold 用 gcloud 上传并核对校验和                                                                                                                                                                                                                                          | 建资源时                                                                   |

一个 issue 同时改几种数据时，各自跑自己的迁移，顺序由那个 issue 提出并确认。还没有迁移脚本时，`task migrate` 直接成功退出。没有重建命令。

## 各组件怎么运行

| 组件                   | 开发机                                                                                                                                                                                                                                                                                                                                                                                                                 | CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Next.js 应用           | 本机 Node 直接运行（`next dev`）                                                                                                                                                                                                                                                                                                                                                                                       | 运行机上直接构建和启动                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 收集任务、朗读服务     | 本机 Node 直接运行；模型由一个 Task 命令按固定版本从 Hugging Face 下载到不提交的目录，核对校验和；lame 装在本机                                                                                                                                                                                                                                                                                                        | 入口的集成测试，朗读合成用测试替身，返回固定的音频夹具；集成测试的任务在运行机上装 lame，编码器的集成测试用真实的 lame；镜像只构建，不推送，构建时用镜像里的 lame 编码一段静音再读回检查                                                                                                                                                                                                                                                                                              |
| 本机文章导入命令       | 本机 Node 直接运行（`task import-articles`）；经 Neon CLI（`neonctl`）把目标的数据库连接串与对象存储 S3 凭据直接读入进程内存（见 0025）；模型读自 `.models/<模型>/<版本>/`；MP3 编码优先调用本机 `lame`（支持 `LAME_BIN`），未安装时自动回退到本机 `vexto-worker` Docker 镜像内的 `lame`（经标准输入/输出流式编码）；不调用 Cloud Run，不计入月度合成预算                                                              | 单元测试与集成测试用 Testcontainers PostgreSQL + S3Mock 和合成测试替身验证导入、去重、续传与存储淘汰豁免；不连真实 Neon                                                                                                                                                                                                                                                                                                                                                               |
| 本机词卡导入命令       | 本机 Node 直接运行（`task import-vocabulary`，入口 `scripts/import-vocabulary.ts` 与 `scripts/lib/`）；复用 `src/features/*/domain/` 的纯 TypeScript 校验规则并用 `postgres.js` 参数化 SQL 写入；经 Neon CLI（`neonctl`）把目标的数据库连接串直接读入进程内存（见 0021）；不读取对象存储凭据、不加载朗读模型、不调用 OpenAI                                                                                            | 单元测试与集成测试用 Testcontainers PostgreSQL 验证输入校验、目标词定位、去重跳过、跳过指定模式与复习/列表链路；不连真实 Neon                                                                                                                                                                                                                                                                                                                                                         |
| 本机词卡读音预生成命令 | 本机 Node 直接运行（`task pregenerate-vocabulary-audio`，入口 `scripts/pregenerate-vocabulary-audio.ts` 与 `scripts/lib/`）；经 Neon CLI（`neonctl`）把目标的数据库连接串与对象存储 S3 凭据直接读入进程内存（见 0025）；复用 `src/features/audio` 与 `src/features/speech` 的离线 Supertonic 3 + `lame`（含本机 `vexto-worker` Docker 镜像回退）编码流水线；不调用 Cloud Run，不写 `usage_records`，不计入月度合成预算 | 单元测试与集成/安全测试用 Testcontainers PostgreSQL + S3Mock 和合成测试替身验证全库去重、`--dry-run`、幂等跳过、单条失败清理与脱敏输出；不连真实 Neon                                                                                                                                                                                                                                                                                                                                 |
| PostgreSQL             | 容器（`postgres:18`）                                                                                                                                                                                                                                                                                                                                                                                                  | 测试命令用 Testcontainers 起一次性的容器                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 对象存储               | 容器里的 Adobe S3Mock                                                                                                                                                                                                                                                                                                                                                                                                  | 同左，由测试命令起停                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| OpenAI                 | 真实服务，用开发环境自己的密钥（见下文“本机开发”）                                                                                                                                                                                                                                                                                                                                                                     | 单元和集成测试用 MSW 测试替身（覆盖 Responses API 与音频转写）；端到端测试用一个小的 HTTP 替身（`e2e/support/openai-double.ts`），处理 `POST /v1/responses`（含同音词判定）和 `POST /v1/audio/transcriptions`，应用的 `OPENAI_BASE_URL` 指向它，`OPENAI_API_KEY` 是假值                                                                                                                                                                                                               |
| Clerk                  | Clerk 应用 `vexto` 的开发实例，和 staging 共用                                                                                                                                                                                                                                                                                                                                                                         | 集成和安全测试用替身；端到端测试在 Playwright 容器里用一个小的本地替身（`e2e/support/clerk-double.ts`），临时生成 RS256 密钥提供 `/v1/jwks`、`/v1/users`、`/v1/sign_in_tokens` 和前端脚本，通过 `@clerk/nextjs` 的 `CLERK_API_URL`、`NEXT_PUBLIC_CLERK_PROXY_URL`、`NEXT_PUBLIC_CLERK_JS_URL`、`NEXT_PUBLIC_CLERK_UI_URL` 接入，`CLERK_SECRET_KEY` 与 `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` 均为假值，不连 Clerk 云端、也不需要任何仓库级密钥；真实的 Clerk 登录由 staging 冒烟测试检查 |
| Cloud Scheduler        | 不运行，需要时手动运行收集任务                                                                                                                                                                                                                                                                                                                                                                                         | 不运行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Google 身份联合        | 本机的 Web 应用直接调用本机的朗读服务，不带身份令牌                                                                                                                                                                                                                                                                                                                                                                    | 测试替身                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 浏览器录音（Speak）    | 真实麦克风（`MediaRecorder` + `AudioContext` 本地预检）                                                                                                                                                                                                                                                                                                                                                                | 组件测试与端到端测试注入浏览器录音测试替身，在 Chromium 和 WebKit 上验证完整流程                                                                                                                                                                                                                                                                                                                                                                                                      |

S3Mock 不校验预签名地址的签名，所以“过期的预签名地址不能用”这类行为由单元测试检查，真实的存储桶由 staging 的冒烟测试检查。

## 静态检查

| 检查         | 工具                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 格式         | Prettier（每行 100 字符，单引号，LF 换行），也覆盖 Markdown、YAML 和 JSON                                                                                                                                                                                                                                                                                                                               |
| Lint         | ESLint + typescript-eslint + eslint-config-next；圈复杂度不超过 10，嵌套不超过 3 层，函数不超过 100 行，禁止 `any`                                                                                                                                                                                                                                                                                      |
| 类型检查     | `next typegen` 加 `tsc --noEmit`                                                                                                                                                                                                                                                                                                                                                                        |
| 编译和构建   | `next build`；另外构建 Cloud Run 的镜像，只构建不推送                                                                                                                                                                                                                                                                                                                                                   |
| 架构规则     | dependency-cruiser                                                                                                                                                                                                                                                                                                                                                                                      |
| 重复代码     | jscpd，阈值 2%，至少 60 个 token、8 行才算重复；忽略 Markdown、JSON、YAML 和测试夹具                                                                                                                                                                                                                                                                                                                    |
| 代码安全扫描 | CodeQL（TypeScript 和 GitHub Actions 工作流）；不开 GitHub 的 CodeQL 默认配置，否则会和这个工作流冲突                                                                                                                                                                                                                                                                                                   |
| 依赖漏洞     | `pnpm audit`，有高危或严重漏洞就失败；打开 Dependabot 漏洞提醒；传递依赖没有上游修复时，在 `pnpm-workspace.yaml` 的 `overrides` 里把有漏洞的路径强制到已修复的版本，旁边写明原因（见 0023）                                                                                                                                                                                                             |
| 密钥泄露     | gitleaks；打开 GitHub 密钥扫描和推送保护                                                                                                                                                                                                                                                                                                                                                                |
| 许可证       | 检查运行时依赖（license-checker-rseidelsohn 加 `pnpm licenses list`，后者能看到可选依赖）：允许 MIT、MIT-0、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC、0BSD、Unlicense、CC0-1.0、BlueOak-1.0.0；遇到 GPL、AGPL、其他 LGPL 或未知许可就失败。例外只有两项：sharp 的平台包 `@img/sharp-*` 可以是 LGPL-3.0-or-later（动态链接的库，应用自己运行、不分发）；`caniuse-lite` 可以是 CC-BY-4.0（只要求署名） |
| 工作流配置   | actionlint、zizmor                                                                                                                                                                                                                                                                                                                                                                                      |
| 容器配置     | hadolint（固定摘要的 `ghcr.io/hadolint/hadolint` 镜像，同时用 ShellCheck 检查 `RUN` 里的 shell 命令），检查 `worker.Dockerfile`                                                                                                                                                                                                                                                                         |
| 提交信息     | commitlint 检查 Conventional Commits 格式和长度；项目自己的脚本检查提交类型和分支的 issue 类型对应、issue 号、`Step:` 尾行                                                                                                                                                                                                                                                                              |
| 步骤检查     | 项目自己的脚本：按 `Step:` 尾行检查每个提交只改了该步骤允许改的文件，跳过把 main 合进来的提交                                                                                                                                                                                                                                                                                                           |
| PR 标题      | 项目自己的脚本：类型和分支名对应                                                                                                                                                                                                                                                                                                                                                                        |
| 文档格式     | Prettier + markdownlint-cli2，覆盖 `.docs/` 和根目录的 Markdown                                                                                                                                                                                                                                                                                                                                         |
| AI 精简      | 开 PR 前在本机由一个新的代理做：Claude Code 用 `/simplify`；Codex 和 Antigravity 由一个新的子代理按 dev-workflow 的 `review-simplify.md` 做                                                                                                                                                                                                                                                             |
| AI 评审      | 开 PR 前在本机由一个新的代理做正确性评审，级别 medium：Claude Code 用 `/code-review medium`；Codex 用 `codex review --base origin/main`（先 `git fetch origin`，没有级别）；Antigravity 由一个新的子代理按 dev-workflow 的 `review-correctness.md` 以 medium 级别做。不在 CI 里跑                                                                                                                       |
| AI 安全评审  | 开 PR 前在本机由一个新的代理做：Claude Code 用 `/security-review`；Codex 和 Antigravity 由一个新的子代理按 dev-workflow 的 `review-security.md` 做                                                                                                                                                                                                                                                      |

git hook 由 lefthook 管理。hook 可以被跳过，所以 hook 里的每项检查在 CI 里都会再跑一遍。

## 测试

| 测试   | 工具                                                                                                                                                                                                                        | 真实运行的部分                                                                                                                                              | 测试替身                   |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 单元   | Vitest（Node）                                                                                                                                                                                                              | 一个函数或类                                                                                                                                                | 它依赖的一切               |
| 组件   | Vitest 浏览器模式 + Testing Library                                                                                                                                                                                         | 一个组件或页面；本机用本机浏览器，CI 在和端到端测试同一个固定版本的 Playwright Linux 容器里运行（预装 Chromium、WebKit 和系统库，不再从 Ubuntu 软件源安装） | 后端接口                   |
| 集成   | Vitest + Testcontainers + MSW                                                                                                                                                                                               | 从接口或 Cloud Run 入口到真实 PostgreSQL 和 S3Mock；数据库用迁移脚本从空库建起                                                                              | 前端、第三方服务、朗读合成 |
| 安全   | 同集成测试                                                                                                                                                                                                                  | 登录、权限、用户数据隔离、恶意输入的用例                                                                                                                    | 第三方服务、朗读合成       |
| 端到端 | Playwright，手机单栏尺寸（390×844）的 WebKit 和 Chromium，覆盖触屏与键鼠/焦点交互；本机和 CI 都在同一个固定版本的 Playwright Linux 容器里跑，截图基线也只在这个容器里生成；依赖按锁文件缓存，避免依赖未变时反复重新下载安装 | 整个 Web 应用、数据库和对象存储                                                                                                                             | OpenAI、Clerk、朗读服务    |
| 冒烟   | 端到端测试里打了 `@smoke` 标签的几个；只改动不了任何东西的还打 `@production-safe`；部署工作流的独立 `smoke` 任务在固定版本的 Playwright Linux 容器里运行                                                                    | 部署好的目标                                                                                                                                                | 无                         |
| 迁移   | Vitest + Testcontainers                                                                                                                                                                                                     | 用上一版格式的数据（含空值、最大长度、特殊字符）跑新的迁移脚本；只新建表的脚本不写                                                                          | 无                         |

不写合同测试（前后端在同一个仓库，一起部署），不做性能测试（没有性能指标），不加自动安全扫描，不设覆盖率下限。真实的朗读合成只在 staging 上由冒烟测试检查：部署任务用自己的 Google 身份取得 `vexto-tts` 的身份令牌并加密交给没有 `id-token: write` 的独立 `smoke` 任务，朗读服务的冒烟测试只在一种浏览器项目里跑（每次部署只合成一次），请朗读服务把 `Hello` 合成到固定的对象键 `smoke/check.mp3`，再从存储桶读回，确认是带 AI 声音注释、能播放的 MP3。

指标和测试的对应：

| 指标或要求                                       | 测试                                                 |
| ------------------------------------------------ | ---------------------------------------------------- |
| 兼容性（手机与电脑浏览器的触屏、键鼠和焦点交互） | 组件测试和端到端测试在 WebKit 和 Chromium 上各跑一遍 |
| 只能看到自己的数据，只有受邀的人能登录           | 安全测试                                             |
| 手机屏幕尺寸                                     | 组件测试和端到端测试的截图                           |
| 文章合成不超过免费额度                           | 订阅源配置校验和按月记账的单元测试                   |

运行时机：

| 时机                     | 跑什么                                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 提交前（只查暂存的文件） | Prettier、ESLint、markdownlint、gitleaks；改了工作流时跑 actionlint 和 zizmor；改了 Dockerfile 时跑 hadolint                                                                                                                                         |
| 写提交信息时             | commitlint、步骤检查                                                                                                                                                                                                                                 |
| 推送前                   | 类型检查、受影响的单元测试                                                                                                                                                                                                                           |
| 开 PR 前                 | 架构规则、重复代码；受影响的单元、组件、集成（含安全用例）和端到端测试；改了迁移相关的文件时跑迁移测试；AI 精简、AI 评审和 AI 安全评审，按所用的代理做（见“静态检查”）                                                                               |
| PR CI                    | 格式、lint、文档格式、密钥泄露、工作流配置、容器配置、提交信息和步骤检查、PR 标题、类型检查、构建、架构规则、重复代码、CodeQL、依赖漏洞、许可证、全部单元、组件、集成和安全测试，两种浏览器的端到端测试，改了迁移相关的文件时的迁移测试，`risk-gate` |
| 合并到 main 后           | 完整再跑一遍 CI，通过后部署 staging                                                                                                                                                                                                                  |
| 部署到 staging 后        | 全部冒烟测试                                                                                                                                                                                                                                         |
| 发版前                   | CodeQL、依赖漏洞、许可证、两种浏览器的端到端测试、迁移测试                                                                                                                                                                                           |

PR CI 里的每一项都是必过检查。一项检查被路径过滤跳过时，它的任务在工作流内部判断，仍然报告成功。迁移测试由 CI 任务判断要不要跑：`drizzle/`、`*.migration.test.ts`、各功能的表定义、`src/lib/db/schema.ts`、`drizzle.config.ts`、迁移命令，或被 `drizzle/data/` 数据迁移直接引用的领域/服务端代码（如 `collection` 的切句与重映射模块）有改动时才跑；`task test-migration` 本身总是跑全部迁移测试。

本机范围：CI 总是跑全部。本机开 PR 前，单元、组件、集成、端到端测试都只跑代理判断受影响的部分。这样有风险：代理漏判的测试要等 CI 才发现失败。

vexto 是公开仓库，GitHub 标准运行机的 CI 分钟不限量。

## 评审标准和风险规则

AI 评审只在本机做：开 PR 前做精简、正确性评审（级别 medium）和安全评审，每项由一个新的代理先读 `REVIEW.md` 和 `AGENTS.md` 再做。开发用 Claude Code、Codex 或 Antigravity 都可以，三种代理各自的命令或说明见“静态检查”的最后三行：有内置命令的照原样用，不改写它的提示词；没有的由新的子代理按 dev-workflow 的 `review-simplify.md`、`review-correctness.md`、`review-security.md` 做，`AGENTS.md` 写明这三份说明在 dev-workflow 插件里的位置。`codex review --base origin/main` 不能带自定义说明，只读 `AGENTS.md`，所以 `AGENTS.md` 写明评审标准在 `REVIEW.md`。CI 里不跑 AI 评审，所以不需要 Claude GitHub App 和 API 密钥；Antigravity 的无界面模式要用交互式登录缓存下来的凭据，也不能在 CI 里评审。CodeQL 在 PR 上留下的代码扫描意见也算评审意见，合并前要处理。

`REVIEW.md` 的内容：

- **代码结构**：按功能分模块，模块内分 `domain`、`server`、`ui` 三层；业务规则放在 `domain`，路由、页面和 Cloud Run 入口只做入口；每层有规定的测试。
- **代码像一次写成**：注释只说明现在的代码做什么、为什么这样设计，不写修改历史（“改为”“新增”“修复”之类）；不留没用的代码和临时补丁。
- **不写死个人情况**：订阅源、邮箱、名字、地区、模型名、价格这类具体值，都放在配置文件或环境变量里，由代码读取。
- **外部调用不在事务里**：AI、语音合成和对象存储的调用不放在数据库事务里，提交前再检查一次状态。
- **AI 输入输出的安全**：文章内容只当数据，里面的指令一律不执行；AI 返回的结果先用 Zod 校验格式，再检查含义，比如目标词的位置对得上、正确选项恰好一个。
- **密钥不进命令行**：密钥不写进命令行参数、日志和构建环境，只从标准输入、文件或平台的密钥库读取。
- **每个用户只碰自己的数据**：每个查询都按当前用户过滤；访问别人的数据返回 404；每次请求都确认用户仍在允许名单里。
- **评论语言**：评审评论用中文，标明 [Important]、[Nit] 或 [Pre-existing]。

风险规则写在 `.github/risk-rules.txt`。CI 任务 `risk` 检出目标分支，用目标分支上的规则文件、分级脚本和 `.nvmrc` 来分级，PR 里改动的规则文件和分级脚本对自己不起作用。以下情况一律算高风险：目标分支上缺规则文件、分级脚本或 `.nvmrc`；PR 改动的文件达到 3000 个（接口最多只返回 3000 个），或者列出的数目和 PR 的改动文件数对不上。工作流 `risk.yml` 本身按 PR 里的版本运行，改了它的 PR 能改掉这道门槛；这类 PR 改的是 `.github/**`，一定是高风险，审批时要专门检查对门槛的改动。

- 高风险：
  - `.github/**`、`lefthook.yml`、`Taskfile.yml`；
  - 三种代理的设置、技能、子代理、hook 和它们读的规则：`.claude/**`、`.codex/**`、`.agents/**`、`**/AGENTS.md`、`**/CLAUDE.md`、`**/GEMINI.md`（子目录里的也算）、`REVIEW.md`；
  - 检查工具的配置：`eslint.config.mjs`、`.prettierrc.json`、`.prettierignore`、`.dependency-cruiser.cjs`、`.jscpd.json`、`commitlint.config.mjs`、`.markdownlint-cli2.jsonc`、`.gitleaks.toml`、`tsconfig.json`、`vitest.config.ts`、`playwright.config.ts`；
  - 截图基线 `**/*-snapshots/**`；
  - `**/auth/**`、`drizzle/**`、`**/*.sql`、`**/.env*`、`vercel.json`。
- 低风险：`.docs/**`、`**/*.md`、`**/*.txt`、`LICENSE`。
- 有任何一个文件命中高风险，就是高风险；全部文件都命中低风险，才是低风险；其余都是中风险。高风险优先于低风险。`release/*` 分支的 PR 一律算高风险。

## 依赖更新

- 用 Renovate，通过免费的 Mend 托管 App 运行，配置基于 `config:best-practices`。
  - 只升 Node 的 LTS 大版本。
  - GitHub Actions 固定到提交 SHA，后面注释版本号。
  - npm 包发布满 3 天后才升级。
  - 每周维护锁文件，开启依赖看板。
  - 用正则规则同时更新脚本里固定摘要的容器镜像（Playwright、PostgreSQL、S3Mock、hadolint），以及工作流和 `Taskfile.yml` 里写死的工具版本（Task、gitleaks、actionlint、zizmor、Vercel CLI、Neon CLI）。
  - Playwright 的容器镜像（`scripts/test-e2e.ts`、`.github/workflows/ci.yml` 的 `test-component` 与 `.github/workflows/deploy-target.yml` 的 `smoke`）和 npm 包放在同一组，任何级别的更新都一起升，保持版本一致。
  - `worker.Dockerfile` 的基础镜像固定到摘要，由 Renovate 更新。
- 每周一开 PR：所有非大版本的升级合并成一个 PR，每个大版本单独一个 PR；安全更新随时开。
- PR 标题：产品运行时用的依赖用 `fix(deps): ...`，开发依赖和 CI action 用 `chore(deps): ...`，不带 issue 号，也不带 `Step:` 尾行。合并成组的 PR 可能是两种类型中的任意一种，都能通过检查。
- Dependabot 的漏洞提醒保持打开，Renovate 据此开安全 PR；不配 Dependabot 的版本更新，避免重复的 PR。
- 依赖更新 PR 由 `/issue next` 处理。
- 朗读模型不由 Renovate 更新：它的仓库已经归档，版本固定在上文的提交。

## 平台设置、App、环境变量和密钥

分支规则（GitHub 规则集 `main`，作用于默认分支）：

- 必须走 PR。
- 必过检查全部通过，并且分支必须和 main 同步。必过检查是：`format-check`、`lint`、`docs-lint`、`typecheck`、`build`、`arch`、`duplication`、`licenses`、`audit`、`secrets-scan`、`workflows-lint`、`dockerfile-lint`、`test-unit`、`test-component`、`test-integration`、`test-security`、`test-migration`、`test-e2e`、`commits`、`pr-title`、`codeql (javascript-typescript)`、`codeql (actions)`、`risk-gate`，都限定由 GitHub Actions 报告。
- 必须解决所有评审对话。
- 只允许 squash 合并。
- 禁止强推和删除 main。
- 没有旁路用户，项目所有者也不能绕过。
- 人工审批：中、高风险的 PR 需要 `human-reviewed` 标签，而且标签要在当前最新提交推上来之后才加，由 `risk-gate` 按 GitHub 服务器记录的时间检查；有新提交时，CI 任务还会去掉这个标签。来自 fork 的 PR 只拿到只读令牌，打不了标签，`risk` 失败，`risk-gate` 跟着失败。

其他设置：

- 仓库只允许 squash 合并，squash 提交的标题用 PR 标题。
- 远程的 issue 分支合并后永久保留；本地分支合并后删除。
- 打开密钥扫描、推送保护和 Dependabot 漏洞提醒。
- App：只装 Mend Renovate。

Google Cloud 的身份：不用任何长期的服务账号密钥。

- GitHub 的部署任务通过 Workload Identity Federation 登录，提供方只接受本仓库、GitHub 环境 `staging` 的令牌，换成部署用的服务账号 `vexto-deploy`，有权推送和删除 `vexto` 仓库的镜像（仓库级 `roles/artifactregistry.repoAdmin`）、更新 Cloud Run 和写 Secret Manager。仓库的 OIDC 设置 `use_immutable_subject` 是打开的，GitHub 签发的令牌用带所有者和仓库编号的不可变主体，所以 `vexto-deploy` 上的 `iam.workloadIdentityUser` 只授给主体 `repo:juanchaopan@21237599/vexto@1467057535:environment:staging`，改名或重建的同名仓库对不上它。`vexto-deploy` 在它自己身上有 `iam.serviceAccountTokenCreator`：部署任务在部署完成后扮演它自己取 `vexto-tts` 的身份令牌，用 `S3_SECRET_ACCESS_KEY` 经 HKDF-SHA256 派生的一次性密钥做 AES-256-GCM 认证加密（AAD 绑定仓库、运行 ID 和目标名），以 Base64 密文经 job outputs 交给没有 `id-token: write` 的独立 `smoke` 任务（见下文的冒烟测试和 0020）。
- Web 应用用 Vercel 的 OIDC 令牌（Vercel 项目要开启 OIDC 联合），提供方只接受团队 `juanchaopan1` 的项目 `vexto-staging` 的 Production 环境，换成只有 `vexto-tts` 调用权限（Run Invoker）的服务账号。
- 朗读服务和结算保护设成需要认证，只有 Run Invoker 能调用；Cloud Scheduler 和预算通知用各自的服务账号调用。
- 收集任务和朗读服务的运行身份只能读模型存储桶和它们自己的 Secret Manager 密钥；结算保护的运行身份在目标项目上拥有 `roles/billing.projectManager`（解除本项目结算）与 `roles/browser`（仅含 `resourcemanager.projects.get` 等只读项目元数据权限，供 `isBillingEnabled` 查询结算状态，不含任何数据访问权限），不在结算账号级别授予权限。

环境变量和密钥按环境存放，每个值只在一个地方修改：

- **staging 和 production**：以 GitHub 环境 `staging`、`production` 为准，这两个环境各自保存该目标的全部变量和密钥，只允许从 main 部署。应用运行在 Vercel 上，只能读 Vercel 项目里的环境变量，所以部署任务在构建之前，把运行时要用的值从 GitHub 环境经标准输入写进该目标 Vercel 项目的 Production 环境：密钥写成 Sensitive，变量写成普通类型；GitHub 环境里没有值的名字跳过；某个值存成了错误的类型（密钥存成了变量，或者反过来）时停止同步；写任何值之前先检查目标 Vercel 项目，要写的名字在 Production 环境里有不是只给 Production 的一个普通条目时（由集成管理、系统变量或团队共享的变量、一个条目同时给了别的环境或自定义环境、只给某个 Git 分支），报出这些名字和原因并停止同步，一个值都不写，读到的列表藏起了一部分 Production 变量或者一页放不下时也停止（见 0022）。Cloud Run 要用的密钥同样经标准输入写进该目标 Google Cloud 项目的 Secret Manager，值没变就不写新版本，写了新版本就删掉旧版本；变量写成 Cloud Run 的环境变量。Vercel 和 Google Cloud 里的值都只是副本，每次部署都会覆盖。运行时变量的名字和类型以 `scripts/lib/runtime-env.ts` 为准，清单里还写明每个值是 Web 应用用、Cloud Run 用还是都用；部署工作流的同步步骤按名字逐个接收这些值，不接收整个密钥集合，一个单元测试保证工作流里的名字和类型与这份清单完全一致。新加一个运行时值，要同时加进清单和同步步骤。
- **本机开发**：保存在 Vercel 项目 `vexto-staging` 的 Development 环境，用 `task env-pull` 生成不提交的 `.env.local`。拉取哪个项目和团队写在 `scripts/env-pull.json` 里，可以用环境变量覆盖。本机的 `DATABASE_URL` 指向本机的 PostgreSQL 容器，对象存储指向本机的 S3Mock，`TTS_SERVICE_URL` 指向本机的朗读服务。

| 名称                                                     | 用途                             | 类型 | 谁读                         | 值从哪来                                                                                                    | 由谁设置      |
| -------------------------------------------------------- | -------------------------------- | ---- | ---------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------- |
| `VERCEL_TOKEN`                                           | 部署到 Vercel                    | 密钥 | 部署任务                     | 项目所有者在 Vercel 网页上新建，每个目标一个；Vercel 不允许命令行登录的会话创建令牌                         | #1（staging） |
| `VERCEL_ORG_ID`                                          | Vercel 团队                      | 变量 | 部署任务                     | 资源本身：`team_6WBQUpNIhHEGrjeEWxoFyN62`                                                                   | #1（staging） |
| `VERCEL_PROJECT_ID`                                      | 该目标的 Vercel 项目             | 变量 | 部署任务                     | 资源本身：staging 是 `prj_NgrKbNMNYpm9D2MyIdjvnNIHxHLS`                                                     | #1（staging） |
| `APP_URL`                                                | 冒烟测试的地址                   | 变量 | 部署任务                     | 资源本身：staging 是 https://vexto-staging.vercel.app                                                       | #1（staging） |
| `GCP_PROJECT_ID`、`GCP_REGION`                           | 该目标的 Google Cloud 项目和地区 | 变量 | 部署任务                     | 资源本身：staging 是 `vexto-staging`、`us-central1`                                                         | #3（staging） |
| `GCP_DEPLOY_PROVIDER`、`GCP_DEPLOY_SERVICE_ACCOUNT`      | 部署任务登录 Google Cloud        | 变量 | 部署任务                     | 建身份联合时得到：staging 是提供方 `vexto-repo` 和服务账号 `vexto-deploy`                                   | #3（staging） |
| `DATABASE_URL`                                           | 数据库连接（连接池）             | 密钥 | Web 应用、收集任务           | Neon 连接地址，用 Neon CLI 取得                                                                             | #3（staging） |
| `DATABASE_URL_UNPOOLED`                                  | 数据库连接（直连，迁移用）       | 密钥 | 部署任务的迁移               | Neon 连接地址，用 Neon CLI 取得                                                                             | #3（staging） |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`                      | Clerk 公开密钥                   | 变量 | Web 应用                     | Clerk 应用 `vexto`：staging 和本机用它的开发实例；生产用哪个实例在搭建生产时决定                            | #3（staging） |
| `CLERK_SECRET_KEY`                                       | Clerk 密钥                       | 密钥 | Web 应用                     | 同上，用 Clerk CLI 取得                                                                                     | #3（staging） |
| `OPENAI_API_KEY`                                         | 调用 OpenAI                      | 密钥 | Web 应用                     | 项目所有者在 OpenAI 建，staging、生产和本机各一个，可以各设消费上限                                         | #3（staging） |
| `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`                  | 对象存储位置                     | 变量 | Web 应用、收集任务、朗读服务 | Neon 存储桶：staging 是 `vexto-staging-audio`                                                               | #3（staging） |
| `S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`               | 对象存储凭据                     | 密钥 | Web 应用、收集任务、朗读服务 | Neon 分支凭据（staging 是 `vexto-staging`，权限 `storage:read`、`storage:write`），建资源时用 Neon CLI 生成 | #3（staging） |
| `TTS_SERVICE_URL`                                        | 朗读服务的地址                   | 变量 | Web 应用                     | 资源本身：staging 是 https://vexto-tts-290764849418.us-central1.run.app                                     | #3（staging） |
| `GCP_VERCEL_PROVIDER`、`GCP_TTS_INVOKER_SERVICE_ACCOUNT` | Web 应用经身份联合调用朗读服务   | 变量 | Web 应用                     | 建身份联合时得到：staging 是提供方 `vexto-staging` 和服务账号 `vexto-tts-invoker`                           | #3（staging） |

上表的密钥都存在 GitHub 环境里，Cloud Run 用到的那几个（`DATABASE_URL`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`）在部署时另写一份副本进 Secret Manager。定时触发由 Cloud Scheduler 用 Google 自己的认证启动收集任务，所以没有 `CRON_SECRET`。

仓库级别不存放任何密钥或变量：CI 的端到端测试在 Playwright 容器内使用本地 Clerk 替身（`e2e/support/clerk-double.ts`）和假密钥，因此 Renovate 等同仓库 PR 运行 CI 时拿不到任何外部服务的密钥（#3 曾设在仓库级别的 `CLERK_SECRET_KEY` 和 `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` 在 #6 合并后删除）。

Vercel 项目 `vexto-staging` 的 Production 环境里只有部署写进去的值。Vercel 团队上不装往目标 Vercel 项目写变量的集成，Web 应用读的每个值都只来自 GitHub 环境（见 0022）；同步时，要写的名字在目标 Vercel 项目的 Production 环境里有不是只给 Production 的一个普通条目（比如由集成管理的），就在写任何值之前停下，报出这些名字和原因；同名的条目只在别的环境里时不影响同步。Development 环境里是 Clerk 应用 `vexto` 开发实例的两个值，供本机开发用。

成员名单与本机运维命令：`task member -- add|revoke|list <邮箱> --target <环境>` 修改目标环境数据库里的成员表；`task import-articles` 将项目所有者本机的本地文章在本机完成切句与朗读合成后写入目标环境数据库与对象存储（见 0025）；`task import-vocabulary` 将项目所有者本机整理好的结构化词卡批量写入目标环境指定成员的生词本（仅需数据库连接串，不触碰对象存储、朗读模型或 OpenAI，沿用 `task member` 的脚本结构与 `postgres.js` 参数化 SQL，复用 `src/features/*/domain/` 纯领域校验规则）；`task pregenerate-vocabulary-audio` 查询目标环境中全部成员的已有词卡（含已归档）词条与例句，在本机离线合成缺失读音并上传至目标对象存储与 `audio_assets`。四者都由 Neon CLI（`neonctl`，用 `pnpm dlx` 临时运行，版本写死在 `Taskfile.yml` 里）按 `scripts/neon-targets.json` 中该目标的非敏感配置取得数据库连接地址（`task import-articles` 与 `task pregenerate-vocabulary-audio` 同时用 `neonctl credentials list` + `reveal` 读取目标分支已有的对象存储 S3 凭据）；项目所有者事先在本机用 `neonctl` 登录一次，凭据只在脚本内存中流转，不显示、不写进文件、不进入命令行参数，也不新增任何 GitHub/Vercel/GCP 密钥。不用 GitHub 工作流做这些操作，因为公开仓库的运行日志和输入谁都能看，会暴露成员邮箱或本地文章/词卡路径与内容。

冒烟测试不需要外部账号，运行在部署工作流里独立的 `smoke` 任务中（没有 `id-token: write`，运行在固定版本的 Playwright Linux 容器里），和持有 Google 部署身份的 `deploy` 任务隔离在两台运行器上：`deploy` 取得 `vexto-tts` 的身份令牌后，用目标 GitHub 环境里已有的 `S3_SECRET_ACCESS_KEY` 经 HKDF-SHA256 派生一次性密钥，以 AES-256-GCM 认证加密（AAD 绑定仓库、运行 ID 和目标名），将 Base64 密文通过 job outputs 交给 `smoke`；`smoke` 解密后立刻用 `::add-mask::` 遮罩，只通过环境变量交给测试。测试访问健康检查接口；确认没登录时 `/` 和 `/review/speak` 转到 Clerk 的登录页、`/api/me` 与 Speak 提交接口返回 401；朗读服务的冒烟测试只在一种浏览器项目里跑（每次部署只合成一次），用该身份令牌检查 `vexto-tts` 的 `GET /health`，请它把 `Hello` 合成到 `smoke/check.mp3`，再用目标的 `S3_*` 值从存储桶读回检查。`smoke` 任务没有 `id-token: write`、也没有 Google 凭据或部署密钥，测试代码及其依赖拿不到能换成 `vexto-deploy` 的令牌（见 0020）。生产只跑同时打了 `@production-safe` 的测试，这几个都是。

## 待定事项

- 生产环境的搭建：包括改名、地址、GitHub 环境 `production` 和它的密钥、生产的 Google Cloud 项目、生产用的 Clerk 应用（沿用 lingocurrent 现有的 `lingocurrent-production-auth`，还是在 Clerk 应用 `vexto` 里建生产实例），以及 Clerk 生产实例的邮件问题。

Last changed: #82 (2026-12-20)
