# 接口

这份文件写系统提供和调用的接口：Web 应用的 HTTP 接口、朗读服务 `vexto-tts`，以及收集任务怎样启动。规则的来龙去脉见 `rules.md`，表结构见 `data.md`，错误在界面上的显示见 `screens.md`。

## 健康检查

说明应用正在运行，供冒烟测试和人工检查使用。它不检查数据库等依赖。

| 项         | 内容                                               |
| ---------- | -------------------------------------------------- |
| 方法和路径 | `GET /api/health`                                  |
| 权限       | 公开，不需要登录，不检查成员和条款                 |
| 缓存       | 响应头 `Cache-Control: no-store`                   |
| 其他方法   | `HEAD` 和 `GET` 相同，但没有正文；其他方法返回 405 |

成功时的响应：

```http
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: no-store

{"status":"ok","service":"vexto"}
```

## Web 应用接口的共同约定

### 请求和响应

- 路径都在 `/api/` 下；响应都是 JSON，除 `POST /api/review/speak` 接收 `multipart/form-data` 外，请求正文都是 JSON；输入用 Zod 校验，多余的字段算无效输入。响应都带 `Cache-Control: no-store`。
- 时间是 ISO 8601 的 UTC 时间。文字位置是 UTF-16 的左闭右开区间 `[start, end)`。
- 资源 ID 都是 UUID。路径里的 ID 不是 UUID 时返回 404 `NOT_FOUND`，和资源不存在一样；请求正文或表单里的 ID 不是 UUID 时返回 422。
- 成功的状态：读取和更新 200，新建 201，删除 204（没有正文）。成功的正文是 `{ "data": ..., "meta": ... }`，`meta` 只在列表里出现：`{ "nextCursor": "...", "totalCount": 23 }`，`nextCursor` 为空表示已经到底。
- 列表用不透明的游标分批，每批固定 20 条，不能改。

### 身份和条款

除了健康检查，每个请求按顺序检查：Clerk 会话（没有时 401 `UNAUTHENTICATED`）、`members` 里是 `active` 成员（不是时 403 `NOT_A_MEMBER`）、确认过当前版本的条款（没有时 403 `TERMS_REQUIRED`；`GET /api/me` 和 `POST /api/terms/acceptance` 不检查这一项）。页面里登录页和 `/license` 同样公开。绑定 Clerk 用户的规则见 `rules.md`。

### 写操作的 operationId

这些写操作在请求里带客户端生成的 `operationId`（UUID），`DELETE` 也放在正文里：发起查词、两种刷新例句、刷新句子语法分析、保存、替换、删除、批量删除、提交答案（含 Speak 语音提交）。同一个 `operationId` 和同样的请求再来一次，返回第一次的状态和正文；请求不同返回 409 `OPERATION_MISMATCH`。Speak 判为 `invalid` 时不写回执。回执保留 24 小时，规则见 `rules.md`。没有查询操作状态的接口。

记录访问、确认条款和首次获取句子语法分析本身可以重复（首次语法分析按文章句子全站缓存去重），不带 `operationId`。

### 错误

失败时的正文只有一种形式：

```json
{
  "error": {
    "code": "DUPLICATE_WORD",
    "message": "This word is already saved.",
    "retryable": false,
    "requestId": "req_01J…",
    "details": {}
  }
}
```

- `code` 是下表的英文代码，客户端只按它区分；`message` 是给开发者看的英文，不含调用栈、密钥和模型的原始输出，界面不显示它。
- `retryable` 说明原样重发（同一个 `operationId`）有没有可能成功。
- `requestId` 和日志里的请求对应。
- `details` 只在下表写了的代码里出现。

| 状态 | 代码                 | 什么时候                                                                                                               | `retryable` |
| ---- | -------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------- |
| 401  | `UNAUTHENTICATED`    | 没登录或会话过期                                                                                                       | 否          |
| 403  | `NOT_A_MEMBER`       | 不在名单里或已被取消                                                                                                   | 否          |
| 403  | `TERMS_REQUIRED`     | 没确认当前版本的条款                                                                                                   | 否          |
| 404  | `NOT_FOUND`          | 资源不存在、不属于当前用户，或文章还没准备好、已被淘汰                                                                 | 否          |
| 409  | `CONFLICT`           | 资源在别处被改动或删除、复习题还没到期或已完成、确认的条款版本不是当前版本                                             | 否          |
| 409  | `OPERATION_MISMATCH` | 同一个 `operationId` 对应了不同的请求                                                                                  | 否          |
| 409  | `DUPLICATE_WORD`     | 保存时已有同一个意思的词卡；`details.savedCard` 是 `{ id, lemma, pos, meaningZh, examples, updatedAt }`                | 否          |
| 409  | `SELECTION_CHANGED`  | 批量删除时所选的词有的已经不存在；`details.missingIds` 列出它们                                                        | 否          |
| 422  | `INVALID_INPUT`      | 输入格式或含义无效，例如参数不在取值范围、选区为空或超过 8 个词或 80 个字符、已上传的录音为空/超 1 MB/不在 MIME 白名单 | 否          |
| 422  | `HIDDEN_RANGE`       | 查词的选区和 Spell 或 Speak 题挖空的目标词重叠                                                                         | 否          |
| 500  | `INTERNAL`           | 没有预料到的错误                                                                                                       | 是          |
| 503  | `UNAVAILABLE`        | AI、语音转写、朗读服务或对象存储不可用、超时，或 AI 的输出重做后仍不合格                                               | 是          |

下面每个接口的“错误”一栏只列 401、403 以外的代码；500 每个接口都可能有。

## 账号和条款

### 读取自己的资料

| 项   | 内容                                                                                          |
| ---- | --------------------------------------------------------------------------------------------- |
| 路径 | `GET /api/me`                                                                                 |
| 权限 | 有效成员；不要求确认过条款                                                                    |
| 响应 | 200 `{ email, terms: { currentVersion, acceptedVersion, acceptedAt } }`；没确认过时后两项为空 |

客户端用它决定显示条款页还是应用；姓名首字母由客户端从 Clerk 的用户资料算出。

### 确认条款

| 项   | 内容                                                                          |
| ---- | ----------------------------------------------------------------------------- |
| 路径 | `POST /api/terms/acceptance`                                                  |
| 权限 | 有效成员；不要求确认过条款                                                    |
| 请求 | `{ version }`，用户看到的条款版本                                             |
| 响应 | 200 `{ acceptedVersion, acceptedAt }`；已经确认过这个版本时返回原来的确认时间 |
| 错误 | 409 `CONFLICT`（不是当前版本）、422                                           |

## 文章

订阅源和分类的名称、标记、颜色、署名文字和许可证都在客户端打包的同一份配置里，接口只返回它们的键。

### 文章列表

| 项   | 内容                                                                                                                                                                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `GET /api/articles`                                                                                                                                                                                         |
| 参数 | `q`（不超过 200 字符）；`feed`（可重复，订阅源的键）；`category`（可重复，分类的键）；`sort`：`collected`（默认）、`visited`、`article`、`source`、`category`；`direction`：`asc`、`desc`（默认）；`cursor` |
| 响应 | 200，`data` 每篇 `{ id, title, excerpt, feedKey, categoryKey, collectedAt, lastVisitedAt }`，`excerpt` 是正文第一句，没访问过时 `lastVisitedAt` 为空；`meta` 有 `nextCursor`、`totalCount`                  |
| 错误 | 422（参数无效：不认识的参数名；`q`、`sort`、`direction`、`cursor` 给了不止一次；不认识的订阅源或分类的键；`q` 超过 200 字符或含 NUL 字符；游标不是这个查询发出的）                                          |

只返回 `ready` 的文章。排序、搜索和筛选的规则见 `rules.md`。

### 当前查询的全部文章 ID

连续播放用。客户端点 Play all 或某篇的播放键时请求一次，把有序的 ID 列表当作播放队列。

| 项   | 内容                                                                    |
| ---- | ----------------------------------------------------------------------- |
| 路径 | `GET /api/articles/ids`                                                 |
| 参数 | 和文章列表相同的 `q`、`feed`、`category`、`sort`、`direction`，没有游标 |
| 响应 | 200 `{ ids }`，按当前排序的全部符合条件的文章 ID                        |
| 错误 | 422                                                                     |

### 一篇文章

| 项   | 内容                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `GET /api/articles/:id`                                                                                                                                                                                                               |
| 响应 | 200 `{ id, title, feedKey, categoryKey, author, sourceUrl, collectedAt, durationMs, sentences }`；`sourceUrl` 为 `string \| null`（本机导入文章无原文地址时为空）；`sentences` 每项 `{ index, paragraphIndex, text, startMs, endMs }` |
| 错误 | 404                                                                                                                                                                                                                                   |

字数由客户端按句子计算，时长用 `durationMs`。

### 记录访问

| 项   | 内容                            |
| ---- | ------------------------------- |
| 路径 | `PUT /api/articles/:id/visit`   |
| 请求 | 没有正文                        |
| 响应 | 200 `{ lastVisitedAt }`         |
| 错误 | 404（文章不存在时不建访问记录） |

进入阅读页时调用；失败时界面不提示。

## 音频

### 取得播放地址

| 项   | 内容                                                                                    |
| ---- | --------------------------------------------------------------------------------------- |
| 路径 | `POST /api/media/playback`                                                              |
| 请求 | 一个定位，只用 ID，不接受任意文字；种类和字段见下表                                     |
| 响应 | 200 `{ url, expiresAt, durationMs }`；`url` 是 10 分钟有效的预签名地址，支持 Range 请求 |
| 错误 | 404、422、503 `UNAVAILABLE`（朗读服务或存储不可用、超时，或者音频在合成期间被淘汰）     |

| `kind`           | 其他字段                | 播放什么                              |
| ---------------- | ----------------------- | ------------------------------------- |
| `article`        | `articleId`             | 整篇文章                              |
| `lookup-word`    | `lookupId`              | 查词结果的词条                        |
| `lookup-example` | `lookupId`、`exampleId` | 查词结果的一条例句                    |
| `card-word`      | `cardId`                | 词卡的词条                            |
| `card-example`   | `cardId`、`exampleId`   | 词卡的一条例句，Speak 和 Spell 题也用 |

- 文章音频总是已经存在。
- 单词和例句的音频没有 `ready` 的行时，服务端按 `rules.md` 的步骤建 `pending` 的行、同步调用 `vexto-tts`，记录音频和用量后再返回；客户端在读音按钮上显示转圈。
- 读音的文字是词条或例句的规范文字（规则见 `rules.md`）。规范文字为空或超过 300 字符时不调用朗读服务，按没有预料到的错误返回 500；保存下来的词条和例句不会这么长。
- 返回的地址只含由音频 ID 组成的对象键，不透露文字。
- 单词和例句的预签名地址由客户端按播放定位短期缓存最多 5 分钟（并结合 `expiresAt` 保留安全余量），来源包括本接口返回以及 Speak/Spell 判题响应附带的 `audio` 字段；有效期内重复点播或判题后自动连播直接复用、不重复请求本接口；请求或播放失败时清除对应缓存，退出登录时清空全部缓存，过期时客户端重新请求。

## 查词

### 发起查词

| 项   | 内容                                                                                                                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `POST /api/lookups`                                                                                                                                                                                                                |
| 请求 | `{ operationId, context, selection: { start, end } }`；`context` 是上下文的定位，见下表；`selection` 是在上下文文字里的位置                                                                                                        |
| 响应 | 新查的 201，命中缓存的 200；正文 `{ id, selectedText, lemma, pos, meaningZh, examples, savedCardId }`，`examples` 按位置排，每项 `{ id, position, text, targetRanges }`；`savedCardId` 是从这个查词结果存下的词卡的 ID，没有时为空 |
| 错误 | 404（上下文不存在）、422 `INVALID_INPUT`、422 `HIDDEN_RANGE`、503 `UNAVAILABLE`                                                                                                                                                    |

| `context.kind`       | 其他字段                                     | 上下文文字                                                                                                                                                              |
| -------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `article`            | `articleId`、`firstSentence`、`lastSentence` | 选区碰到的相邻几句（最多 8 句），在 `body_text` 里从第一句起点到最后一句终点的那一段                                                                                    |
| `lookup-example`     | `lookupId`、`exampleId`                      | 查词结果的这条例句                                                                                                                                                      |
| `vocabulary-example` | `cardId`、`exampleId`                        | 词卡的这条例句（词卡详情、Translate 题）                                                                                                                                |
| `spell-example`      | `cardId`、`exampleId`                        | 同上，但选区和目标词重叠时返回 `HIDDEN_RANGE`；位置相对于完整例句，由题面的 `segments` 得出                                                                             |
| `speak-example`      | `cardId`、`exampleId`                        | 词卡的这条例句，选区和 Speak 题挖空的目标词重叠时返回 `HIDDEN_RANGE`；位置相对于完整例句，由题面的 `segments` 得出；判题后题面还原为完整例句，改用 `vocabulary-example` |

收到通过成员与条款校验的请求时，服务端异步向 `vexto-tts` 发送 `GET /health` 预热，并在查词结果就绪后于后台非阻塞预合成词条（`lemma`）读音（已有 `ready` 音频时跳过，例句保持按需）；预热或预合成失败只记警告日志，不影响本接口响应。查词规则见 `rules.md`。

### 刷新查词结果的一条例句

| 项   | 内容                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------- |
| 路径 | `POST /api/lookups/:id/examples/:exampleId/refresh`                                             |
| 请求 | `{ operationId }`                                                                               |
| 响应 | 200，新的例句 `{ id, position, text, targetRanges }`，位置和原来的相同                          |
| 错误 | 404（查词结果不存在）、409 `CONFLICT`（这条例句已被换掉）、503（包括重试 2 次仍和已有例句相同） |

## 句子语法分析

### 获取句子语法分析

| 项   | 内容                                                                                                                                                                                                                                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `POST /api/articles/:id/sentences/:index/grammar`                                                                                                                                                                                                                      |
| 请求 | 没有正文                                                                                                                                                                                                                                                               |
| 响应 | 命中全站缓存的 200，新生成的 201；正文 `{ id, chunks, mainVerbs, tree, translationZh }`；`chunks` 与 `mainVerbs` 每项为 `[start, end]`，`tree` 每节点为 `{ role, start, end, noteZh, children }`（`noteZh` 为字符串或空）；位置均相对于该句原文（UTF-16 左闭右开区间） |
| 错误 | 404（文章不存在、不是 `ready`、已被淘汰，或句号不存在）、422 `INVALID_INPUT`（句号不是非负整数）、503 `UNAVAILABLE`（AI 不可用、超时或重做后仍不合格）                                                                                                                 |

### 刷新句子语法分析

| 项   | 内容                                                                                                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh`                                                                                                         |
| 请求 | `{ operationId }`                                                                                                                                                             |
| 响应 | 200，新的语法分析 `{ id, chunks, mainVerbs, tree, translationZh }`（`id` 换为新的 UUID）                                                                                      |
| 错误 | 404（文章不存在、不是 `ready`、已被淘汰，或句号不存在）、409 `CONFLICT`（该句的分析已被他人刷新或已不存在）、409 `OPERATION_MISMATCH`、422 `INVALID_INPUT`、503 `UNAVAILABLE` |

分析卡片内点击或拖选英文词句查词直接复用 `POST /api/lookups`（`context` 为 `{ kind: 'article', articleId, firstSentence: index, lastSentence: index }`，选区按句内 UTF-16 偏移直算），不新增查词上下文类型。语法分析规则见 `rules.md`。

## 生词本

### 词卡列表

| 项   | 内容                                                                                                                                                                                                                                                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `GET /api/vocabulary`                                                                                                                                                                                                                                                                                                               |
| 参数 | `state`：`all`（默认）、`new`、`ongoing`、`archived`；`q`（不超过 100 字符）；`rounds.speak`、`rounds.spell`、`rounds.translate`（可重复，取值 `1`–`7`、`complete`）；`sort`：`word`（默认）、`speakRound`、`speakNext`、`spellRound`、`spellNext`、`translateRound`、`translateNext`；`direction`：`asc`（默认）、`desc`；`cursor` |
| 响应 | 200，`data` 每张 `{ id, lemma, pos, meaningZh, progress }`，`progress` 是 `{ speak, spell, translate }`，每项 `{ round, dueAt }`；`meta` 有 `nextCursor`、`totalCount`                                                                                                                                                              |
| 错误 | 422                                                                                                                                                                                                                                                                                                                                 |

界面上的 `Round <n>` 是 `round + 1`，`round` 为 7 时显示 `Complete`。

### 一张词卡

| 项   | 内容                                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------- |
| 路径 | `GET /api/vocabulary/:id`                                                                                  |
| 响应 | 200，列表里的字段，加上 `updatedAt` 和 `examples`（按位置排，每项 `{ id, position, text, targetRanges }`） |
| 错误 | 404                                                                                                        |

### 保存

| 项   | 内容                                                             |
| ---- | ---------------------------------------------------------------- |
| 路径 | `POST /api/vocabulary`                                           |
| 请求 | `{ operationId, lookupId }`                                      |
| 响应 | 201，新词卡，字段和“一张词卡”相同                                |
| 错误 | 404（查词结果不存在）、409 `DUPLICATE_WORD`、409 `CONFLICT`、503 |

本次实际创建成功（201）后，服务端在返回响应后经 `after()` 后台串行预合成该词卡的词条（`word_tts`）与全部例句（`example_tts`）读音，已有 `ready` 音频时跳过；`operationId` 重放、409 `DUPLICATE_WORD` / `CONFLICT` 或校验失败不触发，预合成失败仅记脱敏警告日志，不影响本接口响应。

### 替换已存的词卡

| 项   | 内容                                                                                     |
| ---- | ---------------------------------------------------------------------------------------- |
| 路径 | `POST /api/vocabulary/:id/replace`                                                       |
| 请求 | `{ operationId, lookupId, updatedAt }`；`updatedAt` 取自 `DUPLICATE_WORD` 的 `savedCard` |
| 响应 | 200，替换后的词卡                                                                        |
| 错误 | 404、409 `CONFLICT`（`updatedAt` 不一致）、422（词条或词性和词卡不同）、503              |

本次实际替换成功（200）后，服务端在返回响应后经 `after()` 后台串行预合成替换后词卡的词条（`word_tts`）与全部新例句（`example_tts`）读音，已有 `ready` 音频时跳过；`operationId` 重放或任意失败响应不触发，预合成失败仅记脱敏警告日志，不影响本接口响应。

### 刷新词卡的一条例句

| 项   | 内容                                                   |
| ---- | ------------------------------------------------------ |
| 路径 | `POST /api/vocabulary/:id/examples/:exampleId/refresh` |
| 请求 | `{ operationId }`                                      |
| 响应 | 200，新的例句 `{ id, position, text, targetRanges }`   |
| 错误 | 404、409 `CONFLICT`、503                               |

本次实际刷新成功（200）后，服务端在返回响应后经 `after()` 后台预合成新例句（`example_tts`）读音，已有 `ready` 音频时跳过；`operationId` 重放或任意失败响应不触发，预合成失败仅记脱敏警告日志，不影响本接口响应。

### 删除一张词卡

| 项   | 内容                         |
| ---- | ---------------------------- |
| 路径 | `DELETE /api/vocabulary/:id` |
| 请求 | `{ operationId }`            |
| 响应 | 204                          |
| 错误 | 404                          |

### 批量删除

| 项   | 内容                                             |
| ---- | ------------------------------------------------ |
| 路径 | `POST /api/vocabulary/bulk-delete`               |
| 请求 | `{ operationId, ids }`，1–100 个不同的词卡 ID    |
| 响应 | 204                                              |
| 错误 | 409 `SELECTION_CHANGED`、422（数目不对或有重复） |

## 复习

### 计数

| 项   | 内容                                                                        |
| ---- | --------------------------------------------------------------------------- |
| 路径 | `GET /api/review/counts`                                                    |
| 响应 | 200 `{ speak: { due, new }, spell: { due, new }, translate: { due, new } }` |

### 下一题

| 项   | 内容                                                                                                                                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 路径 | `GET /api/review/next?mode=speak`、`mode=spell` 或 `mode=translate`                                                                                                                                                                              |
| 响应 | 200 `{ question, nextDueAt }`；有题时 `question` 是题面，`nextDueAt` 为空；没有题时 `question` 为空，`nextDueAt` 是这种模式下一次到期的时间，没有以后到期的题时也为空                                                                            |
| 题面 | Speak：`{ cardId, mode, nextRound, pos, meaningZh, examples }`，`examples` 每项 `{ id, segments }`，格式和挖空规则与 Spell 相同；不含词条、可接受词形、完整例句和音频地址；例句音频按 `card-example` 通过 `POST /api/media/playback` 取得        |
|      | Spell：`{ cardId, mode, nextRound, pos, meaningZh, examples }`，`examples` 每项 `{ id, segments }`，`segments` 是文字段 `{ start, text }`（`start` 是在完整例句里的位置）和挖空 `{ gap: true }` 的序列；不含词条、可接受词形、完整例句和音频地址 |
|      | Translate：`{ cardId, mode, nextRound, lemma, pos, examples, options }`，`examples` 每项 `{ id, text }`，`options` 每项 `{ id, pos, meaningZh }`；不含正确选项                                                                                   |
| 错误 | 422（`mode` 不是 `speak`、`spell` 或 `translate`，或者带了别的参数）                                                                                                                                                                             |

只读，不改任何数据。

### 提交答案（Spell 和 Translate）

| 项   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径 | `POST /api/review/submit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 请求 | `{ operationId, cardId, mode, answer }`；Spell 的 `answer` 是 `{ text }`（0–80 字符，允许为空或全空白，空或全空白直接按答错处理），Translate 的是 `{ optionId }`（UUID 或 `null`；`null` 表示空答案提交，直接按答错处理）                                                                                                                                                                                                                                                                                                                                     |
| 响应 | 200 `{ result, answer, round, dueAt, audio? }`；`result` 是 `correct` 或 `incorrect`；`answer` 是可以公开的正确答案（Spell 是词条，Translate 是正确选项的中文）；`audio` 仅在 `mode: 'spell'` 且词条或至少一条例句已有 `ready` 音频时出现，格式为 `{ word?: { url, expiresAt, durationMs }, examples?: Record<exampleId, { url, expiresAt, durationMs }> }`（与 `POST /api/media/playback` 同一 10 分钟有效期与对象键规则；未 `ready` 的项省略，均未 `ready` 或只读查询/本地签发异常时省略整个 `audio`；`mode: 'translate'` 与任何非 2xx 响应均不含 `audio`） |
| 错误 | 404（词卡不存在或不属于当前用户）、409 `CONFLICT`（还没到期、已完成、被另一台设备先答了，或者非空选项不在这张卡现有的选项里：出题后词卡被替换过）、409 `OPERATION_MISMATCH`、422（正文无效：Spell 答案超过 80 字符或含非法控制字符，`optionId` 既不是 UUID 也不是 `null`，字段多余，或模式和答案对不上）                                                                                                                                                                                                                                                      |

### 提交 Speak 答案

| 项   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 路径 | `POST /api/review/speak`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 请求 | `multipart/form-data`，包含 `operationId`（UUID）、`cardId`（UUID）和可选的 `audio` 字段（不传 `audio` 即空答案提交，直接判错；传入 `audio` 时必须是非空文件，大小不超过 1 MB，主 MIME 类型在 `audio/webm`、`audio/mp4`、`audio/m4a`、`audio/mpeg`、`audio/wav`、`audio/ogg` 白名单内，忽略 `;codecs=...` 参数；不允许额外或重复字段）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 响应 | 200：空答案提交直接返回 `{ result: 'incorrect', answer, examples, round, dueAt, audio? }`（跳过 OpenAI 转写与同音词判定，不产生 AI 用量）；带录音提交判为有效时返回 `{ result: 'correct' \| 'incorrect', answer, examples, round, dueAt, audio? }`（`answer` 是词条，和 Spell 相同；`examples` 是这张词卡按位置排的完整例句 `[{ id, text }]`，供界面把挖空的题面还原；只有 `correct`/`incorrect` 带它，`invalid` 和非 2xx 响应都不带），判为无效录音时返回 `{ result: 'invalid' }`（复习进度不变，不写去重回执，不含 `audio`）；`audio` 仅在 `correct`/`incorrect` 且词条或至少一条例句已有 `ready` 音频时出现，格式为 `{ word?: { url, expiresAt, durationMs }, examples?: Record<exampleId, { url, expiresAt, durationMs }> }`（与 `POST /api/media/playback` 同一 10 分钟有效期与对象键规则；未 `ready` 的项省略，均未 `ready` 或只读查询/本地签发异常时省略整个 `audio`；任何非 2xx 响应均不含 `audio`） |
| 错误 | 404（词卡不存在或不属于当前用户）、409 `CONFLICT`（还没到期、已完成或被另一台设备先答了）、409 `OPERATION_MISMATCH`、422 `INVALID_INPUT`（`operationId`/`cardId` 缺失、字段多余或重复、ID 不是 UUID，或传入 `audio` 时非文件/为空/超过 1 MB/MIME 不在白名单）、503 `UNAVAILABLE`（带录音提交时转写或同音词判定不可用、超时或重做后仍不合格）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

原始录音只在请求内存中流转，判定完成后立即丢弃，不落盘、不入库、不传对象存储。`operation_receipts` 保存 `{ result, answer, round, dueAt, examples }`，不保存临时预签名地址；同一 `operationId` 重放返回首次判题时的 `examples`；重放 `correct`/`incorrect` 响应时，服务端在事务外按当前所属词卡重新查询已 `ready` 音频并现签返回（若词卡已删或音频已被淘汰则省略 `audio`）；此过程绝不创建 `pending` 行、不调用 `vexto-tts`、不写 `usage_records`。

## 朗读服务 vexto-tts

Cloud Run 服务，按需合成单词和例句的读音。只有 Web 应用和部署后的冒烟测试调用。

| 项       | 内容                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径     | `GET /health`（健康检查与查词时的异步预热，实例启动后即在后台加载模型）、`POST /synthesize`（按需合成）                                                                                                                                                                                                                                                                                                    |
| 认证     | Cloud Run 的 IAM 认证，只有 Run Invoker 能调用。Web 应用用 Vercel 的 OIDC 令牌经 Google 身份联合换取身份令牌，放在 `Authorization` 头里                                                                                                                                                                                                                                                                    |
| 请求     | `{ key, text, voice, modelRevision, encodingVersion }`；`key` 是要写的对象键，只接受 `speech/<UUID>.mp3` 和冒烟测试的 `smoke/check.mp3`；`text` 是规范文字（再做一次规范化也不变），1–300 字符                                                                                                                                                                                                             |
| 处理     | 用 F1 合成（模型的字符表里没有的字符去掉），lame 编码成单声道 MP3 32 kbps，ID3 注释写 `AI-generated voice (Supertonic 3)`，写到 Neon 存储桶的 `key`，已有对象时覆盖；写入不可变对象键 `speech/<UUID>.mp3` 时附带对象元数据 `Cache-Control: public, max-age=31536000, immutable`，覆盖写的冒烟对象 `smoke/check.mp3` 不设该缓存头                                                                           |
| 响应     | 200 `{ key, byteSize, durationMs, usage: { cpuMs } }`                                                                                                                                                                                                                                                                                                                                                      |
| 错误     | 正文和 Web 应用的相同：`{ error: { code, message, retryable } }`。400 `INVALID_INPUT`：请求目标读不成路径（`The request target is not a valid path.`，不可重试）；422 `INVALID_INPUT`：对象键不合格、文字不是规范文字或长度不对，或声音、模型版本、编码版本不是服务加载的那一套；500 `INTERNAL`：没有预料到的错误（可以重试）；503 `UNAVAILABLE`：合成或写桶失败。认证失败由 Cloud Run 直接返回 401 或 403 |
| 超时     | Web 应用等 30 秒，足够冷启动（读约 400 MB 的模型，大约十几秒）；超时或返回的内容读不懂时把这次用量记成 `unknown`，对客户端返回 503                                                                                                                                                                                                                                                                         |
| 不做的事 | 不判断要不要合成，不写数据库；对象键、音频行和用量由 Web 应用负责                                                                                                                                                                                                                                                                                                                                          |
| 限量     | `2 vCPU`、`2 GiB` 内存，开启启动 CPU 加速（`--cpu-boost`）；最多 1 个实例，没人用时缩到 0                                                                                                                                                                                                                                                                                                                  |

## 收集任务 vexto-collect

Cloud Run 任务（Job），一次只运行 1 个任务实例，并行度为 1。

| 项     | 内容                                                                                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动   | Cloud Scheduler 任务 `vexto-collect`，表达式 `*/15 * * * *`，时区 UTC，用自己的服务账号启动，不需要共享密钥；开发机上需要时手动运行                                                             |
| 资源   | 2 vCPU、2 GiB 内存；任务超时 60 分钟；失败后 Cloud Run 不自动重跑（最大重试次数 0），由下一次定时执行接着做                                                                                     |
| 参数   | 没有；订阅源配置随镜像发布，朗读模型从 Cloud Storage 挂载，数据库和存储桶的位置和凭据来自环境变量和 Secret Manager                                                                              |
| 处理   | 顺序和规则见 `rules.md` 的“收集流水线”                                                                                                                                                          |
| 输出   | `articles`、`article_sentences`、`seen_items`、`feed_cursors`、`job_leases`、`synthesis_cpu_months`、`audio_assets`、`usage_records` 的行；存储桶里的 MP3；Cloud Logging 的日志（不含文章正文） |
| 退出码 | 0：正常结束，包括没拿到租约、合成预算用完、单篇文章或单个订阅源失败；非 0：这次执行本身失败，例如配置校验不通过、连不上数据库或存储桶、没有预料到的异常                                         |

## 本机导入命令 task import-articles

项目所有者在本机运行，将本地文章批量导入目标环境（`staging` 或 `production`）并完成离线朗读合成。脚本入口在 `scripts/import-articles.ts`，不通过 GitHub Actions 或 Web 接口执行。

| 项       | 内容                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 命令     | `task import-articles -- --input <路径> --target <环境> --source <来源键> [--category <分类键>] [--dry-run] [--lame <路径>]`                                                                                                                                                                                                                                                                                 |
| 参数     | `--input`：必填，本机单个 `.json`/`.md`/`.txt` 文件或目录路径；`--target`：必填，`scripts/neon-targets.json` 中配置的目标名（如 `staging`、`production`）；`--source`：必填，`config/shared.json` 中的来源键（允许静态展示来源）；`--category`：可选，默认取该来源在 `config/shared.json` 的分类键；`--dry-run`：可选，仅校验与去重预检；`--lame`：可选，覆盖本机 `lame` 可执行文件路径（也可设 `LAME_BIN`） |
| 前置依赖 | 本机已通过 `pnpm dlx neonctl@<版本> auth` 登录 Neon；非 `--dry-run` 时已执行 `task model-download`，且具备本机 `lame` 或已构建本机 `vexto-worker:local` Docker 镜像                                                                                                                                                                                                                                          |
| 凭据读取 | 经 `neonctl` 按 `scripts/neon-targets.json` 读取目标数据库连接串与分支对象存储 S3 凭据到进程内存，不写文件、不进命令行、不打印；测试或本地容器运行支持通过显式依赖注入覆盖                                                                                                                                                                                                                                   |
| 写入     | `audio_assets`（`ready`）、`articles`（`state = 'ready'`、`origin = 'import'`）、`article_sentences`（含时间轴）以及目标对象存储的 `articles/<音频 ID>.mp3`（携带 `Cache-Control: public, max-age=31536000, immutable`）；不写 `seen_items`、`feed_cursors`、`job_leases`、`synthesis_cpu_months` 和 `usage_records`                                                                                         |
| 退出码   | `0`：全部条目成功导入或按正文哈希去重跳过（含 `--dry-run` 无错误）；非 `0`：参数/配置/前置条件/凭据错误，或批量中存在校验不合格或合成/上传/写库失败的条目                                                                                                                                                                                                                                                    |

终端输出示例（仅显示文件名或序号、状态与计数，绝不打印文章正文或密钥）：

```text
$ task import-articles -- --input /path/to/articles --target staging --source curated-essays
Resolved target staging via Neon CLI (database + storage).
Loaded Supertonic 3 model from .models/supertonic-3/aafc6e32416a594460b32413efc49d7fe4ce6d46.
MP3 encoder: docker (vexto-worker:local).
[1/3] 01-essay.md -> imported (842 words, 34 sentences, 318.4s audio)
[2/3] 02-essay.md -> skipped (duplicate body_hash)
[3/3] 03-long-essay.md -> imported (1240 words, 48 sentences, 471.2s audio)
Summary: total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0
```

## 本机导入词卡命令 task import-vocabulary

项目所有者在本机运行，将本地整理好的结构化 JSON 词卡批量导入指定成员在目标环境（`staging` 或 `production`）的生词本。脚本入口在 `scripts/import-vocabulary.ts`，不通过 GitHub Actions 或 Web 接口执行。

| 项       | 内容                                                                                                                                                                                                                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令     | `task import-vocabulary -- --input <路径> --target <环境> --email <邮箱> [--skip-modes <模式列表>] [--dry-run]`                                                                                                                                                                                                                                                             |
| 参数     | `--input`：必填，本机单个 `.json` 文件或包含 `.json` 文件的目录路径；`--target`：必填，`scripts/neon-targets.json` 中配置的目标名（如 `staging`、`production`）；`--email`：必填，目标成员登录邮箱（不区分大小写，必须是 `active` 成员）；`--skip-modes`：可选，逗号分隔的跳过模式（`speak`、`spell`、`translate`，不能跳过全部 3 种）；`--dry-run`：可选，仅校验与去重预检 |
| 前置依赖 | 本机已通过 `pnpm dlx neonctl@<版本> auth` 登录 Neon；不需要对象存储凭据、本机朗读模型或 OpenAI 密钥                                                                                                                                                                                                                                                                         |
| 凭据读取 | 经 `neonctl` 按 `scripts/neon-targets.json` 仅读取目标数据库连接串到进程内存，不写文件、不进命令行、不打印；测试支持显式注入数据库连接                                                                                                                                                                                                                                      |
| 写入     | `vocabulary_cards`（`source_lookup_entry_id = null`）、`vocabulary_examples`、三行 `review_progress`（跳过模式 `round = 7, due_at = null`，其余 `round = 0, due_at = null`），以及未跳过 `translate` 时的 `translation_sets`；不写 `lookup_entries`、`operation_receipts`、`usage_records` 与 `audio_assets`                                                                |
| 退出码   | `0`：全部条目成功导入或幂等跳过（含 `--dry-run` 无错误）；非 `0`：参数、文件读取、成员不存在/非活跃、数据库连接错误，或批量中存在校验不合格或写入失败的条目                                                                                                                                                                                                                 |

输入 JSON 条目结构（单文件可为单个对象或对象数组）：

```json
{
  "lemma": "take into account",
  "pos": "phrase",
  "meaningZh": "考虑到；顾及",
  "acceptedForms": [
    "take into account",
    "takes into account",
    "took into account",
    "taken into account",
    "taking into account"
  ],
  "examples": [
    "Planners must take into account local traffic patterns before expanding the highway."
  ],
  "distractors": ["无视", "推迟决定", "提出异议"]
}
```

注：指定跳过 `translate`（如 `--skip-modes translate`）时，`distractors` 可省略且不写入 `translation_sets`。

终端输出示例（仅显示条目序号、来源文件名/索引、状态、例句数、错误类别码与汇总计数，绝不打印词条、释义、例句正文、成员邮箱或数据库连接串）：

```text
$ task import-vocabulary -- --input /path/to/cards.json --target staging --email user@example.com --skip-modes translate
Resolved target staging via Neon CLI (database).
Verified active member in target database.
[1/3] item #1 -> imported (2 examples, skipped modes: translate)
[2/3] item #2 -> skipped (duplicate card)
[3/3] item #3 -> imported (1 example, skipped modes: translate)
Summary: total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0
```

## 本机词卡读音预生成命令 task pregenerate-vocabulary-audio

项目所有者在本机运行，为目标环境（`staging` 或 `production`）中全部成员的所有词卡（含已归档）离线预生成缺失的词条与例句读音并上传至对象存储。脚本入口在 `scripts/pregenerate-vocabulary-audio.ts`，不通过 GitHub Actions 或 Web 接口执行。

| 项       | 内容                                                                                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令     | `task pregenerate-vocabulary-audio -- --target <环境> [--dry-run] [--lame <路径>]`                                                                                                                                                       |
| 参数     | `--target`：必填，`scripts/neon-targets.json` 中配置的目标名（如 `staging`、`production`）；`--dry-run`：可选，仅查库去重并统计待补齐与已跳过数量；`--lame`：可选，覆盖本机 `lame` 可执行文件路径（也可设 `LAME_BIN`）                   |
| 前置依赖 | 本机已通过 `pnpm dlx neonctl@<版本> auth` 登录 Neon；非 `--dry-run` 时已执行 `task model-download`，且具备本机 `lame` 或已构建本机 `vexto-worker:local` Docker 镜像                                                                      |
| 凭据读取 | 经 `neonctl` 按 `scripts/neon-targets.json` 读取目标数据库连接串到进程内存（非 `--dry-run` 时同时读取目标分支对象存储 S3 凭据），不写文件、不进命令行、不打印；测试支持显式注入依赖                                                      |
| 写入     | 仅对缺失读音的唯一规范文本写入 `audio_assets`（`ready`）及目标对象存储的 `speech/<音频 ID>.mp3`（携带 `Cache-Control: public, max-age=31536000, immutable`）；不写 `usage_records`、`job_leases`、`synthesis_cpu_months`，不触发存储淘汰 |
| 退出码   | `0`：全部唯一文本均已合成或已有 `ready` 跳过（含 `--dry-run` 无错误且 `skipped_invalid = 0`）；非 `0`：参数/配置/前置条件/凭据/数据库错误，或存在 `failed > 0` 或 `skipped_invalid > 0`                                                  |

终端输出示例（仅显示目标名、序号、状态、音频时长、错误类别码与汇总计数，绝不打印词条、例句正文、成员邮箱或凭据）：

```text
$ task pregenerate-vocabulary-audio -- --target staging --dry-run
Resolved target staging via Neon CLI (database, dry-run).
Scanned vocabulary audio candidates: total=120 missing=45 skipped_ready=75 skipped_invalid=0
Summary: total=120 synthesized=0 missing=45 skipped_ready=75 skipped_invalid=0 failed=0

$ task pregenerate-vocabulary-audio -- --target staging
Resolved target staging via Neon CLI (database + storage).
MP3 encoder: docker (vexto-worker:local).
Loaded Supertonic 3 model from .models/supertonic-3/aafc6e32416a594460b32413efc49d7fe4ce6d46.
[1/45] audio #1 -> synthesized (1.2s audio)
[2/45] audio #2 -> synthesized (3.8s audio)
...
Summary: total=120 synthesized=45 missing=0 skipped_ready=75 skipped_invalid=0 failed=0
```

Last changed: #81 (2026-12-19)
