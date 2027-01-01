use super::*;

struct Deletion {
    history: History,
    marker: PathBuf,
    target_refs: BTreeSet<String>,
    transaction_refs: Vec<(String, String)>,
    has_checkpoints: bool,
}

impl Deletion {
    fn apply(mut self, session_id: &str) -> Result<()> {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.marker)
        {
            Ok(file) => file
                .sync_all()
                .map_err(|e| error("history_delete_journal_failed", e))?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(error("history_delete_journal_failed", e)),
        }
        if self.has_checkpoints {
            self.history
                .state
                .checkpoints
                .retain(|checkpoint| checkpoint.session_id != session_id);
            // Old parents and transaction refs contain complete historical metadata for all Sessions.
            let commit = self.history.commit_state(false)?;
            let head = self.history.head.as_deref().ok_or("history_missing_head")?;
            let mut updates = format!("start\nupdate {STATE_REF} {commit} {head}\n");
            for (reference, previous) in &self.transaction_refs {
                if self.target_refs.contains(reference) {
                    updates.push_str(&format!("delete {reference} {previous}\n"));
                } else {
                    updates.push_str(&format!("update {reference} {commit} {previous}\n"));
                }
            }
            updates.push_str("prepare\ncommit\n");
            self.history
                .git
                .run(&["update-ref", "--stdin"], Some(updates.as_bytes()))?;
        }
        // The caller holds the native file/history locks, including against project snapshot publication.
        self.history.git.run(
            &[
                "reflog",
                "expire",
                "--expire=now",
                "--expire-unreachable=now",
                "--all",
            ],
            None,
        )?;
        self.history.git.run(
            &["-c", "gc.autoDetach=false", "gc", "--prune=now", "--quiet"],
            None,
        )?;
        fs::remove_file(&self.marker).map_err(|e| error("history_delete_journal_failed", e))?;
        Ok(())
    }
}

/// Preflight every workspace before removing any checkpoint; pending GC markers make a partial deletion retryable.
fn plan_session_deletion(data_root: &Path, session_id: &str) -> Result<Vec<Deletion>> {
    if session_id.is_empty() {
        return Err("history_invalid_session: 删除历史需要会话标识".into());
    }
    let root = canonical_target(&data_root.join("history"))?;
    let directories = match fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(error(
                "history_delete_scan_failed: 历史目录读取失败，请重试删除",
                e,
            ))
        }
    };
    let mut paths = directories
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| {
            error(
                "history_delete_scan_failed: 历史目录读取失败，请重试删除",
                e,
            )
        })?;
    paths.sort();
    let mut deletions = Vec::new();
    for path in paths {
        let directory = canonical_target(&path)?;
        let key = directory
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("history_invalid_repository")?;
        if key.len() != 64
            || !key.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !directory.is_dir()
        {
            return Err(
                "history_delete_scan_failed: 历史仓库目录无效，请检查应用数据后重试删除".into(),
            );
        }
        let git = Git {
            repo: canonical_target(&directory.join("repo.git"))?,
        };
        let bare = git.run(&["rev-parse", "--is-bare-repository"], None)?;
        if !bare.starts_with(b"true") {
            return Err("history_repository_not_bare".into());
        }
        let marker = canonical_target(
            &directory.join(format!(".delete-{}.pending", digest(session_id.as_bytes()))),
        )?;
        let pending_gc = match fs::symlink_metadata(&marker) {
            Ok(metadata) if metadata.is_file() && !is_link(&metadata) => true,
            Ok(_) => return Err("history_delete_journal_invalid".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(error("history_delete_journal_failed", e)),
        };
        let head = match git.current_ref()? {
            Some(head) => head,
            None if !pending_gc => continue,
            None => return Err("history_delete_journal_invalid".into()),
        };
        let state: State = serde_json::from_slice(&git.blob(&format!("{head}:metadata.json"))?)
            .map_err(|e| error("history_metadata_corrupt", e))?;
        let workspace_key = if cfg!(windows) {
            state.workspace_root.to_lowercase()
        } else {
            state.workspace_root.clone()
        };
        if state.schema != SCHEMA || digest(workspace_key.as_bytes()) != key {
            return Err("history_repository_identity_mismatch".into());
        }
        let has_checkpoints = state
            .checkpoints
            .iter()
            .any(|checkpoint| checkpoint.session_id == session_id);
        if !has_checkpoints && !pending_gc {
            continue;
        }
        if state.restore.is_some()
            || state
                .checkpoints
                .iter()
                .flat_map(|checkpoint| &checkpoint.operations)
                .any(|operation| operation.after.is_none())
        {
            return Err("history_operation_unfinished: 历史仓库还有未完成的文件操作或回退，请等待恢复完成后重试删除".into());
        }
        let target_refs = state
            .checkpoints
            .iter()
            .filter(|checkpoint| checkpoint.session_id == session_id)
            .flat_map(|checkpoint| &checkpoint.operations)
            .map(|operation| {
                format!(
                    "refs/eaicoding/transactions/{}",
                    digest(operation.id.as_bytes())
                )
            })
            .collect();
        let references = git.run(
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                "refs/eaicoding/transactions/",
            ],
            None,
        )?;
        let references =
            std::str::from_utf8(&references).map_err(|_| "history_invalid_reference")?;
        let transaction_refs = references
            .lines()
            .map(|line| {
                let (reference, oid) = line.split_once(' ').ok_or("history_invalid_reference")?;
                Ok((reference.to_owned(), oid.to_owned()))
            })
            .collect::<Result<Vec<_>>>()?;
        deletions.push(Deletion {
            history: History {
                git,
                state,
                head: Some(head),
            },
            marker,
            target_refs,
            transaction_refs,
            has_checkpoints,
        });
    }
    Ok(deletions)
}

pub(super) fn preflight_delete_session(data_root: &Path, session_id: &str) -> Result<()> {
    plan_session_deletion(data_root, session_id).map(|_| ())
}

pub(super) fn delete_session(data_root: &Path, session_id: &str) -> Result<()> {
    for deletion in plan_session_deletion(data_root, session_id)? {
        deletion.apply(session_id).map_err(|e| {
            error(
                "history_delete_incomplete: 会话历史尚未全部清理，请重试删除",
                e,
            )
        })?;
    }
    Ok(())
}
