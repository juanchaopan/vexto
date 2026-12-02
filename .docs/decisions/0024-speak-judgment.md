# 0024 Speak 判定方案

## 背景

Speak 复习要求用户听例句后读出目标词，由服务端判断读得对不对，且不保存用户的原始录音、不做逐音素打分。前期参考项目 lingocurrent 的 spike 已淘汰 Vosk（被所有者否决）、PocketSphinx 5.0.4（5 条录音认对 0 条）和 Whisper base.en（认对 2 条）。本仓库的 spike #4 用项目所有者的真实录音、同音词与最小对立词压力测试以及浏览器原生录音格式对 OpenAI 方案做了实测。

## 比较过的方案

- **`gpt-audio-1.5`（Chat Completions Audio + `tools`）**：不支持 `response_format: json_schema`；存在目标词诱导幻觉（1 秒纯静音判 `correct`，`ship` 当 `sheep` 放过），单次费用最高（约 $0.00221）。
- **`gpt-realtime-2.1-mini`（Realtime WebSocket + `tool_choice`）**：需要 WebSocket 连接和 24 kHz 重采样；短录音正例中 6 组有 3 组误判 `invalid`，且费用较高（$0.00073–$0.00094/次）。
- **`gpt-transcribe` 盲听转写 + 规范化精确匹配 + `gpt-6-luna` 严格同音词判定**：
  - 真实录音与对抗集 14/15，24 组同音/最小对立词压力测试 24/24，合成正例 6/6，最小对立词错读 3/3；
  - 延迟 0.5–1.5 秒，综合费用约 $0.00020–$0.00045/次（千次约 $0.20–$0.45）；
  - 直接支持浏览器 `MediaRecorder` 原生录制的 WebM/Opus 和 MP4/AAC，无需转码。
- 配置存放位置：放进现有 `config/ai.json` 新增 `transcription` 节，或者新建独立 `config/speak.json`。
- 用量记录种类：拆分为 `speak_transcribe` 和 `speak_homophone` 两种 `kind`，或者合并为单一 `speak_judge`。

## 决定

- 采用 **OpenAI `gpt-transcribe`（盲听转写） + 规范化精确匹配 + `gpt-6-luna`（仅未精确命中时做严格同音词判定）**。
- 运行在现有 Vercel Next.js Web 应用的 Route Handler 里，复用现有 `openai` SDK 和 `OPENAI_API_KEY`，不新增组件、容器、库、外部账号或密钥。原始录音只在请求内存中流转，判定后立即丢弃。
- 手机浏览器用 `MediaRecorder` 原生录制（Android Chrome 优先 `audio/webm;codecs=opus`，iOS Safari 用 `audio/mp4`），`AudioContext` + `AnalyserNode` 做本机时长和静音预检，经 `multipart/form-data` 直接上传，服务端按 MIME 白名单和大小上限校验，两端均不转码。
- 转写模型名与超时参数放进 `config/ai.json` 的 `transcription` 节。
- `config/prices.json` 新增 `audio-minutes` 计费单位，记录 `gpt-transcribe` 每分钟 0.0045 美元（2026-12-02 核对），按服务商返回的 `usage.seconds` 换算 `audio_ms` 并用整数算术估算费用；未返回时长时留空、不当作 0。
- `usage_records.kind` 通过增量迁移扩展 CHECK 约束，拆分为 `speak_transcribe` 和 `speak_homophone` 两种记录，遵循“每次实际外部调用一行”。
- 单元和集成测试用 MSW 替身；端到端测试扩展 `e2e/support/openai-double.ts` 同时处理转写和同音词判定，并注入浏览器录音替身以在无头 Chromium 和 WebKit 上验证完整流程；staging 冒烟测试不引入外部账号，补充检查未登录访问 `/review/speak` 跳转登录页和 Speak 提交接口返回 401。

## 理由

- 盲听转写不向转写模型提供目标词，从根源消除目标词诱导幻觉。
- 精确命中时只需一次转写请求，延迟低、费用省；只有未精确命中时才调用 `gpt-6-luna` 做严格同音词检查，兼顾同音词（如 `currant`/`current`、`see`/`sea`/`C`）和对最小对立词的拒绝。
- 不新增独立服务、容器、ffmpeg 或新密钥，维持单人维护的低复杂度与零额外固定成本。
- 配置集中到 `config/ai.json`，用量按两次真实外部调用分别记账，结构与现有查词和保存任务保持一致。

## 代价

- 盲听转写对轻度偏读较宽容，可能将部分接近目标词的偏读自动纠错为原词（已在 spike #4 中实测并由项目所有者接受，符合“不逐音素打分”的需求边界）。
- 客户端录音预检和 `MediaRecorder` 行为在无头容器测试中需使用浏览器测试替身，真实手机麦克风与 Safari/Chrome 编码细节需在 staging 上人工确认。
- 需要一条增量数据库迁移扩展 `usage_records.kind` 的 CHECK 约束，并补写迁移测试。

## 何时重新考虑

- 实际使用中同音词误判或偏读漏检过多时；
- `gpt-transcribe` 或 `gpt-6-luna` 价格、可用性或模型版本变化时；
- iOS Safari 或 Android Chrome 的 `MediaRecorder` 格式支持出现兼容问题时。

Last changed: #5 (2026-12-02)
