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
    let scope = scopes.get_mut(id).ok_or("原生权限作用域已失效")?;
    match operation {
        "scope.update" => {
            let mode = Mode::parse(&input["permissionMode"])?;
            if scope.mode != mode {
                scope.mode = mode;
                scope.revision += 1;
                scope.calls.clear();
                crate::agent_terminal::close_scope(id)?;
                crate::agent_terminal::open_scope(id)?;
            }
        }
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

pub(crate) fn reset_terminals() -> Result<(), String> {
    let scopes = SCOPES.lock().map_err(|_| "权限表无法锁定")?;
    for id in scopes.keys() {
        crate::agent_terminal::close_scope(id)?;
        crate::agent_terminal::open_scope(id)?;
    }
    Ok(())
}

const READ_COMMANDS: &[&str] = &[
    "summarize_ecode_project_for_agent",
    "read_project_snapshot",
    "diff_project_snapshot",
    "read_text_file_for_agent",
    "list_workspace_directory",
    "scan_easy_language_env",
    "probe_easy_language_env",
    "collect_workspace_instructions",
    "search_jingyi_module_rust",
];
const WRITE_COMMANDS: &[&str] = &[
    "parse_efile",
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
pub fn check_invoke(command: &str, payload: &Value) -> Result<(), String> {
    let Some(permission) = payload.get("agentPermission") else {
        if command.starts_with("agent_terminal_") {
            return Err("Agent终端需要有效调用许可".into());
        }
        if matches!(command, "read_window_controls_for_agent" | "edit_window_controls_for_agent") {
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
        if !path.is_absolute() || !approved_path.is_absolute() || canonical(path)? != canonical(approved_path)? {
            return Err("窗口控件文件与调用许可不匹配".into());
        }
        if command == "read_window_controls_for_agent" {
            if call.tool != "read_window_controls"
                || payload["selector"] != call.arguments["selector"]
                || payload["offset"].as_u64().unwrap_or(0) != call.arguments["offset"].as_u64().unwrap_or(0)
                || payload["limit"].as_u64().unwrap_or(100) != call.arguments["limit"].as_u64().unwrap_or(100)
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
            if scope.mode == Mode::WorkspaceWrite && !inside(&target, &scope.root) && !call.approved {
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
        return Ok(());
    }
    if !WRITE_COMMANDS.contains(&command) {
        return Err(format!("调用许可未授权原生命令：{command}"));
    }
    if scope.mode == Mode::ReadOnly || call.read_only {
        return Err("只读模式禁止原生写入、导出和编译".into());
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
            let args = json!({"path":source,"expected_hash":"a".repeat(64),"operations":operations});
            scope.call("edit", "edit_window_controls", args.clone(), false, false, json!([{"path":source,"write":true}]));
            let payload = json!({"agentPermission":scope.permission("edit"),"filePath":source,"expectedHash":"a".repeat(64),"operations":operations,"dryRun":false});
            check_invoke("edit_window_controls_for_agent", &payload).unwrap();
            for (key,value) in [
                ("filePath", json!(scope.root.join("other.xml"))),
                ("expectedHash", json!("b".repeat(64))),
                ("operations", json!([{"op":"delete","target":{"name":"other"}}])),
                ("dryRun", json!(true)),
            ] {
                let mut changed = payload.clone(); changed[key] = value;
                assert!(check_invoke("edit_window_controls_for_agent", &changed).is_err(), "{key}");
            }
            scope.call("unplanned", "edit_window_controls", args, false, false, json!([]));
            let mut no_path = payload.clone(); no_path["agentPermission"] = scope.permission("unplanned");
            assert!(check_invoke("edit_window_controls_for_agent", &no_path).is_err());
            prepare_runtime(&json!({"operation":"scope.update","scopeId":scope.id,"permissionMode":"read-only"})).unwrap();
            assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
        }
    }

    #[test]
    fn window_preview_and_read_cannot_be_reused_for_a_write() {
        for command in ["read_window_controls_for_agent", "edit_window_controls_for_agent"] {
            assert!(check_invoke(command, &json!({})).is_err());
        }
        let scope = ToolScope::new("read-only");
        let source = scope.root.join("window.xml");
        let operations = json!([{"op":"delete","target":{"name":"B"}}]);
        let args = json!({"path":source,"expected_hash":"a".repeat(64),"operations":operations});
        scope.call("preview", "preview_window_control_edit", args, true, false, json!([]));
        let mut payload = json!({"agentPermission":scope.permission("preview"),"filePath":source,"expectedHash":"a".repeat(64),"operations":operations,"dryRun":true});
        check_invoke("edit_window_controls_for_agent", &payload).unwrap();
        payload["dryRun"] = json!(false);
        assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
        scope.call("read", "read_window_controls", json!({"path":source}), true, false, json!([]));
        let read = json!({"agentPermission":scope.permission("read"),"filePath":source,"selector":null,"offset":0,"limit":100});
        check_invoke("read_window_controls_for_agent", &read).unwrap();
        let mut changed = read.clone(); changed["selector"] = json!({"name":"other"});
        assert!(check_invoke("read_window_controls_for_agent", &changed).is_err());
        payload["agentPermission"] = scope.permission("read");
        assert!(check_invoke("edit_window_controls_for_agent", &payload).is_err());
    }

    #[test]
    fn external_window_write_requires_the_same_approved_plan() {
        let scope = ToolScope::new("workspace-write");
        let source = scope.root.parent().unwrap().join(format!("{}.xml",scope.id));
        let args = json!({"path":source,"expected_hash":"a".repeat(64),"operations":[{"op":"delete","target":{"name":"B"}}]});
        scope.call("external", "edit_window_controls", args.clone(), false, false, json!([{"path":source,"write":true}]));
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
        let payload = json!({"agentPermission":{"scopeId":scope,"callId":"one"},"filePath":path,"content":"approved"});
        check_invoke("write_text_file", &payload).unwrap();
        let mut changed = payload.clone();
        changed["content"] = json!("different");
        assert!(check_invoke("write_text_file", &changed).is_err());
        assert!(check_invoke("compile_efile", &payload).is_err());
        assert!(check_invoke("parse_efile", &payload).is_err());
        let outside = root.parent().unwrap().join("permission-native-outside.txt");
        let outside_args = json!({"path":outside,"content":"outside"});
        prepare_runtime(&json!({"operation":"scope.call.open","scopeId":scope,"callId":"external","toolName":"save_text_file","arguments":outside_args,"readOnly":false,"unconfined":false,"paths":[{"path":outside,"write":true}]})).unwrap();
        let outside_payload = json!({"agentPermission":{"scopeId":scope,"callId":"external"},"filePath":outside,"content":"outside"});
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
}
