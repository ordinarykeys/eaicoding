use crate::local_files::{atomic_write_bytes_checked_with_limit, FILE_WRITE_LOCK};
use crate::window_xml::{self, Operation, Selector};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const MAX_WINDOW_BYTES: u64 = 32 * 1024 * 1024;

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn window_path(raw: &str) -> Result<PathBuf, String> {
    let path = crate::batch_edit::normalize_batch_edit_path(raw)?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xml"))
    {
        return Err("window_xml_path_required: 请选择窗口 XML 文件".into());
    }
    Ok(path)
}

fn read_window(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path).map_err(|error| format!("window_xml_read:{error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_WINDOW_BYTES {
        return Err("window_xml_size_limit: 窗口 XML 必须是 32 MiB 以内的普通文件".into());
    }
    let bytes = std::fs::read(path).map_err(|error| format!("window_xml_read:{error}"))?;
    if bytes.len() as u64 > MAX_WINDOW_BYTES {
        return Err("window_xml_size_limit".into());
    }
    Ok(bytes)
}

fn inspect_window(
    file_path: String,
    selector: Option<Selector>,
    offset: usize,
    limit: usize,
) -> Result<Value, String> {
    let path = window_path(&file_path)?;
    let bytes = read_window(&path)?;
    let controls = window_xml::inspect(&bytes, selector.as_ref(), offset, limit)?;
    Ok(json!({
        "path":path.to_string_lossy(), "code_hash":hash(&bytes),
        "bytes":bytes.len(), "encoding":"UTF-8", "controls":controls
    }))
}

#[derive(Debug, Serialize)]
pub struct WindowEditResult {
    path: String,
    changed: bool,
    dry_run: bool,
    before_hash: String,
    code_hash: String,
    after_hash: String,
    bytes: usize,
    changes: Value,
    source_change: Option<crate::local_files::SourceChange>,
    file_change: Option<Value>,
}

fn edit_window_with_hook(
    file_path: &str,
    expected_hash: &str,
    operations: &[Operation],
    dry_run: bool,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<WindowEditResult, String> {
    if expected_hash.len() != 64 || !expected_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("expected_hash_required: 请先 read_window_controls 获取 code_hash".into());
    }
    let path = window_path(file_path)?;
    let source = read_window(&path)?;
    let before_hash = hash(&source);
    if !before_hash.eq_ignore_ascii_case(expected_hash) {
        return Err("conflict: 窗口 XML 已变化，请重新读取控件后再编辑".into());
    }
    let outcome = window_xml::edit(&source, operations)?;
    let after_hash = hash(&outcome.bytes);
    let changed = source != outcome.bytes;
    if changed && !dry_run {
        atomic_write_bytes_checked_with_limit(
            &path,
            &outcome.bytes,
            Some(&before_hash),
            MAX_WINDOW_BYTES,
            "window_xml_size_limit",
            || {
                before_commit()?;
                if window_path(file_path)? != path {
                    return Err("conflict: 窗口文件路径已变化".into());
                }
                Ok(())
            },
        )?;
    }
    let label = path.to_string_lossy().into_owned();
    let file_change = (changed && !dry_run).then(|| {
        json!({
            "path":label, "change_kind":"modified", "before_hash":before_hash,
            "after_hash":after_hash
        })
    });
    Ok(WindowEditResult {
        path: label,
        changed,
        dry_run,
        code_hash: if dry_run {
            before_hash.clone()
        } else {
            after_hash.clone()
        },
        before_hash,
        after_hash,
        bytes: outcome.bytes.len(),
        changes: outcome.changes,
        // Whole XML texts may contain megabytes of private image data. History captures
        // the exact bytes separately; model output receives only this file receipt.
        source_change: None,
        file_change,
    })
}

#[tauri::command]
pub async fn read_window_controls_for_agent(
    file_path: String,
    selector: Option<Selector>,
    offset: Option<usize>,
    limit: Option<usize>,
    agent_permission: Option<Value>,
) -> Result<Value, String> {
    if let Some(permission) = agent_permission {
        // Dispatch deferred the canonicalizing check to here; await it before the
        // blocking read. Nested selectors are rebuilt from the typed form, which
        // serializes absent optionals as null, so those nulls are dropped again.
        crate::session_permissions::check_invoke_deferred(
            "read_window_controls_for_agent",
            json!({
                "agentPermission": permission,
                "filePath": file_path,
                "selector": crate::session_permissions::json_without_nulls(&selector)?,
                "offset": offset,
                "limit": limit,
            }),
        )
        .await?;
    }
    tokio::task::spawn_blocking(move || {
        inspect_window(
            file_path,
            selector,
            offset.unwrap_or(0),
            limit.unwrap_or(100),
        )
    })
    .await
    .map_err(|error| format!("window_xml_task:{error}"))?
}

#[tauri::command]
pub async fn edit_window_controls_for_agent(
    file_path: String,
    expected_hash: String,
    operations: Vec<Operation>,
    dry_run: Option<bool>,
    agent_permission: Option<Value>,
) -> Result<WindowEditResult, String> {
    if let Some(permission) = agent_permission {
        // Dispatch deferred the canonicalizing check to here; await it before the
        // write lock and before any staging. Operation anchors serialize absent
        // optionals as null, so they are dropped to match the approved plan.
        crate::session_permissions::check_invoke_deferred(
            "edit_window_controls_for_agent",
            json!({
                "agentPermission": permission,
                "filePath": file_path,
                "expectedHash": expected_hash,
                "operations": crate::session_permissions::json_without_nulls(&operations)?,
                "dryRun": dry_run,
            }),
        )
        .await?;
    }
    // Keep staging, hash recheck and cleanup under the existing write lock even
    // if the caller is cancelled after dispatch. History awaits protected commits.
    let write_lock = std::sync::Arc::new(FILE_WRITE_LOCK.lock().await);
    tokio::task::spawn_blocking(move || {
        let _lock = write_lock;
        edit_window_with_hook(
            &file_path,
            &expected_hash,
            &operations,
            dry_run.unwrap_or(false),
            || Ok(()),
        )
    })
    .await
    .map_err(|error| format!("window_xml_task:{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let directory = std::env::temp_dir().join(format!(
                "eaicoding-window-edit-{:016x}",
                rand::random::<u64>()
            ));
            std::fs::create_dir(&directory).unwrap();
            Self(directory)
        }
        fn path(&self) -> PathBuf {
            self.0.join("window.xml")
        }
        fn write(&self, source: &str) -> String {
            std::fs::write(self.path(), source).unwrap();
            hash(source.as_bytes())
        }
        fn operations() -> Vec<Operation> {
            serde_json::from_value(json!([{"op":"delete","target":{"name":"B"}}])).unwrap()
        }
        fn edit(&self, expected: &str, dry_run: bool) -> Result<WindowEditResult, String> {
            edit_window_with_hook(
                self.path().to_str().unwrap(),
                expected,
                &Self::operations(),
                dry_run,
                || Ok(()),
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn open_scope(tool: &str, arguments: Value, read_only: bool) -> (String, Value) {
        let scope = format!("agent-tool-permission-{:016x}", rand::random::<u64>());
        crate::session_permissions::prepare_runtime(&json!({
            "operation":"scope.open","scopeId":scope,"workspaceRoot":std::env::temp_dir(),
            "permissionMode":"workspace-write"
        }))
        .unwrap();
        crate::session_permissions::prepare_runtime(&json!({
            "operation":"scope.call.open","scopeId":scope,"callId":"call","toolName":tool,
            "arguments":arguments,"readOnly":read_only,"unconfined":false,"paths":[]
        }))
        .unwrap();
        (scope.clone(), json!({"scopeId":scope,"callId":"call"}))
    }

    fn close_scope(scope: &str) {
        let _ = crate::session_permissions::prepare_runtime(
            &json!({"operation":"scope.close","scopeId":scope}),
        );
    }

    #[test]
    fn deferred_read_permission_rebuilds_the_selector_without_null_fields() {
        let fixture = Fixture::new();
        let source = r#"<窗口 名称="W"><按钮Ex 名称="B"/><标签Ex 名称="L"/></窗口>"#;
        fixture.write(source);
        // The approved selector only carries a name; the rebuilt payload must not
        // add a null native_id or the plan comparison would reject every read.
        let (scope, permission) = open_scope(
            "read_window_controls",
            json!({"path":fixture.path(),"selector":{"name":"B"}}),
            true,
        );
        let selector: Selector = serde_json::from_value(json!({"name":"B"})).unwrap();
        let read = tauri::async_runtime::block_on(read_window_controls_for_agent(
            fixture.path().to_string_lossy().to_string(),
            Some(selector),
            Some(0),
            Some(100),
            Some(permission.clone()),
        ))
        .unwrap();
        assert!(read["controls"]["nodes"].is_array());
        let other: Selector = serde_json::from_value(json!({"name":"other"})).unwrap();
        let denied = tauri::async_runtime::block_on(read_window_controls_for_agent(
            fixture.path().to_string_lossy().to_string(),
            Some(other),
            Some(0),
            Some(100),
            Some(permission),
        ))
        .unwrap_err();
        assert_eq!(denied, "窗口读取参数与调用许可不匹配");
        close_scope(&scope);
    }

    #[test]
    fn deferred_edit_permission_rebuilds_operation_anchors() {
        let fixture = Fixture::new();
        let source = r#"<窗口 名称="W"><按钮Ex 名称="B"/><标签Ex 名称="L"/></窗口>"#;
        let before = fixture.write(source);
        // The approved plan is the null-free shape the UI sends; the command
        // deserializes it into typed operations and must rebuild that same shape.
        let approved = json!([{"op":"delete","target":{"name":"B"}}]);
        let operations = Fixture::operations();
        let (scope, permission) = open_scope(
            "preview_window_control_edit",
            json!({"path":fixture.path(),"expected_hash":before,"operations":approved}),
            true,
        );
        let preview = tauri::async_runtime::block_on(edit_window_controls_for_agent(
            fixture.path().to_string_lossy().to_string(),
            before.clone(),
            operations,
            Some(true),
            Some(permission.clone()),
        ))
        .unwrap();
        assert!(preview.dry_run && preview.changed);
        assert_eq!(std::fs::read(fixture.path()).unwrap(), source.as_bytes());
        let changed: Vec<Operation> =
            serde_json::from_value(json!([{"op":"delete","target":{"name":"L"}}])).unwrap();
        let denied = tauri::async_runtime::block_on(edit_window_controls_for_agent(
            fixture.path().to_string_lossy().to_string(),
            before,
            changed,
            Some(true),
            Some(permission),
        ))
        .unwrap_err();
        assert_eq!(denied, "窗口编辑参数与调用许可不匹配");
        close_scope(&scope);
    }

    #[test]
    fn preview_does_not_write_and_commit_returns_no_private_xml() {
        let fixture = Fixture::new();
        let source = format!(
            r#"<窗口 名称="W"><按钮Ex 名称="B" 扩展属性数据="{}"/><标签Ex 名称="L"/></窗口>"#,
            "A".repeat(90_000)
        );
        let before = fixture.write(&source);
        let preview = fixture.edit(&before, true).unwrap();
        assert!(preview.changed && preview.dry_run);
        assert_eq!(preview.code_hash, before);
        assert_ne!(preview.after_hash, before);
        assert!(preview.file_change.is_none());
        assert_eq!(std::fs::read(fixture.path()).unwrap(), source.as_bytes());
        let committed = fixture.edit(&before, false).unwrap();
        assert!(committed.changed && !committed.dry_run);
        assert!(committed.file_change.is_some());
        assert_eq!(committed.after_hash, preview.after_hash);
        assert_eq!(
            committed.code_hash,
            hash(&std::fs::read(fixture.path()).unwrap())
        );
        let output = serde_json::to_string(&committed).unwrap();
        assert!(output.len() < 12_000 && !output.contains(&"A".repeat(128)));
        assert!(std::fs::read_to_string(fixture.path())
            .unwrap()
            .contains(r#"名称="L""#));
        assert!(!fixture.edit(&before, false).unwrap_err().is_empty());
    }

    #[test]
    fn conflict_at_commit_preserves_external_edit_and_cleans_stage() {
        let fixture = Fixture::new();
        let before = fixture.write(r#"<窗口 名称="W"><按钮Ex 名称="B"/></窗口>"#);
        let external = r#"<窗口 名称="outside"/>"#;
        let result = edit_window_with_hook(
            fixture.path().to_str().unwrap(),
            &before,
            &Fixture::operations(),
            false,
            || std::fs::write(fixture.path(), external).map_err(|error| error.to_string()),
        );
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(fixture.path()).unwrap(), external);
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn invalid_later_operation_leaves_file_and_directory_unchanged() {
        let fixture = Fixture::new();
        let original = r#"<窗口 名称="W"><按钮Ex 名称="B"/></窗口>"#;
        let before = fixture.write(original);
        let operations: Vec<Operation> = serde_json::from_value(json!([
            {"op":"delete","target":{"name":"B"}},
            {"op":"delete","target":{"name":"missing"}}
        ]))
        .unwrap();
        assert!(edit_window_with_hook(
            fixture.path().to_str().unwrap(),
            &before,
            &operations,
            false,
            || Ok(())
        )
        .is_err());
        assert_eq!(std::fs::read(fixture.path()).unwrap(), original.as_bytes());
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn inspection_reports_full_file_hash_but_rejects_unsafe_paths() {
        let fixture = Fixture::new();
        let before = fixture.write(r#"<窗口 名称="W"><按钮Ex 名称="B"/></窗口>"#);
        let read =
            inspect_window(fixture.path().to_string_lossy().into_owned(), None, 0, 1).unwrap();
        assert_eq!(read["code_hash"], before);
        assert!(window_path("relative.xml").is_err());
        assert!(window_path(fixture.0.join("other.e").to_str().unwrap()).is_err());
        let protected = fixture.0.join(".eagent");
        std::fs::create_dir(&protected).unwrap();
        let file = protected.join("window.xml");
        std::fs::write(&file, r#"<窗口 名称="W"/>"#).unwrap();
        assert!(window_path(file.to_str().unwrap()).is_err());
    }

    #[test]
    #[ignore = "read-only validation against the user-confirmed Miracles engineering fixture"]
    fn real_form_matches_the_validated_deletion_without_writing() {
        let source = std::env::var("EAICODING_WINDOW_XML_SOURCE").expect("source XML required");
        let expected =
            std::env::var("EAICODING_WINDOW_XML_EXPECTED").expect("expected XML required");
        let before = std::fs::read(source).unwrap();
        let operations: Vec<Operation> =
            serde_json::from_value(json!([{"op":"delete","target":{"name":"模块_联机取物"}}]))
                .unwrap();
        let outcome = window_xml::edit(&before, &operations).unwrap();
        assert_eq!(outcome.bytes, std::fs::read(expected).unwrap());
    }
}
