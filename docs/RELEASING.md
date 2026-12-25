# 发布指南

项目使用语义化版本、不可变 Git 标签和 GitHub Actions 发布原生桌面资产。正式流程为 `.github/workflows/release.yml`，复用 `.github/workflows/build-desktop.yml`；目标由 `scripts/desktop-targets.mjs` 定义。支持范围、原生 runner 和签名限制见 [平台支持](PLATFORMS.md)。旧发行版仍以原有 Release 资产为准，不移动公开标签。

## 1. 版本与发布前检查

同步以下文件中的应用/模块版本：

- `package.json`；
- `src-tauri/tauri.conf.json`；
- `src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock`；
- `modules/assignment-import/module.json`；
- `modules/recurring-assignments/module.json`；
- CHANGELOG 和文档中对应的源码版本示例。

[项目首页](../README.md)的下载表指向已发布的安装包。新 Release 的附件可用后再更新下载表、校验清单和[哈希示例](../SECURITY.md#发布文件验证)，同步移除已发布功能的分支限定说明。

平台 Tauri 配置只覆盖平台差异，不重复声明应用版本。标签必须采用 `vMAJOR.MINOR.PATCH`，与应用版本一致。

```bash
git status --short --branch
git fetch origin --tags
git log -5 --oneline --decorate
pnpm install --frozen-lockfile
pnpm repository:check
pnpm lint
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
node node_modules/@tauri-apps/cli/tauri.js build -- --locked
```

确保没有无关改动，本地包含远端最新代码，目标标签未存在。单个平台本地通过不能替代其他平台验证。CI 会在 Windows x64/ARM64、macOS ARM64、Linux x64/ARM64 上原生执行测试、真实凭据往返测试、打包及架构检查。macOS CI 还会挂载实际 DMG，用独立数据目录检查应用启动、数据库迁移和较新格式数据库保留。发布前仍需在目标桌面环境执行安装、启动、文件对话框、剪贴板、备份恢复和卸载烟雾测试。

手动运行 Validate 时可勾选 `macos_only`，只构建所选分支的 macOS ARM64 包。推送 main 和发布版本标签仍构建全部平台。

## 2. 创建新版本

仅在用户明确授权提交、推送与发布后执行。先逐项暂存并检查本次发布的文件。下面的命令从 `package.json` 读取待发布版本，如果本地已有同名标签就停止。

```bash
(
  set -e
  version=$(node -p "require('./package.json').version")
  tag="v$version"
  if git show-ref --verify --quiet "refs/tags/$tag"; then
    echo "标签 $tag 已存在"
    exit 1
  fi
  git diff --cached --check
  git commit -m "Release $tag"
  git tag -a "$tag" -m "Release $tag"
  git push --atomic origin HEAD:main "refs/tags/$tag"
)
```

推送标签后：

1. 解析标签，检查版本，并固定该标签提交的完整 SHA；
2. 五个原生 runner 检出同一 SHA，检查本机 Node/Rust 架构；
3. 安装依赖，检查仓库、前端 lint、Node 测试和 Rust 测试；
4. 单独运行 `native_credential_roundtrip`，Linux 在独立 D-Bus / GNOME Keyring 会话中执行；
5. 根据平台 Tauri 配置构建 NSIS、DMG、DEB / AppImage；
6. 检查 PE/ELF/Mach-O 架构，收集对应平台的安装包并上传 Actions artifact；
7. **仅全部构建成功后**合并所有平台资产，验证完整清单和非空文件，生成一个 `SHA256SUMS.txt`；
8. 由唯一的 publish job 创建同一个 GitHub Release 并上传所有资产。

构建任务只有 `contents: read` 权限，只有 publish 任务获得 `contents: write`。同标签发布使用 concurrency 串行运行，避免并发任务争抢上传。

## 3. 发布资产

版本 `<版本>` 预期有九项程序/安装包，外加一个统一校验清单：

```text
homework-manager-v<版本>-windows-x64-installer.exe
homework-manager-v<版本>-windows-x64-portable.exe
homework-manager-v<版本>-windows-arm64-installer.exe
homework-manager-v<版本>-windows-arm64-portable.exe
homework-manager-v<版本>-macos-arm64.dmg
homework-manager-v<版本>-linux-x64.deb
homework-manager-v<版本>-linux-x64.AppImage
homework-manager-v<版本>-linux-arm64.deb
homework-manager-v<版本>-linux-arm64.AppImage
SHA256SUMS.txt
```

`prepare-release-assets.mjs` 要求架构匹配、各平台只有一份预期安装包；聚合步骤拒绝缺失、多余、空文件或其他版本的资产。清单格式为 `<小写 SHA-256>  <文件名>`，按文件名排序。

macOS 当前使用 ad-hoc 签名，未配置 Developer ID 或 Apple 公证，不应把它描述为已公证安装包。Windows 安装包也未配置发行证书。配置发行签名或公证时，所需凭据应留在仓库外。

## 4. 发布后验证

确认 workflow 为 success，五个平台使用同一目标 SHA，Release 不是 draft/prerelease，十项资产完整且非空。将九份文件和同一版本的 `SHA256SUMS.txt` 放在一个目录中，进入该目录校验全部文件。

```bash
sha256sum -c SHA256SUMS.txt
```

macOS 可使用 `shasum -a 256 -c SHA256SUMS.txt`。仅核对一份文件时，请参考[单文件校验示例](../SECURITY.md#发布文件验证)。更新首页后，核对下载表中九个安装文件和校验清单的链接均指向同一 Release，并与 `scripts/desktop-targets.mjs` 生成的名称一致。

Windows 需核对简体中文 NSIS 安装与卸载界面。安装烟雾测试至少覆盖：新建与编辑作业、关联临时材料、打开文件和目录、重命名及撤回、AI 密钥保存后重启读取、粘贴截图、周期作业、导出/恢复数据库，以及窗口控制。Linux 应验证 X11 和 Wayland，macOS 验证原生窗口、侧栏、工具栏、搜索和模态对话框期间的导航阻断，并分别在 macOS 26+ 与受支持的旧系统检查外观和交互。macOS 构建使用 26 或更新 SDK，CI 使用 `macos-26` ARM64；最低运行版本为 macOS 11。跨系统恢复后原文件绝对路径通常失效，需要重新定位；数据库备份不包含凭据或实际文件。

## 5. 失败与重建

任一平台失败时，其他成功平台的 Actions artifacts 仍可用于排查；不会提前生成部分平台的 Release。先修复问题并重新运行 CI。源码变更应使用新的版本与标签，不移动已公开标签。

仅当源码标签正确、失败原因是 runner/下载/上传的暂时故障时，允许重新构建同一不可变标签：

```bash
gh workflow run release.yml --ref "${RELEASE_TAG:?请指定已有的发布标签}" -f release_tag="$RELEASE_TAG"
```

执行 workflow 的 ref 与输入标签必须相同。旧标签仍使用其提交中的旧 workflow，不应把本轮多平台脚本强行用于缺少这些脚本的旧版本。上传失败可能留下不完整 Release，此时先标记为预发布并调查，不能把构建阶段的完整性门禁描述为 GitHub 多文件上传的原子事务。

发布后发现问题时保留标签与审计记录，在 Release 中说明问题，并发布新的修复版本。不要删除用户数据库或重写历史作为回滚方式。

## 个人云端与通用安装包

公开发布流程只构建通用客户端，不连接或更新任何个人 Cloudflare 服务，不向构建传入实际服务地址、Cloudflare 管理 Token、OAuth 配置或设备授权。服务地址由用户安装后在运行时填写，默认同步关闭。

客户端读取用户数据目录中的 `services.json`，发布包不可将其作为 bundled resource 安装或覆盖；保持 `app.homeworkbook.local` 应用标识，升级只在文件缺失时从旧连接迁移。版本升级应验证已有文件逐字节保留、旧配对仍可读取，以及换源不转发旧授权。不要通过“先卸载并清除应用数据”的方式模拟保留配置更新。见[客户端配置契约](SERVICE_CONFIG.md)。

云服务由每位使用者按[自托管指南](../deploy/cloudflare/README.md)在自己的账户独立部署。私有配置、Secrets、打包后的个人部署模块、部署日志及个人数据库不能作为 Release 或 Actions artifact 上传。实际部署自动化应另置于使用者自己的私有运维仓库。
