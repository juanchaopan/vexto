# 0024 Speak 判定方案

## 背景

Speak 复习要求用户听例句后读出目标词，由服务端判断读得对不对，且不保存用户的原始录音、不做逐音素打分。前期参考项目 lingocurrent 的 spike 已淘汰 Vosk（被所有者否决）、PocketSphinx 5.0.4（5 条录音认对 0 条）和 Whisper base.en（认对 2 条）。本仓库的 spike #4 用项目所有者的真实录音、同音词与最小对立词压力测试以及浏览器原生录音格式对 OpenAI 方案做了实测。

上线后，spike #50 针对 `phishing-resistant`、`obligation` 等词持续判错做了实测排查：确认 `obligation` 的误判源于声学发音偏近 `application`（清晰发饱满 `/b/`、`/l/`、`/ɡ/` 后纯盲听可直接精确命中），而 `phishing-resistant`（盲听为 `"Fishing resistant."`）与 `currant`（盲听为 `"Current."`、`acceptable` 含 `["currant", "currants"]`）的误拒源于 Stage 2 同音词判定的两个缺陷——结构化输出把 `match` 放在 `reason` 之前导致低推理强度模型先草率给出 `match: false`，以及模型误因 `acceptable` 中另一变形带额外尾音而否定已匹配的词形。

## 比较过的方案

- **`gpt-audio-1.5`（Chat Completions Audio + `tools`）**：不支持 `response_format: json_schema`；存在目标词诱导幻觉（1 秒纯静音判 `correct`，`ship` 当 `sheep` 放过），单次费用最高（约 $0.00221）。
- **`gpt-realtime-2.1-mini`（Realtime WebSocket + `tool_choice`）**：需要 WebSocket 连接和 24 kHz 重采样；短录音正例中 6 组有 3 组误判 `invalid`，且费用较高（$0.00073–$0.00094/次）。
- **`gpt-transcribe` 纯盲听转写 + 规范化精确匹配 + `gpt-6-luna` 严格同音词判定（#50 方案 1，选定）**：
  - #4 真实录音与对抗集 14/15，#50 24 组同音/近音压力测试 24/24（3 轮重复稳定性 21/21），14 组 TTS 最小对立词 14/14，10 组静音/白噪 10/10（零目标词幻觉）；
  - 延迟 0.5–1.8 秒，综合费用约 $0.00015–$0.00035/次；
  - 直接支持浏览器 `MediaRecorder` 原生录制的 WebM/Opus 和 MP4/AAC，无需转码。
- **`gpt-transcribe` 传 `keywords: acceptedForms` + 修复 Stage 2（#50 方案 2）**：虽可提升轻读辅音词命中率，但在 14 组最小对立词上仅 12/14（`desert` 被偏向转写为 `"Dessert."`、`fission resistant` 被偏向转写为 `"Phishing resistant."`），引入目标词偏向。
- **纯盲听 + 修复 Stage 2 + 未命中时对称 `keywords: [...acceptedForms, blindHeard]` 复核（#50 方案 3）**：保持 14/14 最小对立词不幻觉，但每次判错需多一次转写调用（增加约 0.45 秒延迟和一次转写费用）。
- **Stage 2 模型与推理强度对比（#50）**：`gpt-6-luna`（`effort: "low"`）24/24、均值 1332 ms、$0.000116/次；`gpt-6-luna`（`effort: "medium"`）24/24、1516 ms、$0.000126/次；`gpt-6-sol`（`effort: "low"`）23/24（误接受 `Effect.`/`affect`）且约 $0.002063/次（贵约 18 倍）。
- 配置存放位置：放进现有 `config/ai.json` 新增 `transcription` 节，或者新建独立 `config/speak.json`。
- 用量记录种类：拆分为 `speak_transcribe` 和 `speak_homophone` 两种 `kind`，或者合并为单一 `speak_judge`。

## 决定

- 采用 **OpenAI `whisper-1`（带通用词汇表提示 `Vocabulary: <词1>, <词2>, ...`，词取自当前复习队列的卡，不只当前这一张） + 规范化精确匹配 + `gpt-6-luna`（仅未精确命中时做严格同音词判定）**（#82，依据 spike #84 对真人录音的实测；原先的 `gpt-transcribe` 纯盲听转写被推翻，见“理由”）。词汇表提示是通用机制，不按短语写特例、白名单或硬编码。
- Stage 2 同音词判定保持 `gpt-6-luna`、`reasoning: { effort: "low" }`、`store: false`，其严格 JSON schema 采用“先音标与理由、后结论”字段顺序：`{ heardIpa, bestCandidate, candidateIpa, reason, match }`（所有文本字段均非空），提示词明确要求按标准美式/英式英语音标逐音素比对 `heard` 与 `acceptable` 中最接近的单个词形，命中任一词形即判 `true`（不得因列表中其他词形带额外音素而否定），并继续严格拒绝最小对立词、截断词与多余词。
- 运行在现有 Vercel Next.js Web 应用的 Route Handler 里，复用现有 `openai` SDK 和 `OPENAI_API_KEY`，不新增组件、容器、库、外部账号或密钥。原始录音只在请求内存中流转，判定后立即丢弃。
- 手机浏览器用 `MediaRecorder` 原生录制（Android Chrome 优先 `audio/webm;codecs=opus`，iOS Safari 用 `audio/mp4`），`AudioContext` + `AnalyserNode` 做本机时长和静音预检，经 `multipart/form-data` 直接上传，服务端按 MIME 白名单和大小上限校验，两端均不转码。
- 转写模型名与超时参数放进 `config/ai.json` 的 `transcription` 节（模型改为 `whisper-1`）。
- `config/prices.json` 为 `whisper-1` 加一项（每分钟 0.006 美元，同为 `audio-minutes`）；`whisper-1` 的响应不一定带 `usage.seconds`，缺时长时仍按“留空、不当作 0”处理。
- `whisper-1` 对几乎无声的录音可能输出幻觉文字（如 `Thank you for watching`），本机静音预检和服务端的空白检查要拦住，并有测试覆盖。
- 不做本地发音词典快速路径（原 #82 的计划）：转写改善后，需要进入同音词判定的情况大幅减少，而转成乱码的词本来就不在词典里，词典帮不上忙，不值得为它增加依赖和边界规则。若修复上线后同音词判定仍然太慢，再重新考虑。
- `config/prices.json` 新增 `audio-minutes` 计费单位，记录 `gpt-transcribe` 每分钟 0.0045 美元（2026-12-02 核对），按服务商返回的 `usage.seconds` 换算 `audio_ms` 并用整数算术估算费用；未返回时长时留空、不当作 0。
- `usage_records.kind` 通过增量迁移扩展 CHECK 约束，拆分为 `speak_transcribe` 和 `speak_homophone` 两种记录，遵循“每次实际外部调用一行”。
- 单元和集成测试用 MSW 替身；端到端测试扩展 `e2e/support/openai-double.ts` 同时处理转写和同音词判定，并注入浏览器录音替身以在无头 Chromium 和 WebKit 上验证完整流程；staging 冒烟测试不引入外部账号，补充检查未登录访问 `/review/speak` 跳转登录页和 Speak 提交接口返回 401。

## 理由

- spike #84 用真人录音实测：`gpt-transcribe` 纯盲听对 `attain goals`、`fall ill`、`land-scarce cities` 约 0/13 转对（如 `A tank goes.`、`Fall eel.`、`Lenzgar's cities.`），读对被判 incorrect 的原因在转写，不在后面的判定。同一批录音加词汇表提示后：`gpt-transcribe` 11/13、`gpt-4o-transcribe` 12/13、`whisper-1` 12/13。
- 词汇表提示可能把读错的词“纠正”成目标：14 个近似错误短语 × 4 种声音共 56 例，`whisper-1` 误放行 0/56，`gpt-transcribe` 6/56，`gpt-4o-transcribe` 19/56；读对样本三者都是 28/28。所以选 `whisper-1`，词汇表放当前复习队列所有卡的词，让目标词只是众多候选之一，不专门偏向当前这一张。
- 其后的规范化精确匹配与 `gpt-6-luna` 同音词判定不变，继续拒绝最小对立词、截断词与多余词。
- 精确命中时只需一次转写请求，延迟低、费用省；未精确命中时由 `gpt-6-luna` 先输出双方音标与逐音素分析再输出 `match`，在保持 `effort: "low"` 低延迟低成本（约 $0.00012/次，远低于 `gpt-6-sol`）的前提下，消除了先给结论后自相矛盾以及多词形列表误拒的问题，24 组同音与最小对立词压力测试全过。
- 不新增独立服务、容器、ffmpeg 或新密钥，维持单人维护的低复杂度与零额外固定成本。
- 配置集中到 `config/ai.json`，用量按两次真实外部调用分别记账，结构与现有查词和保存任务保持一致。

## 代价

- 转写对非同音的辅音/元音偏差仍要求清晰发音（如 `obligation` 发音偏近 `application` 时会判错），而对极轻微的偏读可能自动纠错为原词（已在 spike #4、#50 中实测并由项目所有者接受，符合“不逐音素打分”的需求边界）。词汇表提示带来的纠错在 #84 的样本里 `whisper-1` 为 0/56，但样本只有 1 位真人说话者和 3 个短语，其余用 TTS。
- 词汇表的大小对结果的影响没有测过（#84 只用了 27 个词）；`whisper-1` 的响应不一定带 `languages` 字段。
- Stage 2 结构化输出增加了音标与候选词字段，单次同音词判定输出 token 略增，但综合费用仍在每次约 $0.00012 量级且仅在未精确命中时触发。
- 客户端录音预检和 `MediaRecorder` 行为在无头容器测试中需使用浏览器测试替身，真实手机麦克风与 Safari/Chrome 编码细节需在 staging 上人工确认。
- 需要一条增量数据库迁移扩展 `usage_records.kind` 的 CHECK 约束，并补写迁移测试。

## 何时重新考虑

- 实际使用中同音词误判或偏读漏检过多时；
- `whisper-1` 或 `gpt-6-luna` 价格、可用性或模型版本变化时；
- 复习队列很大、词汇表提示明显变长或读错被放行时；
- iOS Safari 或 Android Chrome 的 `MediaRecorder` 格式支持出现兼容问题时。

Last changed: #82 (2026-12-20)
