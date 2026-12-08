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
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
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
    json!({ "skillDirectories": [], "disabledSkills": [], "additionalRoots": [], "commandsEnabled": false, "allowedExecutables": ["git", "npm.cmd", "pnpm.cmd", "node", "cargo", "python", "dotnet"], "mcpServers": [], "idleTimeoutSeconds": 600 })
}
fn settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent-settings-v1.enc"))
}
async fn settings(app: &AppHandle) -> Result<Value, String> {
    match tokio::fs::read_to_string(settings_path(app)?).await {
        Ok(encrypted) => serde_json::from_str(&crypto::decrypt_secret(encrypted)?)
            .map_err(|_| "Agent 设置文件损坏".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(defaults()),
        Err(error) => Err(error.to_string()),
    }
}
const MASK: &str = "••••••••";
fn mask(mut config: Value) -> Value {
    if let Some(servers) = config["mcpServers"].as_array_mut() {
        for server in servers {
            for key in ["env", "headers"] {
                if let Some(values) = server[key].as_object_mut() {
                    for value in values.values_mut() {
                        *value = json!(MASK);
                    }
                }
            }
        }
    }
    config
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
    merge_secrets(&mut config, &settings(&app).await?)?;
    let timeout = config["idleTimeoutSeconds"]
        .as_u64()
        .ok_or("空闲超时必须为整数")?;
    if !(60..=3600).contains(&timeout) {
        return Err("空闲超时范围为 60–3600 秒".into());
    }
    request(
        &app,
        json!({ "operation": "configure" }),
        config.clone(),
        None,
    )
    .await?;
    let path = settings_path(&app)?;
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
    Ok(mask(config))
}
#[tauri::command]
pub async fn agent_runtime_request(
    app: AppHandle,
    input: Value,
    request_id: Option<String>,
) -> Result<Value, String> {
    if serde_json::to_vec(&input).map_err(|e| e.to_string())?.len() > 8 * 1024 * 1024 {
        return Err("Agent 请求过大".into());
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
            Some("scope.open") => Some(json!({ "operation": "scope.close", "scopeId": input["scopeId"] })),
            Some("scope.call.open") => Some(json!({ "operation": "scope.call.close", "scopeId": input["scopeId"], "callId": input["callId"] })),
            _ => None,
        };
        if let Some(cleanup) = cleanup { let _ = crate::session_permissions::prepare_runtime(&cleanup); }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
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
