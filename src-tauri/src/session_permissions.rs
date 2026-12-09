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
        return Ok(());
    }
    if operation == "scope.close" {
        scopes.remove(id);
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
        assert_eq!(check_invoke("read_text_file_for_agent", &payload).unwrap_err(), "原生权限作用域已失效");
        prepare_runtime(&json!({"operation":"scope.close","scopeId":scope})).unwrap();
        std::fs::remove_dir_all(temp).unwrap();
    }
}
