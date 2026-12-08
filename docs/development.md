# 开发与验证

更新于 2026-12-08。命令默认从仓库根目录执行，目标平台为 Windows。

## 模型请求头与思考等级

每个模型可增删自定义请求头。请求头值在写入前端设置和本机提供商配置前加密；编辑时按需读取，发送时按已保存的模型与端点注入，同名请求头覆盖协议默认值。模型列表获取不使用某个模型独有的请求头。

思考等级通过可搜索的多选列表声明，支持 none、minimal、low、medium、high、xhigh、max、ultra，并可选择自动或某个已启用的等级作为默认值。取消已选默认等级会恢复为自动；旧会话中不再受支持的选择不会继续发送。none 兼容内部 off 表示，ultra 保留其接口值。提供商需支持所选等级。

## Agent 上下文、恢复与扩展

新建模型的默认上下文窗口为 1,000,000 Token、最大输出为 128,000 Token；模型已声明或用户填写的额度保持原值，真实请求仍受服务商限制。每次请求使用 pi-ai 的 usage 锚点和新增消息估算，并预留输出及安全空间。

Agent 采用 Codex 风格的客户端模型交接摘要：历史装载不再固定截取 24 条，也不按最后 3 组淘汰；按 token 预算从近到远选择完整工具调用/结果组，并保留原文用户输入。近期 carryover 最多 64000 Token、历史用户输入最多 20000 Token，二者均受实际窗口和摘要预算约束，当前真实用户输入完整保护。自动预检、继续提醒和恢复说明标记为运行时资料，不冒充用户指令。

工具结果进入模型历史前先归档完整 JSON 结构，引用按会话、运行和工具调用 ID 稳定生成；保存及读取核对 UTF-8 字节数与 SHA256，同一引用遇到不同正文拒绝覆盖。结构化观察按模型窗口限长并保留 output_ref，归档失败时保留完整观察。原始执行结果也继续保存在 trace/journal，已完成副作用不会因回读而重新执行。

模型可用只读 read_tool_output 按 ref、行号及行内字符偏移回读，被截断的长行通过 nextCursor 继续；search_tool_outputs 在当前会话做 literal 检索，返回扫描覆盖、损坏范围与续读游标。范围由运行时提供，模型不能选择其他会话；返回内容属于当时的工具观察，不能替代当前文件状态或用户指令。删除会话同时清理相应归档。

每次模型请求前，对已归档、校验成功的旧完整工具组做本地精简，默认保留最近 3 个完整工具组，且不回头改变最新精简点之前的前缀。仅改工具结果正文，不改用户及助手原句、原生思考签名或工具调用/结果配对。失败与状态未知的工具组跳过本地精简；触发及摘录预算按实际上下文窗口计算。

仍超预算时沿用模型交接摘要；摘要输入过大时分批更新同一份摘要。摘要请求复用当前供应商，禁用工具，具备取消和超时，usage 计入本次任务用量，并提示保留关键原文 ref。

每个模型可单独启用轮数折叠，默认关闭；达到 90 条 assistant 回复后，仅在真实用户轮次边界折叠旧的完整对话，并至少保留最近 12 条 assistant 回复。折叠只发生在请求副本中，不修改持久历史、签名消息或工具执行检查点；找不到安全边界时原样发送。它用于已确认有轮数上限的网关，不减少历史正文 Token，也不替代上下文压缩。

压缩前保存完整执行检查点，局部精简或完整、非空且符合预算的模型摘要先持久化候选历史，再发布内存替换；失败、取消或异步期间历史变化时保留旧历史。原文先成功持久化且保持不可变，候选检查点保存引用；候选发布前取消时重新保存当前完整历史。替换后的历史随 AgentTrace.replacementHistory 保存，后续轮次从最新检查点追加新消息，避免把已淘汰的历史再次装回。该实现不依赖 OpenAI 专用的远端不透明压缩接口；模型摘要仍可能有信息损失，精确源码及构建状态须按当前文件和执行轨迹核实。

Agent 检查点在 IndexedDB 持久化工作区、模型对话、执行轨迹和每个工具调用的开始/完成日志。重启或进程中断后，失败消息可选择“从执行检查点恢复”。已完成操作复用记录；恰好在副作用期间中断的调用标记为状态未知，提示先检查当前文件，不自动重放。对模型请求设置可调空闲超时（默认 600 秒，60–3600 秒）和一小时绝对上限。

文件读取允许普通本机路径；可写范围按当前会话权限确定，额外读取目录不扩大工作区可写边界。工作区搜索限制文件数和文本大小，跳过依赖与构建目录。命令/测试工具默认关闭，只执行用户配置的程序白名单，命令参数按数组传递，支持取消、进程树清理、输出截断和超时。该程序仍以当前 Windows 用户权限运行；此功能不提供操作系统文件/网络沙箱。

Skills 从 .agents/skills、.skills、.claude/skills 和设置目录扫描 SKILL.md；检查 YAML 元数据、重名和资源路径，只有模型需要时才读取正文/参考文件。MCP 支持本地 stdio 与 Streamable HTTP，连接后发现并验证工具 Schema，也可读取资源、获取提示；按服务器 ID 隔离动态工具，支持工具白名单和只读工具列表。HTTP 请求头和 stdio 环境变量与模型授权一样在本机加密保存。MCP 服务器按用户配置运行，并不继承文件工具的沙箱；只配置可信服务器，返回数据按不可信外部资料处理。

验证：npm run test:tool-output-store 使用真实生产模块、真实 idb-keyval 和内存 IndexedDB 适配器验证身份、长行分页、literal 检索、并发冲突及事务故障；npm run test:tool-output-browser 使用真实 Chromium IndexedDB 验证浏览器关闭重开、跨页面冲突、会话隔离、损坏拒绝及删除清理。npm run test:context-compaction 使用真实预算与恢复代码、合成摘要模型，检查多次压缩的用户约束、完整调用配对、摘要硬预算、工具结果 JSON 降载、局部精简、候选持久化、取消/并发及跨轮恢复；npm run test:agent-extensions 使用本地 stdio/HTTP MCP fixture 检查目录逃逸拦截、技能资源边界、命令白名单/工作目录、Schema 校验、工具授权、MCP 资源/提示与调用；npm run test:agent-runtime 覆盖会话重放、工具阶段和旧模型会话。没有使用个人凭据或真实第三方模型。

相关验证：`npm run test:model-providers` 检查思考参数、加密持久化、删除请求头和失效默认值；`npm run test:model-auth` 检查随包 SDK 的自定义头；`npm run test:ui` 覆盖多选、搜索、默认值回退、重开编辑器、重复头校验与窄窗口。Rust 的 `model_providers::tests` 还会向本地 HTTP fixture 发送请求，检查模型隔离、加密和原生请求头注入。测试不使用个人密钥或请求商业模型。

## 目标、计划、权限与 Timeline

输入框加号菜单可打开目标、计划、压缩上下文和 Timeline；命令入口为 `/goal`、`/plan`、`/compact`、`/timeline`，目标或计划命令后可带任务正文。打开入口不会发送现有草稿。目标有创建、编辑、暂停、继续、完成与轮次上限；首次人工任务不占自动轮次，只有续跑认领计数。重载后的目标保持状态但解除自动执行授权，必须明确继续。每次自动续跑在认领前后等待会话落盘，保存失败、停止、待输入或计划待批准均不再自动运行。

计划模式可读环境并更新工作流元数据，禁止解析、导出、生成、编译和文件写入。模型通过 `exit_plan_mode` 提交完整 Markdown；用户审阅、要求修改或明确批准，批准采用版本校验，不改变原会话权限。执行计划 `update_plan`、计划审批和 Timeline 任务树是不同用途。

通用设置可选择新会话默认权限；输入区权限控件修改当前会话，运行中降低权限从下一个工具边界生效。仅可查看允许普通路径读取；工作区权限允许工作区内直接文件修改，工作区外写入、命令、可写 MCP 及未隔离的解析/构建需要单次批准；完全权限维持原自动执行方式，但命令白名单与开关继续有效。源码审阅偏好与权限扩大需求在同一次调用中合并确认，下一调用重新询问；原生调用许可仍绑定 scope、完整参数和权限版本，取消、降权与作用域关闭使旧许可失效。此处没有新增 OS 进程沙箱，审批按实际工具副作用判断。

手动压缩可在空闲会话发起，低于自动阈值也会请求摘要。压缩与正常执行共用真实系统提示、工具定义及预算；保留可见消息和完整执行证据，仅事务更新模型重放投影与用量。摘要失败、取消、历史并发变化、会话删除或持久化失败均不覆盖原投影，原工具结果可继续回读。

Timeline 使用上游任务树、权重进度、任务历史、优先级、讨论、暂停/继续、任务树导入导出和多级报告。进度条在输入区上方，点击打开任务侧栏；任务更新由模型工具或界面统一写入会话。默认导入按内容去重，显式副本与工具重试也保持幂等。整树暂停和未确认暂停请求阻止后续环境操作，模型必须核对并记录实际任务状态。运行中的讨论与控制请求保留在当前会话队列，在安全边界处理；停止或失败后保留请求供用户明确重发。

报告默认关闭，用户开启后按配置周期在活动期间生成；也可手动生成。报告走当前选中的模型、禁用工具且不新增普通聊天消息，切模型、关闭报告、删除会话或卸载会取消请求，迟到结果不保存。普通报告只包含本周期已完成步骤，多级汇总只组合下级报告。

对应回归为 `npm run test:workflow`、`npm run test:timeline`、`npm run test:manual-compaction`、`npm run test:session-permissions` 和 `npm run test:timeline-host`；`npm run test:ui` 保留原界面检查并运行工作流独立页面验收。原生检查使用 `cargo test --manifest-path src-tauri/Cargo.toml --offline --lib`。

## 安装与运行

建议使用 Node.js 22.19 或更新版本（x64 完整安装，含 LICENSE）、npm、Rust stable、WebView2，以及包含 C++ 桌面开发组件和 Windows SDK 的 Visual Studio Build Tools。使用桌面工程能力时，还需准备 README 说明的 `e.zip`，或在设置中选择可用的本机易语言环境。

```powershell
npm ci
npm run tauri -- dev
```

`npm run dev` 仅启动前端，无法独立提供真实的 Tauri 文件、加密和编译能力。界面测试会模拟这些能力。

`postinstall`、`predev` 和 `prebuild` 调用 `scripts/prepare-ort.mjs`，从锁定的 `onnxruntime-web` 依赖复制匹配的 JS/WASM 到 `public/ort/`。这些文件不提交 Git。若禁用安装脚本，可手动运行：

```powershell
node scripts/prepare-ort.mjs
```

`predev` / `prebuild` 还会执行 `npm run prepare:models`，将当前 Node 可执行文件、pi-ai 运行时和实际打包依赖许可复制到 `src-tauri/target/model-runtime/`。Tauri 安装包与便携包均携带此目录；用户无需安装 Node。脚本显式登记 SDK 的静态 OAuth 与 Bedrock 模块，避免单文件产物中的动态路径失效。

`test:model-auth` 在清理过厂商环境变量的子进程中运行：模拟设备码、授权码交换、过期刷新、凭据写入失败、ADC 文件检测，以及向本地 HTTP 服务发送 AWS SigV4 请求。也直接运行随包 Node/host 验证交互和取消；不读取真实凭据、不请求付费模型。

更新 ONNX 依赖时应同时核对所需的 threaded/asyncify 文件名，避免 JS 与 WASM 版本不一致。本地嵌入模型与预建索引在 `public/models/`，不是 DeepSeek 模型权重。

## 常规检查

```powershell
npm run build
npm run test:agent-runtime
npm run test:context-compaction
npm run test:tool-output-store
npm run test:tool-output-compaction
npm run test:tool-output-browser
npm run test:agent-extensions
npm run test:model-providers
npm run test:model-auth
npm run test:module-parser
npm run test:code-highlight
npm run test:code-work
npm run test:agent-choice
npm run test:agent-epl
npm run test:agent-retrieval
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo test --offline --lib --manifest-path src-tauri/Cargo.toml
```

Rust 离线命令要求依赖已缓存。新环境首次安装依赖时，可先运行 `cargo fetch --manifest-path src-tauri/Cargo.toml`，或去掉 `--offline` 完成首次构建。

| 检查 | 覆盖内容 |
| --- | --- |
| 生产构建 | TypeScript、Vite 打包与本地运行时准备 |
| Agent runtime | 原生工具分片、推理重放、模型限制、配置迁移、截断恢复、网络重试、取消、最新修改构建约束及无固定总步数 |
| 代码高亮 | 逐字符追加与全量分词一致，覆盖 CRLF、多行语法、替换、语言和主题切换 |
| 实现选择 | 历史待选择兼容、明确选择的延续，以及模型自主选型策略 |
| EPL 诊断 | 易语言声明、完整示例、控制结构及机械重复源码 |
| 检索 | 7 组查询的接口证据、线程/HTTP 组合与候选分类 |
| Rust 单元测试 | 文件范围/哈希、取消、工程生成、编码、依赖准备、转换器日志、构建暂存及环境统计/Windows junction 循环 |

Agent runtime 使用虚构密钥及模拟 Tauri IPC，不会访问真实模型或编译用户工程。显式 `maxSteps` 测试与超过 70 轮的用例共同检查桌面默认循环和集成约束。

## 上下文用量

输入框右侧的用量控件复用 DSH `da0d984` 的 ContextMeter 和提示交互：鼠标停留 200 毫秒或键盘聚焦显示百分比与完整 Token 数，点击、Enter 或 Space 打开上下文面板，Escape、外部点击或再次点击关闭。提示和面板互斥，切换会话或模型清理展开状态，面板按窗口大小定位。聊天界面允许此控件专用的上下文提示，不开放其他原生 title 提示。

总量来自当前会话最近一次请求的 contextBudget.inputTokens，窗口按当前所选模型解析；环形和进度条绘制比例最多 100%，完整分子及超额数保持可见。没有请求测量时显示“暂无上下文用量数据”，不把未知冒充零用量。旧 trace 未记录分项时明确提示；新请求持久化系统提示、工具定义和对话消息的独立估算，面板按其比例绘制分段并标记约数。分项不复用供应商 usage 锚点，因此其和可能与总占用量不同。局部精简或摘要后随替换请求重新计算。

## DSH 对话流

对话展示复用 DSH `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 的过程分组、推理行、折叠状态与底部跟随控制器。适配器从现有 `AgentTrace.steps` 生成按步骤排列的推理、正文及工具节点，实时消息只占用尾部节点，完成后与持久步骤合并去重。正文会分开相邻过程组，不再把整轮推理集中到最上方，也不再逐步显示 Token 计数。

过程在生成期间默认展开，完成后折叠；推理行独立默认收起，首次展开才渲染正文。手动展开状态在当前阶段保留。工具详情、原文数据、文件预览、编译产物、用户选择和中断恢复继续使用 EAiCoding 的现有动作。模型历史、系统提示和运行时资料保留在执行层，不作为普通用户气泡展示。

滚动复用上游跟随与回读状态判断，并适配 Radix 视口。用户上翻时暂停跟随，回到底部或点击“回到最新”后恢复，布局和代码高亮变动不会拉走正在回读的位置。长历史先展示最近 140 条，可在顶部逐批加载更早消息，并补偿新增高度以保留阅读位置。切会话重新绑定观察器并重置显示批次；尚未引入 DSH 的磁盘历史分页、语义滚动位置存储或 Cordis 会话运行时。

## 浏览器界面回归

浏览器回归需要 Playwright，可使用独立目录安装，避免改变项目锁文件：

```powershell
npm install --prefix .tmp/browser-tools --no-save --package-lock=false playwright
node .tmp/browser-tools/node_modules/playwright/cli.js install chromium
$env:EAICODING_PLAYWRIGHT_MODULE = (Resolve-Path .tmp/browser-tools/node_modules/playwright/index.mjs).Path
npm run test:ui
```

也可以使用已有 Playwright 模块，并指定系统浏览器，例如：

```powershell
$env:EAICODING_PLAYWRIGHT_MODULE = 'C:\tools\browser-tests\node_modules\playwright\index.mjs'
$env:EAICODING_BROWSER_CHANNEL = 'msedge'
npm run test:ui
```

脚本依赖当前 `dist/`，请先完成 `npm run build`。它启动本地测试服务器和临时浏览器上下文，模拟账号授权状态、文件、模型流和工具结果，不使用个人会话或密钥。截图写入 `.tmp/ui-validation/`，不提交 Git。

覆盖首次登录、浏览器等待/取消/失败重试/退出、账号与工作区切换、设置弹窗、存储失败回滚、模型选择及持久化、输入法与草稿、10,000 条模拟模块分页、Markdown/推理分离、工具过程、文件页签/分页/哈希、停止和中断恢复、窄窗口、主题及代码卡片。环境页验证进页不扫描、扫描期间切页与关闭、防重复调用及过时结果隔离。持续流还会断言 DOM 与行高稳定、底部对齐及上翻阅读保持。

## 原生工作区验证

`npm run test:native-workbench` 会构建独立标识的调试程序，使用隔离的 WebView2 用户目录和本地测试网页，验证打开路径 ACL、剪贴板、真实 PowerShell 终端的目录/中文/缩放/关闭，以及内嵌网页的导航和桌面权限隔离。环境扫描使用临时目录核对真实嵌套文件计数与并发目录 IPC；还检查托盘注册、关闭后窗口隐藏但 IPC 仍可用、再次启动恢复已有窗口。需要 Playwright（同界面回归的环境变量）。只结束测试自己的进程，不读取用户密钥、不请求模型。`-SkipBuild` 仅用于已完成同配置调试构建时。

界面测试同时运行生产 Worker 的 5000 接口解析，确认结果完整且主线程定时器继续响应。内置/导入模块详情测试使用构造数据，不把本机解析文本和会话复制进仓库。

## 原生 GUI 验证

```powershell
npm run test:native-gui -- -EasyLanguageRoot D:\e
```

该脚本调用默认忽略的 Rust 原生窗口 fixture，使用仓库工具链回编 `.e` 并编译 `.exe`，启动隔离的测试程序，核对中文窗口标题、五类控件和按钮更新编辑框的事件，最后关闭它自己的进程。产物位于 `.tmp/native-gui-*`。需要可用的易语言安装与 Windows 桌面会话，不要把它当作无桌面的单元测试。

## 可选的真实模型检查

真实服务验证通过应用的 DeepSeek 官方浏览器授权入口完成，再在工作区发送任务。也可以在模型设置中添加自己的 API 或中转；不要从账号文件提取令牌用于测试。真实授权与推理不属于离线回归，本轮没有使用真实账号执行。

## 打包与提交

安装包：`npm run tauri -- build`；便携版：`npm run package:portable`。完整工具链包 `e.zip` 需提前准备，分发步骤见 README。便携脚本使用 Tauri 生产构建，并验证 PE 产品版本与清单版本一致，避免普通 Cargo 构建或旧程序混入。

完整发布附件使用 `npm run package:release`，依次构建 NSIS 安装包、复用生产程序生成便携版、复制环境包及发布说明、计算 SHA256。输出位于 `release/v<版本>/`；`-- --skip-build` 仅用于已完成同版本安装包构建的情况。版本必须同时更新 `package.json`、`package-lock.json`、Cargo 清单/锁文件及 Tauri 配置，发布说明放在 `docs/releases/v<版本>.md`。

0.1.2 曾在本机构建 Windows x64 安装包和便携版，并检查版本、工具链、归档及校验值。脚本不创建标签、不上传附件、不发布 GitHub Release；发布页面状态以 GitHub 为准。

0.1.2 产物校验覆盖 x64 PE、0.1.2 产品版本、22 个工具链文件、安装器与 ZIP 归档完整性、SHA256 清单；另通过正常启动及 Windows UI Automation 确认便携版窗口响应并显示消息输入框，未发送模型请求。Tauri 会给安装版主程序写入包类型标记，因此安装包内与便携版的主程序整体哈希不同；本次二进制比对确认仅该三字节元数据存在差异。

提交源码、锁文件、回归脚本和文档。`node_modules/`、`dist/`、`.tmp/`、`public/ort/`、Rust `target/`、密钥环境文件、本地归档和 `e.zip` 不提交；运行时由依赖准备，环境包单独分发。

## 本轮验证记录

2026-10-17 已通过生产构建、Agent runtime、高亮、选择、EPL 与 7 组检索回归，以及 Edge 界面回归。Rust 单元测试为 20 项通过、1 项原生 fixture 默认忽略；原生 GUI 另按上述脚本执行。格式使用 `cargo fmt` 统一后检查。

浏览器持续流测试记录反向位移 0、高度收缩 0、底部最大间隙 0 像素，这是本机模拟数据的结果。Vite 仍提示部分产物超过 500 kB、部分模块混合静态/动态导入；不影响此次构建通过，仍需后续优化。

自动化通过不代表真实 DeepSeek 的延迟和生成质量、任意用户工程依赖或完整编译子进程树取消已经验收。

### 0.1.3 验证说明

生产构建、Agent runtime、模块结构解析、界面与生产 Worker 回归已覆盖本次改动。Rust 工作区单元测试在新增环境扫描回归后为 23 项通过、1 项原生 fixture 默认忽略；其中环境用例已实际创建 Windows junction 循环，确认遍历跳过并报告不完整统计。

2026-10-19 原生工作区脚本已完整通过：真实路径打开 ACL、剪贴板、目录读取、异步环境扫描与嵌套文件计数、PowerShell PTY 的工作目录/中文输出/缩放/关闭，以及实际子网页加载、隐藏/显示/刷新/关闭和桌面命令权限隔离。托盘注册、实际关闭后仍可调用 IPC、再次启动恢复原窗口也已通过。使用独立应用标识和临时 WebView2 用户目录，没有关闭安装版或读取用户密钥。

0.1.3 已完成 Windows x64 NSIS 安装包与便携版构建，附件位于 `release/v0.1.3/`。已验证产品版本、x64 PE、22 个工具链文件、安装器/ZIP 完整性和 SHA256 清单；安装版与便携版主程序仅有 Tauri 包类型标记的三字节差异。没有自动安装、上传附件或发布 GitHub Release，也没有执行真实模型请求。

Tauri JS API 固定在 2.10.x、剪贴板插件在 2.3.x，与 Rust 的同一 minor 版本一致。新增 Worker 使用 ES Module 格式以支持本地嵌入模型的动态加载。Vite 仍有大包与混合导入提示。

## 授权与安装器离线验证

`cargo test --offline --locked --lib deepseek_account::tests --manifest-path src-tauri/Cargo.toml` 使用随机回环端口和临时目录，验证 PKCE、重复/错 state 回调、真实 HTTP 交换、加密保存和重启恢复、退出清理及迟到结果隔离。模拟 token 不进入前端配置，不读取真实账号凭据。

`npm run prepare:installer` 需要 Visual Studio C++ Build Tools（x86/x64）和 Windows SDK；普通前端构建无需该步骤。`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer.ps1` 使用同一套原生安装界面，但只向 `.tmp` 写入无害文本文件；不安装产品、不写产品注册表、不启动实际程序。截图与测试产物均留在 `.tmp`。

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer-path.ps1` 直接运行生产 NSIS 路径检查，使用临时文件和每次运行唯一的 HKCU 测试注册项，覆盖 32/64 位注册表视图下的新目录、空目录、Tauri 格式的已有安装与重复升级，以及无关非空目录、缺少主程序和错误卸载项空值的拒绝。测试结束清理自己的注册项，不更改已安装产品。覆盖安装必须与 Tauri 的 `RestorePreviousInstallLocation` 使用同一 `SHCTX`、产品注册路径及默认值；卸载项的 `InstallLocation` 含引号，其默认值不保存安装目录。

首次启动以未登录窗口验证原生 600×700 尺寸和固定大小行为；账号网络只在用户点击登录后发生。真实官方账号授权和推理不属于无密钥回归。

2026-10-19 授权扩展验证已通过：5 项账号后端测试覆盖完整本地 HTTP 授权、PKCE、凭据恢复、取消竞态与后台鉴权头；Agent runtime 覆盖旧配置迁移后清除密钥及固定官方地址。Edge 界面回归验证退出登录会中止正在运行的 Agent，迟到输出不会覆盖已停止的记录。原生工作区测试验证登录窗口 600×700、不可调整大小、非官方地址与未登录推理均在发送网络请求前拒绝；安装器使用无害 fixture 完成欢迎页、展开路径、安装进度至 100% 和完成页验证。

## 0.1.4 验证与安装构建

账号测试使用本地 HTTP mock，新增资料/余额字段投影、HTTP 401 与业务错误、不可用降级、后台授权头验证。Edge 界面回归覆盖左下角账号名、向上菜单、键盘/焦点、个人中心默认、官方链接、钱包重试及十进制微额规则；退出确认取消保留运行、确认中止任务，迟到模型/账号详情均不能恢复旧状态。界面截图使用模拟资料，未用个人账号读取官方余额。

`npm run prepare:installer` 除编译 x86 原生 helper、生成品牌素材外，还从固定开发依赖准备 7-Zip。NSIS 编译期通过 Node 调用 `scripts/prepare-installer-payload.mjs`，使用 Tauri 的实际主程序（保留包类型标记及文件名），打包内置工具、第三方声明及 LGPL 许可；因此本机编译 NSIS 也需 Node 和已安装 npm 依赖。

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer.ps1` 使用同一生产 helper，新增 128 MiB 单文件真实解压、哈希比对、工作线程暂停时移动和限时消息响应、缺失压缩包/工具失败验证，确认成功前不显示 100%。另编译运行 `test-installer-progress.cpp`，覆盖百分比跨管道分片、噪声/回退与仅成功到 100% 的门控。它只在 `.tmp` 内操作，不安装产品或修改产品注册表。测试不能代替所有磁盘、显卡和实时杀毒环境下的流畅度验收。

本轮 7 项账号后端测试通过，其中更新后的 401 与数据投影用例另单独通过；完整 Edge 界面及 Worker 回归通过。0.1.4 已完成前端生产构建、Rust release 构建及 NSIS/便携版打包，安装器 fixture 连续复测通过。附件校验覆盖 x64 PE、产品版本、独立 7-Zip 内层包、22 个工具文件、第三方声明/完整 LGPL 文本及 SHA256；安装版和便携版主程序仅有 Tauri 包类型的三字节差异。未自动安装或发布 GitHub Release。

## 0.1.5 设置通知层级

`#root` 的 `position: relative; z-index: 1` 会建立层叠上下文；放在其中的 Sonner 即使自身层级很高，仍低于挂到 body 的设置遮罩。参考 Harness 的 Toast Portal 实现，App 将 Toaster 挂到 `document.body`，让通知与设置浮层在同一外层比较层级。保留模态指针与焦点约束。

`npm run test:ui` 新增模块详情“复制签名”的实际操作：校验剪贴板内容，等待通知入场动画后进行绘制层级命中检查，并检查设置保持打开和焦点仍在弹窗内；截图为 `.tmp/ui-validation/settings-copy-notice.png`。命中检查只临时允许通知参与测试，不修改产品的模态交互。

## 0.1.5 Harness 交互对照

参考 Harness 的 InputBar（34px 圆形、16px SVG）、EnterBehaviorRow、DeveloperToolsRow、PlatformOverlay、TrajectoryTable、ReviewTab 和 FileDiff；具体源码见第三方声明。继续使用 EAiCoding 主题与 Tauri，未引入 Harness 的 Electron 或插件运行时。

运行中有草稿时发送，空草稿时停止；Ctrl+Enter 选择排队/插话的另一行为。插话在模型/工具边界进入上下文，当前正在执行的工具完成后再处理；旧模型轮提出但尚未执行的调用会被跳过。普通排队仅在本轮成功后自动继续；失败或停止后保留供手动发送、编辑或取消。排队按会话隔离，当前版本队列只保留在本次运行内存中。

账号用量与充值使用独立原生 WebView，官方主帧具备与 Harness 相同的 window.dsh embedded 协议。主界面只发送固定页面枚举、视图标识与边界，不接收 token；禁止非官方主页面导航，网页不能调用应用命令。私有网页数据隔离，退出/凭据失效时关闭。用量和充值主页面留在应用内；与 Harness 一致，页面主动打开的 HTTPS 支付/文档新窗口交给系统浏览器，不携带内嵌会话。模拟界面验证加载/返回/重试和焦点恢复；未用真实账号执行用量查询或支付。

轨迹读取会话中已有消息与工具证据，采用表格加右侧检查器、分页与搜索，不伪造请求性能或用量字段。代码差异使用原生写入锁内的真实快照，按文件汇总本轮首尾；正文从 ToolResult.content 分离，模型观察与历史摘要不重复携带完整源码。每侧上限 1 MiB，缺少可靠快照时不推测完整差异；二进制产物继续走文件展示。差异计算限时 150ms，长文件每页最多 300 行，轨迹每页最多 200 条。

## 0.1.6 Harness 更新与多厂商验证

参考 checkout 为 687f282e8625c6b8d11ff58211a90524be2e4317（0.2.1-rc.2）。窗口参考 AppFrame/SidebarRoot、Modal/SettingsRoot；模型参考 ModelsSection、ProviderEditor、CustomProviderCard、ModelListEditor、ModelSelect、llm-deepseek 与 llm-pi-ai。目录可运行 `node scripts/generate-provider-catalog.mjs ../deepseek-harness` 重建，不需要上游 node_modules。

`npm run test:model-providers` 使用真实 pi-ai 实现与本地 IPC/SSE fixture，覆盖三种 SDK 协议、Gemini、Bedrock、官方 DeepSeek Messages 的文本/工具、重放、输出截断、HTTP 401 和无前端鉴权头传输；通知控制器覆盖过期、堆叠、展示确认和注销清理。`npm run test:agent-runtime` 继续检查超过 64 步、最新源码构建、模块检索和取消。

`npm run test:ui` 使用本地模拟 IPC 与 Edge。CSS 模块类名遵循 Vite 的真实作用域算法，并加载生产 CSS，而非用无样式的假组件验证布局；覆盖提供商双入口草稿、发现、多选、加密存储边界、模型分组搜索、按模型推理强度、无账号 API 路线，以及标题栏同色、40px 遮罩起点和 60px 弹窗安全间距。测试不读取真实账号，不请求商业模型、不安装产品。

主窗口默认 1120×720，最小 960×600，支持调整大小与最大化。界面回归包含新默认尺寸下的设置弹窗安全间距、输入框伸缩和模型选择器可见性；登录窗口仍为 600×700。

第三方 API 元数据保存失败会回滚前端新增/选择；编辑涉及 native 凭据与 IndexedDB 两个存储，若后者失败可重新保存该表单，端点不匹配时后台拒绝发出请求。完整内置认证方式见 [模型认证](model-authentication.md)；未移植 Harness 的全部插件系统。网页工具需要官方账号授权、默认关闭。

0.1.6 已通过前端生产构建、模型认证与协议回归、Agent runtime、Edge 全流程回归，以及 Rust 库测试（34 通过、1 忽略）。Windows release、NSIS 和便携包构建完成；附件校验覆盖版本、x64 PE、归档完整性、SHA256、22 个工具文件及完整模型运行时和许可。安装版与便携版主程序只存在 Tauri 包类型三字节差异。实际从安装包解出的 Node/SDK 已用隔离环境和假凭据启动验证，未安装产品或使用真实账号。

## 0.1.7 主题与账号页面

`src/styles/harness-theme.css` 采用 Harness `687f282` 的 `ui-theme/styles/design-platform.css`，将 `body` / `body[data-ds-dark-theme]` 映射为应用的根元素和 `.dark` 类；本项目语义变量由这些原始 token 派生。字体与浮层阴影分别对照 `base.css` / `gradient-shadow-text.css`。终端从已解析的页面配色取色，不保留旧的暖色常量。

个人中心的用量/充值使用按钮触发内嵌操作，不向自动链接插件暴露 `_blank` 链接。原生网页 `on_new_window` 将官方同源 `/usage`、`/top_up`（含查询参数和结尾斜线）导航到现有视图；其他 HTTPS 支付/文档弹出窗口保留外部打开行为。测试包含自动链接监听器的界面环境、原生 URL 分类，以及删除弹窗的实际标题内边距和浅色/深色像素配色；不调用真实账号接口或执行支付。

0.1.7 前端生产构建、原生账号网页路由测试与 Edge 全流程回归均通过。Windows release、NSIS 与便携包已构建并校验版本、x64 PE、归档完整性、SHA256、22 个工具文件和完整模型运行时及许可；安装版与便携版主程序只存在 Tauri 包类型标记差异。实际解出的模型运行时可在隔离环境用假凭据启动。

## 0.1.8 原生菜单与错误诊断

`window-menu.tsx` / `desktop_menu.rs` 对照 Harness `preload-menu.ts` 与 Windows `main.ts` 菜单模板：28px 高、14px 字号、6px 圆角的标题栏入口，使用 Tauri 原生弹出菜单。指针按下不抢输入焦点，键盘访问先恢复编辑器选区；Windows 编辑动作发送真实快捷键，且校验前台窗口属于应用。关闭窗口仍隐藏到托盘，应用菜单退出前单独确认。更新检查仅访问 EAiCoding GitHub Releases，不使用 Harness 托管更新服务或 dsh 命令管理。

已移除 Radix Tooltip 组件与依赖、界面原生 title 提示和输入框/终端底部快捷键说明。仍保留 aria-label、必要状态与错误、弹窗确认及第三方认证提示。

DeepSeek 错误解析只投影 JSON 错误消息并隐藏 Bearer / sk 凭据；HTTP 400 不自动重试。序列化跳过空消息，从当前消息取文本/工具调用，仅从原生重放状态恢复 thinking/signature，发送前检查工具结果配对。协议 fixture 覆盖空消息、旧工具重放、无效历史不出网和脱敏的 400 详情；UI fixture 覆盖菜单打开前后的焦点/选区、应用操作和无悬浮提示。

原生菜单回归：`npm run test:native-menu` 编译独立 identifier 的 WebView2 验证程序，使用临时浏览器数据目录；通过 Windows 原生菜单项坐标验证全部编辑动作、实际按键和 textarea 撤销/剪贴板历史，以及关于和退出取消。输入注入前检查前台进程，仅关闭本次创建的测试进程。`-SkipBuild` 只适用于已按测试配置编译的 debug 程序；不会启动安装器、读取真实凭据或调用付费模型。

0.1.8 已通过上述前端、协议、Edge 和真实 Windows 菜单回归；release、NSIS 与便携包已完成，校验覆盖版本、x64 PE、SHA256、归档完整性、22 个工具文件及完整 Node/SDK 运行时许可。安装版与便携版主程序只存在 Tauri 包类型标记差异；从安装包实际解出的运行时已用隔离环境和假凭据启动验证。

## 0.1.9 思考模式工具续调

对照 Harness `687f282` 的 `llm-deepseek/src/serialize.ts`、`replay.ts`、`tests/runtime.e2e.ts` 和 `tests/adapter.e2e.ts`：推理文本是持久内容，签名是可降级且限定模型的原生重放信息。不能因原生重放失效而删除推理，更不能用空字符串或编造内容补齐思考。

`runtimeToolResultToMessage` 将应用自动预查结果作为带调用参数、工具名和实际结果的用户上下文观察传入；执行轨迹仍记录真实调用。只有模型发起的工具使用原生 assistant/tool_result 协议。DeepSeek 基线替换保留思考块，文本和工具以当前消息为准；其他协议的整消息重放仍失效处理。

最终回复从最后一个 answer 步骤保存推理，不使用已被 onStep 清空的界面缓冲。历史整理从已存的最终回答轨迹恢复旧记录，压缩正文时保留推理和重放；不会把之前工具步骤的推理冒充最终回答的推理。自检修正也记录 providerMessage。历史原本没有保存的思考不补造。

`npm run test:model-providers` 使用含 thinking 初始内容、thinking_delta、分片 signature_delta 的官方协议 SSE，覆盖工具续调、JSON 恢复、丢失/损坏/跨模型重放，以及当前调用不能被旧调用覆盖。`npm run test:agent-runtime` 使用真实 DeepSeek Messages 适配器经过自动用户库检索、两轮原生工具和模拟编译交付，并验证旧回复的推理恢复。新增 fixture 在修复前分别复现了推理缺失和自动工具续调失败，全程不请求商业模型。

## 0.1.10 会话与队列回归

对照 Harness `687f282` 的 QueueDock、submission-policy 和 ReasoningRow：运行状态按会话读取，单条排队直接预览，多条默认折叠，指定发送使用 steer；本项目还允许停止后直接启动指定队列消息。

`npm run test:ui` 的 IPC fixture 按 requestId 保存独立 SSE 状态，可以同时维持两个真实适配器请求。覆盖新任务不继承思考状态、并行输出归属、停止隔离、两种完成顺序、后台自动续队和会话草稿；还检查配置读取期间创建新任务、删除运行中任务和迟到事件。队列回归覆盖原位编辑、删除、指定插话、空输入 Ctrl+Enter 发送全部及停止后的指定发送。长连续推理在 960/1120 宽度、折叠/展开、右侧工作区开关下均检查 viewport 与页面的 scrollWidth，不能只隐藏全局滚动条。

截图 `.tmp/ui-validation/harness-queue-single.png` 展示生产样式下的单条队列。通用流式滚动回归仍检查代码节点复用、高度不收缩、跟随不倒退和上翻保留阅读位置；模拟测试不评估真实商业模型延迟。

0.1.10 已通过生产前端构建、Agent runtime、模型协议与 Edge 全流程回归。Windows release、NSIS 和便携包已构建；校验通过版本、x64 PE、归档完整性、SHA256、22 个工具文件、第三方许可及完整模型运行时。安装版与便携版主程序只存在 Tauri 包类型标记差异，实际解包的 Node/SDK 已在隔离环境用假凭据成功启动。
