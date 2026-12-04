# 0012 测试

## 背景

- 兼容性指标是手机（iOS Safari、Android Chrome）和电脑浏览器（Chrome、Edge、Safari，保持手机单栏宽度布局，支持触屏与键鼠操作），没有性能指标。
- 前后端在同一个仓库里，一起部署。
- 项目有登录，用户之间的数据要隔离。
- 仓库公开，GitHub 标准运行机的 CI 分钟不限量。
- 朗读合成在 CI 里用测试替身（见 0010）。

## 比较过的方案

- 单元和组件：Vitest 加 Testing Library，组件在真实浏览器里跑；或者再加 Storybook。
- 集成：Vitest 加 Testcontainers 加 MSW；或者 Vitest 加 docker compose。
- 端到端：Playwright，手机单栏尺寸的 WebKit 和 Chromium（覆盖触屏与键鼠/焦点交互）；或者再加电脑宽屏视口项目；或者平时只跑 Chromium。
- 自动安全扫描（ZAP）：不加；或者合并后跑。
- 运行时机：参考表的标准安排；或者提交前和推送前少跑一些。
- 本机范围：开 PR 前跑全部；或者只跑受影响的。
- 迁移测试：写；或者不写。
- 覆盖率下限：不设；或者设 80%。

## 决定

- 单元：Vitest。
- 组件：Vitest 浏览器模式加 Testing Library；本机用本机浏览器，CI 直接在和端到端测试同一个固定版本的 Playwright Linux 容器里运行（预装 Chromium、WebKit 和系统库，不再每次从 Ubuntu 软件源下载）。
- 集成和安全用例：Vitest 加 Testcontainers 加 MSW，从接口或 Cloud Run 入口一直跑到真实的 PostgreSQL 和 S3Mock。
- 端到端和冒烟：Playwright，在手机单栏尺寸（390×844）的 WebKit 和 Chromium 上各跑一遍，同时覆盖触屏与键鼠/焦点交互；截图基线固定在 Playwright 的 Linux 容器里生成；容器内 OpenAI 和 Clerk 都用本地替身，离线运行，不依赖云端密钥。部署后的冒烟测试在独立的 `smoke` 任务里直接运行于同一个固定版本的 Playwright Linux 容器中，不再每次部署临时下载浏览器和系统库。
- 冒烟测试还由 `deploy` 任务用 Google 身份取得 `vexto-tts` 的身份令牌并加密交给 `smoke` 任务，朗读服务的冒烟测试只在一种浏览器项目里跑（每次部署只合成一次），请朗读服务合成一个单词并从存储桶读回检查。
- 迁移测试：凡是改动已有表的脚本都写。
- 不做的：合同测试、性能测试、自动安全扫描、覆盖率下限。
- 运行时机按 `.docs/architecture.md` 的表；本机只跑代理判断受影响的测试，CI 总是跑全部。

## 理由

- 测试工具和 Next.js、Vite 的生态一致。
- 集成测试用真实数据库，测的表结构就是部署的表结构。
- WebKit 和 Chromium 分别覆盖 iOS/macOS Safari 与 Android/桌面 Chrome/Edge 的渲染和交互内核；布局本就是手机单栏宽度，在现有项目内补充键鼠和焦点测试即可，不额外增加宽屏项目与截图维护成本。
- 真实的模型只在 staging 上跑一次，CI 不用下载它。
- CI 的 `test-component` 与部署工作流的 `smoke` 均使用预装浏览器和系统库的固定版本 Playwright 容器，不再受 Ubuntu 软件源速度影响导致超时，且与 `test-e2e` 和 `@playwright/test` 共用同一份版本更新规则。

## 代价

- 本机只跑受影响的测试，代理漏判的测试要等 CI 才发现失败。
- 端到端测试跑两种浏览器，CI 时间大约翻倍。
- 朗读合成的问题要到 staging 才发现。

## 何时重新考虑

CI 变得太慢时；或者本机漏判造成的 CI 失败变得频繁时，改为开 PR 前跑全部。

Last changed: #25 (2026-12-03)
