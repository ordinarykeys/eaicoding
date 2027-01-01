use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const PARSE_RUNS_DIR: &str = "parse-runs";
const RUN_STATE_FILE: &str = ".parse-run-state.json";
const RUN_STATE_VERSION: u8 = 1;
const SUCCESS_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const FAILURE_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const MAX_CACHE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SCAN_ENTRIES: usize = 100_000;
const MAX_SCAN_DEPTH: usize = 128;

static ACTIVE_PARSE_RUNS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
static CLEANUP_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupParseCacheRequest {
    // Required: the caller may invoke maintenance only after collecting ALL session/history roots.
    pub protected_paths: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupParseCacheResult {
    pub removed_directories: u64,
    pub freed_bytes: u64,
    pub skipped: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RunState {
    version: u8,
    success: bool,
    completed_at: u64,
}

/// Owns the active registration from directory creation until completion or cancellation.
/// A missing/unreadable marker is unknown, so even failure to write the marker preserves the run.
pub(crate) struct ParseRunLease {
    path: PathBuf,
    success: bool,
}

impl ParseRunLease {
    pub(crate) fn create(data_dir: &Path) -> Result<Self, String> {
        reject_link_ancestors(data_dir)?;
        fs::create_dir_all(data_dir).map_err(|error| format!("parse_cache_data_dir:{error}"))?;
        let _data_pins = pin_ancestry(data_dir)?;
        let runs = data_dir.join(PARSE_RUNS_DIR);
        match fs::create_dir(&runs) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(format!("parse_cache_root:{error}")),
        }
        let _runs_pin = pin_directory(&runs)?;
        let runs = fs::canonicalize(&runs).map_err(|error| format!("parse_cache_root:{error}"))?;
        let mut active = ACTIVE_PARSE_RUNS
            .lock()
            .map_err(|_| "parse_cache_active_unavailable")?;
        for _ in 0..8 {
            let path = runs.join(format!(
                "{}-{:016x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            match fs::create_dir(&path) {
                Ok(()) => {
                    active.insert(path.clone());
                    return Ok(Self {
                        path,
                        success: false,
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(format!("parse_cache_create_run:{error}")),
            }
        }
        Err("parse_cache_unique_run_unavailable".into())
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn mark_success(&mut self) {
        self.success = true;
    }
}

impl Drop for ParseRunLease {
    fn drop(&mut self) {
        // Keep the active registration until the final marker has been written.
        let mut active = ACTIVE_PARSE_RUNS
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let _ = (|| -> Result<(), String> {
            let _pins = pin_ancestry(&self.path)?;
            let completed_at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_secs();
            let state = RunState {
                version: RUN_STATE_VERSION,
                success: self.success,
                completed_at,
            };
            let bytes = serde_json::to_vec(&state).map_err(|error| error.to_string())?;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(self.path.join(RUN_STATE_FILE))
                .map_err(|error| error.to_string())?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|error| error.to_string())
        })();
        active.remove(&self.path);
    }
}

#[derive(Clone, Copy)]
struct CleanupPolicy {
    success_ttl: Duration,
    failure_ttl: Duration,
    max_bytes: u64,
}

impl Default for CleanupPolicy {
    fn default() -> Self {
        Self {
            success_ttl: SUCCESS_TTL,
            failure_ttl: FAILURE_TTL,
            max_bytes: MAX_CACHE_BYTES,
        }
    }
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT, including junctions
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

struct DirectoryPin {
    _file: File,
}

fn pin_directory(path: &Path) -> Result<DirectoryPin, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open the directory itself, reject reparse points, and deny ancestor renames/deletes
        // while its children are scanned or removed. Never request DELETE sharing.
        options
            .custom_flags(0x0200_0000 | 0x0020_0000)
            .share_mode(0x1 | 0x2);
    }
    let file = options
        .open(path)
        .map_err(|error| format!("parse_cache_open_directory:{}:{error}", path.display()))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    let named = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if is_link(&metadata) || is_link(&named) || !metadata.is_dir() || !named.is_dir() {
        return Err(format!(
            "parse_cache_link_or_non_directory:{}",
            path.display()
        ));
    }
    Ok(DirectoryPin { _file: file })
}

fn reject_link_ancestors(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => {
                return Err(format!(
                    "parse_cache_link_or_non_directory:{}",
                    ancestor.display()
                ))
            }
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(format!("parse_cache_ancestor:{error}")),
        }
    }
    Ok(())
}

fn pin_ancestry(path: &Path) -> Result<Vec<DirectoryPin>, String> {
    let mut ancestors: Vec<_> = path
        .ancestors()
        .filter(|path| !path.as_os_str().is_empty())
        .collect();
    ancestors.reverse();
    ancestors.into_iter().map(pin_directory).collect()
}

fn valid_run_name(name: &str) -> bool {
    let Some((pid, random)) = name.split_once('-') else {
        return false;
    };
    !pid.is_empty()
        && pid.bytes().all(|byte| byte.is_ascii_digit())
        && pid.parse::<u32>().is_ok_and(|pid| pid > 0)
        && random.len() == 16
        && random.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn absolute_normalized(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("parse_cache_protected_path_must_be_absolute".into());
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                if normalized.file_name().is_none() || !normalized.pop() {
                    return Err("parse_cache_protected_path_invalid".into());
                }
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    Ok(normalized)
}

fn resolve_existing_prefix(path: &Path) -> Result<PathBuf, String> {
    let mut cursor = absolute_normalized(path)?;
    let mut missing = Vec::new();
    loop {
        match fs::canonicalize(&cursor) {
            Ok(mut resolved) => {
                for component in missing.iter().rev() {
                    resolved.push(component);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                missing.push(
                    cursor
                        .file_name()
                        .ok_or("parse_cache_protected_path_unresolved")?
                        .to_os_string(),
                );
                if !cursor.pop() {
                    return Err("parse_cache_protected_path_unresolved".into());
                }
            }
            Err(error) => return Err(format!("parse_cache_protected_path_unresolved:{error}")),
        }
    }
}

fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    let text = {
        let text = text
            .strip_prefix(r"\\?\UNC\")
            .map(|suffix| format!(r"\\{suffix}"))
            .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned());
        text.replace('\\', "/").to_ascii_lowercase()
    };
    #[cfg(not(windows))]
    let text = text.into_owned();
    text.trim_end_matches('/').to_owned()
}

fn contains_path(parent: &str, child: &str) -> bool {
    parent == child
        || child
            .strip_prefix(parent)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn protected_run(run: &str, protected: &[String]) -> bool {
    protected
        .iter()
        .any(|path| contains_path(run, path) || contains_path(path, run))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SnapshotNode {
    directory: bool,
    bytes: u64,
    modified: SystemTime,
}

fn snapshot_node(path: &Path) -> Result<SnapshotNode, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if is_link(&metadata) || (!metadata.is_dir() && !metadata.is_file()) {
        return Err(format!(
            "parse_cache_link_or_special_file:{}",
            path.display()
        ));
    }
    Ok(SnapshotNode {
        directory: metadata.is_dir(),
        bytes: if metadata.is_file() {
            metadata.len()
        } else {
            0
        },
        modified: metadata.modified().map_err(|error| error.to_string())?,
    })
}

type RunSnapshot = BTreeMap<PathBuf, SnapshotNode>;

fn scan_directory(
    path: &Path,
    snapshot: &mut RunSnapshot,
    total: &mut u64,
    depth: usize,
) -> Result<(), String> {
    if snapshot.len() >= MAX_SCAN_ENTRIES || depth > MAX_SCAN_DEPTH {
        return Err("parse_cache_scan_limit".into());
    }
    let node = snapshot_node(path)?;
    *total = total
        .checked_add(node.bytes)
        .ok_or("parse_cache_size_overflow")?;
    let directory = node.directory;
    snapshot.insert(path.to_path_buf(), node);
    if directory {
        let _pin = pin_directory(path)?;
        for entry in fs::read_dir(path).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            scan_directory(&entry.path(), snapshot, total, depth + 1)?;
        }
    }
    Ok(())
}

fn scan_run(path: &Path) -> Result<(RunSnapshot, u64), String> {
    let mut snapshot = BTreeMap::new();
    let mut total = 0;
    scan_directory(path, &mut snapshot, &mut total, 0)?;
    if !snapshot.get(path).is_some_and(|node| node.directory) {
        return Err("parse_cache_run_not_directory".into());
    }
    Ok((snapshot, total))
}

fn read_run_state(path: &Path, now: u64) -> Option<RunState> {
    let marker = path.join(RUN_STATE_FILE);
    let metadata = fs::symlink_metadata(&marker).ok()?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() > 1024 {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options.open(marker).ok()?;
    if is_link(&file.metadata().ok()?) {
        return None;
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(1025)
        .read_to_end(&mut bytes)
        .ok()?;
    let state: RunState = serde_json::from_slice(&bytes).ok()?;
    (state.version == RUN_STATE_VERSION && state.completed_at <= now).then_some(state)
}

fn remove_scanned_directory(
    path: &Path,
    snapshot: &RunSnapshot,
    freed: &mut u64,
) -> Result<(), String> {
    let pin = pin_directory(path)?;
    if snapshot.get(path) != Some(&snapshot_node(path)?) {
        return Err("parse_cache_changed_before_delete".into());
    }
    let mut children = fs::read_dir(path)
        .map_err(|error| error.to_string())?
        .map(|entry| {
            entry
                .map(|entry| entry.path())
                .map_err(|error| error.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    children.sort();
    let expected: Vec<_> = snapshot
        .keys()
        .filter(|entry| entry.parent() == Some(path))
        .cloned()
        .collect();
    if children != expected {
        return Err("parse_cache_changed_before_delete".into());
    }
    for child in children {
        let node = snapshot.get(&child).ok_or("parse_cache_unscanned_path")?;
        if node != &snapshot_node(&child)? {
            return Err("parse_cache_changed_before_delete".into());
        }
        if node.directory {
            remove_scanned_directory(&child, snapshot, freed)?;
        } else {
            // remove_file unlinks this entry; it never traverses a file link. Ancestors remain pinned.
            fs::remove_file(&child).map_err(|error| error.to_string())?;
            *freed = freed.saturating_add(node.bytes);
        }
    }
    drop(pin);
    // The parent is still pinned. remove_dir is deliberately non-recursive, even after a race.
    fs::remove_dir(path).map_err(|error| error.to_string())
}

struct Candidate {
    path: PathBuf,
    state: RunState,
    snapshot: RunSnapshot,
}

fn cleanup_parse_cache_at(
    data_dir: &Path,
    protected_paths: &[String],
    now: SystemTime,
    policy: CleanupPolicy,
) -> Result<CleanupParseCacheResult, String> {
    let _cleanup = CLEANUP_LOCK
        .lock()
        .map_err(|_| "parse_cache_cleanup_unavailable")?;
    let mut result = CleanupParseCacheResult::default();
    match fs::symlink_metadata(data_dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(result),
        Err(error) => return Err(format!("parse_cache_data_dir:{error}")),
        Ok(_) => (),
    }
    let _data_pins = pin_ancestry(data_dir)?;
    let runs = data_dir.join(PARSE_RUNS_DIR);
    match fs::symlink_metadata(&runs) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(result),
        Err(error) => return Err(format!("parse_cache_root:{error}")),
        Ok(_) => (),
    }
    let _runs_pin = pin_directory(&runs)?;
    let runs = fs::canonicalize(runs).map_err(|error| error.to_string())?;
    let now = now
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_secs();
    let mut protected = Vec::new();
    for value in protected_paths {
        let path = absolute_normalized(Path::new(value))?;
        protected.push(path_key(&path));
        // Resolve aliases and missing descendants too. Any unresolved reference aborts before deletion.
        protected.push(path_key(&resolve_existing_prefix(&path)?));
    }
    let active = ACTIVE_PARSE_RUNS
        .lock()
        .map_err(|_| "parse_cache_active_unavailable")?
        .clone();
    // Complete the top-level enumeration before deleting anything.
    let entries = fs::read_dir(&runs)
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut candidates = Vec::new();
    let mut total = 0u64;
    let mut quota_complete = true;
    for entry in entries {
        let path = entry.path();
        if !entry.file_name().to_str().is_some_and(valid_run_name) {
            result.skipped += 1;
            continue;
        }
        let (snapshot, bytes) = match scan_run(&path) {
            Ok(value) => value,
            Err(_) => {
                result.skipped += 1;
                quota_complete = false;
                continue;
            }
        };
        total = total
            .checked_add(bytes)
            .ok_or("parse_cache_size_overflow")?;
        if active.contains(&path) || protected_run(&path_key(&path), &protected) {
            result.skipped += 1;
            continue;
        }
        let Some(state) = read_run_state(&path, now) else {
            result.skipped += 1;
            continue;
        };
        candidates.push(Candidate {
            path,
            state,
            snapshot,
        });
    }
    candidates.sort_by(|a, b| {
        a.state
            .completed_at
            .cmp(&b.state.completed_at)
            .then_with(|| a.path.cmp(&b.path))
    });
    for candidate in candidates {
        let ttl = if candidate.state.success {
            policy.success_ttl
        } else {
            policy.failure_ttl
        };
        let expired = now - candidate.state.completed_at >= ttl.as_secs();
        // Failure diagnostics keep their seven-day retention even under pressure, hence a soft cap.
        let pressure = quota_complete && total > policy.max_bytes && candidate.state.success;
        if !expired && !pressure {
            result.skipped += 1;
            continue;
        }
        let active = ACTIVE_PARSE_RUNS
            .lock()
            .map_err(|_| "parse_cache_active_unavailable")?;
        if active.contains(&candidate.path) {
            result.skipped += 1;
            continue;
        }
        let fresh = scan_run(&candidate.path);
        if !fresh
            .as_ref()
            .is_ok_and(|(snapshot, _)| snapshot == &candidate.snapshot)
        {
            result.skipped += 1;
            continue;
        }
        let previous_freed = result.freed_bytes;
        match remove_scanned_directory(
            &candidate.path,
            &candidate.snapshot,
            &mut result.freed_bytes,
        ) {
            Ok(()) => result.removed_directories += 1,
            Err(_) => result.skipped += 1,
        }
        total = total.saturating_sub(result.freed_bytes - previous_freed);
        drop(active);
    }
    Ok(result)
}

#[tauri::command]
pub async fn cleanup_parse_cache(
    app: AppHandle,
    request: CleanupParseCacheRequest,
) -> Result<CleanupParseCacheResult, String> {
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("parse_cache_data_dir:{error}"))?;
    tokio::task::spawn_blocking(move || {
        cleanup_parse_cache_at(
            &data_dir,
            &request.protected_paths,
            SystemTime::now(),
            CleanupPolicy::default(),
        )
    })
    .await
    .map_err(|error| format!("parse_cache_cleanup_task:{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 2_000_000_000;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "eaicoding-parse-cache-test-{}-{:016x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir(&path).unwrap();
            fs::create_dir(path.join(PARSE_RUNS_DIR)).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }

        fn run(&self, index: u64, success: Option<bool>, age: u64, bytes: usize) -> PathBuf {
            let path = self.0.join(PARSE_RUNS_DIR).join(format!("1-{index:016x}"));
            fs::create_dir(&path).unwrap();
            fs::write(path.join("parsed.txt"), vec![b'x'; bytes]).unwrap();
            if let Some(success) = success {
                write_state(&path, success, NOW - age);
            }
            path
        }

        fn cleanup(&self, protected: &[String], policy: CleanupPolicy) -> CleanupParseCacheResult {
            cleanup_parse_cache_at(
                &self.0,
                protected,
                UNIX_EPOCH + Duration::from_secs(NOW),
                policy,
            )
            .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_state(path: &Path, success: bool, completed_at: u64) {
        let state = RunState {
            version: RUN_STATE_VERSION,
            success,
            completed_at,
        };
        fs::write(
            path.join(RUN_STATE_FILE),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn ttl_separates_success_from_failure_and_preserves_unknown_runs() {
        let fixture = Fixture::new();
        let old_success = fixture.run(1, Some(true), SUCCESS_TTL.as_secs(), 31);
        let new_success = fixture.run(2, Some(true), SUCCESS_TTL.as_secs() - 1, 32);
        let old_failure = fixture.run(3, Some(false), FAILURE_TTL.as_secs(), 33);
        let new_failure = fixture.run(4, Some(false), FAILURE_TTL.as_secs() - 1, 34);
        let unknown = fixture.run(5, None, FAILURE_TTL.as_secs() * 2, 35);
        let corrupt = fixture.run(6, Some(true), SUCCESS_TTL.as_secs() * 2, 36);
        fs::write(corrupt.join(RUN_STATE_FILE), b"broken state").unwrap();
        let future = fixture.run(7, None, 0, 37);
        write_state(&future, true, NOW + 1);
        for name in ["eroot", "user-modules"] {
            fs::create_dir(fixture.0.join(name)).unwrap();
            fs::write(fixture.0.join(name).join("keep.txt"), b"user data").unwrap();
        }
        let project = fixture.0.join(PARSE_RUNS_DIR).join("project-files");
        fs::create_dir(&project).unwrap();
        fs::write(project.join("source.e"), b"project source").unwrap();
        let expected_bytes = scan_run(&old_success).unwrap().1 + scan_run(&old_failure).unwrap().1;
        let result = fixture.cleanup(&[], CleanupPolicy::default());
        assert_eq!(result.removed_directories, 2);
        assert_eq!(result.freed_bytes, expected_bytes);
        assert!(!old_success.exists() && !old_failure.exists());
        for path in [
            &new_success,
            &new_failure,
            &unknown,
            &corrupt,
            &future,
            &project,
        ] {
            assert!(path.exists(), "{}", path.display());
        }
        for name in ["eroot", "user-modules"] {
            assert_eq!(
                fs::read(fixture.0.join(name).join("keep.txt")).unwrap(),
                b"user data"
            );
        }
    }

    #[test]
    fn active_lease_prevents_even_expired_or_over_budget_cleanup_and_releases_on_drop() {
        let fixture = Fixture::new();
        let lease = ParseRunLease::create(&fixture.0).unwrap();
        let path = lease.path().to_path_buf();
        fs::write(path.join("parsed.txt"), b"in flight").unwrap();
        write_state(&path, true, NOW - SUCCESS_TTL.as_secs() * 2);
        let result = fixture.cleanup(
            &[],
            CleanupPolicy {
                max_bytes: 0,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 0);
        assert!(path.exists());
        drop(lease);
        let result = fixture.cleanup(&[], CleanupPolicy::default());
        assert_eq!(result.removed_directories, 1);
        assert!(!path.exists());
    }

    #[test]
    fn lease_records_failure_on_cancellation_and_success_only_after_marking() {
        let fixture = Fixture::new();
        let failed = ParseRunLease::create(&fixture.0).unwrap();
        let failed_path = failed.path().to_path_buf();
        drop(failed);
        let mut success = ParseRunLease::create(&fixture.0).unwrap();
        let success_path = success.path().to_path_buf();
        success.mark_success();
        drop(success);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 1;
        assert!(!read_run_state(&failed_path, now).unwrap().success);
        assert!(read_run_state(&success_path, now).unwrap().success);
        assert!(!ACTIVE_PARSE_RUNS.lock().unwrap().contains(&failed_path));
        assert!(!ACTIVE_PARSE_RUNS.lock().unwrap().contains(&success_path));
    }

    #[test]
    fn session_and_history_references_protect_files_directories_and_missing_descendants() {
        let fixture = Fixture::new();
        let by_file = fixture.run(1, Some(true), SUCCESS_TTL.as_secs() * 2, 20);
        let by_root = fixture.run(2, Some(true), SUCCESS_TTL.as_secs() * 2, 20);
        let by_missing = fixture.run(3, Some(true), SUCCESS_TTL.as_secs() * 2, 20);
        let unreferenced = fixture.run(4, Some(true), SUCCESS_TTL.as_secs() * 2, 20);
        let protected = vec![
            by_file.join("parsed.txt").to_string_lossy().into_owned(),
            by_root.to_string_lossy().into_owned(),
            by_missing
                .join("deleted/sub/file.e")
                .to_string_lossy()
                .into_owned(),
        ];
        let result = fixture.cleanup(
            &protected,
            CleanupPolicy {
                max_bytes: 0,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 1);
        assert!(by_file.exists() && by_root.exists() && by_missing.exists());
        assert!(!unreferenced.exists());
        assert_eq!(
            fixture
                .cleanup(
                    &[fixture.0.to_string_lossy().into_owned()],
                    CleanupPolicy::default()
                )
                .removed_directories,
            0
        );
    }

    #[test]
    fn invalid_protection_aborts_before_any_deletion() {
        let fixture = Fixture::new();
        let old = fixture.run(1, Some(true), SUCCESS_TTL.as_secs() * 2, 10);
        let result = cleanup_parse_cache_at(
            &fixture.0,
            &["relative-reference".into()],
            UNIX_EPOCH + Duration::from_secs(NOW),
            CleanupPolicy::default(),
        );
        assert!(result.is_err());
        assert!(old.exists());
    }

    #[test]
    fn capacity_removes_oldest_success_incrementally_but_keeps_recent_failure_diagnostics() {
        let fixture = Fixture::new();
        let oldest = fixture.run(1, Some(true), 300, 100);
        let middle = fixture.run(2, Some(true), 200, 100);
        let newest = fixture.run(3, Some(true), 100, 100);
        let failure = fixture.run(4, Some(false), 400, 500);
        let oldest_bytes = scan_run(&oldest).unwrap().1;
        let remaining_bytes = [&middle, &newest, &failure]
            .iter()
            .map(|path| scan_run(path).unwrap().1)
            .sum();
        let result = fixture.cleanup(
            &[],
            CleanupPolicy {
                max_bytes: remaining_bytes,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 1);
        assert_eq!(result.freed_bytes, oldest_bytes);
        assert!(!oldest.exists());
        assert!(middle.exists() && newest.exists() && failure.exists());
        let result = fixture.cleanup(
            &[],
            CleanupPolicy {
                max_bytes: 0,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 2);
        assert!(failure.exists());
    }

    #[test]
    fn changed_scan_is_rejected_before_removing_any_entry() {
        let fixture = Fixture::new();
        let run = fixture.run(1, Some(true), SUCCESS_TTL.as_secs() * 2, 100);
        let snapshot = scan_run(&run).unwrap().0;
        fs::write(run.join("new-file.txt"), b"external file").unwrap();
        let mut freed = 0;
        assert!(remove_scanned_directory(&run, &snapshot, &mut freed).is_err());
        assert_eq!(freed, 0);
        assert!(run.join("parsed.txt").exists() && run.join("new-file.txt").exists());
    }

    #[test]
    fn incomplete_depth_limited_scan_preserves_entire_run() {
        let fixture = Fixture::new();
        let run = fixture.run(1, Some(true), SUCCESS_TTL.as_secs() * 2, 100);
        let mut directory = run.clone();
        for _ in 0..=MAX_SCAN_DEPTH {
            directory.push("d");
            fs::create_dir(&directory).unwrap();
        }
        assert!(scan_run(&run).is_err());
        let result = fixture.cleanup(
            &[],
            CleanupPolicy {
                max_bytes: 0,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 0);
        assert!(run.join("parsed.txt").exists());
    }

    #[cfg(windows)]
    fn directory_link(target: &Path, link: &Path) {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            status.status.success(),
            "{}",
            String::from_utf8_lossy(&status.stderr)
        );
    }
    #[cfg(not(windows))]
    fn directory_link(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn linked_run_and_nested_junction_preserve_external_files() {
        let fixture = Fixture::new();
        let outside = fixture.0.join("outside-project");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("source.e"), b"must survive").unwrap();
        let linked_run = fixture.0.join(PARSE_RUNS_DIR).join("1-0000000000000001");
        directory_link(&outside, &linked_run);
        let nested = fixture.run(2, Some(true), SUCCESS_TTL.as_secs() * 2, 20);
        directory_link(&outside, &nested.join("nested-link"));
        let result = fixture.cleanup(
            &[],
            CleanupPolicy {
                max_bytes: 0,
                ..CleanupPolicy::default()
            },
        );
        assert_eq!(result.removed_directories, 0);
        assert!(linked_run.exists() && nested.exists());
        assert_eq!(fs::read(outside.join("source.e")).unwrap(), b"must survive");
        fs::remove_dir(&linked_run).unwrap();
        fs::remove_dir(nested.join("nested-link")).unwrap();
    }

    #[test]
    fn linked_parse_root_is_rejected() {
        let fixture = Fixture::new();
        let outside = fixture.0.join("outside-root");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("source.e"), b"must survive").unwrap();
        let runs = fixture.0.join(PARSE_RUNS_DIR);
        fs::remove_dir(&runs).unwrap();
        directory_link(&outside, &runs);
        assert!(cleanup_parse_cache_at(
            &fixture.0,
            &[],
            UNIX_EPOCH + Duration::from_secs(NOW),
            CleanupPolicy::default()
        )
        .is_err());
        assert!(ParseRunLease::create(&fixture.0).is_err());
        assert_eq!(fs::read(outside.join("source.e")).unwrap(), b"must survive");
        fs::remove_dir(&runs).unwrap();
    }

    #[test]
    fn only_exact_pid_random_names_are_eligible() {
        assert!(valid_run_name("123-0123456789abcdef"));
        for name in [
            "eroot",
            "user-modules",
            "1-123",
            "0-0123456789abcdef",
            "abc-0123456789abcdef",
            "1-0123456789abcdef-extra",
        ] {
            assert!(!valid_run_name(name), "{name}");
        }
    }
}
