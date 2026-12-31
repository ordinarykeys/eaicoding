# EAiCoding CLI 使用指南

> 本指南描述当前 Windows x64 源码行为，不代表相应版本已发布或已通过联合验收。

## 当前能做什么

CLI 是一次性、本地启动的控制台进程，不启动桌面事件循环或读取桌面会话。`exec` 默认只读分析文本工程或 `.e` / `.ec` 的解析结果；修改文本工程、回包和编译需要显式授权。`doctor` 检查运行时、配置与工具可用性，不调用模型。

支持命令：

```text
eaicoding --help
eaicoding --version
eaicoding doctor [--json]
eaicoding exec --workspace <目录> [--allow-write <相对文件>]... [--build] [--timeout-seconds 1..3600] [--json | --jsonl]
```

每个 `exec` 进程只接收一个 UTF-8 JSON 请求（stdin），最大 64 KiB：

```json
{"protocolVersion":1,"requestId":"task-17","project":"src/订单.txt","task":"定位提交处理逻辑并给出源码证据。"}
```

四个字段必填且不接受额外字段；协议版本必须为 `1`，`requestId` 不得为空、含控制字符或超过 256 字节。`project` 是相对 `--workspace` 的路径：默认只读时可以指向单个 `.e` / `.ec`（需要配套解析器）或 `.txt` / `.xml`；也可以指向目录。目录有 `src` 子目录时只遍历它，否则遍历所指目录。工程路径越界、符号链接/Windows reparse point 和不允许的目录会被拒绝。

文本读取上限：最多 2,000 个文件、单文件 8 MiB、累计 32 MiB、目录深度 48；超过收集范围时结果可能标记 `truncated`。以点开头的名称以及 `node_modules`、`target`、`dist`、`build`、`cache`、`logs`、`private`、credential/password/token 类名称及 `.env` 会跳过。文本按 UTF-8 读取，非 UTF-8 内容按 GBK 解码。

## 配置与网络边界

模型配置只从进程环境或当前用户配置读取：

- `EAICODING_BASE_URL`：支持工具调用的 OpenAI Chat Completions 兼容地址，如 `https://example.org/v1`。
- `EAICODING_MODEL`：模型名。
- `EAICODING_API_KEY`：必需的 API 凭据，**仅从环境读取**。

地址和模型名必须同时设置。两者**均未设置**时才读取 `%LOCALAPPDATA%\com.eaicoding.desktop\cli.json`，例如 `{"baseUrl":"https://example.org/v1","model":"your-model"}`。只设置一项或设置空串均视为配置不完整。

先运行 `doctor --json`，按任务检查 `capabilities.text`、`binary`、`write` 和 `build`。退出码 `0` 只表示诊断完成；它不会验证凭据、具体工程或本次文件授权。

可在 `%LOCALAPPDATA%\com.eaicoding.desktop\cli-policy.json` 限制写入和构建，例如 `{"allowWrite":true,"allowBuild":false}`。即使模型由环境变量配置，这份策略也生效。文件不存在或省略某项时默认不禁用对应能力，**仍须逐次传入授权参数**。策略格式错误、含未知字段或无法读取时，写入和构建均拒绝，默认只读不受影响。

允许 HTTPS；HTTP 仅限 loopback（localhost、127.0.0.1、::1）。不接受 URL 中内嵌认证信息、query 或 fragment。工程请求和任务内容不能改写认证端点。`doctor` 不向模型端点发送请求；`exec` 会将任务、工程名称、至多 200 条文件路径和授权写入路径发给所选模型，随后按工具调用发送读取的文本或检索片段。请仅选择你有权处理的工程并了解服务方的数据策略。

## 授权修改与构建

两项操作都要求 `project` 指向已导出的[文本工程](e-packager.md)目录，仍需配置模型。建议先在工程副本上运行。以 `cmd.exe` 为例，将下面的 UTF-8 请求保存为 `fix.json`：

```json
{"protocolVersion":1,"requestId":"fix-18","project":"订单副本","task":"读取订单校验源码，修复空编号处理，并说明改动。"}
```

```bat
.\bin\eaicoding.exe exec --workspace "D:\Projects" --allow-write "src\订单校验.txt" --build --json < fix.json
```

- `--allow-write` 可重复，每次给出一个相对 **`project` 目录** 的文件。上例只允许改 `D:\Projects\订单副本\src\订单校验.txt`。仅限工程清单列出的 `src/` 下已有 UTF-8 `.txt` 源码和窗体 `.xml`（可带 BOM）。非 UTF-8 文本可以只读分析，但不允许写回。不接受通配符、原始 `.e` / `.ec` 或工程元数据。去掉 `--build` 就不会回包和编译。
- `--build` 单独使用时只允许构建，不授权修改源码。宿主先用随包 e-packager 回包，再调用 ECL 编译；需要配套 eroot 和易语言工具。对导出器写入的系统核心支持库（`krnln`）绝对路径提示，CLI 使用随包核心库，不修改原工程的依赖清单。工程链接、缺失的实际依赖和其他指向工程外的依赖路径仍会被拒绝。产物在系统临时目录下的本次任务专属目录中，不自动运行。
- 任务文本不能增加权限。仅授权写入时才提供 `edit_file`：模型必须先读取或检索到目标文件，再在快照中提议精确替换，原文必须非空且唯一匹配。模型完成后，宿主复核授权与读取哈希，再逐文件原子写入；同一工程的 CLI 写入和构建任务互斥。授权不保证发生修改，多个文件也不是一次事务。

## 外部 Agent：Node.js spawn 示例

给 CLI 使用绝对路径，传参用数组而不是拼接 shell 命令。下面脚本将 JSON 写入子进程 stdin、关闭输入、分别收集 stdout/stderr 并等待退出；`cliPath` 和 `workspace` 应由调用方替换为实际绝对路径。

```js
import { spawn } from 'node:child_process';

const cliPath = String.raw`C:\EAiCoding\bin\eaicoding.exe`;
const workspace = String.raw`D:\Projects\订单 示例`;
const request = {
  protocolVersion: 1,
  requestId: 'agent-task-17',
  project: 'src/订单.txt',
  task: '定位提交处理逻辑，并给出有源码依据的简要说明。',
};

const child = spawn(cliPath, [
  'exec', '--workspace', workspace, '--timeout-seconds', '120', '--json',
], {
  cwd: workspace,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
child.stdin.end(JSON.stringify(request));

const exitCode = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', resolve);
});

// 成功/失败结果是 stdout 中的一个 JSON 对象；stderr 仅用于诊断。
let result;
try { result = JSON.parse(stdout); } catch {
  throw new Error(`CLI 未返回完整 JSON（exit=${exitCode}）：${stderr}`);
}
if (result.requestId !== request.requestId) {
  throw new Error('CLI requestId 不匹配；不要把结果关联到其他任务');
}
if (result.protocolVersion !== 1 || exitCode !== 0 || result.status !== 'succeeded') {
  throw new Error(`委派未成功：${result.error?.code ?? result.status}（exit=${exitCode}）`);
}
console.log({ summary: result.summary, evidence: result.evidence, truncated: result.truncated });
```

外部主 Agent 应保存退出码和结果终态；进程异常、JSON 不完整或退出码与 `status` 冲突时按未知结果处理，不要盲目重放。`requestId` 只关联请求，不提供幂等去重。

## 流式委派与取消

`exec --jsonl` 和 `--json` 二选一。默认模式和 `--json` 仍在 stdin 关闭后读取一个 JSON 对象，只输出一个最终结果。`doctor` 不支持 `--jsonl`。

在 `--jsonl` 模式下，向 stdin 写一行相同的协议 v1 请求（UTF-8，最多 64 KiB，以 LF 或 CRLF 结束）。想要取消时保留输入管道，**不要等进程退出才读取 stdout**。也可以直接关闭 stdin，文件末尾同样能结束请求；关闭输入不会取消任务。

按行解析 stdout，每行都是独立的 JSON 对象。以下是同一次调用的前两行：

```jsonl
{"protocolVersion":1,"type":"start","requestId":"task-17","runId":"8d120552b0a2410597c0da3ba66540d9"}
{"protocolVersion":1,"type":"progress","requestId":"task-17","runId":"8d120552b0a2410597c0da3ba66540d9","stage":"project","state":"started"}
```

- `start`：请求已解析，尚未保证获得授权。主 Agent 保存 `requestId` 和本次生成的 `runId`。
- `progress`：阶段包括 `project`（准备工程）、`model`（模型分析）、`write`（提交提案）、`pack`（构建准备及回包）和 `compile`（编译）。`state` 为 `started`、`passed` 或 `failed`。进度不含工程内容或模型原答。阶段可以跳过，也可能在开始后直接进入终态。
- `result`：唯一终态，字段与 `--json` 结果相同，另加 `type: "result"`，没有嵌套的 `result` 对象。无效请求可能只有这条记录，此时 `requestId` 为 `null`。命令行参数无效时不进入流式协议，退出码为 `2`。

取消时将下面的对象写成一行发回**同一个进程的 stdin**，两个编号都要使用 `start` 中的实际值。错号不会取消，不要向同一进程追加第二个任务。

```json
{"type":"cancel","requestId":"task-17","runId":"8d120552b0a2410597c0da3ba66540d9"}
```

发送取消后继续读取并等待进程退出。若任务已先结束，仍以实际终态为准；取消成功是 `cancelled` 和退出码 `7`，超时是 `timed_out` 和退出码 `6`。Windows 作业对象在 CLI 退出时回收工具子进程。已提交的修改不会自动回滚。没有完整终态时先核对磁盘，不要自动重试写入。

## 复用只读工具

可把 [工具描述](cli-tool.json) 作为 Chat Completions 的 `tools` 数组元素。由宿主固定程序、工作区和模型配置；只从模型参数中取 `project`、`task`，不要把调用参数直接展开为宿主选项或命令行。下面的示例从仓库根目录使用 [Node.js 客户端](../scripts/cli-client.mjs)：

```js
import { delegate } from './scripts/cli-client.mjs';

const cliPath = String.raw`C:\EAiCoding\bin\eaicoding.exe`;
const workspace = String.raw`D:\Projects`;
const controller = new AbortController();
const result = await delegate({
  cliPath, workspace,
  project: '订单示例', task: '定位提交按钮对应的事件。',
  signal: controller.signal, // 宿主取消按钮调用 controller.abort()
  onProgress: event => console.error(event.runId, event.stage ?? event.type),
});
console.log(result.status, result.summary, result.evidence);
```

不同工程各调用一次 `delegate`，可用 `Promise.allSettled` 并行收回独立结果。每个进程分配独立编号和取消信号。对同一工程同时写入或构建仍会返回 `project_busy`。客户端返回经校验的终态，业务失败也要检查 `status`；缺少终态、编号不符或退出码冲突等异常应按结果未知处理。

## 退出码与结果

`exec --json` 将一个最终 JSON 对象写到 stdout。用 `protocolVersion`、`requestId`、`runId` 关联任务，结合退出码、`status` 和 `error` 判断终态。

默认只读时，`summary` 是模型回答。传入 `--allow-write` 或 `--build` 时，`summary` 由宿主根据实际写入、回包和编译结果生成。成功时另有 `modelSummary`，它是提交和构建前的模型分析，可用于查看修改理由或业务回答，不表示最终执行状态。

自动化调用请直接检查以下字段：

- `changedFiles`：已写入的相对路径列表。写入在构建之前；构建失败、取消或超时不自动回滚。即使失败，也要先核对列表和磁盘内容，必要时只带 `--build` 重新构建。
- `checks.parse` 记录二进制解析；`checks.pack` / `checks.compile` 分别记录回包和编译。默认只读时后两者为 `not_run`。要求构建时两项均为 `passed` 才算通过；失败阶段可为 `failed`，未执行或还没有结果的阶段为 `not_run`。
- `artifacts`：成功阶段的产物，每项含 `kind`（`pack` 对应 `.e`，`compile` 对应 `.exe`）和 `path`。`diagnostics` 提供构建错误的 `code` 和 `message`，不是完整工具日志。

`evidence` 列出工具实际读取的快照中的相对路径和行号（纯只读请求相对工作区，带 `--allow-write` 或 `--build` 时相对工程目录），例如 `[{"path":"src/订单.txt","line":12,"endLine":16}]`。行号从 1 开始，检索命中可省略 `endLine`；二进制工程行号指向解析文本。它能证明工具读过这些位置，不能证明模型结论一定正确。`truncated: true` 时不能据此断言工程中没有其他匹配。

| 退出码 | 状态 | 含义 / 建议 |
| --- | --- | --- |
| `0` | `succeeded` | 请求完成；只有显式要求构建时才表示编译通过，不代表产物运行过。 |
| `2` | `failed` | 参数或请求无效、工程不存在；检查协议、路径和输入。 |
| `3` | `failed` | 模型配置、运行时、解析器或构建环境（`build_unavailable`）不可用。 |
| `4` | `denied` | 检查路径、文件授权和本机策略，不要自动提权。 |
| `5` | `failed` | 模型或工具失败、工程忙（`project_busy`）、文件冲突（`write_conflict`）、依赖缺失（`missing_dependency`）、回包失败（`pack_failed`）或编译失败（`compile_failed`）等。 |
| `6` | `timed_out` | 超过 `--timeout-seconds`；核对本次状态后再决定重试。 |
| `7` | `cancelled` | 调用方中断任务。 |

默认超时 120 秒；显式值范围 1–3600 秒。`exec` 错误也尽量返回相同 JSON 结构。不要把模型文字回答当成解析、打包、编译或业务验证证据。

## 构建与回归

源码仓库提供：

```sh
npm run build:cli
npm run test:cli
# 生产构建改用 npm run build:cli -- --release
# 验证已部署目录可运行 npm run test:cli -- "D:\EAiCoding"
```

CLI 构建脚本要求 Windows x64，先准备随包模型运行时，再用 Cargo 构建 `eaicoding.exe` 到 `src-tauri/target/bin/eaicoding.exe`。运行时资源和工具目录也必须按实际包布局配齐；部署时 `bin`、`model-runtime` 和 `eagent-tools` 位于同一根目录。不要把 `bin` 中的控制台程序复制到桌面程序旁：Windows 不区分这两个文件名的大小写。

`scripts/test-cli.mjs` 使用临时工程和本机模拟模型，覆盖默认只读、协议与路径校验、凭据脱敏、本机策略、逐文件授权、模型失败不提交、并发互斥、文件冲突、JSONL 进度、超时、主动取消和跨工程并行隔离。

原生解析可单独验证：`cargo test --offline --locked --lib --manifest-path src-tauri/Cargo.toml cli_project::tests::bundled_console_project_is_parsed_without_mutation -- --ignored --exact`。该测试使用随包工具将临时控制台工程回包为 `.e` 再解析，核对启动子程序和原文件字节；不使用真实用户工程、模型或 ECL 编译器。

随包构建可单独验证：`cargo test --offline --locked --lib --manifest-path src-tauri/Cargo.toml cli_build::tests::builds_temporary_console_project_with_bundled_tools -- --ignored --exact`。该测试使用临时控制台工程，不验证模型修复或产物运行。

## 实测范围和剩余验收

- **只读委派**：此前 Windows x64 开发版、生产版和 NSIS 载荷暂存目录均通过模拟模型回归。另一次 DSH 联调在桌面退出时启动生产版 CLI，经临时回环适配器接入独立的 DSH 模型，对 `.e` 样本调用工程工具；主会话消费了 JSON 结果，原文件哈希未变。这不等于已验证 `.ec`、直连模型端点或完整安装体验。
- **受控修改与构建**：Windows x64 的开发构建和生产构建均已通过 `EAICODING_CLI_NATIVE=1 npm run test:cli`（Git Bash）。该回归用模拟模型和临时控制台工程驱动实际 CLI，验证缺少依赖、回包失败、ECL 编译失败，再授权修复返回值类型并重新编译；同时核对最终摘要与实际写入、构建结果一致。随包 e-packager 和 ECL 均为真实程序；检查 `.e` 和 EXE 产物，不运行 EXE。普通 `npm run test:cli` 不执行真实编译。
- **DSH 模型联调**：独立 DSH 子会话通过本机回环转接器在隔离的控制台样本中修复了运费公式，回包与 ECL 编译通过。该轮曾手工清除副本中系统核心库的机器路径。修复后另用本机模拟模型和生产版 CLI 对原样导出工程完成构建及授权修改后重编，日志确认加载随包核心库，原依赖清单未变。未验证独立模型服务直连。
- **多宿主协议**：Windows x64 开发版与生产版均通过本机模拟模型回归。两个工程同时发出模型请求后才放行，核对各自的订单号与运行编号；模型挂起时主动取消，确认连接关闭。另核对了超时、旧 JSON 与流式终态的一致性，以及真实写入、回包、编译的阶段顺序。
- **仍待验收**：真实业务工程、安装包和便携包在桌面开启/退出时的行为，以及两种不同外部 Agent 使用同一流式协议的联合验收。源码能力不等于发布版本，详见[路线图](cli-roadmap.md)。
