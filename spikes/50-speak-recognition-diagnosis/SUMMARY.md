# Spike #50: Speak 判定排查（`phishing-resistant` 与 `obligation`）实测记录与结论

- 日期：2026-12-06
- 运行环境：Node `v26.13.1`，`openai@7.62.0`，Windows 本机；真实录音由项目所有者在本机诊断页（与 `src/features/review/ui/speak-recorder.ts` 相同的浏览器 `MediaRecorder` `audio/webm;codecs=opus`）录制，仅存于被 `.gitignore` 忽略的 `private/` 目录，不入库。

## 1. 根因定位

### 1.1 已排除的嫌疑

1. **词卡 `accepted_forms` 正常**：通过 `inspect-cards.ts` 只读核对 staging 数据库：
   - `phishing-resistant`（`adjective`）：`accepted_forms = ["phishing-resistant"]`（`normalizeSpokenText` 后为 `"phishing resistant"`）。
   - `obligation`（`noun`）：`accepted_forms = ["obligation", "obligations"]`。
2. **浏览器编码与截断正常**：用 `ffmpeg` 将 WebM/Opus 解码为 16 kHz 单声道 WAV 后复测，前导静音 214–247 ms、整词完整，且 `gpt-transcribe` 在 WAV 与 WebM 上的输出完全一致，排除了 `MediaRecorder` 封装或开头截断问题。

### 1.2 定位到的两个独立根因

#### A. Stage 2 同音词判定的两个代码 Bug（导致 `phishing-resistant` 和 `currant` 误杀）

位于 `src/features/review/server/speak-judge.ts`：

1. **JSON Schema 字段顺序倒置（核心 Bug）**：当前 `homophoneSchema` 将 `match`（`boolean`）放在 `reason`（`string`）之前。`gpt-6-luna`（`reasoning: { effort: "low" }`）在尚未完成音标比对时先草率输出 `match: false`，写 `reason` 时才意识到二者同音。在所有者第 3 条 `pos-phishing-resistant` 真实录音上复现了直接证据：
   - `gpt-transcribe` 盲听转写：`"Fishing resistant."`（与 `phishing-resistant` 100% 同音）
   - `gpt-6-luna` 输出：`match: false`，`reason` 原文：
     > `“Fishing resistant” begins with /f/, while “phishing-resistant” begins with /f/ too? Actually, “fishing” and “phishing” are homophones, so the phrases have the same pronunciation.`
2. **多词形列表误判**：在所有者第 2 条 `homo-currant` 真实录音上，`gpt-transcribe` 转写为 `"Current."`，`acceptable` 为 `["currant", "currants"]`。`gpt-6-luna` 却输出 `match: false`，理由为：
   > `“Current” and “currant” are homophones, but “currants” has an additional final /s/ sound.`
   > 模型错误地因列表中的另一词形 `currants` 带尾音 `/s/` 而否定了已经匹配的 `currant`。

此外，所有者前 2 条 `pos-phishing-resistant` 录音因词尾软腭鼻音 `-ng`（`/ŋ/`）发得较轻，脱离语境的盲听 ASR 在 `"Fishing resistant."` 与 `"Fission resistant."` 之间摇摆。

#### B. `obligation` 持续判错的声学原因（已由所有者现场试录印证）

- 所有者最初的 2 条 `pos-obligation` 真实录音，在全部 6 条独立听辨路径上均被听成 `application`：
  - `gpt-transcribe`（WebM 盲听 / 16 kHz WAV 盲听 / `chunking_strategy: "auto"` / 甚至加上 `keywords: ["obligation", "obligations"]`）：2/2 `"Application."`
  - `gpt-4o-transcribe`：2/2 `"Application"`
  - `gpt-4o-mini-transcribe-2025-12-15`：`"اپلیکیشن"`（乌尔都语 application）、`"Application"`
  - `whisper-1`：2/2 `"application"` / `"Application"`
  - `gpt-audio-1.5` 盲听音标分析：2/2 报告 `"application"` `/ˌæp.lɪˈkeɪ.ʃən/`
- 对照测试显示：标准美音 TTS 的 `obligation` 在盲听 `gpt-transcribe` 下 100% 稳定转写为 `"Obligation."`（460 ms）。
- 直接听辨录音可见：这两条 `pos-obligation` 中 `/b/` 偏清化、`/l/` 较轻、重读音节 `-ga-`（`/ɡeɪ/`）清化接近 `-cation`（`/keɪ/`），与所有者录制的反例 `neg-application-as-obligation` 声学高度重合。
- **现场复验**：所有者随后在诊断页将 `ob-li-GA-tion` 中的 `/b/`、`/l/`、`/ɡ/` 发饱满重录 4 条，其中 2 条（`23-45-21`、`23-45-34`）直接由盲听 `gpt-transcribe` 精确命中 `"Obligation."`（524–587 ms，`exactMatch: true`），完全印证上述定位。

## 2. 候选改进方案与实测明细

先核对 OpenAI 模型生命周期（2026-12-06）：`whisper-1`、`gpt-4o-transcribe`、`gpt-4o-mini-transcribe` 均已弃用并将于 **2027-02-26** 关停，且盲听测试中 `gpt-4o-transcribe` 在静音/白噪上幻觉出 `"Kita"` / `"はい。"`，`whisper-1` 在静音上幻觉出 `"you"`。**`gpt-transcribe`**（$0.0045/分钟）是当前唯一主推的非弃用文件转写模型，且在所有静音与白噪样本上 100% 返回空文本与 `languages: []`。`gpt-audio-1.5` 多次输出占位 JSON、需转码且费用高数倍，继续不采用。

### 2.1 Stage 1 转写参数对比（17 条所有者初始录音 + 2 条合成静音/白噪 + 18 条 TTS 压力测试 + 10 条静音/白噪）

| 方案                               | 设置                                                             | 所有者正例与同音                                                                                                                 | 所有者反例（8 条）                                                          | TTS 最小对立词（14 条）                                                                       | 静音/白噪（10 条） | 延迟 / 费用                                       |
| ---------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------- |
| 盲听基线                           | `gpt-transcribe`, `language: "en"`, `response_format: "json"`    | `phishing-resistant`: 1–2/3 `"Fishing resistant."`, 1–2/3 `"Fission resistant."`; `currant`: 2/2 `"Current."`; `see`: 2/2 `"C."` | 8/8 拒绝（`ship`/`application`/`phishing`/`phishing resistance`）           | 14/14 拒绝                                                                                    | 10/10 `blank=true` | ~0.55 s / $0.00015–$0.00023                       |
| 盲听 + `chunking_strategy: "auto"` | 同上 + `chunking_strategy: "auto"`                               | 与基线基本一致（`phishing-resistant` 2/3 `"Fishing resistant."`, 1/3 `"Fission resistant."`）                                    | 8/8 拒绝                                                                    | —                                                                                             | 2/2 `blank=true`   | ~0.55 s / 同上                                    |
| 单次 `keywords: acceptedForms`     | 同上 + `keywords: acceptedForms`                                 | `phishing-resistant`: 3/3 `"Phishing resistant."`；`currant`: 1/2 `"Currant."`, 1/2 `"Current."`；`see`: 2/2 `"See."`            | 8/8 拒绝（含 `neg-application-as-obligation` 与 `neg-phishing-resistance`） | **12/14（存在幻觉）**：`desert` → `"Dessert."`，`fission resistant` → `"Phishing resistant."` | 10/10 `blank=true` | ~0.45 s / $0.00015–$0.00023                       |
| 两阶段对称 `keywords`              | 盲听未命中后，传 `keywords: [...acceptedForms, blindHeard]` 复测 | `phishing-resistant`: 2/3 `"Phishing resistant."`, 1/3 `"Fission resistant."`                                                    | 8/8 拒绝                                                                    | 复测 `desert` → `"Desert."`、`fission resistant` → `"Fission resistant."`（零幻觉）           | 10/10 `blank=true` | 判错时多 1 次转写（+0.45 s / +$0.00015–$0.00023） |

### 2.2 Stage 2 同音词判定修复对比（24 组同音词 + 最小对立词压力测试）

将 Stage 2 的 JSON Schema 调整为**先推理、后结论**：
`{ heardIpa, bestCandidate, candidateIpa, reason, match }`（全部 `required`、`additionalProperties: false`），并在提示词中明确：

1. 先分别写出 `heard` 与 `acceptable` 中最接近的**单个**候选词形的英/美标准 IPA；
2. 明确“匹配 `acceptable` 中**任意一个**词形即算同音，不得因列表中其他变形（如复数、过去式）带有额外音素而判错”；
3. 提醒常见英语拼读同音规则（如 `ph` = `/f/`、不发音字母 `kn` = `/n/`），同时严格拒绝一切最小对立词（如 `ship`/`sheep`、`seed`/`seat`、`fission`/`phishing`、`resistance`/`resistant`、`desert`/`dessert`、`advise`/`advice`、`lose`/`loose`）、截断词和多余词。

| 模型与参数                                                | 24 组压力测试得分 | 失败用例                                         | 平均延迟 | 平均单次费用  |
| --------------------------------------------------------- | ----------------- | ------------------------------------------------ | -------- | ------------- |
| `gpt-6-luna`（`reasoning.effort: "low"`，修复 Schema）    | **24/24**         | 无                                               | 1332 ms  | **$0.000116** |
| `gpt-6-luna`（`reasoning.effort: "medium"`，修复 Schema） | **24/24**         | 无                                               | 1516 ms  | $0.000126     |
| `gpt-6-sol`（`reasoning.effort: "low"`，修复 Schema）     | 23/24             | `Effect.` vs `["affect", "affects"]` 误判 `true` | 1254 ms  | $0.002063     |

对 `gpt-6-luna`（`effort: "low"`，修复 Schema）在 7 组关键用例（`Fishing resistant.`、`Current.` vs `["currant", "currants"]`、`C.`、`Fission resistant.`、`Fishing resistance.`、`Ship.`、`Application.`）上做 3 轮重复稳定性测试：**21/21（100%）稳定通过**。

## 3. 最终选定方案（项目所有者已确认）

采用**方案 1：保持 Stage 1 100% 盲听 `gpt-transcribe`（不传目标词，保持绝对零目标词诱导幻觉）+ 修复 Stage 2 同音词判定**，交由 `#51` 实施：

1. **Stage 1 不变**：继续使用 `gpt-transcribe`（`language: "en"`，`response_format: "json"`），不传 `keywords` 或目标词，确保对静音、白噪和极近音最小对立词（如 `desert`/`dessert`、`fission`/`phishing`）保持绝对零目标词幻觉。
2. **Stage 2 修复（`src/features/review/server/speak-judge.ts`）**：
   - 模型继续沿用 `gpt-6-luna`、`reasoning: { effort: "low" }`、`store: false`（无需更换模型或上调费用）；
   - 将 `homophoneSchema` 与 `homophoneAnswer` 改为推理字段在前、`match` 在后：`heardIpa`、`bestCandidate`、`candidateIpa`、`reason`、`match`；
   - 更新 `homophoneInstructions`：要求先逐音标比对 `heard` 与 `acceptable` 中最接近的单个条目，明确“匹配任意一个条目即 `match: true`，不受列表中其他词形影响”，同时维持对最小对立词、截断词和多余词的严格拒绝。
3. **预计延迟与费用**：
   - 精确命中（1 次 `gpt-transcribe`）：~0.55 s，约 $0.00015–$0.00023 / 次；
   - 触发 Stage 2 同音词判定（`gpt-transcribe` + `gpt-6-luna`）：~1.8 s，约 $0.00027–$0.00035 / 次（每千次约 $0.20–$0.35）。
4. **隐私与架构规则不变**：不新增模型/服务/依赖/迁移，不向界面暴露转写文本，不记录原始录音或转写文本。
