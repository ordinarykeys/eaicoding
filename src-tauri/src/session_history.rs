//! Native, byte-preserving session history backed by an application-owned bare Git repository.
//! All commands take the shared file-write lock before the history lock. The frontend owns
//! the prepare -> tool -> complete queue; neither native lock spans a frontend invocation.
mod core;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

static HISTORY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
// A startup scan can never claim a prepare -> tool -> complete operation from this process.
static PROCESS_PREPARED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct ActiveHistoryOperation {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    operation_id: String,
}
static PROCESS_ACTIVE: std::sync::Mutex<std::collections::BTreeSet<ActiveHistoryOperation>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());
static STARTUP_RECOVERY: std::sync::Mutex<Option<core::RecoveryResult>> =
    std::sync::Mutex::new(None);

fn ensure_workspace_operations_idle(
    active_operations: &std::collections::BTreeSet<ActiveHistoryOperation>,
    data_root: &std::path::Path,
    workspace_root: &str,
) -> Result<(), String> {
    let target = core::workspace_history_directory(data_root, workspace_root)?;
    for operation in active_operations {
        let active = core::workspace_history_directory(data_root, &operation.workspace_root)?;
        if active == target {
            return Err(
                "history_operation_unfinished: 工作区还有未完成的文件操作，请等待结束后重试删除"
                    .into(),
            );
        }
    }
    Ok(())
}

pub(crate) fn snapshot_repository_path(
    data_root: &std::path::Path,
    workspace_root: &str,
) -> Result<String, String> {
    core::snapshot_repository_path(data_root, workspace_root)
}
pub(crate) fn store_snapshot_blobs(
    data_root: &std::path::Path,
    workspace_root: &str,
    workflow_id: &str,
    files: &std::collections::BTreeMap<String, Vec<u8>>,
) -> Result<(String, std::collections::BTreeMap<String, String>), String> {
    core::store_snapshot_blobs(data_root, workspace_root, workflow_id, files)
}
pub(crate) fn read_snapshot_blob(repo_path: &str, oid: &str) -> Result<Vec<u8>, String> {
    core::read_snapshot_blob(repo_path, oid)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRequest {
    workspace_root: String,
    session_id: String,
    message_id: String,
    session: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteRequest {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteWorkspaceRequest {
    workspace_root: String,
    session_ids: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRequest {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    operation_id: String,
    paths: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteRequest {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    operation_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealRequest {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    session: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreRequest {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    #[serde(default)]
    allow_interrupted: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointResponse {
    checkpoint_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareResponse {
    operation_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteResponse {
    changed_files: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResponse {
    session: Value,
    restored_files: usize,
    deleted_files: usize,
    checkpoint_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootsResponse {
    sessions: Vec<Value>,
    complete: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestoresResponse {
    restores: Vec<core::PendingRestore>,
    complete: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryResponse {
    recovered_operations: usize,
    interrupted_checkpoints: Vec<core::InterruptedCheckpoint>,
    complete: bool,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RollbackEvent<'a> {
    workspace_root: &'a str,
    session_id: &'a str,
    checkpoint_id: &'a str,
    restored_files: usize,
    deleted_files: usize,
}

async fn with_history<T, F>(app: AppHandle, workspace_root: String, action: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut core::History) -> Result<T, String> + Send + 'static,
{
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        // The worker owns the guards even if its Tauri caller future is dropped.
        let _locks = (file_lock, history_lock);
        let mut history = core::History::open(&data_root, &workspace_root)?;
        action(&mut history)
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))?
}

#[tauri::command]
pub async fn session_history_delete(app: AppHandle, request: DeleteRequest) -> Result<(), String> {
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        if PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .iter()
            .any(|operation| operation.session_id == request.session_id)
        {
            return Err(
                "history_operation_unfinished: 会话还有未完成的文件操作，请等待结束后重试删除"
                    .into(),
            );
        }
        core::delete_session(&data_root, &request.session_id)?;
        if let Some(recovery) = STARTUP_RECOVERY
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .as_mut()
        {
            recovery
                .interrupted_checkpoints
                .retain(|checkpoint| checkpoint.session_id != request.session_id);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))?
}

#[tauri::command]
pub async fn session_history_preflight_workspace_delete(
    app: AppHandle,
    request: DeleteWorkspaceRequest,
) -> Result<(), String> {
    if request.workspace_root.trim().is_empty() || request.session_ids.iter().any(String::is_empty)
    {
        return Err("history_invalid_workspace".into());
    }
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        let active_operations = PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?;
        ensure_workspace_operations_idle(&active_operations, &data_root, &request.workspace_root)?;
        core::preflight_delete_workspace_data(&data_root, &request.workspace_root)?;
        core::preflight_delete_sessions(&data_root, &request.session_ids)
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))?
}

#[tauri::command]
pub async fn session_history_delete_workspace(
    app: AppHandle,
    request: DeleteWorkspaceRequest,
) -> Result<(), String> {
    if request.workspace_root.trim().is_empty() || request.session_ids.iter().any(String::is_empty)
    {
        return Err("history_invalid_workspace".into());
    }
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        let active_operations = PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?;
        ensure_workspace_operations_idle(&active_operations, &data_root, &request.workspace_root)?;
        core::preflight_delete_workspace_data(&data_root, &request.workspace_root)?;
        core::preflight_delete_sessions(&data_root, &request.session_ids)?;
        let workspace_data =
            core::workspace_history_directory(&data_root, &request.workspace_root)?;
        core::delete_workspace_data(&data_root, &request.workspace_root)?;
        if let Some(recovery) = STARTUP_RECOVERY
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .as_mut()
        {
            recovery.interrupted_checkpoints.retain(|checkpoint| {
                core::workspace_history_directory(&data_root, &checkpoint.workspace_root)
                    .map(|directory| directory != workspace_data)
                    .unwrap_or(true)
            });
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))?
}

#[tauri::command]
pub async fn session_history_checkpoint(
    app: AppHandle,
    request: CheckpointRequest,
) -> Result<CheckpointResponse, String> {
    with_history(app, request.workspace_root, move |history| {
        Ok(CheckpointResponse {
            checkpoint_id: history.checkpoint(
                &request.session_id,
                &request.message_id,
                request.session,
            )?,
        })
    })
    .await
}
#[tauri::command]
pub async fn session_history_prepare(
    app: AppHandle,
    request: PrepareRequest,
) -> Result<PrepareResponse, String> {
    with_history(app, request.workspace_root, move |history| {
        PROCESS_PREPARED.store(true, std::sync::atomic::Ordering::SeqCst);
        let workspace_root = history.workspace_root().to_owned();
        let prepared = history.prepare(
            &request.session_id,
            &request.checkpoint_id,
            &request.operation_id,
            &request.paths,
        );
        if history.operation_pending(
            &request.session_id,
            &request.checkpoint_id,
            &request.operation_id,
        ) {
            PROCESS_ACTIVE
                .lock()
                .map_err(|_| "history_recovery_state_poisoned")?
                .insert(ActiveHistoryOperation {
                    workspace_root,
                    session_id: request.session_id.clone(),
                    checkpoint_id: request.checkpoint_id.clone(),
                    operation_id: request.operation_id.clone(),
                });
        }
        prepared?;
        Ok(PrepareResponse {
            operation_id: request.operation_id,
        })
    })
    .await
}
#[tauri::command]
pub async fn session_history_complete(
    app: AppHandle,
    request: CompleteRequest,
) -> Result<CompleteResponse, String> {
    with_history(app, request.workspace_root, move |history| {
        let workspace_root = history.workspace_root().to_owned();
        let changed_files = history.complete(
            &request.session_id,
            &request.checkpoint_id,
            &request.operation_id,
        )?;
        PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .remove(&ActiveHistoryOperation {
                workspace_root,
                session_id: request.session_id,
                checkpoint_id: request.checkpoint_id,
                operation_id: request.operation_id,
            });
        Ok(CompleteResponse { changed_files })
    })
    .await
}
#[tauri::command]
pub async fn session_history_seal(app: AppHandle, request: SealRequest) -> Result<(), String> {
    with_history(app, request.workspace_root, move |history| {
        history.seal(&request.session_id, &request.checkpoint_id, request.session)
    })
    .await
}
#[tauri::command]
pub async fn session_history_cancel_operation(
    app: AppHandle,
    request: CompleteRequest,
) -> Result<CompleteResponse, String> {
    with_history(app, request.workspace_root, move |history| {
        let workspace_root = history.workspace_root().to_owned();
        let changed_files = history.cancel_operation(
            &request.session_id,
            &request.checkpoint_id,
            &request.operation_id,
        )?;
        PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .remove(&ActiveHistoryOperation {
                workspace_root,
                session_id: request.session_id,
                checkpoint_id: request.checkpoint_id,
                operation_id: request.operation_id,
            });
        Ok(CompleteResponse { changed_files })
    })
    .await
}
#[tauri::command]
pub async fn session_history_restore(
    app: AppHandle,
    request: RestoreRequest,
) -> Result<RestoreResponse, String> {
    let workspace_root = request.workspace_root.clone();
    let session_id = request.session_id.clone();
    let restored = with_history(app.clone(), request.workspace_root, move |history| {
        history.restore_with_confirmation(
            &request.session_id,
            &request.checkpoint_id,
            request.allow_interrupted,
        )
    })
    .await?;
    if restored.newly_applied {
        let _ = app.emit(
            "session-history-rollback",
            RollbackEvent {
                workspace_root: &workspace_root,
                session_id: &session_id,
                checkpoint_id: &restored.checkpoint_id,
                restored_files: restored.restored_files,
                deleted_files: restored.deleted_files,
            },
        );
    }
    Ok(RestoreResponse {
        session: restored.session,
        restored_files: restored.restored_files,
        deleted_files: restored.deleted_files,
        checkpoint_id: restored.checkpoint_id,
    })
}
#[tauri::command]
pub async fn session_history_roots(app: AppHandle) -> Result<RootsResponse, String> {
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        let (sessions, complete) = core::roots(&data_root);
        RootsResponse { sessions, complete }
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))
}

#[tauri::command]
pub async fn session_history_pending_restores(
    app: AppHandle,
) -> Result<PendingRestoresResponse, String> {
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        let (restores, complete) = core::pending_restores(&data_root);
        PendingRestoresResponse { restores, complete }
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))
}

#[tauri::command]
pub async fn session_history_ack_restore(
    app: AppHandle,
    request: RestoreRequest,
) -> Result<(), String> {
    with_history(app, request.workspace_root, move |history| {
        history.ack_restore(&request.session_id, &request.checkpoint_id)
    })
    .await
}

#[cfg(test)]
mod active_operation_tests {
    use super::*;
    use std::{collections::BTreeSet, fs};

    #[test]
    fn workspace_delete_checks_active_history_by_root_even_when_session_ids_are_missing() {
        let temporary = std::env::temp_dir().join(format!(
            "eaicoding-active-history-delete-{}-{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let workspace = temporary.join("workspace");
        let data_root = temporary.join("app-local");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&data_root).unwrap();

        let history_directory =
            core::workspace_history_directory(&data_root, &workspace.to_string_lossy()).unwrap();
        fs::create_dir_all(&history_directory).unwrap();
        let recovery_record = history_directory.join("recovery-record");
        fs::write(&recovery_record, b"pending operation").unwrap();

        let active_operations = BTreeSet::from([ActiveHistoryOperation {
            workspace_root: workspace.to_string_lossy().into_owned(),
            session_id: "active-session".into(),
            checkpoint_id: "checkpoint".into(),
            operation_id: "operation".into(),
        }]);
        let request_session_ids: Vec<String> = Vec::new();
        assert!(!request_session_ids.iter().any(|id| id == "active-session"));

        let workspace_alias = workspace.join(".").to_string_lossy().into_owned();
        let result =
            ensure_workspace_operations_idle(&active_operations, &data_root, &workspace_alias)
                .and_then(|()| core::delete_workspace_data(&data_root, &workspace_alias));

        assert!(result.unwrap_err().contains("history_operation_unfinished"));
        assert!(recovery_record.is_file());
        let _ = fs::remove_dir_all(temporary);
    }
}

#[tauri::command]
pub async fn session_history_recover_pending(app: AppHandle) -> Result<RecoveryResponse, String> {
    let file_lock = crate::local_files::FILE_WRITE_LOCK.lock().await;
    let history_lock = HISTORY_LOCK.lock().await;
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("history_data_directory_failed: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let _locks = (file_lock, history_lock);
        let mut cached = STARTUP_RECOVERY
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?;
        if !PROCESS_ACTIVE
            .lock()
            .map_err(|_| "history_recovery_state_poisoned")?
            .is_empty()
        {
            return Ok(RecoveryResponse {
                recovered_operations: 0,
                interrupted_checkpoints: cached
                    .as_ref()
                    .map(|r| r.interrupted_checkpoints.clone())
                    .unwrap_or_default(),
                complete: false,
            });
        }
        let result = if let Some(result) = cached.as_ref() {
            result.clone()
        } else {
            if PROCESS_PREPARED.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(RecoveryResponse {
                    recovered_operations: 0,
                    interrupted_checkpoints: Vec::new(),
                    complete: false,
                });
            }
            let result = core::recover_pending_operations(&data_root);
            if result.complete {
                *cached = Some(result.clone());
            }
            result
        };
        Ok(RecoveryResponse {
            recovered_operations: result.recovered_operations,
            interrupted_checkpoints: result.interrupted_checkpoints,
            complete: result.complete,
        })
    })
    .await
    .map_err(|e| format!("history_worker_failed: {e}"))?
}
