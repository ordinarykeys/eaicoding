# Agent 执行、检索与批量编辑

本文说明新增工具的实际边界；编译产物的自动运行验收暂未接入。

## 命令与交互终端

在设置 → Agent 执行中启用命令、交互终端与测试工具，并配置允许执行的程序。命令开关默认关闭；既有白名单会原样保留。交互终端默认使用 `powershell.exe`，旧配置需要自行将其列入白名单。

| 工具 | 用途 |
| --- | --- |
| `run_command` / `run_tests` | 等待白名单命令结束并返回真实退出状态；同步执行也纳入作用域清理。 |
| `start_command` | 后台启动程序，立即取得 `jobId`。 |
| `read_job_output` | 按 `nextCursor` 读取增量 stdout/stderr，或用有限 `waitMs` 等待新输出。 |
| `write_job_input` | 写入 stdin；需要提交一行时包含换行，`closeStdin` 发送 EOF。 |
| `list_jobs` / `cancel_job` | 查询本轮任务或停止并等待进程树清理。 |
| `terminal_open` / `terminal_write` | 创建独立 Windows PTY 并发送原样输入；提交命令使用回车。 |
| `terminal_read` / `terminal_list` / `terminal_close` | 读取输出、列举状态、关闭并回收终端进程树。 |

后台命令的游标按两个输出流到达顺序累计 UTF-16 字符偏移；PTY 游标按解码后的 UTF-8 字节累计。两者均使用有界环形缓冲，结果会明确报告旧日志淘汰、当前范围和后续游标；进程结束后仍需读完剩余输出。

这些资源只属于当前 Agent 运行作用域。子智能体、其他会话和用户手动打开的工作区终端相互隔离。本轮结束、停止或权限改变时关闭资源，重载后不重新执行旧任务。命令和终端输入沿用当前权限与逐调用批准；工作目录不构成操作系统沙箱。

后台任务在整个运行期间保留会话历史保护，进程停止后才记录最终文件状态。同一会话检查点下的后续编辑复用保护；工作区外的写入仍单独记录。在后台保护清理前，不能创建该会话的新检查点。

## 大型工程检索

`find_workspace_files` 使用 `pattern` 定位文件；`search_workspace` 使用 `query` 查内容。两者支持 `directory`、`include`、`exclude` 和 `cursor`。路径 glob 支持 `*`、`?`、`**` 和 `{txt,xml}` 等备选扩展；更复杂的语法会明确拒绝。

内容搜索支持字面量或 `regex: true`、大小写选项和 `contextLines`。UTF-8/GBK 严格解码；正则在可取消且有超时的 Worker 中执行。返回路径、行号、列号和上下文，长行片段会标出截断。

当 `nextCursor` 非空时，重复原查询、过滤与分页参数并传入该游标继续。游标绑定作用域、参数与搜索根，一次使用，五分钟有效。搜索预算暂停和最终覆盖遗漏分开报告：以 `nextCursor` 判断是否可续查，以 `coverage` 判断实际扫描范围；超大文件、链接、二进制和读取失败不会被静默当作已扫描。

遍历校验当前目录和续扫文件的变化，但已经扫描完的文件不会全部重读，因此结果是有明确覆盖信息的实时遍历，不是整个工程的原子快照。

## 批量文本修改

`preview_batch_edit` 在只读/计划模式下预检；`apply_batch_edit` 提交编辑，或通过 `dry_run: true` 只预览。每批最多 50 项，每项可使用多个 `replacements`。

| 操作 | 必需参数 |
| --- | --- |
| `update` | `path`、`expected_hash`，以及 `content` 或 `replacements`。 |
| `create` | 尚不存在的 `path` 与 `content`；不得提供 `expected_hash`。 |
| `delete` | `path` 与 `expected_hash`。 |
| `move` | `path`、`expected_hash`、尚不存在的 `destination`；可同时修改文本。 |

`expected_hash` 来自最近一次 `read_file.code_hash`。同一文件的多个 SEARCH 在原文中同时匹配，必须各自唯一且互不重叠；替换结果不会成为后一个 SEARCH 的输入。默认保留编码、CRLF 与 BOM，无法无损写入 GBK 时拒绝。

整批先检查路径、哈希和所有替换，再准备输出并提交。发现任一预检冲突时不改文件；提交中失败会按当前哈希尝试回滚，保留外部并发修改。必须检查 `success`、`rolled_back`、`partial`、`files` 和 `errors`，不能假定失败等于全部恢复。失败后实际残留差异在 `partial_source_changes`，成功修改会进入本轮差异面板。

父目录必须存在；拒绝重复/重叠路径、链接和 Windows 重解析点、二进制工程、Git/会话内部目录及工程身份元数据。移动操作的源和目标都参加权限与历史校验。

## 窗口控件精准编辑

`read_window_controls` 分页查看原生或 EXUI 窗口 XML 的控件树、可编辑属性和 `code_hash`，省略 base64 等不透明负载。`path` 必须是 XML 文件绝对路径；可用 `selector: {name?, native_id?}` 唯一定位控件，selector 至少有一个字段，`native_id` 为 int32。`offset` 为非负整数，`limit` 为 1–200，默认分别是 0、100。返回 `{path, code_hash, bytes, controls}`；按 `controls.next_offset` 续读时保留相同 path/selector。

`preview_window_control_edit` 可在只读/计划模式预检，强制 `dry_run=true`，不创建写入历史。`edit_window_controls` 默认提交，或用 `dry_run: true` 只预览。两者参数是 `path`、最近读取的 64 位 `expected_hash`、1–50 项 `operations`，以及可选布尔值 `dry_run`。未知字段、空 selector、类型或范围不匹配均拒绝。

| 操作 | 参数与边界 |
| --- | --- |
| `set_attributes` | `target`、`attributes: Record<string,string>`；调整坐标也使用此操作。 |
| `delete` | `target`；删除前先检索控件名在事件代码等源码中的引用。 |
| `move` | `target` 与恰好一个 `before` / `after` selector；只支持同父控件的兄弟排序。 |
| `insert` | `parent`、`xml`，可选一个 `before` / `after`；XML 片段最多 64 KiB UTF-8，后端递归清除新控件的原生 ID。 |

保留 UTF-8/BOM 和未改区域原始字节，不插入 XML 注释，不重传既有 base64，不支持跨父或选择夹页迁移。重命名和删除不会自动重写事件代码，执行前必须先检查源码引用；pack、unpack、compile 的成功状态需分别验证，预检成功不能代替编译验证。

已有控件的 `原生ID` 和 `扩展属性数据` 不允许通过属性操作改写。新节点可以使用公开属性，已有 ID 会递归移除；带非空私有扩展数据的复制片段会被拒绝，不能只删 ID 就假定私有引用已重建。删除或改名时若检测到目标外扩展数据包含目标 ID 或名称，也会拒绝；这项保守检测不能替代支持库私有格式的完整校验。夹页、事件定义和属性元数据不作为控件编辑目标。

原生编辑返回 `{path, changed, dry_run, before_hash, code_hash, after_hash, bytes, changes, source_change: null}`。`changes` 只含结构摘要；预览时 `code_hash` 仍为原始文件哈希，`after_hash` 是预测输出，提交时二者均为最终文件哈希。成功提交且实际变化时，`file_change: {path, change_kind: "modified", before_hash, after_hash}` 进入本轮文件差异记录，不伪造文本前后镜像。历史通过统一原生命令路径规划保护完整文件，已发出的保护写入结束后才捕获最终字节。

## 验证

JavaScript 工具回归入口为 `npm run test:agent-tools`。原生批量事务和终端缓冲/权限测试通过 Cargo 单元测试运行；真实 PowerShell PTY 测试标为 ignored，需显式启用。测试进程和临时文件在结束时回收。

窗口工具专项回归为 `npm run test:window-controls`，同时运行工具集成和原生定向测试。原生测试复用项目依赖锁，需要本机已有对应 Cargo 缓存；常规 `cargo test --lib` 也包含这些原生模块。可用 `EAICODING_WINDOW_XML_SOURCE` 与 `EAICODING_WINDOW_XML_EXPECTED` 指定删除前后 XML，再执行 `node scripts/test-window-controls-native.mjs --real-fixture` 做只读真实工程重放。回包、重新解包与编译仍须分别执行验证。
