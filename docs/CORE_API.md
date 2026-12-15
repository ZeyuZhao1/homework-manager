# 核心接口参考

本文记录作业簿前端与桌面核心之间的接口；启用真实网页版时，`src/service.ts` 会选择同形状的在线适配器。独立同步 HTTP 协议见 [SYNC_DESIGN.md](SYNC_DESIGN.md)。

前端代码应优先调用 `src/service.ts`，不要在页面组件中直接使用 `invoke`。内置 AI 模块使用自己的 `modules/assignment-import/frontend/service.ts`，并在需要写入核心数据时回到核心服务。

## 1. 调用约定

桌面模式：

```ts
const snapshot = await service.snapshot()
const id = await service.saveAssignment(assignment)
```

Vite 开发预览使用 LocalStorage 示例状态。生产网页版通过同源 `/api` 访问真实数据，未授权先进入设备授权界面；连接失败不退回样例。SQLite、系统凭据和本地进程模块仅在桌面可用。

通用约定：

- 所有接口返回 Promise；
- Rust 失败以字符串错误拒绝 Promise；
- 新记录的 `id` 传空字符串，由后端生成 UUID v4；
- 更新记录时传现有 `id`；
- Rust 字段采用 `snake_case`，TypeScript 数据类型保持同名；
- Tauri 命令参数在 TypeScript 调用处使用 `camelCase`，对象字段仍使用数据契约定义的 `snake_case`；
- 日期时间是本地时间字符串 `YYYY-MM-DDTHH:mm:ss`，不携带时区；
- 空 DDL 使用 `null`，而不是空字符串。

### macOS 原生窗口状态

`service.updateMacosChrome(state: MacosChromeState): Promise<boolean>` 在 macOS 桌面调用 `update_macos_chrome`，仅允许主窗口更新；非 macOS 或浏览器返回 `false`。状态使用 camelCase：`semesters`、`courses` 为 `{ id, name }` 数组，`semesterId`、`courseId`、`view`、`showPlans`、`showSearch`、`searchReset`、`showAddAssignment`、`canAddAssignment`、`theme` 和 `blocked` 描述当前界面。`assignmentFilter` 提供选中的状态及可用选项，仅在作业列表显示。`tools` 使用 `{ id, name }` 提供当前页面可用的工具菜单项。完整类型以 `src/types.ts` 为准。

原生导航通过 `homeworkbook:macos-chrome-action` 自定义事件返回 `{ action, value }`；React 验证并处理视图、学期、课程、搜索、新增及主题动作。`quick-add-assignment` 表示系统菜单栏的新建作业动作。`set-theme` 接收 `system`、`light` 或 `dark`，用于应用菜单的外观选择。`filter` 和 `tool` 事件使用对应菜单项 ID，React 校验后执行筛选或打开对应入口。`search-start` 发出时原生搜索框已获得焦点，窄窗口会返回作业列表以展示结果。`searchReset` 改变时清空原生搜索；搜索事件带上同名字段，React 忽略清空前的迟到事件。输入法组合过程不提交搜索。模态对话框打开时阻断原生导航。接口只同步界面状态，不直接写入数据库或操作学习文件。

### macOS 页面原生控件

`service.updateMacosContentControls(controls): Promise<boolean>` 通过主窗口命令 `update_macos_content_controls` 更新当前可见的内嵌控件。每项包含实例 `id`、`kind`（`button`、`segments` 或 `select`）、CSS 视口矩形、`label`、`options`、`selected` 与 `disabled`。空数组移除原生控件。浏览器和其他桌面平台继续渲染网页控件。

页面控件的 `kind: "menu"` 使用首个选项作为原生下拉菜单的固定标题，其余选项对应命令。切换作业时复用原生控件，可用 `context` 标识当前作业。原生动作回传相同的 `context`，网页忽略来自旧作业的动作。选择器可用 `opaque` 在控件本身的胶囊区域挡住滚动正文。

页面按钮可用 `tint` 指定系统强调色（`accent`）或删除操作的系统红色（`destructive`），用 `symbol` 选择受支持的 SF Symbol（`plus`、`pencil`、`trash`、`chevron.left`、`chevron.right`）。这些字段只影响原生按钮的外观。macOS 26 及以上用 AppKit 玻璃着色。

`homeworkbook:macos-chrome-action` 的 `content` 动作携带控件实例与选项。React 校验目标当前可用后，调用已有的筛选、编辑、删除确认或附件流程。

## 2. 核心数据类型

权威 TypeScript 定义位于 `src/types.ts`，Rust 对应定义位于 `src-tauri/src/db.rs` 和 `files.rs`。

### 2.1 学期、课程和作业

```ts
type Status = 'todo' | 'doing' | 'done' | 'submitted'

interface Semester {
  id: string
  name: string
  source_root: string
}

interface Course {
  id: string
  semester_id: string
  name: string
  code: string
  folder_path: string
}

interface Assignment {
  id: string
  course_id: string
  title: string
  description: string
  due_at: string | null
  status: Status
  submission_label: string
  submission_url: string
  submission_notes: string
  source_name: string
  source_text: string
  created_at: string
  updated_at: string
  custom_fields: Record<string, string>
}
```

校验要点：

- 学期名、课程名和作业标题不能为空；
- 作业状态只能使用四个固定值；
- 自定义字段最多 40 项；键不能为空且最长 80 字符，值最长 4000 字符；
- `created_at` 在新增时由后端设置，更新时保留；`updated_at` 每次保存更新；
- `source_name` 和 `source_text` 用于保留导入来源，不参与模型调用。

### 2.2 文件相关类型

```ts
type FileRole = 'prompt' | 'reference' | 'solution'

interface FileAsset {
  id: string
  path: string
  missing: boolean
}

interface FileLink {
  id: string
  assignment_id: string
  file_id: string
  role: FileRole
  page: string
  chapter: string
  problem: string
  note: string
}

interface CommonFile {
  course_id: string
  file_id: string
  kind: 'textbook' | 'extra' | 'other'
  label: string
}

interface LinkInput {
  id: string
  assignment_id: string
  path: string
  role: FileRole
  page: string
  chapter: string
  problem: string
  note: string
}

interface LinkBatchInput {
  assignment_id: string
  paths: string[]
  role: FileRole
  page: string
  chapter: string
  problem: string
  note: string
}
```

`FileAsset.missing` 是读取快照时根据当前文件系统计算的字段，不直接存入数据库。

### 2.3 设置和快照

```ts
interface Settings {
  theme: 'light' | 'dark' | 'system'
  naming_template: string
}

interface Snapshot {
  semesters: Semester[]
  courses: Course[]
  assignments: Assignment[]
  files: FileAsset[]
  links: FileLink[]
  common_files: CommonFile[]
  renames: RenameEvent[]
  file_history: FileHistoryEvent[]
  settings: Settings
  recent_values: Record<string, string[]>
}
```

快照中的改名历史最多 100 条，文件历史最多 1000 条，每个最近值字段最多 12 项。读取快照可能检测并记录文件内容变化，因此不是严格的无副作用查询。

### 2.4 模块描述符

```ts
interface ModuleDescriptor {
  id: string
  name: string
  version: string
  capabilities: string[]
  builtin: boolean
  enabled: boolean
}
```

## 3. 快照与领域写接口

| 前端服务 | Tauri 命令 | 输入 | 返回 | 主要副作用/约束 |
| --- | --- | --- | --- | --- |
| `snapshot(checkFiles?)` | `load_snapshot` | 可选文件检查开关，默认开启 | `Snapshot` | 检查开启时在数据库锁外读取文件签名，并记录变化。写入后可轻量刷新 |
| `setSemesterArchived(id, archived)` | `set_semester_archived` | 学期 ID、是否归档 | `void` | 更新学期的归档标记，保留课程、作业和文件关联 |
| `saveSemester(payload)` | `save_semester` | `Semester` | 学期 ID | 新增或覆盖；名称必填 |
| `deleteSemester(id)` | `delete_semester` | 学期 ID | `void` | 至少保留一个学期；事务级联课程、作业和当前关联；不删磁盘文件 |
| `saveCourse(payload)` | `save_course` | `Course` | 课程 ID | 新增或覆盖；名称必填；目录可以为空 |
| `saveAssignment(payload, original?)` | `save_assignment` | 新建只传草稿，编辑另传打开时的 `Assignment` | 作业 ID | 事务内按字段合并，自定义字段按键合并。拒绝冲突或已删除的记录。新建重试只接受相同内容 |
| `saveAssignmentsBatch(assignments, paths, fileRole)` | `save_assignments_batch` | 作业数组、路径数组、文件角色 | 作业 ID 数组 | 单事务创建全部作业，并把每个文件关联到每个作业；任一步失败全部回滚 |
| `setAssignmentStatus(id, status)` | `set_assignment_status` | 作业 ID、状态 | `void` | 只写状态及更新时间，事务内执行周期作业钩子 |
| `deleteAssignment(id)` | `delete_assignment` | 作业 ID | `void` | 写取消关联历史后删除；不删磁盘文件 |
| `saveSettings(payload)` | `save_settings` | `Settings` | `void` | 保存主题和命名模板 |

批量保存要求：

- 作业数组不能为空；
- 所有标题必须非空；
- `fileRole` 必须为 `prompt`、`reference` 或 `solution`；
- 所有路径必须存在且指向文件；
- 重复路径会在规范化后去重；
- 附件关联失败时不会留下部分作业。

### 作业交付、公告与续做

类型在 [assignmentWorkflow.ts](../src/assignmentWorkflow.ts) 定义。新的专用记录由桌面核心保存在 SQLite，浏览器开发预览使用示例文件及本地存储。

| 前端服务 | Tauri 命令 | 输入与行为 |
| --- | --- | --- |
| `readAssignmentWorkflow(assignmentId)` | `read_assignment_workflow` | 返回当前 `checkpoint` 和最新在前的 `activity` |
| `saveAssignmentCheckpoint(assignmentId, input)` | `save_assignment_checkpoint` | 保存下一步、可选关联 ID 和页码；传入 `null` 清除。解除关联时保留原文件名、页码和下一步 |
| `inspectAssignmentSubmission(assignmentId, linkId)` | `inspect_assignment_submission` | 确认附件属于该作业，解析本机路径，读取非空且不超过 200 MiB 的文件并计算 SHA-256 |
| `recordAssignmentSubmission(assignmentId, input)` | `record_assignment_submission` | 接收 UUID、可选检查结果、回执和人工确认标志。带文件时重新计算指纹并复核关联。经人工确认的回执与 `submitted` 状态在同一事务中写入 |
| `applyAssignmentRevision(assignmentId, input)` | `apply_assignment_revision` | 接收 UUID、公告原文、原要求与确认后的要求。核心比较当前要求与原值，并在同一事务内更新受影响的字段及追加历史。截止时间使用原作业时区 |

提交与修订使用 UUID 支持同一请求重试。文件检查返回文件名、关联和文件 ID、字节数和文件指纹。回执由用户输入，打开课程平台或回执链接由用户主动触发。

## 4. 文件接口

### 4.1 关联和常用文件

| 前端服务 | Tauri 命令 | 返回 | 行为 |
| --- | --- | --- | --- |
| `linkFile(payload)` | `link_file` | 关联 ID | 规范化路径，复用相同路径的 `FileAsset`，新增或更新关联并写历史 |
| `linkFilesBatch(payload)` | `link_files_batch` | 新建关联数 | 单事务批量关联；相同作业、文件、角色的已有关系不会重复创建 |
| `saveFileLink(payload)` | `save_file_link` | `void` | 更新角色、页码、章节、题号和备注并写历史 |
| `unlinkFile(id)` | `unlink_file` | `void` | 写历史后删除当前关联；必要时清理不再引用的文件资产 |
| `saveCommonFile(payload)` | `save_common_file` | 文件 ID | 添加或更新课程常用文件并写历史 |
| `removeCommonFile(courseId, fileId)` | `remove_common_file` | `void` | 移除常用文件并写历史 |

`saveCommonFile` 输入：

```ts
{
  course_id: string
  path: string
  kind: 'textbook' | 'extra' | 'other'
  label: string
}
```

课程内文件在数据库保存为 `course://<course_id>/<relative_path>`，`Snapshot.files[].path` 返回按本机课程目录解析后的路径；目录未配置或不可访问时保留引用并标记 `missing=true`。目录外绝对路径与 Drive 引用保持兼容。浏览时保留配置的课程根路径，同时检查规范化路径仍在该目录内。解除绑定时，越界或损坏的符号链接保留为可重新定位的附件记录。`linkFile`、`linkFilesBatch`、`saveCommonFile` 和 `saveAssignmentsBatch` 的相对输入以对应课程目录为基准，接受 `/`、`\`，拒绝含 `..` 的路径和链接逃逸；不使用进程工作目录。

`linkModuleFiles({module_id, owner_type, owner_id, owner_label, paths, role, note, course_id?})` / `link_module_files` 新增可选 `course_id`，模块提交普通相对路径时必须提供，绝对输入仍会自动识别所属课程目录。`relinkFile` 对已有课程相对引用可接收以其课程目录为基准的新相对路径。所有关联与位置变更仍由核心写入历史。

桌面端保存课程的本机文件夹时，会在该目录中查找只属于这门课程且没有相对引用的旧元数据附件。完整扫描后确定唯一文件名匹配（已知文件大小时同时校验），会在同一事务中更新原附件的相对引用并写入 `relocated` 历史。多个附件 ID 可通过相对引用指向已关联的同一份本机文件。共用文件可以打开和打印，改名或撤回改名会报告共用路径冲突，以保留其他附件关联。无法匹配的记录仍可通过 `relinkFile` 手动定位。

Drive 桌面文件使用 `drive://<relative_path>`，由本机 `Settings.drive_desktop_root` 解析。绑定失效时保留引用并标记 `missing=true`。同步的 `drive_path` 与 `course_path` 互斥，设备目录设置不进入同步协议。

### 4.2 浏览、搜索和打开

| 前端服务 | Tauri 命令 | 输入 | 返回/限制 |
| --- | --- | --- | --- |
| `browseDirectory(courseId, relativePath)` | `browse_directory` | 课程 ID、相对路径 | `DirectoryEntry[]`；请求规范化后必须仍在课程根目录内；目录优先排序 |
| `searchCourseFiles(courseId, query)` | `search_course_files` | 课程 ID、查询 | 少于 2 字符返回空；最大深度 12；最多 100 个文件 |
| `openFile(fileId, linkId?, resumePage?)` | `open_file` | 文件 ID、可选关联 ID 和续做位置 | 指定续做位置时须提供该文件的关联 ID；有位置时依次尝试已启用的 `document.navigation.open` 外部模块，否则用系统默认程序打开；缺失路径会失败 |
| `openFileDirectory(fileId): Promise<void>` | `open_file_directory` | 文件 ID | 解析当前附件路径，macOS 和 Windows 打开父目录并选中文件。Linux 或文件缺失时只打开父目录。未知 ID、父目录缺失或系统定位失败会报错。仅桌面可用 |
| `relinkFile(fileId, path)` | `relink_file` | 文件 ID、新路径 | 新路径必须存在并为文件；更新当前路径并写 `relocated` 历史 |

```ts
interface DirectoryEntry {
  name: string
  path: string
  is_dir: boolean
}

interface OpenFileResult {
  used_module: boolean
  location_applied: boolean
  warning: string | null
}
```

浏览和搜索会忽略点开头的目录项与 `node_modules`。

### 4.3 命名预览、改名和撤回

```ts
interface NamingInput {
  material: string
  sections: string
  version: string
  scope_kind: 'section' | 'chapter'
}

interface RenamePreview {
  file_size: number
  modified_at_ms: number
  file_id: string
  old_path: string
  new_path: string
  conflict: boolean
  unchanged: boolean
}
```

| 前端服务 | Tauri 命令 | 返回 | 行为 |
| --- | --- | --- | --- |
| `previewRename(linkId, naming)` | `preview_rename` | `RenamePreview` | 只计算目标，不修改文件或数据库 |
| `renameFile(linkId, naming, expected)` | `rename_file` | 改名记录 ID | `expected` 为已确认的完整 `RenamePreview`。重新计算并比对后执行排他改名，事务更新路径与历史 |
| `undoRename(id)` | `undo_rename` | `void` | 仅撤回该文件最新有效改名；检查当前路径、原名占用及文件签名 |

允许的命名模板占位符在 [README.md](../README.md#4-文档定位统一命名与撤回) 中列出。未知花括号占位符会导致预览失败。

## 5. 数据库维护接口

| 前端服务 | Tauri 命令 | 行为 |
| --- | --- | --- |
| `backup(path)` | `backup_database` | 使用 SQLite backup API 导出当前数据库 |
| `previewRestore(path)` | `preview_database_restore` | 接受 `user_version` 1–11。校验暂存库并返回预览令牌、学期统计和本机不可访问的引用数量 |
| `cancelRestore(token)` | `cancel_database_restore` | 释放该令牌关联的暂存副本 |
| `restore(token)` | `restore_database` | 创建本机恢复点后，使用预览时校验好的副本替换数据库。令牌成功后失效，恢复时暂停同步 |
| `compactDatabase()` | `compact_database` | 清理无引用文件记录，截断 WAL 并执行 `VACUUM` |

恢复后会重新初始化内置模块的表与提示词兼容逻辑。备份不含 API Key、提示词、模块文件或实际学习文件。

## 6. 文件选择和外部打开

这些服务使用 Tauri 插件而不是自定义 Rust 命令：

| 服务 | 行为 |
| --- | --- |
| `pickFiles(defaultPath?)` | 多选文件；取消时返回空数组 |
| `pickDirectory()` | 单选目录；取消时返回 `null` |
| `pickBackupSave()` | 选择 `.db` 保存路径 |
| `pickBackupOpen()` | 选择现有 `.db` 文件 |
| `openUrl(url)` | 桌面模式使用 opener 插件，浏览器模式新开窗口 |

调用方必须把“用户取消选择”当作正常分支，而不是错误。

## 7. 模块宿主接口

| 前端服务 | Tauri 命令 | 输入/返回 | 行为 |
| --- | --- | --- | --- |
| `listModules()` | `list_modules` | 返回 `ModuleDescriptor[]` | 合并内置模块和有效外部模块，再应用启用状态 |
| `setModuleEnabled(moduleId, enabled)` | `set_module_enabled` | 返回 `void` | 只接受当前已安装模块；写 `module_states` |
| `modulesDirectory()` | `modules_directory` | 返回路径字符串 | 获取 AppData 模块根目录 |
| `openModulesDirectory()` | `open_modules_directory` | 返回 `void` | 使用系统文件管理器打开模块目录 |
| `invokeModule<T>(moduleId, capability, input)` | `invoke_module` | 返回能力 `result` | 检查启用状态和能力；内置分派或启动外部原生/PowerShell 入口 |
| 模块私有服务 | `manage_builtin_module` | `moduleId`、`operation`、`payload` / JSON | 检查内置模块与启用状态后，交给模块注册的管理分派；宿主不理解模块业务字段 |

`invokeModule` 对外部模块应用 2,000,000 字节输入、4,000,000 字节 stdout、64,000 字节 stderr 和 120 秒总超时。完整协议见 [MODULES.md](../MODULES.md)。

关联文件的打印按钮默认使用核心系统打印，不依赖模块：

| 服务 | Tauri 命令 | 输入 / 返回 | 行为 |
| --- | --- | --- | --- |
| `openSystemPrint(fileId)` | 前端编排下列两个命令 | 文件记录 ID / `void` | 按需加载本地渲染逻辑，在当前主窗口准备所选文件后直接调用系统打印；不导航、不创建新窗口 |
| `readSystemPrintDocument(fileId)` | `read_system_print_document` | 文件记录 ID / `ArrayBuffer` | 仅允许主窗口调用；从数据库解析并规范化路径，校验文件及格式；阻塞任务读取至多 50 MiB，使用二进制 IPC 返回，不接受任意路径 |
| `showSystemPrintDialog()` | `show_system_print_dialog` | 无 / `void` | 仅允许主窗口调用，调用当前 `WebviewWindow::print()` 打开系统打印对话框，不返回排队数或打印完成状态 |

`src/systemPrint.ts` 在主窗口的隐藏内容区本地准备 PDF / 常见图片，完成全部准备后才调用打印接口；打印媒体样式只显示所选文件，隐藏主界面及弹窗。屏幕上的主界面保持不变。PDF 按 150 DPI 渲染，累计不超过 8000 万像素；加密文档使用应用内密码弹窗，取消时清理内容且不打印。准备失败时移除部分页面，不打开系统打印。`afterprint` 后清理文档；原生 WebView 未发送该事件时保留至下一次显式打印或关闭应用，避免异步打印读取到已清空的内容。准备期间全局拒绝重复请求。所有参数由系统对话框管理，主程序不枚举打印机、不保存系统打印配置、不自动重试。浏览器预览明确拒绝以上接口。

系统打印只处理已有本机文件。Drive 关联保留在外部链接流程，云端附件需先下载；界面不显示其本机打印入口，Rust 在访问文件系统前也会拒绝这些引用。

手动选择外部模块时，仍通过 `invokeModule(moduleId, 'file.print', {paths: [file.path]})` 调用。旧版配置和可选认证接口保持兼容，详情见 [打印契约](../MODULES.md#55-fileprint)。

前端在快照或模块清单变化后，会把已关联且未失效的文件最小清单发送给所有启用的 `document.navigation.index` 模块。`open_file` 只在调用方提供合法 `linkId` 且该关联填写了页码或章节时调用 `document.navigation.open`；模块未接管时回退到普通打开，并在 `OpenFileResult.warning` 中解释定位失败。

`manage_builtin_module` 只供随应用编译的内置模块前端使用。周期作业的操作名、负载类型和预览实现全部位于 `modules/recurring-assignments/`，核心前端不直接调用这些操作。

### 通用作业同步审核

| 前端服务 | Tauri 命令 | 输入 | 返回/行为 |
| --- | --- | --- | --- |
| `previewAssignmentImport(moduleId, snapshot)` | `preview_assignment_import` | 已启用且声明 `assignment.sync.snapshot` 的外部模块 ID、来源快照 | 课程建议映射、待审核的新作业及已关联作业差异；不写库 |
| `applyAssignmentImport(payload)` | `apply_assignment_import` | 来源快照、课程选择、逐项审核决定及选中的字段 | 在一个事务中建立课程映射、创建/关联/更新作业及保存来源基线；返回处理项数 |

类型定义在 `src/importSync.ts`。决定动作是 `create`、`link`、`update`、`ignore` 或 `defer`；`update` 的 `fields` 仅接受 `title`、`description`、`due_at`、`submission_url`、`status`。来源已提交时才可把本地状态改为 `submitted`。新建作业保留来源模块 ID 与提交链接，提交平台为空，不从来源猜测平台名。来源表按模块、账户、课程与作业 ID 定位；忽略本次版本后，相同数据不再重复提示。浏览器预览会明确提示本地模块不可用。

## 8. AI 作业导入模块接口

权威前端类型位于 `modules/assignment-import/frontend/types.ts`。

### 8.1 配置类型

```ts
interface Provider {
  id: string
  name: string
  kind: 'bailian' | 'deepseek' | 'gemini' | 'openrouter' | 'openai' | 'anthropic' | 'siliconflow' | 'custom'
  base_url: string
  model: string
  has_key: boolean
}

interface ProviderInput extends Provider {
  api_key: string
}

interface ModuleConfig {
  providers: Provider[]
  assignment_provider_id: string
  material_provider_id: string
  prompt_directory: string
}
```

`has_key` 表示存在绑定到当前服务商类型和 API Base URL 的凭据。只改名称或模型可以留空保留密钥。更换地址或协议后需重新填写密钥才能识别。

桌面配置返回 `assignment_fallback_provider_ids: string[]`，可在 `save_routing` 的 payload 同时保存首选和备用顺序。旧客户端省略此字段时保留已配置的备用顺序。桌面识别和 `POST /api/ai/analyze` 可传 `provider_ids`，对照当前路由验证本次可尝试的服务商及顺序，路由过期时要求重新打开导入。省略它时沿用单服务商行为。成功结果可通过 `provider_id` 标识实际服务商。

桌面内置 `assignment.extract` 可传 `request_id` UUID。对应的 `cancel_assignment_analysis` 接收 `{ requestId }`，中止客户端识别并尝试清理已上传临时文件。

### 8.2 配置服务

| 模块服务 | Tauri 命令 | 行为 |
| --- | --- | --- |
| `config()` | `get_config` | 返回服务商、路由和提示词目录 |
| `saveProvider(payload)` | `save_provider` | 校验类型、名称、模型和 URL；保存元数据并把密钥写入凭据管理器 |
| `deleteProvider(id)` | `delete_provider` | 删除元数据、清空引用路由并尝试删除凭据 |
| `saveRouting(assignmentId, materialId)` | `save_routing` | 保存作业识别和预留材料匹配服务商 |
| `openPromptDirectory()` | `open_prompt_directory` | 打开用户可编辑提示词目录 |

服务地址必须使用 HTTPS；只允许 `http://localhost` 或 `http://127.0.0.1` 作为本地开发例外。

### 8.3 识别能力

模块 UI 通过核心接口调用：

```ts
service.invokeModule<AiResult>(
  moduleId,
  'assignment.extract',
  { text, paths },
)
```

返回类型：

```ts
interface AiDraft {
  course_name: string
  course_id: string
  title: string
  description: string
  due_at: string | null
  submission_label: string
  submission_url: string
  submission_notes: string
  evidence: string
}

interface AiResult {
  assignments: AiDraft[]
}
```

后端在返回 UI 前会：

- 拒绝文字和文件都为空的请求；
- 校验文件扩展名和所选模型能力；
- 限制单文件 20 MB；
- 读取运行时提示词并填充日期、课程列表和公告；
- 验证模型 JSON 并删除空标题项；
- 把非法 DDL 置为 `null`；
- 仅在课程名或代码唯一匹配时填写 `course_id`。

审核确认后，`saveDrafts` 将草稿映射为核心 `Assignment`，并调用 `saveAssignmentsBatch(..., 'prompt')`。因此识别和持久化之间存在明确的人工确认边界。

## 9. 错误和副作用处理

前端一般用以下模式集中显示错误：

```ts
try {
  await service.renameFile(linkId, naming)
  await refresh()
} catch (error) {
  showToast(errorText(error))
}
```

接口不会返回统一错误码，当前稳定契约是用户可读字符串。不要在业务逻辑中依赖完整中文错误文本；如未来需要程序化分支，应新增结构化错误类型。

需要用户确认的高影响操作包括：

- 删除作业或学期；
- 恢复数据库；
- 执行文件改名；
- 提交 AI 识别和保存审核结果；
- 启用用户安装的外部模块。

## 10. 新增接口的检查清单

新增核心能力时至少同步：

1. 在 Rust 中定义可序列化输入/输出和命令；
2. 在 `src-tauri/src/lib.rs` 注册命令；
3. 在 `src/types.ts` 增加共享前端类型；
4. 在 `src/service.ts` 增加桌面实现和合理的预览实现；
5. 明确校验、事务、文件/网络副作用和删除语义；
6. 添加 Rust 单元测试，必要时补前端测试；
7. 更新本文及 [ARCHITECTURE.md](ARCHITECTURE.md)；
8. 若涉及模块公共能力，同时更新 [MODULES.md](../MODULES.md)。

### AI 导入粘贴图片

`assignmentImportService.savePastedImage(file: File): Promise<string>` 调用 `save_pasted_image(data: number[]): string`。后端只接受最多 20 MB 且具有 PNG、JPEG 或 WebP 文件头的数据，将其以随机名称保存在应用模块目录的 `assignment-import/clipboard/`，返回绝对路径。不接收调用方指定的保存路径，不上传、不写入关联记录；创建作业时仍经核心批量保存接口建立关联。浏览器预览仅生成演示路径。

### 跨平台原生运行

核心 Tauri 命令与 Snapshot 结构在所有桌面目标上保持相同，平台目录由 `app_data_dir()` 解析。AI 密钥仅由后端使用对应平台的原生凭据存储；Linux Secret Service 不可用或锁定时返回可操作的错误，不回退到模拟存储。课程选择器的绝对/相对路径拼接遵循所选根目录的路径规则，核心继续执行规范化和目录边界验证。详见 [平台支持](PLATFORMS.md)。

## 可选同步接口

桌面同步服务集中于 `src/sync/desktop.ts`，云协议类型位于 `src/sync/protocol.ts`。以下均通过 Tauri 调用，不把设备凭据返回 React；网页使用同源 HttpOnly 会话。

| Tauri 命令 | 参数及行为 |
| --- | --- |
| `sync_status` | 读取本地开关、连接、队列、游标、错误、基线数量及 `service_config_path`；从 `services.json` 解析服务，换源后不复用旧授权，不请求网络 |
| `sync_runtime_status` | 自动运行时只读取 `enabled,connected,pending,cursor`；`pending` 表示有待处理队列、基线阶段或服务兼容性检查 |
| `sync_open_service_config_directory` | 仅打开固定用户配置目录；配置损坏时仍可用，不接受任意路径，不请求网络 |
| `sync_pair_start` | `serverUrl,deviceName`，申请短时配对，轮询秘密保存在系统凭据库 |
| `sync_pair_poll` | 领取配对结果并保存设备凭据，前端不接收 Token |
| `sync_bootstrap` | `serverUrl,deviceName,bootstrapSecret`，首台设备初始化；Secret 不持久化 |
| `sync_set_enabled` | `enabled`，首次显式开启采集基线；关闭停止同步请求 |
| `sync_now` | 推送有序幂等操作、分页拉取、原子回放、确认队列；基线 begin/complete 保护周期迁移 |
| `sync_now_automatic` | 与手动同步使用同一分页与回放逻辑，返回轻量运行态；macOS 窗口不可见时取消自动操作 |
| `sync_watch_start` | `id, events`，由已启用同步的桌面原生层打开通知连接；Tauri Channel 发送 `{ type: "notice", cursor }` 或 `{ type: "closed", reason }` |
| `sync_watch_stop` | `id`，终止对应的通知连接；暂停同步和断开授权也会终止连接。macOS 主窗口关闭时由原生层兜底停止通知连接 |
| `sync_devices` | 联网查询授权设备，只有明确操作或已开启同步时调用 |
| `sync_approve_pair` | `code`，已授权设备批准新设备 |
| `sync_revoke_device` | `deviceId`，撤销指定设备，释放其待完成基线保护 |
| `sync_disconnect` | 清除本机连接，尽力注销远端；本地业务数据保留 |
| `sync_recurring_action` | `operation,payload`，联网进行云节点生成、跳过与审核补齐 |
| `sync_prepare_upload` | `fileId,expectedPath`，同步记录后核对界面路径，本机读取至多 20 MiB 加一个检测字节。返回 `{path,size,fingerprint}`，不发送内容 |
| `sync_upload_file` | `fileId,expectedPath,fingerprint,confirmed`，本次确认后重新读取并验证文件、路径、内容及设备连接，发送通过验证的同一份字节 |
| `sync_download_file` | `fileId,path,confirmed`，下载到不覆盖的绝对路径并更新本机定位及历史 |
| `sync_remove_cloud_file` | `fileId`，移除云端内容可用性，不删除元数据或本地文件 |

`DesktopSyncStatus.service_config_path` 是仅本机使用的文件位置，不进入云协议。服务地址配置与设备授权源地址分别保存；配对/初始化按用户明确操作保存所选服务，普通状态读取及安装升级只在文件缺失时初始化，不修改已有配置。格式与故障语义见[客户端服务配置](SERVICE_CONFIG.md)。

`FileAsset` 增加可选 `name` 和 `cloud_available`。远端文件没有本机定位时，内部用 `cloud://` 占位，界面展示逻辑名称；占位不交给本地文件打开程序。服务端字段覆盖顺序不使用无时区的本机 `updated_at`。完整范围和隐私限制见 [云同步指南](SYNC.md)。


## Google Drive 文件来源

`FileAsset` 新增可选 `mime`、`drive_id`、`drive_resource_key` 及 `drive_unavailable`。Drive 文件使用稳定标识 `gdrive-<Drive ID>` 和内部引用 `gdrive:<Drive ID>`；它不是本地路径。名称仅为展示元数据，可以包含斜杠，不能用于磁盘操作。

| 服务 / Tauri 命令 | 行为 |
| --- | --- |
| `service.driveRequest(action,payload)` / `drive_request` | 已配对设备显式访问 Drive 状态、授权流程、轮询、链接解析、元数据刷新和断开；暂停同步时仍可用，不触发同步 |
| `service.registerDriveFiles(files)` / `register_drive_files` | 校验并原子保存 Drive 元数据，返回文件资产 ID；与现有作业/常用文件/周期文件关联共用文件身份 |

`driveRequest('resolve_path', { folder_url, relative_path })` 调用 `POST /api/drive/files/resolve-path`。它在已授权文件夹中逐级按名称查找并返回一个 `{ file: DriveFileInfo }`，多义或不可见路径返回错误。授权流程的 `path_access` 选项可让用户选择需要授权的文件和文件夹，保持 Google 逐文件授权。

`action` 仅允许 `status`、`start`、`poll`、`resolve`、`resolve_path`、`refresh`、`disconnect`，不能传任意网址或请求路径。读取网页服务时使用已有设备授权；设备凭据不返回前端。

Drive 引用可通过原有 `linkFile` / `linkFilesBatch` 关联并设置用途、页码、章节、题号；`openFile` 在外部浏览器打开经过校验的 Drive URL。关联不创建云端内容版本，不能用于文件系统改名、定位、上传/下载或 AI 附件读取。名称和可访问状态变化记录 `metadata_refreshed` 历史。

### 按作业读取审计历史

桌面在展开详情时调用 `assignment_file_history(assignmentId)`。返回与该作业当前或历史关联文件有关的最近 150 条事件，包含已移除的关联线索。

### 按文件读取审计历史

桌面 `file_history_page` 接收 `{ fileId, before }`，`before` 为空时返回最新一页。返回 `{ items, next_before }`，每页最多 50 条，续页以同文件上一页返回的事件 ID 为锚点。文件管理界面用它查询全局快照近期历史之外的记录。

## 作业计划、本机提醒、文件批量修复和课程复用

- 计划开始时间通过作业 `custom_fields["homeworkbook.planned_start_at"]` 保存本地日期时间，沿用作业同步和备份。该保留字段计入 40 个字段的上限，设置计划时间时还可填写 39 个自定义字段。
- 桌面 `get_assignment_reminders`、`refresh_assignment_reminders` 和 `save_assignment_reminders` 返回 `{settings,mode,permission,scheduled}`。保存接收 `{settings:{on_start,due_minutes,show_title}}`。权限申请由用户点击保存启用触发。提醒设置在本机配置文件中。
- 桌面 `preview_batch_relink` 接收 `{directory,fileIds}`，返回规范化目录、候选和受影响记录。 `apply_batch_relink` 接收 `{directory,entries}`，每项带旧引用、旧解析路径、候选和扫描签名。核心重新校验关联、路径、文件状态和占用冲突，事务提交和记录 `relocated`。
- 桌面 `read_course_template`、`write_course_template` 按 `courseId` 读取或保存提交平台、链接、提交说明与命名要求，写入参数含 `template`。 `preview_semester_reuse` 接收 `{sourceSemesterId}` 并返回源数据修订号和可复制项。 `apply_semester_reuse` 接收 `{payload}`，校验修订号、目标课程冲突和新周期日期，返回学期 ID 和创建数量。所选内容在一个 SQLite 事务中写入，周期复制为暂停状态。

## 已配对桌面通过个人云识别

- `get_cloud_ai_config` 读取已配对云端的服务商状态、首选与备用顺序。Worker 路由为 `GET /api/ai/desktop/config`，由桌面设备 Bearer 授权。客户端只接收配置和凭据可用状态。
- `analyze_assignment_in_cloud` 接收 `{payload:{text,paths,request_id,provider_ids,confirm_upload,timezone}}`，通过 `POST /api/ai/desktop/analyze` 转发。无附件使用 JSON；附件使用受限 multipart 的 `input` JSON 和重复 `attachments` 文件字段，并要求 `X-AI-Upload-Confirmed: true`。使用同一取消命令，响应仍为待审核草稿。
- `POST /api/ai/providers/:id/credential/upgrade` 从已授权的同源网页提交 `{kind,base_url}`，核对目标地址后升级旧密文。云端凭据不会进入桌面 API 参数、快照或备份。


## 作业回收站与跨设备续做

| TypeScript 调用 | 桌面命令 | 行为 |
| --- | --- | --- |
| `saveAssignmentForView(payload, original?)` | `save_assignment_for_view` | 常规保存返回作业和最近字段值；周期作业沿用快照刷新 |
| `listTrashedAssignments()` | `list_trashed_assignments` | 返回回收站作业摘要 |
| `trashAssignment(id)` | `trash_assignment` | 标记移入回收站并保留作业与关联 |
| `restoreTrashedAssignment(id)` | `restore_trashed_assignment` | 清除回收站标记 |
| `purgeTrashedAssignment(id)` | `purge_trashed_assignment` | 彻底删除回收站中的作业并保留文件审计 |
| `readSharedCheckpoint(assignmentId)` | `read_shared_checkpoint` | 从已授权的个人云读取可选的位置 |
| `writeSharedCheckpoint(assignmentId, input)` | `write_shared_checkpoint` | 保存下一步说明、页码与可选逻辑关联标识 |
| `deleteSharedCheckpoint(assignmentId)` | `delete_shared_checkpoint` | 清除云端副本 |
