//! Session/call permission boundary. DSH permission presets da0d984, MIT © 2026 DeepSeek.
//! The UI owns mode selection; tool arguments cannot select or enlarge a scope.
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    ReadOnly,
    WorkspaceWrite,
    Full,
}
impl Mode {
    fn parse(value: &Value) -> Result<Self, String> {
        match value.as_str() {
            Some("read-only") => Ok(Self::ReadOnly),
            Some("workspace-write") => Ok(Self::WorkspaceWrite),
            Some("danger-full-access") => Ok(Self::Full),
            _ => Err("无效权限模式".into()),
        }
    }
}
struct Call {
    revision: u64,
    read_only: bool,
    unconfined: bool,
    approved: bool,
    tool: String,
    arguments: Value,
    paths: Vec<PathBuf>,
    ecode_read_roots: Vec<PathBuf>,
    native_commands: HashMap<String, NativeCommandPermit>,
}
struct NativeCommandPermit {
    command: String,
    payload: Value,
}
struct Scope {
    root: PathBuf,
    mode: Mode,
    revision: u64,
    calls: HashMap<String, Call>,
}
static SCOPES: LazyLock<Mutex<HashMap<String, Scope>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("缺少权限字段：{key}"))
}
fn canonical(path: &Path) -> Result<PathBuf, String> {
    match std::fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or_else(|| error.to_string())?;
            let name = path.file_name().ok_or_else(|| error.to_string())?;
            Ok(canonical(parent)?.join(name))
        }
        Err(error) => Err(error.to_string()),
    }
}
fn inside(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        PathBuf::from(path.to_string_lossy().to_lowercase())
            .starts_with(PathBuf::from(root.to_string_lossy().to_lowercase()))
    }
    #[cfg(not(windows))]
    {
        path.starts_with(root)
    }
}
fn resolved(root: &Path, value: &str) -> Result<PathBuf, String> {
    canonical(&root.join(value))
}

/// Mirror lifecycle before forwarding to Node. Native dispatch rechecks the same current revision.
pub fn prepare_runtime(input: &Value) -> Result<(), String> {
    let operation = input["operation"].as_str().unwrap_or_default();
    if !operation.starts_with("scope.") {
        return Ok(());
    }
    let id = field(input, "scopeId")?;
    let mut scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
    if operation == "scope.open" {
        let root = Path::new(field(input, "workspaceRoot")?);
        if !root.is_absolute() {
            return Err("工作区必须是绝对路径".into());
        }
        let root = canonical(root)?;
        if !root.is_dir() {
            return Err("工作区不是目录".into());
        }
        if scopes.contains_key(id) {
            return Err("权限作用域已存在".into());
        }
        let mode = if input["readOnly"] == true {
            Mode::ReadOnly
        } else {
            Mode::parse(
                input
                    .get("permissionMode")
                    .unwrap_or(&json!("danger-full-access")),
            )?
        };
        scopes.insert(
            id.into(),
            Scope {
                root,
                mode,
                revision: 1,
                calls: HashMap::new(),
            },
        );
        crate::agent_terminal::open_scope(id)?;
        return Ok(());
    }
    if operation == "scope.close" {
        scopes.remove(id);
        drop(scopes);
        crate::agent_terminal::close_scope(id)?;
        return Ok(());
    }
    if operation == "scope.update" {
        let mode = Mode::parse(&input["permissionMode"])?;
        let revision = {
            let scope = scopes.get_mut(id).ok_or("原生权限作用域已失效")?;
            if scope.mode == mode {
                return Ok(());
            }
            // Bump the revision and drop every call permit before any teardown so a
            // stale permit can never validate against the new mode.
            scope.mode = mode;
            scope.revision += 1;
            scope.calls.clear();
            scope.revision
        };
        // Terminal teardown revokes leases and then joins the PTY reader/waiter
        // threads (terminate_and_wait can wait seconds). Never run it while SCOPES
        // is held: the WebView2 IPC callback validates permissions synchronously
        // with the same mutex, so holding it here stalls the UI host thread.
        drop(scopes);
        crate::agent_terminal::close_scope(id)?;
        // A concurrent scope.close/scope.update may own the terminal registry now;
        // reopen only while this revision is still current. open_scope is a plain
        // registry insert, so the documented SCOPES -> TERMINALS order still holds.
        let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
        if scopes
            .get(id)
            .is_some_and(|scope| scope.revision == revision && scope.mode == mode)
        {
            crate::agent_terminal::open_scope(id)?;
        }
        return Ok(());
    }
    let scope = scopes.get_mut(id).ok_or("原生权限作用域已失效")?;
    match operation {
        "scope.call.open" => {
            let call_id = field(input, "callId")?;
            if scope.calls.contains_key(call_id) {
                return Err("调用权限 ID 重复".into());
            }
            let read_only = input["readOnly"] == true;
            if scope.mode == Mode::ReadOnly && !read_only {
                return Err("只读模式禁止修改、导出、编译和命令".into());
            }
            let mut paths = Vec::new();
            if let Some(items) = input["paths"].as_array() {
                for item in items {
                    if item["write"] == true {
                        paths.push(resolved(&scope.root, field(item, "path")?)?);
                    }
                }
            }
            scope.calls.insert(
                call_id.into(),
                Call {
                    revision: scope.revision,
                    read_only,
                    unconfined: input["unconfined"] == true,
                    approved: false,
                    tool: field(input, "toolName")?.into(),
                    arguments: input["arguments"].clone(),
                    paths,
                    ecode_read_roots: Vec::new(),
                    native_commands: HashMap::new(),
                },
            );
        }
        "scope.call.approve" => {
            let call = scope
                .calls
                .get_mut(field(input, "callId")?)
                .ok_or("调用批准已失效")?;
            if scope.mode == Mode::ReadOnly
                || call.revision != scope.revision
                || call.tool != field(input, "toolName")?
                || call.arguments != input["arguments"]
            {
                return Err("批准已失效或调用参数改变".into());
            }
            call.approved = true;
        }
        "scope.call.close" => {
            scope.calls.remove(field(input, "callId")?);
        }
        _ => {}
    }
    Ok(())
}

/// Issue a one-use permit for one exact native command payload inside a tool call.
/// The caller attaches the returned commandId to that native invocation.
pub fn issue_native_command(input: &Value) -> Result<Value, String> {
    if field(input, "operation")? != "scope.command.open" {
        return Err("无效原生命令许可请求".into());
    }
    let scope_id = field(input, "scopeId")?;
    let call_id = field(input, "callId")?;
    let command = field(input, "command")?;
    let payload = input.get("payload").ok_or("缺少原生命令参数")?;
    if !READ_COMMANDS.contains(&command) && !WRITE_COMMANDS.contains(&command) {
        return Err(format!("调用许可未授权原生命令：{command}"));
    }

    let mut scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
    let scope = scopes.get_mut(scope_id).ok_or("原生权限作用域已失效")?;
    let revision = scope.revision;
    let call = scope.calls.get_mut(call_id).ok_or("原生调用权限已失效")?;
    if call.revision != revision {
        return Err("权限已改变，原调用许可失效".into());
    }
    let normalized = native_command_payload(payload);
    if READ_COMMANDS.contains(&command)
        && (!native_read_command_matches_tool(&call.tool, command)
            || !direct_read_payload_matches(&scope.root, scope.mode, call, command, &normalized))
    {
        return Err("原生命令与读取调用许可不匹配".into());
    }
    if WRITE_COMMANDS.contains(&command) && !native_write_command_matches_tool(&call.tool, command)
    {
        return Err("原生命令与调用许可不匹配".into());
    }
    if WRITE_COMMANDS.contains(&command)
        && !direct_write_payload_matches(call, command, &normalized)
    {
        return Err("原生命令参数与调用许可不匹配".into());
    }
    if command == "summarize_ecode_project_for_agent" {
        if let Some(project_dir) = normalized["ecodeDir"].as_str() {
            if let Ok(project_dir) = canonical(Path::new(project_dir)) {
                if project_dir.is_dir() {
                    if call
                        .ecode_read_roots
                        .iter()
                        .any(|authorized| authorized != &project_dir)
                    {
                        return Err("一次工具调用不能切换 ECode 项目目录".into());
                    }
                    if call.ecode_read_roots.is_empty() {
                        call.ecode_read_roots.push(project_dir);
                    }
                }
            }
        }
    }
    let command_id = format!("native-{:032x}", rand::random::<u128>());
    call.native_commands.insert(
        command_id.clone(),
        NativeCommandPermit {
            command: command.into(),
            payload: normalized,
        },
    );
    Ok(json!({"commandId":command_id}))
}

fn native_command_payload(payload: &Value) -> Value {
    let mut payload = payload.clone();
    if let Some(object) = payload.as_object_mut() {
        for key in ["agentPermission", "requestId", "request_id", "commandId"] {
            object.remove(key);
        }
    }
    payload
}

pub(crate) fn reset_terminals() -> Result<(), String> {
    let ids = {
        let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
        scopes.keys().cloned().collect::<Vec<_>>()
    };
    for id in ids {
        // close_scope joins PTY threads, so SCOPES stays unlocked around it; the
        // reopen is a plain registry insert and re-checks that the scope still lives.
        crate::agent_terminal::close_scope(&id)?;
        let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
        if scopes.contains_key(id.as_str()) {
            crate::agent_terminal::open_scope(&id)?;
        }
    }
    Ok(())
}

const READ_COMMANDS: &[&str] = &[
    "parse_efile",
    "summarize_ecode_project_for_agent",
    "read_project_snapshot",
    "diff_project_snapshot",
    "read_text_file_for_agent",
    "list_workspace_directory",
    "scan_easy_language_env",
    "probe_easy_language_env",
    "prepare_agent_context",
    "search_jingyi_module_rust",
];
const WRITE_COMMANDS: &[&str] = &[
    "inspect_support_library",
    "snapshot_project",
    "restore_project_snapshot",
    "write_text_file",
    "apply_text_patch_for_agent",
    "export_efile_to_ecode",
    "generate_efile_from_ecode",
    "generate_efile_from_code",
    "generate_gui_project",
    "compile_efile",
];

/// A tool permission authorizes only the native commands that its executor can
/// issue. Most tools map 1:1; the explicit aliases below cover wrappers and
/// compound workflow tools that intentionally invoke several native commands.
fn native_write_command_matches_tool(tool: &str, command: &str) -> bool {
    if tool == command {
        return true;
    }
    match tool {
        "save_text_file" => command == "write_text_file",
        "apply_search_replace" => command == "apply_text_patch_for_agent",
        "build_ecode_project" => {
            matches!(command, "generate_efile_from_ecode" | "compile_efile")
        }
        "build_original_efile_baseline" => matches!(
            command,
            "export_efile_to_ecode" | "generate_efile_from_ecode" | "compile_efile"
        ),
        "start_project_closed_loop" => matches!(
            command,
            "export_efile_to_ecode"
                | "generate_efile_from_ecode"
                | "compile_efile"
                | "snapshot_project"
                | "write_text_file"
        ),
        "finish_project_closed_loop" => matches!(
            command,
            "generate_efile_from_ecode" | "compile_efile" | "write_text_file"
        ),
        "closed_loop_build" => matches!(command, "generate_efile_from_code" | "compile_efile"),
        _ => false,
    }
}

fn native_read_command_matches_tool(tool: &str, command: &str) -> bool {
    match command {
        "parse_efile" => matches!(tool, "parse_efile" | "start_project_closed_loop"),
        "read_text_file_for_agent" => matches!(
            tool,
            "read_file"
                | "analyze_ecode_project"
                | "inspect_ecode_context"
                | "start_project_closed_loop"
                | "finish_project_closed_loop"
                | "restore_project_snapshot"
        ),
        "prepare_agent_context" => tool == "prepare_agent_context",
        "list_workspace_directory" => tool == "list_workspace_files",
        "scan_easy_language_env" => tool == "scan_easy_language_env",
        "summarize_ecode_project_for_agent" => {
            matches!(
                tool,
                "summarize_ecode_project"
                    | "analyze_ecode_project"
                    | "inspect_ecode_context"
                    | "start_project_closed_loop"
            )
        }
        "read_project_snapshot" => tool == "start_project_closed_loop",
        "diff_project_snapshot" => tool == "finish_project_closed_loop",
        "search_jingyi_module_rust" => tool == "search_jingyi_module",
        _ => false,
    }
}

fn optional_unsigned_matches(call: &Call, payload: &Value, native: &str, argument: &str) -> bool {
    let expected = call
        .arguments
        .get(argument)
        .filter(|value| !value.is_null());
    let actual = payload.get(native).filter(|value| !value.is_null());
    match (expected, actual) {
        (None, None) => true,
        (Some(expected), Some(actual)) => {
            expected.as_u64().is_some() && expected == actual && actual.as_u64().is_some()
        }
        _ => false,
    }
}

fn native_project_read_is_allowed(
    scope_root: &Path,
    mode: Mode,
    call: &Call,
    project_dir: &str,
) -> bool {
    let Ok(project) = canonical(Path::new(project_dir)) else {
        return false;
    };
    if let Some(expected) = call.arguments["ecode_dir"].as_str().map(str::trim) {
        return canonical(Path::new(expected)).is_ok_and(|expected| expected == project);
    }
    mode == Mode::Full || call.approved || inside(&project, scope_root)
}

fn native_workflow_state_request_matches(call: &Call, payload: &Value) -> bool {
    let Some(state_path) = call.arguments["workflow_state_path"]
        .as_str()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    else {
        return true;
    };
    let state_path = Path::new(state_path);
    let Some(state_name) = state_path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some(workflow_id) = state_name.strip_suffix(".state.json") else {
        return false;
    };
    let Some(state_directory) = state_path.parent() else {
        return false;
    };
    let Some(project_directory) = state_directory.parent().and_then(Path::parent) else {
        return false;
    };
    let request = &payload["request"];
    let Some(request_project) = request["projectDir"].as_str() else {
        return false;
    };
    let Some(snapshot_path) = request["snapshotPath"].as_str() else {
        return false;
    };
    let snapshot_path = Path::new(snapshot_path);
    let snapshot_name = format!("{workflow_id}.snapshot.json");
    canonical(project_directory).is_ok_and(|expected| {
        canonical(Path::new(request_project)).is_ok_and(|actual| actual == expected)
    }) && canonical(state_directory).is_ok_and(|expected| {
        snapshot_path.file_name().and_then(|name| name.to_str()) == Some(snapshot_name.as_str())
            && snapshot_path
                .parent()
                .is_some_and(|parent| canonical(parent).is_ok_and(|parent| parent == expected))
    }) && request["workflowId"].as_str() == Some(workflow_id)
}

fn direct_read_payload_matches(
    scope_root: &Path,
    mode: Mode,
    call: &Call,
    command: &str,
    payload: &Value,
) -> bool {
    match command {
        "parse_efile" => {
            let Some(expected_path) = call.arguments["target_path"].as_str().map(str::trim) else {
                return false;
            };
            let path = Path::new(expected_path);
            payload_has_only_fields(payload, &["filePath"])
                && !expected_path.is_empty()
                && path.is_absolute()
                && path.extension().is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("e") || extension.eq_ignore_ascii_case("ec")
                })
                && payload["filePath"].as_str() == Some(expected_path)
        }
        "prepare_agent_context" => {
            let expected_root = call.arguments["workspace_root"].as_str();
            let actual_root = payload["workspaceRoot"].as_str();
            payload_has_only_fields(payload, &["workspaceRoot"])
                && expected_root.is_some_and(|root| {
                    canonical(Path::new(root)).is_ok_and(|root| root == scope_root)
                })
                && actual_root.is_some_and(|root| {
                    canonical(Path::new(root)).is_ok_and(|root| root == scope_root)
                })
        }
        "read_text_file_for_agent" => {
            if matches!(
                call.tool.as_str(),
                "analyze_ecode_project" | "inspect_ecode_context"
            ) {
                return ecode_internal_source_read_matches(call, payload);
            }
            if call.tool == "start_project_closed_loop"
                && payload.get("startChar").and_then(Value::as_u64).is_some()
            {
                return ecode_internal_source_read_matches(call, payload);
            }
            if matches!(
                call.tool.as_str(),
                "start_project_closed_loop"
                    | "finish_project_closed_loop"
                    | "restore_project_snapshot"
            ) {
                return closed_loop_internal_read_matches(scope_root, mode, call, payload);
            }
            if call.tool != "read_file" {
                return false;
            }
            let Some(expected_path) = call.arguments["file_path"].as_str().map(str::trim) else {
                return false;
            };
            let expected_max_chars = match call.arguments.get("max_chars").filter(|v| !v.is_null())
            {
                Some(value) => match value.as_u64() {
                    Some(value) => value.min(6000),
                    None => return false,
                },
                None => 6000,
            };
            payload_has_only_fields(
                payload,
                &["filePath", "maxChars", "startChar", "startLine", "maxLines"],
            ) && !expected_path.is_empty()
                && payload["filePath"].as_str() == Some(expected_path)
                && payload["maxChars"].as_u64() == Some(expected_max_chars)
                && optional_unsigned_matches(call, payload, "startChar", "start_char")
                && optional_unsigned_matches(call, payload, "startLine", "start_line")
                && optional_unsigned_matches(call, payload, "maxLines", "max_lines")
        }
        "list_workspace_directory" => {
            let expected_directory = call.arguments["directory"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let actual_directory = payload["directory"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let expected_offset = call.arguments["offset"]
                .as_i64()
                .map(|offset| offset.max(0) as u64)
                .unwrap_or(0);
            // Reads use the same host-readable path scope in every permission mode.
            // Workspace-write restricts mutations, not discovery or analysis.
            let expected_allow_outside = true;
            let directory_is_allowed = expected_directory.is_none_or(|directory| {
                Path::new(directory).is_absolute()
                    && canonical(Path::new(directory)).is_ok_and(|directory| directory.is_dir())
            });
            payload_has_only_fields(payload, &["root", "directory", "offset", "allowOutside"])
                && payload["root"].as_str().is_some_and(|root| {
                    canonical(Path::new(root)).is_ok_and(|root| root == scope_root)
                })
                && expected_directory == actual_directory
                && payload["offset"].as_u64() == Some(expected_offset)
                && payload["allowOutside"].as_bool() == Some(expected_allow_outside)
                && directory_is_allowed
        }
        "scan_easy_language_env" => payload_has_only_fields(payload, &[]),
        "search_jingyi_module_rust" => {
            let expected_query = call.arguments["query"].as_str().map(str::trim);
            let expected_limit = match call.arguments.get("limit").filter(|value| !value.is_null())
            {
                Some(value) => match value.as_u64() {
                    Some(value) => value.clamp(1, 20),
                    None => return false,
                },
                None => 8,
            };
            payload_has_only_fields(payload, &["query", "limit"])
                && expected_query.is_some_and(|query| payload["query"].as_str() == Some(query))
                && payload["limit"].as_u64() == Some(expected_limit)
        }
        "summarize_ecode_project_for_agent" => {
            let expected_directory = call.arguments["ecode_dir"].as_str().map(str::trim);
            let project_dir = payload["ecodeDir"].as_str();
            let expected_modules = match call.arguments.get("include_modules") {
                Some(Value::Bool(value)) => *value,
                Some(Value::String(value)) => value.eq_ignore_ascii_case("true"),
                _ => false,
            };
            let expected_max_files = if call.tool == "start_project_closed_loop" {
                call.arguments
                    .get("max_files")
                    .filter(|value| !value.is_null())
                    .cloned()
                    .unwrap_or_else(|| json!(500))
            } else if matches!(
                call.tool.as_str(),
                "analyze_ecode_project" | "inspect_ecode_context"
            ) {
                json!(0)
            } else {
                call.arguments
                    .get("max_files")
                    .filter(|value| value.is_number())
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            let directory_matches = match (expected_directory, project_dir) {
                (Some(expected), Some(actual)) if !expected.is_empty() => expected == actual.trim(),
                (_, Some(actual)) => native_project_read_is_allowed(scope_root, mode, call, actual),
                _ => false,
            };
            let max_files_matches = if call.tool == "start_project_closed_loop" {
                payload["maxFiles"] == expected_max_files || payload["maxFiles"] == json!(0)
            } else {
                payload["maxFiles"] == expected_max_files
            };
            payload_has_only_fields(payload, &["ecodeDir", "includeModules", "maxFiles"])
                && directory_matches
                && payload["includeModules"].as_bool() == Some(expected_modules)
                && max_files_matches
        }
        "read_project_snapshot" | "diff_project_snapshot" => {
            let project_argument = "ecode_dir";
            let matches_request = native_request_project_matches(call, payload, project_argument);
            let request = &payload["request"];
            let project_dir = request["projectDir"].as_str();
            let explicit_finish_identity_matches = if command == "diff_project_snapshot" {
                [
                    ("snapshotPath", "snapshot_path"),
                    ("workflowId", "workflow_id"),
                ]
                .iter()
                .all(|(native, argument)| {
                    call.arguments
                        .get(*argument)
                        .filter(|value| !value.is_null())
                        .is_none_or(|value| {
                            value
                                .as_str()
                                .map(str::trim)
                                .is_some_and(|expected| request[*native].as_str() == Some(expected))
                        })
                })
            } else {
                true
            };
            matches_request
                && explicit_finish_identity_matches
                && (command != "diff_project_snapshot"
                    || native_workflow_state_request_matches(call, payload))
                && project_dir.is_some_and(|path| {
                    native_project_read_is_allowed(scope_root, mode, call, path)
                })
        }
        _ => false,
    }
}

fn ecode_internal_source_read_matches(call: &Call, payload: &Value) -> bool {
    const MAX_SOURCE_CHARS: u64 = 8 * 1024 * 1024;

    if !payload_has_only_fields(
        payload,
        &["filePath", "maxChars", "startChar", "startLine", "maxLines"],
    ) {
        return false;
    }
    let Some(file_path) = payload["filePath"].as_str() else {
        return false;
    };
    let Some(max_chars) = payload["maxChars"].as_u64() else {
        return false;
    };
    let Some(start_char) = payload["startChar"].as_u64() else {
        return false;
    };
    let source = match canonical(Path::new(file_path)) {
        Ok(path) if Path::new(file_path).is_absolute() => path,
        _ => return false,
    };
    let include_modules = match call.arguments.get("include_modules") {
        Some(Value::Bool(value)) => *value,
        Some(Value::String(value)) => value.eq_ignore_ascii_case("true"),
        _ => false,
    };
    let project_root_matches = if matches!(
        call.tool.as_str(),
        "analyze_ecode_project" | "inspect_ecode_context"
    ) {
        let Some(project_dir) = call.arguments["ecode_dir"].as_str().map(str::trim) else {
            return false;
        };
        let Ok(project) = canonical(Path::new(project_dir)) else {
            return false;
        };
        project.is_dir()
            && call.ecode_read_roots.contains(&project)
            && inside(&source, &project)
            && crate::ecode_project::is_readable_source_path(&project, &source, include_modules)
    } else {
        call.tool == "start_project_closed_loop"
            && call.ecode_read_roots.iter().any(|project| {
                inside(&source, project)
                    && crate::ecode_project::is_readable_source_path(
                        project,
                        &source,
                        include_modules,
                    )
            })
    };

    project_root_matches
        && (1..=MAX_SOURCE_CHARS).contains(&max_chars)
        && start_char <= MAX_SOURCE_CHARS
        && payload.get("startLine").is_none_or(Value::is_null)
        && payload.get("maxLines").is_none_or(Value::is_null)
}

fn closed_loop_internal_read_matches(
    scope_root: &Path,
    mode: Mode,
    call: &Call,
    payload: &Value,
) -> bool {
    const HASH_READ_CHARS: u64 = 1;
    const WORKFLOW_STATE_READ_CHARS: u64 = 8_000_000;

    if !payload_has_only_fields(
        payload,
        &["filePath", "maxChars", "startChar", "startLine", "maxLines"],
    ) || payload
        .get("startChar")
        .is_some_and(|value| !value.is_null())
        || payload
            .get("startLine")
            .is_some_and(|value| !value.is_null())
        || payload
            .get("maxLines")
            .is_some_and(|value| !value.is_null())
    {
        return false;
    }
    let Some(file_path) = payload["filePath"].as_str() else {
        return false;
    };
    let Some(max_chars) = payload["maxChars"].as_u64() else {
        return false;
    };
    let path = match canonical(Path::new(file_path)) {
        Ok(path) if Path::new(file_path).is_absolute() => path,
        _ => return false,
    };

    if max_chars == WORKFLOW_STATE_READ_CHARS {
        return matches!(
            call.tool.as_str(),
            "finish_project_closed_loop" | "restore_project_snapshot"
        ) && workflow_state_path_matches(call, &path);
    }
    if max_chars != HASH_READ_CHARS
        || !matches!(
            call.tool.as_str(),
            "start_project_closed_loop" | "finish_project_closed_loop"
        )
    {
        return false;
    }
    let Some(project_root) = closed_loop_project_root(scope_root, mode, call) else {
        return false;
    };
    inside(&path, &project_root)
}

fn workflow_state_path_matches(call: &Call, actual: &Path) -> bool {
    let expected = if let Some(path) = call.arguments["workflow_state_path"]
        .as_str()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        PathBuf::from(path)
    } else {
        let Some(project_dir) = call.arguments["ecode_dir"].as_str().map(str::trim) else {
            return false;
        };
        let Some(workflow_id) = call.arguments["workflow_id"]
            .as_str()
            .map(str::trim)
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 128
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            })
        else {
            return false;
        };
        Path::new(project_dir)
            .join(".eagent")
            .join("closed-loop")
            .join(format!("{workflow_id}.state.json"))
    };
    let Ok(expected) = canonical(&expected) else {
        return false;
    };
    let Some(state_name) = actual.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some(workflow_id) = state_name.strip_suffix(".state.json") else {
        return false;
    };
    if workflow_id.is_empty()
        || workflow_id.len() > 128
        || !workflow_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || call.arguments["workflow_id"]
            .as_str()
            .is_some_and(|expected| expected.trim() != workflow_id)
    {
        return false;
    }
    let Some(project_dir) = actual
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
    else {
        return false;
    };
    canonical(project_dir).is_ok_and(|project| {
        (call.arguments["ecode_dir"].as_str().is_none_or(|expected| {
            canonical(Path::new(expected.trim())).is_ok_and(|expected| expected == project)
        })) && expected == actual
    })
}

fn closed_loop_project_root(scope_root: &Path, mode: Mode, call: &Call) -> Option<PathBuf> {
    if call.tool == "start_project_closed_loop" {
        return call.ecode_read_roots.first().cloned();
    }
    let project = if let Some(project_dir) = call.arguments["ecode_dir"].as_str().map(str::trim) {
        PathBuf::from(project_dir)
    } else {
        let state_path = call.arguments["workflow_state_path"].as_str()?.trim();
        Path::new(state_path)
            .parent()?
            .parent()?
            .parent()?
            .to_path_buf()
    };
    let project = canonical(&project).ok()?;
    (project.is_dir() && native_project_read_is_allowed(scope_root, mode, call, project.to_str()?))
        .then_some(project)
}

fn payload_has_only_fields(payload: &Value, allowed: &[&str]) -> bool {
    payload.as_object().is_some_and(|object| {
        object.keys().all(|key| {
            matches!(
                key.as_str(),
                "agentPermission" | "requestId" | "request_id" | "commandId"
            ) || allowed.contains(&key.as_str())
        })
    })
}

fn save_text_file_payload_matches(call: &Call, payload: &Value) -> bool {
    payload_has_only_fields(
        payload,
        &["filePath", "content", "encoding", "expectedHash"],
    ) && payload.get("filePath").is_some()
        && payload.get("content").is_some()
        && payload.get("encoding").is_some()
        && payload.get("expectedHash").is_some()
        && payload["filePath"] == call.arguments["path"]
        && payload["content"] == call.arguments["content"]
        && payload["encoding"] == call.arguments["encoding"]
        && payload["expectedHash"] == call.arguments["expected_hash"]
}

fn parsed_search_replace_patch(text: &str) -> Option<(String, String, String)> {
    let lines: Vec<_> = text.split('\n').collect();
    let markers = ["<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE"];
    let mut positions = Vec::new();
    for (index, raw) in lines.iter().enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if markers.contains(&line) {
            if line != *markers.get(positions.len())? {
                return None;
            }
            positions.push(index);
        }
    }
    let [start, separator, end] = positions[..] else {
        return None;
    };
    let header = lines[..start].iter().find(|line| {
        line.get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("PATH:"))
    })?;
    let path = header[5..].trim();
    let field = |from: usize, to: usize| {
        let mut value = lines[from + 1..to].join("\n");
        if value.ends_with('\r') {
            value.pop();
        }
        value
    };
    let search = field(start, separator);
    if path.is_empty() || search.is_empty() {
        return None;
    }
    Some((path.to_owned(), search, field(separator, end)))
}

fn apply_search_replace_payload_matches(call: &Call, payload: &Value) -> bool {
    let fields = if let Some(patch) = call.arguments["patch"]
        .as_str()
        .filter(|patch| !patch.trim().is_empty())
    {
        parsed_search_replace_patch(patch)
    } else {
        let (Some(path), Some(search), Some(replace)) = (
            call.arguments["path"].as_str(),
            call.arguments["search"].as_str(),
            call.arguments["replace"].as_str(),
        ) else {
            return false;
        };
        if path.trim().is_empty() || search.is_empty() {
            return false;
        }
        Some((
            path.trim().to_owned(),
            search.to_owned(),
            replace.to_owned(),
        ))
    };
    let Some((path, search, replace)) = fields else {
        return false;
    };
    let optional_text = |key: &str| {
        call.arguments[key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    payload_has_only_fields(
        payload,
        &["filePath", "search", "replace", "expectedHash", "encoding"],
    ) && ["filePath", "search", "replace", "expectedHash", "encoding"]
        .iter()
        .all(|key| payload.get(*key).is_some())
        && payload["filePath"] == path
        && payload["search"] == search
        && payload["replace"] == replace
        && payload["expectedHash"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            == optional_text("expected_hash")
        && payload["encoding"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            == optional_text("encoding")
}

fn direct_write_payload_matches(call: &Call, command: &str, payload: &Value) -> bool {
    match (call.tool.as_str(), command) {
        ("inspect_support_library", "inspect_support_library") => {
            let fne_path = call.arguments["fne_path"].as_str().map(str::trim);
            let query = call.arguments["query"]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let max_items = call.arguments["max_items"].as_u64();
            payload_has_only_fields(payload, &["fnePath", "query", "maxItems"])
                && payload.get("fnePath").is_some()
                && payload.get("query").is_some()
                && payload.get("maxItems").is_some()
                && fne_path.is_some_and(|path| !path.is_empty() && payload["fnePath"] == path)
                && payload["query"]
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    == query
                && payload["maxItems"].as_u64() == max_items
        }
        ("save_text_file", "write_text_file")
        | ("apply_search_replace", "apply_text_patch_for_agent") => true,
        ("export_efile_to_ecode", "export_efile_to_ecode") => native_arguments_match(
            call,
            payload,
            &[("sourcePath", "target_path"), ("outputDir", "output_path")],
        ),
        ("generate_efile_from_ecode", "generate_efile_from_ecode") => {
            native_arguments_match(
                call,
                payload,
                &[("ecodeDir", "ecode_dir"), ("outputPath", "output_path")],
            ) && native_optional_string_matches(call, payload, "outputPath", "output_path", "")
        }
        ("generate_efile_from_code", "generate_efile_from_code") => native_arguments_match(
            call,
            payload,
            &[
                ("code", "code"),
                ("outputPath", "output_path"),
                ("modulePaths", "module_paths"),
            ],
        ),
        ("generate_gui_project", "generate_gui_project") => native_arguments_match(
            call,
            payload,
            &[
                ("project", "project"),
                ("outputPath", "output_path"),
                ("modulePaths", "module_paths"),
            ],
        ),
        ("compile_efile", "compile_efile") => native_arguments_match(
            call,
            payload,
            &[
                ("sourcePath", "target_path"),
                ("outputPath", "output_path"),
                ("staticLink", "static_link"),
                ("modulePaths", "module_paths"),
            ],
        ),
        ("build_ecode_project", "generate_efile_from_ecode") => {
            native_arguments_match(
                call,
                payload,
                &[
                    ("ecodeDir", "ecode_dir"),
                    ("outputPath", "source_output_path"),
                ],
            ) && native_optional_string_matches(
                call,
                payload,
                "outputPath",
                "source_output_path",
                "",
            )
        }
        ("build_ecode_project", "compile_efile") => {
            native_arguments_match(
                call,
                payload,
                &[
                    ("sourcePath", "generated_source_path"),
                    ("outputPath", "exe_output_path"),
                    ("staticLink", "static_link"),
                    ("modulePaths", "module_paths"),
                ],
            ) && payload["staticLink"].as_bool()
                == Some(call.arguments["static_link"].as_bool().unwrap_or(true))
        }
        ("build_original_efile_baseline", "export_efile_to_ecode") => native_arguments_match(
            call,
            payload,
            &[("sourcePath", "target_path"), ("outputDir", "output_path")],
        ),
        ("build_original_efile_baseline", "generate_efile_from_ecode") => {
            native_arguments_match(call, payload, &[("outputPath", "output_path")])
        }
        ("build_original_efile_baseline", "compile_efile") => {
            native_arguments_match(
                call,
                payload,
                &[
                    ("staticLink", "static_link"),
                    ("modulePaths", "module_paths"),
                ],
            ) && payload["staticLink"].as_bool()
                == Some(call.arguments["static_link"].as_bool().unwrap_or(true))
        }
        ("start_project_closed_loop", "export_efile_to_ecode") => native_arguments_match(
            call,
            payload,
            &[("sourcePath", "target_path"), ("outputDir", "output_path")],
        ),
        ("start_project_closed_loop", "snapshot_project") => {
            native_request_project_matches(call, payload, "ecode_dir")
        }
        ("finish_project_closed_loop", "generate_efile_from_ecode") => native_arguments_match(
            call,
            payload,
            &[
                ("ecodeDir", "ecode_dir"),
                ("outputPath", "source_output_path"),
            ],
        ),
        ("finish_project_closed_loop", "compile_efile") => {
            native_arguments_match(
                call,
                payload,
                &[
                    ("sourcePath", "generated_source_path"),
                    ("outputPath", "exe_output_path"),
                    ("staticLink", "static_link"),
                    ("modulePaths", "module_paths"),
                ],
            ) && payload["staticLink"].as_bool()
                == Some(call.arguments["static_link"].as_bool().unwrap_or(true))
        }
        ("closed_loop_build", "generate_efile_from_code") => {
            native_arguments_match(call, payload, &[("code", "code")])
        }
        ("closed_loop_build", "compile_efile") => {
            native_arguments_match(
                call,
                payload,
                &[
                    ("sourcePath", "generated_source_path"),
                    ("outputPath", "generated_exe_path"),
                    ("staticLink", "static_link"),
                    ("modulePaths", "module_paths"),
                ],
            ) && payload["staticLink"].as_bool() == Some(true)
        }
        ("restore_project_snapshot", "restore_project_snapshot") => {
            native_request_restore_matches(call, payload)
        }
        ("start_project_closed_loop", "write_text_file") => {
            workflow_state_write_path_matches(call, payload, &["state.json"])
        }
        ("finish_project_closed_loop", "write_text_file") => {
            workflow_state_write_path_matches(call, payload, &["state.json", "build-report.json"])
        }
        _ => false,
    }
}

/// Compare native payload fields with the corresponding explicit tool arguments.
/// Executors may derive omitted optional values from application settings, prior
/// command results, or runtime context, so only arguments present on the tool call
/// can be checked here.
fn native_arguments_match(call: &Call, payload: &Value, fields: &[(&str, &str)]) -> bool {
    payload_has_only_fields(payload, &fields.iter().map(|(native, _)| *native).collect::<Vec<_>>())
        && fields.iter().all(|(native, argument)| {
        call.arguments
            .get(*argument)
            .filter(|expected| !expected.is_null())
            .is_none_or(|expected| {
                if *native == "modulePaths" {
                    let expected = expected.as_array();
                    let actual = payload.get(*native).and_then(Value::as_array);
                    matches!((expected, actual), (Some(expected), Some(actual)) if expected.iter().all(|item| actual.contains(item)))
                } else {
                    payload.get(*native) == Some(expected)
                }
            })
        })
}

fn native_optional_string_matches(
    call: &Call,
    payload: &Value,
    native_field: &str,
    argument: &str,
    default: &str,
) -> bool {
    let expected = call.arguments[argument]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(default);
    payload.get(native_field).and_then(Value::as_str) == Some(expected)
}

fn native_request_project_matches(call: &Call, payload: &Value, argument: &str) -> bool {
    payload_has_only_fields(payload, &["request"])
        && payload["request"].is_object()
        && call
            .arguments
            .get(argument)
            .is_none_or(|expected| payload["request"].get("projectDir") == Some(expected))
        && payload["request"].get("projectDir").is_some()
        && payload["request"].get("snapshotPath").is_some()
        && payload["request"].get("workflowId").is_some()
        && payload_has_only_fields(
            &payload["request"],
            &["projectDir", "snapshotPath", "workflowId"],
        )
        && snapshot_identity_path_matches(
            &payload["request"],
            call.arguments.get(argument).and_then(Value::as_str),
        )
}

fn native_request_restore_matches(call: &Call, payload: &Value) -> bool {
    if !payload_has_only_fields(payload, &["request"]) || !payload["request"].is_object() {
        return false;
    }
    let request = &payload["request"];
    if !payload_has_only_fields(
        request,
        &[
            "projectDir",
            "snapshotPath",
            "workflowId",
            "expectedCurrentHashes",
            "allowCreateDeleted",
        ],
    ) || ![
        "projectDir",
        "snapshotPath",
        "workflowId",
        "expectedCurrentHashes",
        "allowCreateDeleted",
    ]
    .iter()
    .all(|field| request.get(*field).is_some())
    {
        return false;
    }
    let explicit_identity_matches = [
        ("projectDir", "ecode_dir"),
        ("snapshotPath", "snapshot_path"),
        ("workflowId", "workflow_id"),
    ]
    .iter()
    .all(|(native, argument)| {
        call.arguments
            .get(*argument)
            .filter(|value| !value.is_null())
            .is_none_or(|value| request.get(*native) == Some(value))
    });
    let snapshot_path_matches = snapshot_identity_path_matches(
        request,
        call.arguments.get("ecode_dir").and_then(Value::as_str),
    );
    let expected_hashes_match = call.arguments["expected_current_hashes"]
        .as_array()
        .is_some_and(|entries| {
            let expected = entries
                .iter()
                .map(|entry| {
                    let relative_path = entry["relative_path"].as_str()?.trim().replace('\\', "/");
                    let current_hash = match entry.get("current_hash")? {
                        Value::Null => Value::Null,
                        Value::String(value) if value == "missing" => Value::Null,
                        value => value.clone(),
                    };
                    Some(json!({"relativePath":relative_path,"currentHash":current_hash}))
                })
                .collect::<Option<Vec<_>>>();
            expected.as_ref() == request["expectedCurrentHashes"].as_array()
        });
    explicit_identity_matches
        && snapshot_path_matches
        && expected_hashes_match
        && request["allowCreateDeleted"].as_bool()
            == Some(
                call.arguments["allow_create_deleted"]
                    .as_bool()
                    .unwrap_or(false),
            )
}

fn snapshot_identity_path_matches(request: &Value, ecode_dir: Option<&str>) -> bool {
    let (Some(ecode_dir), Some(snapshot_path), Some(workflow_id)) = (
        ecode_dir,
        request.get("snapshotPath").and_then(Value::as_str),
        request.get("workflowId").and_then(Value::as_str),
    ) else {
        return true;
    };
    if !workflow_id
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
        return false;
    }
    let expected_dir = Path::new(ecode_dir).join(".eagent").join("closed-loop");
    let Ok(expected_dir) = canonical(&expected_dir) else {
        return false;
    };
    let snapshot_path = Path::new(snapshot_path);
    let Some(file_name) = snapshot_path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    file_name == format!("{workflow_id}.snapshot.json")
        && snapshot_path
            .parent()
            .is_some_and(|parent| canonical(parent).is_ok_and(|parent| parent == expected_dir))
}

fn workflow_state_write_path_matches(call: &Call, payload: &Value, suffixes: &[&str]) -> bool {
    if !payload_has_only_fields(
        payload,
        &["filePath", "content", "encoding", "expectedHash"],
    ) {
        return false;
    }
    let Some(file_path) = payload.get("filePath").and_then(Value::as_str) else {
        return false;
    };
    let Some(content) = payload.get("content").and_then(Value::as_str) else {
        return false;
    };
    let Ok(document) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    let Some(workflow_id) = document["workflowId"].as_str() else {
        return false;
    };
    if workflow_id.is_empty()
        || workflow_id.len() > 128
        || !workflow_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || call.arguments["workflow_id"]
            .as_str()
            .is_some_and(|expected| expected.trim() != workflow_id)
    {
        return false;
    }

    let project = if call.tool == "start_project_closed_loop" {
        let Some(project) = call.ecode_read_roots.first() else {
            return false;
        };
        project.clone()
    } else if let Some(project) = call.arguments["ecode_dir"].as_str() {
        let Ok(project) = canonical(Path::new(project.trim())) else {
            return false;
        };
        project
    } else {
        let Some(state_path) = call.arguments["workflow_state_path"].as_str() else {
            return false;
        };
        let Some(project) = Path::new(state_path)
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
        else {
            return false;
        };
        let Ok(project) = canonical(project) else {
            return false;
        };
        project
    };
    if !project.is_dir()
        || document["ecodeDir"]
            .as_str()
            .is_none_or(|path| !canonical(Path::new(path)).is_ok_and(|path| path == project))
    {
        return false;
    }

    let workflow_dir = project.join(".eagent").join("closed-loop");
    let Ok(workflow_dir) = canonical(&workflow_dir) else {
        return false;
    };
    if !inside(&workflow_dir, &project) {
        return false;
    }
    let expected_state = workflow_dir.join(format!("{workflow_id}.state.json"));
    if call.arguments["workflow_state_path"]
        .as_str()
        .is_some_and(|path| !canonical(Path::new(path)).is_ok_and(|path| path == expected_state))
    {
        return false;
    }
    let snapshot_path = workflow_dir.join(format!("{workflow_id}.snapshot.json"));
    if document["snapshotPath"]
        .as_str()
        .is_none_or(|path| !canonical(Path::new(path)).is_ok_and(|path| path == snapshot_path))
    {
        return false;
    }

    let expected_file_name = if let Some(state_path) = document["statePath"].as_str() {
        if !suffixes.contains(&"state.json")
            || !canonical(Path::new(state_path)).is_ok_and(|path| path == expected_state)
        {
            return false;
        }
        format!("{workflow_id}.state.json")
    } else if suffixes.contains(&"build-report.json") {
        format!("{workflow_id}.build-report.json")
    } else {
        return false;
    };
    let Ok(expected_file) = canonical(&workflow_dir.join(expected_file_name)) else {
        return false;
    };
    canonical(Path::new(file_path)).is_ok_and(|file_path| {
        file_path == expected_file && file_path.parent() == Some(workflow_dir.as_path())
    })
}

fn approved_output_targets_match(call: &Call, command: &str, payload: &Value) -> bool {
    let argument = match (call.tool.as_str(), command) {
        ("export_efile_to_ecode", "export_efile_to_ecode") => Some("output_path"),
        ("generate_efile_from_ecode", "generate_efile_from_ecode") => Some("output_path"),
        ("generate_efile_from_code", "generate_efile_from_code") => Some("output_path"),
        ("generate_gui_project", "generate_gui_project") => Some("output_path"),
        ("compile_efile", "compile_efile") => Some("output_path"),
        ("build_ecode_project", "generate_efile_from_ecode") => Some("source_output_path"),
        ("build_ecode_project", "compile_efile") => Some("exe_output_path"),
        ("finish_project_closed_loop", "generate_efile_from_ecode") => Some("source_output_path"),
        ("finish_project_closed_loop", "compile_efile") => Some("exe_output_path"),
        _ => None,
    };
    let Some(argument) = argument else {
        return true;
    };
    let Some(expected) = call.arguments.get(argument).and_then(Value::as_str) else {
        return true;
    };
    let native_field = if command == "export_efile_to_ecode" {
        "outputDir"
    } else {
        "outputPath"
    };
    let Some(actual) = payload.get(native_field).and_then(Value::as_str) else {
        return false;
    };
    let Ok(expected) = canonical(Path::new(expected)) else {
        return false;
    };
    let Ok(actual) = canonical(Path::new(actual)) else {
        return false;
    };
    call.paths.contains(&expected) && expected == actual
}

/// Commands whose permission payload is path-heavy. Their full check canonicalizes
/// every source/destination on disk, which must not happen inside the synchronous
/// Wry WebView2 IPC callback. Each name here accepts `agent_permission: Option<Value>`
/// and awaits [`check_invoke_deferred`] before path-dependent work. `agent_terminal_open`
/// snapshots its scope lease first, releases the registry lock, then awaits the check
/// so PTY publication remains bound to the same scope generation.
const DEFERRED_PATH_COMMANDS: &[&str] = &[
    "apply_batch_edit_for_agent",
    "write_text_file",
    "apply_text_patch_for_agent",
    "read_window_controls_for_agent",
    "edit_window_controls_for_agent",
    "agent_terminal_open",
];

/// Cheap dispatch gate for the synchronous IPC callback. Only an exact path-heavy
/// command name carrying a real permission object defers its full check to the
/// command body; every other case runs the complete check here, unchanged. A null
/// or non-object token is never deferred, so it cannot deserialize into `None` and
/// skip validation later.
pub fn check_dispatch(command: &str, payload: &Value) -> Result<(), String> {
    if DEFERRED_PATH_COMMANDS.contains(&command)
        && payload.get("agentPermission").is_some_and(Value::is_object)
    {
        return Ok(());
    }
    check_invoke(command, payload)
}

/// Runs the full [`check_invoke`] on a blocking thread so path canonicalization
/// never blocks the WebView2 message loop. Join failures are reported as errors,
/// never treated as success.
pub async fn check_invoke_deferred(command: &'static str, payload: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || check_invoke(command, &payload))
        .await
        .map_err(|error| format!("permission_check_task_failed: {error}"))?
}

/// Serialize a typed command argument back into the camelCase JSON the IPC layer
/// received, dropping null-valued object keys. The tool arguments recorded in the
/// call permit omit absent optionals, and the full check compares values exactly.
pub fn json_without_nulls<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    fn strip(value: Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .into_iter()
                    .filter(|(_, item)| !item.is_null())
                    .map(|(key, item)| (key, strip(item)))
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.into_iter().map(strip).collect()),
            other => other,
        }
    }
    serde_json::to_value(value)
        .map(strip)
        .map_err(|error| format!("permission_payload_invalid: {error}"))
}

pub fn check_invoke(command: &str, payload: &Value) -> Result<(), String> {
    if (READ_COMMANDS.contains(&command) || WRITE_COMMANDS.contains(&command))
        && payload.get("agentPermission").is_some()
    {
        let permission = payload.get("agentPermission").ok_or("缺少调用许可")?;
        let scope_id = field(permission, "scopeId")?;
        let call_id = field(permission, "callId")?;
        let command_id = payload
            .get("commandId")
            .and_then(Value::as_str)
            .or_else(|| {
                payload["agentPermission"]
                    .get("commandId")
                    .and_then(Value::as_str)
            })
            .ok_or("缺少原生命令许可")?;
        let normalized = native_command_payload(payload);
        {
            let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
            let scope = scopes.get(scope_id).ok_or("原生权限作用域已失效")?;
            let call = scope.calls.get(call_id).ok_or("原生调用权限已失效")?;
            let permit = call
                .native_commands
                .get(command_id)
                .ok_or("原生命令许可已失效或已使用")?;
            if permit.command != command || permit.payload != normalized {
                return Err("原生命令许可与参数不匹配".into());
            }
        }
        check_invoke_inner(command, payload)?;
        let mut scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
        let call = scopes
            .get_mut(scope_id)
            .and_then(|scope| scope.calls.get_mut(call_id))
            .ok_or("原生调用权限已失效")?;
        let permit = call
            .native_commands
            .remove(command_id)
            .ok_or("原生命令许可已使用")?;
        if permit.command != command || permit.payload != normalized {
            return Err("原生命令许可与参数不匹配".into());
        }
        return Ok(());
    }
    check_invoke_inner(command, payload)
}

fn check_invoke_inner(command: &str, payload: &Value) -> Result<(), String> {
    let Some(permission) = payload.get("agentPermission") else {
        if command == "list_workspace_directory" && payload["allowOutside"] == true {
            return Err("工作区外目录浏览需要完全权限调用许可".into());
        }
        if command == "prepare_agent_context" {
            return Err("Agent 上下文预加载需要有效调用许可".into());
        }
        if command.starts_with("agent_terminal_") {
            return Err("Agent终端需要有效调用许可".into());
        }
        if matches!(
            command,
            "read_window_controls_for_agent" | "edit_window_controls_for_agent"
        ) {
            return Err("窗口控件工具需要有效调用许可".into());
        }
        return Ok(());
    };
    let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
    let scope = scopes
        .get(field(permission, "scopeId")?)
        .ok_or("原生权限作用域已失效")?;
    let call = scope
        .calls
        .get(field(permission, "callId")?)
        .ok_or("原生调用权限已失效")?;
    if call.revision != scope.revision {
        return Err("权限已改变，原调用许可失效".into());
    }
    if command == "read_window_controls_for_agent" || command == "edit_window_controls_for_agent" {
        let path = Path::new(field(payload, "filePath")?);
        let approved_path = Path::new(field(&call.arguments, "path")?);
        if !path.is_absolute()
            || !approved_path.is_absolute()
            || canonical(path)? != canonical(approved_path)?
        {
            return Err("窗口控件文件与调用许可不匹配".into());
        }
        if command == "read_window_controls_for_agent" {
            if call.tool != "read_window_controls"
                || payload["selector"] != call.arguments["selector"]
                || payload["offset"].as_u64().unwrap_or(0)
                    != call.arguments["offset"].as_u64().unwrap_or(0)
                || payload["limit"].as_u64().unwrap_or(100)
                    != call.arguments["limit"].as_u64().unwrap_or(100)
            {
                return Err("窗口读取参数与调用许可不匹配".into());
            }
            return Ok(());
        }
        let preview = call.tool == "preview_window_control_edit";
        let dry_run = payload["dryRun"].as_bool().ok_or("缺少窗口编辑 dryRun")?;
        if (!preview && call.tool != "edit_window_controls")
            || (preview && !dry_run)
            || (!preview && call.arguments["dry_run"].as_bool().unwrap_or(false) != dry_run)
            || payload["expectedHash"] != call.arguments["expected_hash"]
            || payload["operations"] != call.arguments["operations"]
        {
            return Err("窗口编辑参数与调用许可不匹配".into());
        }
        if !dry_run {
            if scope.mode == Mode::ReadOnly || call.read_only {
                return Err("只读模式禁止修改窗口控件".into());
            }
            let target = canonical(path)?;
            if !call.paths.contains(&target) {
                return Err("窗口编辑目标与调用许可不匹配".into());
            }
            if scope.mode == Mode::WorkspaceWrite && !inside(&target, &scope.root) && !call.approved
            {
                return Err("本次窗口编辑超出工作区，需要用户批准".into());
            }
        }
        return Ok(());
    }
    if command == "apply_batch_edit_for_agent" {
        let preview = call.tool == "preview_batch_edit";
        let dry_run = payload["dryRun"].as_bool().unwrap_or(false);
        if (!preview && call.tool != "apply_batch_edit")
            || (preview && !dry_run)
            || call.arguments["edits"] != payload["edits"]
            || (!preview && call.arguments["dry_run"].as_bool().unwrap_or(false) != dry_run)
        {
            return Err("批量编辑参数与调用许可不匹配".into());
        }
        if !preview && (scope.mode == Mode::ReadOnly || call.read_only) {
            return Err("只读模式禁止批量编辑".into());
        }
        let edits = payload["edits"].as_array().ok_or("缺少批量编辑清单")?;
        for edit in edits {
            for key in ["path", "destination"] {
                let Some(value) = edit.get(key).filter(|v| !v.is_null()) else {
                    continue;
                };
                let path = Path::new(value.as_str().ok_or("批量编辑路径无效")?);
                if !path.is_absolute() {
                    return Err("权限调用需要绝对文件路径".into());
                }
                let target = canonical(path)?;
                if !preview && !call.paths.contains(&target) {
                    return Err("批量编辑目标与调用许可不匹配".into());
                }
                if !preview
                    && scope.mode == Mode::WorkspaceWrite
                    && !inside(&target, &scope.root)
                    && !call.approved
                {
                    return Err("本次写入超出工作区，需要用户批准".into());
                }
            }
        }
        return Ok(());
    }
    if let Some(tool) = command
        .strip_prefix("agent_")
        .filter(|tool| tool.starts_with("terminal_"))
    {
        if call.tool != tool || payload["scopeId"] != permission["scopeId"] {
            return Err("终端作用域或工具许可不匹配".into());
        }
        let fields: &[(&str, &str)] = match tool {
            "terminal_open" => &[
                ("executable", "executable"),
                ("args", "args"),
                ("cwd", "cwd"),
                ("cols", "cols"),
                ("rows", "rows"),
            ],
            "terminal_read" => &[
                ("terminalId", "terminal_id"),
                ("offset", "offset"),
                ("limit", "limit"),
            ],
            "terminal_write" => &[("terminalId", "terminal_id"), ("data", "data")],
            "terminal_close" => &[("terminalId", "terminal_id")],
            "terminal_list" => &[],
            _ => return Err("未知Agent终端操作".into()),
        };
        for (native, model) in fields {
            if payload[*native] != call.arguments[*model] {
                return Err(format!("终端参数与调用许可不匹配：{model}"));
            }
        }
        if tool == "terminal_open"
            && canonical(Path::new(field(payload, "workspaceRoot")?))? != scope.root
        {
            return Err("终端工作区与作用域不匹配".into());
        }
        if ["terminal_read", "terminal_list"].contains(&tool) {
            return Ok(());
        }
        if scope.mode == Mode::ReadOnly || call.read_only {
            return Err("只读模式禁止终端写操作".into());
        }
        if tool != "terminal_close"
            && scope.mode == Mode::WorkspaceWrite
            && !(call.approved && call.unconfined)
        {
            return Err("本次终端操作需要用户批准".into());
        }
        return Ok(());
    }
    if READ_COMMANDS.contains(&command) {
        if !native_read_command_matches_tool(&call.tool, command)
            || !direct_read_payload_matches(&scope.root, scope.mode, call, command, payload)
        {
            return Err("读取参数与调用许可不匹配".into());
        }
        return Ok(());
    }
    if !WRITE_COMMANDS.contains(&command) {
        return Err(format!("调用许可未授权原生命令：{command}"));
    }
    if !native_write_command_matches_tool(&call.tool, command) {
        return Err("原生命令与调用许可不匹配".into());
    }
    if scope.mode == Mode::ReadOnly || call.read_only {
        return Err("只读模式禁止原生写入、导出和编译".into());
    }
    if call.tool == "save_text_file" && !save_text_file_payload_matches(call, payload) {
        return Err("写入参数与调用许可不匹配".into());
    }
    if call.tool == "apply_search_replace" && !apply_search_replace_payload_matches(call, payload) {
        return Err("补丁参数与调用许可不匹配".into());
    }
    if !direct_write_payload_matches(call, command, payload) {
        return Err("原生命令参数与调用许可不匹配".into());
    }
    if scope.mode == Mode::WorkspaceWrite && !approved_output_targets_match(call, command, payload)
    {
        return Err("输出目标与批准调用不匹配".into());
    }
    let safe_file_write = (command == "write_text_file" && call.tool == "save_text_file")
        || (command == "apply_text_patch_for_agent" && call.tool == "apply_search_replace");
    if scope.mode == Mode::WorkspaceWrite {
        if !safe_file_write && !(call.approved && call.unconfined) {
            return Err("本次原生构建或外部操作需要用户批准".into());
        }
        if safe_file_write {
            let path = Path::new(field(payload, "filePath")?);
            if !path.is_absolute() {
                return Err("权限调用需要绝对文件路径".into());
            }
            let target = canonical(path)?;
            if !call.paths.contains(&target) {
                return Err("写入目标与批准调用不匹配".into());
            }
            if !inside(&target, &scope.root) && !call.approved {
                return Err("本次写入超出工作区，需要用户批准".into());
            }
            if call.tool == "save_text_file" && call.arguments["content"] != payload["content"] {
                return Err("写入内容与批准调用不匹配".into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct ToolScope {
        id: String,
        root: PathBuf,
    }
    impl ToolScope {
        fn new(mode: &str) -> Self {
            let id = format!("agent-tool-permission-{:016x}", rand::random::<u64>());
            let root = std::env::temp_dir().join(&id);
            std::fs::create_dir(&root).unwrap();
            prepare_runtime(&json!({"operation":"scope.open","scopeId":id,"workspaceRoot":root,"permissionMode":mode})).unwrap();
            Self { id, root }
        }
        fn call(
            &self,
            id: &str,
            tool: &str,
            arguments: Value,
            read_only: bool,
            unconfined: bool,
            paths: Value,
        ) {
            prepare_runtime(&json!({"operation":"scope.call.open","scopeId":self.id,"callId":id,"toolName":tool,"arguments":arguments,"readOnly":read_only,"unconfined":unconfined,"paths":paths})).unwrap();
        }
        fn permission(&self, call: &str) -> Value {
            json!({"scopeId":self.id,"callId":call})
        }
    }

    fn authorize_native(scope: &ToolScope, call_id: &str, command: &str, payload: &Value) -> Value {
        authorize_native_for(&scope.id, call_id, command, payload)
    }

    fn authorize_native_for(
        scope_id: &str,
        call_id: &str,
        command: &str,
        payload: &Value,
    ) -> Value {
        let result = issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope_id,
            "callId":call_id,
            "command":command,
            "payload":payload
        }))
        .unwrap();
        let mut payload = payload.clone();
        payload["commandId"] = result["commandId"].clone();
        payload
    }

    #[test]
    fn compound_efile_exports_accept_and_bind_derived_output_directories() {
        let scope = ToolScope::new("danger-full-access");
        let source = scope.root.join("source.e").to_string_lossy().into_owned();
        let output_dir = scope
            .root
            .join("exported-project")
            .to_string_lossy()
            .into_owned();

        for (call_id, tool, arguments) in [
            (
                "baseline",
                "build_original_efile_baseline",
                json!({"target_path":source}),
            ),
            (
                "closed-loop",
                "start_project_closed_loop",
                json!({"target_path":source,"goal":"verify baseline"}),
            ),
        ] {
            scope.call(call_id, tool, arguments, false, true, json!([]));
            let payload = authorize_native(
                &scope,
                call_id,
                "export_efile_to_ecode",
                &json!({
                    "agentPermission":scope.permission(call_id),
                    "sourcePath":source,
                    "outputDir":output_dir
                }),
            );

            let mut changed_output = payload.clone();
            changed_output["outputDir"] = json!(scope.root.join("other-project"));
            assert!(check_invoke("export_efile_to_ecode", &changed_output).is_err());
            check_invoke("export_efile_to_ecode", &payload).unwrap();
        }
    }

    impl Drop for ToolScope {
        fn drop(&mut self) {
            let _ = prepare_runtime(&json!({"operation":"scope.close","scopeId":self.id}));
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
    #[test]
    fn batch_permissions_bind_every_edit_and_move_destination() {
        let scope = ToolScope::new("workspace-write");
        let source = scope.root.join("a.txt");
        let destination = scope.root.join("b.txt");
        let edits = json!([{"path":source,"operation":"move","expected_hash":"a".repeat(64),"destination":destination}]);
        scope.call(
            "batch",
            "apply_batch_edit",
            json!({"edits":edits}),
            false,
            false,
            json!([{"path":source,"write":true},{"path":destination,"write":true}]),
        );
        let payload =
            json!({"agentPermission":scope.permission("batch"),"edits":edits,"dryRun":false});
        check_invoke("apply_batch_edit_for_agent", &payload).unwrap();
        for key in ["path", "destination", "expected_hash", "operation"] {
            let mut changed = payload.clone();
            changed["edits"][0][key] = json!("different");
            assert!(check_invoke("apply_batch_edit_for_agent", &changed).is_err());
        }
        scope.call(
            "missing-destination",
            "apply_batch_edit",
            json!({"edits":edits}),
            false,
            false,
            json!([{"path":source,"write":true}]),
        );
        let mut missing = payload.clone();
        missing["agentPermission"] = scope.permission("missing-destination");
        assert!(check_invoke("apply_batch_edit_for_agent", &missing).is_err());
        let mut changed = payload.clone();
        changed["dryRun"] = json!(true);
        assert!(check_invoke("apply_batch_edit_for_agent", &changed).is_err());
    }
    #[test]
    fn batch_preview_is_readonly_and_cannot_turn_into_commit() {
        let scope = ToolScope::new("read-only");
        let edits =
            json!([{"path":scope.root.join("new.txt"),"operation":"create","content":"preview"}]);
        scope.call(
            "preview",
            "preview_batch_edit",
            json!({"edits":edits}),
            true,
            false,
            json!([]),
        );
        let mut payload =
            json!({"agentPermission":scope.permission("preview"),"edits":edits,"dryRun":true});
        check_invoke("apply_batch_edit_for_agent", &payload).unwrap();
        payload["dryRun"] = json!(false);
        assert!(check_invoke("apply_batch_edit_for_agent", &payload).is_err());
    }
    #[test]
    fn deferred_path_dispatch_still_rejects_unapproved_canonical_paths() {
        let scope = ToolScope::new("workspace-write");
        let source = scope.root.join("a.txt");
        let destination = scope.root.join("b.txt");
        let edits = json!([{"path":source,"operation":"move","expected_hash":"a".repeat(64),"destination":destination}]);
        scope.call(
            "batch",
            "apply_batch_edit",
            json!({"edits":edits}),
            false,
            false,
            json!([{"path":source,"write":true},{"path":destination,"write":true}]),
        );
        let payload =
            json!({"agentPermission":scope.permission("batch"),"edits":edits,"dryRun":false});
        // Dispatch defers this exact path-heavy command, and the full check passes.
        check_dispatch("apply_batch_edit_for_agent", &payload).unwrap();
        check_invoke("apply_batch_edit_for_agent", &payload).unwrap();
        // A payload whose edits differ from the approved plan is rejected before
        // canonicalization, so the deferred path cannot smuggle another destination.
        let mut swapped = payload.clone();
        swapped["edits"][0]["destination"] = json!(scope.root.join("outside.txt"));
        assert_eq!(
            check_invoke("apply_batch_edit_for_agent", &swapped).unwrap_err(),
            "批量编辑参数与调用许可不匹配"
        );
        // The permit binds the plan, so the canonical destination check is reached
        // when a permit approves only the source: same edits, destination outside
        // the approved path list. Deterministic, no timing involved.
        scope.call(
            "batch-source-only",
            "apply_batch_edit",
            json!({"edits":payload["edits"]}),
            false,
            false,
            json!([{"path":source,"write":true}]),
        );
        let mut unapproved = payload.clone();
        unapproved["agentPermission"] = scope.permission("batch-source-only");
        assert_eq!(
            check_invoke("apply_batch_edit_for_agent", &unapproved).unwrap_err(),
            "批量编辑目标与调用许可不匹配"
        );
        // The deferred helper surfaces the same rejection off the IPC thread.
        assert_eq!(
            tauri::async_runtime::block_on(check_invoke_deferred(
                "apply_batch_edit_for_agent",
                unapproved.clone()
            ))
            .unwrap_err(),
            "批量编辑目标与调用许可不匹配"
        );
        // A plan whose own destination is not absolute fails the canonical preflight.
        let relative_edits = json!([{"path":source,"operation":"move","expected_hash":"a".repeat(64),"destination":"relative.txt"}]);
        scope.call(
            "batch-relative",
            "apply_batch_edit",
            json!({"edits":relative_edits}),
            false,
            false,
            json!([{"path":source,"write":true}]),
        );
        let relative = json!({"agentPermission":scope.permission("batch-relative"),"edits":relative_edits,"dryRun":false});
        assert_eq!(
            check_invoke("apply_batch_edit_for_agent", &relative).unwrap_err(),
            "权限调用需要绝对文件路径"
        );
    }

    #[test]
    fn dispatch_bypass_is_limited_to_exact_commands_and_real_tokens() {
        let scope = ToolScope::new("workspace-write");
        let path = scope.root.join("output.txt");
        scope.call(
            "save",
            "save_text_file",
            json!({"path":path,"content":"approved"}),
            false,
            false,
            json!([{"path":path,"write":true}]),
        );
        let payload = json!({"agentPermission":scope.permission("save"),"filePath":path,"content":"approved","encoding":null,"expectedHash":null});
        check_dispatch("write_text_file", &payload).unwrap();
        // The deferral is command-exact: the same valid token cannot carry another
        // native write through the dispatch gate.
        assert!(check_dispatch("compile_efile", &payload).is_err());
        // Without a token the synchronous check is unchanged, including commands
        // that always require a permit.
        assert!(
            check_dispatch("read_window_controls_for_agent", &json!({"filePath":path})).is_err()
        );
        assert!(check_dispatch("agent_terminal_open", &json!({"scopeId":scope.id})).is_err());
        check_dispatch("write_text_file", &json!({"filePath":path,"content":"ui"})).unwrap();
        // A null or non-object token is never deferred, so it cannot deserialize
        // into None inside the command and skip the full check.
        for invalid in [json!(null), json!("token"), json!(["scopeId"]), json!(7)] {
            let denied = json!({"agentPermission":invalid,"filePath":path,"content":"approved","encoding":null,"expectedHash":null});
            assert!(
                check_dispatch("write_text_file", &denied).is_err(),
                "{invalid}"
            );
            assert!(
                check_invoke("write_text_file", &denied).is_err(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn terminal_calls_require_exact_scope_fields_and_current_approval() {
        let scope = ToolScope::new("workspace-write");
        let args = json!({"executable":"powershell.exe","args":["-NoProfile"],"cols":80});
        scope.call(
            "open",
            "terminal_open",
            args.clone(),
            false,
            true,
            json!([]),
        );
        let payload = json!({"agentPermission":scope.permission("open"),"scopeId":scope.id,"workspaceRoot":scope.root,"executable":"powershell.exe","args":["-NoProfile"],"cwd":null,"cols":80,"rows":null});
        assert!(check_invoke("agent_terminal_open", &payload).is_err());
        prepare_runtime(&json!({"operation":"scope.call.approve","scopeId":scope.id,"callId":"open","toolName":"terminal_open","arguments":args})).unwrap();
        check_invoke("agent_terminal_open", &payload).unwrap();
        for (key, value) in [
            ("scopeId", json!("foreign")),
            ("cols", json!(90)),
            ("workspaceRoot", json!(std::env::temp_dir())),
        ] {
            let mut changed = payload.clone();
            changed[key] = value;
            assert!(check_invoke("agent_terminal_open", &changed).is_err());
        }
        assert!(check_invoke("agent_terminal_list", &json!({"scopeId":scope.id})).is_err());
        scope.call(
            "read",
            "terminal_read",
            json!({"terminal_id":"opaque","limit":32}),
            true,
            false,
            json!([]),
        );
        check_invoke("agent_terminal_read", &json!({"agentPermission":scope.permission("read"),"scopeId":scope.id,"terminalId":"opaque","offset":null,"limit":32})).unwrap();
        prepare_runtime(
            &json!({"operation":"scope.update","scopeId":scope.id,"permissionMode":"read-only"}),
        )
        .unwrap();
        assert!(check_invoke("agent_terminal_open", &payload).is_err());
        scope.call("list", "terminal_list", json!({}), true, false, json!([]));
        check_invoke(
            "agent_terminal_list",
            &json!({"agentPermission":scope.permission("list"),"scopeId":scope.id}),
        )
        .unwrap();
    }
    #[test]
    fn window_edit_permissions_bind_the_entire_plan_in_every_mode() {
        for mode in ["workspace-write", "danger-full-access"] {
            let scope = ToolScope::new(mode);
            let source = scope.root.join("window.xml");
            let operations = json!([{"op":"delete","target":{"name":"B"}}]);
            let args =
                json!({"path":source,"expected_hash":"a".repeat(64),"operations":operations});
            scope.call(
                "edit",
                "edit_window_controls",
                args.clone(),
                false,
                false,
                json!([{"path":source,"write":true}]),
            );
            let payload = json!({"agentPermission":scope.permission("edit"),"filePath":source,"expectedHash":"a".repeat(64),"operations":operations,"dryRun":false});
            check_invoke("edit_window_controls_for_agent", &payload).unwrap();
            for (key, value) in [
                ("filePath", json!(scope.root.join("other.xml"))),
                ("expectedHash", json!("b".repeat(64))),
                (
                    "operations",
                    json!([{"op":"delete","target":{"name":"other"}}]),
                ),
                ("dryRun", json!(true)),
            ] {
                let mut changed = payload.clone();
                changed[key] = value;
                assert!(
                    check_invoke("edit_window_controls_for_agent", &changed).is_err(),
                    "{key}"
                );
            }
            scope.call(
                "unplanned",
                "edit_window_controls",
                args,
                false,
                false,
                json!([]),
            );
            let mut no_path = payload.clone();
            no_path["agentPermission"] = scope.permission("unplanned");
            assert!(check_invoke("edit_window_controls_for_agent", &no_path).is_err());
            prepare_runtime(&json!({"operation":"scope.update","scopeId":scope.id,"permissionMode":"read-only"})).unwrap();
            assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
        }
    }

    #[test]
    fn window_preview_and_read_cannot_be_reused_for_a_write() {
        for command in [
            "read_window_controls_for_agent",
            "edit_window_controls_for_agent",
        ] {
            assert!(check_invoke(command, &json!({})).is_err());
        }
        let scope = ToolScope::new("read-only");
        let source = scope.root.join("window.xml");
        let operations = json!([{"op":"delete","target":{"name":"B"}}]);
        let args = json!({"path":source,"expected_hash":"a".repeat(64),"operations":operations});
        scope.call(
            "preview",
            "preview_window_control_edit",
            args,
            true,
            false,
            json!([]),
        );
        let mut payload = json!({"agentPermission":scope.permission("preview"),"filePath":source,"expectedHash":"a".repeat(64),"operations":operations,"dryRun":true});
        check_invoke("edit_window_controls_for_agent", &payload).unwrap();
        payload["dryRun"] = json!(false);
        assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
        scope.call(
            "read",
            "read_window_controls",
            json!({"path":source}),
            true,
            false,
            json!([]),
        );
        let read = json!({"agentPermission":scope.permission("read"),"filePath":source,"selector":null,"offset":0,"limit":100});
        check_invoke("read_window_controls_for_agent", &read).unwrap();
        let mut changed = read.clone();
        changed["selector"] = json!({"name":"other"});
        assert!(check_invoke("read_window_controls_for_agent", &changed).is_err());
        payload["agentPermission"] = scope.permission("read");
        assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
    }

    #[test]
    fn external_window_write_requires_the_same_approved_plan() {
        let scope = ToolScope::new("workspace-write");
        let source = scope
            .root
            .parent()
            .unwrap()
            .join(format!("{}.xml", scope.id));
        let args = json!({"path":source,"expected_hash":"a".repeat(64),"operations":[{"op":"delete","target":{"name":"B"}}]});
        scope.call(
            "external",
            "edit_window_controls",
            args.clone(),
            false,
            false,
            json!([{"path":source,"write":true}]),
        );
        let payload = json!({"agentPermission":scope.permission("external"),"filePath":source,"expectedHash":args["expected_hash"],"operations":args["operations"],"dryRun":false});
        assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
        prepare_runtime(&json!({"operation":"scope.call.approve","scopeId":scope.id,"callId":"external","toolName":"edit_window_controls","arguments":args})).unwrap();
        check_invoke("edit_window_controls_for_agent", &payload).unwrap();
    }

    #[test]
    fn native_scope_revision_and_arguments_are_enforced() {
        let temp = std::env::current_dir().unwrap().join(format!(
            "../.tmp/permission-native-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(temp.parent().unwrap()).unwrap();
        std::fs::create_dir(&temp).unwrap();
        let root = canonical(&temp).unwrap();
        let scope = "native-permission-fixture";
        let path = root.join("output.txt");
        let args = json!({"path":path,"content":"approved"});
        prepare_runtime(&json!({"operation":"scope.open","scopeId":scope,"workspaceRoot":root,"permissionMode":"workspace-write"})).unwrap();
        let call = json!({"operation":"scope.call.open","scopeId":scope,"callId":"one","toolName":"save_text_file","arguments":args,"readOnly":false,"unconfined":false,"paths":[{"path":path,"write":true}]});
        prepare_runtime(&call).unwrap();
        let payload = authorize_native_for(
            scope,
            "one",
            "write_text_file",
            &json!({"agentPermission":{"scopeId":scope,"callId":"one"},"filePath":path,"content":"approved","encoding":null,"expectedHash":null}),
        );
        check_invoke("write_text_file", &payload).unwrap();
        let mut changed = payload.clone();
        changed["content"] = json!("different");
        assert!(check_invoke("write_text_file", &changed).is_err());
        assert!(check_invoke("compile_efile", &payload).is_err());
        assert!(check_invoke("parse_efile", &payload).is_err());
        let outside = root.parent().unwrap().join("permission-native-outside.txt");
        let outside_args = json!({"path":outside,"content":"outside"});
        prepare_runtime(&json!({"operation":"scope.call.open","scopeId":scope,"callId":"external","toolName":"save_text_file","arguments":outside_args,"readOnly":false,"unconfined":false,"paths":[{"path":outside,"write":true}]})).unwrap();
        let outside_payload = authorize_native_for(
            scope,
            "external",
            "write_text_file",
            &json!({"agentPermission":{"scopeId":scope,"callId":"external"},"filePath":outside,"content":"outside","encoding":null,"expectedHash":null}),
        );
        assert!(check_invoke("write_text_file", &outside_payload).is_err());
        assert!(prepare_runtime(&json!({"operation":"scope.call.approve","scopeId":scope,"callId":"external","toolName":"save_text_file","arguments":{"path":outside,"content":"changed"}})).is_err());
        prepare_runtime(&json!({"operation":"scope.call.approve","scopeId":scope,"callId":"external","toolName":"save_text_file","arguments":outside_args})).unwrap();
        check_invoke("write_text_file", &outside_payload).unwrap();
        prepare_runtime(
            &json!({"operation":"scope.call.close","scopeId":scope,"callId":"external"}),
        )
        .unwrap();
        assert!(check_invoke("write_text_file", &outside_payload).is_err());
        prepare_runtime(
            &json!({"operation":"scope.update","scopeId":scope,"permissionMode":"read-only"}),
        )
        .unwrap();
        assert!(check_invoke("write_text_file", &payload).is_err());
        assert!(prepare_runtime(&json!({"operation":"scope.call.approve","scopeId":scope,"callId":"one","toolName":"save_text_file","arguments":args})).is_err());
        prepare_runtime(&json!({"operation":"scope.close","scopeId":scope})).unwrap();
        assert!(!SCOPES.lock().unwrap().contains_key(scope));
        assert_eq!(
            check_invoke("read_text_file_for_agent", &payload).unwrap_err(),
            "原生权限作用域已失效"
        );
        prepare_runtime(&json!({"operation":"scope.close","scopeId":scope})).unwrap();
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn native_write_permission_binds_command_and_full_save_payload() {
        let scope = ToolScope::new("danger-full-access");
        let path = scope.root.join("output.txt");
        let args = json!({
            "path":path,
            "content":"approved",
            "expected_hash":"before",
            "encoding":"utf-8"
        });
        scope.call(
            "save",
            "save_text_file",
            args.clone(),
            false,
            false,
            json!([{"path":path,"write":true}]),
        );
        prepare_runtime(&json!({
            "operation":"scope.call.approve",
            "scopeId":scope.id,
            "callId":"save",
            "toolName":"save_text_file",
            "arguments":args
        }))
        .unwrap();

        let payload = authorize_native(
            &scope,
            "save",
            "write_text_file",
            &json!({
                "agentPermission":scope.permission("save"),
                "filePath":path,
                "content":"approved",
                "expectedHash":"before",
                "encoding":"utf-8"
            }),
        );
        check_invoke("write_text_file", &payload).unwrap();
        assert!(check_invoke("write_text_file", &payload).is_err());

        // Even a fully approved token from a write tool cannot be replayed as a
        // different native write command in full-access mode.
        assert!(check_invoke("compile_efile", &payload).is_err());

        for (key, value) in [
            ("filePath", json!(scope.root.join("other.txt"))),
            ("content", json!("changed")),
            ("expectedHash", json!("different")),
            ("encoding", json!("gbk")),
        ] {
            let mut changed = payload.clone();
            changed[key] = value;
            assert!(check_invoke("write_text_file", &changed).is_err(), "{key}");
        }
        let mut extra = payload.clone();
        extra["requestId"] = json!("transport-only");
        let mut extra = authorize_native(&scope, "save", "write_text_file", &extra);
        check_invoke("write_text_file", &extra).unwrap();
        extra["unexpected"] = json!(true);
        assert!(check_invoke("write_text_file", &extra).is_err());
    }

    #[test]
    fn native_command_permit_is_payload_exact_and_one_use() {
        let scope = ToolScope::new("danger-full-access");
        let path = scope.root.join("one-use.txt");
        scope.call(
            "write",
            "save_text_file",
            json!({"path":path,"content":"approved"}),
            false,
            false,
            json!([{"path":path,"write":true}]),
        );
        let payload = authorize_native(
            &scope,
            "write",
            "write_text_file",
            &json!({
                "agentPermission":scope.permission("write"),
                "filePath":path,
                "content":"approved",
                "encoding":null,
                "expectedHash":null
            }),
        );
        check_invoke("write_text_file", &payload).unwrap();
        assert!(check_invoke("write_text_file", &payload).is_err());

        let payload = authorize_native(
            &scope,
            "write",
            "write_text_file",
            &json!({
                "agentPermission":scope.permission("write"),
                "filePath":path,
                "content":"approved",
                "encoding":null,
                "expectedHash":null
            }),
        );
        let mut changed = payload.clone();
        changed["content"] = json!("changed");
        assert!(check_invoke("write_text_file", &changed).is_err());
        check_invoke("write_text_file", &payload).unwrap();
    }

    #[test]
    fn native_read_permits_bind_tool_and_arguments() {
        let scope = ToolScope::new("danger-full-access");
        let path = scope.root.join("read.txt");
        scope.call(
            "read",
            "read_file",
            json!({
                "file_path":path,
                "max_chars":4,
                "start_char":null,
                "start_line":null,
                "max_lines":null
            }),
            true,
            false,
            json!([{"path":path,"write":false}]),
        );
        let payload = authorize_native(
            &scope,
            "read",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("read"),
                "filePath":path,
                "maxChars":4,
                "startChar":null,
                "startLine":null,
                "maxLines":null
            }),
        );
        check_invoke("read_text_file_for_agent", &payload).unwrap();
        assert!(check_invoke("read_text_file_for_agent", &payload).is_err());

        let other = scope.root.join("other.txt");
        let mismatched = json!({
            "agentPermission":scope.permission("read"),
            "filePath":other,
            "maxChars":4,
            "startChar":null,
            "startLine":null,
            "maxLines":null
        });
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"read",
            "command":"read_text_file_for_agent",
            "payload":mismatched
        }))
        .is_err());
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"read",
            "command":"list_workspace_directory",
            "payload":json!({"root":scope.root,"directory":null,"offset":0})
        }))
        .is_err());

        scope.call(
            "summary",
            "summarize_ecode_project",
            json!({"ecode_dir":scope.root,"include_modules":false,"max_files":null}),
            true,
            false,
            json!([{"path":scope.root,"write":false}]),
        );
        let summary = authorize_native(
            &scope,
            "summary",
            "summarize_ecode_project_for_agent",
            &json!({
                "agentPermission":scope.permission("summary"),
                "ecodeDir":scope.root,
                "includeModules":false,
                "maxFiles":null
            }),
        );
        check_invoke("summarize_ecode_project_for_agent", &summary).unwrap();

        scope.call(
            "scan",
            "scan_easy_language_env",
            json!({}),
            true,
            false,
            json!([]),
        );
        let scan = authorize_native(
            &scope,
            "scan",
            "scan_easy_language_env",
            &json!({"agentPermission":scope.permission("scan")}),
        );
        check_invoke("scan_easy_language_env", &scan).unwrap();
    }

    #[test]
    fn jingyi_search_native_permits_bind_query_and_limit() {
        let scope = ToolScope::new("read-only");
        scope.call(
            "jingyi",
            "search_jingyi_module",
            json!({"query":"网页_访问", "limit":4}),
            true,
            false,
            json!([]),
        );

        let payload = authorize_native(
            &scope,
            "jingyi",
            "search_jingyi_module_rust",
            &json!({
                "agentPermission":scope.permission("jingyi"),
                "query":"网页_访问",
                "limit":4
            }),
        );
        check_invoke("search_jingyi_module_rust", &payload).unwrap();

        for changed in [
            json!({"agentPermission":scope.permission("jingyi"),"query":"其他命令","limit":4}),
            json!({"agentPermission":scope.permission("jingyi"),"query":"网页_访问","limit":5}),
        ] {
            assert!(issue_native_command(&json!({
                "operation":"scope.command.open",
                "scopeId":scope.id,
                "callId":"jingyi",
                "command":"search_jingyi_module_rust",
                "payload":changed
            }))
            .is_err());
        }
    }

    #[test]
    fn ecode_analysis_reads_are_bound_to_the_selected_project() {
        let scope = ToolScope::new("workspace-write");
        let project = scope.root.join("ecode-project");
        let source = project.join("src").join("main.txt");
        let excluded_source = project.join("target").join("src").join("hidden.txt");
        let case_variant_git_source = project.join(".GIT").join("src").join("hidden.txt");
        let case_variant_target_source = project.join("Target").join("src").join("hidden.txt");
        let legacy_source = project.join("legacy.e.txt");
        let env_file = project.join(".env");
        let project_metadata = project.join("project").join("_meta.json");
        let module_source = project
            .join("ecom")
            .join("sample")
            .join("src")
            .join("module.txt");
        let sibling = scope
            .root
            .join("ecode-project-sibling")
            .join("src")
            .join("main.txt");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::create_dir_all(excluded_source.parent().unwrap()).unwrap();
        std::fs::create_dir_all(case_variant_git_source.parent().unwrap()).unwrap();
        std::fs::create_dir_all(case_variant_target_source.parent().unwrap()).unwrap();
        std::fs::create_dir_all(sibling.parent().unwrap()).unwrap();
        std::fs::create_dir_all(project_metadata.parent().unwrap()).unwrap();
        std::fs::create_dir_all(module_source.parent().unwrap()).unwrap();
        std::fs::write(&source, "项目源码").unwrap();
        std::fs::write(&excluded_source, "构建目录中的伪源码").unwrap();
        std::fs::write(&case_variant_git_source, "Git目录中的伪源码").unwrap();
        std::fs::write(&case_variant_target_source, "构建目录中的伪源码").unwrap();
        std::fs::write(&legacy_source, "旧版项目源码").unwrap();
        std::fs::write(&env_file, "SECRET=value").unwrap();
        std::fs::write(&project_metadata, "{\"id\":\"native\"}").unwrap();
        std::fs::write(&module_source, "模块源码").unwrap();
        std::fs::write(&sibling, "项目外源码").unwrap();

        for (call_id, tool) in [
            ("analyze", "analyze_ecode_project"),
            ("inspect", "inspect_ecode_context"),
        ] {
            scope.call(
                call_id,
                tool,
                json!({
                    "ecode_dir":project,
                    "include_modules":false,
                    "max_files":null
                }),
                true,
                false,
                json!([{"path":project,"write":false}]),
            );

            let summary = authorize_native(
                &scope,
                call_id,
                "summarize_ecode_project_for_agent",
                &json!({
                    "agentPermission":scope.permission(call_id),
                    "ecodeDir":project,
                    "includeModules":false,
                    "maxFiles":0
                }),
            );
            check_invoke("summarize_ecode_project_for_agent", &summary).unwrap();

            for (start_char, max_chars) in [(0, 240_000), (240_000, 120_000)] {
                let read = authorize_native(
                    &scope,
                    call_id,
                    "read_text_file_for_agent",
                    &json!({
                        "agentPermission":scope.permission(call_id),
                        "filePath":source,
                        "maxChars":max_chars,
                        "startChar":start_char
                    }),
                );
                check_invoke("read_text_file_for_agent", &read).unwrap();
            }

            for invalid in [
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":sibling,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":source,
                    "maxChars":8_388_609,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":source,
                    "maxChars":240_000,
                    "startChar":0,
                    "startLine":1
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":env_file,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":project_metadata,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":excluded_source,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":case_variant_git_source,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":case_variant_target_source,
                    "maxChars":240_000,
                    "startChar":0
                }),
                json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":module_source,
                    "maxChars":240_000,
                    "startChar":0
                }),
            ] {
                assert!(
                    issue_native_command(&json!({
                        "operation":"scope.command.open",
                        "scopeId":scope.id,
                        "callId":call_id,
                        "command":"read_text_file_for_agent",
                        "payload":invalid
                    }))
                    .is_err(),
                    "accepted invalid ECode read: {invalid}"
                );
            }

            let legacy_read = authorize_native(
                &scope,
                call_id,
                "read_text_file_for_agent",
                &json!({
                    "agentPermission":scope.permission(call_id),
                    "filePath":legacy_source,
                    "maxChars":240_000,
                    "startChar":0
                }),
            );
            check_invoke("read_text_file_for_agent", &legacy_read).unwrap();

            assert!(issue_native_command(&json!({
                "operation":"scope.command.open",
                "scopeId":scope.id,
                "callId":call_id,
                "command":"summarize_ecode_project_for_agent",
                "payload":json!({
                    "agentPermission":scope.permission(call_id),
                    "ecodeDir":project,
                    "includeModules":true,
                    "maxFiles":0
                })
            }))
            .is_err());
        }

        scope.call(
            "module-analysis",
            "analyze_ecode_project",
            json!({
                "ecode_dir":project,
                "include_modules":true,
                "max_files":null
            }),
            true,
            false,
            json!([{"path":project,"write":false}]),
        );
        let module_summary = authorize_native(
            &scope,
            "module-analysis",
            "summarize_ecode_project_for_agent",
            &json!({
                "agentPermission":scope.permission("module-analysis"),
                "ecodeDir":project,
                "includeModules":true,
                "maxFiles":0
            }),
        );
        check_invoke("summarize_ecode_project_for_agent", &module_summary).unwrap();
        let module_read = authorize_native(
            &scope,
            "module-analysis",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("module-analysis"),
                "filePath":module_source,
                "maxChars":240_000,
                "startChar":0
            }),
        );
        check_invoke("read_text_file_for_agent", &module_read).unwrap();

        scope.call(
            "start",
            "start_project_closed_loop",
            json!({
                "ecode_dir":project,
                "include_modules":false,
                "max_files":500
            }),
            false,
            true,
            json!([{"path":project,"write":true}]),
        );
        for max_files in [500, 0] {
            let summary = authorize_native(
                &scope,
                "start",
                "summarize_ecode_project_for_agent",
                &json!({
                    "agentPermission":scope.permission("start"),
                    "ecodeDir":project,
                    "includeModules":false,
                    "maxFiles":max_files
                }),
            );
            check_invoke("summarize_ecode_project_for_agent", &summary).unwrap();
        }
        let nested_analysis_read = authorize_native(
            &scope,
            "start",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("start"),
                "filePath":source,
                "maxChars":240_000,
                "startChar":0
            }),
        );
        check_invoke("read_text_file_for_agent", &nested_analysis_read).unwrap();
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"start",
            "command":"read_text_file_for_agent",
            "payload":json!({
                "agentPermission":scope.permission("start"),
                "filePath":sibling,
                "maxChars":240_000,
                "startChar":0
            })
        }))
        .is_err());

        let workflow_state = project
            .join(".eagent")
            .join("closed-loop")
            .join("workflow-1.state.json");
        std::fs::create_dir_all(workflow_state.parent().unwrap()).unwrap();
        std::fs::write(&workflow_state, "{}").unwrap();
        scope.call(
            "finish",
            "finish_project_closed_loop",
            json!({
                "ecode_dir":project,
                "workflow_id":"workflow-1",
                "workflow_state_path":workflow_state
            }),
            false,
            true,
            json!([{"path":project,"write":true}]),
        );
        let state_read = authorize_native(
            &scope,
            "finish",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("finish"),
                "filePath":workflow_state,
                "maxChars":8_000_000
            }),
        );
        check_invoke("read_text_file_for_agent", &state_read).unwrap();
        let hash_read = authorize_native(
            &scope,
            "finish",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("finish"),
                "filePath":source,
                "maxChars":1
            }),
        );
        check_invoke("read_text_file_for_agent", &hash_read).unwrap();
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"finish",
            "command":"read_text_file_for_agent",
            "payload":json!({
                "agentPermission":scope.permission("finish"),
                "filePath":sibling,
                "maxChars":1
            })
        }))
        .is_err());

        scope.call(
            "restore",
            "restore_project_snapshot",
            json!({
                "ecode_dir":project,
                "workflow_id":"workflow-1",
                "workflow_state_path":workflow_state
            }),
            false,
            true,
            json!([{"path":project,"write":true}]),
        );
        let restore_state_read = authorize_native(
            &scope,
            "restore",
            "read_text_file_for_agent",
            &json!({
                "agentPermission":scope.permission("restore"),
                "filePath":workflow_state,
                "maxChars":8_000_000
            }),
        );
        check_invoke("read_text_file_for_agent", &restore_state_read).unwrap();
    }

    #[test]
    fn native_snapshot_read_permits_match_the_compound_tool_identity() {
        let scope = ToolScope::new("danger-full-access");
        let workflow_dir = scope.root.join(".eagent").join("closed-loop");
        std::fs::create_dir_all(&workflow_dir).unwrap();
        let snapshot = workflow_dir.join("workflow-1.snapshot.json");
        let state_path = workflow_dir.join("workflow-1.state.json");
        let request = json!({
            "projectDir":scope.root,
            "snapshotPath":snapshot,
            "workflowId":"workflow-1"
        });

        scope.call(
            "start",
            "start_project_closed_loop",
            json!({"ecode_dir":scope.root,"goal":"inspect project"}),
            false,
            true,
            json!([{"path":scope.root,"write":true}]),
        );
        let read = authorize_native(
            &scope,
            "start",
            "read_project_snapshot",
            &json!({"agentPermission":scope.permission("start"),"request":request}),
        );
        check_invoke("read_project_snapshot", &read).unwrap();
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"start",
            "command":"diff_project_snapshot",
            "payload":json!({"request":request})
        }))
        .is_err());

        scope.call(
            "finish",
            "finish_project_closed_loop",
            json!({
                "ecode_dir":scope.root,
                "snapshot_path":snapshot,
                "workflow_id":"workflow-1"
            }),
            false,
            true,
            json!([{"path":scope.root,"write":true}]),
        );
        let diff = authorize_native(
            &scope,
            "finish",
            "diff_project_snapshot",
            &json!({"agentPermission":scope.permission("finish"),"request":request}),
        );
        check_invoke("diff_project_snapshot", &diff).unwrap();

        scope.call(
            "finish-state",
            "finish_project_closed_loop",
            json!({"workflow_state_path":state_path}),
            false,
            true,
            json!([{"path":state_path,"write":false}]),
        );
        let state_diff = authorize_native(
            &scope,
            "finish-state",
            "diff_project_snapshot",
            &json!({
                "agentPermission":scope.permission("finish-state"),
                "request":request
            }),
        );
        check_invoke("diff_project_snapshot", &state_diff).unwrap();
    }

    #[test]
    fn search_replace_markers_must_be_standalone_lines() {
        let patch = "PATH: demo.txt\r\n<<<<<<< SEARCH\r\nprefix=======suffix\r\n=======\r\na >>>>>>> REPLACE b\r\nlast\r\n>>>>>>> REPLACE";
        assert_eq!(
            parsed_search_replace_patch(patch),
            Some((
                "demo.txt".into(),
                "prefix=======suffix".into(),
                "a >>>>>>> REPLACE b\r\nlast".into()
            ))
        );
        assert!(parsed_search_replace_patch(&format!("{patch}\n{patch}")).is_none());
    }

    #[test]
    fn native_search_replace_permission_binds_command_and_patch_payload() {
        let scope = ToolScope::new("danger-full-access");
        let path = scope.root.join("patch.txt");
        let patch = format!(
            "PATH: {}\n<<<<<<< SEARCH\nbefore\n=======\nafter\n>>>>>>> REPLACE",
            path.display()
        );
        let args = json!({
            "patch":patch,
            "expected_hash":"a".repeat(64),
            "encoding":"utf-8"
        });
        scope.call(
            "patch",
            "apply_search_replace",
            args,
            false,
            false,
            json!([{"path":path,"write":true}]),
        );
        let payload = authorize_native(
            &scope,
            "patch",
            "apply_text_patch_for_agent",
            &json!({
                "agentPermission":scope.permission("patch"),
                "filePath":path,
                "search":"before",
                "replace":"after",
                "expectedHash":"a".repeat(64),
                "encoding":"utf-8"
            }),
        );
        check_invoke("apply_text_patch_for_agent", &payload).unwrap();
        assert!(check_invoke("write_text_file", &payload).is_err());
        for (key, value) in [
            ("filePath", json!(scope.root.join("other.txt"))),
            ("search", json!("changed")),
            ("replace", json!("changed")),
            ("expectedHash", json!("b".repeat(64))),
            ("encoding", json!("gbk")),
        ] {
            let mut changed = payload.clone();
            changed[key] = value;
            assert!(
                check_invoke("apply_text_patch_for_agent", &changed).is_err(),
                "{key}"
            );
        }
        let mut extra = payload.clone();
        extra["unexpected"] = json!(true);
        assert!(check_invoke("apply_text_patch_for_agent", &extra).is_err());
    }

    #[test]
    fn native_build_permissions_bind_explicit_executor_arguments() {
        let scope = ToolScope::new("danger-full-access");
        let ecode_dir = scope.root.join("project");
        let source_output_path = scope.root.join("output.e");
        let exe_output_path = scope.root.join("output.exe");
        let module_path = scope.root.join("module.ec");
        let args = json!({
            "ecode_dir":ecode_dir,
            "source_output_path":source_output_path,
            "exe_output_path":exe_output_path,
            "static_link":false,
            "module_paths":[module_path]
        });
        scope.call(
            "build",
            "build_ecode_project",
            args.clone(),
            false,
            true,
            json!([]),
        );
        let permission = scope.permission("build");
        let generate = authorize_native(
            &scope,
            "build",
            "generate_efile_from_ecode",
            &json!({
                "agentPermission":permission,
                "ecodeDir":ecode_dir,
                "outputPath":source_output_path
            }),
        );
        check_invoke("generate_efile_from_ecode", &generate).unwrap();
        let mut changed_generate = generate.clone();
        changed_generate["outputPath"] = json!(scope.root.join("other.e"));
        assert!(check_invoke("generate_efile_from_ecode", &changed_generate).is_err());

        let compile = authorize_native(
            &scope,
            "build",
            "compile_efile",
            &json!({
                "agentPermission":permission,
                "sourcePath":scope.root.join("generated.e"),
                "outputPath":exe_output_path,
                "staticLink":false,
                "modulePaths":[module_path]
            }),
        );
        check_invoke("compile_efile", &compile).unwrap();
        let mut changed_compile = compile.clone();
        changed_compile["outputPath"] = json!(scope.root.join("other.exe"));
        assert!(check_invoke("compile_efile", &changed_compile).is_err());
        let mut changed_options = compile;
        changed_options["staticLink"] = json!(true);
        assert!(check_invoke("compile_efile", &changed_options).is_err());
    }

    #[test]
    fn closed_loop_state_and_report_writes_match_the_workflow_identity() {
        let scope = ToolScope::new("danger-full-access");
        let project = scope.root.join("project");
        let workflow_id = "cl_20261213010203_ab12cd34";
        let workflow_dir = project.join(".eagent").join("closed-loop");
        std::fs::create_dir_all(&workflow_dir).unwrap();
        let snapshot_path = workflow_dir.join(format!("{workflow_id}.snapshot.json"));
        let state_path = workflow_dir.join(format!("{workflow_id}.state.json"));
        let report_path = workflow_dir.join(format!("{workflow_id}.build-report.json"));
        let state = json!({
            "workflowId":workflow_id,
            "ecodeDir":project,
            "snapshotPath":snapshot_path,
            "statePath":state_path
        });
        let report = json!({
            "workflowId":workflow_id,
            "ecodeDir":project,
            "snapshotPath":snapshot_path,
            "changedFiles":[],
            "build":null
        });
        let start_call = Call {
            revision: 1,
            read_only: false,
            unconfined: true,
            approved: true,
            tool: "start_project_closed_loop".into(),
            arguments: json!({"workflow_id":workflow_id}),
            paths: Vec::new(),
            ecode_read_roots: vec![canonical(&project).unwrap()],
            native_commands: HashMap::new(),
        };
        let state_payload = json!({"filePath":state_path,"content":state.to_string()});
        assert!(workflow_state_write_path_matches(
            &start_call,
            &state_payload,
            &["state.json"]
        ));

        let mut unrelated_state_path = state_payload.clone();
        unrelated_state_path["filePath"] = json!(workflow_dir.join("other.state.json"));
        assert!(!workflow_state_write_path_matches(
            &start_call,
            &unrelated_state_path,
            &["state.json"]
        ));
        let mut forged_state_identity = state_payload.clone();
        let forged_state = json!({
            "workflowId":workflow_id,
            "ecodeDir":project,
            "snapshotPath":snapshot_path,
            "statePath":workflow_dir.join("other.state.json")
        });
        forged_state_identity["content"] = json!(forged_state.to_string());
        assert!(!workflow_state_write_path_matches(
            &start_call,
            &forged_state_identity,
            &["state.json"]
        ));

        let finish_call = Call {
            tool: "finish_project_closed_loop".into(),
            arguments: json!({"workflow_state_path":state_path}),
            ..start_call
        };
        let report_payload = json!({"filePath":report_path,"content":report.to_string()});
        assert!(workflow_state_write_path_matches(
            &finish_call,
            &report_payload,
            &["state.json", "build-report.json"]
        ));
        let mut report_to_other_project = report_payload.clone();
        report_to_other_project["filePath"] = json!(scope.root.join("other.build-report.json"));
        assert!(!workflow_state_write_path_matches(
            &finish_call,
            &report_to_other_project,
            &["state.json", "build-report.json"]
        ));
        let mut mismatched_workflow = report_payload;
        let other_report = json!({
            "workflowId":"other-workflow",
            "ecodeDir":project,
            "snapshotPath":snapshot_path
        });
        mismatched_workflow["content"] = json!(other_report.to_string());
        assert!(!workflow_state_write_path_matches(
            &finish_call,
            &mismatched_workflow,
            &["state.json", "build-report.json"]
        ));
    }

    #[test]
    fn native_default_output_and_restore_hashes_are_bound() {
        let scope = ToolScope::new("danger-full-access");
        let ecode_dir = scope.root.join("project");
        scope.call(
            "generate",
            "generate_efile_from_ecode",
            json!({"ecode_dir":ecode_dir}),
            false,
            true,
            json!([]),
        );
        let default_output = authorize_native(
            &scope,
            "generate",
            "generate_efile_from_ecode",
            &json!({
                "agentPermission":scope.permission("generate"),
                "ecodeDir":ecode_dir,
                "outputPath":""
            }),
        );
        check_invoke("generate_efile_from_ecode", &default_output).unwrap();
        let mut changed_output = default_output.clone();
        changed_output["outputPath"] = json!(scope.root.join("unexpected.e"));
        assert!(check_invoke("generate_efile_from_ecode", &changed_output).is_err());

        let args = json!({
            "ecode_dir":ecode_dir,
            "snapshot_path":ecode_dir.join(".eagent/closed-loop/workflow-1.snapshot.json"),
            "workflow_id":"workflow-1",
            "expected_current_hashes":[{"relative_path":"src/main.txt","current_hash":"missing"}],
            "allow_create_deleted":true
        });
        scope.call(
            "restore",
            "restore_project_snapshot",
            args,
            false,
            true,
            json!([]),
        );
        let restore = authorize_native(
            &scope,
            "restore",
            "restore_project_snapshot",
            &json!({
                "agentPermission":scope.permission("restore"),
                "request":{
                    "projectDir":ecode_dir,
                    "snapshotPath":ecode_dir.join(".eagent/closed-loop/workflow-1.snapshot.json"),
                    "workflowId":"workflow-1",
                    "expectedCurrentHashes":[{"relativePath":"src/main.txt","currentHash":null}],
                    "allowCreateDeleted":true
                }
            }),
        );
        check_invoke("restore_project_snapshot", &restore).unwrap();
        let mut changed_restore = restore.clone();
        changed_restore["request"]["expectedCurrentHashes"][0]["currentHash"] =
            json!("different-hash");
        assert!(check_invoke("restore_project_snapshot", &changed_restore).is_err());
    }

    #[test]
    fn main_webview_native_commands_without_agent_permission_remain_compatible() {
        check_invoke(
            "read_text_file_for_agent",
            &json!({"filePath":"C:/ui.txt","maxChars":1}),
        )
        .unwrap();
        check_invoke(
            "list_workspace_directory",
            &json!({"root":"C:/workspace","directory":null,"offset":0}),
        )
        .unwrap();
        check_invoke("scan_easy_language_env", &json!({})).unwrap();
        check_invoke(
            "write_text_file",
            &json!({"filePath":"C:/ui.txt","content":"ui"}),
        )
        .unwrap();
        check_invoke("compile_efile", &json!({})).unwrap();
        assert!(check_invoke("agent_terminal_open", &json!({})).is_err());
        assert!(check_invoke("read_window_controls_for_agent", &json!({})).is_err());
        assert!(check_invoke("edit_window_controls_for_agent", &json!({})).is_err());
        assert!(check_invoke(
            "prepare_agent_context",
            &json!({"workspaceRoot":"C:/workspace"})
        )
        .is_err());
        assert!(check_invoke(
            "list_workspace_directory",
            &json!({"root":"C:/workspace","directory":"C:/outside","offset":0,"allowOutside":true})
        )
        .is_err());
    }

    #[test]
    fn read_only_parse_is_bound_to_one_absolute_efile_path() {
        let scope = ToolScope::new("read-only");
        let source = scope
            .root
            .parent()
            .unwrap()
            .join(format!("{}.ec", scope.id));
        std::fs::write(&source, b"module fixture").unwrap();
        scope.call(
            "parse",
            "parse_efile",
            json!({"target_path":source}),
            true,
            false,
            json!([]),
        );
        let payload = authorize_native(
            &scope,
            "parse",
            "parse_efile",
            &json!({"agentPermission":scope.permission("parse"),"filePath":source}),
        );
        check_invoke("parse_efile", &payload).unwrap();

        let mut changed_path = payload.clone();
        changed_path["filePath"] = json!(scope.root.join("other.ec"));
        assert!(check_invoke("parse_efile", &changed_path).is_err());
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"parse",
            "command":"parse_efile",
            "payload":{"agentPermission":scope.permission("parse"),"filePath":source,"extra":true}
        }))
        .is_err());
        std::fs::remove_file(source).unwrap();
    }

    #[test]
    fn every_permission_mode_can_list_an_external_directory_for_reading() {
        let scope = ToolScope::new("danger-full-access");
        let outside = scope
            .root
            .parent()
            .unwrap()
            .join(format!("{}-outside", scope.id));
        std::fs::create_dir(&outside).unwrap();
        let source = outside.join("project.e");
        std::fs::write(&source, b"project fixture").unwrap();
        scope.call(
            "closed-loop-parse",
            "start_project_closed_loop",
            json!({"target_path":source}),
            false,
            false,
            json!([]),
        );
        let parse_payload = authorize_native(
            &scope,
            "closed-loop-parse",
            "parse_efile",
            &json!({
                "agentPermission":scope.permission("closed-loop-parse"),
                "filePath":source
            }),
        );
        check_invoke("parse_efile", &parse_payload).unwrap();
        scope.call(
            "browse",
            "list_workspace_files",
            json!({"directory":outside,"offset":0}),
            true,
            false,
            json!([]),
        );
        let payload = authorize_native(
            &scope,
            "browse",
            "list_workspace_directory",
            &json!({
                "agentPermission":scope.permission("browse"),
                "root":scope.root,
                "directory":outside,
                "offset":0,
                "allowOutside":true
            }),
        );
        check_invoke("list_workspace_directory", &payload).unwrap();
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":scope.id,
            "callId":"browse",
            "command":"list_workspace_directory",
            "payload":{"agentPermission":scope.permission("browse"),"root":scope.root,"directory":outside,"offset":0,"allowOutside":false}
        }))
        .is_err());

        let restricted = ToolScope::new("workspace-write");
        restricted.call(
            "browse",
            "list_workspace_files",
            json!({"directory":outside,"offset":0}),
            true,
            false,
            json!([]),
        );
        let restricted_payload = authorize_native(
            &restricted,
            "browse",
            "list_workspace_directory",
            &json!({
                "agentPermission":restricted.permission("browse"),
                "root":restricted.root,
                "directory":outside,
                "offset":0,
                "allowOutside":true
            }),
        );
        check_invoke("list_workspace_directory", &restricted_payload).unwrap();
        assert!(issue_native_command(&json!({
            "operation":"scope.command.open",
            "scopeId":restricted.id,
            "callId":"browse",
            "command":"list_workspace_directory",
            "payload":{"agentPermission":restricted.permission("browse"),"root":restricted.root,"directory":outside,"offset":0,"allowOutside":false}
        }))
        .is_err());

        let read_only = ToolScope::new("read-only");
        read_only.call(
            "browse",
            "list_workspace_files",
            json!({"directory":outside,"offset":0}),
            true,
            false,
            json!([]),
        );
        let read_only_payload = authorize_native(
            &read_only,
            "browse",
            "list_workspace_directory",
            &json!({
                "agentPermission":read_only.permission("browse"),
                "root":read_only.root,
                "directory":outside,
                "offset":0,
                "allowOutside":true
            }),
        );
        check_invoke("list_workspace_directory", &read_only_payload).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn agent_context_preload_is_bound_to_the_active_workspace_and_one_use() {
        let scope = ToolScope::new("workspace-write");
        let workspace = scope.root.to_string_lossy().into_owned();
        scope.call(
            "context",
            "prepare_agent_context",
            json!({"workspace_root":workspace}),
            true,
            false,
            json!([]),
        );
        let payload = authorize_native(
            &scope,
            "context",
            "prepare_agent_context",
            &json!({"agentPermission":scope.permission("context"),"workspaceRoot":workspace}),
        );
        let mut changed_root = payload.clone();
        changed_root["workspaceRoot"] = json!("C:/outside");
        assert!(check_invoke("prepare_agent_context", &changed_root).is_err());
        let mut extra_path = payload.clone();
        extra_path["filePath"] = json!("C:/outside/secret.txt");
        assert!(check_invoke("prepare_agent_context", &extra_path).is_err());
        check_invoke("prepare_agent_context", &payload).unwrap();
        assert!(check_invoke("prepare_agent_context", &payload).is_err());
    }
}
