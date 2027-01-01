# EAiCoding 桌面端

EAiCoding 是面向易语言开发者的 Windows AI 编程桌面应用，集成模型对话、`.e/.ec` 解析、文本工程编辑、原生窗口生成、模块知识检索和编译验证。基于 Tauri 2、React、TypeScript 和 Rust 构建；模型请求连接用户选择的服务商，会话、配置和模块索引保存在本机。

当前源码版本：**0.3.2**。查看[本版发布说明](docs/releases/v0.3.2.md)、[更新记录](CHANGELOG.md)或 [GitHub Releases](https://github.com/wan-hua/eaicoding/releases)。

[文档总览](docs/README.md) · [使用指南](docs/usage.md) · [开发与验证](docs/development.md) · [架构说明](docs/architecture.md) · [后续迭代规划](docs/roadmap.md) · [构建与发布](docs/releasing.md)

## 主要功能

- **模型接入**：DeepSeek 官方账号、内置第三方提供商目录及自定义 API；支持模型发现、上下文与输出额度、请求头和思考等级配置。
- **易语言工程**：解析 `.e/.ec`，通过随包 e-packager 导出和回包工程，编辑 `src/*.txt` 源码与 `src/*.xml` 窗口，保留原生控件 ID 和事件绑定。
- **窗口与编译**：生成含窗口、按钮、编辑框、标签、选择框和单选框的原生工程，调用命令行工具验证 `.e` 并生成 `.exe`。
- **模块知识库**：内置精易模块资料，导入用户 `.ec` 模块与 `.fne` 支持库，在本机组合关键词和向量检索，浏览接口、参数、声明和解析文本。
- **会话工作区**：按目录管理任务，提供文件浏览、代码预览与差异、PowerShell 终端、内嵌浏览器及逐会话队列和插话。
- **Agent 工作流**：按任务选择工具，支持执行检查点、上下文压缩、目标续跑、计划审批、权限设置和 Timeline 任务树。
- **子智能体协作**：支持后台并行委派、上下文分叉、树内消息与结果回收，继承主会话权限，并展示子任务状态与完整结果。详见[子智能体协作](docs/subagents.md)。
- **扩展与桌面集成**：加载 Skills、连接 MCP，支持浅深色主题、系统托盘、单实例运行及 Windows 安装包和便携包。

## 下载与使用

运行环境为 Windows 10/11 x64 和 Microsoft WebView2 Runtime。从 [GitHub Releases](https://github.com/wan-hua/eaicoding/releases)选择安装包，或完整解压便携包后运行 `EAiCoding.exe`。便携目录中的工具链、模型运行时和许可文件需要一起保留。

首次启动可登录 DeepSeek 官方账号，也可选择其他模型提供商配置 API；在输入区右下角选择实际使用的模型，再选择工作目录并发送任务。安装版和便携版均使用本机用户目录保存应用数据，便携包不包含账号或会话。具体设置、工程修改方式与常见问题见[使用指南](docs/usage.md)。

0.2.x 已迁移到 e-packager。旧 e2txt 文本工程可读取和分析，回包前需从原 `.e` 重新导出；不要删除或手写工程身份元数据。详见[工程迁移与后端重建](docs/e-packager.md)。

## 从源码运行

需要 Windows x64、Node.js 22.19 或更新版本（包含 Node 许可证文件的完整安装）、npm、Rust stable，以及 Visual Studio 的 C++ 桌面开发组件和 Windows SDK。

```powershell
git clone https://github.com/wan-hua/eaicoding.git
cd eaicoding
npm ci
npm run tauri -- dev
```

使用工程解析和编译能力前，还需按[环境包准备说明](docs/releasing.md#易语言环境包)放置单独分发的 `e.zip`。仅运行 `npm run dev` 可查看前端，原生文件、加密、终端和编译功能需要 Tauri。

安装依赖、启动开发与生产构建会从锁定的 npm 依赖准备本地 ONNX JS/WASM；开发和构建还会准备随包 Node/模型运行时。依赖安装、回归测试与原生工具要求见[开发与验证](docs/development.md)。

常用命令：

| 用途 | 命令 |
| --- | --- |
| 桌面开发 | `npm run tauri -- dev` |
| 前端生产构建 | `npm run build` |
| Rust 检查 | `cargo check --manifest-path src-tauri/Cargo.toml` |
| 安装包、便携包与发布附件 | `npm run package:release` |
| 确定性回归快测 | `npm run test:quick` |
| 快测加隔离浏览器回归 | `npm run test:all` |
| Windows CI 完整确定性回归 | `npm run test:ci` |

发布目录、版本同步、校验值与 GitHub Release 操作见[构建与发布](docs/releasing.md)。测试命令按变更范围选择，文档中的历史验证记录不代表当前源码已重跑。

`test:quick` 运行 Agent、状态同步、模型配置、工程 fixture 及本地向量模型推理，不启动交互桌面、不调用远程模型服务；`test:all` 另外运行模型设置、扩展设置、MCP Apps、会话回退、侧栏会话和缓存维护六组无头 Chromium 浏览器回归。`test:ci` 在这些测试之外运行其余确定性回归，原生 WebView2 和易语言工具链检查单独执行。`npm ci` 安装锁定的 Playwright 模块，运行浏览器回归前执行 `npx playwright install chromium`；其他浏览器与原生 GUI 测试分组见[开发与验证](docs/development.md)。`npm run prepare:models` 以及 `predev`/`prebuild` 会调用模型运行时准备脚本；它要求在 Windows x64 上使用 Node.js 22.19+，且 `node.exe` 同目录须提供 `LICENSE` 文件。

## 项目结构

```text
eaicoding/
  src/             React 界面、Agent、模型适配、知识库和状态存储
  src-tauri/       Rust 原生能力、易语言工具链和 Windows 安装器
  runtime/         随包模型与 Agent 运行时入口
  scripts/         依赖准备、回归测试、工具重建和发布脚本
  public/          静态资源、本地嵌入模型与预建索引
  third_party/     第三方许可和来源说明
  docs/            使用、开发、架构、发布及历史记录
```

## 数据与权限

会话和设置默认保存在本机；模型密钥、请求头秘密值与账号授权由原生侧加密保存。调用模型时，会向所选服务商发送对话及任务需要的代码、工具结果和附件。第三方模型认证方式见[模型认证](docs/model-authentication.md)。

文件和命令的执行范围受会话权限、命令开关和白名单控制；MCP 按用户配置连接服务。这些应用级限制不构成操作系统沙箱。使用前可在输入区调整当前会话权限，按任务需要开放读写范围。

## 授权说明

本项目采用源码公开、非商业授权的方式发布。源码仅限学习、交流、研究和个人非商业用途。

未经作者书面授权，禁止将本项目或基于本项目的修改版本用于以下用途：

- 商业销售、付费分发、软件代售或二次打包售卖。
- 作为商业产品、商业 SaaS、付费会员服务的一部分提供给第三方使用。
- 用于商业培训、商业课程、商业外包交付。
- 去除作者信息后重新发布。
- 使用本项目名称、图标、界面或说明材料进行商业宣传。

允许的用途：

- 个人学习和研究。
- 非商业项目中的测试和改造。
- 提交 issue、PR 或基于源码进行技术交流。
- 在保留作者信息和本说明的前提下进行非商业分享。

第三方依赖、易语言相关工具链、模型文件和其他外部资源分别遵循其自身许可证或授权条款。本项目的非商业限制不代表这些第三方组件授予了额外商业授权。

第三方组件的许可证、移植来源及对应文件见[第三方声明](THIRD_PARTY_NOTICES.md)。项目保留 React/Tauri/Rust 架构和易语言能力，部分界面与工作流参考 DeepSeek Harness，分页读取和哈希修改参考 [AutoLinker](https://github.com/aiqinxuancai/AutoLinker)。

## 社区交流

欢迎通过 Issue 和 PR 反馈问题与改进建议，感谢 [LINUX DO](https://linux.do/) 社区提供的开发者交流环境。
