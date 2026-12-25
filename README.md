<p align="center">
  <img src="src-tauri/icons/128x128.png" width="80" alt="">
</p>

<h1 align="center">作业簿　Homework&nbsp;Manager</h1>

<p align="center">本地优先的大学作业管理应用。按截止时间查看作业，关联题目和解答，记录提交结果。</p>

<p align="center">
  <a href="https://github.com/ZeyuZhao1/homework-manager/releases/latest"><strong>下载最新版</strong></a> ·
  <a href="docs/USER_GUIDE.md">用户手册</a> ·
  <a href="docs/SYNC.md">同步与网页版</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview.png" alt="待办清单按截止时间排列，右侧展示校园导览作业的提交要求、题目材料和解答">
</picture>

*当前分支的浏览器预览使用虚构数据。macOS 桌面版使用[原生侧栏和工具栏](docs/USER_GUIDE.md#macos-操作)。*

## 下载与安装

桌面版可以离线使用，无需注册账号、配置 AI 或部署服务器。下表链接到 [v0.7.7](https://github.com/ZeyuZhao1/homework-manager/releases/tag/v0.7.7) 的安装文件。此版本尚未包含当前分支的 macOS 默认双栏、窄窗筛选和列表定位改进。

| 系统 | x64 | ARM64 |
| --- | --- | --- |
| macOS 11+ | 暂无 Intel 版 | [DMG](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-macos-arm64.dmg) |
| Windows | [安装](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-windows-x64-installer.exe) · [便携](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-windows-x64-portable.exe) | [安装](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-windows-arm64-installer.exe) · [便携](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-windows-arm64-portable.exe) |
| Linux | [DEB](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-linux-x64.deb) · [AppImage](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-linux-x64.AppImage) | [DEB](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-linux-arm64.deb) · [AppImage](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/homework-manager-v0.7.7-linux-arm64.AppImage) |

macOS 版适用于 Apple Silicon，采用临时签名，尚未经过 Apple 公证。Windows 需要 WebView2。Linux 以 Ubuntu 24.04 为构建基线。

[安装步骤与平台要求](docs/PLATFORMS.md#安装桌面版) · [下载 SHA256SUMS.txt](https://github.com/ZeyuZhao1/homework-manager/releases/download/v0.7.7/SHA256SUMS.txt) · [如何校验文件](SECURITY.md#发布文件验证)

## 从第一份作业开始

1. **添加课程。** 在「设置 → 学习组织」选择或添加学期，添加一门课程。已有课程文件夹可以直接选用。
2. **记下要求。** 点「新建作业」，选择课程、填写标题。截止时间、提交链接和要求可以稍后补充。
3. **关联材料。** 打开详情，添加题目和自己的解答。文件留在原目录，下次从作业里点文件名就能打开。
4. **确认提交。** 写完先标为「待提交」。在课程平台提交成功后，再标为「已提交」。桌面版可在「更多 → 提交检查」核对文件、保存回执。

## 常用功能

| 想做什么 | 从哪里开始 |
| --- | --- |
| 看本周截止日期，安排开始时间 | [待办、日历与提醒](docs/USER_GUIDE.md#待办日历与提醒) |
| 每周生成实验报告，或只在指定教学周布置作业 | [周期计划与学期复用](docs/USER_GUIDE.md#周期计划与学期复用) |
| 记住上次读到的 PDF 页码，核对老师修改的要求 | [续做、公告与提交记录](docs/USER_GUIDE.md#续做公告与提交记录) |
| 打印材料、统一文件名、撤回改名 | [文件操作](docs/USER_GUIDE.md#关联与查找文件) · [命名模板](docs/USER_GUIDE.md#统一命名与撤回) |
| 从公告、截图或文档提取作业草稿 | [AI 导入与人工审核](docs/USER_GUIDE.md#ai-作业导入) |
| 换电脑、恢复备份、修复失效附件 | [备份与迁移](docs/USER_GUIDE.md#备份与迁移) |
| 在手机上看待办，或在多台设备间接着做 | [手机与离线查看](docs/USER_GUIDE.md#手机与离线查看) · [个人云部署](deploy/cloudflare/README.md) |

**数据与隐私。** 桌面版用本机 SQLite 保存记录，删除作业不会删除磁盘文件。数据库备份包含关联路径，实际学习文件需要单独备份。AI 识别需主动发送内容，审核后才创建作业。个人同步默认关闭，启用后上传附件内容仍需逐次确认。详见[数据与隐私](docs/USER_GUIDE.md#哪些内容会离开设备)。

## 本地开发

前端使用 React 19、TypeScript 和 Vite，桌面端使用 Tauri 2、Rust 和 SQLite。先安装 Git、Node.js 24+ 和 pnpm 11。运行桌面版还需 Rust stable 和[对应平台的构建依赖](docs/PLATFORMS.md#本地开发与验证)。

```sh
git clone --branch ui/minimal-apple-polish https://github.com/ZeyuZhao1/homework-manager.git
cd homework-manager
pnpm install --frozen-lockfile
pnpm dev
```

打开终端显示的本地地址即可用示例数据预览。要调试桌面版，先停止预览，再运行 `pnpm desktop:dev`。桌面开发模式默认使用本机的应用数据，测试写入前请先备份。以上命令检出本页对应的 UI 分支。需要默认分支时，省略 `--branch ui/minimal-apple-polish`。

[开发与测试](docs/DEVELOPMENT.md) · [系统架构](docs/ARCHITECTURE.md) · [核心接口](docs/CORE_API.md) · [模块协议](MODULES.md) · [发布流程](docs/RELEASING.md) · [界面设计](docs/LIQUID_GLASS.md)

欢迎按[贡献指南](CONTRIBUTING.md)提交反馈或改动。安全问题请按[安全策略](SECURITY.md)私下报告。仓库尚未声明开源许可证。
