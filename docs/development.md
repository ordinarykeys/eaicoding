# 开发与验证

本文面向 EAiCoding 0.3.2，更新于 2026-12-14。命令默认在仓库根目录的 PowerShell 中执行，目标平台为 Windows x64。文档导航见[文档入口](README.md)，产品操作见[使用指南](usage.md)，执行机制见[架构说明](architecture.md)。

本页列出开发方法与检查入口，不代表这些检查已经在当前提交上通过。0.1.x 的本机实测、截图及打包核验记录已移至[历史开发与验证记录](history/development-0.1.x.md)；其中的通过数量、性能数据和附件结论只适用于当时版本与环境。

## 环境要求

| 依赖 | 要求与用途 |
| --- | --- |
| Windows | x64；桌面测试需要可交互的 Windows 会话。 |
| Node.js 与 npm | 使用 Node.js 22.19+ 和 npm 11.21.3+；项目通过 `packageManager` 固定 npm 版本，并只维护 `package-lock.json`。Node 可执行文件同目录须有 `LICENSE`。运行时准备脚本会复制当前 Node 及其许可。 |
| Rust | stable，使用 Windows MSVC 工具链；依赖由 [Cargo 清单](../src-tauri/Cargo.toml)和锁文件管理。 |
| Visual Studio Build Tools | 安装桌面 C++ 开发组件与 Windows SDK，用于 Tauri、安装器 helper 和原生工具。 |
| WebView2 | 桌面程序、原生工作区和菜单测试需要可用的 WebView2 Runtime。 |
| 易语言环境 | 生成、回包、编译和原生 GUI 验证需要就绪的随包环境与工具。环境包准备见[发布与打包](releasing.md)，目录同步与环境检测见[使用指南](usage.md)。 |
| Playwright | 锁定为项目开发依赖；首次运行浏览器回归前执行 `npx playwright install chromium`。 |

前端开发与完整桌面开发的依赖不同。模型调用和工程工具由 Tauri/Rust 及本地 Node 运行时提供，单独打开前端不能替代桌面程序。

## 安装与启动

```powershell
npm ci
npm run tauri -- dev
```

[Tauri 配置](../src-tauri/tauri.conf.json)在开发启动前执行 `npm run dev`，并连接 1420 端口。只调前端布局或使用模拟 IPC 时可运行：

```powershell
npm run dev
```

生命周期脚本以 [package.json](../package.json)为准：`postinstall` 准备 ONNX 运行资源，`predev` 和 `prebuild` 同时准备 ONNX 与本地模型/Agent 运行时。若安装时禁用了生命周期脚本，后续启动前可手动准备：

```powershell
node scripts/prepare-ort.mjs
npm run prepare:models
```

[ONNX 准备脚本](../scripts/prepare-ort.mjs)从锁定依赖复制匹配的 JS/WASM，避免加载器与 WASM 版本不一致。[模型运行时准备脚本](../scripts/prepare-model-runtime.mjs)打包模型 host 与 Agent host、复制 Node 和实际依赖许可，并刷新[认证目录元数据](../src/lib/provider-auth-catalog.json)。因此开发启动和生产前端构建也会产生本地运行资源，准备后应核对 Git 差异。主要生成目录为：

```text
public/ort/
src-tauri/target/model-runtime/
.tmp/
dist/
```

本地嵌入模型与索引位于[模型资源目录](../public/models/)；它们用于模块检索，并非 DeepSeek 模型权重。更新 ONNX、模型 SDK 或认证实现时，应连同准备脚本、相关许可和对应回归一起检查。

## 按改动范围选择检查

先从与改动直接相关的脚本开始，再补充涉及的生产构建、浏览器或原生检查。以下命令均在 [package.json](../package.json)登记；测试脚本中的 fixture、模拟传输和真实桌面操作具有不同范围，不能相互替代。

| 验证层 | 命令 | 范围 |
| --- | --- | --- |
| 本机快速反馈 | `npm run test:all` | 快速回归与六组浏览器测试。 |
| Windows CI 合并门禁 | `npm run test:ci` | `test:all` 加额外确定性 Node、Chromium、解析器和存储回归。 |
| 外部真实工程样本 | `npm run test:ecode-corpus -- --sample-dir <解包目录> [--module-file <配对.ec>] [--program-file <独立.e>] [--e-root <含 e.exe 的目录>]` | 校验来源身份，执行解包目录扫描；独立 `.e` 会在临时目录解包、语义验证和扫描，可选调用 ECL 编译临时副本。样本不进入仓库或 CI。 |
| 原生与发布候选 | `test:native-workbench`、`test:native-menu`、`test:native-gui`、`test:exui-native` | 需要 Windows WebView2、可交互桌面或易语言环境，按发版和改动范围执行。 |

真实样本测试要求解包目录的 `info.json` 与 `project/.native_source.bin` 大小和 MD5 一致。若提供 `.ec` 路径，脚本还会确认它与唯一对应的 ecom 工程快照一致。根目录中的独立 `.e` 文件若与导出工程记录不匹配，不应作为该解包工程的往返配对样本。`--e-root` 仅在 Windows 下与 `--program-file` 搭配使用，编译产物保存在脚本临时目录，不会运行。

| 改动范围 | 按需命令 | 核对重点 |
| --- | --- | --- |
| Agent 循环、选型、诊断和模型错误 | `npm run test:agent-runtime`<br>`npm run test:agent-choice`<br>`npm run test:agent-epl`<br>`npm run test:llm-errors`<br>`npm run test:build-diagnostics` | 工具协议、重放、模型自主结束、错误分类、重试和取消；ecl 结构化诊断在构建与闭环报告中的透传。 |
| 易语言工程分析 | `npm run test:ecode-analysis`<br>`npm run test:ecode-impact` | 源码分页和覆盖率、依赖、窗口事件、词法调用候选及输出预算。 |
| 上下文、归档和恢复 | `npm run test:context-compaction`<br>`npm run test:context-injection`<br>`npm run test:manual-compaction`<br>`npm run test:tool-output-store`<br>`npm run test:tool-output-compaction`<br>`npm run test:turn-folding` | Token 预算、指令注入、交接摘要、完整工具组、归档身份、事务失败和检查点恢复。浏览器 IndexedDB 另见下节。 |
| Skills、MCP 与会话权限 | `npm run test:agent-extensions`<br>`npm run test:mcp-apps`<br>`npm run test:mcp-apps-ui`<br>`npm run test:session-permissions` | 资源路径、命令白名单、Schema、权限变化、MCP App 能力协商、沙箱消息和只读工具代理。 |
| 目标、计划与 Timeline | `npm run test:workflow`<br>`npm run test:timeline`<br>`npm run test:timeline-host` | 自动续跑授权、计划审批、任务树、暂停边界、幂等和报告。 |
| 模型配置与认证 | `npm run test:model-providers`<br>`npm run test:model-auth` | 协议、思考等级、自定义头、加密持久化、授权刷新和本地运行时；详细范围见[模型认证](model-authentication.md)。 |
| 模块、支持库、结构化输出和检索 | `npm run test:module-parser`<br>`npm run test:fne-module-parser`<br>`npm run test:mcp-json`<br>`npm run test:parse-output`<br>`npm run test:agent-retrieval` | 模块解析、FNE 元数据、JSON 容错边界和接口检索证据。 |
| 源码工作区、工程分析和闭环 | `npm run test:code-work`<br>`npm run test:ecode-analysis`<br>`npm run test:project-closed-loop`<br>`npm run test:build-identity`<br>`npm run test:closed-loop-identity` | 源码修改、项目覆盖、快照、基线、构建及工作流身份绑定。 |
| 代码展示 | `npm run test:code-highlight` | 增量与全量高亮一致、换行和语言/主题切换。 |

Node 回归中的模拟 IPC、合成模型响应和本地 HTTP/SSE 服务用于验证确定性行为。它们不能证明真实服务的延迟、模型生成质量或任意用户工程的依赖兼容性。涉及真实账号或商业模型的检查应单独记录授权、服务与费用范围，不把本地 fixture 记成联网验收。

Rust 检查可按以下方式运行：

```powershell
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo test --offline --locked --lib --manifest-path src-tauri/Cargo.toml
```

离线运行要求 Cargo 依赖已缓存。首次配置环境时可先运行 `cargo fetch --locked --manifest-path src-tauri/Cargo.toml`，再执行离线检查。原生 GUI 等带 `#[ignore]` 的 fixture 需要专门脚本；普通库测试的成功不包含它们。

## 浏览器界面与 IndexedDB 验证

仓库锁定了 Node Playwright 版本。安装依赖后下载 Chromium 并运行浏览器回归：

```powershell
npm ci
npx playwright install chromium
npm run build
npm run test:ui
npm run test:tool-output-browser
```

若要使用其他已有 Node Playwright 模块或系统 Edge：

```powershell
$env:EAICODING_PLAYWRIGHT_MODULE = 'C:\tools\browser-tests\node_modules\playwright\index.mjs'
$env:EAICODING_BROWSER_CHANNEL = 'msedge'
npm run test:ui
```

[界面回归](../scripts/test-ui-smoke.mjs)使用当前生产前端资源、本地测试页面和模拟 Tauri IPC，覆盖账号/模型设置、对话流、文件预览、工作流、并发会话、队列、滚动及布局。生产 Worker 也有独立解析验证。[浏览器归档回归](../scripts/test-tool-output-browser.mjs)使用真实 Chromium IndexedDB，检查重开、并发冲突、会话隔离、损坏拒绝和清理。截图和临时数据保存在本地生成目录，不提交 Git；测试范围以脚本实际断言为准。

## 原生桌面与工具链验证

原生验证会构建或启动测试程序，耗时和磁盘占用明显高于 Node fixture，按改动需要执行：

| 检查 | 命令 | 前提与范围 |
| --- | --- | --- |
| 原生工作区 | `npm run test:native-workbench` | Windows、Rust/C++、WebView2 与 Playwright；构建独立标识的 debug 程序，使用隔离 WebView2 目录检查文件打开、剪贴板、目录、PowerShell PTY、子网页、托盘和单实例行为。 |
| Windows 菜单 | `npm run test:native-menu` | 可交互桌面与 Playwright；使用独立应用标识和临时 WebView2 目录，检查实际菜单、编辑快捷键、焦点与退出取消。 |
| 原生易语言窗口 | `npm run test:native-gui -- -EasyLanguageRoot D:\e` | 指定可用易语言环境；调用被忽略的 Rust fixture，使用 e-packager 回包并以 ecl 编译，启动专用程序检查中文标题、五类控件和按钮事件。 |
| EXUI 工具链 | `npm run test:exui-native -- D:\e` | 指定含匹配 EXUI 支持库的环境；执行生产生成、回包/解包、静态编译和窗口创建事件验证。 |
| EXUI 元数据 | `npm run test:exui-metadata -- .tmp/exui-metadata.json` | 先用支持库探针取得对应元数据 JSON；此命令只检查输入 JSON 的身份、覆盖与接口字段，不会自行生成元数据。 |

工作区和菜单脚本的 `-- -SkipBuild` 只用于已经完成同一测试配置的调试构建；不能复用任意安装版或旧 debug 程序。[原生窗口脚本](../scripts/test-native-gui.ps1)未指定目录时使用应用本地数据下的随包易语言环境。EXUI 工具链默认临时环境路径不保证存在，建议始终显式传入目录。更多生成与原生身份信息见 [e-packager 说明](e-packager.md)。

账号后端可定向运行 `cargo test --offline --locked --lib deepseek_account::tests --manifest-path src-tauri/Cargo.toml`，使用本地回环 HTTP 与临时凭据目录。安装器 helper 的准备、无害 fixture、NSIS 路径检查和发布附件核验见[发布与打包](releasing.md)。这些检查不等同于在用户机器上完整安装或升级。

## 构建与提交卫生

```powershell
npm run build
git diff --check
git status --short
```

`npm run build` 执行运行资源准备、TypeScript 构建与 Vite 打包，不生成完整 Windows 发布附件。桌面安装包、便携版和附件集合分别使用 `npm run tauri -- build`、`npm run package:portable`、`npm run package:release`；运行条件、版本同步、产物校验和发布操作统一见[发布与打包](releasing.md)。

提交源码、锁文件、必要的测试脚本与文档。按 [.gitignore](../.gitignore)排除依赖、构建目录、临时截图、缓存、环境包、本地归档与密钥环境文件；随包工具和许可中明确追踪的二进制属于有意保留的资源，不应一概删除。提交前检查准备脚本是否刷新了受跟踪元数据，保留与本次改动有关的差异，保护工作区已有修改。

验证记录应写明日期、版本/提交、命令、环境、通过或失败的范围，以及是否实际调用模型、编译/运行原生程序或安装产品。历史验证数量和本机性能值不能直接沿用到当前版本。
