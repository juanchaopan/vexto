# Spike #78 排查报告：Speak 提交后自动朗读目标词和例句前的延迟瓶颈

排查日期：2026-12-16
分支：`scratch/78-speak-playback-delay`（仅包含只读排查脚本与本文档，不合并、不修改正式代码与数据库）

## 1. 排查目标与环境说明

- **目标**：定位 Speak 复习提交答案并显示结果行后，自动朗读目标词和例句前出现约 1–3 秒静默延迟的真实耗时分布与主导瓶颈。
- **环境核实**：
  - `production` Neon 数据库（项目 `misty-art-39773764`，分支 `br-mute-sea-bdqamwb7`）当前有 **0 张业务表**（尚未初始化部署，与 `.docs/architecture.md` 一致）。
  - **`staging`（`https://vexto-staging.vercel.app` / Neon `bold-water-71503400` 分支 `br-cool-king-bdzirfp0`）** 是当前实际承载日常复习流量的线上环境（1,254 张词卡，近 11 小时含 108 题真实 iPhone Safari Speak 复习记录）。以下所有只读核查与线上日志分析均基于 `staging` 环境。

## 2. 生产/线上数据库只读核查（脚本：`audit-db.ts`）

### 2.1 词卡读音覆盖率与存储占用

按当前语音配置（`voice: F1`, `modelRevision: aafc6e32416a594460b32413efc49d7fe4ce6d46`, `encoding: mp3-mono-32k-v1`）核对全库：

| 范围                               | 原始条数 | 规范化去重后 | `ready` | `pending` | 缺失 |     覆盖率 |
| ---------------------------------- | -------: | -----------: | ------: | --------: | ---: | ---------: |
| 词条（`vocabulary_cards.lemma`）   |    1,254 |        1,254 |   1,254 |         0 |    0 | **100.0%** |
| 例句（`vocabulary_examples.text`） |    1,478 |        1,178 |   1,178 |         0 |    0 | **100.0%** |

- 音频存储总占用：文章音频 253 条（360.88 MB）+ 单词/例句语音 2,491 条 `ready`（39.03 MB，均值 15.7 KB / 3,840 ms）= **399.9 MB**，远低于 `config/collection.json` 的存储淘汰触发线（5 GB × 95% = 4.75 GB）。

### 2.2 `usage_records` 中的 TTS 与 Speak 统计

| `kind`             | `status`    | 历史总计 | 近 7 天 | 近 24 小时 | P50 墙钟耗时 | 最近一次时间（UTC）   |
| ------------------ | ----------- | -------: | ------: | ---------: | -----------: | --------------------- |
| `speak_transcribe` | `succeeded` |    1,384 |     966 |    **139** |       574 ms | `2026-12-16 01:14:16` |
| `speak_homophone`  | `succeeded` |      407 |     268 |     **41** |     1,658 ms | `2026-12-16 01:14:00` |
| `word_tts`         | `succeeded` |      103 |      25 |      **0** |     4,049 ms | `2026-12-10 21:05:00` |
| `example_tts`      | `succeeded` |       59 |       0 |      **0** |     7,160 ms | `2026-12-07 00:13:12` |

- **结论**：近 24 小时 139 次 Speak 判题期间触发 `vexto-tts` 现场合成次数为 **0**。**“未预生成或被淘汰触发 `vexto-tts` 热实例合成”假设被 100% 排除。**

## 3. 真实线上 iPhone Safari 端到端分段耗时（脚本：`analyze-vercel-logs.ts`）

拉取 `vexto-staging` 近 11 小时 Vercel CDN 请求日志（587 条请求，设备均为 `iPhone OS 18_7 / Safari 27.2`，边缘节点 `yul1` → 函数地区 `cle1` → Neon `us-east-2`），与 `staging` 库中 `operation_receipts` 的精确事务提交时间及 `audio_assets.duration_ms` 逐题交叉关联（108 次 `POST /api/review/speak` 提交，101 题完整匹配目标词播放、99 题完整匹配例句播放；108 题均未在提交前手动点过 `Play example`）。

利用精确数学关系：

- `目标词起播开销 = T(例句 /api/media/playback 到达) - T(目标词 /api/media/playback 到达) - 精确 word_duration_ms - 300ms`
- `例句起播开销 = T(/api/review/next 到达) - T(例句 /api/media/playback 到达) - 精确 example_duration_ms - 300ms`

| 指标（iPhone Safari Speak 实测）                                      |  样本数 |          Min |          P50 |          Avg |          P90 |           Max |
| --------------------------------------------------------------------- | ------: | -----------: | -----------: | -----------: | -----------: | ------------: |
| `POST /api/review/speak` → DB 事务提交（AI 判题 + 写库）              |     106 |        82 ms |       911 ms |     1,403 ms |     3,083 ms |      6,250 ms |
| DB 提交 → 目标词 `/api/media/playback` 到达 Vercel（响应回传+发请求） |     103 |        61 ms |       140 ms |       176 ms |       297 ms |      1,244 ms |
| **目标词起播总开销（API + S3 拉取 + iOS `<audio>` 解码起播）**        | **101** | **1,125 ms** | **1,337 ms** | **1,656 ms** | **2,530 ms** |  **5,303 ms** |
| **例句起播总开销（API + S3 拉取 + iOS `<audio>` 解码起播）**          |  **99** | **1,157 ms** | **1,490 ms** | **2,238 ms** | **4,595 ms** | **13,089 ms** |

### 3.1 有录音 vs 无录音（空提交）同设备自然对照

在同一批次 108 题 iPhone Safari Speak 数据中，有 3 题为空提交（直接点 `Submit`，`submitToReceiptMs = 82–122 ms`，全程未开启麦克风、无 `MediaRecorder` / `audioSession` 切换）：

| 对照组                         | 样本特征               | 目标词起播开销（API + S3 + 起播）                | 例句起播开销（API + S3 + 起播）               |
| ------------------------------ | ---------------------- | ------------------------------------------------ | --------------------------------------------- |
| 空提交（无录音、无路由切换）   | idx 91, 95, 101（n=3） | 1,223 / 1,229 / 1,288 ms（中位 **1,229 ms**）    | 1,229 / 1,330 / 1,441 ms（中位 **1,330 ms**） |
| 正常开麦录音提交（热态无抖动） | 全部（n=101）          | min 1,125 ms，P50 **1,337 ms**                   | min 1,157 ms，P50 **1,490 ms**                |
| 首题冷启动                     | idx 1（`23:54:20`）    | **2,529 ms**（比次题 1,245 ms 多 **+1,284 ms**） | 1,470 ms                                      |

- 同时结合代码审查（`src/features/review/ui/speak-prompt.tsx` 与 `speak-recorder.ts`）：松手触发 `finishHold()` 时，在 `POST /api/review/speak` **发出之前**就已关闭 `AudioContext`、停止 `MediaRecorder`、`stopTracks(stream)` 并将 `navigator.audioSession.type` 恢复为 `'playback'`，之后还隔了 P50 911 ms 的 AI 判题时间。且播完目标词、已完全处于 `'playback'` 模式后的例句起播开销（P50 1,490 ms）并不低于目标词（P50 1,337 ms）。
- **结论**：**“录音结束释放麦克风与切回 `'playback'` 音频路由延迟”被排除为主导瓶颈**（常态差异 < ~100 ms）。

## 4. 分段拆解：1,337 ms 起播开销 + MP3 自身静音的构成（脚本：`measure-audio-and-browser.ts`、`measure-breakdown.ts`）

### 4.1 `POST /api/media/playback` 接口耗时（热态约 150–260 ms，冷启动可达 1.2–1.7 s）

- 本机（同在 `yul1` 区域）直测 `https://vexto-staging.vercel.app`：
  - `GET /api/health`（无 Clerk、无 DB，经 `yul1::cle1`）：热态 **67–77 ms**（较高负载/冷连接 210–234 ms）；
  - `POST /api/media/playback`（边缘 Clerk 中间件首包）：冷启动 **335–1,738 ms**，热态 **70–90 ms**（高抖动时 221–483 ms）；
  - 接口内有 **3 次串行 SQL 查询**（`members` → `vocabulary_cards`/`vocabulary_examples` → `audio_assets`）+ 本地 S3 预签名（1.3–2.5 ms）。参考线上空 Speak 提交（含 Clerk 鉴权 + 6 条 SQL 事务，全程仅 **82–122 ms**），`cle1 → us-east-2` 的 3 次串行查询 + 预签名在热态下约 **50–90 ms**；叠加边缘往返，热态 `POST /api/media/playback` 总耗时约 **150–260 ms**。

### 4.2 Neon S3 对象存储拉取 + 浏览器 `<audio>` 管线起播（核心大头：iOS/WebKit 约 900–1,100 ms，桌面 Chromium 约 110–150 ms）

- 本机直拉 Neon S3 预签名 MP3：首次冷 TLS 连接 TTFB **267.5 ms**，热连接 TTFB **85.9–105.6 ms**（全量传输 90.6–172.4 ms）。
- Neon S3 响应头特征：
  - **`Cache-Control`: 缺失（`null`）**（`src/lib/storage/object-storage.ts` 上传时未设 `CacheControl`）；
  - **无 CORS 响应头**（浏览器 `fetch(presignedUrl)` 报 `TypeError: Failed to fetch`，仅 `<audio src>` 非 CORS 媒体加载可用）；
  - `Accept-Ranges: bytes`。
- Playwright 实测真实 Neon S3 预签名 URL 在两种内核上的 `<audio>` 起播耗时（`audio.src = url; await audio.play()` 到 `playing` 事件）：

| 场景                                                         | Chromium（桌面 Chrome/Edge 内核） | WebKit（Safari / iOS Safari 内核） |
| ------------------------------------------------------------ | --------------------------------: | ---------------------------------: |
| `HTMLAudioElement` 首次拉 Neon S3（冷连接）                  |                      547–1,073 ms |                   **899–1,040 ms** |
| `HTMLAudioElement` 再次拉 Neon S3（热连接）                  |                    **107–146 ms** |                   **864–1,036 ms** |
| `HTMLAudioElement` 重播同一个预签名 URL                      |     **56 ms**（命中缓存，0 请求） |   **974 ms**（无缓存，重新初始化） |
| `HTMLAudioElement` 提前 `preload="auto"` 后 `play()`         |      **1 ms**（预加载耗时 51 ms） |      **4 ms**（预加载耗时 431 ms） |
| `HTMLAudioElement` 拉本机 `127.0.0.1` MP3（热）              |                             31 ms |                     **767–803 ms** |
| Web Audio API（`fetch` + `decodeAudioData` + `start`，本机） |              11 ms（解码仅 6 ms） |    （受限：需 S3 CORS 与真机验证） |

- **关键发现**：在 **WebKit / iOS Safari** 上，每次给单例 `<audio>` 切换 `src` 并直接 `play()` 都会触发 ~800–1,040 ms 的媒体管线重建与 Range 探测/缓冲开销（而桌面 Chromium 热态仅 ~107–146 ms）；但若提前用 `<audio preload="auto">` 加载就绪再 `play()`，WebKit 也能瞬间 **4 ms** 起播！

### 4.3 新发现的重要次要因子：Supertonic-3 MP3 内置前导与尾随静音

用 `ffmpeg` 解码 staging S3 中 10 个真实词条 MP3 与 10 个真实例句 MP3（10 ms 窗口，-40 dBFS 门限）：

| 类型（n=10） | 平均总时长 |   **前导静音（开口前）** | 有效语音时长 |   **尾随静音（说完后）** |
| ------------ | ---------: | -----------------------: | -----------: | -----------------------: |
| 词条 MP3     |   1,834 ms | **337 ms**（270–450 ms） |     1,066 ms | **431 ms**（299–644 ms） |
| 例句 MP3     |   5,985 ms | **552 ms**（430–680 ms） |     4,783 ms | **650 ms**（568–705 ms） |

### 4.4 端到端体感静默账单汇总（精确复现 1–3 秒体感）

**1. 结果行出现 → 听到目标词第一个音节**：

| 分段                                     | iPhone Safari（热态 P50） | iPhone Safari（冷启动/弱网 P90） | 桌面 Chrome（热态估算） |
| ---------------------------------------- | ------------------------: | -------------------------------: | ----------------------: |
| 1. 串行 `POST /api/media/playback`（词） |                   ~200 ms |                    ~800–1,400 ms |             ~180–250 ms |
| 2. S3 拉取 + 浏览器 `<audio>` 管线起播   |                 ~1,140 ms |                  ~1,500–2,000 ms |             ~110–150 ms |
| 3. Supertonic-3 词条 MP3 内置前导静音    |                   ~340 ms |                          ~340 ms |                 ~340 ms |
| **合计（看到结果 → 听见词音）**          |               **~1.68 s** |                   **~2.6–3.7 s** |        **~0.63–0.74 s** |

**2. 目标词说完 → 听到例句第一个音节**（未先手动播放例句时）：

| 分段                                           | iPhone Safari（热态 P50） | 桌面 Chrome（热态估算） |
| ---------------------------------------------- | ------------------------: | ----------------------: |
| 1. 目标词 MP3 内置尾随静音                     |                   ~430 ms |                 ~430 ms |
| 2. 代码固定间隔（`REVIEW_AUTO_STEP_DELAY_MS`） |                    300 ms |                  300 ms |
| 3. 串行 `POST /api/media/playback`（例句）     |                   ~200 ms |             ~180–250 ms |
| 4. S3 拉取 + `<audio>` 管线起播                |                 ~1,290 ms |             ~130–180 ms |
| 5. Supertonic-3 例句 MP3 内置前导静音          |                   ~550 ms |                 ~550 ms |
| **合计（词尾音 → 听见例句首音）**              |               **~2.77 s** |        **~1.59–1.71 s** |

## 5. Speak vs Spell & 手机 vs 电脑对比结论

- **代码路径完全一致**：Speak 与 Spell 判题后共用同一套 `startReviewAutoAdvance` 串行瀑布，都不在答题前缓存 `card-word` 地址；因此通用网络与 `<audio>` 串行瀑布同时影响 Speak 与 Spell。
- **体感差异来源**：
  1. **设备内核差异是最大放大器**：iPhone Safari（WebKit）单次 `<audio>` 切 `src` 起播比桌面 Chromium 慢 **~800–950 ms**；
  2. **前序等待叠加**：Speak 在结果出现前已有 0.6–3.1 s 的 OpenAI 转写/同音词判定等待，再叠加 ~1.7–2.9 s 的静默，体感远比 Spell（本地判题 ~100 ms + 电脑端 ~0.65 s）更拖沓；
  3. **手机移动网络波动**：移动端偶发 RTT 抖动（实测 `receiptToWordReqMs` 从 100 ms 飙升到 300–1,244 ms）会同时放大 `playback` 接口与 S3 多轮 Range 请求，把单段延迟推高到 3–5 s。

## 6. 后续可执行优化建议（按投入产出比排序）

1. **【P0 · 高收益低风险】判题响应顺带下发已就绪的目标词 + 例句预签名 URL**
   - `POST /api/review/speak` 与 `POST /api/review/submit` 在判题返回 `correct`/`incorrect` 时（此时答案已公开，零泄题风险），顺便查询该词条与例句的 `ready` 音频并本地预签名（+1 次 SQL ~20 ms + 本地签名 ~2 ms），直接随响应返回（未 `ready` 时省略，前端回退走现有 `POST /api/media/playback`）。
   - **收益**：彻底消除目标词和例句两次串行 API 往返（热态省 **~200 ms × 2**，冷启动/弱网省 **~800–1,400 ms**），并为前端立刻并发预加载提供 URL。
2. **【P0 · 消灭例句 1.3 s 等待】双 `<audio>` 槽位预加载例句 + S3 `preconnect` + 对象 `Cache-Control`**
   - 在提交/松手手势内同步解锁 2 个 `<audio>` 槽位；判题返回拿到 `word` 与 `example` URL 后，槽位 1 播目标词的同时，槽位 2 立即 `preload="auto"` 拉取并解码例句，词播完后直接 `play()`（WebKit 实测起播 **4 ms**、Chromium **1 ms**）。
   - 复习页挂载时对 Neon S3 域名做 `<link rel="preconnect">`，减少首题 TLS 握手；后续 `putObject` 上传 `speech/<uuid>.mp3` 时附带 `Cache-Control: public, max-age=31536000, immutable`（对象键为不可变 UUID）。
   - **收益**：词说完到例句开口从 **~2.77 s 骤降至 ~0.35–0.9 s**（结合优化 3 可至 **~0.35 s**）。
3. **【P1 · 净省 ~300 ms 词前 + ~900 ms 词间静默】裁剪 Supertonic-3 合成 PCM 首尾冗余静音**
   - 在 `src/features/speech/domain/pcm.ts` 对合成后的单段 PCM 裁剪首尾静音（保留 ~30–50 ms 保护余量避免切辅音），并可对存量词卡音频（共 2,432 条、39 MB）通过离线脚本重生成。
   - **收益**：词前直接再减 **~290 ms**，词与例句间再减 **~880 ms**，且对全站查词、生词本、Speak、Spell 均生效。
4. **【P2 · 如需把 iOS 目标词首播压至 0.4 s 内再评估】Web Audio API（`fetch` + `AudioContext.decodeAudioData`）**
   - WebKit 下 `HTMLAudioElement` 换 `src` 固有 ~800–1,000 ms 起播耗时，优化 1+2+3 后 iPhone 目标词首播预计从 **~1.7–2.9 s 降至 ~0.9–1.1 s**（桌面 Chrome 至 **~0.2 s**），例句间隔降至 **~0.35 s**。
   - 若实测后仍想把 iPhone 目标词首播压到 **~0.25–0.4 s**，可单开小 spike 验证：给 Neon Object Storage 开启 S3 CORS + iOS Safari 真机验证 `fetch` + `AudioContext.decodeAudioData` 在静音键与 `audioSession.type = 'playback'` 下的音量与稳定性。
5. **【P2 · 顺手优化】合并 `POST /api/media/playback` 内 3 次串行 SQL**
   - 改善查词、生词本和手动点 `Play example` 时的接口耗时（减少 1–2 次 Vercel→Neon 往返）。
