# AI 作业导入模块

- 模块 ID：`builtin.ai.assignment-import`
- 能力：`assignment.extract`
- 当前版本：`0.6.0`

该模块从课程公告文字和用户主动选择的附件中生成一项或多项作业草稿。识别结果必须先进入审核 UI，用户确认后才通过核心批量保存接口写入数据库。模块本身不直接创建作业，也不移动附件。

Google Drive 关联仅保存元数据和外部链接，不作为 AI 识别附件；前后端都会拒绝读取其内容。

外部模块协议和 `assignment.extract` 公共契约见项目根目录 [MODULES.md](../../MODULES.md)。本文只介绍这个内置实现。

AI 识别相对日期时默认使用 `Asia/Shanghai`。确认创建后，可在作业编辑器调整截止时区。

## 1. 目录结构

```text
assignment-import/
├── module.json                 内置模块描述符
├── backend.rs                  Rust 能力、配置、凭据、提示词和 HTTP 适配
├── provider-presets.json       设置预设、模型示例、说明和官方文档
├── providers.ts                浏览器与 Worker 共用的服务商类型校验
├── prompts/
│   ├── assignment_system.txt  系统规则
│   ├── assignment_user.txt    用户消息模板
│   └── legacy/                用于安全迁移旧默认提示词
└── frontend/
    ├── index.tsx               AppModule 入口
    ├── Dialogs.tsx             分步骤输入与审核浮层
    ├── importFlow.css          导入流程样式
    ├── SettingsCard.tsx        模块开关、服务商与路由设置
    ├── service.ts              模块前端服务
    ├── types.ts                配置与草稿类型
    └── styles.css              模块样式
```

构建时：

- `src/moduleRegistry.ts` 自动发现 `frontend/index.tsx`；
- `src-tauri/src/modules.rs` 通过 `#[path]` 编译 `backend.rs`；
- `src-tauri/src/lib.rs` 注册模块专用配置命令；
- `module.json` 被 `include_str!` 读取，用来生成后端描述符。

因此修改内置模块源码后必须重新构建应用，不能像外部 EXE 模块一样热安装。

## 2. 前端集成

macOS 桌面可从顶部工具栏的「作业工具」菜单打开「AI 导入」。

`frontend/index.tsx` 导出一个 `AppModule`：

- `Action`：在作业页头显示“AI 导入”操作；
- `Overlay`：先收集文字/附件，再运行识别；审核页按项展示摘要，可展开编辑字段与查看原文依据，确认后保存；
- `SettingsCard`：显示开关、服务商、模型路由和提示词目录。

入口是否可见同时取决于：

1. `moduleRegistry` 是否在构建时发现该模块；
2. 后端 `list_modules` 是否返回相同 ID；
3. `module_states` 中该模块是否启用。

关闭模块只隐藏入口并阻止能力调用，不删除服务商、路由、提示词或历史作业。

## 3. 能力接口

调用：

```ts
service.invokeModule<AiResult>(
  'builtin.ai.assignment-import',
  'assignment.extract',
  {
    text: '课程公告原文',
    paths: ['D:\\course\\notice.pdf'],
  },
)
```

输入：

```ts
interface AiRequest {
  text: string
  paths: string[]
}
```

返回：

```ts
interface AiResult {
  assignments: Array<{
    course_name: string
    course_id: string
    title: string
    description: string
    due_at: string | null
    submission_label: string
    submission_url: string
    submission_notes: string
    evidence: string
  }>
}
```

后端只允许能力名 `assignment.extract`。文字和文件不能同时为空。

## 4. 识别流程

```mermaid
sequenceDiagram
    participant UI as 模块 UI
    participant B as backend.rs
    participant K as 系统原生凭据存储（Windows Credential Manager、macOS Keychain、Linux Secret Service）
    participant P as 提示词目录
    participant M as 模型 API
    participant C as 核心保存接口
    UI->>B: text + paths
    B->>B: 读取服务商与课程列表
    B->>B: 校验模型/文件能力
    B->>K: 读取 API Key
    B->>P: 读取 system/user 提示词
    B->>M: HTTPS 请求
    M-->>B: JSON 或含 JSON 的文本
    B->>B: 解析、过滤、校验 DDL、匹配课程
    B-->>UI: AiResult
    UI->>UI: 用户编辑、删除、选择课程
    UI->>C: save_assignments_batch
```

### 4.1 课程匹配

发送给模型的课程列表只包含课程名和课程代码。模型返回后，后端执行不区分大小写的精确匹配：

- `course_name` 唯一匹配课程名或非空代码时，写入内部 `course_id`；
- 没有匹配或出现多个匹配时，`course_id` 留空；
- UI 要求用户在保存前解决未匹配课程。

### 4.2 输出清理

后端按 JSON 语法读取一个完整结果，允许外围代码块和前后说明文字，也兼容直接返回作业数组或单个作业对象；不会从截断的外层结果中捞取内层草稿。随后：

- 统一转换为 `AiResult`；缺失或为 `null` 的字符串字段归一为空字符串，其他错误类型明确指出作业序号和字段名；
- 删除标题为空的草稿；
- 若最终没有草稿，返回错误；
- `due_at` 必须严格符合 `%Y-%m-%dT%H:%M:%S`，否则改为 `null`；
- 未知课程不自动猜测 ID。

模型输出达到长度上限、拒答、内容拦截、空响应与 JSON 语法错误分别提示原因；错误提示不附带模型原文。独立思考字段、Gemini 的 `thought` 分段及兼容接口开头的完整 `<think>...</think>` 不作为作业数据解析。

保存前 UI 仍允许用户修改所有业务字段。审核时可返回来源，原审核修改会保留；如果来源文字、附件、平台或识别模块发生变化，须恢复原来源或重新识别，不能把旧结果按新来源创建。识别期间可以关闭导入窗口：网页会中止后续附件处理和等待中的请求，桌面已发出的请求无法撤回；已发送的请求仍可能在服务端处理，迟到的结果不会打开审核页。创建保存期间须等待操作结束，避免重复提交。

## 5. 服务商配置

### 5.1 数据存储

SQLite 表：

```text
assignment_import_providers
├── id
├── name
├── kind
├── base_url
└── model

assignment_import_settings
├── key
└── value
```

设置键包括：

- `assignment_provider_id`：作业识别的首选服务商；
- `assignment_fallback_provider_ids`：按优先级排列的备用服务商 ID，仅记录在路由中的服务商。和首选合计最多 5 个；
- `material_provider_id`：为未来教材内容匹配预留，当前不发起调用。

API Key 不在这两个表中。它使用 `keyring` 写入 系统原生凭据存储（Windows Credential Manager、macOS Keychain、Linux Secret Service）：

- service：`app.homeworkbook.local.ai-provider-v1`；
- username/account：服务商 UUID。

桌面导入窗口和内嵌设置共用当前调用方式的配置。切换后，旧请求结果会被忽略，提交识别前再次校验调用方式。读取本机配置时，先释放数据库锁，再在后台检查系统凭据。

`get_config` 的 `has_key` 表示当前类型和规范化 API Base URL 已有匹配凭据。只改名称或模型可以保留密钥。首次使用、换地址或协议，以及从旧的未绑定凭据升级时，请在对应设备或网页上重新填写密钥。可先保存配置再填写密钥，未匹配凭据的配置无法识别。导入中的“模型设置”保留本次输入，完成配置后可继续。

在「作业识别调用顺序」中添加服务商、移动顺序或移除，列表第一项为首选。旧单服务商配置继续使用原首选。识别开始前会列出本次可能尝试的服务商。备用服务商需有当前端的匹配凭据，并支持本次附件。回退会把同一份已选内容发送给下一家，可能产生额外用量。

服务商请求失败、超时或结果无法解析时，按已授权顺序尝试下一家。输入异常、取消、可识别的内容拦截或有效的空识别结果会结束本次识别。成功后显示实际返回结果的服务商，再由用户审核草稿。本次识别的总时间预算由候选共享。

### 5.2 URL 校验

服务地址必须是有效 URL，并满足：

- 生产服务使用 `https://`；
- 本地开发允许 `http://localhost`；
- 本地开发允许 `http://127.0.0.1`。

地址不能包含凭据、查询参数或片段。填写 API 前缀，应用会拼接对应接口路径。保存时会移除末尾 `/`。Gemini 模型名还限制为字母、数字、连字符、下划线和点。桌面和网页请求禁止跟随重定向，错误提示仅展示状态及排查信息。

### 5.3 预设

`provider-presets.json` 为设置 UI 提供默认值，服务地址和模型均可编辑。填入服务商控制台提供的模型 ID 与 API Key，保存后再为“作业识别”分配该配置。

| 服务商 | 默认 API Base URL | 默认模型 | 官方文档 |
| --- | --- | --- | --- |
| 百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 用户填写，地址须匹配 Key 所属地域 | [兼容接口及地域地址](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) |
| DeepSeek | `https://api.deepseek.com` | `deepseek-flash` | [视觉模型与兼容别名](https://api-docs.deepseek.com/guides/vision/) |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `gemini-3.5-flash-lite` | [模型](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)、[文档理解](https://ai.google.dev/gemini-api/docs/document-processing) |
| OpenRouter | `https://openrouter.ai/api/v1` | `google/gemini-3.5-flash` | [模型 ID](https://openrouter.ai/google/gemini-3.5-flash)、[图片](https://openrouter.ai/docs/guides/overview/multimodal/image-understanding)、[PDF](https://openrouter.ai/docs/guides/overview/multimodal/pdfs) |
| OpenAI | `https://api.openai.com/v1` | `gpt-6.1-terra` | [模型](https://developers.openai.com/api/docs/models/gpt-6.1-terra)、[Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[PDF](https://developers.openai.com/api/docs/guides/file-inputs) |
| Anthropic Claude | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` | [模型](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)、[Messages](https://platform.claude.com/docs/en/api/messages/create)、[图片](https://platform.claude.com/docs/en/build-with-claude/vision)、[PDF](https://platform.claude.com/docs/en/build-with-claude/pdf-support) |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `Pro/moonshotai/Kimi-K2.6` | [Chat Completions](https://docs.siliconflow.cn/docs/api/chat-completions-post)、[视觉输入](https://docs.siliconflow.cn/docs/userguide/capabilities/vision) |
| 自定义兼容接口 | 用户填写 | 用户填写 | |

使用 OpenRouter、OpenAI 或硅基流动识别图片时，请选择支持图像输入的模型。OpenAI 的 Chat Completions 解析 PDF 也需要视觉模型。OpenRouter 可使用模型原生 PDF 处理或平台的备用解析服务，取决于模型和路由，可能产生额外解析费用。

Gemini 的新配置使用 `gemini-3.5-flash-lite`。已有服务商保留所保存的模型 ID，可在设置中编辑。Google 将于 2026 年 12 月 1 日把旧 `gemini-2.5-flash` 请求切换到替代模型，详见 [Gemini 弃用说明](https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models)。

## 6. 文件能力矩阵

支持扩展名：

- PDF：`.pdf`；
- DOCX：`.docx`；
- 图片：`.png`、`.jpg`、`.jpeg`、`.gif`、`.webp`。

其他扩展名在发请求前被拒绝。每个文件最大 20 MB。

| 类型 | 文字 | 图片 | PDF | DOCX | 传输方式 |
| --- | --- | --- | --- | --- | --- |
| 百炼 `qwen3.8-*` | 是 | 是 | 是 | 否 | OpenAI 兼容多模态内容，Base64 内联 |
| 百炼含 `vl` 的模型 | 是 | 是 | 视具体规则 | 否 | 图片 Base64 内联 |
| 百炼 `qwen-long*` | 是 | 是 | 是 | 是 | 先上传 `/files`，再发送 `fileid://...` |
| 百炼 `qwen-doc-turbo` | 是 | 是 | 是 | 是 | 文件接口；整个请求最多一个文件 |
| DeepSeek `deepseek-flash` | 是 | 是 | 否 | 否 | 图片 Base64 内联 |
| Gemini | 是 | 是 | 是 | 否 | `inline_data` Base64 |
| OpenRouter | 是 | 需视觉模型 | 是 | 否 | 兼容接口，Base64 内联 |
| OpenAI | 是 | 需视觉模型 | 需视觉模型 | 否 | 兼容接口，Base64 内联；GIF 须为静态 |
| Anthropic Claude | 是 | 是 | 是 | 否 | 原生 `image` / `document` Base64 分段；单张图片至多 7.5 MB |
| 硅基流动 | 是 | 需视觉模型，PNG、JPEG、WebP | 否 | 否 | 兼容接口，图片 Base64 内联 |
| 自定义 | 是 | 否 | 否 | 否 | OpenAI 兼容文字请求 |

每次最多 4 个附件，每个文件及附件原始字节合计上限均为 20 MiB。桌面输入文字和服务商响应各限 2 MiB，展开后的提示词限 4 MiB。整批识别的时限为 120 秒，含 PDF 时为 360 秒。桌面取消会终止客户端等待与主动发送，已到达服务商的请求仍可能被处理。

百炼文件接口在请求结束后对已上传 ID 发出 DELETE。桌面清理使用独立时间预算。清理是尽力而为：删除失败不会覆盖主要识别结果，因此遇到网络异常时应检查服务商后台。

## 7. 服务商请求差异

### 7.1 OpenAI 兼容路径

百炼、DeepSeek、OpenRouter、OpenAI、硅基流动和自定义服务使用：

```text
POST {base_url}/chat/completions
Authorization: Bearer <API Key>
```

请求包含模型名和角色消息。OpenRouter、OpenAI 和硅基流动使用提示词约束 JSON，采样设置由模型决定。OpenAI 请求设置 `store: false`，GPT-5、GPT-6 和 o 系列推理模型使用 `developer` 指令角色。图片使用 `image_url`，OpenRouter 和 OpenAI 的 PDF 使用带 Base64 数据 URL 的 `file`。

DeepSeek、百炼和自定义接口保留既有采样参数。DeepSeek 及百炼的 `qwen3.8-max*`、`qwen3.8-flash*`、`qwen3.7-max*`、`qwen3.7-plus*`、`qwen3.7-flash*`、`qwen-long*` 启用 `response_format: {"type":"json_object"}`。启用范围见 [DeepSeek JSON Output](https://api-docs.deepseek.com/guides/json_mode/) 和 [百炼结构化输出](https://help.aliyun.com/en/model-studio/qwen-structured-output)。

结果从 `choices[0].message.content` 读取，兼容字符串和 `type: "text"` 分段数组；解析前检查 `finish_reason` 和拒答字段。

### 7.2 Gemini 原生路径

Gemini 使用：

```text
POST {base_url}/models/{model}:generateContent
x-goog-api-key: <API Key>
```

请求设置 `responseMimeType: application/json`，采样参数使用服务端默认值，文件以 `inline_data` 发送。检查 `finishReason` 后，拼接 `candidates[0].content.parts[*].text`，跳过标记 `thought: true` 的思考分段。参见 [Gemini 采样参数变更](https://aistudio.google.com/docs/whats-new-gemini-3.6#sampling-parameter-deprecation)。

### 7.3 Claude 原生路径

```text
POST {base_url}/messages
x-api-key: <API Key>
anthropic-version: 2023-06-01
```

请求使用顶层 `system`、`max_tokens: 8192`，图片和 PDF 分别以 `image` 和 `document` 内容块内联。仅解析 `stop_reason: end_turn` 的回复，拼接 `content` 中的 `text` 内容块。

## 8. 提示词生命周期

编译期默认提示词位于本目录 `prompts/`，运行时副本位于：

```text
%APPDATA%\app.homeworkbook.local\modules\assignment-import\prompts
```

应用启动时对每个提示词执行保守初始化：

- 运行时文件不存在时写入当前默认值；
- 若旧 `%APPDATA%\app.homeworkbook.local\prompts` 中存在用户文件，则迁移到新目录；
- 若现有文件仍等于已知旧默认值，可安全升级为当前默认值；
- 用户修改过的内容保留，不被覆盖。

读取限制：

- UTF-8 文本；
- 每个文件不超过 64 KB；
- 内容不能全为空白；
- `assignment_user.txt` 必须含 `{content}`。

用户模板替换项：

| 占位符 | 值 |
| --- | --- |
| `{date}` | 当前本地日期 `YYYY-MM-DD` |
| `{courses}` | 课程名和代码的 JSON 数组 |
| `{content}` | 用户输入的公告文字 |

附件不插入 `{content}`；它们通过对应服务商的文件/多模态字段单独发送。

每次请求在已读取的系统提示词后追加应用固定的 JSON 输出契约，以兼容旧版或自定义提示词。这个约束只限定响应结构及未知值写法，不改写磁盘上的用户提示词。

## 9. 保存边界

模块的 `saveDrafts` 把审核后的 `AiDraft` 转换为核心 `Assignment`：

- `status` 固定从 `todo` 开始；
- `source_name` 和 `source_text` 来自本次导入 UI；
- `custom_fields` 初始为空；
- 本次选择的所有附件以 `prompt` 角色关联到每个保存的作业。

核心 `save_assignments_batch` 在一个 SQLite 事务中创建全部作业与关联。如果任何标题、路径或文件关联无效，整批回滚。附件路径分别按每条草稿的课程解析，支持 `/`、`\` 相对路径；课程目录内的附件保存为可迁移的相对引用，真实文件继续留在原目录。

## 10. 网页与浏览器预览

已授权的在线网页使用 `/api/ai/analyze` 执行真实识别，并沿用逐项人工审核和核心批量保存流程。服务商的名称、类型、地址、模型和功能路由同步；密钥不进入同步实体。已授权网页可在服务商编辑器中填写或更新 API Key，留空保留已有值，页面只返回是否已配置。

网页新密钥由服务端使用 ML-KEM-768 封装密钥并通过 AES-256-GCM 加密，独立保存至私有 R2，不进入业务数据库、快照、同步或业务备份。网页支持新增、替换及清除；不回显原密钥，不持久化到 localStorage。使用旧 `AI_PROVIDER_KEYS` Secret 或未绑定目标的旧网页密钥时，需要在网页重新录入。清除操作会保存禁用标记。桌面原生凭据只用于本机直连。配对桌面可主动切换到「通过个人云调用」，查看云端可用服务商并使用其顺序。网页旧版目标绑定密钥可从「升级密钥保护」升级后供桌面共用。每次发送本机附件需确认，附件仅供本次请求处理。

网页选取和粘贴的文件先暂存在当前页面内存中。点击“开始识别”时，每个尚未上传的附件都会单独请求完整内容上传确认；取消会停止识别。服务端只读取已确认上传且具有当前 R2 版本的文件，不读取桌面路径、不自动上传文件后续变化。网页每次最多 4 个附件，单个和合计上限均为 20 MiB；更大的批次应拆分识别。模型能力校验与桌面一致。百炼文件接口的临时文件会尽力删除；失败不会暴露服务商返回原文。

网页使用随应用打包的默认提示词，不读取或同步桌面自定义提示词目录。识别请求携带浏览器的 IANA 时区，用于计算提示词中的“今天”和相对日期；未提供时默认 Asia/Shanghai，非法时区会在请求服务商之前被拒绝。网络请求分别使用 120 秒或包含 PDF 时 360 秒的超时，输入和服务商 JSON 响应各限制 2 MiB。云端返回错误不会包含 API Key、公告原文或服务商原始错误内容。

开发服务器的浏览器预览仍只返回演示草稿，不调用真实模型。预览 LocalStorage 的 `homeworkbook-assignment-import-preview` 仅保存服务商资料和路由，绝不保存密钥或声称已有密钥；加载配置时会用明确允许的字段重写历史记录，移除旧版意外保存的凭据字段。

预览模式只能验证 UI，不能证明：

- API Key 保存成功；
- 服务商地址或模型可用；
- PDF/DOCX/图片能力；
- 超时和错误解析；
- 批量数据库事务。

## 11. 测试

云端模拟 HTTP 与浏览器凭据迁移测试：

```sh
node --test cloud/test/ai.test.mjs scripts/ai-privacy.test.mjs
```

运行桌面模块相关测试：

```powershell
cargo test --manifest-path src-tauri/Cargo.toml --lib assignment_import::tests
```

测试覆盖：

- 多作业 JSON 与未知 DDL；
- JSON 代码块、尾部说明、空值字段、数组/单对象兼容、截断与错误类型；
- 文字分段与思考内容隔离、输出长度上限、拒答和空响应；
- 未知课程和课程代码匹配；
- 服务商文件能力与预设校验；
- qwen-doc-turbo 单文件限制；
- Gemini、Claude 原生请求，以及 OpenRouter、OpenAI 和硅基流动的兼容请求；
- 提示词占位符和公共前缀；
- 旧服务商、路由和提示词迁移，以及相同服务商 ID 对既有凭据的继续使用；
- 模拟 HTTP 成功响应、JSON 模式启用范围、自定义提示词保留和超时。

没有真实 API Key 的测试只能验证本地协议、请求结构和错误处理，不能验证服务商账号权限、配额或最新模型可用性。

## 12. 修改检查清单

### 新增服务商类型

1. 扩展前后端 `kind` 联合类型与校验；
2. 更新 `provider-presets.json`；
3. 明确认证头、URL、请求和响应格式；
4. 更新 `check_capability` 和文件传输方式；
5. 添加模拟 HTTP 测试；
6. 更新本 README 与项目根 README 的能力矩阵。

### 修改输出字段

1. 同步 Rust `AiDraft` 和 `frontend/types.ts`；
2. 更新提示词 JSON 约束；
3. 更新审核 UI；
4. 更新 `saveDrafts` 到核心 `Assignment` 的映射；
5. 保留旧模型响应的默认值兼容；
6. 更新 `MODULES.md` 的公共能力契约。

### 修改提示词

保留固定规则在前、运行时日期/课程/公告在后的结构，以提高支持前缀缓存服务商的复用机会。缓存是否命中由模型和服务商决定，不能在产品文案中保证费用下降。

## 粘贴输入

来源输入框支持直接粘贴文字和 PNG、JPEG、WebP 图片（每张最多 20 MB），显示图片预览并允许移除。图片由 `save_pasted_image` 命令保存到 AppData 的 `modules/assignment-import/clipboard/`，使用随机文件名且不覆盖已有文件。浏览器预览只演示附件，不写磁盘。只有用户点击“开始识别”才发送内容；确认创建后，粘贴图片与所选文件一起关联为题目材料。移除附件或取消导入不会删除已保存的图片，数据库备份也不包含这些图片。

核心模块不依赖 PowerShell。密钥后端按 Rust 目标平台启用；Linux 需已解锁的 Secret Service，不可用时返回错误，绝不降级到明文存储。系统目录和构建方法见 [平台支持](../../docs/PLATFORMS.md)。
