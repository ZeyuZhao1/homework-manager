# 系统架构

本文面向维护者，描述作业簿的运行时架构、领域模型、数据流和一致性边界。用户操作见[用户手册](USER_GUIDE.md)，逐项接口见 [CORE_API.md](CORE_API.md)。

可选个人云同步在保留下述本地核心的基础上增加 `src-tauri/src/sync.rs`、`src/sync/` 与 `cloud/`。桌面 SQLite 事务触发器采集白名单字段到 outbox，Worker 的个人 SQLite Durable Object 原子记录操作、顺序与墓碑，R2 只保存明确确认上传的内容。Durable Object 通过可休眠 WebSocket 通知客户端游标变化，实体与附件沿用授权 HTTP 接口传输。生产网页通过同源 API 在线读写；设计与迁移协议见 [SYNC_DESIGN.md](SYNC_DESIGN.md)，行为见 [SYNC.md](SYNC.md)。每位使用者在自己的 Cloudflare 账户部署独立个人空间，`deploy/cloudflare/` 仅提供[占位模板与自托管指南](../deploy/cloudflare/README.md)，真实部署配置与管理身份始终位于仓库外。

桌面运行时源地址由 `src-tauri/src/service_config.rs` 读取用户数据目录的 `services.json`，已授权设备的源地址仍钉在独立设备状态中，Token 只在系统凭据库。配置换源后返回未连接状态，不能把旧凭据带到新源。普通读取与升级不重写已有服务文件；缺失时才从旧设备状态迁移。此文件不参与业务同步或数据库备份，详见[配置契约](SERVICE_CONFIG.md)。

## 1. 设计目标

作业簿围绕四个约束设计：

1. **本地优先**：核心数据在本机 SQLite 中，学习文件留在用户自己的目录中；
2. **显式副作用**：网络上传、文件改名、数据库恢复等操作都由用户触发；
3. **可追溯**：文件关联、失效、重新定位和改名有独立历史，而不是只保留当前状态；
4. **核心掌握写权限**：模块负责解析和建议，核心负责持久化、冲突检查和文件系统变更。

## 2. 组件视图

```mermaid
flowchart LR
    U[用户] --> UI[React 19 UI]
    UI --> S[src/service.ts]
    S -->|Tauri invoke| C[Tauri 命令层]
    S -->|浏览器模式| P[LocalStorage 预览状态]
    C --> DB[SQLite 核心状态]
    C --> FS[操作系统文件系统]
    C --> MH[模块宿主]
    MH --> BI[内置 AI 模块]
    MH --> R[内置周期作业模块]
    R --> DB
    MH --> EX[外部模块 EXE / PowerShell]
    BI --> KC[系统原生凭据存储]
    BI --> AI[AI 服务商 HTTPS API]
```

### 2.1 React 前端

前端负责显示、交互状态和用户确认，不直接拼装数据库语句或执行文件操作。

| 文件 | 职责 |
| --- | --- |
| `src/TitleBar.tsx` | Windows/Linux 自定义标题栏和受权限约束的窗口控制；macOS 使用系统窗口 |
| `src/macosChrome.ts` | macOS 原生导航状态、动作及对话框阻断同步 |
| `src/App.tsx` | 应用壳、导航、筛选、选中态、模块入口和刷新协调 |
| `src/pages.tsx` | 文件页与设置页 |
| `src/ui.tsx` | 作业表格、详情、日期/状态展示和通用 UI |
| `src/FileContextMenu.tsx` | 关联文件右键菜单、键盘操作和菜单关闭行为 |
| `src/dialogs.tsx` | 学期与课程编辑器 |
| `src/optimizedDialogs.tsx` | 作业、文件关联和重命名交互 |
| `src/types.ts` | 核心前端数据契约 |
| `src/service.ts` | 桌面/浏览器双实现的类型化服务边界 |

大部分写操作完成后，`App` 会重新调用 `snapshot()`，用后端事实刷新界面，而不是在多个组件中手工维护部分副本。

### 2.2 Tauri 命令层

`src-tauri/src/lib.rs` 是命令注册的唯一入口。它在启动时：

1. 初始化对话框和默认程序打开插件；
2. 解析 AppData 路径；
3. 创建目录并打开 `homework.db`；
4. 建表、执行兼容迁移和初始化模块；
5. 把包含数据库连接与模块目录的 `AppState` 注册到 Tauri；
6. 按当前显示器的可用工作区和缩放比例设置窗口尺寸与居中位置，再显示主窗口；
7. 暴露经过显式列举的命令。

Rust 实现按责任分为：

- `db.rs`：领域记录、完整快照、核心 CRUD、备份/恢复；
- `files.rs`：文件路径、关联、目录浏览、历史、改名与撤回；
- `printing.rs`：当前文件校验、仅限主窗口的二进制读取与系统打印对话框；
- `macos_chrome.rs` 与 `native/macos_chrome.m`：主窗口状态传递与 AppKit 原生导航；
- `window.rs`：启动窗口尺寸与位置，以及 macOS 主窗口的关闭和重开生命周期；macOS 使用 AppKit 可用屏幕区域与全局点坐标，其余平台按物理工作区计算；
- `modules.rs`：内置/外部模块发现、启用状态和调用宿主；
- `import_sync.rs`：通用来源快照校验、导入差异预览和事务应用；
- `modules/registry.rs`：两个内置模块的后端注册清单；
- `modules/assignment-import/backend.rs`：内置 AI 模块及服务商适配；
- `modules/recurring-assignments/backend.rs`：周期规则、私有表、调度与生命周期钩子。

### 2.3 SQLite

应用维护一个由 `Mutex<Connection>` 包装的进程内连接。主要设置：

- `foreign_keys=ON`：启用级联删除和引用约束；
- `journal_mode=WAL`：改善读取和写入恢复能力；
- `journal_size_limit=1048576`；
- `wal_autocheckpoint=100`；
- `user_version=11`；版本 6 增加通用导入来源表，版本 7 增加可选同步运行态、outbox、shadow、逻辑文件元数据和脱敏业务历史。版本 8 为逻辑文件补充 Drive ID、资源键和可访问状态；版本 9 增加可同步的课程相对引用 `sync_files.course_path`。版本 10 增加本机续做与交付、公告历史。版本 11 增加可空的 `assignments.trashed_at` 和回收站索引，安装同步触发器前检查字段，迁移完成后记录版本。启动与备份恢复共用迁移流程，高版本数据库拒绝打开。

数据库是元数据和审计记录的事实来源，但不是实际学习文件的容器。

### 2.4 文件系统层

文件系统层只在用户明确选择或操作文件时访问路径。它承担：

- 规范化实际文件路径；课程内路径保存为 `course://<course_id>/<relative_path>`，内部层级统一使用 `/`，字面 `%` 和反斜杠分别转义为 `%25`、`%5C`；
- 检查文件是否存在；
- 在课程根目录内浏览和搜索；
- 原地重命名并同步数据库；
- 用大小和修改时间保护撤回；
- 普通打开使用系统默认程序；带页码/章节的作业关联可先交给声明文档定位能力的外部模块。
- 打开所在文件夹时，从关联记录解析当前路径并验证父目录。macOS 和 Windows 将完整文件路径交给系统文件浏览器选中文件。文件缺失或运行在 Linux 时，打开父目录。

应用不会复制关联文件，也不会因为删除作业、课程或学期而删除磁盘文件。

`course_paths.rs` 集中处理存储路径与本机路径的转换。读取快照与执行打开、打印、上传、改名、撤回前，按 `courses.folder_path` 或设备设置 `drive_desktop_root` 解析本机位置，并检查规范化后的祖先仍在相应目录内。路径不可访问时快照标记失效，不回退到进程工作目录。课程目录嵌套时优先使用最深的匹配目录，Drive 根目录用于没有匹配课程目录的文件。同步表的可选 `drive_path` 字段在数据库打开时补齐，实际设备根目录保留在本机。目录浏览保留 POSIX 字面反斜杠目录名，同时兼容另一系统的分隔符。

启动、快照、保存课程及备份恢复在事务内转换旧引用；转换按原目录进行词法匹配，所以不依赖原磁盘在线。保存新课程目录之前先转换旧绝对路径。`rename_history` 的操作路径也使用相对引用，以支持迁移后的安全撤回；`file_history` 保留当时的实际路径，不重写旧审计。清空课程目录或删除其学期/远程课程时，将共享文件和撤回路径展开为原位置，保留其他关联；本机尚未配置有效绝对目录时，仅保留逻辑文件占位，撤回保持不可用，不猜测本机路径。迁移只修改元数据，不移动或复制文件。

### 2.5 模块层

模块宿主统一使用能力名分派：

- 内置模块在同一进程中执行；
- 内置模块通过通用注册信息声明初始化、同步和作业生命周期钩子，模块私有管理请求由单一宿主入口转发；
- 外部模块按需启动独立进程，通过 JSON over stdio 执行；入口可以是模块内原生可执行文件或 PowerShell 脚本；
- `document.navigation.index` 在关联快照变化后接收最小文件清单，`document.navigation.open` 只在用户点击带位置的关联时接管打开；核心不包含格式解析规则；
- 两者都受模块启用状态控制；
- 外部模块还受清单、路径、能力、大小和超时检查。

外部协议详见 [MODULES.md](../MODULES.md)。

## 3. 领域模型

```mermaid
erDiagram
    SEMESTER ||--o{ COURSE : contains
    COURSE ||--o{ ASSIGNMENT : contains
    ASSIGNMENT ||--o{ ASSIGNMENT_FILE : links
    FILE_ASSET ||--o{ ASSIGNMENT_FILE : referenced_by
    COURSE ||--o{ COMMON_FILE : owns
    FILE_ASSET ||--o{ COMMON_FILE : referenced_by
    FILE_ASSET ||--o{ RENAME_HISTORY : renamed
    FILE_ASSET ||--o{ FILE_HISTORY : audited
    ASSIGNMENT ||--o{ CUSTOM_FIELD : extends
```

### 3.1 核心实体

| 实体/表 | 作用 | 关键字段 |
| --- | --- | --- |
| `semesters` | 顶层学期容器 | `id`, `name`, `source_root` |
| `courses` | 学期内课程及目录映射 | `semester_id`, `name`, `code`, `folder_path` |
| `assignments` | 作业当前状态 | `course_id`, `title`, `due_at`, `status`, 提交信息、来源信息 |
| `assignment_custom_fields` | 作业可扩展键值 | `assignment_id`, `field_key`, `field_value` |
| `file_assets` | 去重后的课程相对引用、外部绝对路径或远程引用 | `id`, 唯一 `path` |
| `assignment_files` | 作业和文件的多对多关联 | `role`, `page`, `chapter`, `problem`, `note` |
| `common_files` | 课程常用文件 | `kind`, `label` |
| `rename_history` | 可撤回改名栈 | 旧/新路径、大小、修改时间、撤回时间 |
| `file_history` | 不随当前关联删除的审计流 | 事件类型、当时路径、作业快照、文件签名 |
| `recent_values` | 表单曾用值 | `field`, `value`, `used_at` |
| `settings` | 核心键值设置 | 主题、命名模板 |
| `module_states` | 模块启用状态 | `module_id`, `enabled`, `updated_at` |

周期模块另建 `recurring_semester_calendars`、`recurring_series` 与 `recurring_occurrences`；共享文件通过核心 `module_file_links` 关联。核心导入使用 `assignment_import_course_map`、`assignment_import_links` 和 `assignment_import_ignored` 管理来源及忽略基线。

内置 AI 模块另建 `assignment_import_providers` 和 `assignment_import_settings`，避免把模块私有配置加入核心快照。

### 3.2 标识和时间

- 新实体使用 UUID v4；更新操作保留调用方传入的 ID；
- 核心时间字符串使用本机本地时间 `YYYY-MM-DDTHH:mm:ss`；
- 作业截止时间保存墙钟值，默认解释为 `Asia/Shanghai`。自定义字段 `homeworkbook.deadline_timezone` 可记录显式 IANA 时区，周期生成沿用规则时区。显式带偏移的旧截止时间保留原时刻。
- 文件修改时间以 Unix epoch 毫秒保存，只用于变更和撤回安全检查。

### 3.3 删除语义

- 删除学期会级联删除其课程、作业、当前文件关联和常用文件；至少必须保留一个学期；
- 删除作业会级联删除当前关联；
- 删除数据库关联不会删除实际文件；
- 删除前会先写入 `file_history`，所以历史仍能说明文件曾经与什么作业关联；
- 不再被当前关联、常用文件、改名历史或文件历史引用的 `file_assets` 才会被清理。

## 4. Snapshot 读取模型

前端主要通过 `load_snapshot` 一次读取完整核心状态：

```text
Snapshot
├── semesters
├── courses
├── assignments + custom_fields
├── files + missing
├── links
├── common_files
├── renames (最近 100 条)
├── file_history (最近 1000 条)
├── settings
└── recent_values (每个字段最多 12 个)
```

这样做简化了当前规模下的前端联表和状态一致性。代价是数据量增长后读取成本会增加；如果未来出现大量课程和历史，应在不破坏写接口的前提下引入分页或查询接口。

读取快照时，后端还会检查每个仍存在的文件：

- 首次看到文件签名时写入 `tracking_started`；
- 大小或修改时间变化时写入 `content_changed`；
- 不存在的路径只标记 `missing=true`，不自动删除记录。

因此 `load_snapshot` 不是完全无副作用的纯查询，它可能补写文件状态历史。

## 5. 文件历史模型

`file_history.event_type` 当前可能为：

| 事件 | 含义 |
| --- | --- |
| `tracking_started` | 开始记录文件大小与修改时间 |
| `content_changed` | 应用外修改导致文件签名变化 |
| `linked` | 建立作业关联 |
| `link_updated` | 修改关联角色、页码、章节、题号或备注 |
| `unlinked` | 取消关联，或删除上层实体时被移除 |
| `common_added` | 添加为课程常用文件 |
| `common_updated` | 更新常用文件配置 |
| `common_removed` | 移除常用文件 |
| `relocated` | 重新定位、旧路径转换为课程相对引用，或课程目录绑定变更 |
| `renamed` | 应用内原地改名 |
| `rename_undone` | 安全撤回改名 |

历史保存当时的路径和作业标题快照，因此即使作业已删除，文件页仍可展示“曾关联”信息。

## 6. 关键数据流

### 6.1 手动作业保存

```mermaid
sequenceDiagram
    participant UI as AssignmentEditor
    participant S as service.saveAssignment
    participant DB as save_assignment
    UI->>S: 草稿及编辑开始时的快照
    S->>DB: save_assignment(payload, original)
    DB->>DB: 事务内读取当前值，合并独立修改，拒绝冲突及已删除记录
    DB->>DB: 验证状态/自定义字段
    DB->>DB: 事务写作业和自定义字段
    DB->>DB: 更新 recent_values
    DB-->>S: assignment id
    S-->>UI: 完成
    UI->>DB: load_snapshot
```

### 6.2 批量 AI 导入

```mermaid
sequenceDiagram
    participant U as 用户
    participant UI as AI 模块 UI
    participant H as 模块宿主
    participant AI as 内置 AI 后端
    participant M as 模型服务商
    participant DB as 核心数据库
    U->>UI: 输入文字/选择附件
    UI->>H: assignment.extract
    H->>AI: 能力分派
    AI->>AI: 校验服务商与文件能力
    AI->>M: 用户触发后发送请求
    M-->>AI: JSON 草稿
    AI->>AI: 校验、清理 DDL、匹配课程
    AI-->>UI: drafts
    U->>UI: 逐条审核并确认
    UI->>DB: save_assignments_batch
    DB->>DB: 单事务创建作业并关联附件
```

识别和保存是两个独立阶段。模型返回成功不意味着数据已经写入，用户关闭审核浮层不会创建作业。

桌面模块和个人云 Worker 使用相同的服务商预设。请求按服务商选择兼容 Chat Completions、Gemini GenerateContent 或 Claude Messages，再将响应转换为同一个草稿结构。接口与附件格式见 [AI 作业导入模块](../modules/assignment-import/README.md#7-服务商请求差异)。

### 6.3 文件改名

```mermaid
sequenceDiagram
    participant UI as RenameDialog
    participant F as files.rs
    participant FS as 文件系统
    participant DB as SQLite
    UI->>F: preview_rename
    F-->>UI: 文件标识、路径、大小、修改时间和冲突状态
    UI->>F: rename_file 携带已确认预览
    F->>F: 重新计算并比对预览
    F->>FS: 排他改名，目标已存在则失败
    F->>DB: 事务更新路径、改名历史和文件历史
    alt 数据库提交失败
        F->>FS: 排他改回原名，失败时提示检查实际位置
    end
```

撤回时会同时检查：这是该文件最新未撤回记录、当前路径仍为新路径、原路径未被占用、文件大小和修改时间与改名时一致。

### 6.4 模块化文档定位

```mermaid
sequenceDiagram
    participant UI as React 文件关联
    participant H as 通用模块宿主
    participant M as 外部文档定位模块
    participant F as 本地文件
    UI->>H: snapshot 后 document.navigation.index(paths)
    H->>M: JSON over stdio
    M->>F: 只读目录/标题
    M-->>H: indexed/cached/skipped
    UI->>H: open_file(fileId, linkId)
    H->>M: document.navigation.open(path,page,chapter)
    M->>F: 用户触发的定位打开
    M-->>H: handled/location_applied/warning
```

索引缓存属于模块私有文件，不进入 SQLite 或数据库备份。禁用或移除模块后，核心的文件关联和页码/章节字段仍完整保留，打开行为回退为系统默认程序。

### 6.5 备份与恢复

- 导出使用 SQLite backup API，不直接复制可能仍处于 WAL 状态的主文件；
- 恢复先以只读方式打开来源数据库并执行兼容性检查，再替换当前连接的内容；
- 恢复后重新运行核心兼容建表和模块初始化；
- 模块文件、提示词、API Key 和实际学习文件不属于数据库恢复范围。

### 6.6 作业工作流

作业详情按需读取 `assignment_checkpoints` 和 `assignment_activity`。作业删除会级联清理本机工作流记录，附件解除关联将续做位置的关联 ID 置空并保留原文件名及下一步说明。PDF 局部预览复用有大小限制的本机读取接口，按页渲染。

提交检查在后台线程读取并计算文件指纹，读取期间释放数据库锁。保存时复查文件指纹与附件关联，将回执与用户确认的状态变更写入同一事务。应用公告修订时在事务中比较原要求，只更新作业说明、截止时间、提交要求和链接，并保存原文及前后快照。

数据库备份保留本机工作流表。回执、指纹、公告原文及本机续做位置保存在设备上。用户主动使用「跨设备续做」时，个人云通过独立接口保存说明、页码与逻辑关联标识。云端副本不进入作业快照或定期同步，彻底删除作业时一并清理。

## 7. 事务和一致性边界

以下操作使用事务保持多表一致：

- 保存作业及其自定义字段；
- 批量创建多项作业并将同一批附件关联到每项作业；
- 删除学期前写文件历史并级联删除；
- 文件改名后更新当前路径、改名记录和历史；
- 撤回改名后更新路径和撤回标记。

文件系统和 SQLite 无法共享真正的原子事务。改名流程采用补偿策略：先执行文件系统改名，再提交数据库；数据库失败时尝试把文件改回。维护相关代码时必须保留这一补偿路径。

## 8. 运行时目录

Tauri 标识符为 `app.homeworkbook.local`。Windows 上主要目录为：

```text
%APPDATA%\app.homeworkbook.local\
├── homework.db
├── homework.db-wal / homework.db-shm   运行期间可能存在
└── modules\
    ├── assignment-import\prompts\      内置模块的用户可编辑提示词
    └── <external-module>\               用户安装的外部模块
```

安装版和便携版由相同标识符解析 AppData，所以共享上述目录。

## 通用外部作业导入与打印

用户另行安装声明 `assignment.sync.snapshot` 的模块后，通用导入界面读取来源快照，并调用 `preview_assignment_import` 计算新建、关联与逐字段变化。用户确认后，`apply_assignment_import` 在核心数据库事务内建立课程、映射和来源关联。来源 ID 保证幂等，来源缺席不会触发删除。学校认证、抓取与网页解析不属于主程序，也不随仓库提供。

`src/printing.tsx` 默认通过 `src/service.ts` 调用核心系统打印。Rust 根据文件 ID 读取数据库当前路径，规范化并验证格式；二进制读取及打印命令只接受主窗口调用，不新增任意文件读取权限。`src/systemPrint.ts` 按需加载，在当前主窗口的隐藏内容区准备所选文档，不创建额外 WebView 或页面。PDF.js、Worker、CMap、标准字体和解码资源全部随包提供；PDF 按 150 DPI 准备，图片通过本地 Blob 读取。加密 PDF 使用继承主界面样式的密码弹窗，可用取消或 Esc 中止。文件大小与渲染像素限制用于控制内存；失败时清空部分页面且不打印。

内容完成后通过当前主窗口的 Tauri/Wry `WebviewWindow::print()` 分别调用 WebView2、macOS `NSPrintOperation`、WebKitGTK `PrintOperation`，直接打开系统对话框；打印媒体样式隔离所选文件，隐藏主界面及其他弹窗，屏幕显示保持原样。系统管理打印机选择和全部打印参数。`afterprint` 后释放隐藏文档；未收到事件时保留至下一次显式打印或关闭应用，避免异步原生打印读到空文档。打开或取消对话框不被解释为入队或物理打印完成。原文件不被复制、改名或上传；系统网络打印机的发送由系统负责。外部 `file.print` 模块仍可显式选择，旧配置/认证协议保留，不自动迁移到系统设置。

## 9. 浏览器预览模式

当 `isTauri()` 为 false 时，`src/service.ts` 使用 LocalStorage 中的示例 `Snapshot`：

- 适合开发布局和大部分表单交互；
- 模拟 CRUD、关联、历史和改名结果；
- 不会打开本机文件选择器或默认程序；
- 不运行 SQLite、Rust 校验、凭据管理器或外部模块；
- AI 模块返回固定结构的预览草稿。

因此浏览器构建通过只能证明 TypeScript 和静态资源正确，文件安全和持久化逻辑必须由 Rust 测试或桌面模式验证。

## 10. 安全边界

- API Key 由 `keyring` 按目标平台选择 Windows Credential Manager、macOS Keychain 或 Linux Secret Service 后端保存，不写入 SQLite；
- AI 服务地址必须是 HTTPS，只有 `localhost` 和 `127.0.0.1` 允许 HTTP；
- 课程目录浏览会规范化请求路径并检查仍位于课程根目录中；
- 外部模块可执行路径必须规范化后仍位于模块目录；
- 外部模块以当前用户权限运行，不是沙箱；
- Tauri CSP 当前为 `null`，因此新增远程前端内容前必须重新评估内容安全策略；
- 应用只应通过受控服务层打开 URL 或文件。

详细安全报告方式见 [SECURITY.md](../SECURITY.md)。

## 11. 扩展方向

适合沿现有边界扩展的方向：

- 新增只产生建议的模块能力；
- 为现有能力增加审核 UI；
- 把大规模 `Snapshot` 拆成兼容的分页查询；
- 为数据库 schema 引入显式顺序迁移；
- 为外部模块增加签名、来源信息和更细粒度授权；
- 增加 Rust 构建缓存和更多 Windows 集成测试；
- 将硬编码首次启动课程模板改为可选 onboarding。

修改公共数据结构或模块能力时，应同步更新 [CORE_API.md](CORE_API.md)、[MODULES.md](../MODULES.md) 和相关测试。

## 12. 平台与功能实现

### 桌面窗口与原生控件

Windows 和 Linux 的自定义标题栏由 `main.tsx` 在应用内容上方挂载，加载状态也保留窗口控制；窗口操作只授权最小化、切换最大化、关闭和拖动。macOS 使用系统窗口，首次状态同步后以 `NSSplitViewController` 承载原生侧栏与原有 WebView 内容，并使用 `NSToolbar`、`NSSearchToolbarItem` 和 `NSMenuToolbarItem`。AppKit 通过侧栏跟踪分隔项将开关放在左侧，应用级外观与系统窗口背景共同控制深浅色。React 保持导航、内容、表单和模块状态的所有权；原生控件通过动作事件交回 React，应用内模态对话框打开时禁用原生导航。

待办视图切换和筛选使用列表头部的 `NSSegmentedControl`。待办和作业详情中的内嵌控件由 `src/macosContentControls.ts` 将页面位置和选项同步至 AppKit，覆盖视图定位于同一窗口的 WebView 上方并使用 WebView 的安全区，与工具栏下的 CSS 视口对齐。待办列表、作业详情和设置正文各自滚动。详情操作栏和设置分段控件在滚动区外占据独立的布局空间，按钮换行时下方正文随之调整。应用菜单复用原生 responder chain 的系统命令，并将作业、课程、导航和外观动作交给 React。React 复用原有操作，桥接成功后隐藏对应的网页控件，布局或弹窗变化时更新原生控件。

`src/App.tsx` 按扣除侧栏与页面边距后的正文宽度切换布局。macOS 上不足 740 点时显示单栏详情，保留原生状态、附件和更多操作菜单。`src/listNavigation.ts` 保存所选行相对滚动区的偏移，切换到双栏或从详情返回时据此恢复位置。

关联文件菜单通过渲染回调使用打印组件的操作，打印选项、配置和结果弹窗保留在菜单之外，避免菜单关闭导致打印状态丢失。

核心原生构建目标、各系统数据根目录和发布矩阵见 [平台支持](PLATFORMS.md)。Wayland 的几何设置失败只记录启动诊断，主窗口仍会显示；macOS 平台配置启用系统窗口装饰；macOS 26 及以上系统为标准 AppKit 控件提供 Liquid Glass，旧系统使用其原生外观。

macOS 应用菜单与状态栏图标独立于主窗口，使用弱引用访问窗口控件。普通关窗销毁主窗口及 WebView，并在数据库空闲后释放 SQLite 页面与语句缓存。程序坞和菜单动作按需重建主窗口，以最新本地快照恢复页面。编辑对话框和待保存的设置保留在隐藏的窗口中。AppKit 可见性事件在原生层暂停自动同步及连接，同时让界面停止导入检查和界面时钟。连续遮挡约 5 秒也会触发暂停。


### Google Drive 元数据来源

Drive 是文件资产的一种来源。`src/drive/` 通过现有服务边界访问个人云端，桌面桥接在 `src-tauri/src/drive.rs`；SQLite `sync_files` 保存名称、MIME、Drive ID 和链接所需资源键，继承既有关联与同步语义。暂停同步时显式 Drive 请求可执行，但业务关联留在本机直到恢复同步。

`cloud/src/drive.ts` 使用单次、设备绑定的授权流程和 PKCE，Google Picker 通过系统浏览器返回选中文件 ID；原设备持有临时轮询凭据接收结果，回调不创建作业簿会话，也不依赖 Safari 与 PWA 共享 Cookie。授权只申请 `drive.file`。后端仅查询账户和文件元数据，不请求内容，也不对 Drive 文件执行写操作。

OAuth 访问和刷新令牌仅以 AES-GCM 独立加密保存在私有 R2 前缀 `_private/drive-credentials/`，主密钥使用独立 Worker Secret。临时流程表仅保存授权状态、PKCE 验证值及元数据结果，不存提供商令牌；它不进入业务快照、变更流或本地备份。代次校验和短临界区阻止断开账号、撤销设备或并发授权时恢复过期凭据。

### 前端视图扩展

待办日历位于 `src/extensions/calendar/`，通过设置页开启，使用现有待办队列的实际作业和筛选结果。视图开关及布局偏好保存在当前 WebView／浏览器的 localStorage，以 `homeworkbook:view:` 为键前缀，跨标签页通过 storage 事件更新；不增加数据库表、同步实体或外部模块执行权限。日历组件按需加载，日期索引按输入变化重建。

### 作业视图、提醒与课程复用

搜索使用已加载的作业快照及附件名称索引。保存视图只保存筛选条件，使用应用或浏览器本地存储。计划开始时间使用保留作业字段，按作业数据同步。提醒策略独立于作业 SQLite，使用本机配置。macOS 在数据变动、时区或系统时钟变化、系统唤醒时更新系统通知队列。队列满时会在距下一条未排入的提醒还有足够时间时批量补排。Windows 和 Linux 在应用运行时检查并发送系统通知。

课程模板使用带课程外键的可选 SQLite 表，随桌面数据库备份保存。复用交易通过核心新增课程、模板与暂停的周期规则，保留现有同步触发器和生成权限。批量重定位只在用户所选目录中扫描，确认后重新检查候选并写入关联与文件历史，磁盘文件不发生更改。

### 个人云 AI 调用与凭据

内置 AI 导入可按设备选择本机直连或个人云调用。个人云模式借助已配对桌面设备的 Bearer 授权，读取云端服务商状态和调用顺序，并向 Worker 发送本次公告和经用户确认的附件。Worker 只在识别请求内处理桌面附件。草稿返回桌面后仍由核心保存，文件关联继续指向原文件。

授权网页管理云端凭据。Worker 用 ML-KEM-768、HKDF-SHA-256 和 AES-256-GCM 封装凭据，密文绑定服务商身份和地址并保存在私有 R2。桌面系统凭据库与此路径独立。设置和识别响应只返回必要的服务商状态及草稿。


### 作业回收站与离线读取

个人云与桌面共享作业的可空回收站时间标记。回收站保留作业 ID、关联、回执和续做信息，正常作业查询与本机提醒会过滤该标记；永久删除沿用事务、关联清理和文件审计逻辑。网页使用带回收站前置条件的删除请求。

网页版显式启用离线查看后，Service Worker 保存当前应用版本的公开界面资源。最近一次在线读取的待办摘要另存在本机，断网时由只读页面展示。授权失败、主动退出或清除设置时移除业务摘要。
