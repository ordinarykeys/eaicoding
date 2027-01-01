//! Independent history repository. Never reads or writes the user's Git index or HEAD.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
};

const STATE_REF: &str = "refs/eaicoding/history";
const SCHEMA: u32 = 1;
const MAX_FILES: usize = 20_000;
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SCAN_BYTES: u64 = 256 * 1024 * 1024;
const MAX_DEPTH: usize = 64;
const MAX_ENTRIES: usize = 60_000;
const EXCLUDED: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".tmp",
    ".next",
    ".nuxt",
    ".cache",
    "coverage",
    "__pycache__",
    ".venv",
    "venv",
];
type Result<T> = std::result::Result<T, String>;

fn error(context: &str, value: impl std::fmt::Display) -> String {
    format!("{context}: {value}")
}
fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
fn random_id() -> String {
    format!(
        "{:016x}{:016x}",
        rand::random::<u64>(),
        rand::random::<u64>()
    )
}
fn path_text(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "history_invalid_path: 路径不能表示为 UTF-8".into())
}
fn is_link(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}
fn executable(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

/// Canonicalize every existing ancestor, refusing symlinks/junctions, including for missing files.
fn canonical_target(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("history_invalid_path: 需要绝对路径".into());
    }
    let mut checked = PathBuf::new();
    let mut missing = false;
    for component in path.components() {
        match component {
            Component::ParentDir => return Err("history_invalid_path: 路径不可包含上级目录".into()),
            Component::CurDir => continue,
            Component::Prefix(prefix) => {
                // A Windows verbatim drive prefix alone is not a valid stat target.
                checked.push(prefix.as_os_str());
                continue;
            }
            other => checked.push(other.as_os_str()),
        }
        if missing {
            continue;
        }
        match fs::symlink_metadata(&checked) {
            Ok(meta) if is_link(&meta) => {
                return Err(error("history_symlink_unsupported", checked.display()))
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => missing = true,
            Err(e) => return Err(error("history_stat_failed", e)),
        }
    }
    let mut existing = checked.clone();
    let mut suffix = Vec::new();
    while !existing
        .try_exists()
        .map_err(|e| error("history_stat_failed", e))?
    {
        suffix.push(
            existing
                .file_name()
                .ok_or("history_invalid_path")?
                .to_os_string(),
        );
        if !existing.pop() {
            return Err("history_invalid_path".into());
        }
    }
    let mut canonical =
        fs::canonicalize(&existing).map_err(|e| error("history_canonicalize_failed", e))?;
    for part in suffix.into_iter().rev() {
        canonical.push(part);
    }
    Ok(canonical)
}
fn same_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}
fn overlaps(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let a = a.to_string_lossy().replace('\\', "/").to_lowercase();
        let b = b.to_string_lossy().replace('\\', "/").to_lowercase();
        a == b || a.starts_with(&(b.clone() + "/")) || b.starts_with(&(a + "/"))
    }
    #[cfg(not(windows))]
    {
        a.starts_with(b) || b.starts_with(a)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Blob {
    oid: String,
    bytes: u64,
    executable: bool,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    tree: String,
    files: BTreeMap<String, Blob>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Target {
    path: String,
    kind: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    id: String,
    targets: Vec<Target>,
    before: Snapshot,
    after: Option<Snapshot>,
    sequence: Option<u64>,
    #[serde(default)]
    interrupted: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checkpoint {
    id: String,
    session_id: String,
    message_id: String,
    session: Value,
    sealed_session: Option<Value>,
    operations: Vec<Operation>,
    rolled_back: bool,
    restore_result: Option<RestoreResult>,
    #[serde(default)]
    restore_acknowledged: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreJournal {
    checkpoint_id: String,
    original: Snapshot,
    desired: Snapshot,
    paths: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    schema: u32,
    workspace_root: String,
    next_sequence: u64,
    checkpoints: Vec<Checkpoint>,
    restore: Option<RestoreJournal>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RestoreResult {
    pub session: Value,
    pub restored_files: usize,
    pub deleted_files: usize,
    pub checkpoint_id: String,
    #[serde(skip)]
    pub newly_applied: bool,
}

struct Git {
    repo: PathBuf,
}
struct RestoreStagingPath(PathBuf);
impl Drop for RestoreStagingPath {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
/// Rust canonical paths retain extended prefixes; Git for Windows requires normal/UNC syntax.
fn git_path_argument(path: &Path) -> OsString {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
            return OsString::from(format!("//{}", unc.replace('\\', "/")));
        }
        let normal = text.strip_prefix("\\\\?\\").unwrap_or(&text);
        OsString::from(normal.replace('\\', "/"))
    }
    #[cfg(not(windows))]
    {
        path.as_os_str().to_os_string()
    }
}
impl Git {
    fn command(&self) -> Command {
        let mut command = Command::new("git");
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                command.env_remove(key);
            }
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_REPLACE_OBJECTS", "1");
        command.env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        );
        command
            .arg("--no-pager")
            .arg("--literal-pathspecs")
            .arg("--no-optional-locks")
            .arg("-c")
            .arg("core.autocrlf=false")
            .arg("-c")
            .arg("core.safecrlf=false")
            .arg("-c")
            .arg("core.longpaths=true")
            .arg("-c")
            .arg("core.fsync=loose-object,reference")
            .arg("-c")
            .arg(format!(
                "core.hooksPath={}",
                git_path_argument(&self.repo.join("disabled-hooks")).to_string_lossy()
            ))
            .arg("--git-dir")
            .arg(git_path_argument(&self.repo));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command
    }
    fn output(&self, args: &[OsString], input: Option<&[u8]>) -> Result<Output> {
        let mut command = self.command();
        command
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "history_git_unavailable: 未找到 Git，请安装 Git 后重试；本次操作没有历史保护"
                    .into()
            } else {
                error("history_git_start_failed", e)
            }
        })?;
        if let Some(bytes) = input {
            let write_result = child
                .stdin
                .take()
                .ok_or("history_git_stdin_failed")?
                .write_all(bytes);
            if let Err(e) = write_result {
                let _ = child.wait();
                return Err(error("history_git_stdin_failed", e));
            }
        }
        child
            .wait_with_output()
            .map_err(|e| error("history_git_wait_failed", e))
    }
    fn run(&self, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        let output = self.output(
            &args
                .iter()
                .map(|arg| OsString::from(*arg))
                .collect::<Vec<_>>(),
            input,
        )?;
        if !output.status.success() {
            return Err(error(
                "history_git_failed",
                String::from_utf8_lossy(&output.stderr).trim(),
            ));
        }
        Ok(output.stdout)
    }
    fn oid(&self, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        let bytes = self.run(args, input)?;
        let oid = std::str::from_utf8(&bytes)
            .map_err(|_| "history_invalid_oid")?
            .trim();
        if oid.len() != 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("history_invalid_oid".into());
        }
        Ok(oid.into())
    }
    fn hash(&self, bytes: &[u8]) -> Result<String> {
        self.oid(
            &["hash-object", "--no-filters", "-w", "--stdin"],
            Some(bytes),
        )
    }
    fn blob(&self, oid: &str) -> Result<Vec<u8>> {
        self.run(&["cat-file", "blob", oid], None)
    }
    fn tree(&self, entries: &[(String, String, bool)]) -> Result<String> {
        let mut input = Vec::new();
        for (name, oid, tree) in entries {
            input.extend_from_slice(
                format!(
                    "{} {} {}\t{}",
                    if *tree { "040000" } else { "100644" },
                    if *tree { "tree" } else { "blob" },
                    oid,
                    name
                )
                .as_bytes(),
            );
            input.push(0);
        }
        self.oid(&["mktree", "-z"], Some(&input))
    }
    fn current_ref(&self) -> Result<Option<String>> {
        self.read_ref(STATE_REF)
    }
    fn read_ref(&self, reference: &str) -> Result<Option<String>> {
        let out = self.output(
            &[
                "rev-parse".into(),
                "--verify".into(),
                "--quiet".into(),
                reference.into(),
            ],
            None,
        )?;
        if out.status.code() == Some(1) {
            return Ok(None);
        }
        if !out.status.success() {
            return Err(error(
                "history_git_read_ref_failed",
                String::from_utf8_lossy(&out.stderr),
            ));
        }
        let oid = String::from_utf8(out.stdout)
            .map_err(|_| "history_invalid_oid")?
            .trim()
            .to_owned();
        if oid.len() != 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("history_invalid_oid".into());
        }
        Ok(Some(oid))
    }
}

pub(super) struct History {
    git: Git,
    state: State,
    head: Option<String>,
}
impl History {
    pub(super) fn workspace_root(&self) -> &str {
        &self.state.workspace_root
    }

    pub(super) fn open(data_root: &Path, workspace_root: &str) -> Result<Self> {
        let workspace = if workspace_root.trim().is_empty() {
            String::new()
        } else {
            let path = canonical_target(Path::new(workspace_root))?;
            if path.exists() && !path.is_dir() {
                return Err("history_invalid_workspace: 工作区不是目录".into());
            }
            path_text(&path)?
        };
        let key = if cfg!(windows) {
            workspace.to_lowercase()
        } else {
            workspace.clone()
        };
        let repo = data_root
            .join("history")
            .join(digest(key.as_bytes()))
            .join("repo.git");
        // The storage root is application-owned, and is also checked to prevent redirection.
        let repo = canonical_target(&repo)?;
        let git = Git { repo };
        if !git
            .repo
            .join("config")
            .try_exists()
            .map_err(|e| error("history_stat_failed", e))?
        {
            fs::create_dir_all(&git.repo)
                .map_err(|e| error("history_create_repository_failed", e))?;
            git.run(
                &[
                    "init",
                    "--bare",
                    "--quiet",
                    "--template=",
                    "--object-format=sha1",
                ],
                None,
            )?;
        }
        let bare = git.run(&["rev-parse", "--is-bare-repository"], None)?;
        if bare != b"true\n" && bare != b"true\r\n" {
            return Err("history_repository_not_bare".into());
        }
        let head = git.current_ref()?;
        if head.is_none() && !workspace.is_empty() && !Path::new(&workspace).is_dir() {
            return Err("history_invalid_workspace: 新工作区目录不存在".into());
        }
        let state = match &head {
            Some(oid) => {
                serde_json::from_slice::<State>(&git.blob(&format!("{oid}:metadata.json"))?)
                    .map_err(|e| error("history_metadata_corrupt", e))?
            }
            None => State {
                schema: SCHEMA,
                workspace_root: workspace.clone(),
                next_sequence: 1,
                checkpoints: Vec::new(),
                restore: None,
            },
        };
        if state.schema != SCHEMA
            || !same_path(Path::new(&state.workspace_root), Path::new(&workspace))
        {
            return Err("history_repository_identity_mismatch".into());
        }
        let mut history = Self { git, state, head };
        history.recover()?;
        Ok(history)
    }
    fn commit_state(&self, retain_parent: bool) -> Result<String> {
        let metadata =
            serde_json::to_vec(&self.state).map_err(|e| error("history_metadata_failed", e))?;
        let mut snapshots = Vec::new();
        for checkpoint in &self.state.checkpoints {
            for operation in &checkpoint.operations {
                snapshots.push(operation.before.tree.clone());
                if let Some(after) = &operation.after {
                    snapshots.push(after.tree.clone());
                }
            }
        }
        if let Some(journal) = &self.state.restore {
            snapshots.push(journal.original.tree.clone());
            snapshots.push(journal.desired.tree.clone());
        }
        let entries = snapshots
            .iter()
            .enumerate()
            .map(|(i, oid)| (format!("s{i:08}"), oid.clone(), true))
            .collect::<Vec<_>>();
        let snapshot_tree = self.git.tree(&entries)?;
        let metadata_oid = self.git.hash(&metadata)?;
        let root = self.git.tree(&[
            ("metadata.json".into(), metadata_oid, false),
            ("snapshots".into(), snapshot_tree, true),
        ])?;
        let mut args = vec![
            "-c".into(),
            "user.name=EAiCoding History".into(),
            "-c".into(),
            "user.email=history@localhost".into(),
            "commit-tree".into(),
            root,
        ];
        if retain_parent {
            if let Some(parent) = &self.head {
                args.push("-p".into());
                args.push(parent.clone());
            }
        }
        let arg_refs = args.iter().map(String::as_str).collect::<Vec<_>>();
        self.git
            .oid(&arg_refs, Some(b"EAiCoding session history\n"))
    }
    fn save(&mut self) -> Result<()> {
        let commit = self.commit_state(true)?;
        self.git.run(
            &[
                "update-ref",
                STATE_REF,
                &commit,
                self.head
                    .as_deref()
                    .unwrap_or("0000000000000000000000000000000000000000"),
            ],
            None,
        )?;
        self.head = Some(commit);
        Ok(())
    }
    fn snapshot(&self, files: BTreeMap<String, Blob>) -> Result<Snapshot> {
        let entries = files
            .values()
            .enumerate()
            .map(|(i, blob)| (format!("f{i:08}"), blob.oid.clone(), false))
            .collect::<Vec<_>>();
        Ok(Snapshot {
            tree: self.git.tree(&entries)?,
            files,
        })
    }
    fn checkpoint_index(&self, session_id: &str, checkpoint_id: &str) -> Result<usize> {
        self.state
            .checkpoints
            .iter()
            .position(|c| c.id == checkpoint_id && c.session_id == session_id)
            .ok_or_else(|| "history_checkpoint_not_found: 检查点不属于当前会话".into())
    }
    pub(super) fn checkpoint(
        &mut self,
        session_id: &str,
        message_id: &str,
        session: Value,
    ) -> Result<String> {
        if session_id.is_empty() || message_id.is_empty() || !session.is_object() {
            return Err("history_invalid_checkpoint: 需要会话、消息标识与会话对象".into());
        }
        if let Some(c) = self
            .state
            .checkpoints
            .iter()
            .find(|c| c.session_id == session_id && c.message_id == message_id)
        {
            return Ok(c.id.clone());
        }
        if self.state.checkpoints.iter().any(|c| {
            c.session_id == session_id && c.restore_result.is_some() && !c.restore_acknowledged
        }) {
            return Err("history_restore_pending: 请先保存恢复的会话并确认回执".into());
        }
        let id = digest(format!("{session_id}\0{message_id}").as_bytes());
        self.state.checkpoints.push(Checkpoint {
            id: id.clone(),
            session_id: session_id.into(),
            message_id: message_id.into(),
            session,
            sealed_session: None,
            operations: Vec::new(),
            rolled_back: false,
            restore_result: None,
            restore_acknowledged: false,
        });
        self.save()?;
        Ok(id)
    }
    fn resolve_targets(&self, paths: &[String]) -> Result<Vec<Target>> {
        if self.state.workspace_root.is_empty() && !paths.is_empty() {
            return Err("history_session_only: 会话没有工作区，不能准备文件操作".into());
        }
        if paths.is_empty() {
            return Err("history_empty_scope: 文件操作必须声明保护范围".into());
        }
        let mut result: Vec<Target> = Vec::new();
        for name in paths {
            if name.is_empty() {
                return Err("history_invalid_path: 文件保护范围不可为空".into());
            }
            let input = PathBuf::from(name);
            let absolute = if input.is_absolute() {
                input
            } else {
                Path::new(&self.state.workspace_root).join(input)
            };
            let canonical = canonical_target(&absolute)?;
            if canonical.components().any(|part| {
                part.as_os_str()
                    .to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
            }) {
                return Err("history_user_git_scope_forbidden: 不保护或恢复用户 Git 元数据".into());
            }
            if canonical.starts_with(self.git.repo.parent().ok_or("history_invalid_repository")?) {
                return Err("history_storage_scope_forbidden".into());
            }
            let kind = match fs::symlink_metadata(&canonical) {
                Ok(meta) if meta.is_dir() => "directory",
                Ok(meta) if meta.is_file() => "file",
                Ok(_) => {
                    return Err(error(
                        "history_special_file_unsupported",
                        canonical.display(),
                    ))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => "missing",
                Err(e) => return Err(error("history_stat_failed", e)),
            };
            if !result
                .iter()
                .any(|t| same_path(Path::new(&t.path), &canonical))
            {
                result.push(Target {
                    path: path_text(&canonical)?,
                    kind: kind.into(),
                });
            }
        }
        result.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(result)
    }
    fn read_blob(&self, path: &Path) -> Result<Option<Blob>> {
        let canonical = canonical_target(path)?;
        if !same_path(&canonical, path) {
            return Err(error("history_path_changed", path.display()));
        }
        let before = match fs::symlink_metadata(path) {
            Ok(meta) if is_link(&meta) => {
                return Err(error("history_symlink_unsupported", path.display()))
            }
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => return Err(error("history_file_type_conflict", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(error("history_read_failed", e)),
        };
        if before.len() > MAX_FILE_BYTES {
            return Err(error("history_file_too_large", path.display()));
        }
        let mut bytes = Vec::with_capacity(before.len() as usize);
        File::open(path)
            .map_err(|e| error("history_read_failed", e))?
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| error("history_read_failed", e))?;
        let after =
            fs::symlink_metadata(path).map_err(|e| error("history_file_changed_during_scan", e))?;
        if is_link(&after)
            || !after.is_file()
            || bytes.len() as u64 > MAX_FILE_BYTES
            || bytes.len() as u64 != before.len()
            || before.len() != after.len()
            || before.modified().ok() != after.modified().ok()
        {
            return Err(error("history_file_changed_during_scan", path.display()));
        }
        Ok(Some(Blob {
            oid: self.git.hash(&bytes)?,
            bytes: bytes.len() as u64,
            executable: executable(&after),
        }))
    }
    fn scan(&self, targets: &[Target]) -> Result<Snapshot> {
        let mut files = BTreeMap::new();
        let mut total = 0;
        let mut visited = 0;
        for target in targets {
            let current_kind = match fs::symlink_metadata(&target.path) {
                Ok(meta) if meta.is_dir() => "directory",
                Ok(meta) if meta.is_file() => "file",
                _ => "missing",
            };
            if target.kind != "missing" && current_kind != "missing" && target.kind != current_kind
            {
                return Err(error("history_file_type_changed", &target.path));
            }
            self.scan_path(
                Path::new(&target.path),
                0,
                &mut files,
                &mut total,
                &mut visited,
            )?;
        }
        self.snapshot(files)
    }
    fn scan_path(
        &self,
        path: &Path,
        depth: usize,
        files: &mut BTreeMap<String, Blob>,
        total: &mut u64,
        visited: &mut usize,
    ) -> Result<()> {
        *visited += 1;
        if *visited > MAX_ENTRIES {
            return Err(
                "history_scan_entry_limit: 超过 60000 个目录项，操作没有完整历史保护".into(),
            );
        }
        if depth > MAX_DEPTH {
            return Err(error("history_scan_depth_exceeded", path.display()));
        }
        let canonical = canonical_target(path)?;
        if !same_path(&canonical, path) {
            return Err(error("history_path_changed", path.display()));
        }
        let path = canonical.as_path();
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(error("history_scan_failed", e)),
        };
        if is_link(&meta) {
            return Err(error("history_symlink_unsupported", path.display()));
        }
        if meta.is_dir() {
            let mut children = Vec::new();
            for entry in fs::read_dir(path).map_err(|e| error("history_scan_failed", e))? {
                children.push(entry.map_err(|e| error("history_scan_failed", e))?.path());
                if children.len() > MAX_ENTRIES {
                    return Err("history_scan_entry_limit: 单目录超过 60000 项".into());
                }
            }
            children.sort();
            for child in children {
                let name = child
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or("history_invalid_path")?;
                if EXCLUDED
                    .iter()
                    .any(|excluded| name.eq_ignore_ascii_case(excluded))
                    || name.starts_with(".eaicoding-restore-")
                {
                    continue;
                }
                if child.starts_with(self.git.repo.parent().ok_or("history_invalid_repository")?) {
                    return Err("history_storage_in_scan: 历史存储目录位于扫描范围内".into());
                }
                self.scan_path(&child, depth + 1, files, total, visited)?;
            }
            let after = fs::symlink_metadata(path)
                .map_err(|e| error("history_directory_changed_during_scan", e))?;
            if is_link(&after) || !after.is_dir() || meta.modified().ok() != after.modified().ok() {
                return Err(error(
                    "history_directory_changed_during_scan",
                    path.display(),
                ));
            }
        } else if meta.is_file() {
            let key = path_text(path)?;
            if files.contains_key(&key) {
                return Ok(());
            }
            if files.len() >= MAX_FILES {
                return Err(
                    "history_scan_file_limit: 超过 20000 个文件，操作没有完整历史保护".into(),
                );
            }
            let blob = self
                .read_blob(path)?
                .ok_or_else(|| error("history_file_changed_during_scan", path.display()))?;
            *total += blob.bytes;
            if *total > MAX_SCAN_BYTES {
                return Err(
                    "history_scan_byte_limit: 源文件总量超过 256 MiB，操作没有完整历史保护".into(),
                );
            }
            files.insert(key, blob);
        } else {
            return Err(error("history_special_file_unsupported", path.display()));
        }
        Ok(())
    }
    pub(super) fn prepare(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
        operation_id: &str,
        paths: &[String],
    ) -> Result<()> {
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        if self.state.checkpoints[index].rolled_back {
            return Err("history_checkpoint_rolled_back".into());
        }
        if operation_id.is_empty() {
            return Err("history_invalid_operation_id".into());
        }
        // Repeated preparation cannot silently broaden an already persisted protection scope.
        if let Some(op) = self.state.checkpoints[index]
            .operations
            .iter()
            .find(|op| op.id == operation_id)
        {
            let targets = self.resolve_targets(paths)?;
            if targets.len() != op.targets.len()
                || targets
                    .iter()
                    .zip(&op.targets)
                    .any(|(a, b)| !same_path(Path::new(&a.path), Path::new(&b.path)))
            {
                return Err("history_operation_scope_mismatch".into());
            }
            self.git.run(
                &[
                    "update-ref",
                    &format!(
                        "refs/eaicoding/transactions/{}",
                        digest(operation_id.as_bytes())
                    ),
                    self.head.as_deref().ok_or("history_missing_head")?,
                ],
                None,
            )?;
            return Ok(());
        }
        if self
            .state
            .checkpoints
            .iter()
            .flat_map(|c| &c.operations)
            .any(|op| op.id == operation_id)
        {
            return Err("history_operation_id_in_use".into());
        }
        let targets = self.resolve_targets(paths)?;
        for checkpoint in &self.state.checkpoints {
            for op in &checkpoint.operations {
                if op.after.is_none()
                    && op.targets.iter().any(|a| {
                        targets
                            .iter()
                            .any(|b| overlaps(Path::new(&a.path), Path::new(&b.path)))
                    })
                {
                    return Err("history_operation_overlap: 保护范围内还有未完成操作".into());
                }
            }
        }
        let before = self.scan(&targets)?;
        self.state.checkpoints[index].operations.push(Operation {
            id: operation_id.into(),
            targets,
            before,
            after: None,
            sequence: None,
            interrupted: false,
        });
        self.save()?;
        let head = self.head.as_deref().ok_or("history_missing_head")?;
        self.git.run(
            &[
                "update-ref",
                &format!(
                    "refs/eaicoding/transactions/{}",
                    digest(operation_id.as_bytes())
                ),
                head,
            ],
            None,
        )?;
        Ok(())
    }
    pub(super) fn complete(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
        operation_id: &str,
    ) -> Result<usize> {
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        let op_index = self.state.checkpoints[index]
            .operations
            .iter()
            .position(|op| op.id == operation_id)
            .ok_or("history_operation_not_found")?;
        let op = &self.state.checkpoints[index].operations[op_index];
        if let Some(after) = &op.after {
            return Ok(changed_paths(&op.before, after).len());
        }
        if self.state.checkpoints[index].rolled_back {
            return Err("history_checkpoint_rolled_back".into());
        }
        let after = self.scan(&op.targets)?;
        let count = changed_paths(&op.before, &after).len();
        let sequence = self.state.next_sequence;
        self.state.next_sequence = sequence
            .checked_add(1)
            .ok_or("history_sequence_exhausted")?;
        let op = &mut self.state.checkpoints[index].operations[op_index];
        op.after = Some(after);
        op.sequence = Some(sequence);
        self.save()?;
        self.git.run(
            &[
                "update-ref",
                &format!(
                    "refs/eaicoding/transactions/{}",
                    digest(operation_id.as_bytes())
                ),
                self.head.as_deref().ok_or("history_missing_head")?,
            ],
            None,
        )?;
        Ok(count)
    }
    /// Caller may use this only when the executor proves it made no filesystem writes.
    pub(super) fn cancel_operation(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
        operation_id: &str,
    ) -> Result<usize> {
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        let operation_index = self.state.checkpoints[index]
            .operations
            .iter()
            .position(|op| op.id == operation_id)
            .ok_or("history_operation_not_found")?;
        let operation = &self.state.checkpoints[index].operations[operation_index];
        if let Some(after) = &operation.after {
            if operation.before.files == after.files {
                return Ok(0);
            }
            return Err("history_operation_already_completed: 已记录实际变更的操作不可取消".into());
        }
        if self.state.checkpoints[index].rolled_back {
            return Err("history_checkpoint_rolled_back".into());
        }
        let sequence = self.state.next_sequence;
        self.state.next_sequence = sequence
            .checked_add(1)
            .ok_or("history_sequence_exhausted")?;
        let operation = &mut self.state.checkpoints[index].operations[operation_index];
        operation.after = Some(operation.before.clone());
        operation.sequence = Some(sequence);
        self.save()?;
        Ok(0)
    }
    pub(super) fn operation_pending(
        &self,
        session_id: &str,
        checkpoint_id: &str,
        operation_id: &str,
    ) -> bool {
        self.state
            .checkpoints
            .iter()
            .find(|c| c.session_id == session_id && c.id == checkpoint_id)
            .and_then(|c| c.operations.iter().find(|op| op.id == operation_id))
            .is_some_and(|op| op.after.is_none())
    }
    pub(super) fn seal(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
        session: Value,
    ) -> Result<()> {
        if !session.is_object() {
            return Err("history_invalid_session".into());
        }
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        if self.state.checkpoints[index].rolled_back {
            return Err("history_checkpoint_rolled_back".into());
        }
        if self.state.checkpoints[index].sealed_session.as_ref() == Some(&session) {
            return Ok(());
        }
        self.state.checkpoints[index].sealed_session = Some(session);
        self.save()
    }
    pub(super) fn restore(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
    ) -> Result<RestoreResult> {
        self.restore_with_confirmation(session_id, checkpoint_id, false)
    }
    pub(super) fn restore_with_confirmation(
        &mut self,
        session_id: &str,
        checkpoint_id: &str,
        allow_interrupted: bool,
    ) -> Result<RestoreResult> {
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        if let Some(result) = &self.state.checkpoints[index].restore_result {
            if self.state.checkpoints[index].restore_acknowledged {
                return Err("history_restore_acknowledged: 此回退已完成，请选择新的检查点".into());
            }
            let mut result = result.clone();
            result.newly_applied = false;
            return Ok(result);
        }
        if self.state.checkpoints[index].rolled_back {
            return Err("history_checkpoint_rolled_back".into());
        }
        let selected = self
            .state
            .checkpoints
            .iter()
            .enumerate()
            .filter(|(i, c)| *i >= index && c.session_id == session_id && !c.rolled_back)
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        let mut operations = Vec::new();
        for i in &selected {
            for operation in &self.state.checkpoints[*i].operations {
                if operation.interrupted && !allow_interrupted {
                    return Err("history_interrupted_confirmation_required: 该任务曾中断，将以重启时检测到的文件版本作为回退校验，可能包含中断期间本地改动".into());
                }
                if operation.after.is_none() {
                    return Err("history_operation_unfinished: 操作未完成，无法安全回退".into());
                }
                operations.push(operation.clone());
            }
        }
        operations.sort_by_key(|op| std::cmp::Reverse(op.sequence.unwrap_or(0)));
        let mut simulated: BTreeMap<String, Option<Blob>> = BTreeMap::new();
        let mut original: BTreeMap<String, Blob> = BTreeMap::new();
        for operation in &operations {
            let after = operation
                .after
                .as_ref()
                .ok_or("history_operation_unfinished")?;
            for path in changed_paths(&operation.before, after) {
                if !simulated.contains_key(&path) {
                    let current = self
                        .read_blob(Path::new(&path))
                        .map_err(|e| error("history_conflict", e))?;
                    if let Some(blob) = &current {
                        original.insert(path.clone(), blob.clone());
                    }
                    simulated.insert(path.clone(), current);
                }
                if simulated.get(&path).and_then(Option::as_ref) != after.files.get(&path) {
                    return Err(error(
                        "history_conflict: 文件已被外部或其他会话修改，未回退任何文件",
                        &path,
                    ));
                }
                simulated.insert(path.clone(), operation.before.files.get(&path).cloned());
            }
        }
        // Other pending operations may have already modified a path but have no after image yet.
        for checkpoint in &self.state.checkpoints {
            for op in &checkpoint.operations {
                if !checkpoint.rolled_back
                    && op.after.is_none()
                    && op.targets.iter().any(|t| {
                        simulated
                            .keys()
                            .any(|p| overlaps(Path::new(&t.path), Path::new(p)))
                    })
                {
                    return Err("history_operation_overlap: 相关范围仍有运行中操作".into());
                }
            }
        }
        let desired = simulated
            .iter()
            .filter_map(|(path, blob)| blob.clone().map(|b| (path.clone(), b)))
            .collect::<BTreeMap<_, _>>();
        let paths = simulated
            .keys()
            .filter(|path| original.get(*path) != desired.get(*path))
            .cloned()
            .collect::<Vec<_>>();
        // Reject ancestor/type collisions before touching disk. Ordinary new/deleted directories work.
        for path in &paths {
            for other in desired.keys() {
                if path != other
                    && Path::new(other).starts_with(Path::new(path))
                    && desired.contains_key(path)
                {
                    return Err(error("history_file_type_conflict", path));
                }
            }
        }
        let result = RestoreResult {
            session: self.state.checkpoints[index].session.clone(),
            restored_files: paths.iter().filter(|p| desired.contains_key(*p)).count(),
            deleted_files: paths.iter().filter(|p| !desired.contains_key(*p)).count(),
            checkpoint_id: checkpoint_id.into(),
            newly_applied: true,
        };
        let journal = RestoreJournal {
            checkpoint_id: checkpoint_id.into(),
            original: self.snapshot(original)?,
            desired: self.snapshot(desired)?,
            paths,
        };
        self.preflight_journal(&journal, false)?;
        self.state.restore = Some(journal.clone());
        self.save()?; // Durable original+desired trees precede every filesystem mutation.
        let apply = self.apply_journal(&journal, false);
        if let Err(cause) = apply {
            return match self.recover() {
                Ok(()) => Err(error("history_restore_failed_compensated", cause)),
                Err(recovery) => Err(format!("history_recovery_required: {cause}; {recovery}")),
            };
        }
        let saved_state = self.state.clone();
        for i in selected {
            self.state.checkpoints[i].rolled_back = true;
        }
        for checkpoint in &mut self.state.checkpoints {
            if checkpoint.session_id == session_id && checkpoint.restore_result.is_some() {
                checkpoint.restore_acknowledged = true;
            }
        }
        self.state.checkpoints[index].restore_result = Some(result.clone());
        self.state.checkpoints[index].restore_acknowledged = false;
        self.state.restore = None;
        if let Err(cause) = self.save() {
            self.state = saved_state;
            return match self.recover() {
                Ok(()) => Err(error("history_restore_commit_failed_compensated", cause)),
                Err(recovery) => Err(format!("history_recovery_required: {cause}; {recovery}")),
            };
        }
        Ok(result)
    }
    fn preflight_journal(&self, journal: &RestoreJournal, recovery: bool) -> Result<()> {
        for path in &journal.paths {
            let current = self
                .read_blob(Path::new(path))
                .map_err(|e| error("history_conflict", e))?;
            let original = journal.original.files.get(path);
            let desired = journal.desired.files.get(path);
            if current.as_ref() != original && (!recovery || current.as_ref() != desired) {
                return Err(error("history_conflict: 文件已变化，未执行恢复", path));
            }
        }
        Ok(())
    }
    fn apply_journal(&self, journal: &RestoreJournal, recovery: bool) -> Result<()> {
        let (expected, target) = if recovery {
            (&journal.desired, &journal.original)
        } else {
            (&journal.original, &journal.desired)
        };
        // Remove deepest files first, then create shallow files, without scanning/restoring unrelated files.
        let mut paths = journal.paths.clone();
        paths.sort_by_key(|p| {
            (
                target.files.contains_key(p),
                if target.files.contains_key(p) {
                    p.len()
                } else {
                    usize::MAX - p.len()
                },
            )
        });
        for path in paths {
            let current = self.read_blob(Path::new(&path))?;
            let wanted = target.files.get(&path);
            if current.as_ref() == wanted {
                continue;
            }
            if current.as_ref() != expected.files.get(&path) {
                return Err(error("history_conflict_during_restore", &path));
            }
            self.write_path_checked(Path::new(&path), wanted, expected.files.get(&path), || {
                Ok(())
            })?;
        }
        Ok(())
    }
    #[cfg(test)]
    fn write_path(&self, path: &Path, blob: Option<&Blob>) -> Result<()> {
        let expected = self.read_blob(path)?;
        self.write_path_checked(path, blob, expected.as_ref(), || Ok(()))
    }
    fn verify_expected(&self, path: &Path, expected: Option<&Blob>) -> Result<()> {
        if self.read_blob(path)?.as_ref() != expected {
            return Err(error("history_conflict_during_restore", path.display()));
        }
        Ok(())
    }
    fn write_path_checked(
        &self,
        path: &Path,
        blob: Option<&Blob>,
        expected: Option<&Blob>,
        before_commit: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let _ = canonical_target(path)?;
        match blob {
            None => {
                before_commit()?;
                self.verify_expected(path, expected)?;
                match fs::remove_file(path) {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound && expected.is_none() => {
                        Ok(())
                    }
                    Err(e) => Err(error("history_delete_failed", e)),
                }
            }
            Some(blob) => {
                let bytes = self.git.blob(&blob.oid)?;
                if bytes.len() as u64 != blob.bytes {
                    return Err("history_blob_size_mismatch".into());
                }
                let parent = path.parent().ok_or("history_invalid_path")?;
                fs::create_dir_all(parent)
                    .map_err(|e| error("history_create_directory_failed", e))?;
                let _ = canonical_target(path)?;
                let temp = parent.join(format!(".eaicoding-restore-{}", random_id()));
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp)
                    .map_err(|e| error("history_stage_failed", e))?;
                // Take cleanup ownership only after create_new succeeds.
                let staging = RestoreStagingPath(temp);
                file.write_all(&bytes)
                    .and_then(|_| file.sync_all())
                    .map_err(|e| error("history_stage_failed", e))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    file.set_permissions(fs::Permissions::from_mode(if blob.executable {
                        0o755
                    } else {
                        0o644
                    }))
                    .map_err(|e| error("history_permissions_failed", e))?;
                }
                drop(file);
                before_commit()?;
                self.verify_expected(path, expected)?;
                if expected.is_none() {
                    // A concurrent creator must never be replaced after the final check.
                    fs::hard_link(&staging.0, path)
                        .map_err(|e| error("history_create_conflict", e))?;
                } else {
                    fs::rename(&staging.0, path)
                        .map_err(|e| error("history_atomic_replace_failed", e))?;
                }
                Ok(())
            }
        }
    }
    fn recover(&mut self) -> Result<()> {
        if let Some(journal) = self.state.restore.clone() {
            self.preflight_journal(&journal, true)
                .map_err(|e| error("history_recovery_conflict", e))?;
            self.apply_journal(&journal, true)
                .map_err(|e| error("history_recovery_failed", e))?;
            self.state.restore = None;
            self.save()?;
        }
        Ok(())
    }
    pub(super) fn ack_restore(&mut self, session_id: &str, checkpoint_id: &str) -> Result<()> {
        let index = self.checkpoint_index(session_id, checkpoint_id)?;
        let checkpoint = &mut self.state.checkpoints[index];
        if checkpoint.restore_result.is_none() {
            return Err("history_restore_receipt_not_found".into());
        }
        if checkpoint.restore_acknowledged {
            return Ok(());
        }
        checkpoint.restore_acknowledged = true;
        self.save()
    }
    fn recover_unfinished_operations(&mut self) -> Result<usize> {
        // Scan every pending scope before changing metadata. Never execute the original tool.
        let mut captured = Vec::new();
        for (checkpoint_index, checkpoint) in self.state.checkpoints.iter().enumerate() {
            if checkpoint.rolled_back {
                continue;
            }
            for (operation_index, operation) in checkpoint.operations.iter().enumerate() {
                if operation.after.is_none() {
                    captured.push((
                        checkpoint_index,
                        operation_index,
                        self.scan(&operation.targets)
                            .map_err(|e| error("history_pending_operation_unrecoverable", e))?,
                    ));
                }
            }
        }
        if captured.is_empty() {
            return Ok(0);
        }
        let count = captured.len();
        for (checkpoint_index, operation_index, after) in captured {
            let sequence = self.state.next_sequence;
            self.state.next_sequence = sequence
                .checked_add(1)
                .ok_or("history_sequence_exhausted")?;
            let operation =
                &mut self.state.checkpoints[checkpoint_index].operations[operation_index];
            operation.after = Some(after);
            operation.sequence = Some(sequence);
            operation.interrupted = true;
        }
        self.save()?;
        Ok(count)
    }
}
fn changed_paths(before: &Snapshot, after: &Snapshot) -> Vec<String> {
    before
        .files
        .keys()
        .chain(after.files.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|p| before.files.get(*p) != after.files.get(*p))
        .cloned()
        .collect()
}

pub(super) fn roots(data_root: &Path) -> (Vec<Value>, bool) {
    let root = data_root.join("history");
    let directories = match fs::read_dir(&root) {
        Ok(items) => items,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (Vec::new(), true),
        Err(_) => return (Vec::new(), false),
    };
    let mut sessions = Vec::new();
    let mut complete = true;
    for directory in directories {
        let directory = match directory {
            Ok(d) => d.path(),
            Err(_) => {
                complete = false;
                continue;
            }
        };
        if canonical_target(&directory).is_err() {
            complete = false;
            continue;
        }
        let git = Git {
            repo: directory.join("repo.git"),
        };
        let loaded = (|| -> Result<Vec<Value>> {
            let head = match git.current_ref()? {
                Some(head) => head,
                None => return Ok(Vec::new()),
            };
            let state: State = serde_json::from_slice(&git.blob(&format!("{head}:metadata.json"))?)
                .map_err(|e| error("history_metadata_corrupt", e))?;
            if state.schema != SCHEMA {
                return Err("history_schema_unsupported".into());
            }
            Ok(state
                .checkpoints
                .iter()
                .flat_map(|c| std::iter::once(c.session.clone()).chain(c.sealed_session.clone()))
                .collect())
        })();
        match loaded {
            Ok(values) => sessions.extend(values),
            Err(_) => complete = false,
        }
    }
    (sessions, complete)
}

/// Resolve the private workspace history directory without creating it.
pub(super) fn workspace_history_directory(
    data_root: &Path,
    workspace_root: &str,
) -> Result<PathBuf> {
    if workspace_root.is_empty() {
        return Err("history_invalid_workspace".into());
    }
    let workspace = canonical_target(Path::new(workspace_root))?;
    if workspace.exists() && !workspace.is_dir() {
        return Err("history_invalid_workspace: 工作区不是目录".into());
    }
    let workspace = path_text(&workspace)?;
    let key = if cfg!(windows) {
        workspace.to_lowercase()
    } else {
        workspace
    };
    let history = canonical_target(&data_root.join("history"))?;
    let directory = canonical_target(&history.join(digest(key.as_bytes())))?;
    if !directory
        .parent()
        .is_some_and(|parent| same_path(parent, &history))
    {
        return Err("history_invalid_repository".into());
    }
    Ok(directory)
}

/// Remove only the hashed app-local history directory for this workspace.
fn workspace_history_directory_exists(directory: &Path) -> Result<bool> {
    match fs::symlink_metadata(directory) {
        Ok(meta) if is_link(&meta) => {
            Err(error("history_symlink_unsupported", directory.display()))
        }
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(error("history_invalid_repository", directory.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(error("history_stat_failed", e)),
    }
}

pub(super) fn preflight_delete_workspace_data(
    data_root: &Path,
    workspace_root: &str,
) -> Result<()> {
    workspace_history_directory_exists(&workspace_history_directory(data_root, workspace_root)?)?;
    Ok(())
}

pub(super) fn delete_workspace_data(data_root: &Path, workspace_root: &str) -> Result<()> {
    let directory = workspace_history_directory(data_root, workspace_root)?;
    if workspace_history_directory_exists(&directory)? {
        fs::remove_dir_all(&directory).map_err(|e| error("history_workspace_delete_failed", e))
    } else {
        Ok(())
    }
}

/// Resolve the private repository location without initializing or modifying it.
pub(super) fn snapshot_repository_path(data_root: &Path, workspace_root: &str) -> Result<String> {
    path_text(&canonical_target(
        &workspace_history_directory(data_root, workspace_root)?.join("repo.git"),
    )?)
}

#[cfg(test)]
mod workspace_deletion_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deletes_only_the_target_workspace_data_and_keeps_project_files() {
        let temporary = std::env::temp_dir().join(format!(
            "eaicoding-workspace-delete-{}-{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let workspace = temporary.join("workspace");
        let other_workspace = temporary.join("other-workspace");
        let data_root = temporary.join("app-local");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&other_workspace).unwrap();
        fs::create_dir_all(&data_root).unwrap();
        let alias = workspace.join(".");
        assert_eq!(
            workspace_history_directory(&data_root, workspace.to_str().unwrap()).unwrap(),
            workspace_history_directory(&data_root, alias.to_str().unwrap()).unwrap()
        );
        let project_file = workspace.join("project.txt");
        fs::write(&project_file, b"project data").unwrap();
        let target_data =
            workspace_history_directory(&data_root, workspace.to_str().unwrap()).unwrap();
        let other_data =
            workspace_history_directory(&data_root, other_workspace.to_str().unwrap()).unwrap();
        fs::create_dir_all(&target_data).unwrap();
        fs::create_dir_all(&other_data).unwrap();
        fs::write(target_data.join("history.bin"), b"target").unwrap();
        fs::write(other_data.join("history.bin"), b"other").unwrap();

        delete_workspace_data(&data_root, workspace.to_str().unwrap()).unwrap();
        delete_workspace_data(&data_root, workspace.to_str().unwrap()).unwrap();

        assert!(!target_data.exists());
        assert!(other_data.join("history.bin").exists());
        assert_eq!(fs::read(project_file).unwrap(), b"project data");
        let _ = fs::remove_dir_all(temporary);
    }

    #[test]
    fn batch_delete_preflight_rejects_later_pending_work_without_mutating_history() {
        let temporary = std::env::temp_dir().join(format!(
            "eaicoding-workspace-preflight-{}-{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let workspace = temporary.join("workspace");
        let data_root = temporary.join("app-local");
        fs::create_dir_all(&workspace).unwrap();
        let target = workspace.join("protected.txt");
        fs::write(&target, b"before").unwrap();
        let workspace_root = workspace.to_string_lossy().into_owned();
        let first_id = "first-session".to_owned();
        let second_id = "second-session".to_owned();
        let mut history = History::open(&data_root, &workspace_root).unwrap();
        let first_checkpoint = history
            .checkpoint(&first_id, "first-message", json!({"id": first_id}))
            .unwrap();
        let second_checkpoint = history
            .checkpoint(&second_id, "second-message", json!({"id": second_id}))
            .unwrap();
        history
            .prepare(
                &second_id,
                &second_checkpoint,
                "unfinished-operation",
                &[target.to_string_lossy().into_owned()],
            )
            .unwrap();
        let original_head = history.head.clone();
        drop(history);

        let error = preflight_delete_sessions(&data_root, &[first_id.clone(), second_id.clone()])
            .unwrap_err();
        assert!(error.contains("history_operation_unfinished"));
        let history = History::open(&data_root, &workspace_root).unwrap();
        assert_eq!(history.head, original_head);
        assert!(history
            .state
            .checkpoints
            .iter()
            .any(|checkpoint| checkpoint.id == first_checkpoint));
        assert!(history.state.checkpoints.iter().any(|checkpoint| {
            checkpoint.id == second_checkpoint
                && checkpoint
                    .operations
                    .iter()
                    .any(|operation| operation.after.is_none())
        }));
        let _ = fs::remove_dir_all(temporary);
    }
}

/// Workflow raw blobs use real tree entries and a dedicated, immutable workflow ref.
pub(super) fn store_snapshot_blobs(
    data_root: &Path,
    workspace_root: &str,
    workflow_id: &str,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<(String, BTreeMap<String, String>)> {
    if workflow_id.is_empty() {
        return Err("history_invalid_snapshot_identity".into());
    }
    let git = Git {
        repo: PathBuf::from(snapshot_repository_path(data_root, workspace_root)?),
    };
    if !git
        .repo
        .join("config")
        .try_exists()
        .map_err(|e| error("history_stat_failed", e))?
    {
        fs::create_dir_all(&git.repo).map_err(|e| error("history_create_repository_failed", e))?;
        git.run(
            &[
                "init",
                "--bare",
                "--quiet",
                "--template=",
                "--object-format=sha1",
            ],
            None,
        )?;
    }
    let bare = git.run(&["rev-parse", "--is-bare-repository"], None)?;
    if !bare.starts_with(b"true") {
        return Err("history_repository_not_bare".into());
    }
    let mut oid_map = BTreeMap::new();
    let mut entries = Vec::new();
    for (i, (path, bytes)) in files.iter().enumerate() {
        let oid = git.hash(bytes)?;
        entries.push((format!("f{i:08}"), oid.clone(), false));
        oid_map.insert(path.clone(), oid);
    }
    let tree = git.tree(&entries)?;
    let reference = format!(
        "refs/eaicoding/snapshots/{}",
        digest(workflow_id.as_bytes())
    );
    match git.read_ref(&reference)? {
        Some(previous) if previous != tree => return Err("history_snapshot_id_in_use".into()),
        Some(_) => {}
        None => {
            git.run(
                &[
                    "update-ref",
                    &reference,
                    &tree,
                    "0000000000000000000000000000000000000000",
                ],
                None,
            )?;
        }
    }
    Ok((path_text(&git.repo)?, oid_map))
}

pub(super) fn read_snapshot_blob(repo_path: &str, oid: &str) -> Result<Vec<u8>> {
    if oid.len() != 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("history_invalid_oid".into());
    }
    let repo = canonical_target(Path::new(repo_path))?;
    let parent = repo.parent().ok_or("history_invalid_repository")?;
    let key = parent
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("history_invalid_repository")?;
    if repo.file_name().and_then(|v| v.to_str()) != Some("repo.git")
        || key.len() != 64
        || !key.bytes().all(|b| b.is_ascii_hexdigit())
        || parent
            .parent()
            .and_then(Path::file_name)
            .and_then(|v| v.to_str())
            != Some("history")
    {
        return Err("history_invalid_repository".into());
    }
    Git { repo }.blob(oid)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingRestore {
    workspace_root: String,
    session_id: String,
    checkpoint_id: String,
    session: Value,
}

/// Pending UI handoffs are persisted in the same commit that finalizes file restoration.
/// A partial file journal is compensated before reporting handoffs after a restart.
pub(super) fn pending_restores(data_root: &Path) -> (Vec<PendingRestore>, bool) {
    let root = data_root.join("history");
    let directories = match fs::read_dir(&root) {
        Ok(items) => items,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (Vec::new(), true),
        Err(_) => return (Vec::new(), false),
    };
    let mut restores = Vec::new();
    let mut complete = true;
    for directory in directories {
        let loaded = (|| -> Result<Vec<PendingRestore>> {
            let directory = directory
                .map_err(|e| error("history_scan_failed", e))?
                .path();
            let directory = canonical_target(&directory)?;
            let repo = canonical_target(&directory.join("repo.git"))?;
            let git = Git { repo };
            let head = match git.current_ref()? {
                Some(head) => head,
                None => return Ok(Vec::new()),
            };
            let state: State = serde_json::from_slice(&git.blob(&format!("{head}:metadata.json"))?)
                .map_err(|e| error("history_metadata_corrupt", e))?;
            if state.schema != SCHEMA {
                return Err("history_schema_unsupported".into());
            }
            let mut history = History {
                git,
                state,
                head: Some(head),
            };
            history.recover()?;
            Ok(history
                .state
                .checkpoints
                .iter()
                .filter_map(|c| {
                    c.restore_result
                        .as_ref()
                        .filter(|_| !c.restore_acknowledged)
                        .map(|r| PendingRestore {
                            workspace_root: history.state.workspace_root.clone(),
                            session_id: c.session_id.clone(),
                            checkpoint_id: c.id.clone(),
                            session: r.session.clone(),
                        })
                })
                .collect())
        })();
        match loaded {
            Ok(values) => restores.extend(values),
            Err(_) => complete = false,
        }
    }
    (restores, complete)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InterruptedCheckpoint {
    pub(super) workspace_root: String,
    pub(super) session_id: String,
    checkpoint_id: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoveryResult {
    pub recovered_operations: usize,
    pub interrupted_checkpoints: Vec<InterruptedCheckpoint>,
    pub complete: bool,
}

/// Only the process startup command may call this, before any prepare in this process.
pub(super) fn recover_pending_operations(data_root: &Path) -> RecoveryResult {
    let directories = match fs::read_dir(data_root.join("history")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return RecoveryResult {
                recovered_operations: 0,
                interrupted_checkpoints: Vec::new(),
                complete: true,
            }
        }
        Err(_) => {
            return RecoveryResult {
                recovered_operations: 0,
                interrupted_checkpoints: Vec::new(),
                complete: false,
            }
        }
    };
    let mut result = RecoveryResult {
        recovered_operations: 0,
        interrupted_checkpoints: Vec::new(),
        complete: true,
    };
    for directory in directories {
        let recovered = (|| -> Result<(usize, Vec<InterruptedCheckpoint>)> {
            let directory = directory
                .map_err(|e| error("history_scan_failed", e))?
                .path();
            let git = Git {
                repo: canonical_target(&directory.join("repo.git"))?,
            };
            let head = match git.current_ref()? {
                Some(head) => head,
                None => return Ok((0, Vec::new())),
            };
            let state: State = serde_json::from_slice(&git.blob(&format!("{head}:metadata.json"))?)
                .map_err(|e| error("history_metadata_corrupt", e))?;
            if state.schema != SCHEMA {
                return Err("history_schema_unsupported".into());
            }
            let mut history = History {
                git,
                state,
                head: Some(head),
            };
            history.recover()?;
            let recovered = history.recover_unfinished_operations()?;
            let interrupted = history
                .state
                .checkpoints
                .iter()
                .filter(|c| !c.rolled_back && c.operations.iter().any(|op| op.interrupted))
                .map(|c| InterruptedCheckpoint {
                    workspace_root: history.state.workspace_root.clone(),
                    session_id: c.session_id.clone(),
                    checkpoint_id: c.id.clone(),
                })
                .collect();
            Ok((recovered, interrupted))
        })();
        match recovered {
            Ok((count, interrupted)) => {
                result.recovered_operations += count;
                result.interrupted_checkpoints.extend(interrupted);
            }
            Err(_) => result.complete = false,
        }
    }
    result
}

#[path = "delete.rs"]
mod deletion;

/// Delete one Session from all private workspace repositories without recovering or modifying workspace files.
pub(super) fn delete_session(data_root: &Path, session_id: &str) -> Result<()> {
    deletion::delete_session(data_root, session_id)
}

pub(super) fn preflight_delete_sessions(data_root: &Path, session_ids: &[String]) -> Result<()> {
    for session_id in session_ids {
        deletion::preflight_delete_session(data_root, session_id)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
