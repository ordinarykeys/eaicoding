use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use zip::ZipArchive;

// Tool paths never change while the app is running once everything has been
// found, but detection walks dozens of paths and may unzip the bundled
// e-root — and callers (parse/compile/export) re-run it on every invocation.
// Cache the first fully-successful detection; incomplete results are not
// cached so a user can install missing tools and retry without restarting.
static DETECTED_TOOLS: Mutex<Option<EAgentTools>> = Mutex::new(None);
static EROOT_GATE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCheck {
    pub path: Option<String>,
    pub exists: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EAgentTools {
    pub project_root: Option<String>,
    pub bundled_tools_root: Option<String>,
    pub ebuild_exe: ToolCheck,
    pub epackager_exe: ToolCheck,
    pub eparser_exe: ToolCheck,
    pub eparser_dll: ToolCheck,
    pub e_root: ToolCheck,
    pub ecl_exe: ToolCheck,
    pub e_exe: ToolCheck,
    pub el_exe: ToolCheck,
    pub link_dll: ToolCheck,
    pub vc_link_exe: ToolCheck,
    pub static_lib_dir: ToolCheck,
}

fn tool_present(path: &Path) -> bool {
    let requires_file = path.extension().is_some_and(|ext| {
        matches!(
            ext.to_string_lossy().to_ascii_lowercase().as_str(),
            "exe" | "dll" | "fne" | "zip"
        )
    });
    path.metadata()
        .map(|metadata| {
            (!requires_file && metadata.is_dir()) || (metadata.is_file() && metadata.len() > 0)
        })
        .unwrap_or(false)
}

fn tool_check(path: Option<PathBuf>, reason: Option<String>) -> ToolCheck {
    let exists = path.as_ref().is_some_and(|item| tool_present(item));
    ToolCheck {
        path: path.map(|item| item.to_string_lossy().to_string()),
        exists,
        reason: if exists { None } else { reason },
    }
}

#[cfg(debug_assertions)]
fn find_local_root() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(current) = env::current_dir() {
        candidates.push(current);
    }

    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.to_path_buf());
        }
    }

    for candidate in candidates {
        for ancestor in candidate.ancestors() {
            if ancestor.join("src-tauri").join("tauri.conf.json").is_file()
                || ancestor
                    .join("tauri-app")
                    .join("src-tauri")
                    .join("tauri.conf.json")
                    .exists()
                || ancestor.join("AGENTS.md").exists() && ancestor.join("tauri-app").exists()
                || ancestor
                    .join("build")
                    .join("eparser32")
                    .join("eparser32.exe")
                    .exists()
                || ancestor.join("易语言开源集合").exists()
            {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    None
}

fn resource_tools_root(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();

    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("eagent-tools"));
    }

    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("eagent-tools"));
        }
    }

    if let Ok(current_dir) = env::current_dir() {
        candidates.push(current_dir.join("eagent-tools"));
    }

    candidates.into_iter().find(|path| path.exists())
}

pub(crate) fn app_tools_root(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|path| path.join("eagent-tools"))
}

fn local_resource_tools_root(root: &Path) -> Option<PathBuf> {
    [
        root.join("src-tauri/resources/eagent-tools"),
        root.join("tauri-app/src-tauri/resources/eagent-tools"),
    ]
    .into_iter()
    .find(|path| path.is_dir())
}

fn cached_tools_present(tools: &EAgentTools) -> bool {
    if tools
        .e_root
        .path
        .as_ref()
        .is_some_and(|root| incomplete_marker(Path::new(root)).exists())
    {
        return false;
    }
    [
        &tools.ebuild_exe,
        &tools.epackager_exe,
        &tools.eparser_exe,
        &tools.eparser_dll,
        &tools.e_root,
        &tools.ecl_exe,
        &tools.e_exe,
        &tools.el_exe,
        &tools.link_dll,
        &tools.vc_link_exe,
        &tools.static_lib_dir,
    ]
    .into_iter()
    .all(|tool| {
        tool.exists
            && tool
                .path
                .as_ref()
                .is_some_and(|path| tool_present(Path::new(path)))
    })
}

#[cfg(debug_assertions)]
fn dev_resource_path(relative: &str) -> Option<PathBuf> {
    find_local_root().and_then(|root| {
        local_resource_tools_root(&root)
            .map(|tools| tools.join(relative))
            .filter(|path| tool_present(path))
    })
}

#[cfg(not(debug_assertions))]
fn dev_resource_path(_relative: &str) -> Option<PathBuf> {
    None
}

pub(crate) fn bundled_or_local_resource(app: &AppHandle, relative: &str) -> Option<PathBuf> {
    resource_tools_root(app)
        .map(|root| root.join(relative))
        .filter(|path| path.exists())
        .or_else(|| dev_resource_path(relative))
}

fn unzip_eroot(zip_path: &Path, target_dir: &Path) -> Result<(), String> {
    let file =
        fs::File::open(zip_path).map_err(|err| format!("打开内置易语言压缩包失败：{}", err))?;
    let mut archive =
        ZipArchive::new(file).map_err(|err| format!("读取内置易语言压缩包失败：{}", err))?;

    fs::create_dir_all(target_dir).map_err(|err| format!("创建易语言运行目录失败：{}", err))?;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("读取压缩包条目失败：{}", err))?;
        let Some(safe_name) = entry.enclosed_name().map(|name| name.to_owned()) else {
            continue;
        };
        let out_path = target_dir.join(safe_name);

        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|err| format!("创建目录失败 {}：{}", out_path.display(), err))?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("创建目录失败 {}：{}", parent.display(), err))?;
        }

        let mut output = fs::File::create(&out_path)
            .map_err(|err| format!("写入文件失败 {}：{}", out_path.display(), err))?;
        io::copy(&mut entry, &mut output)
            .map_err(|err| format!("解压文件失败 {}：{}", out_path.display(), err))?;
    }

    Ok(())
}

/// Fingerprint of the shipped archive, so an app upgrade that ships a new
/// `e.zip` re-extracts instead of keeping a stale tree forever.
#[derive(Debug, Serialize, Deserialize)]
struct BundleFingerprint {
    zip: String,
    size: u64,
    modified_ms: u64,
}

const FINGERPRINT_FILE: &str = "bundle.json";
pub(crate) const EXUI_VERSION_DIR: &str = ".eaicoding/exui-20240921";
pub(crate) const EXUI_LIBRARY_KEY: &str = "EAiCoding_ExuiKrnln_20240921";
pub(crate) const EXUI_SHA256: &str =
    "c9738e78b5b9f52ec7bef0bc5a03b4f5c3face0715a4701a92688c42dacb31da";
pub(crate) const EXUI_CORE_SHA256: &str =
    "8d859e24940ff709f5e46d60072103705148860fbc3a97b1bf42799e34006680";
const EXUI_STATIC_ADAPTER_SHA256: &str =
    "e8c585fd38dc48188c5c732e631f7b212408f8cfa0ba97a896d4f2cd61365e66";

fn exui_runtime_valid(e_root: &Path) -> bool {
    [
        ("lib", "ExuiKrnln.fne", EXUI_SHA256),
        ("lib", "ExuiKrnln/ExuiKrnln_Win32.lib", EXUI_CORE_SHA256),
        (
            "static_lib",
            "ExuiKrnln_static.lib",
            "7ab0d67b961740a88440878d184d84ed9354f34a99592c9bf8143bf0c51e47e5",
        ),
    ]
    .iter()
    .all(|(directory, file, expected)| {
        fs::read(e_root.join(directory).join(EXUI_VERSION_DIR).join(file))
            .is_ok_and(|bytes| format!("{:x}", Sha256::digest(bytes)) == *expected)
    }) && [
        (format!("lib/{EXUI_LIBRARY_KEY}.fne"), EXUI_SHA256),
        (
            format!("static_lib/{EXUI_LIBRARY_KEY}_static.lib"),
            EXUI_STATIC_ADAPTER_SHA256,
        ),
        ("ExuiKrnln_Win32_20240921.lib".into(), EXUI_CORE_SHA256),
    ]
    .iter()
    .all(|(file, expected)| {
        fs::read(e_root.join(file))
            .is_ok_and(|bytes| format!("{:x}", Sha256::digest(bytes)) == *expected)
    })
}

fn exui_destination(relative: &Path) -> Option<PathBuf> {
    let name = relative.to_string_lossy().replace('\\', "/");
    let lower = name.to_ascii_lowercase();
    if lower == "lib/exuikrnln.fne" || lower.starts_with("lib/exuikrnln/") {
        Some(
            Path::new("lib")
                .join(EXUI_VERSION_DIR)
                .join(relative.strip_prefix("lib").ok()?),
        )
    } else if lower == "static_lib/exuikrnln_static.lib" {
        Some(
            Path::new("static_lib")
                .join(EXUI_VERSION_DIR)
                .join("ExuiKrnln_static.lib"),
        )
    } else {
        None
    }
}

// A separate version keeps the GUI serializer compatible while local libraries can upgrade.
pub(crate) fn ensure_exui_runtime(app: &AppHandle, e_root: &Path) -> Result<PathBuf, String> {
    let _gate = EROOT_GATE.lock().map_err(|error| error.to_string())?;
    let zip = bundled_or_local_resource(app, "eroot/e.zip")
        .ok_or("内置易语言压缩包缺失，无法恢复 EXUI++ 配套版本")?;
    prepare_exui_runtime(&zip, e_root)
}

pub(crate) fn prepare_exui_runtime(zip: &Path, e_root: &Path) -> Result<PathBuf, String> {
    let version_root = e_root.join("lib").join(EXUI_VERSION_DIR);
    let fne = e_root.join("lib").join(format!("{EXUI_LIBRARY_KEY}.fne"));
    let adapter = zip
        .parent()
        .and_then(Path::parent)
        .ok_or("内置工具目录无效")?
        .join("support-library/exui-20240921_static.lib");
    let ready = version_root.join("complete");
    if ready.is_file() && exui_runtime_valid(e_root) {
        return Ok(fne);
    }
    let file =
        fs::File::open(zip).map_err(|error| format!("打开 EXUI++ 配套压缩包失败：{error}"))?;
    let mut archive = ZipArchive::new(file).map_err(|error| error.to_string())?;
    fs::create_dir_all(&version_root).map_err(|error| error.to_string())?;
    if ready.exists() {
        fs::remove_file(&ready).map_err(|error| error.to_string())?;
    }
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        let Some(relative) = entry.enclosed_name() else {
            continue;
        };
        let Some(destination) = exui_destination(&relative).map(|path| e_root.join(path)) else {
            continue;
        };
        if entry.is_dir() {
            fs::create_dir_all(&destination).map_err(|error| error.to_string())?;
            continue;
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut output = fs::File::create(&destination).map_err(|error| {
            format!(
                "恢复 EXUI++ 配套文件失败 {}：{error}",
                destination.display()
            )
        })?;
        io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
    }
    for (source, destination) in [
        (version_root.join("ExuiKrnln.fne"), fne.clone()),
        (
            adapter,
            e_root
                .join("static_lib")
                .join(format!("{EXUI_LIBRARY_KEY}_static.lib")),
        ),
        (
            version_root.join("ExuiKrnln/ExuiKrnln_Win32.lib"),
            e_root.join("ExuiKrnln_Win32_20240921.lib"),
        ),
    ] {
        if fs::read(&source).ok() == fs::read(&destination).ok() && destination.is_file() {
            continue;
        }
        if destination.exists() {
            fs::remove_file(&destination).map_err(|error| error.to_string())?;
        }
        // Keep runtime recovery independent from the packaged adapter file.
        fs::copy(&source, &destination).map_err(|error| error.to_string())?;
    }
    if !exui_runtime_valid(e_root) {
        return Err("内置压缩包的 EXUI++ 与生成器配套版本不符".into());
    }
    fs::write(ready, b"20240921").map_err(|error| error.to_string())?;
    Ok(fne)
}

// The marker must survive a partially failed removal of the unpacked tree.
fn incomplete_marker(root: &Path) -> PathBuf {
    root.with_extension("unpacking")
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn read_fingerprint(root: &Path) -> Option<BundleFingerprint> {
    let text = fs::read(root.join(FINGERPRINT_FILE)).ok()?;
    serde_json::from_slice(&text).ok()
}

fn write_fingerprint(root: &Path, zip: &Path) -> io::Result<()> {
    let record = BundleFingerprint {
        zip: zip.to_string_lossy().into_owned(),
        size: fs::metadata(zip).map(|meta| meta.len()).unwrap_or(0),
        modified_ms: modified_ms(zip),
    };
    let text = serde_json::to_vec_pretty(&record).map_err(io::Error::other)?;
    fs::write(root.join(FINGERPRINT_FILE), text)
}

/// Keep an existing tree until the shipped archive changes. Adopt legacy trees
/// without a fingerprint, but never adopt an unfinished extraction or reset.
pub(crate) fn ensure_bundled_eroot(app: &AppHandle) -> Option<PathBuf> {
    let _gate = EROOT_GATE.lock().ok()?;
    let installed_root = app_tools_root(app)?.join("eroot");
    let Some(zip) = bundled_or_local_resource(app, "eroot/e.zip") else {
        return (installed_root.join("e.exe").is_file()
            && !incomplete_marker(&installed_root).exists())
        .then_some(installed_root);
    };
    prepare_eroot(&zip, &installed_root)
}

pub(crate) fn prepare_eroot(zip: &Path, installed_root: &Path) -> Option<PathBuf> {
    let installed_exe = installed_root.join("e.exe");
    if installed_exe.is_file() && !incomplete_marker(&installed_root).exists() {
        match read_fingerprint(installed_root) {
            Some(record) => {
                if record.size == fs::metadata(zip).map(|meta| meta.len()).unwrap_or(0)
                    && record.modified_ms == modified_ms(zip)
                {
                    return Some(installed_root.to_path_buf());
                }
            }
            None => {
                write_fingerprint(installed_root, zip).ok()?;
                return Some(installed_root.to_path_buf());
            }
        }
    }
    if let Ok(mut cache) = DETECTED_TOOLS.lock() {
        *cache = None;
    }
    fs::create_dir_all(installed_root).ok()?;
    fs::write(incomplete_marker(&installed_root), b"extracting").ok()?;
    // Overlay shipped files so an upgrade retains user-only libraries.
    unzip_eroot(zip, installed_root).ok()?;
    if !installed_exe.is_file() {
        return None;
    }
    write_fingerprint(installed_root, zip).ok()?;
    fs::remove_file(incomplete_marker(&installed_root)).ok()?;
    Some(installed_root.to_path_buf())
}

pub(crate) fn clear_bundled_eroot(app: &AppHandle) -> Result<(), String> {
    let _gate = EROOT_GATE.lock().map_err(|error| error.to_string())?;
    let root = app_tools_root(app)
        .ok_or("无法获取易语言环境数据目录")?
        .join("eroot");
    if let Ok(mut cache) = DETECTED_TOOLS.lock() {
        *cache = None;
    }
    if !root.exists() {
        return Ok(());
    }
    fs::write(incomplete_marker(&root), b"resetting")
        .map_err(|error| format!("标记随包环境重置失败：{error}"))?;
    fs::remove_dir_all(&root)
        .map_err(|error| format!("重置随包环境失败 {}：{error}", root.display()))
}

#[tauri::command]
pub async fn detect_eagent_tools(app: AppHandle) -> Result<EAgentTools, String> {
    detect_eagent_tools_async(app).await
}

pub(crate) async fn detect_eagent_tools_async(app: AppHandle) -> Result<EAgentTools, String> {
    if let Some(tools) = cached_eagent_tools() {
        return Ok(tools);
    }

    tauri::async_runtime::spawn_blocking(move || detect_eagent_tools_sync(&app))
        .await
        .map_err(|error| format!("检测易语言工具失败：{error}"))
}

fn cached_eagent_tools() -> Option<EAgentTools> {
    if let Ok(cache) = DETECTED_TOOLS.lock() {
        if let Some(tools) = cache.as_ref().filter(|tools| cached_tools_present(tools)) {
            return Some(tools.clone());
        }
    }
    None
}

fn detect_eagent_tools_sync(app: &AppHandle) -> EAgentTools {
    if let Some(tools) = cached_eagent_tools() {
        return tools;
    }

    let tools = detect_eagent_tools_uncached(app);

    let complete = cached_tools_present(&tools);
    if complete {
        if let Ok(mut cache) = DETECTED_TOOLS.lock() {
            *cache = Some(tools.clone());
        }
    }

    tools
}

fn detect_eagent_tools_uncached(app: &AppHandle) -> EAgentTools {
    #[cfg(debug_assertions)]
    let root = find_local_root();

    #[cfg(not(debug_assertions))]
    let root: Option<PathBuf> = None;

    let bundled_root = resource_tools_root(app).or_else(|| {
        root.as_ref()
            .and_then(|project_root| local_resource_tools_root(project_root))
    });

    let bundled_eparser_exe = bundled_or_local_resource(app, r"eparser32\eparser32.exe");
    let bundled_eparser_dll = bundled_or_local_resource(app, r"ecodeparser\ECodeParser.dll");
    let bundled_ebuild_exe = bundled_or_local_resource(app, r"ebuild\EBuild.exe");
    let bundled_epackager_exe = bundled_or_local_resource(app, r"e-packager\e-packager.exe");
    let bundled_ecl_exe = bundled_or_local_resource(app, r"ecl\ecl.exe");
    let bundled_e_root = ensure_bundled_eroot(app);

    let ebuild_exe = bundled_ebuild_exe;
    let epackager_exe = bundled_epackager_exe;
    let eparser_exe = bundled_eparser_exe;
    let eparser_dll = bundled_eparser_dll;
    let ecl_exe = bundled_ecl_exe;
    let e_root = bundled_e_root;
    let e_exe = e_root.as_ref().map(|path| path.join("e.exe"));
    let el_exe = e_root.as_ref().map(|path| path.join("el.exe"));
    let link_dll = e_root.as_ref().map(|path| path.join(r"tools\link.dll"));
    let vc_link_exe = e_root
        .as_ref()
        .map(|path| path.join(r"VC98linker\bin\link.exe"));
    let static_lib_dir = e_root.as_ref().map(|path| path.join("static_lib"));

    EAgentTools {
        project_root: root.map(|path| path.to_string_lossy().to_string()),
        bundled_tools_root: bundled_root.map(|path| path.to_string_lossy().to_string()),
        ebuild_exe: tool_check(ebuild_exe, Some("未找到 EBuild.exe".to_string())),
        epackager_exe: tool_check(epackager_exe, Some("未找到 e-packager.exe".to_string())),
        eparser_exe: tool_check(eparser_exe, Some("未找到 eparser32.exe".to_string())),
        eparser_dll: tool_check(
            eparser_dll,
            Some("未找到可用的 ECodeParser.dll".to_string()),
        ),
        e_root: tool_check(e_root, Some("未找到易语言安装目录".to_string())),
        ecl_exe: tool_check(ecl_exe, Some("未找到 ecl.exe".to_string())),
        e_exe: tool_check(e_exe, Some("未找到 e.exe".to_string())),
        el_exe: tool_check(el_exe, Some("未找到 el.exe".to_string())),
        link_dll: tool_check(link_dll, Some("未找到 tools\\link.dll".to_string())),
        vc_link_exe: tool_check(
            vc_link_exe,
            Some("未找到 VC98linker\\bin\\link.exe".to_string()),
        ),
        static_lib_dir: tool_check(static_lib_dir, Some("未找到 static_lib".to_string())),
    }
}

#[cfg(test)]
mod resource_tests {
    use super::*;

    #[test]
    #[ignore = "requires the locally bundled EXUI runtime archive"]
    fn protected_exui_restores_all_required_files_and_preserves_local_version() {
        let root = std::env::temp_dir().join(format!(
            "eaicoding-exui-version-{:016x}",
            rand::random::<u64>()
        ));
        fs::create_dir_all(root.join("lib")).unwrap();
        fs::write(root.join("lib/ExuiKrnln.fne"), b"local-2025").unwrap();
        let zip = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/eroot/e.zip");
        let fne = prepare_exui_runtime(&zip, &root).unwrap();
        assert!(exui_runtime_valid(&root));
        assert_eq!(
            fs::read(root.join("lib/ExuiKrnln.fne")).unwrap(),
            b"local-2025"
        );
        fs::write(&fne, b"incomplete").unwrap();
        prepare_exui_runtime(&zip, &root).unwrap();
        assert!(exui_runtime_valid(&root));
        let adapter = root
            .join("static_lib")
            .join(format!("{EXUI_LIBRARY_KEY}_static.lib"));
        fs::write(adapter, b"damaged-runtime-adapter").unwrap();
        prepare_exui_runtime(&zip, &root).unwrap();
        assert!(exui_runtime_valid(&root));
        let source = root.join("program.e");
        let output = root.join("program.exe");
        fs::write(&source, b".eaicoding\\exui-20240921\\ExuiKrnln").unwrap();
        crate::support_library::stage_exui_core(&source, &root, &output).unwrap();
        let core = output.with_file_name("ExuiKrnln_Win32_20240921.lib");
        fs::write(&core, b"user-file").unwrap();
        assert!(crate::support_library::stage_exui_core(&source, &root, &output).is_err());
        assert_eq!(fs::read(core).unwrap(), b"user-file");
        fs::remove_dir_all(root).unwrap();
    }

    fn write_archive(path: &Path, entries: &[(&str, &[u8])]) {
        use std::io::Write;
        let mut archive = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for (name, contents) in entries {
            archive
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(contents).unwrap();
        }
        archive.finish().unwrap();
    }

    #[test]
    fn failed_extraction_is_retried_instead_of_adopting_a_partial_tree() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-unzip-{:016x}", rand::random::<u64>()));
        let target = root.join("eroot");
        fs::create_dir_all(&target).unwrap();
        let archive = root.join("e.zip");
        write_archive(
            &archive,
            &[("e.exe", b"compiler"), ("lib/core.fne", b"core")],
        );
        fs::write(target.join("lib"), b"blocks extraction").unwrap();
        assert!(prepare_eroot(&archive, &target).is_none());
        assert!(target.join("e.exe").is_file());
        assert!(incomplete_marker(&target).is_file());
        assert!(!target.join(FINGERPRINT_FILE).exists());
        fs::remove_file(target.join("lib")).unwrap();
        assert_eq!(prepare_eroot(&archive, &target), Some(target.clone()));
        assert_eq!(fs::read(target.join("lib/core.fne")).unwrap(), b"core");
        assert!(!incomplete_marker(&target).exists());
        assert!(read_fingerprint(&target).is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn archive_upgrade_refreshes_shipped_files_and_keeps_added_libraries() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-upgrade-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("eroot");
        let archive = root.join("e.zip");
        write_archive(&archive, &[("e.exe", b"old")]);
        assert!(prepare_eroot(&archive, &target).is_some());
        fs::create_dir_all(target.join("lib")).unwrap();
        fs::write(target.join("lib/user-only.fne"), b"user library").unwrap();
        write_archive(
            &archive,
            &[("e.exe", b"new compiler"), ("lib/core.fne", b"core")],
        );
        assert!(prepare_eroot(&archive, &target).is_some());
        assert_eq!(fs::read(target.join("e.exe")).unwrap(), b"new compiler");
        assert_eq!(fs::read(target.join("lib/core.fne")).unwrap(), b"core");
        assert_eq!(
            fs::read(target.join("lib/user-only.fne")).unwrap(),
            b"user library"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn current_checkout_resources_and_nonempty_tools_are_detected() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-tools-{:016x}", rand::random::<u64>()));
        let tools = root.join("src-tauri/resources/eagent-tools");
        fs::create_dir_all(&tools).unwrap();
        assert_eq!(local_resource_tools_root(&root), Some(tools.clone()));
        let executable = tools.join("probe.exe");
        fs::write(&executable, []).unwrap();
        assert!(!tool_check(Some(executable.clone()), None).exists);
        fs::write(&executable, [77, 90]).unwrap();
        assert!(tool_check(Some(executable.clone()), None).exists);
        fs::remove_file(&executable).unwrap();
        assert!(!tool_present(&executable));
        fs::create_dir(&executable).unwrap();
        assert!(!tool_present(&executable));
        fs::remove_dir_all(&root).unwrap();
    }
}
