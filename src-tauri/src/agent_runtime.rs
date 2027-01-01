//! Agent extensions share one native Node host. Secrets never enter model tool schemas.
use crate::{crypto, task_cancel};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    sync::{Arc, LazyLock, Mutex as StdMutex},
};
use tauri::{AppHandle, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{oneshot, Mutex},
};

type Pending = Arc<StdMutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;
struct Host {
    input: Mutex<ChildStdin>,
    pending: Pending,
    alive: Arc<std::sync::atomic::AtomicBool>,
}
static HOST: LazyLock<Mutex<Option<Arc<Host>>>> = LazyLock::new(|| Mutex::new(None));
static SEQUENCE: AtomicU64 = AtomicU64::new(1);
static SETTINGS_WRITE: Mutex<()> = Mutex::const_new(());

fn defaults() -> Value {
    json!({ "skillDirectories": [], "disabledSkills": [], "removedSkills": [], "commandsEnabled": false, "allowedExecutables": ["git", "npm.cmd", "pnpm.cmd", "node", "cargo", "python", "dotnet", "powershell.exe"], "mcpServers": [], "idleTimeoutSeconds": 600 })
}
fn settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent-settings-v1.enc"))
}
pub(crate) async fn settings(app: &AppHandle) -> Result<Value, String> {
    match tokio::fs::read_to_string(settings_path(app)?).await {
        Ok(encrypted) => {
            let mut config: Value = serde_json::from_str(&crypto::decrypt_secret(encrypted)?)
                .map_err(|_| "Agent 设置文件损坏")?;
            if let Some(config) = config.as_object_mut() {
                config.remove("additionalRoots");
            }
            Ok(config)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(defaults()),
        Err(error) => Err(error.to_string()),
    }
}
const MASK: &str = "••••••••";
fn mask_servers(value: &mut Value) {
    if let Some(servers) = value.as_array_mut() {
        for server in servers {
            for key in ["env", "headers"] {
                if let Some(values) = server.get_mut(key).and_then(Value::as_object_mut) {
                    for value in values.values_mut() {
                        *value = json!(MASK);
                    }
                }
            }
        }
    }
}
fn mask(mut config: Value) -> Value {
    if let Some(servers) = config.get_mut("mcpServers") {
        mask_servers(servers);
    }
    config
}
fn mask_extension_result(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                if key == "servers" || key == "mcpServers" {
                    mask_servers(value);
                }
                mask_extension_result(value);
            }
        }
        Value::Array(values) => {
            for value in values {
                mask_extension_result(value);
            }
        }
        _ => {}
    }
}
fn merge_secrets(config: &mut Value, previous: &Value) -> Result<(), String> {
    if let Some(servers) = config["mcpServers"].as_array_mut() {
        for server in servers {
            let old = previous["mcpServers"]
                .as_array()
                .and_then(|all| all.iter().find(|old| old["id"] == server["id"]));
            for key in ["env", "headers"] {
                if let Some(values) = server[key].as_object_mut() {
                    for (name, value) in values.iter_mut() {
                        if value.as_str() == Some(MASK) {
                            *value = old
                                .and_then(|s| s[key].get(name))
                                .cloned()
                                .ok_or("密钥占位符无对应旧值，请重新填写")?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}
fn validate_runtime_operation(input: &Value) -> Result<(), String> {
    if input["operation"]
        .as_str()
        .is_some_and(|operation| operation == "extensions" || operation.starts_with("extensions."))
    {
        return Err("扩展管理只能通过设置界面调用".into());
    }
    Ok(())
}

const MAX_AGENT_REQUEST_BYTES: usize = 8 * 1024 * 1024;

fn validate_agent_request(input: &Value) -> Result<(), String> {
    validate_runtime_operation(input)?;
    if serde_json::to_vec(input)
        .map_err(|error| error.to_string())?
        .len()
        > MAX_AGENT_REQUEST_BYTES
    {
        return Err("Agent 请求过大".into());
    }
    Ok(())
}

fn extension_request(
    root: &std::path::Path,
    mut input: Value,
    previous: &Value,
) -> Result<(Value, Value), String> {
    let action = input["action"].as_str().ok_or("缺少扩展管理操作")?;
    if !matches!(
        action,
        "skills.list"
            | "skills.import"
            | "skills.read"
            | "skills.save"
            | "skills.remove"
            | "skills.toggle"
            | "mcp.import"
    ) {
        return Err("未知扩展管理操作".into());
    }
    let mut config = previous.clone();
    if action == "mcp.import" {
        config["mcpServers"] = input
            .get("servers")
            .filter(|servers| servers.is_array())
            .cloned()
            .ok_or("MCP 导入需要完整服务器列表")?;
        merge_secrets(&mut config, previous)?;
        input["servers"] = config["mcpServers"].clone();
    }
    // Only this native command owns the storage root and full settings.
    if let Some(fields) = input.as_object_mut() {
        for key in ["root", "config", "operation", "signal"] {
            fields.remove(key);
        }
    }
    Ok((
        json!({ "operation": "extensions.manage", "root": root, "input": input }),
        config,
    ))
}
const MAX_MCP_SOURCE_BYTES: u64 = 1024 * 1024;
async fn read_mcp_source(input: &Value) -> Result<Value, String> {
    let path = input["path"].as_str().ok_or("请选择 MCP JSON 文件")?;
    let source = std::path::Path::new(path);
    if path.len() > 32_768
        || path.contains('\0')
        || !source.is_absolute()
        || !source
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
    {
        return Err("请选择绝对路径的 JSON 文件".into());
    }
    let file = tokio::fs::File::open(source)
        .await
        .map_err(|error| format!("无法读取 MCP JSON 文件：{error}"))?;
    let metadata = file.metadata().await.map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_MCP_SOURCE_BYTES {
        return Err("MCP JSON 必须为不超过 1 MiB 的文件".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_MCP_SOURCE_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| format!("无法读取 MCP JSON 文件：{error}"))?;
    if bytes.len() > MAX_MCP_SOURCE_BYTES as usize {
        return Err("MCP JSON 文件不能超过 1 MiB".into());
    }
    let content = String::from_utf8(bytes).map_err(|_| "MCP JSON 文件必须为 UTF-8 文本")?;
    if content.contains('\0') {
        return Err("MCP JSON 文件不能包含 NUL 字符".into());
    }
    Ok(json!({ "content": content, "path": path }))
}
async fn host(app: &AppHandle) -> Result<Arc<Host>, String> {
    let mut slot = HOST.lock().await;
    if let Some(host) = &*slot {
        if host.alive.load(Ordering::Relaxed) {
            return Ok(host.clone());
        }
    }
    let runtime = if cfg!(debug_assertions) {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/model-runtime")
    } else {
        app.path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("model-runtime")
    };
    let mut command = Command::new(runtime.join("node.exe"));
    command
        .arg(runtime.join("agent-host.cjs"))
        .current_dir(&runtime)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 Agent 扩展运行时：{e}"))?;
    let tree = crate::process_tree::ProcessTree::attach(child.id().ok_or("运行时没有进程 ID")?)?;
    let input = child.stdin.take().ok_or("Agent 输入管道不可用")?;
    let output = child.stdout.take().ok_or("Agent 输出管道不可用")?;
    let pending: Pending = Arc::default();
    let alive = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let host = Arc::new(Host {
        input: Mutex::new(input),
        pending: pending.clone(),
        alive: alive.clone(),
    });
    tokio::spawn(async move {
        let _tree = tree;
        let mut reader = BufReader::new(output);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                _ => {}
            }
            if line.len() > 32 * 1024 * 1024 {
                break;
            }
            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                break;
            };
            if let Some(id) = frame["id"].as_str() {
                if let Some(sender) = pending.lock().ok().and_then(|mut map| map.remove(id)) {
                    let result = if let Some(error) = frame["error"].as_str() {
                        Err(error.to_string())
                    } else {
                        Ok(frame["result"].clone())
                    };
                    let _ = sender.send(result);
                }
            }
        }
        alive.store(false, Ordering::Relaxed);
        if let Ok(mut map) = pending.lock() {
            for (_, sender) in map.drain() {
                let _ = sender.send(Err("Agent 扩展运行时已退出，请重试连接".into()));
            }
        }
        let _ = child.kill().await;
    });
    *slot = Some(host.clone());
    Ok(host)
}
async fn send(host: &Host, frame: Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&frame).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    host.input
        .lock()
        .await
        .write_all(&bytes)
        .await
        .map_err(|e| e.to_string())
}
async fn request(
    app: &AppHandle,
    input: Value,
    config: Value,
    request_id: Option<String>,
) -> Result<Value, String> {
    let host = host(app).await?;
    let id = format!("agent-{}", SEQUENCE.fetch_add(1, Ordering::Relaxed));
    let (sender, receiver) = oneshot::channel();
    host.pending
        .lock()
        .map_err(|_| "Agent 请求表无法锁定")?
        .insert(id.clone(), sender);
    let result = task_cancel::cancellable(request_id, async {
        send(&host, json!({ "id": id, "input": input, "config": config })).await?;
        receiver
            .await
            .map_err(|_| "Agent 运行时响应中断".to_string())?
    })
    .await;
    host.pending
        .lock()
        .map_err(|_| "Agent 请求表无法锁定")?
        .remove(&id);
    if result.is_err() {
        let _ = send(&host, json!({ "id": id, "cancel": true })).await;
    }
    result
}
#[tauri::command]
pub async fn agent_runtime_settings(app: AppHandle) -> Result<Value, String> {
    Ok(mask(settings(&app).await?))
}
#[tauri::command]
pub async fn agent_runtime_save_settings(
    app: AppHandle,
    mut config: Value,
) -> Result<Value, String> {
    let _lock = SETTINGS_WRITE.lock().await;
    let previous = settings(&app).await?;
    merge_secrets(&mut config, &previous)?;
    persist_settings(&app, &config, &previous).await?;
    Ok(mask(config))
}
async fn persist_settings(app: &AppHandle, config: &Value, previous: &Value) -> Result<(), String> {
    let timeout = config["idleTimeoutSeconds"]
        .as_u64()
        .ok_or("空闲超时必须为整数")?;
    if !(60..=3600).contains(&timeout) {
        return Err("空闲超时范围为 60–3600 秒".into());
    }
    request(
        app,
        json!({ "operation": "configure" }),
        config.clone(),
        None,
    )
    .await?;
    if config == previous {
        return Ok(());
    }
    if config["commandsEnabled"] != previous["commandsEnabled"]
        || config["allowedExecutables"] != previous["allowedExecutables"]
    {
        crate::session_permissions::reset_terminals()?;
    }
    let path = settings_path(app)?;
    tokio::fs::create_dir_all(path.parent().unwrap())
        .await
        .map_err(|e| e.to_string())?;
    let temporary = path.with_extension("tmp");
    tokio::fs::write(&temporary, crypto::encrypt_secret(config.to_string())?)
        .await
        .map_err(|e| e.to_string())?;
    tokio::fs::rename(temporary, path)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
pub async fn agent_extensions_manage(app: AppHandle, input: Value) -> Result<Value, String> {
    if serde_json::to_vec(&input).map_err(|e| e.to_string())?.len() > 8 * 1024 * 1024 {
        return Err("扩展管理请求过大".into());
    }
    let _lock = SETTINGS_WRITE.lock().await;
    let previous = settings(&app).await?;
    if input["action"] == "mcp.readSource" {
        return Ok(json!({ "result": read_mcp_source(&input).await?, "config": mask(previous) }));
    }
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("extensions");
    let (input, config) = extension_request(&root, input, &previous)?;
    let response = request(&app, input, config, None).await?;
    let config = response
        .get("config")
        .filter(|config| config.is_object())
        .cloned()
        .ok_or("扩展管理运行时未返回有效配置")?;
    persist_settings(&app, &config, &previous).await?;
    let mut result = response.get("result").cloned().unwrap_or(Value::Null);
    mask_extension_result(&mut result);
    Ok(json!({ "result": result, "config": mask(config) }))
}
#[tauri::command]
pub async fn agent_runtime_request(
    app: AppHandle,
    input: Value,
    request_id: Option<String>,
) -> Result<Value, String> {
    validate_agent_request(&input)?;
    if input["operation"] == "scope.command.open" {
        return crate::session_permissions::issue_native_command(&input);
    }
    if input["operation"] == "scope.grant" {
        let path = input["path"]
            .as_str()
            .ok_or("缺少已由原生对话框选中的路径")?;
        if !std::path::Path::new(path).is_absolute() || path.len() > 32_768 {
            return Err("无效文件路径".into());
        }
    }
    let config = settings(&app).await?;
    crate::session_permissions::prepare_runtime(&input)?;
    let result = request(&app, input.clone(), config, request_id).await;
    if result.is_err() {
        let cleanup = match input["operation"].as_str() {
            Some("scope.open") => {
                Some(json!({ "operation": "scope.close", "scopeId": input["scopeId"] }))
            }
            Some("scope.call.open") => Some(
                json!({ "operation": "scope.call.close", "scopeId": input["scopeId"], "callId": input["callId"] }),
            ),
            _ => None,
        };
        if let Some(cleanup) = cleanup {
            let _ = crate::session_permissions::prepare_runtime(&cleanup);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn management_operations_cannot_use_agent_runtime_scopes() {
        for operation in [
            "extensions",
            "extensions.manage",
            "extensions.skills.import",
            "extensions.mcp.readSource",
        ] {
            assert!(validate_runtime_operation(&json!({
                "operation": operation,
                "scopeId": "approved-scope",
                "agentPermission": { "scopeId": "approved-scope", "callId": "approved-call" }
            }))
            .is_err());
        }
        for operation in [
            "scope.open",
            "skills.list",
            "skills.load",
            "mcp.tools",
            "command.run",
        ] {
            assert!(validate_runtime_operation(&json!({ "operation": operation })).is_ok());
        }
    }

    #[test]
    fn native_command_permit_requests_respect_the_runtime_size_limit() {
        let small = json!({
            "operation": "scope.command.open",
            "scopeId": "scope",
            "callId": "call",
            "command": "read_text_file_for_agent",
            "payload": { "filePath": "C:/project/file.e", "maxChars": 10 }
        });
        assert!(validate_agent_request(&small).is_ok());

        let oversized = json!({
            "operation": "scope.command.open",
            "scopeId": "scope",
            "callId": "call",
            "command": "write_text_file",
            "payload": { "content": "x".repeat(MAX_AGENT_REQUEST_BYTES) }
        });
        assert_eq!(
            validate_agent_request(&oversized).unwrap_err(),
            "Agent 请求过大"
        );
    }

    #[test]
    fn extension_root_and_configuration_are_owned_by_native_command() {
        let root = std::env::temp_dir().join("eaicoding-native-extensions");
        let previous = defaults();
        let (request, config) = extension_request(
            &root,
            json!({
                "action": "skills.list",
                "root": "caller-root",
                "config": { "commandsEnabled": true, "mcpServers": [] },
                "operation": "command.run",
                "signal": "caller-signal",
                "servers": [{ "id": "caller-server" }]
            }),
            &previous,
        )
        .unwrap();
        assert_eq!(request["operation"], "extensions.manage");
        assert_eq!(request["root"], json!(root));
        assert_eq!(request["input"]["action"], "skills.list");
        for key in ["root", "config", "operation", "signal"] {
            assert!(request["input"].get(key).is_none());
        }
        assert_eq!(config, previous);
        assert!(extension_request(&root, json!({ "action": "command.run" }), &previous).is_err());
    }
    #[test]
    fn mcp_import_preserves_masked_secrets_in_input_and_config() {
        let root = std::env::temp_dir().join("eaicoding-native-extensions");
        let mut previous = defaults();
        previous["mcpServers"] = json!([
            { "id": "one", "env": { "API_KEY": "existing-key" }, "headers": { "Authorization": "existing-token" } },
            { "id": "two", "env": { "API_KEY": "second-key" } }
        ]);
        let mut servers = mask(previous.clone())["mcpServers"].clone();
        servers[0]["name"] = json!("Updated server");
        servers[1]["env"]["NEW_KEY"] = json!("new-key");
        let (request, config) = extension_request(
            &root,
            json!({ "action": "mcp.import", "servers": servers, "importedIds": ["one"], "config": { "idleTimeoutSeconds": 1 } }),
            &previous,
        )
        .unwrap();
        assert_eq!(config["mcpServers"][0]["env"]["API_KEY"], "existing-key");
        assert_eq!(
            config["mcpServers"][0]["headers"]["Authorization"],
            "existing-token"
        );
        assert_eq!(config["mcpServers"][1]["env"]["API_KEY"], "second-key");
        assert_eq!(config["mcpServers"][1]["env"]["NEW_KEY"], "new-key");
        assert_eq!(request["input"]["servers"], config["mcpServers"]);
        assert_eq!(request["input"]["importedIds"], json!(["one"]));
        assert_eq!(config["idleTimeoutSeconds"], previous["idleTimeoutSeconds"]);
        assert!(extension_request(
            &root,
            json!({ "action": "mcp.import", "servers": [{ "id": "unknown", "env": { "API_KEY": MASK } }] }),
            &previous,
        )
        .is_err());
    }
    #[test]
    fn management_results_mask_nested_server_secrets() {
        let mut result = json!({
            "servers": [{ "id": "one", "env": { "API_KEY": "secret-one" }, "headers": { "Authorization": "secret-two" } }, null],
            "nested": [{ "mcpServers": [{ "id": "two", "headers": { "X-Key": "secret-three" } }] }],
            "content": "skill documentation"
        });
        mask_extension_result(&mut result);
        assert_eq!(result["servers"][0]["env"]["API_KEY"], MASK);
        assert_eq!(result["servers"][0]["headers"]["Authorization"], MASK);
        assert_eq!(
            result["nested"][0]["mcpServers"][0]["headers"]["X-Key"],
            MASK
        );
        assert_eq!(result["servers"][0]["id"], "one");
        assert_eq!(result["content"], "skill documentation");
        assert!(!result.to_string().contains("secret-"));
    }
    #[test]
    fn mcp_source_reads_require_bounded_utf8_json_files() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let path = std::env::temp_dir().join(format!(
            "eaicoding-mcp-source-{}-{}.json",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let _cleanup = Cleanup(path.clone());
        let input = json!({ "path": path });
        std::fs::write(&path, r#"{"mcpServers":{}}"#).unwrap();
        let result = runtime.block_on(read_mcp_source(&input)).unwrap();
        assert_eq!(result["content"], r#"{"mcpServers":{}}"#);
        assert_eq!(result["path"], json!(path));
        std::fs::write(&path, [0xff]).unwrap();
        assert!(runtime
            .block_on(read_mcp_source(&input))
            .unwrap_err()
            .contains("UTF-8"));
        std::fs::write(&path, [0]).unwrap();
        assert!(runtime
            .block_on(read_mcp_source(&input))
            .unwrap_err()
            .contains("NUL"));
        std::fs::write(&path, vec![b' '; MAX_MCP_SOURCE_BYTES as usize + 1]).unwrap();
        assert!(runtime
            .block_on(read_mcp_source(&input))
            .unwrap_err()
            .contains("1 MiB"));
        assert!(runtime
            .block_on(read_mcp_source(&json!({ "path": "relative.json" })))
            .is_err());
        assert!(runtime
            .block_on(read_mcp_source(
                &json!({ "path": path.with_extension("txt") })
            ))
            .is_err());
    }
    #[test]
    fn secrets_are_masked_and_merged_by_server_id() {
        let old = json!({"mcpServers":[{"id":"one","env":{"API_KEY":"secret"},"headers":{"Authorization":"Bearer token"}}]});
        let mut edited = mask(old.clone());
        assert_eq!(edited["mcpServers"][0]["env"]["API_KEY"], MASK);
        merge_secrets(&mut edited, &old).unwrap();
        assert_eq!(edited, old);
        edited["mcpServers"][0]["id"] = json!("new");
        edited["mcpServers"][0]["env"]["API_KEY"] = json!(MASK);
        assert!(merge_secrets(&mut edited, &old).is_err());
    }
}
