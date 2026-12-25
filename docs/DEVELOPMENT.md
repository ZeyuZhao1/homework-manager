# 开发指南

本文面向准备在本地运行、调试或扩展作业簿的开发者。只想使用应用，请先看[安装步骤](PLATFORMS.md#安装桌面版)和[用户手册](USER_GUIDE.md)。系统设计见 [ARCHITECTURE.md](ARCHITECTURE.md)，前后端接口见 [CORE_API.md](CORE_API.md)，外部模块协议见 [MODULES.md](../MODULES.md)。

使用自动化编程 Agent 贡献时，还应先阅读根目录 [AGENTS.md](../AGENTS.md) 和 [.agent 协作手册](../.agent/README.md)。

项目同时包含可选云端工作区 `cloud/`。`pnpm install --frozen-lockfile` 安装两个工作区依赖；构建 Worker 所需的 `esbuild`、`workerd` 安装脚本由 `pnpm-workspace.yaml` 明确允许。网页构建仍为 `pnpm build`，云端类型与本地 SQLite/R2 集成测试分别为 `pnpm cloud:check`、`pnpm cloud:test`。个人部署仅通过仓库外配置进行，不能在公开 CI 使用私人凭据；使用方式见 [云同步指南](SYNC.md)，独立部署步骤见 [Cloudflare 自托管指南](../deploy/cloudflare/README.md)。

`cloud/` 只包含服务实现与本地模拟；`deploy/cloudflare/` 包含公开占位模板和运维说明。`pnpm cloud:setup --dir <仓库外绝对目录>` 生成未填写的个人配置，`pnpm cloud:deploy --config <仓库外配置>` 必须显式选择自己的部署；`--secret SECRET_NAME` 使用交互输入，不接受密钥值参数。公开源码、CI、测试和通用客户端不能依赖维护者的部署。

桌面客户端配置是独立的 `services.json`，格式见[客户端服务配置](SERVICE_CONFIG.md)，公开模板位于 `deploy/client/services.example.json`。实现入口 `src-tauri/src/service_config.rs`；设备状态和地址绑定在 `sync.rs`，令牌留在原生凭据库。不要把实际客户端配置复制进源码或安装资源。

## 1. 环境要求

浏览器预览需要 Git、Node.js 24 或更高版本和 pnpm 11。桌面开发还需要 Rust stable、Cargo 以及对应平台的原生开发工具。

| 开发平台 | 桌面工具链 |
| --- | --- |
| Windows x64 / ARM64 | Visual Studio C++ Build Tools、Windows SDK、WebView2 Runtime。构建 ARM64 时安装对应组件 |
| macOS Apple Silicon | 提供 macOS 26 或更新 SDK 的 Xcode 或 Command Line Tools。用 `xcrun --sdk macosx --show-sdk-version` 检查 SDK 版本 |
| Linux x64 / ARM64 | GTK 3、WebKitGTK 4.1 等开发库。安装命令见[平台依赖](PLATFORMS.md#本地开发与验证) |

检查工具版本，后两项用于桌面开发。

```sh
node --version
pnpm --version
rustc --version
cargo --version
```

## 2. 安装依赖

默认克隆会检出 `main`。如需复现本页介绍的界面，可在 `git clone` 后加 `--branch ui/minimal-apple-polish`，再接仓库地址。

```sh
git clone https://github.com/ZeyuZhao1/homework-manager.git
cd homework-manager
pnpm install --frozen-lockfile
```

### macOS 桌面验证

应用的最低运行版本为 macOS 11。原生侧栏、工具栏与搜索需在桌面应用中验证，覆盖学期和课程切换、搜索及输入法、主题、窗口缩放/全屏、对话框打开时的导航阻断和辅助功能；在 macOS 26+ 检查系统 Liquid Glass，并在旧系统检查原生回退外观。待办列表和作业详情正文独立滚动时，应检查固定栏控件的窗口坐标保持稳定。另需检查缩放时的对齐、切换作业后的目标、弹窗期间的遮挡和禁用，以及应用内原有的保存和确认流程。浏览器预览无法验证 AppKit。

回归 macOS 布局时，用足够滚动两屏的作业列表，包含多行标题和较长的课程名。

- 在 1060×740 点窗口、230 点侧栏下打开靠近列表末尾的作业。确认双栏并排，选中行保持可见。扣除侧栏和页面边距后，正文宽度低于 740 点时切换到单栏。
- 缩至 710×500 点，将侧栏调至 300 点，展开和收起“筛选与视图”，检查日期范围和保存视图弹窗。在待办和作业列表中分别打开详情并返回，确认选中行与键盘焦点恢复。
- 通过原生“更多”菜单打开“保存续做位置”，检查只出现一个同名对话框，背景侧栏被禁用。关闭后确认菜单和侧栏恢复。滚动“设置 → 连接与数据”正文时，原生分段控件应保持原位。

Rust 依赖会在第一次 `cargo test` 或 Tauri 构建时由 Cargo 下载。`rusqlite` 使用 bundled SQLite，不要求系统预装 SQLite 开发库。

macOS 主窗口支持关闭后重建。Tauri 2.13 与 Wry 0.58.2 包含主窗口释放所需的原生引用计数修复。测试关窗生命周期时，应通过程序坞或菜单多次重开，并检查关窗后的 WebKit 进程、草稿和完全退出。

## 3. 运行模式

### 3.1 桌面开发模式

```powershell
pnpm desktop:dev
```

Tauri 会先执行 `pnpm dev`，Vite 固定监听 `127.0.0.1:1420`，随后启动桌面窗口。该模式访问当前系统用户的真实 SQLite、文件系统和原生凭据库。

> **调试前先检查数据目录。** 开发版与安装版使用相同的应用标识，默认共享[应用数据目录](PLATFORMS.md#系统要求与数据位置)中的 `homework.db`。写入测试请使用隔离环境和临时材料。涉及真实数据时先在应用内[导出备份](USER_GUIDE.md#备份与迁移)，数据库备份不含学习文件。

### 3.2 浏览器预览模式

```powershell
pnpm dev
```

打开终端显示的本地地址。浏览器模式使用 `homeworkbook-preview` LocalStorage 键保存示例状态，适合快速调 UI，但有以下差异：

- 不使用真实 SQLite；
- 不访问课程目录或文件元数据；
- 文件选择和系统打开操作为空实现；
- 不读取系统凭据；
- 不启动外部模块；
- AI 返回演示草稿。

预览只保存服务商配置和 `has_key` 标记，不保存 API Key；打开 AI 设置时会移除旧预览配置中的 `api_key` 字段。在线 PWA 与本地演示模式分别验证；响应式浏览器检查不能代替 PWA 安装与桌面验证。

需要重置预览数据时，在浏览器开发者工具中删除 `homeworkbook-preview`、`homeworkbook-assignment-import-preview` 和模块状态相关键。

## 4. 常用脚本

| 命令 | 作用 |
| --- | --- |
| `pnpm repository:check` | 检查版本、内置模块、本地 Markdown 文件链接与云配置隐私 |
| `pnpm dev` | 启动 Vite 浏览器预览 |
| `pnpm build` | TypeScript project build 后生成 Vite 生产资源 |
| `pnpm test` | 运行 `scripts/*.test.mjs`，覆盖列表键盘导航、移动视口、作业与同步逻辑、路径和发布脚本等 |
| `pnpm lint` | 使用 oxlint 检查 `src`、`modules` 和 `vite.config.ts` |
| `pnpm preview` | 预览已经生成的 `dist` |
| `pnpm desktop:dev` | 启动 Tauri 桌面开发模式 |
| `pnpm desktop:build` | 按当前系统生成 Windows NSIS、macOS DMG 或 Linux DEB / AppImage |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 运行 Rust 库测试 |

系统打印直接内置，默认入口不需要安装模块。点击打印时在当前主窗口后台准备文件，直接调用系统打印对话框；没有额外页面或窗口。`vite.config.ts` 在开发时提供本地 PDF.js 字体/解码资源，构建时把同一资源集写入 `dist/pdfjs/`；渲染库和 Worker 按需加载。验证应覆盖点击后不导航/不创建窗口、打印媒体仅含所选文件（主界面与弹窗不可混入）、多页及中文 PDF、图片、密码重试/取消、文件丢失/损坏/超限、重复准备、原生调用失败以及 `afterprint` 清理。未发出 `afterprint` 的原生 WebView 会保留单份隐藏文档至下一次打印或应用关闭；不能在接口刚返回时提前删除。各平台仍需用真实原生对话框验收打印机选择、页码、份数和单双面。浏览器中模拟 IPC 的测试不等同桌面集成验证。可选外部实现的协议、渲染与客户端认证应在其独立项目验证。

完整本地验证：

```powershell
pnpm install --frozen-lockfile
pnpm repository:check
pnpm lint
pnpm test
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml --lib
pnpm desktop:build
```

`pnpm lint` 当前可能报告 React Fast Refresh 或 effect 中同步更新状态的 warning；退出码为 0 时不会阻塞构建。新增代码不应引入 error，并应尽量减少现有 warning。

## 5. 源码导航

### 5.1 修改用户界面

- 导航、筛选、应用级刷新：`src/App.tsx`；
- 文件页和设置页：`src/pages.tsx`；
- 作业表格和详情：`src/ui.tsx`；
- 编辑器/抽屉：`src/dialogs.tsx`、`src/optimizedDialogs.tsx`；
- 全局样式：`src/App.css`；
- 前端共享类型：`src/types.ts`。

组件不应直接访问 SQLite 或自己散落 `invoke`。需要后端能力时先扩展 `src/service.ts`。

UI 回归应至少覆盖 320×568、390×844、568×320、844×390、768×1024、980×650、1200×800、1440×900 和 2560×1080 的内容视口，并在 680/780/1200px 断点附近复查。检查浅深主题、长标题/路径/链接、空学期、批量作业搜索、触屏文件菜单、Esc/Tab/焦点恢复，以及浮层底部按钮始终可达。浏览器可模拟布局与预览数据交互；标题栏、真实文件系统、凭据、打印及外部模块仍需在原生桌面环境单独验证。

### 5.2 修改核心数据

- 表结构、启动初始化和快照：`src-tauri/src/db.rs`；
- 文件关联、浏览、搜索和改名：`src-tauri/src/files.rs`；
- 命令注册：`src-tauri/src/lib.rs`；
- 前端映射：`src/types.ts`、`src/service.ts`。

改变 schema 时必须考虑：

1. 新安装建表；
2. 旧数据库升级；
3. 版本 1–7 备份恢复后的结构检查、暂存迁移与同步隔离；
4. `PRAGMA user_version`；
5. Snapshot 序列化兼容；
6. Rust 测试中的最小测试 schema。

当前迁移主要采用 `CREATE TABLE IF NOT EXISTS` 和兼容更新；复杂变更应引入明确的顺序迁移，而不是继续叠加隐式语句。

### 5.3 修改内置 AI 模块

模块全部源码位于 `modules/assignment-import/`：

- `backend.rs`：能力实现、配置、凭据和服务商 HTTP；
- `frontend/`：入口、审核抽屉、设置卡和模块服务；
- `provider-presets.json`：新增服务商时的默认地址/模型；
- `prompts/`：编译进程序的默认提示词；
- `module.json`：内置描述符元数据。

模块版本应与应用版本保持一致。详细约定见 [模块 README](../modules/assignment-import/README.md)。

### 5.4 新增外部模块能力

若能力可由独立进程完成，优先保持外部模块协议。入口可以是原生 EXE，也可以是无需编译的 PowerShell `.ps1`：

1. 在 `MODULES.md` 定义输入/结果；
2. 在模块清单声明能力；
3. 使用 `service.invokeModule` 调用；
4. 对任何数据库写入或文件改名增加核心审核和执行接口；
5. 添加资源限制和失败路径测试。

外部模块当前不能动态注入 React UI。若需要完整 UI，只能新增编译期内置模块或在核心界面中增加通用能力 UI。

PowerShell 模块使用 `runtime: "powershell"` 和 `entrypoint` 清单字段，由 Windows PowerShell 5.1 以非交互模式执行。脚本源码应使用 ASCII 或带 BOM 的 UTF-8，stdout 必须只有协议 JSON。协议、输入输出示例与手工验证方式见 [MODULES.md](../MODULES.md)。外部模块在独立仓库维护，安装到 AppData；本仓库仅跟踪两个内置模块。

## 6. 新增 Tauri 命令

推荐顺序：

1. 在 `db.rs`、`files.rs` 或合适的新模块中定义序列化类型；
2. 实现不依赖 `State` 的内部函数，方便单元测试；
3. 用薄的 `#[tauri::command]` 包装内部函数；
4. 在 `src-tauri/src/lib.rs` 的 `generate_handler!` 注册；
5. 在 `src/types.ts` 增加 TypeScript 类型；
6. 在 `src/service.ts` 增加桌面调用和浏览器预览行为；
7. 在 UI 中只调用服务；
8. 更新 [CORE_API.md](CORE_API.md)。

所有写命令都应明确：输入校验、事务边界、级联影响、文件系统补偿、错误信息和用户确认位置。

## 7. 测试策略

### 7.1 Rust 单元测试

现有测试覆盖：

- 作业批量保存与共享附件的事务性；
- 数据库备份和恢复；
- 文件冲突与安全撤回；
- 模块清单路径和 ID 校验；
- AI 输出解析、课程匹配和无效 DDL；
- 提示词迁移与占位符；
- 各服务商文件能力；
- 兼容 Chat Completions、Gemini GenerateContent 和 Claude Messages 的请求结构；
- 模拟 HTTP 响应和超时。

运行单个测试：

```powershell
cargo test --manifest-path src-tauri/Cargo.toml --lib modules::builtin_registry::assignment_import::tests::unknown_course_requires_review
```

涉及文件系统的测试应使用随机临时目录，并在完成后清理；不要依赖开发者真实课程目录。

### 7.2 前端验证

`pnpm test` 包含保存回执后快照失败、操作 ID 重试、状态字段补丁、跨时区和夏令时的回归。

当前仓库没有独立前端测试框架，最低要求是：

```powershell
pnpm lint
pnpm test
pnpm build
```

对交互改动还应在浏览器预览中检查布局，并在 Tauri 桌面模式验证至少一个真实后端流程。涉及文件改名时使用临时文件，不要使用唯一副本。

### 7.3 发布构建

`pnpm desktop:build` 是本地端到端打包检查。release profile 开启体积优化、LTO、单 codegen unit、strip 和 `panic=abort`，因此首次构建会比开发编译慢。

## 8. 数据和凭据调试

### 8.1 不要提交的内容

- `node_modules/`；
- `dist/`；
- `src-tauri/target/`；
- 本地 `homework.db`、WAL/SHM 和备份；
- AppData 下的自定义提示词；
- API Key、访问令牌或带敏感正文的模型日志；
- 本地课程文件。

### 8.2 重置开发数据

优先在应用中建立新的测试学期或恢复备份。若必须手工重置，应先关闭所有作业簿进程并备份准确的 AppData 目录；数据库、WAL 和 SHM 是一个整体，不能在应用运行时随意删除其中一部分。

### 8.3 API Key

AI 服务名为 `app.homeworkbook.local.ai-provider-v1`，账户键使用服务商 UUID，凭据附带类型和规范化地址。应用只返回 `has_key`，不会把已保存密钥重新展示到前端。删除服务商会尝试删除对应凭据。

## 内置模块与仓库边界

- `modules/assignment-import/`：AI 解析、服务商与审核界面；
- `modules/recurring-assignments/`：周期规则、私有表、调度、时间线及前端服务；
- `modules/registry.rs`：编译期后端注册，前端由 `src/moduleRegistry.ts` 发现；
- `src/ImportInbox.tsx` / `src-tauri/src/import_sync.rs`：通用外部导入审核；
- `src/printing.tsx`：默认系统打印入口与可选外部打印模块界面。
- `src/systemPrint.ts`、`src-tauri/src/printing.rs`：本地文档准备及原生系统打印调用。

运行 `pnpm repository:check` 检查 Git 跟踪的模块白名单、应用/模块版本一致性和本地 Markdown 文件链接。`.gitignore` 阻止意外添加其他模块；检查脚本也会拒绝强制添加的非白名单模块。不要上传数据库、备份、实际课程文件或凭据。

## 9. 常见问题

### Vite 端口被占用

开发服务器使用固定端口 1420。结束占用进程后重试；不要随意改端口而不同步 `src-tauri/tauri.conf.json` 的 `devUrl`。

### Windows 链接器或 `windows.h` 相关错误

确认 Visual Studio Installer 中已安装“使用 C++ 的桌面开发”和 Windows SDK，然后从新的终端运行构建。

### 缺少 WebView2

安装 Evergreen WebView2 Runtime 后重新启动应用。

### Rust 构建时间很长

首次 release 构建会完整编译 Tauri、reqwest 和对应平台依赖。后续增量构建通常更快；不要删除 `src-tauri/target` 作为普通排错第一步。

### AI 配置存在但提示没有 Key

桌面数据库只保存服务商元数据。请检查当前系统用户的[原生凭据库](PLATFORMS.md#系统要求与数据位置)是否可用，以及调用方式和服务商地址是否正确。换系统账户或迁移到新设备后，按需重新配置本机密钥。

### 浏览器预览正常但桌面失败

预览服务绕过了 Rust 和本地系统集成。检查 Tauri 终端错误，并直接运行相关 Rust 测试；不要把预览成功当作桌面集成通过。

## 10. Pull Request 前检查

```powershell
git diff --check
pnpm repository:check
pnpm lint
pnpm test
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

若改动影响打包，再运行 `pnpm desktop:build`。PR 描述应包含用户可见变化、数据/文件副作用、验证命令和必要的迁移说明。

## 多平台原生 CI

`ci.yml` 与 `release.yml` 复用 `build-desktop.yml`，每个平台均原生执行 Rust 测试、系统凭据往返测试和桌面打包，并验证二进制架构。Windows/macOS/Linux 的安装包目标分别由平台 Tauri 配置控制。常规 Rust 单测默认忽略需要解锁凭据存储的 `native_credential_roundtrip`；该测试由 CI 另外执行。详见 [平台支持](PLATFORMS.md) 和 [发布指南](RELEASING.md)。

### 在 Apple Silicon 上检查安装包

下面的命令显式指定 ARM64 目标。使用锁定的 Cargo 依赖构建，在生成的 DMG 中检查应用签名和启动行为。只运行 `pnpm desktop:build` 时，输出目录少一层目标名称，详见[各平台构建路径](PLATFORMS.md#本地开发与验证)。

```sh
node node_modules/@tauri-apps/cli/tauri.js build --target aarch64-apple-darwin -- --locked
python3 scripts/check-macos-startup.py src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/作业簿_0.7.7_aarch64.dmg
```

文件名中的 `0.7.7` 请按本次构建版本替换。检查脚本只读挂载指定镜像，在临时数据目录中测试首次启动、格式 8 至 10 迁移、当前格式 11 打开和未来格式 99 原样保留，最后卸载镜像。GitHub Actions 的 macOS 构建也会执行这项检查。
