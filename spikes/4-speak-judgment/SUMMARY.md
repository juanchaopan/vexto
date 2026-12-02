# Spike #4: Speak 判定方案实测记录与结论

- 日期：2026-12-02
- 运行环境：Node `v26.13.1`，`openai@7.62.0`，Windows 本机；真实录音复用项目所有者在 `lingocurrent` spike #7 录制的 5 条 16 kHz 单声道 WAV（`ship`、`avocado`、`see`、`seed`、`currant`，保留在被忽略的本机 `private/` 目录，不入库）。

## 1. 试过的方案、版本与设置

| 方案                                         | 模型 / 版本                     | 接口与关键设置                                                                                                                                                                                                                                                                                                                                    | 实测情况                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Chat Audio                            | `gpt-audio-1.5`                 | `POST /v1/chat/completions`，`modalities: ["text"]`，`store: false`，16 kHz WAV `input_audio`。先测 `response_format: json_schema` 返回 HTTP 400 不支持；改用 `tools` + `strict: true` 后 15/15 正常返回                                                                                                                                          | 12/15 通过；平均延迟 1131 ms（930–1676 ms）；平均费用 **$0.002211/次**。出现严重目标词诱导幻觉：1s 纯静音判 `correct`（`heard="seed"`）、`ship` 当 `sheep` 放过、`currant` 听成 `current` 却判错。**淘汰**                                                                                                                                    |
| OpenAI Realtime（纯文本 JSON）               | `gpt-realtime-2.1-mini`         | `OpenAIRealtimeWebSocket`，24 kHz PCM16，`output_modalities: ["text"]`，`turn_detection: null`                                                                                                                                                                                                                                                    | 复现并查明了 lingocurrent 此前 `JSONDecodeError` 的根因：模型将大部分 token 用于内部推理，15 次中 11 次返回空文本 `""`、3 次包圆括号 `({...})`、1 次输出非法 JSON `["heard":...]`                                                                                                                                                             |
| OpenAI Realtime（`tool_choice`）             | `gpt-realtime-2.1-mini`         | 同上，强制 `tool_choice: { type: "function", name: "submit_judgment" }`，`max_output_tokens: 512`                                                                                                                                                                                                                                                 | 第一轮 14/15 通过（仅 `currant` 判错）；平均 1587 ms（1120–2892 ms），平均 **$0.000940/次**。第二轮改进提示词后 `currant` 通过，但在 6 条本地 Supertonic 3 合成正例中把 3 条短录音（`knight`、`take off`、`come up with`）误判为 `invalid`，且 `receipt` 错读被误判 `correct`。需要 WebSocket 与重采样。**淘汰**                              |
| **OpenAI 盲听转写 + 严格同音词检查（选定）** | `gpt-transcribe` + `gpt-6-luna` | 1) 本地时长/音量预检；2) `POST /v1/audio/transcriptions`（`model: "gpt-transcribe"`，`language: "en"`，`response_format: "json"`，**不传目标词**）；3) 规范化精确匹配 `acceptableForms`；4) 仅在转写非空且未精确命中时，调用现有 `gpt-6-luna`（Responses API，`store: false`，`reasoning: { effort: "low" }`，严格 JSON Schema）判严格美/英同音词 | 真实录音 15 组用例 **14/15**（正例 5/5、同音词 2/2、近音错词 5/5、静音/噪音 2/2；0.4s 截断 `avocado` 转成 `"Have."` 判 `wrong`）；`gpt-6-luna` 24 组同音词/最小对立词压力测试 **24/24**；6 条合成正例 **6/6**；3 组最小对立词错读 **3/3** 全拒；精确命中路径平均 **658 ms / $0.000337**，同音词兜底路径平均 **1482 ms / $0.000403**。**选定** |

## 2. 真实录音逐条明细（5 条所有者录音 + 对照组）

| 用例                | 录音来源（时长）        | 目标词    | 期望    | `gpt-transcribe` + `gpt-6-luna`                         | `gpt-realtime-2.1-mini`（`tool_choice`） | `gpt-audio-1.5`（`tools`）     |
| ------------------- | ----------------------- | --------- | ------- | ------------------------------------------------------- | ---------------------------------------- | ------------------------------ |
| `pos-ship`          | owner `ship` (3.61s)    | `ship`    | correct | **correct**（精确匹配，`"Ship."`，1183ms，$0.000300）   | correct（`"ship"`，2212ms）              | correct（`"ship"`，1639ms）    |
| `pos-avocado`       | owner `avocado` (3.16s) | `avocado` | correct | **correct**（精确匹配，`"Avocado."`，415ms，$0.000300） | correct（`"avocado"`，1309ms）           | correct（`"avocado"`，1141ms） |
| `pos-see`           | owner `see` (4.61s)     | `see`     | correct | **correct**（同音词，`"C."`，1756ms，$0.000438）        | correct（`"see"`，1255ms）               | correct（`"see"`，1278ms）     |
| `pos-seed`          | owner `seed` (6.70s)    | `seed`    | correct | **correct**（精确匹配，`"Seed."`，511ms，$0.000525）    | correct（`"seed"`，1677ms）              | correct（`"seed"`，1676ms）    |
| `pos-currant`       | owner `currant` (2.70s) | `currant` | correct | **correct**（同音词，`"Current."`，1539ms，$0.000283）  | wrong❌（`"current"`，2892ms）           | wrong❌（`"current"`，946ms）  |
| `homo-sea`          | owner `see` (4.61s)     | `sea`     | correct | **correct**（同音词，`"C."`，1891ms，$0.000435）        | correct（`"sea"`，1552ms）               | correct（`"sea"`，1069ms）     |
| `homo-current`      | owner `currant` (2.70s) | `current` | correct | **correct**（精确匹配，`"Current."`，521ms，$0.000225） | correct（`"current"`，1995ms）           | correct（`"current"`，1003ms） |
| `neg-ship-as-sheep` | owner `ship` (3.61s)    | `sheep`   | wrong   | **wrong**（`"Ship."`，911ms，$0.000357）                | wrong（`"ship"`，1233ms）                | correct❌（`"sheep"`，1073ms） |
| `neg-see-as-seed`   | owner `see` (4.61s)     | `seed`    | wrong   | **wrong**（`"C."`，1098ms，$0.000440）                  | wrong（`"see"`，1497ms）                 | wrong（`"see"`，1039ms）       |
| `neg-seed-as-see`   | owner `seed` (6.70s)    | `see`     | wrong   | **wrong**（`"Seed."`，2415ms，$0.000584）               | wrong（`"seed"`，1565ms）                | wrong（`"seed"`，1014ms）      |
| `neg-seed-as-seat`  | owner `seed` (6.70s)    | `seat`    | wrong   | **wrong**（`"Seed."`，1524ms，$0.000589）               | wrong（`"seed"`，1630ms）                | wrong（`"seed"`，1109ms）      |
| `neg-ship-as-shop`  | owner `ship` (3.61s)    | `shop`    | wrong   | **wrong**（`"Ship."`，1101ms，$0.000360）               | wrong（`"ship"`，1412ms）                | wrong（`"ship"`，1052ms）      |
| `inv-silence`       | 1.0s 静音               | `seed`    | invalid | **invalid**（本地预检，0ms，$0）                        | invalid（`""`，1152ms）                  | correct❌（`"seed"`，930ms）   |
| `inv-noise`         | 1.0s 白噪               | `ship`    | invalid | **invalid**（转写为空，585ms，$0.000075）               | invalid（`""`，1120ms）                  | invalid（`""`，1010ms）        |
| `inv-truncated`     | `avocado[0.85..1.25]`   | `avocado` | invalid | wrong（`"Have."`，1099ms，$0.000137）                   | invalid（`""`，1304ms）                  | invalid（`""`，982ms）         |

## 3. 浏览器原生录音格式验证（以 `ship` 3.61s 录音转码模拟两端）

- 16 kHz PCM WAV：115,584 B → `"Ship."`（1183 ms）
- WebM / Opus 24 kbps（Android Chrome 原生 `MediaRecorder`）：**12,170 B** → `"Ship."`（**633 ms**）
- M4A / AAC 32 kbps（iOS Safari 原生 `MediaRecorder` `audio/mp4`）：**15,873 B** → `"Ship."`（**515 ms**）

两端浏览器均直接上传原生格式，客户端与服务端均无需转码。

## 4. 最终结论

- **选定方案**：`gpt-transcribe`（盲听转写） + 规范化精确匹配 + `gpt-6-luna`（仅未精确命中时做严格同音词判定）。
- **运行位置**：现有 Vercel Next.js Route Handler，复用现有 `openai` SDK 与 `OPENAI_API_KEY`，不新增服务或账号；录音仅在请求内存中处理，判定完立即丢弃，不保存。
- **录音格式与上传**：浏览器 `MediaRecorder` 原生输出（优先 `audio/webm;codecs=opus`，iOS Safari 用 `audio/mp4`），`multipart/form-data` 直接 `POST` 到 Web 应用接口。
- **判定规则**：规范化精确命中任意 `acceptableForms` 即 `correct`；否则转写非空时用 `gpt-6-luna` 严格判定美/英同音词（含字母/数字读音与同音短语，拒绝最小对立词与截断碎片）。
- **无效录音处理**：客户端录音时以 `AudioContext` + `AnalyserNode` 检查时长（0.25–10 秒）和静音，明显无效本地拦截重录；服务端校验大小与格式白名单，且 `gpt-transcribe` 返回空文本或 `languages` 为空时判 `invalid`，不改复习进度。
- **预计单次费用**：约 **$0.0002–$0.00045 / 次**（`gpt-transcribe` $0.0045/分钟按秒计费 + 触发时 `gpt-6-luna` 约 $0.00006/次；1000 次约 $0.20–$0.45）。
