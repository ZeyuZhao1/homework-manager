# 贡献指南

[用户手册](docs/USER_GUIDE.md) · [开发指南](docs/DEVELOPMENT.md) · [平台支持](docs/PLATFORMS.md) · [安全策略](SECURITY.md)

## 反馈问题

先查看[常见问题](docs/USER_GUIDE.md#常见问题)和[已有 Issue](https://github.com/ZeyuZhao1/homework-manager/issues)。如果能复现，请在[新 Issue](https://github.com/ZeyuZhao1/homework-manager/issues/new) 里说明以下信息。

- 应用版本或提交号、操作系统、处理器架构。网页版请补充浏览器和是否从主屏幕启动。
- 从哪个页面开始，依次做了什么，预期结果和实际表现分别是什么。
- 能否用虚构课程、测试文件或浏览器示例数据复现。界面问题可附窗口大小、缩放比例和脱敏截图。

例如「macOS，710 × 500 点窗口。在作业列表滚动到第 16 条，打开详情后点返回。预期仍看到第 16 条，实际回到了顶部。」

不要在 Issue、PR、截图或测试夹具里放真实课程内容、个人路径、数据库、密钥、配对码、私人服务地址或服务商完整响应。漏洞请按[安全策略](SECURITY.md#报告漏洞)私下报告。

## 在本机运行

使用 Git、Node.js 24+ 和 pnpm 11。调试桌面端还需要 Rust stable、Cargo 和[平台依赖](docs/PLATFORMS.md#本地开发与验证)。克隆仓库后，在项目根目录运行 `pnpm install --frozen-lockfile`。

| 任务 | 启动命令 | 注意事项 |
| --- | --- | --- |
| 调整布局或试用界面 | `pnpm dev` | 浏览器使用示例数据，不能验证 SQLite、原生控件或文件操作 |
| 验证桌面集成 | `pnpm desktop:dev` | 自动启动 Vite，默认访问本机真实的应用数据。先停止单独运行的预览，写入测试使用隔离环境和临时文件 |
| 验证可选同步服务 | `pnpm cloud:check`、`pnpm cloud:test` | 仅使用仓库的本地模拟，实际部署凭据留在仓库外 |

## 选择修改入口

| 范围 | 对应文档与约定 |
| --- | --- |
| 页面与交互 | [用户手册](docs/USER_GUIDE.md)和[前端验证](docs/DEVELOPMENT.md#72-前端验证)。组件通过 `src/service.ts` 调用核心功能 |
| 数据库、文件、桌面命令 | [架构](docs/ARCHITECTURE.md)和[核心接口](docs/CORE_API.md)。同步类型、命令注册、服务包装和测试，说明迁移、确认和失败恢复策略 |
| 模块 | [模块协议](MODULES.md)、[AI 导入](modules/assignment-import/README.md)和[周期作业](modules/recurring-assignments/README.md)。核心负责保存、关联和改名，并保留操作历史 |
| 同步与设备授权 | [使用说明](docs/SYNC.md)和[同步设计](docs/SYNC_DESIGN.md)。同步默认关闭，每次上传附件内容前单独确认 |
| 打包与版本 | [发布指南](docs/RELEASING.md)。同步应用、锁文件和两个内置模块的版本，保留已发布标签 |

使用编程 Agent 时先读 [AGENTS.md](AGENTS.md) 和[协作手册](.agent/README.md)。

## 提交前检查

仅改文档时运行 `git diff --check` 和 `pnpm repository:check`。仓库脚本检查本地文件路径，章节锚点、原始 HTML 图片和外部下载链接还需单独核对。截图请使用虚构数据。

应用代码改动按范围运行以下检查。

```sh
git diff --check
pnpm repository:check
pnpm lint
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
```

涉及打包时再运行 `pnpm desktop:build`。平台集成请在对应系统中验证，详见[测试策略](docs/DEVELOPMENT.md#7-测试策略)。

每个提交聚焦一个目的。PR 请说明用户能感知的变化、数据库或文件系统影响、网络与凭据使用、兼容和迁移方式、实际验证结果及尚未覆盖的场景。不要提交依赖、构建产物、备份或私人配置。
