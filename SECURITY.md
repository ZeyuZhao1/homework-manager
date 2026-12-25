# 安全策略

仅当前最新发布版本接受安全修复。请从项目的 [GitHub Releases](https://github.com/ZeyuZhao1/homework-manager/releases/latest) 获取程序。

## 报告漏洞

请通过[维护者 GitHub 个人资料](https://github.com/ZeyuZhao1)中提供的联系方式私下报告，说明受影响版本、平台、影响范围和最小复现步骤。请使用虚构数据，避免发送真实数据库、课程文件、访问令牌或完整请求响应。

请勿在公开 Issue、PR 或讨论中披露攻击步骤和敏感数据。维护者会确认收到报告，评估影响后协调修复与披露。

## 发布文件验证

下载程序和**同一 Release** 的 `SHA256SUMS.txt`。在下载目录运行与系统对应的命令，将示例文件名替换成实际下载的文件名。

| 系统 | 计算 SHA-256 的命令 |
| --- | --- |
| Windows PowerShell | `Get-FileHash -Algorithm SHA256 .\homework-manager-v0.7.7-windows-x64-installer.exe` |
| macOS | `shasum -a 256 homework-manager-v0.7.7-macos-arm64.dmg` |
| Linux | `sha256sum homework-manager-v0.7.7-linux-x64.AppImage` |

在清单中找到**文件名完全相同**的一行，逐位比较哈希值，字母大小写可忽略。若找不到文件名或值不一致，请停止安装，检查版本、系统和架构，再从发布页重新下载。自行从分支构建的程序应使用自己的校验值。

哈希校验用于检查文件与发布清单是否一致。macOS 包使用 ad-hoc 签名，未使用 Developer ID 或 Apple 公证。Windows 安装包未配置发行证书。详见[平台支持](docs/PLATFORMS.md)。

## 信任边界

- **本地数据。** 桌面 SQLite 和备份可能包含作业正文、文件路径、历史和回执。关联已有文件时保留原位置。实际文件、提示词和密钥需与数据库分开管理，详见[备份与迁移](docs/USER_GUIDE.md#备份与迁移)。
- **桌面凭据。** 桌面 API Key 和设备授权保存在 Windows Credential Manager、macOS Keychain 或 Linux Secret Service，不写入 SQLite、备份或日志。
- **AI 识别。** 用户点击「开始识别」后，选中的内容才会发送给服务商。若配置了备用顺序，同一份内容可能发给多家服务商。取消操作无法撤回已送达的请求。模型生成草稿，用户审核后才保存。
- **个人同步。** 默认关闭。启用后，记录同步与附件内容上传分开进行，每次上传附件内容都需确认。授权网页配置的 AI 密钥独立加密保存于私有对象存储，桌面密钥不会自动上传。详见[同步范围](docs/SYNC.md#客户端和范围)和[云端密钥管理](docs/SYNC.md#ai-与身份恢复)。
- **外部模块。** 用户安装的本地程序以当前系统用户权限运行。请先核实来源和哈希。协议中的路径限制、能力检查和超时只约束宿主调用，无法隔离外部程序对用户资源的访问。详见[模块协议](MODULES.md)。

## 云服务归属与公开仓库

同步和网页版需要使用者在自己的 Cloudflare 账户中部署并管理权限、费用和备份。仓库仅提供代码和占位模板，不提供维护者的服务入口或设备授权。详见[自托管指南](deploy/cloudflare/README.md)。

把实际部署配置保存在仓库外，认证值使用 Worker Secrets 或系统凭据库。不要将私人服务地址、资源标识、OAuth 配置或管理凭据写入源码、公开 Actions、安装包和截图。公共 CI 只使用本地模拟。`pnpm repository:check` 会检查常见泄露迹象，提交前仍需人工查看差异。
