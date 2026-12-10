use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::AppHandle;

// The bundled 易语言 tree is the only environment the app compiles against. A
// user-selected installation is merged into it one way (source → bundled) so the
// agent, the compiler and EXUI binding always see the same files.

/// Directories taken from the user installation. Everything else a real install
/// contains (`AutoLinker`, `samples`, `tutorial`, `wizard`, ...) is tooling,
/// caches or samples that the bundled tree must not inherit.
const SYNC_DIRECTORIES: &[&str] = &[
    "lib",
    "ecom",
    "static_lib",
    "help",
    "sdk",
    "plugins",
    "clr",
    "epackage",
    "setup",
    "vreport",
];
/// Names skipped anywhere inside a synced directory: third-party tool data and
/// editor backups live there but are never part of the environment.
const EXCLUDED_NAMES: &[&str] = &["eTools", "backup", "意外关闭备份的源码"];
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_WARNINGS: usize = 20;
const MAX_DEPTH: usize = 24;
const SOURCE_FILE: &str = "env-source.txt";

static REPORT: Mutex<Option<EnvSyncReport>> = Mutex::new(None);
static SYNC_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvSyncReport {
    /// running | done | skipped | failed
    pub state: String,
    pub source: Option<String>,
    pub target: String,
    pub copied_files: usize,
    pub copied_bytes: u64,
    /// Files already present with identical contents.
    pub kept_files: usize,
    /// Files skipped by rule (excluded names, oversized files).
    pub skipped_files: usize,
    pub warnings: Vec<String>,
    pub message: Option<String>,
    pub finished_at_ms: u64,
}

#[derive(Default)]
struct Counters {
    copied_files: usize,
    copied_bytes: u64,
    kept_files: usize,
    skipped_files: usize,
    errors: usize,
    warnings: Vec<String>,
}

impl Counters {
    fn fail(&mut self, message: String) {
        self.errors += 1;
        self.warn(message);
    }

    fn warn(&mut self, message: String) {
        if self.warnings.len() < MAX_WARNINGS {
            self.warnings.push(message);
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

// Do not follow links/junctions: an installation may link back to its parent.
fn is_directory_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true; // FILE_ATTRIBUTE_REPARSE_POINT (includes junctions)
        }
    }
    metadata.file_type().is_symlink()
}

fn excluded(name: &str) -> bool {
    EXCLUDED_NAMES
        .iter()
        .any(|rule| rule.eq_ignore_ascii_case(name))
}

fn report(state: &str, target: &Path, message: impl Into<String>) -> EnvSyncReport {
    EnvSyncReport {
        state: state.to_string(),
        source: None,
        target: target.to_string_lossy().into_owned(),
        copied_files: 0,
        copied_bytes: 0,
        kept_files: 0,
        skipped_files: 0,
        warnings: Vec::new(),
        message: Some(message.into()),
        finished_at_ms: now_ms(),
    }
}

fn copy_tree(source: &Path, target: &Path, relative: &Path, counters: &mut Counters, depth: usize) {
    for directory in [source.to_path_buf(), target.join(relative)] {
        if fs::symlink_metadata(&directory).is_ok_and(|meta| is_directory_link(&meta)) {
            counters.skipped_files += 1;
            counters.warn(format!("跳过目录链接：{}", directory.display()));
            return;
        }
    }
    if depth > MAX_DEPTH {
        counters.warn(format!("目录层级过深，已跳过：{}", relative.display()));
        return;
    }
    let Ok(entries) = fs::read_dir(source) else {
        counters.fail(format!("无法读取目录：{}", source.display()));
        return;
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                counters.fail(format!("读取目录条目失败 {}：{error}", source.display()));
                continue;
            }
        };
        let name = entry.file_name();
        let name_text = name.to_string_lossy().into_owned();
        if excluded(&name_text) {
            counters.skipped_files += 1;
            continue;
        }
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                counters.fail(format!("读取文件信息失败 {}：{error}", path.display()));
                continue;
            }
        };
        if is_directory_link(&metadata) {
            counters.warn(format!("跳过目录链接：{}", relative.join(&name).display()));
            continue;
        }
        let child = relative.join(&name);
        let child_name = child.to_string_lossy().replace('\\', "/");
        if child_name.eq_ignore_ascii_case("lib/.eaicoding")
            || child_name.eq_ignore_ascii_case("static_lib/.eaicoding")
            || child_name.eq_ignore_ascii_case(&format!(
                "lib/{}.fne",
                crate::eagent_tools::EXUI_LIBRARY_KEY
            ))
            || child_name.eq_ignore_ascii_case(&format!(
                "static_lib/{}_static.lib",
                crate::eagent_tools::EXUI_LIBRARY_KEY
            ))
        {
            counters.skipped_files += 1;
            continue;
        }
        if metadata.is_dir() {
            copy_tree(&path, target, &child, counters, depth + 1);
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        if metadata.len() > MAX_FILE_BYTES {
            counters.skipped_files += 1;
            counters.warn(format!(
                "单文件超过 {} MB，已跳过：{}",
                MAX_FILE_BYTES / 1024 / 1024,
                child.display()
            ));
            continue;
        }
        let destination = target.join(&child);
        if fs::symlink_metadata(&destination).is_ok_and(|meta| is_directory_link(&meta)) {
            counters.skipped_files += 1;
            counters.warn(format!("跳过目标文件链接：{}", child.display()));
            continue;
        }
        // Extraction rewrites mtime; equal sizes still need a content comparison.
        if fs::metadata(&destination)
            .map(|existing| existing.is_file() && existing.len() == metadata.len())
            .unwrap_or(false)
        {
            match files_equal(&path, &destination) {
                Ok(true) => {
                    counters.kept_files += 1;
                    continue;
                }
                Ok(false) => {}
                Err(error) => {
                    counters.fail(format!("比较文件失败 {}：{error}", child.display()));
                    continue;
                }
            }
        }
        if let Some(parent) = destination.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                counters.fail(format!("创建目录失败 {}：{error}", child.display()));
                continue;
            }
        }
        let staging = destination.with_file_name(format!(
            ".eaicoding-sync-{:016x}.tmp",
            rand::random::<u64>()
        ));
        let copied = fs::copy(&path, &staging)
            .and_then(|bytes| fs::rename(&staging, &destination).map(|_| bytes));
        match copied {
            Ok(bytes) => {
                counters.copied_files += 1;
                counters.copied_bytes += bytes;
            }
            Err(error) => {
                let _ = fs::remove_file(&staging);
                counters.fail(format!("复制失败 {}：{error}", child.display()));
            }
        }
    }
}

fn files_equal(source: &Path, target: &Path) -> io::Result<bool> {
    let mut source = fs::File::open(source)?;
    let mut target = fs::File::open(target)?;
    let mut left = [0u8; 64 * 1024];
    let mut right = [0u8; 64 * 1024];
    loop {
        let a = source.read(&mut left)?;
        let b = target.read(&mut right)?;
        if a != b || left[..a] != right[..b] {
            return Ok(false);
        }
        if a == 0 {
            return Ok(true);
        }
    }
}

/// Merge the whitelisted directories of `source_root` into `target_root`.
/// Never deletes: a library the user removed stays available from the bundle.
fn run_sync(source_root: &Path, target_root: &Path) -> EnvSyncReport {
    let mut counters = Counters::default();
    for directory in SYNC_DIRECTORIES {
        let source = source_root.join(directory);
        if !source.is_dir() {
            continue;
        }
        copy_tree(&source, target_root, Path::new(directory), &mut counters, 0);
    }
    EnvSyncReport {
        state: if counters.errors == 0 {
            "done"
        } else {
            "failed"
        }
        .to_string(),
        source: Some(source_root.to_string_lossy().into_owned()),
        target: target_root.to_string_lossy().into_owned(),
        copied_files: counters.copied_files,
        copied_bytes: counters.copied_bytes,
        kept_files: counters.kept_files,
        skipped_files: counters.skipped_files,
        warnings: counters.warnings,
        message: (counters.errors > 0)
            .then(|| format!("{} 项同步操作失败，请查看详情后重试", counters.errors)),
        finished_at_ms: now_ms(),
    }
}

fn source_file(app: &AppHandle) -> Option<PathBuf> {
    crate::eagent_tools::app_tools_root(app).map(|root| root.join(SOURCE_FILE))
}

pub(crate) fn saved_source(app: &AppHandle) -> Option<PathBuf> {
    let text = fs::read_to_string(source_file(app)?).ok()?;
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
}

fn save_source(app: &AppHandle, source: Option<&Path>) -> Result<(), String> {
    let path = source_file(app).ok_or("无法获取易语言环境数据目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建环境数据目录失败：{error}"))?;
    }
    match source {
        Some(source) => fs::write(&path, source.to_string_lossy().as_bytes()),
        None => match fs::remove_file(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        },
    }
    .map_err(|error| format!("保存本地易语言同步源失败：{error}"))
}

pub(crate) fn compile_guard() -> Result<tokio::sync::MutexGuard<'static, ()>, String> {
    SYNC_GATE
        .try_lock()
        .map_err(|_| "随包易语言环境正在同步或编译，请稍后重试".to_string())
}

pub(crate) async fn environment_guard() -> tokio::sync::MutexGuard<'static, ()> {
    SYNC_GATE.lock().await
}

pub(crate) fn snapshot() -> Option<EnvSyncReport> {
    REPORT.lock().ok().and_then(|report| report.clone())
}

fn sync_blocking(app: &AppHandle, requested: Option<String>) -> EnvSyncReport {
    let requested = requested.map(|value| value.trim().to_string());
    // Persist the selected source even when the bundle cannot be extracted yet.
    if let Some(value) = requested.as_deref() {
        let source = (!value.is_empty()).then(|| Path::new(value));
        if let Err(error) = save_source(app, source) {
            return report("failed", Path::new(""), error);
        }
    }
    let Some(target) = crate::eagent_tools::ensure_bundled_eroot(app) else {
        return report(
            "failed",
            Path::new(""),
            "内置易语言环境不可用：e.zip 缺失或解压失败",
        );
    };
    if requested.as_deref().is_some_and(str::is_empty) {
        return report("skipped", &target, "已清除本地易语言目录，仅使用随包环境");
    }
    let source = requested
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| saved_source(app));
    let Some(source) = source else {
        return report("skipped", &target, "未设置本地易语言目录，仅使用随包环境");
    };
    let source = fs::canonicalize(&source).unwrap_or(source);
    if !source.is_dir() || !(source.join("e.exe").is_file() || source.join("lib").is_dir()) {
        return report(
            "failed",
            &target,
            format!("不是可用的易语言安装目录：{}", source.display()),
        );
    }
    if fs::canonicalize(&target).ok().as_deref() == Some(source.as_path()) {
        if let Err(error) = save_source(app, None) {
            return report("failed", &target, error);
        }
        return report("skipped", &target, "本地目录就是随包环境，无需同步");
    }
    run_sync(&source, &target)
}

pub(crate) async fn sync(app: &AppHandle, requested: Option<String>) -> EnvSyncReport {
    sync_task(app, requested, false).await
}

async fn sync_task(app: &AppHandle, requested: Option<String>, reset: bool) -> EnvSyncReport {
    let gate = SYNC_GATE.lock().await;
    let handle = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        // Keep the lock in the worker even if the awaiting request is dropped.
        let _gate = gate;
        if let Ok(mut slot) = REPORT.lock() {
            *slot = Some(report(
                "running",
                Path::new(""),
                "正在准备并同步随包易语言环境",
            ));
        }
        let result = if reset {
            match crate::eagent_tools::clear_bundled_eroot(&handle) {
                Ok(()) => sync_blocking(&handle, requested),
                Err(error) => report("failed", Path::new(""), error),
            }
        } else {
            sync_blocking(&handle, requested)
        };
        if let Ok(mut slot) = REPORT.lock() {
            *slot = Some(result.clone());
        }
        result
    })
    .await;
    match joined {
        Ok(report) => report,
        Err(error) => {
            let result = report("failed", Path::new(""), format!("同步任务失败：{error}"));
            if let Ok(mut slot) = REPORT.lock() {
                *slot = Some(result.clone());
            }
            result
        }
    }
}

#[tauri::command]
pub async fn sync_easy_language_env(app: AppHandle, source_path: Option<String>) -> EnvSyncReport {
    sync(&app, source_path).await
}

#[tauri::command]
pub fn easy_language_sync_status() -> Option<EnvSyncReport> {
    snapshot()
}

#[tauri::command]
pub async fn reset_bundled_eroot(app: AppHandle, source_path: Option<String>) -> EnvSyncReport {
    sync_task(&app, source_path, true).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "eaicoding-env-sync-{}-{}-{}",
            std::process::id(),
            rand::random::<u64>(),
            label
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn write(path: &Path, contents: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    #[test]
    fn copies_only_whitelisted_directories_and_skips_tooling() {
        let source = fixture("source");
        let target = fixture("target");
        write(&source.join("lib/core.fne"), b"fne");
        write(&source.join("ecom/module.ec"), b"ec");
        write(&source.join("static_lib/a.lib"), b"lib");
        write(&source.join("tools/link.dll"), b"user link");
        write(&source.join("VC98linker/bin/link.exe"), b"user vc");
        write(&source.join("AutoLinker/huge.bin"), b"cache");
        write(&source.join("e.exe"), b"user exe");
        write(&source.join("lib/eTools/backup/source.e"), b"backup");
        write(&source.join("lib/backup/old.fne"), b"backup");
        write(&source.join("lib/意外关闭备份的源码/x.e"), b"backup");

        let report = run_sync(&source, &target);

        assert_eq!(report.state, "done");
        assert!(target.join("lib/core.fne").is_file());
        assert!(target.join("ecom/module.ec").is_file());
        assert!(target.join("static_lib/a.lib").is_file());
        assert!(
            !target.join("tools").exists(),
            "compile chain stays bundled"
        );
        assert!(!target.join("VC98linker").exists());
        assert!(!target.join("AutoLinker").exists());
        assert!(
            !target.join("e.exe").exists(),
            "top-level files stay bundled"
        );
        assert!(!target.join("lib/eTools").exists());
        assert!(!target.join("lib/backup").exists());
        assert!(!target.join("lib/意外关闭备份的源码").exists());
        assert_eq!(report.copied_files, 3);
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[test]
    fn local_upgrades_cannot_overwrite_the_generator_runtime() {
        let source = fixture("version-source");
        let target = fixture("version-target");
        write(&source.join("lib/ExuiKrnln.fne"), b"user-2025");
        write(
            &source.join("lib/.EAICODING/exui-20240921/ExuiKrnln.fne"),
            b"unexpected",
        );
        write(
            &source.join("static_lib/.EAICODING/exui-20240921/ExuiKrnln_static.lib"),
            b"unexpected",
        );
        let protected = target.join("lib/.eaicoding/exui-20240921/ExuiKrnln.fne");
        write(&protected, b"verified-2024");
        let report = run_sync(&source, &target);
        assert_eq!(report.state, "done");
        assert_eq!(report.copied_files, 1);
        assert_eq!(
            fs::read(target.join("lib/ExuiKrnln.fne")).unwrap(),
            b"user-2025"
        );
        assert_eq!(fs::read(protected).unwrap(), b"verified-2024");
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[test]
    fn updates_changed_contents_and_keeps_bundle_only_files() {
        let source = fixture("source");
        let target = fixture("target");
        write(&source.join("lib/same.fne"), b"same-size");
        write(&target.join("lib/same.fne"), b"bundle---");
        write(&source.join("lib/grown.fne"), b"longer-content");
        write(&target.join("lib/grown.fne"), b"short");
        write(&target.join("lib/only-in-bundle.fne"), b"keep");
        write(&source.join("lib/identical.fne"), b"identical");
        write(&target.join("lib/identical.fne"), b"identical");

        let report = run_sync(&source, &target);

        assert_eq!(report.kept_files, 1);
        assert_eq!(report.copied_files, 2);
        assert_eq!(fs::read(target.join("lib/same.fne")).unwrap(), b"same-size");
        assert_eq!(
            fs::read(target.join("lib/grown.fne")).unwrap(),
            b"longer-content"
        );
        assert!(target.join("lib/only-in-bundle.fne").is_file());
        let repeated = run_sync(&source, &target);
        assert_eq!(repeated.copied_files, 0);
        assert_eq!(repeated.kept_files, 3);
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[test]
    fn skips_oversized_files_with_a_warning() {
        let source = fixture("source");
        let target = fixture("target");
        let big = vec![0u8; (MAX_FILE_BYTES + 1) as usize];
        write(&source.join("lib/huge.lib"), &big);
        write(&source.join("lib/ok.fne"), b"ok");

        let report = run_sync(&source, &target);

        assert!(!target.join("lib/huge.lib").exists());
        assert!(target.join("lib/ok.fne").is_file());
        assert_eq!(report.skipped_files, 1);
        assert!(report
            .warnings
            .iter()
            .any(|warning| warning.contains("huge.lib")));
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn failed_copy_preserves_existing_file_and_reports_failure() {
        use std::os::windows::fs::OpenOptionsExt;
        let source = fixture("source");
        let target = fixture("target");
        write(&source.join("lib/locked.fne"), b"updated-library");
        write(&target.join("lib/locked.fne"), b"old");
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(target.join("lib/locked.fne"))
            .unwrap();
        let failed = run_sync(&source, &target);
        assert_eq!(failed.state, "failed");
        assert_eq!(failed.copied_files, 0);
        assert!(!failed.warnings.is_empty());
        drop(held);
        assert_eq!(fs::read(target.join("lib/locked.fne")).unwrap(), b"old");
        assert_eq!(fs::read_dir(target.join("lib")).unwrap().count(), 1);
        let retried = run_sync(&source, &target);
        assert_eq!(retried.state, "done");
        assert_eq!(
            fs::read(target.join("lib/locked.fne")).unwrap(),
            b"updated-library"
        );
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }
}
