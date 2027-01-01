use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

const VERSION: u32 = 1;
const MAX_FILES: usize = 10_000;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_JSON_BYTES: u64 = (MAX_TOTAL_BYTES + 2) / 3 * 4 + MAX_FILES as u64 * 16_384 + 4096;
const MAX_SOURCE_TEXT_BYTES: usize = 8_000_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSnapshotFile {
    pub relative_path: String,
    pub absolute_path: String,
    pub bytes: u64,
    pub hash: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSnapshot {
    pub version: u32,
    pub workflow_id: String,
    pub project_dir: String,
    pub root_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub complete: bool,
    pub files: Vec<ProjectSnapshotFile>,
}
#[derive(Debug, Serialize, Deserialize)]
struct StoredFile {
    #[serde(flatten)]
    manifest: ProjectSnapshotFile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    git_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    content_base64: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
struct StoredSnapshot {
    version: u32,
    workflow_id: String,
    project_dir: String,
    root_hash: String,
    file_count: usize,
    total_bytes: u64,
    complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    repository: Option<String>,
    files: Vec<StoredFile>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct ProjectSnapshotRequest {
    #[serde(alias = "projectDir")]
    pub project_dir: String,
    #[serde(default, alias = "snapshotPath")]
    pub snapshot_path: Option<String>,
    #[serde(alias = "workflowId")]
    pub workflow_id: String,
}
#[derive(Debug, Clone, Deserialize)]
pub struct ProjectSnapshotIdentityRequest {
    #[serde(alias = "projectDir")]
    pub project_dir: String,
    #[serde(alias = "snapshotPath")]
    pub snapshot_path: String,
    #[serde(alias = "workflowId")]
    pub workflow_id: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExpectedCurrentHash {
    #[serde(alias = "relativePath")]
    pub relative_path: String,
    #[serde(alias = "currentHash")]
    pub current_hash: Option<String>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct ProjectRestoreRequest {
    #[serde(alias = "projectDir")]
    pub project_dir: String,
    #[serde(alias = "snapshotPath")]
    pub snapshot_path: String,
    #[serde(alias = "workflowId")]
    pub workflow_id: String,
    #[serde(alias = "expectedCurrentHashes")]
    pub expected_current_hashes: Vec<ExpectedCurrentHash>,
    #[serde(default, alias = "allowCreateDeleted")]
    pub allow_create_deleted: bool,
}
#[derive(Debug, Serialize)]
pub struct ProjectRestoreResult {
    pub restored_files: Vec<String>,
    pub deleted_files: Vec<String>,
    pub restored_count: usize,
    pub deleted_count: usize,
}
#[derive(Debug, Serialize)]
pub struct ProjectSnapshotChange {
    pub path: String,
    pub relative_path: String,
    pub change_kind: String,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub before_text: Option<String>,
    pub after_text: Option<String>,
}
#[derive(Debug, Serialize)]
pub struct ProjectSnapshotDiff {
    pub snapshot: ProjectSnapshot,
    pub changes: Vec<ProjectSnapshotChange>,
}

type FileBytes = BTreeMap<String, Vec<u8>>;
fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn identity_key(value: &str) -> String {
    if cfg!(windows) {
        value.to_lowercase()
    } else {
        value.into()
    }
}
fn excluded(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git" | ".cache" | ".tmp" | "node_modules" | "target" | ".eagent"
    )
}
fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}
fn reject_links(path: &Path) -> Result<(), String> {
    let mut cursor = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err("path_parent_segment".into());
        }
        cursor.push(component.as_os_str());
        // A Windows drive/UNC prefix is not a complete filesystem root yet.
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if is_link(&meta) => {
                return Err(format!("path_link:{}", path_string(&cursor)))
            }
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(format!("path_metadata:{}:{e}", path_string(&cursor))),
        }
    }
    Ok(())
}
fn canonical_root(value: &str) -> Result<PathBuf, String> {
    if value.trim().is_empty() {
        return Err("project_dir_empty".into());
    }
    let path = PathBuf::from(value);
    let absolute = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    reject_links(&absolute)?;
    let root = fs::canonicalize(absolute).map_err(|e| format!("project_dir_invalid:{e}"))?;
    if !root.is_dir() {
        return Err("project_dir_not_directory".into());
    }
    Ok(root)
}
fn relative_key(path: &Path) -> Result<String, String> {
    let value = path
        .components()
        .map(|part| match part {
            Component::Normal(name) => name
                .to_str()
                .map(str::to_owned)
                .ok_or_else(|| "path_not_unicode".to_string()),
            _ => Err("path_relative_invalid".into()),
        })
        .collect::<Result<Vec<_>, _>>()?
        .join("/");
    validate_relative(&value)?;
    Ok(value)
}
fn validate_relative(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 4096
        || value.contains(char::from(0))
        || value.contains(char::from(92))
        || value.contains(char::from(58))
        || value.split(char::from(47)).any(|s| {
            s.is_empty()
                || s == "."
                || s == ".."
                || (cfg!(windows) && (s.ends_with(char::from(32)) || s.ends_with(char::from(46))))
        })
    {
        return Err(format!("path_relative_invalid:{value}"));
    }
    if Path::new(value)
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(format!("path_outside_root:{value}"));
    }
    Ok(())
}
fn project_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    validate_relative(relative)?;
    if relative.split(char::from(47)).any(excluded) {
        return Err(format!("path_excluded:{relative}"));
    }
    let path = root.join(relative);
    reject_links(&path)?;
    Ok(path)
}

/// Validate every component of a restore target before any batch write/delete.
/// A snapshot file may be absent (restore will create it), but an existing target
/// must remain a regular file and every existing ancestor must remain a directory.
/// Deletions require the target itself to exist as a regular file.
fn validate_restore_target(root: &Path, relative: &str, restoring: bool) -> Result<(), String> {
    let target = project_path(root, relative)?;
    let mut cursor = root.to_path_buf();
    let components: Vec<_> = Path::new(relative).components().collect();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            return Err(format!("restore_target_invalid:{relative}"));
        };
        cursor.push(name);
        let is_target = index + 1 == components.len();
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if is_link(&meta) => {
                return Err(format!("restore_target_link:{relative}"));
            }
            Ok(meta) if is_target && !meta.is_file() => {
                return Err(format!("restore_target_not_regular:{relative}"));
            }
            Ok(meta) if !is_target && !meta.is_dir() => {
                return Err(format!("restore_parent_not_directory:{relative}"));
            }
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && restoring => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(format!("restore_target_missing:{relative}"));
            }
            Err(error) => return Err(format!("restore_target_metadata:{relative}:{error}")),
        }
    }
    // Keep the path construction in this preflight so a future platform-specific
    // path implementation cannot silently bypass the component checks above.
    let _ = target;
    Ok(())
}
fn snapshot_path(root: &Path, value: &str) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(value);
    let absolute = if candidate.is_absolute() {
        candidate
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(candidate)
    };
    reject_links(&absolute)?;
    let mut parent = absolute.clone();
    let mut missing = Vec::new();
    while !parent.exists() {
        missing.push(
            parent
                .file_name()
                .ok_or("snapshot_path_invalid")?
                .to_owned(),
        );
        if !parent.pop() {
            return Err("snapshot_path_invalid".into());
        }
    }
    let mut canonical =
        fs::canonicalize(parent).map_err(|e| format!("snapshot_path_invalid:{e}"))?;
    for name in missing.into_iter().rev() {
        canonical.push(name);
    }
    let rel = canonical
        .strip_prefix(root)
        .map_err(|_| "snapshot_path_outside_project".to_string())?;
    let key = relative_key(rel)?;
    if !key.to_ascii_lowercase().starts_with(".eagent/closed-loop/") {
        return Err("snapshot_path_outside_workflow_directory".into());
    }
    Ok(canonical)
}
fn workflow_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == char::from(95) || ch == char::from(45))
    {
        return Err("workflow_id_invalid".into());
    }
    Ok(())
}
fn read_bounded(path: &Path, maximum: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| format!("read_file:{}:{e}", path_string(path)))?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    read_bounded_at_size(path, file, maximum, size)
}
fn read_bounded_at_size(
    path: &Path,
    file: fs::File,
    maximum: u64,
    size: u64,
) -> Result<Vec<u8>, String> {
    if size > maximum {
        return Err(format!("file_limit:{}", path_string(path)));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(maximum + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > maximum || bytes.len() as u64 != size {
        return Err(format!("file_changed_or_limit:{}", path_string(path)));
    }
    Ok(bytes)
}
fn collect_files(root: &Path) -> Result<FileBytes, String> {
    let mut stack = vec![root.to_path_buf()];
    let mut paths = BTreeMap::new();
    let mut total = 0u64;
    let mut keys = BTreeSet::new();
    while let Some(dir) = stack.pop() {
        for entry in
            fs::read_dir(&dir).map_err(|e| format!("read_dir:{}:{e}", path_string(&dir)))?
        {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if excluded(&entry.file_name().to_string_lossy()) {
                continue;
            }
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if is_link(&meta) {
                return Err(format!("path_link:{}", path_string(&path)));
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() {
                return Err(format!("unsupported_file:{}", path_string(&path)));
            }
            let relative = relative_key(path.strip_prefix(root).map_err(|_| "path_outside_root")?)?;
            if !keys.insert(identity_key(&relative)) {
                return Err(format!("path_duplicate:{relative}"));
            }
            if paths.len() >= MAX_FILES || meta.len() > MAX_FILE_BYTES {
                return Err("snapshot_file_limit".into());
            }
            total = total
                .checked_add(meta.len())
                .ok_or("snapshot_total_overflow")?;
            if total > MAX_TOTAL_BYTES {
                return Err("snapshot_total_limit".into());
            }
            paths.insert(relative, (path, meta.len()));
        }
    }
    let mut files = BTreeMap::new();
    for (relative, (path, size)) in paths {
        reject_links(&path)?;
        let file =
            fs::File::open(&path).map_err(|e| format!("read_file:{}:{e}", path_string(&path)))?;
        let bytes = read_bounded_at_size(&path, file, MAX_FILE_BYTES, size)?;
        if bytes.len() as u64 != size {
            return Err(format!("snapshot_file_changed:{relative}"));
        }
        files.insert(relative, bytes);
    }
    Ok(files)
}
fn root_hash(files: &[ProjectSnapshotFile]) -> String {
    let mut sorted: Vec<_> = files.iter().collect();
    sorted.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    let mut digest = Sha256::new();
    for file in sorted {
        digest.update(file.relative_path.as_bytes());
        digest.update([0]);
        digest.update(file.hash.as_bytes());
        digest.update([0]);
        digest.update(file.bytes.to_le_bytes());
    }
    format!("{:x}", digest.finalize())
}
fn summary(snapshot: &StoredSnapshot) -> ProjectSnapshot {
    ProjectSnapshot {
        version: snapshot.version,
        workflow_id: snapshot.workflow_id.clone(),
        project_dir: snapshot.project_dir.clone(),
        root_hash: snapshot.root_hash.clone(),
        file_count: snapshot.file_count,
        total_bytes: snapshot.total_bytes,
        complete: snapshot.complete,
        files: snapshot.files.iter().map(|f| f.manifest.clone()).collect(),
    }
}
#[cfg(test)]
fn create_snapshot(request: ProjectSnapshotRequest) -> Result<ProjectSnapshot, String> {
    create_snapshot_in_context(request, None)
}

fn create_snapshot_with_git(
    request: ProjectSnapshotRequest,
    data_root: &Path,
) -> Result<ProjectSnapshot, String> {
    create_snapshot_in_context(request, Some(data_root))
}

fn create_snapshot_in_context(
    request: ProjectSnapshotRequest,
    data_root: Option<&Path>,
) -> Result<ProjectSnapshot, String> {
    workflow_id(&request.workflow_id)?;
    let root = canonical_root(&request.project_dir)?;
    let path = request
        .snapshot_path
        .as_deref()
        .map(|s| snapshot_path(&root, s))
        .transpose()?;
    let contents = collect_files(&root)?;
    let (repository, oids) = if path.is_some() {
        match data_root {
            Some(data_root) => {
                let (repository, oids) = crate::session_history::store_snapshot_blobs(
                    data_root,
                    &path_string(&root),
                    &request.workflow_id,
                    &contents,
                )?;
                (Some(repository), oids)
            }
            None => (None, BTreeMap::new()),
        }
    } else {
        (None, BTreeMap::new())
    };
    let mut records = Vec::with_capacity(contents.len());
    let mut total = 0;
    for (relative, bytes) in contents {
        total += bytes.len() as u64;
        records.push(StoredFile {
            manifest: ProjectSnapshotFile {
                absolute_path: path_string(&root.join(&relative)),
                relative_path: relative.clone(),
                bytes: bytes.len() as u64,
                hash: hash_bytes(&bytes),
            },
            git_oid: if repository.is_some() {
                Some(
                    oids.get(&relative)
                        .ok_or_else(|| format!("snapshot_blob_missing:{relative}"))?
                        .clone(),
                )
            } else {
                None
            },
            content_base64: if repository.is_none() && path.is_some() {
                Some(base64::engine::general_purpose::STANDARD.encode(&bytes))
            } else {
                None
            },
        });
    }
    let mut stored = StoredSnapshot {
        version: VERSION,
        workflow_id: request.workflow_id,
        project_dir: path_string(&root),
        root_hash: String::new(),
        file_count: records.len(),
        total_bytes: total,
        complete: true,
        repository,
        files: records,
    };
    stored.root_hash = root_hash(
        &stored
            .files
            .iter()
            .map(|f| f.manifest.clone())
            .collect::<Vec<_>>(),
    );
    if let Some(path) = path {
        let bytes = serde_json::to_vec(&stored).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_JSON_BYTES {
            return Err("snapshot_serialized_limit".into());
        }
        write_snapshot_manifest(&path, &bytes)?;
    }
    Ok(summary(&stored))
}
struct SnapshotTemporaryFile(PathBuf);

impl Drop for SnapshotTemporaryFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn write_snapshot_manifest(path: &Path, bytes: &[u8]) -> Result<(), String> {
    reject_links(path)?;
    fs::create_dir_all(path.parent().ok_or("snapshot_path_invalid")?)
        .map_err(|e| format!("snapshot_create_parent:{e}"))?;
    reject_links(path)?;
    let temp = path.with_file_name(format!(
        ".snapshot-{}-{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("snapshot_create_temp:{e}"))?;
    let temporary = SnapshotTemporaryFile(temp);
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    written.map_err(|e| format!("snapshot_write:{e}"))?;
    reject_links(path)?;
    // A same-directory hard link atomically publishes the complete manifest and
    // fails if the destination already exists, unlike a replacing rename.
    fs::hard_link(&temporary.0, path).map_err(|e| format!("snapshot_create_conflict:{e}"))?;
    Ok(())
}

#[cfg(test)]
fn load_snapshot(
    request: &ProjectSnapshotIdentityRequest,
) -> Result<(PathBuf, ProjectSnapshot, FileBytes), String> {
    load_snapshot_in_context(request, None)
}

fn load_snapshot_with_git(
    request: &ProjectSnapshotIdentityRequest,
    data_root: &Path,
) -> Result<(PathBuf, ProjectSnapshot, FileBytes), String> {
    load_snapshot_in_context(request, Some(data_root))
}

fn load_snapshot_in_context(
    request: &ProjectSnapshotIdentityRequest,
    data_root: Option<&Path>,
) -> Result<(PathBuf, ProjectSnapshot, FileBytes), String> {
    workflow_id(&request.workflow_id)?;
    let root = canonical_root(&request.project_dir)?;
    let path = snapshot_path(&root, &request.snapshot_path)?;
    let raw = read_bounded(&path, MAX_JSON_BYTES)?;
    let stored: StoredSnapshot = serde_json::from_slice(&raw)
        .map_err(|e| format!("snapshot_invalid_or_legacy_restart_workflow:{e}"))?;
    if stored.version != VERSION || !stored.complete {
        return Err("snapshot_version_or_completeness_invalid_restart_workflow".into());
    }
    if stored.workflow_id != request.workflow_id {
        return Err("snapshot_workflow_mismatch".into());
    }
    if canonical_root(&stored.project_dir)? != root {
        return Err("snapshot_project_mismatch".into());
    }
    if stored.file_count != stored.files.len() || stored.file_count > MAX_FILES {
        return Err("snapshot_file_count_invalid".into());
    }
    let repository = stored
        .repository
        .as_ref()
        .map(|repository| {
            let data_root = data_root.ok_or("snapshot_repository_context_required")?;
            let expected =
                crate::session_history::snapshot_repository_path(data_root, &path_string(&root))?;
            if repository != &expected {
                return Err("snapshot_repository_mismatch".to_string());
            }
            reject_links(Path::new(&expected))?;
            Ok(expected)
        })
        .transpose()?;
    let mut total = 0u64;
    let mut contents = BTreeMap::new();
    let mut keys = BTreeSet::new();
    for record in &stored.files {
        let file = &record.manifest;
        let target = project_path(&root, &file.relative_path)?;
        if identity_key(&file.absolute_path) != identity_key(&path_string(&target)) {
            return Err(format!(
                "snapshot_absolute_path_mismatch:{}",
                file.relative_path
            ));
        }
        if !keys.insert(identity_key(&file.relative_path)) {
            return Err(format!("snapshot_duplicate:{}", file.relative_path));
        }
        if file.bytes > MAX_FILE_BYTES {
            return Err("snapshot_content_size_invalid".into());
        }
        total = total
            .checked_add(file.bytes)
            .ok_or("snapshot_total_overflow")?;
        if total > MAX_TOTAL_BYTES {
            return Err("snapshot_total_limit".into());
        }
        let bytes = if let Some(oid) = &record.git_oid {
            let repository = repository.as_deref().ok_or("snapshot_repository_missing")?;
            crate::session_history::read_snapshot_blob(repository, oid)
                .map_err(|e| format!("snapshot_blob_invalid:{}:{e}", file.relative_path))?
        } else {
            if repository.is_some() {
                return Err(format!("snapshot_blob_missing:{}", file.relative_path));
            }
            let encoded = record
                .content_base64
                .as_deref()
                .ok_or("snapshot_content_missing")?;
            if encoded.len() as u64 != (file.bytes + 2) / 3 * 4 {
                return Err("snapshot_content_size_invalid".into());
            }
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| format!("snapshot_content_invalid:{e}"))?
        };
        if bytes.len() as u64 != file.bytes || hash_bytes(&bytes) != file.hash {
            return Err(format!("snapshot_content_corrupt:{}", file.relative_path));
        }
        contents.insert(file.relative_path.clone(), bytes);
    }
    let manifest = summary(&stored);
    if total != stored.total_bytes || root_hash(&manifest.files) != stored.root_hash {
        return Err("snapshot_manifest_corrupt".into());
    }
    Ok((root, manifest, contents))
}
fn current_hash(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) || !meta.is_file() => {
            Err("current_path_not_regular_file".into())
        }
        Ok(_) => Ok(Some(hash_bytes(&read_bounded(path, MAX_FILE_BYTES)?))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
fn verify_expected(path: &Path, expected: Option<&str>) -> Result<(), String> {
    if current_hash(path)?.as_deref() != expected {
        return Err(format!("conflict:{}", path_string(path)));
    }
    Ok(())
}
#[cfg(not(windows))]
fn replace_file(temp: &Path, target: &Path) -> Result<(), String> {
    fs::rename(temp, target).map_err(|e| format!("commit_file:{e}"))
}
#[cfg(windows)]
fn replace_file(temp: &Path, target: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(format!("commit_file:{}", std::io::Error::last_os_error()));
    }
    Ok(())
}
fn apply_restore_file(
    root: &Path,
    relative: &str,
    bytes: Option<&[u8]>,
    expected: Option<&str>,
) -> Result<(), String> {
    let target = project_path(root, relative)?;
    let Some(bytes) = bytes else {
        verify_expected(&target, expected)?;
        return fs::remove_file(&target).map_err(|e| format!("delete_failed:{e}"));
    };
    fs::create_dir_all(target.parent().ok_or("target_parent_missing")?)
        .map_err(|e| e.to_string())?;
    reject_links(&target)?;
    let temp = target.with_file_name(format!(
        ".restore-{}-{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| format!("create_temp:{e}"))?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("write_temp:{e}"))?;
        drop(file);
        reject_links(&target)?;
        verify_expected(&target, expected)?;
        if expected.is_none() {
            fs::hard_link(&temp, &target).map_err(|e| format!("create_conflict:{e}"))?;
        } else {
            replace_file(&temp, &target)?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(temp);
    result
}
#[cfg(test)]
fn restore_snapshot(request: ProjectRestoreRequest) -> Result<ProjectRestoreResult, String> {
    restore_snapshot_checked(request, None, || false)
}

fn restore_snapshot_checked(
    request: ProjectRestoreRequest,
    data_root: Option<&Path>,
    cancelled: impl Fn() -> bool,
) -> Result<ProjectRestoreResult, String> {
    if cancelled() {
        return Err("操作已取消".into());
    }
    let identity = ProjectSnapshotIdentityRequest {
        project_dir: request.project_dir,
        snapshot_path: request.snapshot_path,
        workflow_id: request.workflow_id,
    };
    let (root, _, originals) = load_snapshot_in_context(&identity, data_root)?;
    let current = collect_files(&root)?;
    let mut expected = BTreeMap::new();
    for item in request.expected_current_hashes {
        project_path(&root, &item.relative_path)?;
        if !originals.contains_key(&item.relative_path)
            && !current.contains_key(&item.relative_path)
        {
            return Err(format!("expected_unknown_path:{}", item.relative_path));
        }
        if expected
            .insert(item.relative_path.clone(), item.current_hash)
            .is_some()
        {
            return Err(format!("expected_duplicate:{}", item.relative_path));
        }
    }
    let mut operations = Vec::new();
    for relative in originals
        .keys()
        .chain(current.keys())
        .collect::<BTreeSet<_>>()
    {
        if originals.get(relative) == current.get(relative) {
            continue;
        }
        let provided = expected
            .get(relative)
            .ok_or_else(|| format!("expected_missing:{relative}"))?;
        let actual = current.get(relative).map(|bytes| hash_bytes(bytes));
        if actual.as_deref() != provided.as_deref() {
            return Err(format!("conflict:{relative}"));
        }
        if !originals.contains_key(relative) && !request.allow_create_deleted {
            return Err(format!("deletion_not_authorized:{relative}"));
        }
        validate_restore_target(&root, relative, originals.contains_key(relative))?;
        operations.push(relative.clone());
    }
    if cancelled() {
        return Err("操作已取消".into());
    }
    let mut restored = Vec::new();
    let mut deleted = Vec::new();
    let mut applied = 0;
    let result = (|| {
        for relative in &operations {
            let wanted = expected[relative].as_deref();
            let bytes = originals.get(relative).map(Vec::as_slice);
            apply_restore_file(&root, relative, bytes, wanted)?;
            // Record the commit before readback so verification failures also unwind it.
            applied += 1;
            let target = root.join(relative);
            if let Some(bytes) = bytes {
                if read_bounded(&target, MAX_FILE_BYTES)? != bytes {
                    return Err("restore_readback_mismatch".into());
                }
                restored.push(path_string(&target));
            } else {
                verify_expected(&target, None)?;
                deleted.push(path_string(&target));
            }
            if cancelled() {
                return Err("操作已取消".into());
            }
        }
        Ok::<(), String>(())
    })();
    if let Err(error) = result {
        let mut failures = Vec::new();
        for relative in operations[..applied].iter().rev() {
            // Undo only our own output; never overwrite a concurrent edit or recreation.
            let written = originals.get(relative).map(|bytes| hash_bytes(bytes));
            let before = current.get(relative).map(Vec::as_slice);
            let undo = apply_restore_file(&root, relative, before, written.as_deref())
                .and_then(|_| verify_expected(&root.join(relative), expected[relative].as_deref()));
            if let Err(reason) = undo {
                failures.push(format!("{relative}:{reason}"));
            }
        }
        return Err(if failures.is_empty() {
            format!("restore_apply_failed:{error}; rolled_back")
        } else {
            format!("restore_apply_failed:{error}; rollback_failed={failures:?}")
        });
    }
    Ok(ProjectRestoreResult {
        restored_count: restored.len(),
        deleted_count: deleted.len(),
        restored_files: restored,
        deleted_files: deleted,
    })
}
fn source_text(relative: &str, bytes: Option<&Vec<u8>>) -> Result<Option<String>, String> {
    let lower = relative.replace('\\', "/").to_ascii_lowercase();
    let source_txt = lower.ends_with(".txt") && lower.split('/').any(|part| part == "src");
    if !(source_txt || lower.ends_with(".e.txt") || lower.ends_with(".epl")) {
        return Ok(None);
    }
    let Some(bytes) = bytes else {
        return Ok(None);
    };
    if bytes.len() > MAX_SOURCE_TEXT_BYTES {
        return Err(format!("diff_source_text_limit:{relative}"));
    }
    Ok(Some(match String::from_utf8(bytes.clone()) {
        Ok(text) => text,
        Err(_) => encoding_rs::GBK.decode(bytes).0.into_owned(),
    }))
}
#[cfg(test)]
fn diff_snapshot(request: ProjectSnapshotIdentityRequest) -> Result<ProjectSnapshotDiff, String> {
    diff_snapshot_in_context(request, None)
}

fn diff_snapshot_in_context(
    request: ProjectSnapshotIdentityRequest,
    data_root: Option<&Path>,
) -> Result<ProjectSnapshotDiff, String> {
    let (root, snapshot, originals) = load_snapshot_in_context(&request, data_root)?;
    let current = collect_files(&root)?;
    let mut changes = Vec::new();
    let mut text_bytes = 0;
    for relative in originals
        .keys()
        .chain(current.keys())
        .collect::<BTreeSet<_>>()
    {
        let before = originals.get(relative);
        let after = current.get(relative);
        if before == after {
            continue;
        }
        let before_text = source_text(relative, before)?;
        let after_text = source_text(relative, after)?;
        text_bytes += before_text.as_ref().map_or(0, String::len)
            + after_text.as_ref().map_or(0, String::len);
        if text_bytes > 16_000_000 {
            return Err("diff_source_text_total_limit".into());
        }
        changes.push(ProjectSnapshotChange {
            path: path_string(&root.join(relative)),
            relative_path: relative.clone(),
            change_kind: if before.is_none() {
                "added"
            } else if after.is_none() {
                "deleted"
            } else {
                "modified"
            }
            .into(),
            before_hash: before.map(|b| hash_bytes(b)),
            after_hash: after.map(|b| hash_bytes(b)),
            before_bytes: before.map_or(0, |b| b.len() as u64),
            after_bytes: after.map_or(0, |b| b.len() as u64),
            before_text,
            after_text,
        });
    }
    Ok(ProjectSnapshotDiff { snapshot, changes })
}

struct SnapshotCancellation(std::sync::Arc<std::sync::atomic::AtomicBool>);
impl Drop for SnapshotCancellation {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Release);
    }
}

async fn locked_snapshot_task<T: Send + 'static>(
    request_id: Option<String>,
    action: impl FnOnce(std::sync::Arc<std::sync::atomic::AtomicBool>) -> Result<T, String>
        + Send
        + 'static,
) -> Result<T, String> {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let cancelled = Arc::new(AtomicBool::new(false));
    let _cancel_on_drop = SnapshotCancellation(cancelled.clone());
    crate::task_cancel::cancellable(request_id, async move {
        // Cancel the asynchronous queue before spawning a worker. The worker owns
        // the lock until it has actually stopped, even when its caller cancels.
        let guard = crate::local_files::FILE_WRITE_LOCK.lock().await;
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            if cancelled.load(Ordering::Acquire) {
                return Err("操作已取消".into());
            }
            action(cancelled)
        })
        .await
        .map_err(|e| format!("snapshot_task_failed:{e}"))?
    })
    .await
}

fn snapshot_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_local_data_dir()
        .map_err(|e| format!("snapshot_data_root:{e}"))
}

#[tauri::command]
pub async fn snapshot_project(
    app: tauri::AppHandle,
    request: ProjectSnapshotRequest,
    request_id: Option<String>,
) -> Result<ProjectSnapshot, String> {
    let data_root = snapshot_data_root(&app)?;
    locked_snapshot_task(request_id, move |_| {
        create_snapshot_with_git(request, &data_root)
    })
    .await
}
#[tauri::command]
pub async fn read_project_snapshot(
    app: tauri::AppHandle,
    request: ProjectSnapshotIdentityRequest,
    request_id: Option<String>,
) -> Result<ProjectSnapshot, String> {
    let data_root = snapshot_data_root(&app)?;
    locked_snapshot_task(request_id, move |_| {
        load_snapshot_with_git(&request, &data_root).map(|(_, snapshot, _)| snapshot)
    })
    .await
}
#[tauri::command]
pub async fn diff_project_snapshot(
    app: tauri::AppHandle,
    request: ProjectSnapshotIdentityRequest,
    request_id: Option<String>,
) -> Result<ProjectSnapshotDiff, String> {
    let data_root = snapshot_data_root(&app)?;
    locked_snapshot_task(request_id, move |_| {
        diff_snapshot_in_context(request, Some(&data_root))
    })
    .await
}
#[tauri::command]
pub async fn restore_project_snapshot(
    app: tauri::AppHandle,
    request: ProjectRestoreRequest,
    request_id: Option<String>,
) -> Result<ProjectRestoreResult, String> {
    let data_root = snapshot_data_root(&app)?;
    locked_snapshot_task(request_id, move |cancelled| {
        restore_snapshot_checked(request, Some(&data_root), || {
            cancelled.load(std::sync::atomic::Ordering::Acquire)
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "eaicoding-project-snapshot-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(root.join("代码")).unwrap();
        fs::create_dir_all(root.join("窗口")).unwrap();
        fs::create_dir_all(root.join("配置")).unwrap();
        fs::create_dir_all(root.join("资源")).unwrap();
        fs::write(
            root.join("代码/main.e.txt"),
            ".版本 2\r\n原始源码\r\n".as_bytes(),
        )
        .unwrap();
        fs::write(
            root.join("窗口/main.form.json"),
            r#"{"Name":"_启动窗口","Controls":[]}"#.as_bytes(),
        )
        .unwrap();
        fs::write(root.join("配置/system.config.json"), br#"{"Version":1}"#).unwrap();
        fs::write(root.join("资源/logo.bin"), [0, 1, 2, 255, 0, 9]).unwrap();
        let snapshot = root.join(".eagent/closed-loop/wf1.snapshot.json");
        (root, snapshot)
    }

    fn make_snapshot(root: &Path, snapshot: &Path) {
        let result = create_snapshot(ProjectSnapshotRequest {
            project_dir: path_string(root),
            snapshot_path: Some(path_string(snapshot)),
            workflow_id: "wf1".into(),
        })
        .unwrap();
        assert_eq!(result.workflow_id, "wf1");
        assert!(result.file_count >= 4);
        assert!(snapshot.exists());
    }

    fn current_expected(root: &Path) -> Vec<ExpectedCurrentHash> {
        collect_files(root)
            .unwrap()
            .into_iter()
            .map(|(relative, bytes)| ExpectedCurrentHash {
                relative_path: relative,
                current_hash: Some(hash_bytes(&bytes)),
            })
            .collect()
    }

    fn cleanup(root: &Path) {
        let _ = fs::remove_dir_all(root);
    }

    fn identity(root: &Path, snapshot: &Path) -> ProjectSnapshotIdentityRequest {
        ProjectSnapshotIdentityRequest {
            project_dir: path_string(root),
            snapshot_path: path_string(snapshot),
            workflow_id: "wf1".into(),
        }
    }

    fn make_git_snapshot(root: &Path, snapshot: &Path, data_root: &Path) -> ProjectSnapshot {
        create_snapshot_with_git(
            ProjectSnapshotRequest {
                project_dir: path_string(root),
                snapshot_path: Some(path_string(snapshot)),
                workflow_id: "wf1".into(),
            },
            data_root,
        )
        .unwrap()
    }

    #[test]
    fn git_manifest_is_lightweight_and_restores_original_binary_bytes() {
        let (root, snapshot) = fixture();
        let data_root = root.join(".eagent/test-app-local");
        fs::write(root.join("资源/large.bin"), vec![173; 8_000_001]).unwrap();
        let originals = collect_files(&root).unwrap();
        let created = make_git_snapshot(&root, &snapshot, &data_root);
        assert_eq!(created.version, 1);
        assert!(created.total_bytes > 8_000_000);
        let raw = fs::read(&snapshot).unwrap();
        assert!(raw.len() < 32_768);
        let json: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        let stored: StoredSnapshot = serde_json::from_slice(&raw).unwrap();
        let canonical = canonical_root(&path_string(&root)).unwrap();
        let expected_repository =
            crate::session_history::snapshot_repository_path(&data_root, &path_string(&canonical))
                .unwrap();
        assert_eq!(
            stored.repository.as_deref(),
            Some(expected_repository.as_str())
        );
        for record in json["files"].as_array().unwrap() {
            assert!(record.get("content_base64").is_none());
            assert_eq!(record["git_oid"].as_str().unwrap().len(), 40);
        }
        assert!(!root.join(".git").exists());
        let request = identity(&root, &snapshot);
        let (_, loaded, contents) = load_snapshot_with_git(&request, &data_root).unwrap();
        assert_eq!(loaded.root_hash, created.root_hash);
        assert_eq!(contents, originals);

        fs::write(root.join("资源/large.bin"), [0, 1, 2]).unwrap();
        fs::write(root.join("代码/main.e.txt"), b"changed").unwrap();
        fs::remove_file(root.join("窗口/main.form.json")).unwrap();
        fs::write(root.join("资源/new.bin"), [9, 8, 7]).unwrap();
        let diff = diff_snapshot_in_context(request, Some(&data_root)).unwrap();
        assert_eq!(diff.changes.len(), 4);
        let mut expected = current_expected(&root);
        expected.push(ExpectedCurrentHash {
            relative_path: "窗口/main.form.json".into(),
            current_hash: None,
        });
        let result = restore_snapshot_checked(
            ProjectRestoreRequest {
                project_dir: path_string(&root),
                snapshot_path: path_string(&snapshot),
                workflow_id: "wf1".into(),
                expected_current_hashes: expected,
                allow_create_deleted: true,
            },
            Some(&data_root),
            || false,
        )
        .unwrap();
        assert_eq!(result.restored_count, 3);
        assert_eq!(result.deleted_count, 1);
        assert_eq!(collect_files(&root).unwrap(), originals);
        cleanup(&root);
    }

    #[test]
    fn legacy_v1_base64_manifest_loads_without_creating_a_git_repository() {
        let (root, snapshot) = fixture();
        make_snapshot(&root, &snapshot);
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&snapshot).unwrap()).unwrap();
        assert!(json.get("repository").is_none());
        for record in json["files"].as_array().unwrap() {
            assert!(record.get("git_oid").is_none());
            assert!(record["content_base64"].is_string());
        }
        let data_root = root.join(".eagent/unused-app-local");
        let (_, manifest, contents) =
            load_snapshot_with_git(&identity(&root, &snapshot), &data_root).unwrap();
        assert_eq!(manifest.version, 1);
        assert_eq!(contents, collect_files(&root).unwrap());
        assert!(!data_root.exists());
        cleanup(&root);
    }

    #[test]
    fn git_manifest_corruption_is_rejected_before_any_restore_write() {
        let (root, snapshot) = fixture();
        let data_root = root.join(".eagent/test-app-local");
        make_git_snapshot(&root, &snapshot, &data_root);
        let original: serde_json::Value =
            serde_json::from_slice(&fs::read(&snapshot).unwrap()).unwrap();
        let mut mixed = original.clone();
        mixed["files"][1]["content_base64"] = serde_json::json!("invalid legacy content");
        fs::write(&snapshot, serde_json::to_vec(&mixed).unwrap()).unwrap();
        assert!(load_snapshot_with_git(&identity(&root, &snapshot), &data_root).is_ok());
        fs::write(root.join("代码/main.e.txt"), b"third-party edit").unwrap();
        let untouched = collect_files(&root).unwrap();
        let other_oid = original["files"][0]["git_oid"].clone();
        let cases = [
            ("git_oid", serde_json::Value::Null, "snapshot_blob_missing"),
            (
                "git_oid",
                serde_json::json!("invalid-oid"),
                "snapshot_blob_invalid",
            ),
            (
                "git_oid",
                serde_json::json!("0".repeat(40)),
                "snapshot_blob_invalid",
            ),
            ("git_oid", other_oid, "snapshot_content_corrupt"),
            (
                "hash",
                serde_json::json!("0".repeat(64)),
                "snapshot_content_corrupt",
            ),
            ("bytes", serde_json::json!(0), "snapshot_content_corrupt"),
        ];
        for (field, value, expected_error) in cases {
            let mut corrupt = original.clone();
            corrupt["files"][1][field] = value;
            // Valid legacy content must never hide a broken preferred Git blob.
            let relative = corrupt["files"][1]["relative_path"].as_str().unwrap();
            let original_bytes = fs::read(root.join(relative)).unwrap();
            corrupt["files"][1]["content_base64"] =
                serde_json::json!(base64::engine::general_purpose::STANDARD.encode(original_bytes));
            fs::write(&snapshot, serde_json::to_vec(&corrupt).unwrap()).unwrap();
            let error = restore_snapshot_checked(
                ProjectRestoreRequest {
                    project_dir: path_string(&root),
                    snapshot_path: path_string(&snapshot),
                    workflow_id: "wf1".into(),
                    expected_current_hashes: current_expected(&root),
                    allow_create_deleted: true,
                },
                Some(&data_root),
                || false,
            )
            .unwrap_err();
            assert!(error.contains(expected_error), "{field}: {error}");
            assert_eq!(collect_files(&root).unwrap(), untouched);
        }
        let mut corrupt = original;
        corrupt["root_hash"] = serde_json::json!("0".repeat(64));
        fs::write(&snapshot, serde_json::to_vec(&corrupt).unwrap()).unwrap();
        assert!(
            load_snapshot_with_git(&identity(&root, &snapshot), &data_root)
                .unwrap_err()
                .contains("snapshot_manifest_corrupt")
        );
        assert_eq!(collect_files(&root).unwrap(), untouched);
        cleanup(&root);
    }

    #[test]
    fn git_manifest_requires_trusted_app_root_and_project_repository_identity() {
        let (root, snapshot) = fixture();
        let data_root = root.join(".eagent/test-app-local");
        make_git_snapshot(&root, &snapshot, &data_root);
        let request = identity(&root, &snapshot);
        assert!(load_snapshot(&request)
            .unwrap_err()
            .contains("snapshot_repository_context_required"));
        let unused_data_root = root.join(".eagent/other-app-local");
        assert!(load_snapshot_with_git(&request, &unused_data_root)
            .unwrap_err()
            .contains("snapshot_repository_mismatch"));
        assert!(!unused_data_root.exists());

        let other_project = root.join(".eagent/other-project");
        fs::create_dir_all(&other_project).unwrap();
        let other_repository = crate::session_history::snapshot_repository_path(
            &data_root,
            &path_string(&canonical_root(&path_string(&other_project)).unwrap()),
        )
        .unwrap();
        let mut json: serde_json::Value =
            serde_json::from_slice(&fs::read(&snapshot).unwrap()).unwrap();
        json["repository"] = serde_json::json!(other_repository);
        fs::write(&snapshot, serde_json::to_vec(&json).unwrap()).unwrap();
        assert!(load_snapshot_with_git(&request, &data_root)
            .unwrap_err()
            .contains("snapshot_repository_mismatch"));
        assert!(!Path::new(&other_repository).exists());
        cleanup(&root);
    }

    #[test]
    fn snapshot_summary_without_manifest_does_not_create_a_git_repository() {
        let (root, _) = fixture();
        let data_root = root.join(".eagent/unused-app-local");
        let summary = create_snapshot_with_git(
            ProjectSnapshotRequest {
                project_dir: path_string(&root),
                snapshot_path: None,
                workflow_id: "wf1".into(),
            },
            &data_root,
        )
        .unwrap();
        assert!(summary.complete);
        assert_eq!(summary.file_count, 4);
        assert!(!data_root.exists());
        cleanup(&root);
    }

    #[test]
    fn atomic_manifest_publish_preserves_existing_file_and_cleans_temporary_file() {
        let (root, snapshot) = fixture();
        write_snapshot_manifest(&snapshot, b"complete original").unwrap();
        let parent = snapshot.parent().unwrap();
        assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
        assert!(write_snapshot_manifest(&snapshot, b"replacement")
            .unwrap_err()
            .contains("snapshot_create_conflict"));
        assert_eq!(fs::read(&snapshot).unwrap(), b"complete original");
        assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
        cleanup(&root);
    }

    #[test]
    fn stale_batch_conflict_writes_zero_files() {
        let (root, snapshot) = fixture();
        make_snapshot(&root, &snapshot);
        let before_config = fs::read(root.join("配置/system.config.json")).unwrap();
        let mut expected = current_expected(&root);
        fs::write(root.join("代码/main.e.txt"), "外部编辑".as_bytes()).unwrap();
        let request = ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: std::mem::take(&mut expected),
            allow_create_deleted: false,
        };
        let error = restore_snapshot(request).unwrap_err();
        assert!(error.starts_with("conflict:"));
        assert_eq!(
            fs::read(root.join("配置/system.config.json")).unwrap(),
            before_config
        );
        assert_eq!(
            fs::read(root.join("代码/main.e.txt")).unwrap(),
            "外部编辑".as_bytes()
        );
        cleanup(&root);
    }

    #[test]
    fn cancelled_restore_undoes_writes_creations_and_deletions() {
        let (root, snapshot) = fixture();
        fs::write(root.join("a.txt"), b"original").unwrap();
        fs::write(root.join("b.txt"), b"original").unwrap();
        make_snapshot(&root, &snapshot);
        fs::write(root.join("a.txt"), b"changed").unwrap();
        fs::remove_file(root.join("b.txt")).unwrap();
        fs::write(root.join("c.bin"), [0, 255]).unwrap();
        let before = collect_files(&root).unwrap();
        let mut expected = current_expected(&root);
        expected.push(ExpectedCurrentHash {
            relative_path: "b.txt".into(),
            current_hash: None,
        });
        let request = ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: expected,
            allow_create_deleted: true,
        };
        let error =
            restore_snapshot_checked(request, None, || !root.join("c.bin").exists()).unwrap_err();
        assert!(error.contains("操作已取消"), "{error}");
        assert_eq!(collect_files(&root).unwrap(), before);
        cleanup(&root);
    }

    #[test]
    fn late_restore_conflict_preserves_external_changes_during_rollback() {
        let (root, snapshot) = fixture();
        make_snapshot(&root, &snapshot);
        for name in ["a.txt", "b.txt", "z.txt"] {
            fs::write(root.join(name), b"new").unwrap();
        }
        let request = ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: current_expected(&root),
            allow_create_deleted: true,
        };
        let error = restore_snapshot_checked(request, None, || {
            if !root.join("b.txt").exists() {
                fs::write(root.join("b.txt"), b"external").unwrap();
                fs::write(root.join("z.txt"), b"external").unwrap();
            }
            false
        })
        .unwrap_err();
        assert!(error.contains("conflict:"), "{error}");
        assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"new");
        assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"external");
        assert_eq!(fs::read(root.join("z.txt")).unwrap(), b"external");
        assert!(
            error.contains("rollback_failed") && error.contains("b.txt"),
            "{error}"
        );
        cleanup(&root);
    }

    #[test]
    fn file_to_directory_collision_is_rejected_before_any_restore_write() {
        let (root, snapshot) = fixture();
        let early_file = root.join("a.txt");
        let collision_file = root.join("z.txt");
        fs::write(&early_file, b"original a").unwrap();
        fs::write(&collision_file, b"original z").unwrap();
        make_snapshot(&root, &snapshot);

        fs::write(&early_file, b"changed a").unwrap();
        fs::remove_file(&collision_file).unwrap();
        fs::create_dir(&collision_file).unwrap();
        fs::write(collision_file.join("child.txt"), b"third-party child").unwrap();
        let mut expected = current_expected(&root);
        expected.push(ExpectedCurrentHash {
            relative_path: "z.txt".into(),
            current_hash: None,
        });

        let error = restore_snapshot(ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: expected,
            allow_create_deleted: true,
        })
        .unwrap_err();

        assert!(
            error.contains("restore_target_not_regular:z.txt"),
            "{error}"
        );
        assert_eq!(fs::read(&early_file).unwrap(), b"changed a");
        assert_eq!(
            fs::read(collision_file.join("child.txt")).unwrap(),
            b"third-party child"
        );
        cleanup(&root);
    }

    #[test]
    fn binary_form_config_and_source_add_delete_restore_original_bytes() {
        let (root, snapshot) = fixture();
        make_snapshot(&root, &snapshot);
        let original_source = fs::read(root.join("代码/main.e.txt")).unwrap();
        let original_form = fs::read(root.join("窗口/main.form.json")).unwrap();
        let original_config = fs::read(root.join("配置/system.config.json")).unwrap();
        let original_binary = fs::read(root.join("资源/logo.bin")).unwrap();
        fs::write(root.join("代码/main.e.txt"), "修改后".as_bytes()).unwrap();
        fs::remove_file(root.join("窗口/main.form.json")).unwrap();
        fs::write(root.join("配置/system.config.json"), br#"{"Version":2}"#).unwrap();
        fs::write(root.join("资源/logo.bin"), [9, 8, 7]).unwrap();
        fs::write(root.join("资源/new.bin"), [4, 3, 2, 1]).unwrap();
        let mut expected = current_expected(&root);
        expected.push(ExpectedCurrentHash {
            relative_path: "窗口/main.form.json".into(),
            current_hash: None,
        });
        let result = restore_snapshot(ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: expected,
            allow_create_deleted: true,
        })
        .unwrap();
        assert_eq!(result.restored_count, 4);
        assert_eq!(result.deleted_count, 1);
        assert_eq!(
            fs::read(root.join("代码/main.e.txt")).unwrap(),
            original_source
        );
        assert_eq!(
            fs::read(root.join("窗口/main.form.json")).unwrap(),
            original_form
        );
        assert_eq!(
            fs::read(root.join("配置/system.config.json")).unwrap(),
            original_config
        );
        assert_eq!(
            fs::read(root.join("资源/logo.bin")).unwrap(),
            original_binary
        );
        assert!(!root.join("资源/new.bin").exists());
        cleanup(&root);
    }

    #[test]
    fn corrupt_later_snapshot_record_fails_before_first_write() {
        let (root, snapshot) = fixture();
        make_snapshot(&root, &snapshot);
        let first_path = root.join("代码/main.e.txt");
        let first_before = fs::read(&first_path).unwrap();
        let raw = fs::read(&snapshot).unwrap();
        let mut stored: StoredSnapshot = serde_json::from_slice(&raw).unwrap();
        assert!(stored.files.len() >= 2);
        let damaged = vec![0; stored.files[1].manifest.bytes as usize];
        stored.files[1].content_base64 =
            Some(base64::engine::general_purpose::STANDARD.encode(damaged));
        fs::write(&snapshot, serde_json::to_vec(&stored).unwrap()).unwrap();
        let error = restore_snapshot(ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: current_expected(&root),
            allow_create_deleted: true,
        })
        .unwrap_err();
        assert!(
            error.contains("snapshot_content_corrupt")
                || error.contains("snapshot_manifest_corrupt")
                || error.contains("snapshot_content_size_invalid")
        );
        assert_eq!(fs::read(first_path).unwrap(), first_before);
        cleanup(&root);
    }

    #[test]
    fn native_sources_keep_text_diffs_and_opaque_metadata_restores_byte_for_byte() {
        let (root, snapshot) = fixture();
        for dir in ["src", "project", "ecom/module/src"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let files = [
            ("src/main.txt", b"old source".as_slice()),
            ("ecom/module/src/code.txt", b"old module".as_slice()),
            ("src/window.xml", b"<window />".as_slice()),
            ("project/.native_source.bin", &[0, 255, 1]),
            ("project/.native_symbol_map.json", b"{\"id\":1}".as_slice()),
        ];
        for (relative, bytes) in files {
            fs::write(root.join(relative), bytes).unwrap();
        }
        make_snapshot(&root, &snapshot);
        for (relative, _) in files {
            fs::write(root.join(relative), b"changed").unwrap();
        }
        let diff = diff_snapshot(ProjectSnapshotIdentityRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
        })
        .unwrap();
        for change in &diff.changes {
            let source = change.relative_path.ends_with(".txt");
            assert_eq!(change.before_text.is_some(), source);
            assert_eq!(change.after_text.is_some(), source);
        }
        restore_snapshot(ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: current_expected(&root),
            allow_create_deleted: false,
        })
        .unwrap();
        for (relative, bytes) in files {
            assert_eq!(fs::read(root.join(relative)).unwrap(), bytes);
        }
        cleanup(&root);
    }

    #[test]
    fn source_diff_rejects_text_larger_than_eight_megabytes() {
        let large = vec![b'a'; MAX_SOURCE_TEXT_BYTES + 1];
        assert!(source_text("代码/main.e.txt", Some(&large)).is_err());
    }

    #[test]
    fn queued_snapshot_cancellation_never_runs_the_worker() {
        tauri::async_runtime::block_on(async {
            use std::sync::{
                atomic::{AtomicBool, Ordering},
                Arc,
            };
            let guard = crate::local_files::FILE_WRITE_LOCK.lock().await;
            let request = format!("snapshot-queued-{}", rand::random::<u64>());
            let started = Arc::new(AtomicBool::new(false));
            let signal = started.clone();
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let id = request.clone();
            let task = tokio::spawn(async move {
                let _ = ready_tx.send(());
                locked_snapshot_task(Some(id), move |_| {
                    signal.store(true, Ordering::SeqCst);
                    Ok(())
                })
                .await
            });
            ready_rx.await.unwrap();
            tokio::task::yield_now().await;
            crate::task_cancel::cancel_agent_task(request).unwrap();
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(2), task)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_err()
            );
            drop(guard);
            tokio::task::yield_now().await;
            assert!(!started.load(Ordering::SeqCst));
        });
    }

    #[test]
    fn snapshot_larger_than_text_read_budget_roundtrips_original_bytes() {
        let (root, snapshot) = fixture();
        let path = root.join("资源/large.bin");
        let original = vec![173; 8_000_001];
        fs::write(&path, &original).unwrap();
        make_snapshot(&root, &snapshot);
        assert!(fs::metadata(&snapshot).unwrap().len() > 8_000_000);
        let identity = ProjectSnapshotIdentityRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
        };
        let (_, manifest, _) = load_snapshot(&identity).unwrap();
        assert!(manifest.total_bytes > 8_000_000);
        fs::write(&path, [1, 2, 3]).unwrap();
        restore_snapshot(ProjectRestoreRequest {
            project_dir: path_string(&root),
            snapshot_path: path_string(&snapshot),
            workflow_id: "wf1".into(),
            expected_current_hashes: current_expected(&root),
            allow_create_deleted: false,
        })
        .unwrap();
        assert_eq!(fs::read(path).unwrap(), original);
        cleanup(&root);
    }

    #[cfg(unix)]
    #[test]
    fn ancestor_symlink_is_rejected() {
        use std::os::unix::fs::symlink;
        let (root, _) = fixture();
        let outside = root.with_file_name(format!(
            "{}-outside",
            root.file_name().unwrap().to_string_lossy()
        ));
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, root.join("link")).unwrap();
        assert!(project_path(&root, "link/escape.txt").is_err());
        cleanup(&root);
        cleanup(&outside);
    }
}
