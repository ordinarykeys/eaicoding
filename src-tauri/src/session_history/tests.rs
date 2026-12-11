use super::*;
use serde_json::json;

#[test]
fn restore_commit_rechecks_existing_file_after_staging_without_clobbering_external_edit() {
    let f = Fixture::new();
    let path = canonical_target(&f.write("source", b"expected")).unwrap();
    let h = f.open();
    let expected = h.read_blob(&path).unwrap().unwrap();
    let desired = Blob {
        oid: h.git.hash(b"restored").unwrap(),
        bytes: 8,
        executable: false,
    };
    let result = h.write_path_checked(&path, Some(&desired), Some(&expected), || {
        fs::write(&path, b"external during stage").unwrap();
        Ok(())
    });
    assert!(result.unwrap_err().contains("history_conflict"));
    assert_eq!(fs::read(&path).unwrap(), b"external during stage");
    assert!(!fs::read_dir(&f.workspace).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".eaicoding-restore-")));
}

#[test]
fn restore_create_and_delete_recheck_expected_without_clobbering_concurrent_creator() {
    let f = Fixture::new();
    let h = f.open();
    let path = canonical_target(&f.workspace.join("new")).unwrap();
    let desired = Blob {
        oid: h.git.hash(b"restored").unwrap(),
        bytes: 8,
        executable: false,
    };
    let created = h.write_path_checked(&path, Some(&desired), None, || {
        fs::write(&path, b"external creator").unwrap();
        Ok(())
    });
    assert!(created.unwrap_err().contains("history_conflict"));
    assert_eq!(fs::read(&path).unwrap(), b"external creator");
    let expected = h.read_blob(&path).unwrap().unwrap();
    let deleted = h.write_path_checked(&path, None, Some(&expected), || {
        fs::write(&path, b"external before delete").unwrap();
        Ok(())
    });
    assert!(deleted.unwrap_err().contains("history_conflict"));
    assert_eq!(fs::read(&path).unwrap(), b"external before delete");
    assert!(!fs::read_dir(&f.workspace).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".eaicoding-restore-")));
    let absent = canonical_target(&f.workspace.join("absent")).unwrap();
    h.write_path_checked(&absent, Some(&desired), None, || Ok(()))
        .unwrap();
    assert_eq!(fs::read(absent).unwrap(), b"restored");
}

#[test]
fn cancel_proven_unwritten_operation_never_captures_or_reverts_external_changes() {
    let f = Fixture::new();
    let path = f.write("a", b"before");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "conflicted-write", &f.scope("a"))
        .unwrap();
    fs::write(&path, b"external conflict").unwrap();
    assert_eq!(h.cancel_operation("s", &cp, "conflicted-write").unwrap(), 0);
    assert_eq!(h.cancel_operation("s", &cp, "conflicted-write").unwrap(), 0);
    assert!(!h.operation_pending("s", &cp, "conflicted-write"));
    h.prepare("s", &cp, "next", &f.scope("a")).unwrap();
    fs::write(&path, b"agent change").unwrap();
    h.complete("s", &cp, "next").unwrap();
    assert!(h
        .cancel_operation("s", &cp, "next")
        .unwrap_err()
        .contains("already_completed"));
    let result = h.restore("s", &cp).unwrap();
    assert_eq!(result.restored_files, 1);
    assert_eq!(fs::read(path).unwrap(), b"external conflict");
}

#[test]
fn startup_recovery_marks_interrupted_and_requires_confirmation_plus_current_cas() {
    let f = Fixture::new();
    let path = f.write("source", b"before");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "crashed", &f.scope("source")).unwrap();
    fs::write(&path, b"at restart").unwrap();
    drop(h);
    let mut reopened = f.open();
    assert!(reopened.operation_pending("s", &cp, "crashed"));
    assert!(reopened
        .restore("s", &cp)
        .unwrap_err()
        .contains("unfinished"));
    drop(reopened);
    let recovered = recover_pending_operations(&f.data);
    assert!(recovered.complete);
    assert_eq!(recovered.recovered_operations, 1);
    assert_eq!(recovered.interrupted_checkpoints.len(), 1);
    let again = recover_pending_operations(&f.data);
    assert_eq!(again.recovered_operations, 0);
    assert_eq!(again.interrupted_checkpoints.len(), 1);
    let mut h = f.open();
    assert!(!h.operation_pending("s", &cp, "crashed"));
    assert!(h
        .restore("s", &cp)
        .unwrap_err()
        .contains("interrupted_confirmation_required"));
    fs::write(&path, b"external later").unwrap();
    assert!(h
        .restore_with_confirmation("s", &cp, true)
        .unwrap_err()
        .contains("history_conflict"));
    assert_eq!(fs::read(&path).unwrap(), b"external later");
    fs::write(&path, b"at restart").unwrap();
    h.restore_with_confirmation("s", &cp, true).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"before");
    assert!(recover_pending_operations(&f.data)
        .interrupted_checkpoints
        .is_empty());
}

#[test]
fn earlier_target_requires_confirmation_for_a_later_interrupted_checkpoint() {
    let f = Fixture::new();
    let path = f.write("a", b"zero");
    let mut h = f.open();
    let first = checkpoint(&mut h, "s", "one");
    h.prepare("s", &first, "one", &f.scope("a")).unwrap();
    fs::write(&path, b"one").unwrap();
    h.complete("s", &first, "one").unwrap();
    let second = checkpoint(&mut h, "s", "two");
    h.prepare("s", &second, "two", &f.scope("a")).unwrap();
    fs::write(&path, b"two").unwrap();
    drop(h);
    assert!(recover_pending_operations(&f.data).complete);
    let mut h = f.open();
    assert!(h
        .restore("s", &first)
        .unwrap_err()
        .contains("interrupted_confirmation_required"));
    assert_eq!(fs::read(&path).unwrap(), b"two");
    h.restore_with_confirmation("s", &first, true).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"zero");
}

#[test]
fn failed_pending_scan_keeps_before_pinned_and_can_retry_without_reexecuting_tool() {
    let f = Fixture::new();
    let path = f.write("source", b"original");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "pending", &f.scope("")).unwrap();
    let before = h.state.checkpoints[0].operations[0].before.clone();
    drop(h);
    let oversized = File::create(f.workspace.join("oversized")).unwrap();
    oversized.set_len(MAX_FILE_BYTES + 1).unwrap();
    drop(oversized);
    assert!(!recover_pending_operations(&f.data).complete);
    let h = f.open();
    assert!(h.operation_pending("s", &cp, "pending"));
    assert_eq!(
        h.git
            .blob(&before.files.values().next().unwrap().oid)
            .unwrap(),
        b"original"
    );
    drop(h);
    fs::remove_file(f.workspace.join("oversized")).unwrap();
    fs::write(&path, b"interrupted change").unwrap();
    let recovered = recover_pending_operations(&f.data);
    assert!(recovered.complete);
    assert_eq!(recovered.recovered_operations, 1);
    let mut h = f.open();
    let next = checkpoint(&mut h, "other", "next");
    h.prepare("other", &next, "new", &f.scope("source"))
        .unwrap();
    h.complete("other", &next, "new").unwrap();
}

#[test]
fn workflow_helpers_pin_raw_blobs_without_workspace_copies_or_session_side_effects() {
    let f = Fixture::new();
    let repo = snapshot_repository_path(&f.data, f.workspace.to_str().unwrap()).unwrap();
    assert!(!Path::new(&repo).exists());
    let mut files = BTreeMap::new();
    files.insert("source.e".into(), vec![0xff, 0, 13, 10]);
    files.insert("new/nested.e".into(), b"nested".to_vec());
    let stored =
        store_snapshot_blobs(&f.data, f.workspace.to_str().unwrap(), "workflow", &files).unwrap();
    assert_eq!(stored.0, repo);
    assert_eq!(stored.1.len(), 2);
    assert!(!f.workspace.join("source.e").exists());
    assert_eq!(
        store_snapshot_blobs(&f.data, f.workspace.to_str().unwrap(), "workflow", &files).unwrap(),
        stored
    );
    let git = Git {
        repo: PathBuf::from(&repo),
    };
    assert!(git.current_ref().unwrap().is_none());
    git.run(&["gc", "--prune=now", "--quiet"], None).unwrap();
    for (path, oid) in &stored.1 {
        assert_eq!(read_snapshot_blob(&repo, oid).unwrap(), files[path]);
    }
    files.insert("source.e".into(), b"changed".to_vec());
    assert!(
        store_snapshot_blobs(&f.data, f.workspace.to_str().unwrap(), "workflow", &files)
            .unwrap_err()
            .contains("snapshot_id_in_use")
    );
    assert!(read_snapshot_blob(&repo, "--filters")
        .unwrap_err()
        .contains("invalid_oid"));
    assert!(read_snapshot_blob(
        f.workspace.to_str().unwrap(),
        stored.1.values().next().unwrap()
    )
    .unwrap_err()
    .contains("invalid_repository"));
}

#[cfg(windows)]
#[test]
fn windows_git_arguments_normalize_drive_and_unc_without_changing_native_paths() {
    assert_eq!(
        git_path_argument(Path::new("\\\\?\\D:\\workspace\\repo.git")),
        OsString::from("D:/workspace/repo.git")
    );
    assert_eq!(
        git_path_argument(Path::new("\\\\?\\UNC\\server\\share\\repo.git")),
        OsString::from("//server/share/repo.git")
    );
    assert_eq!(
        git_path_argument(Path::new("D:\\workspace\\repo.git")),
        OsString::from("D:/workspace/repo.git")
    );
}

#[test]
fn restore_receipt_survives_restart_and_ack_prevents_stale_replay() {
    let f = Fixture::new();
    let path = f.write("a", b"original");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("a")).unwrap();
    fs::write(&path, b"agent").unwrap();
    h.complete("s", &cp, "op").unwrap();
    let restored = h.restore("s", &cp).unwrap();
    assert_eq!(restored.session["messages"][0]["id"], "prior");
    drop(h);
    let (pending, complete) = pending_restores(&f.data);
    assert!(complete);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].checkpoint_id, cp);
    assert_eq!(pending[0].session_id, "s");
    let mut reopened = f.open();
    assert!(reopened
        .checkpoint("s", "next", json!({"id":"s"}))
        .unwrap_err()
        .contains("restore_pending"));
    fs::write(&path, b"new user edit").unwrap();
    assert!(!reopened.restore("s", &cp).unwrap().newly_applied);
    assert_eq!(fs::read(&path).unwrap(), b"new user edit");
    assert!(reopened.ack_restore("other", &cp).is_err());
    reopened.ack_restore("s", &cp).unwrap();
    reopened.ack_restore("s", &cp).unwrap();
    assert!(pending_restores(&f.data).0.is_empty());
    assert!(reopened
        .restore("s", &cp)
        .unwrap_err()
        .contains("restore_acknowledged"));
    checkpoint(&mut reopened, "s", "next");
    assert_eq!(fs::read(path).unwrap(), b"new user edit");
}

#[test]
fn recovery_conflict_is_reported_without_overwriting_external_edits() {
    let f = Fixture::new();
    let a = f.write("a", b"a0");
    let b = f.write("b", b"b0");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("")).unwrap();
    fs::write(&a, b"a1").unwrap();
    fs::write(&b, b"b1").unwrap();
    h.complete("s", &cp, "op").unwrap();
    let operation = h.state.checkpoints[0].operations[0].clone();
    let original = operation.after.unwrap();
    let desired = operation.before;
    let journal = RestoreJournal {
        checkpoint_id: cp,
        paths: changed_paths(&original, &desired),
        original,
        desired,
    };
    h.state.restore = Some(journal.clone());
    h.save().unwrap();
    let first = journal.paths.first().unwrap();
    h.write_path(Path::new(first), journal.desired.files.get(first))
        .unwrap();
    fs::write(&b, b"external").unwrap();
    drop(h);
    let (_, complete) = pending_restores(&f.data);
    assert!(!complete);
    assert_eq!(fs::read(&a).unwrap(), b"a0");
    assert_eq!(fs::read(&b).unwrap(), b"external");
    assert!(History::open(&f.data, f.workspace.to_str().unwrap())
        .err()
        .unwrap()
        .contains("recovery_conflict"));
}

struct Fixture {
    root: PathBuf,
    workspace: PathBuf,
    data: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::current_dir()
            .unwrap()
            .join(".tmp")
            .join(format!("session-history-test-{}", random_id()));
        let workspace = root.join("workspace");
        let data = root.join("app-data");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&data).unwrap();
        Self {
            root,
            workspace,
            data,
        }
    }
    fn open(&self) -> History {
        History::open(&self.data, self.workspace.to_str().unwrap()).unwrap()
    }
    fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
        let path = self.workspace.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }
    fn scope(&self, relative: &str) -> Vec<String> {
        vec![self.workspace.join(relative).to_str().unwrap().into()]
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn checkpoint(h: &mut History, session: &str, message: &str) -> String {
    h.checkpoint(
        session,
        message,
        json!({"id":session, "messages":[{"id":"prior","content":"before"}]}),
    )
    .unwrap()
}

#[test]
fn preserves_binary_crlf_and_user_git_head_index_and_dirty_files() {
    let f = Fixture::new();
    let source = f.write("source.e", &[0xff, 0x81, 0, 13, 10, 13, 10]);
    f.write("dirty.txt", b"unrelated user changes");
    let status = Command::new("git")
        .arg("-C")
        .arg(&f.workspace)
        .args(["init", "--quiet", "--template="])
        .status()
        .unwrap();
    assert!(status.success());
    let user_git = Git {
        repo: f.workspace.join(".git"),
    };
    user_git.run(&["read-tree", "--empty"], None).unwrap();
    let head = fs::read(user_git.repo.join("HEAD")).unwrap();
    let index = fs::read(user_git.repo.join("index")).unwrap();
    let original = fs::read(&source).unwrap();
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("source.e")).unwrap();
    fs::write(&source, [0x82, 0, 10, 10]).unwrap();
    assert_eq!(h.complete("s", &cp, "op").unwrap(), 1);
    let result = h.restore("s", &cp).unwrap();
    assert_eq!(result.restored_files, 1);
    assert_eq!(result.deleted_files, 0);
    assert_eq!(fs::read(source).unwrap(), original);
    assert_eq!(fs::read(user_git.repo.join("HEAD")).unwrap(), head);
    assert_eq!(fs::read(user_git.repo.join("index")).unwrap(), index);
    assert_eq!(
        fs::read(f.workspace.join("dirty.txt")).unwrap(),
        b"unrelated user changes"
    );
}

#[test]
fn reverses_multiple_turns_and_repeated_calls_do_not_capture_or_restore_again() {
    let f = Fixture::new();
    let path = f.write("a.txt", b"zero");
    let mut h = f.open();
    let first = checkpoint(&mut h, "s", "m1");
    assert_eq!(
        h.checkpoint("s", "m1", json!({"ignoredRetry":true}))
            .unwrap(),
        first
    );
    h.prepare("s", &first, "one", &f.scope("a.txt")).unwrap();
    fs::write(&path, b"one").unwrap();
    assert_eq!(h.complete("s", &first, "one").unwrap(), 1);
    let second = checkpoint(&mut h, "s", "m2");
    h.prepare("s", &second, "two", &f.scope("a.txt")).unwrap();
    fs::write(&path, b"two").unwrap();
    h.complete("s", &second, "two").unwrap();
    h.prepare("s", &first, "one", &f.scope("a.txt")).unwrap();
    assert_eq!(h.complete("s", &first, "one").unwrap(), 1);
    assert!(h
        .prepare("s", &first, "one", &f.scope("other.txt"))
        .unwrap_err()
        .contains("scope_mismatch"));
    let result = h.restore("s", &first).unwrap();
    assert!(result.newly_applied);
    assert_eq!(result.restored_files, 1);
    assert_eq!(fs::read(&path).unwrap(), b"zero");
    fs::write(&path, b"later user edit").unwrap();
    let repeated = h.restore("s", &first).unwrap();
    assert!(!repeated.newly_applied);
    assert_eq!(fs::read(path).unwrap(), b"later user edit");
    assert!(h.state.checkpoints[1].rolled_back);
}

#[test]
fn conflict_preflight_leaves_all_files_unchanged() {
    let f = Fixture::new();
    let a = f.write("a", b"a0");
    let b = f.write("b", b"b0");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("")).unwrap();
    fs::write(&a, b"a1").unwrap();
    fs::write(&b, b"b1").unwrap();
    h.complete("s", &cp, "op").unwrap();
    fs::write(&a, b"external").unwrap();
    assert!(h
        .restore("s", &cp)
        .unwrap_err()
        .contains("history_conflict"));
    assert_eq!(fs::read(a).unwrap(), b"external");
    assert_eq!(fs::read(b).unwrap(), b"b1");
    assert!(h.state.restore.is_none());
}

#[test]
fn interleaved_sessions_cannot_overwrite_each_other() {
    let f = Fixture::new();
    let path = f.write("a", b"base");
    let mut h = f.open();
    let a = checkpoint(&mut h, "a", "a1");
    h.prepare("a", &a, "a-op", &f.scope("a")).unwrap();
    fs::write(&path, b"a").unwrap();
    h.complete("a", &a, "a-op").unwrap();
    let b = checkpoint(&mut h, "b", "b1");
    h.prepare("b", &b, "b-op", &f.scope("a")).unwrap();
    fs::write(&path, b"b").unwrap();
    h.complete("b", &b, "b-op").unwrap();
    assert!(h.restore("a", &a).unwrap_err().contains("history_conflict"));
    assert_eq!(fs::read(&path).unwrap(), b"b");
    h.restore("b", &b).unwrap();
    h.restore("a", &a).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"base");
}

#[test]
fn restores_deleted_and_new_files_but_keeps_exclusions_and_ignored_source() {
    let f = Fixture::new();
    f.write(".gitignore", b"ignored.e\n");
    f.write("ignored.e", &[0xff, 13, 10]);
    f.write("nested/deleted.e", b"deleted");
    let excluded = f.write("node_modules/dependency.js", b"dep0");
    let git_head = f.write(".git/HEAD", b"user-head");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("")).unwrap();
    fs::remove_file(f.workspace.join("ignored.e")).unwrap();
    fs::remove_file(f.workspace.join("nested/deleted.e")).unwrap();
    f.write("new/sub/source.e", b"new");
    fs::write(&excluded, b"dep1").unwrap();
    fs::write(&git_head, b"external-head").unwrap();
    assert_eq!(h.complete("s", &cp, "op").unwrap(), 3);
    let result = h.restore("s", &cp).unwrap();
    assert_eq!(result.restored_files, 2);
    assert_eq!(result.deleted_files, 1);
    assert_eq!(
        fs::read(f.workspace.join("ignored.e")).unwrap(),
        [0xff, 13, 10]
    );
    assert_eq!(fs::read(excluded).unwrap(), b"dep1");
    assert_eq!(fs::read(git_head).unwrap(), b"external-head");
    assert!(!f.workspace.join("new/sub/source.e").exists());
}

#[test]
fn explicitly_scoped_external_paths_are_supported_and_git_metadata_is_refused() {
    let f = Fixture::new();
    let external = f.root.join("external.e");
    fs::write(&external, b"before").unwrap();
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    let scope = vec![external.to_str().unwrap().into()];
    h.prepare("s", &cp, "external", &scope).unwrap();
    fs::write(&external, b"after").unwrap();
    h.complete("s", &cp, "external").unwrap();
    h.restore("s", &cp).unwrap();
    assert_eq!(fs::read(external).unwrap(), b"before");
    h.ack_restore("s", &cp).unwrap();
    let cp2 = checkpoint(&mut h, "s", "m2");
    assert!(h
        .prepare("s", &cp2, "git", &f.scope(".git/HEAD"))
        .unwrap_err()
        .contains("user_git_scope_forbidden"));
    assert!(h
        .prepare("s", &cp2, "traversal", &f.scope("nested/../a"))
        .is_err());
}

#[test]
fn refuses_oversized_files_and_pending_scope_overlap_without_silent_skips() {
    let f = Fixture::new();
    f.write("normal", b"n");
    let oversized = File::create(f.workspace.join("large.bin")).unwrap();
    oversized.set_len(MAX_FILE_BYTES + 1).unwrap();
    drop(oversized);
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    assert!(h
        .prepare("s", &cp, "too-big", &f.scope(""))
        .unwrap_err()
        .contains("too_large"));
    assert!(h.state.checkpoints[0].operations.is_empty());
    h.prepare("s", &cp, "pending", &f.scope("normal")).unwrap();
    let other = checkpoint(&mut h, "other", "m");
    assert!(h
        .prepare("other", &other, "overlap", &f.scope(""))
        .unwrap_err()
        .contains("overlap"));
    assert!(h.restore("s", &cp).unwrap_err().contains("unfinished"));
}

#[test]
fn all_before_after_blobs_stay_reachable_through_real_trees_after_git_gc() {
    let f = Fixture::new();
    let path = f.write("a", b"before");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("a")).unwrap();
    fs::write(path, b"after").unwrap();
    h.complete("s", &cp, "op").unwrap();
    let operation = h.state.checkpoints[0].operations[0].clone();
    let before = operation.before.files.values().next().unwrap().oid.clone();
    let after = operation
        .after
        .unwrap()
        .files
        .values()
        .next()
        .unwrap()
        .oid
        .clone();
    h.git
        .run(&["reflog", "expire", "--expire=now", "--all"], None)
        .unwrap();
    h.git.run(&["gc", "--prune=now", "--quiet"], None).unwrap();
    let reachable = String::from_utf8(
        h.git
            .run(&["rev-list", "--objects", "--all"], None)
            .unwrap(),
    )
    .unwrap();
    assert!(reachable.contains(&before));
    assert!(reachable.contains(&after));
    assert_eq!(h.git.blob(&before).unwrap(), b"before");
    assert_eq!(h.git.blob(&after).unwrap(), b"after");
}

#[test]
fn crash_journal_compensates_a_partly_applied_restore_on_next_open() {
    let f = Fixture::new();
    let a = f.write("a", b"a0");
    let b = f.write("b", b"b0");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    h.prepare("s", &cp, "op", &f.scope("")).unwrap();
    fs::write(&a, b"a1").unwrap();
    fs::write(&b, b"b1").unwrap();
    h.complete("s", &cp, "op").unwrap();
    let operation = h.state.checkpoints[0].operations[0].clone();
    let original = operation.after.unwrap();
    let desired = operation.before;
    let journal = RestoreJournal {
        checkpoint_id: cp.clone(),
        paths: changed_paths(&original, &desired),
        original,
        desired,
    };
    h.state.restore = Some(journal.clone());
    h.save().unwrap();
    let first = journal.paths.first().unwrap();
    h.write_path(Path::new(first), journal.desired.files.get(first))
        .unwrap();
    drop(h);
    let (pending, complete) = pending_restores(&f.data);
    assert!(complete);
    assert!(pending.is_empty());
    let mut reopened = f.open();
    assert!(reopened.state.restore.is_none());
    assert_eq!(fs::read(a).unwrap(), b"a1");
    assert_eq!(fs::read(b).unwrap(), b"b1");
    reopened.restore("s", &cp).unwrap();
}

#[test]
fn session_only_repository_and_gc_roots_include_pre_and_sealed_sessions() {
    let f = Fixture::new();
    let mut h = History::open(&f.data, "").unwrap();
    let cp = checkpoint(&mut h, "s", "m");
    h.seal(
        "s",
        &cp,
        json!({"id":"s","messages":[{"attachmentId":"blob"}]}),
    )
    .unwrap();
    assert!(h
        .prepare("s", &cp, "invalid", &f.scope("a"))
        .unwrap_err()
        .contains("session_only"));
    let result = h.restore("s", &cp).unwrap();
    assert_eq!(result.restored_files, 0);
    assert_eq!(result.deleted_files, 0);
    assert_eq!(result.session["messages"][0]["id"], "prior");
    let (sessions, complete) = roots(&f.data);
    assert!(complete);
    assert_eq!(sessions.len(), 2);
    fs::create_dir_all(f.data.join("history").join("broken")).unwrap();
    assert!(!roots(&f.data).1);
}

#[test]
fn deletes_session_across_workspaces_and_receipts_without_touching_files_or_other_history() {
    let f = Fixture::new();
    let source = f.write("deleted-session.bin", b"private session original bytes");
    let other_file = f.write("other-session.bin", b"other original");
    assert!(Command::new("git")
        .arg("-C")
        .arg(&f.workspace)
        .args(["init", "--quiet", "--template="])
        .status()
        .unwrap()
        .success());
    let user_git = Git {
        repo: f.workspace.join(".git"),
    };
    user_git.run(&["read-tree", "--empty"], None).unwrap();
    let user_head = fs::read(user_git.repo.join("HEAD")).unwrap();
    let user_index = fs::read(user_git.repo.join("index")).unwrap();
    let mut h = f.open();
    h.git
        .run(&["config", "core.logAllRefUpdates", "always"], None)
        .unwrap();
    let target = checkpoint(&mut h, "target", "target-message");
    h.prepare(
        "target",
        &target,
        "target-operation",
        &f.scope("deleted-session.bin"),
    )
    .unwrap();
    let private_oid = h.state.checkpoints[0].operations[0]
        .before
        .files
        .values()
        .next()
        .unwrap()
        .oid
        .clone();
    fs::write(&source, b"private session final bytes").unwrap();
    h.complete("target", &target, "target-operation").unwrap();
    let other = checkpoint(&mut h, "other", "other-message");
    h.prepare(
        "other",
        &other,
        "other-operation",
        &f.scope("other-session.bin"),
    )
    .unwrap();
    fs::write(&other_file, b"other final").unwrap();
    h.complete("other", &other, "other-operation").unwrap();
    let mut snapshots = BTreeMap::new();
    snapshots.insert(
        "independent.e".into(),
        b"independent project snapshot".to_vec(),
    );
    let stored = store_snapshot_blobs(
        &f.data,
        f.workspace.to_str().unwrap(),
        "independent-workflow",
        &snapshots,
    )
    .unwrap();
    let snapshot_ref = format!(
        "refs/eaicoding/snapshots/{}",
        digest(b"independent-workflow")
    );
    let snapshot_oid = h.git.read_ref(&snapshot_ref).unwrap();
    assert_eq!(
        h.git.run(&["cat-file", "-t", &snapshot_ref], None).unwrap(),
        b"tree\n"
    );
    let old_head = h.head.clone().unwrap();
    let old_metadata = h
        .git
        .oid(&["rev-parse", &format!("{old_head}:metadata.json")], None)
        .unwrap();
    let second_workspace = f.root.join("second-workspace");
    fs::create_dir_all(&second_workspace).unwrap();
    let mut second = History::open(&f.data, second_workspace.to_str().unwrap()).unwrap();
    let second_target = checkpoint(&mut second, "target", "second-message");
    second.restore("target", &second_target).unwrap();
    let mut unbound = History::open(&f.data, "").unwrap();
    checkpoint(&mut unbound, "target", "unbound-message");
    assert_eq!(pending_restores(&f.data).0.len(), 1);
    drop(second);
    drop(unbound);
    drop(h);
    delete_session(&f.data, "target").unwrap();
    let (sessions, complete) = roots(&f.data);
    assert!(complete);
    assert!(sessions.iter().all(|session| session["id"] != "target"));
    let (receipts, complete) = pending_restores(&f.data);
    assert!(complete);
    assert!(receipts.is_empty());
    assert_eq!(fs::read(&source).unwrap(), b"private session final bytes");
    assert_eq!(fs::read(&other_file).unwrap(), b"other final");
    assert_eq!(fs::read(user_git.repo.join("HEAD")).unwrap(), user_head);
    assert_eq!(fs::read(user_git.repo.join("index")).unwrap(), user_index);
    let mut remaining = f.open();
    assert!(remaining
        .git
        .read_ref(&format!(
            "refs/eaicoding/transactions/{}",
            digest(b"target-operation")
        ))
        .unwrap()
        .is_none());
    assert_eq!(
        remaining
            .git
            .read_ref(&format!(
                "refs/eaicoding/transactions/{}",
                digest(b"other-operation")
            ))
            .unwrap(),
        remaining.head
    );
    assert_eq!(remaining.git.read_ref(&snapshot_ref).unwrap(), snapshot_oid);
    let reachable = String::from_utf8(
        remaining
            .git
            .run(&["rev-list", "--all", "--objects"], None)
            .unwrap(),
    )
    .unwrap();
    for deleted_oid in [&private_oid, &old_metadata, &old_head] {
        assert!(
            !reachable
                .lines()
                .any(|line| line.split_whitespace().next() == Some(deleted_oid.as_str())),
            "deleted object remains reachable: {deleted_oid}"
        );
    }
    assert!(remaining.git.blob(&old_metadata).is_err());
    assert!(remaining
        .git
        .run(&["cat-file", "-e", &old_head], None)
        .is_err());
    assert_eq!(
        read_snapshot_blob(&stored.0, stored.1.values().next().unwrap()).unwrap(),
        b"independent project snapshot"
    );
    assert!(
        remaining.git.blob(&private_oid).is_err(),
        "deleted private blob must be pruned, including through transaction refs and reflogs"
    );
    assert_eq!(
        remaining
            .git
            .run(&["rev-list", "--count", STATE_REF], None)
            .unwrap(),
        b"1\n"
    );
    remaining.restore("other", &other).unwrap();
    assert_eq!(fs::read(&other_file).unwrap(), b"other original");
    assert_eq!(fs::read(&source).unwrap(), b"private session final bytes");
    drop(remaining);
    delete_session(&f.data, "target").unwrap();
}

#[test]
fn delete_preflights_all_workspaces_and_refuses_unfinished_operations_before_changing_refs() {
    let f = Fixture::new();
    let mut first = f.open();
    checkpoint(&mut first, "target", "first");
    let first_head = first.head.clone();
    let other_workspace = f.root.join("pending-workspace");
    fs::create_dir_all(&other_workspace).unwrap();
    let file = other_workspace.join("source");
    fs::write(&file, b"before").unwrap();
    let mut second = History::open(&f.data, other_workspace.to_str().unwrap()).unwrap();
    let target = checkpoint(&mut second, "target", "second");
    second
        .prepare(
            "target",
            &target,
            "pending",
            &[file.to_str().unwrap().into()],
        )
        .unwrap();
    fs::write(&file, b"still running").unwrap();
    let second_head = second.head.clone();
    assert!(delete_session(&f.data, "target")
        .unwrap_err()
        .contains("unfinished"));
    assert_eq!(first.git.current_ref().unwrap(), first_head);
    assert_eq!(second.git.current_ref().unwrap(), second_head);
    assert_eq!(fs::read(&file).unwrap(), b"still running");
    second.complete("target", &target, "pending").unwrap();
    drop(first);
    drop(second);
    delete_session(&f.data, "target").unwrap();
    assert!(roots(&f.data).0.is_empty());
    assert_eq!(fs::read(file).unwrap(), b"still running");
}

#[test]
fn delete_refuses_restore_journal_without_recovering_or_writing_workspace_files() {
    let f = Fixture::new();
    let path = f.write("source", b"original");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "target", "message");
    h.prepare("target", &cp, "operation", &f.scope("source"))
        .unwrap();
    fs::write(&path, b"changed").unwrap();
    h.complete("target", &cp, "operation").unwrap();
    let op = h.state.checkpoints[0].operations[0].clone();
    h.state.restore = Some(RestoreJournal {
        checkpoint_id: cp,
        original: op.after.unwrap(),
        desired: op.before,
        paths: vec![canonical_target(&path).unwrap().to_str().unwrap().into()],
    });
    h.save().unwrap();
    let head = h.head.clone();
    assert!(delete_session(&f.data, "target")
        .unwrap_err()
        .contains("unfinished"));
    assert_eq!(h.git.current_ref().unwrap(), head);
    assert_eq!(fs::read(&path).unwrap(), b"changed");
}

#[test]
fn failed_delete_ref_transaction_keeps_history_and_can_retry_from_its_journal() {
    let f = Fixture::new();
    let mut h = f.open();
    checkpoint(&mut h, "target", "message");
    let head = h.head.clone();
    let lock = h.git.repo.join("refs/eaicoding/history.lock");
    fs::write(&lock, b"held").unwrap();
    let marker = h
        .git
        .repo
        .parent()
        .unwrap()
        .join(format!(".delete-{}.pending", digest(b"target")));
    assert!(delete_session(&f.data, "target")
        .unwrap_err()
        .contains("history_delete_incomplete"));
    assert!(marker.is_file());
    assert_eq!(h.git.current_ref().unwrap(), head);
    fs::remove_file(lock).unwrap();
    drop(h);
    delete_session(&f.data, "target").unwrap();
    assert!(!marker.exists());
    assert!(roots(&f.data).0.is_empty());
}

#[test]
fn delete_retries_gc_after_the_session_metadata_was_already_removed() {
    let f = Fixture::new();
    let path = f.write("source", b"private to prune after restart");
    let mut h = f.open();
    let cp = checkpoint(&mut h, "target", "message");
    h.prepare("target", &cp, "operation", &f.scope("source"))
        .unwrap();
    h.complete("target", &cp, "operation").unwrap();
    let oid = h.state.checkpoints[0].operations[0]
        .before
        .files
        .values()
        .next()
        .unwrap()
        .oid
        .clone();
    let marker = h
        .git
        .repo
        .parent()
        .unwrap()
        .join(format!(".delete-{}.pending", digest(b"target")));
    fs::write(&marker, []).unwrap();
    h.state.checkpoints.clear();
    let commit = h.commit_state(false).unwrap();
    h.git
        .run(&["update-ref", STATE_REF, &commit], None)
        .unwrap();
    h.git
        .run(
            &[
                "update-ref",
                "-d",
                &format!("refs/eaicoding/transactions/{}", digest(b"operation")),
            ],
            None,
        )
        .unwrap();
    assert!(h.git.blob(&oid).is_ok());
    drop(h);
    delete_session(&f.data, "target").unwrap();
    assert!(!marker.exists());
    assert!(f.open().git.blob(&oid).is_err());
    assert_eq!(fs::read(path).unwrap(), b"private to prune after restart");
}

#[cfg(unix)]
#[test]
fn symlink_encounters_abort_directory_protection_and_explicit_paths() {
    let f = Fixture::new();
    let outside = f.root.join("outside");
    fs::write(&outside, b"outside").unwrap();
    std::os::unix::fs::symlink(&outside, f.workspace.join("link")).unwrap();
    let mut h = f.open();
    let cp = checkpoint(&mut h, "s", "m");
    assert!(h
        .prepare("s", &cp, "all", &f.scope(""))
        .unwrap_err()
        .contains("symlink"));
    assert!(h
        .prepare("s", &cp, "link", &f.scope("link"))
        .unwrap_err()
        .contains("symlink"));
}
