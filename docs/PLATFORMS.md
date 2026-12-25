# 桌面平台与原生构建

[项目首页](../README.md) · [用户手册](USER_GUIDE.md) · [下载最新版](https://github.com/ZeyuZhao1/homework-manager/releases/latest)

## 安装桌面版

在 GitHub Release 的 **Assets** 中按系统和处理器选择一个安装文件，另下载 `SHA256SUMS.txt` [核对文件](../SECURITY.md#发布文件验证)。`Source code` 是源码压缩包。升级前可先[导出备份](USER_GUIDE.md#备份与迁移)，并单独保存学习文件。

| 系统 | 如何判断架构 | 如何安装 |
| --- | --- | --- |
| macOS | 「关于本机」显示 Apple 芯片时选 `macos-arm64.dmg`。目前没有 Intel 版 | 打开 DMG，将「作业簿」拖到「应用程序」，推出镜像后从「应用程序」启动 |
| Windows | 在「设置 → 系统 → 系统信息」查看系统类型。x64 处理器选 `windows-x64`，ARM 处理器选 `windows-arm64` | 运行 `installer.exe` 结尾的文件，按中文安装向导操作。也可直接运行 `portable.exe` 结尾的便携版，两种版本共享当前用户的数据目录 |
| Linux | 运行 `uname -m`，`x86_64` 对应 `linux-x64`，`aarch64` 对应 `linux-arm64` | Debian 系发行版可用包管理器安装 `.deb`。使用 `.AppImage` 时先在文件属性中允许作为程序执行，再启动 |

第一次打开后，可直接[添加课程和作业](USER_GUIDE.md#添加课程和作业)。如果需要手机访问，另行[部署并连接个人云](SYNC.md#初次连接与设备授权)。

## 原生构建目标

平台适配覆盖核心作业管理、周期作业、文件关联/浏览/重命名、备份恢复、AI 导入、粘贴图片及内置系统打印。外部打印模块、学校客户端及依赖 PowerShell 的模块仍需独立适配；外部原生模块需要匹配当前操作系统和 CPU 架构。

系统打印通过 Tauri/Wry 使用 Windows WebView2、macOS `NSPrintOperation`（macOS 11+）及 Linux WebKitGTK `PrintOperation` 的打印对话框。打印机及参数由系统负责；Linux 需要图形会话及系统中可用的打印服务/队列。支持格式及文档大小限制见 [打印说明](USER_GUIDE.md#打印)。跨平台 API 接入不代表所有原生对话框与真实打印已实机验证。

这里描述的是源码及 workflow 的构建目标，不代表尚未运行的 GitHub 构建或各平台图形界面已经通过实机验证。已发布版本的实际支持范围以其 Release 资产为准。

| 目标 | Rust target | GitHub runner | 分发格式 |
| --- | --- | --- | --- |
| Windows x64 | `x86_64-pc-windows-msvc` | `windows-2022` | NSIS `.exe`、便携 `.exe` |
| Windows ARM64 | `aarch64-pc-windows-msvc` | `windows-11-arm` | NSIS `.exe`、便携 `.exe` |
| macOS ARM64 | `aarch64-apple-darwin` | `macos-26`（Apple Silicon） | `.dmg` |
| Linux x64 | `x86_64-unknown-linux-gnu` | `ubuntu-24.04` | `.deb`、`.AppImage` |
| Linux ARM64 | `aarch64-unknown-linux-gnu` | `ubuntu-24.04-arm` | `.deb`、`.AppImage` |

矩阵由 `scripts/desktop-targets.mjs` 统一定义。每个 runner 原生执行对应架构的 Rust 单元测试与构建；`check-native-host.mjs` 拒绝使用架构不匹配的 Node/Rust 工具链。分发前额外读取 PE/ELF/Mach-O 文件头校验架构。Windows ARM64 指应用本体为 ARM64；NSIS 安装引导程序本身可能通过 Windows 的兼容机制运行。

同一版本标签固定所有平台的源码与应用版本。macOS 的 AppKit 桥接和 SDK 要求只适用于 macOS 目标。Windows 与 Linux 继续使用共享桌面界面，无需 Apple 工具链。三端继续共用业务与数据格式。

## 系统要求与数据位置

- Windows x64：Windows 10/11；Windows ARM64：Windows 11 ARM64。需要 WebView2（NSIS 安装程序可按 Tauri 默认流程安装，便携版需系统已具备）。
- macOS ARM64：Apple Silicon，最低系统版本配置为 macOS 11。使用系统 WebKit、原生窗口、侧栏和工具栏，提供 macOS 原生应用菜单、工作区操作与菜单栏入口。macOS 26 及以上由系统为标准控件呈现 Liquid Glass；macOS 11–15 使用该系统的原生控件外观。应用内容与编辑仍由 React 提供。当前配置使用 ad-hoc 签名，不包含 Apple Developer ID 签名或公证；首次打开可能受到 Gatekeeper 限制。正式面向广泛用户分发时应另行配置签名与公证。
- Linux 安装包使用符合 Debian 规则的 ASCII 包名 `homework-manager`，应用内部仍显示“作业簿”。
- Linux：构建基线为 Ubuntu 24.04（glibc 2.39），需要 GTK 3、WebKitGTK 4.1、D-Bus 及可用图形会话。其他发行版需要提供兼容运行库；AppImage 不保证兼容比构建基线更旧的 glibc。Wayland 可能由窗口管理器决定窗口位置，应用不会因定位被拒绝而保持隐藏或退出。

使用 Tauri 的 `app_data_dir()`，不硬编码跨系统保存路径：

| 系统 | 默认应用数据根目录 | API Key |
| --- | --- | --- |
| Windows | `%APPDATA%\app.homeworkbook.local` | Windows Credential Manager |
| macOS | `~/Library/Application Support/app.homeworkbook.local` | macOS Keychain |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/app.homeworkbook.local` | Secret Service（如 GNOME Keyring 或兼容的 KWallet） |

`homework.db`、`modules/` 和粘贴图片均相对于该目录保存。跨系统恢复数据库时，请另行迁移学习文件，并为每门课程重新指定本机目录。课程目录内的相对引用可随目录恢复，目录外的绝对路径和单独移动的文件可能需要[批量修复](USER_GUIDE.md#备份与迁移)。密钥不进入数据库备份，在另一台设备上需重新配置。

客户端服务地址位于同目录的 `services.json`，独立于程序安装位置；正常安装更新不覆盖已有文件。`sync-device.json` 记录设备身份及授权所绑定的服务，Token 仍留在上表的凭据库。跨设备复制服务文件不复制授权；详见[客户端服务配置](SERVICE_CONFIG.md)。

Linux 必须运行并解锁 Secret Service；不可用时 AI 密钥保存/读取会失败，不回退到模拟后端或明文文件。手动录入和文件管理仍可使用。

## 本地开发与验证

所有平台需要 Node.js 24+、pnpm 11 和 Rust stable。Windows 还需要 Visual Studio C++ 工具链（ARM64 安装对应编译组件）；macOS 构建需要 Apple 工具链和 macOS 26 或更高版本的 SDK（可通过相应版本的 Xcode 或 Command Line Tools 提供）；运行最低版本仍为 macOS 11。

Ubuntu 构建依赖与原生密钥测试依赖：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf libdbus-1-dev gnome-keyring dbus-x11 xdg-utils
```

```bash
pnpm install --frozen-lockfile
pnpm repository:check
pnpm lint
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
node node_modules/@tauri-apps/cli/tauri.js build -- --locked
```

需要传入 Cargo 参数时直接调用项目内的 Tauri CLI，保留 `-- --locked`；不要依赖 Windows 下 pnpm 脚本的分隔符转发行为。带目标的示例：`node node_modules/@tauri-apps/cli/tauri.js build --target aarch64-pc-windows-msvc -- --locked`。

Tauri 自动合并 `tauri.<平台>.conf.json`，无需手动修改 NSIS 为 DMG/DEB。一般构建写入 `src-tauri/target/release/`；显式传入 `--target <triple>` 时写入 `src-tauri/target/<triple>/release/`。

`native_credential_roundtrip` 是需解锁系统凭据存储的独立集成测试，默认忽略，CI 显式执行。测试只使用随机条目和合成测试值，完成后删除条目，不读写用户的模型凭据：

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib native_credential_roundtrip -- --ignored
```

CI 的 Linux 任务在独立 `dbus-run-session` 内启动并解锁 GNOME Keyring；这只建立 runner 上的测试会话，不是应用启动时自动创建或解锁用户的钥匙串。

## GitHub Actions 打包分发

- [Validate](../.github/workflows/ci.yml) 在 PR 和 main 推送时调用 `build-desktop.yml`，执行五个平台的原生测试、凭据往返测试、打包和架构检查，上传 14 天有效的 Actions artifacts。手动运行可选择 `macos_only`，只验证 macOS ARM64。
- `release.yml` 在推送版本标签时调用同一个构建 workflow。解析并固定一个源码 SHA，所有平台检出同一提交；标签版本与项目版本必须一致。
- 只有五个平台全部成功，发布任务才合并九项资产、验证文件非空和清单完整、生成统一 `SHA256SUMS.txt`，随后创建同一个 GitHub Release。任何平台失败不会先发布部分平台。
- 当前 workflow 不需要 Apple 开发者账号或签名密钥，但 macOS 包仅为 ad-hoc 签名。CI 编译、单元测试和凭据测试通过仍不能替代安装、文件对话框、剪贴板、窗口及桌面环境的实机烟雾测试。

原生 runner 以 GitHub 官方提供的架构为准；仓库/组织需要具备所选 ARM runner 的使用权限。矩阵未使用 QEMU 或 Rosetta 来伪装原生测试。

## 历史验证记录（2026-10-27）

在 Debian 13 x64 云环境中通过了前端 lint/build（保留 21 条现有 lint warning）、7 项 Node 路径/发布测试、45 项常规 Rust 测试，以及独立 D-Bus / GNOME Keyring 会话中的真实凭据往返测试。Linux x64 调试版二进制、合法 DEB 元数据和 AppImage 打包已验证；这些调试产物不是基于 Ubuntu 24.04 构建的正式发行包。

本地开发库安装在独立 sysroot，首次 AppImage 打包的 GTK 插件因此找不到系统模块目录；对已构建的二进制单独执行打包时，使用 `PKG_CONFIG_SYSROOT_DIR=/ APPIMAGE_EXTRACT_AND_RUN=1 pnpm tauri bundle --debug --bundles appimage` 后成功。workflow 安装标准系统开发包，不使用该本地 sysroot。

三个平台配置通过 Tauri JSON Schema 检查，三个 workflow 通过 actionlint。各平台图形界面、安装与用户流程仍需实机验证。原生矩阵的执行结果以 [Actions 记录](https://github.com/ZeyuZhao1/homework-manager/actions/workflows/ci.yml)为准。推送到 main 会构建并上传 artifact，正式发布还需要新的版本标签。
