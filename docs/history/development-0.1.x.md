# 0.1.x 开发与验证历史记录

本文于 2026-12-11 从[开发与验证](../development.md)迁移，保留原文中 0.1.2–0.1.10 的本机回归、交互适配和发布附件核验详情。原开发文档的更新标记为 2026-12-08；明确写出的实测日期为 2026-10-17 与 2026-10-19，其余条目原文未注明实际执行日期，不能把迁移日期或文档更新日期当作实测日期。

这些记录说明当时版本、工具链和 fixture 的结果，不是 0.2.1 或当前提交的验证报告。测试数量、通过状态、截图像素数据、22 个工具文件和安装包字节比对均保留为历史证据；后续工程格式、模型额度、运行时和依赖可能已经变化。当前开发命令见[开发与验证](../development.md)，当前机制见[架构说明](../architecture.md)，发布流程见[发布与打包](../releasing.md)。

原文中的本地生成目录、截图和发布附件路径仅用于辨认历史产物，这些产物不随本次迁移补造，也不保证仍存在。命令按当时记录保留，运行前应先核对当前脚本与依赖。除明确写出的本机和本地模拟范围外，不推断真实账号、付费模型、用户工程或产品安装已经验收。

## 0.1.2 发布附件核验（实测日期未注明）

0.1.2 曾在本机构建 Windows x64 安装包和便携版，并检查版本、工具链、归档及校验值。脚本不创建标签、不上传附件、不发布 GitHub Release；发布页面状态以 GitHub 为准。

0.1.2 产物校验覆盖 x64 PE、0.1.2 产品版本、22 个工具链文件、安装器与 ZIP 归档完整性、SHA256 清单；另通过正常启动及 Windows UI Automation 确认便携版窗口响应并显示消息输入框，未发送模型请求。Tauri 会给安装版主程序写入包类型标记，因此安装包内与便携版的主程序整体哈希不同；当时二进制比对确认仅该三字节元数据存在差异。

## 2026-10-17 基础回归

2026-10-17 已通过生产构建、Agent runtime、高亮、选择、EPL 与 7 组检索回归，以及 Edge 界面回归。Rust 单元测试为 20 项通过、1 项原生 fixture 默认忽略；原生 GUI 另按[原生窗口脚本](../../scripts/test-native-gui.ps1)执行。格式使用 `cargo fmt` 统一后检查。

浏览器持续流测试记录反向位移 0、高度收缩 0、底部最大间隙 0 像素，这是本机模拟数据的结果。Vite 仍提示部分产物超过 500 kB、部分模块混合静态/动态导入；不影响此次构建通过，仍需后续优化。

自动化通过不代表真实 DeepSeek 的延迟和生成质量、任意用户工程依赖或完整编译子进程树取消已经验收。

## 0.1.3 工作区与发布验证

生产构建、Agent runtime、模块结构解析、界面与生产 Worker 回归已覆盖当时改动。Rust 工作区单元测试在新增环境扫描回归后为 23 项通过、1 项原生 fixture 默认忽略；其中环境用例已实际创建 Windows junction 循环，确认遍历跳过并报告不完整统计。

2026-10-19 原生工作区脚本已完整通过：真实路径打开 ACL、剪贴板、目录读取、异步环境扫描与嵌套文件计数、PowerShell PTY 的工作目录/中文输出/缩放/关闭，以及实际子网页加载、隐藏/显示/刷新/关闭和桌面命令权限隔离。托盘注册、实际关闭后仍可调用 IPC、再次启动恢复原窗口也已通过。使用独立应用标识和临时 WebView2 用户目录，没有关闭安装版或读取用户密钥。

0.1.3 已完成 Windows x64 NSIS 安装包与便携版构建，附件位于 `release/v0.1.3/`。已验证产品版本、x64 PE、22 个工具链文件、安装器/ZIP 完整性和 SHA256 清单；安装版与便携版主程序仅有 Tauri 包类型标记的三字节差异。没有自动安装、上传附件或发布 GitHub Release，也没有执行真实模型请求。

Tauri JS API 固定在 2.10.x、剪贴板插件在 2.3.x，与 Rust 的同一 minor 版本一致。新增 Worker 使用 ES Module 格式以支持本地嵌入模型的动态加载。Vite 仍有大包与混合导入提示。

## 2026-10-19 授权与安装器离线验证

`cargo test --offline --locked --lib deepseek_account::tests --manifest-path src-tauri/Cargo.toml` 使用随机回环端口和临时目录，验证 PKCE、重复/错 state 回调、真实 HTTP 交换、加密保存和重启恢复、退出清理及迟到结果隔离。模拟 token 不进入前端配置，不读取真实账号凭据。

`npm run prepare:installer` 需要 Visual Studio C++ Build Tools（x86/x64）和 Windows SDK；普通前端构建无需该步骤。`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer.ps1` 使用同一套原生安装界面，但只向 `.tmp` 写入无害文本文件；不安装产品、不写产品注册表、不启动实际程序。截图与测试产物均留在 `.tmp`。

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer-path.ps1` 直接运行生产 NSIS 路径检查，使用临时文件和每次运行唯一的 HKCU 测试注册项，覆盖 32/64 位注册表视图下的新目录、空目录、Tauri 格式的已有安装与重复升级，以及无关非空目录、缺少主程序和错误卸载项空值的拒绝。测试结束清理自己的注册项，不更改已安装产品。覆盖安装必须与 Tauri 的 `RestorePreviousInstallLocation` 使用同一 `SHCTX`、产品注册路径及默认值；卸载项的 `InstallLocation` 含引号，其默认值不保存安装目录。

首次启动以未登录窗口验证原生 600×700 尺寸和固定大小行为；账号网络只在用户点击登录后发生。真实官方账号授权和推理不属于无密钥回归。

2026-10-19 授权扩展验证已通过：5 项账号后端测试覆盖完整本地 HTTP 授权、PKCE、凭据恢复、取消竞态与后台鉴权头；Agent runtime 覆盖旧配置迁移后清除密钥及固定官方地址。Edge 界面回归验证退出登录会中止正在运行的 Agent，迟到输出不会覆盖已停止的记录。原生工作区测试验证登录窗口 600×700、不可调整大小、非官方地址与未登录推理均在发送网络请求前拒绝；安装器使用无害 fixture 完成欢迎页、展开路径、安装进度至 100% 和完成页验证。

## 0.1.4 验证与安装构建

账号测试使用本地 HTTP mock，新增资料/余额字段投影、HTTP 401 与业务错误、不可用降级、后台授权头验证。Edge 界面回归覆盖左下角账号名、向上菜单、键盘/焦点、个人中心默认、官方链接、钱包重试及十进制微额规则；退出确认取消保留运行、确认中止任务，迟到模型/账号详情均不能恢复旧状态。界面截图使用模拟资料，未用个人账号读取官方余额。

`npm run prepare:installer` 除编译 x86 原生 helper、生成品牌素材外，还从固定开发依赖准备 7-Zip。NSIS 编译期通过 Node 调用 [prepare-installer-payload.mjs](../../scripts/prepare-installer-payload.mjs)，使用 Tauri 的实际主程序（保留包类型标记及文件名），打包内置工具、第三方声明及 LGPL 许可；因此本机编译 NSIS 也需 Node 和已安装 npm 依赖。

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-installer.ps1` 使用同一生产 helper，新增 128 MiB 单文件真实解压、哈希比对、工作线程暂停时移动和限时消息响应、缺失压缩包/工具失败验证，确认成功前不显示 100%。另编译运行 `test-installer-progress.cpp`，覆盖百分比跨管道分片、噪声/回退与仅成功到 100% 的门控。它只在 `.tmp` 内操作，不安装产品或修改产品注册表。测试不能代替所有磁盘、显卡和实时杀毒环境下的流畅度验收。

当时 7 项账号后端测试通过，其中更新后的 401 与数据投影用例另单独通过；完整 Edge 界面及 Worker 回归通过。0.1.4 已完成前端生产构建、Rust release 构建及 NSIS/便携版打包，安装器 fixture 连续复测通过。附件校验覆盖 x64 PE、产品版本、独立 7-Zip 内层包、22 个工具文件、第三方声明/完整 LGPL 文本及 SHA256；安装版和便携版主程序仅有 Tauri 包类型的三字节差异。未自动安装或发布 GitHub Release。

## 0.1.5 设置通知层级

`#root` 的 `position: relative; z-index: 1` 会建立层叠上下文；放在其中的 Sonner 即使自身层级很高，仍低于挂到 body 的设置遮罩。参考 Harness 的 Toast Portal 实现，App 将 Toaster 挂到 `document.body`，让通知与设置浮层在同一外层比较层级。保留模态指针与焦点约束。

`npm run test:ui` 新增模块详情“复制签名”的实际操作：校验剪贴板内容，等待通知入场动画后进行绘制层级命中检查，并检查设置保持打开和焦点仍在弹窗内；截图为 `.tmp/ui-validation/settings-copy-notice.png`。命中检查只临时允许通知参与测试，不修改产品的模态交互。

## 0.1.5 Harness 交互对照

参考 Harness 的 InputBar（34px 圆形、16px SVG）、EnterBehaviorRow、DeveloperToolsRow、PlatformOverlay、TrajectoryTable、ReviewTab 和 FileDiff；具体源码见第三方声明。继续使用 EAiCoding 主题与 Tauri，未引入 Harness 的 Electron 或插件运行时。

运行中有草稿时发送，空草稿时停止；Ctrl+Enter 选择排队/插话的另一行为。插话在模型/工具边界进入上下文，当前正在执行的工具完成后再处理；旧模型轮提出但尚未执行的调用会被跳过。普通排队仅在每轮成功后自动继续；失败或停止后保留供手动发送、编辑或取消。排队按会话隔离，该版本队列只保留在应用运行内存中。

账号用量与充值使用独立原生 WebView，官方主帧具备与 Harness 相同的 window.dsh embedded 协议。主界面只发送固定页面枚举、视图标识与边界，不接收 token；禁止非官方主页面导航，网页不能调用应用命令。私有网页数据隔离，退出/凭据失效时关闭。用量和充值主页面留在应用内；与 Harness 一致，页面主动打开的 HTTPS 支付/文档新窗口交给系统浏览器，不携带内嵌会话。模拟界面验证加载/返回/重试和焦点恢复；未用真实账号执行用量查询或支付。

轨迹读取会话中已有消息与工具证据，采用表格加右侧检查器、分页与搜索，不伪造请求性能或用量字段。代码差异使用原生写入锁内的真实快照，按文件汇总本轮首尾；正文从 ToolResult.content 分离，模型观察与历史摘要不重复携带完整源码。每侧上限 1 MiB，缺少可靠快照时不推测完整差异；二进制产物继续走文件展示。差异计算限时 150ms，长文件每页最多 300 行，轨迹每页最多 200 条。

## 0.1.6 Harness 更新与多厂商验证

参考 checkout 为 687f282e8625c6b8d11ff58211a90524be2e4317（0.2.1-rc.2）。窗口参考 AppFrame/SidebarRoot、Modal/SettingsRoot；模型参考 ModelsSection、ProviderEditor、CustomProviderCard、ModelListEditor、ModelSelect、llm-deepseek 与 llm-pi-ai。目录可运行 `node scripts/generate-provider-catalog.mjs ../deepseek-harness` 重建，不需要上游 node_modules。

`npm run test:model-providers` 使用真实 pi-ai 实现与本地 IPC/SSE fixture，覆盖三种 SDK 协议、Gemini、Bedrock、官方 DeepSeek Messages 的文本/工具、重放、输出截断、HTTP 401 和无前端鉴权头传输；通知控制器覆盖过期、堆叠、展示确认和注销清理。`npm run test:agent-runtime` 继续检查超过 64 步、最新源码构建、模块检索和取消。

`npm run test:ui` 使用本地模拟 IPC 与 Edge。CSS 模块类名遵循 Vite 的真实作用域算法，并加载生产 CSS，而非用无样式的假组件验证布局；覆盖提供商双入口草稿、发现、多选、加密存储边界、模型分组搜索、按模型推理强度、无账号 API 路线，以及标题栏同色、40px 遮罩起点和 60px 弹窗安全间距。测试不读取真实账号，不请求商业模型、不安装产品。

主窗口默认 1120×720，最小 960×600，支持调整大小与最大化。界面回归包含新默认尺寸下的设置弹窗安全间距、输入框伸缩和模型选择器可见性；登录窗口仍为 600×700。

第三方 API 元数据保存失败会回滚前端新增/选择；编辑涉及 native 凭据与 IndexedDB 两个存储，若后者失败可重新保存该表单，端点不匹配时后台拒绝发出请求。完整内置认证方式见 [模型认证](../model-authentication.md)；未移植 Harness 的全部插件系统。网页工具需要官方账号授权、默认关闭。

0.1.6 已通过前端生产构建、模型认证与协议回归、Agent runtime、Edge 全流程回归，以及 Rust 库测试（34 通过、1 忽略）。Windows release、NSIS 和便携包构建完成；附件校验覆盖版本、x64 PE、归档完整性、SHA256、22 个工具文件及完整模型运行时和许可。安装版与便携版主程序只存在 Tauri 包类型三字节差异。实际从安装包解出的 Node/SDK 已用隔离环境和假凭据启动验证，未安装产品或使用真实账号。

## 0.1.7 主题与账号页面

[harness-theme.css](../../src/styles/harness-theme.css) 采用 Harness `687f282` 的 `ui-theme/styles/design-platform.css`，将 `body` / `body[data-ds-dark-theme]` 映射为应用的根元素和 `.dark` 类；本项目语义变量由这些原始 token 派生。字体与浮层阴影分别对照 `base.css` / `gradient-shadow-text.css`。终端从已解析的页面配色取色，不保留旧的暖色常量。

个人中心的用量/充值使用按钮触发内嵌操作，不向自动链接插件暴露 `_blank` 链接。原生网页 `on_new_window` 将官方同源 `/usage`、`/top_up`（含查询参数和结尾斜线）导航到现有视图；其他 HTTPS 支付/文档弹出窗口保留外部打开行为。测试包含自动链接监听器的界面环境、原生 URL 分类，以及删除弹窗的实际标题内边距和浅色/深色像素配色；不调用真实账号接口或执行支付。

0.1.7 前端生产构建、原生账号网页路由测试与 Edge 全流程回归均通过。Windows release、NSIS 与便携包已构建并校验版本、x64 PE、归档完整性、SHA256、22 个工具文件和完整模型运行时及许可；安装版与便携版主程序只存在 Tauri 包类型标记差异。实际解出的模型运行时可在隔离环境用假凭据启动。

## 0.1.8 原生菜单与错误诊断

`window-menu.tsx` / `desktop_menu.rs` 对照 Harness `preload-menu.ts` 与 Windows `main.ts` 菜单模板：28px 高、14px 字号、6px 圆角的标题栏入口，使用 Tauri 原生弹出菜单。指针按下不抢输入焦点，键盘访问先恢复编辑器选区；Windows 编辑动作发送真实快捷键，且校验前台窗口属于应用。关闭窗口仍隐藏到托盘，应用菜单退出前单独确认。更新检查仅访问 EAiCoding GitHub Releases，不使用 Harness 托管更新服务或 dsh 命令管理。

已移除 Radix Tooltip 组件与依赖、界面原生 title 提示和输入框/终端底部快捷键说明。仍保留 aria-label、必要状态与错误、弹窗确认及第三方认证提示。

DeepSeek 错误解析只投影 JSON 错误消息并隐藏 Bearer / sk 凭据；HTTP 400 不自动重试。序列化跳过空消息，从当前消息取文本/工具调用，仅从原生重放状态恢复 thinking/signature，发送前检查工具结果配对。协议 fixture 覆盖空消息、旧工具重放、无效历史不出网和脱敏的 400 详情；UI fixture 覆盖菜单打开前后的焦点/选区、应用操作和无悬浮提示。

原生菜单回归：`npm run test:native-menu` 编译独立 identifier 的 WebView2 验证程序，使用临时浏览器数据目录；通过 Windows 原生菜单项坐标验证全部编辑动作、实际按键和 textarea 撤销/剪贴板历史，以及关于和退出取消。输入注入前检查前台进程，仅关闭当时创建的测试进程。`-SkipBuild` 只适用于已按测试配置编译的 debug 程序；不会启动安装器、读取真实凭据或调用付费模型。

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
