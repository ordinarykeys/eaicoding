use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

#[path = "cli_permit.rs"]
mod permit;
pub use permit::Permit;

const MAX_FILES: usize = 2_000;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectError {
    Invalid,
    Denied,
    Missing,
    Unavailable,
    Failed,
    Conflict,
    Busy,
}

#[derive(Debug)]
pub struct Snapshot {
    pub files: Vec<Value>,
    pub truncated: bool,
    pub parsed: bool,
}

pub fn binary_ready(tools: &Path) -> bool {
    [
        tools.join("eparser32/eparser32.exe"),
        tools.join("ecodeparser/ECodeParser.dll"),
        tools.join("eroot/e.zip"),
    ]
    .iter()
    .all(|path| path.is_file() && fs::metadata(path).is_ok_and(|m| m.len() > 0))
}

fn decode(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.trim_start_matches('\u{feff}').to_owned();
    }
    encoding_rs::GBK.decode(bytes).0.into_owned()
}
fn relative(root: &Path, path: &Path) -> Result<String, ProjectError> {
    path.strip_prefix(root)
        .map_err(|_| ProjectError::Denied)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
}
fn ignored(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with('.')
        || [
            "node_modules",
            "target",
            "dist",
            "build",
            "cache",
            "logs",
            "private",
            "secret",
            "credential",
            "credentials",
            "password",
            "passwords",
            "token",
            ".env",
        ]
        .iter()
        .any(|part| n == *part || n.starts_with(&format!("{part}.")))
}
pub(crate) fn checked_metadata(path: &Path) -> Result<fs::Metadata, ProjectError> {
    let meta = fs::symlink_metadata(path).map_err(|_| ProjectError::Missing)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Directory junctions and other reparse points are not all symlinks.
        if meta.file_attributes() & 0x400 != 0 {
            return Err(ProjectError::Denied);
        }
    }
    if meta.file_type().is_symlink() {
        return Err(ProjectError::Denied);
    }
    Ok(meta)
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, ProjectError> {
    let meta = checked_metadata(path)?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Err(ProjectError::Invalid);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| ProjectError::Failed)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(ProjectError::Invalid);
    }
    Ok(bytes)
}

fn gather(
    dir: &Path,
    paths: &mut Vec<PathBuf>,
    truncated: &mut bool,
    depth: usize,
) -> Result<(), ProjectError> {
    if depth > 48 {
        *truncated = true;
        return Ok(());
    }
    for entry in fs::read_dir(dir).map_err(|_| ProjectError::Failed)? {
        if paths.len() >= MAX_FILES {
            *truncated = true;
            break;
        }
        let entry = entry.map_err(|_| ProjectError::Failed)?;
        if ignored(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let path = entry.path();
        let meta = checked_metadata(&path)?;
        if meta.is_dir() {
            gather(&path, paths, truncated, depth + 1)?;
        } else if meta.is_file() && is_text(&path) {
            paths.push(path);
        }
    }
    Ok(())
}

fn is_text(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("xml"))
}

fn parse_binary(input: &Path, tools: &Path) -> Result<String, ProjectError> {
    if !binary_ready(tools) {
        return Err(ProjectError::Unavailable);
    }
    let bytes = read_bounded(input)?;
    let exe = tools.join("eparser32/eparser32.exe");
    let dll = tools.join("ecodeparser/ECodeParser.dll");
    let eroot_zip = tools.join("eroot/e.zip");
    if !eroot_zip.is_file() {
        return Err(ProjectError::Unavailable);
    }
    let base = std::env::temp_dir().join(format!("eaicoding-cli-{:016x}", rand::random::<u64>()));
    fs::create_dir(&base).map_err(|_| ProjectError::Failed)?;
    let result = (|| {
        let eroot = crate::eagent_tools::prepare_eroot(&eroot_zip, &base.join("eroot"))
            .ok_or(ProjectError::Failed)?;
        let staged = base.join(input.file_name().ok_or(ProjectError::Invalid)?);
        fs::write(&staged, bytes).map_err(|_| ProjectError::Failed)?;
        let output = base.join("parsed.txt");
        let mut cmd = Command::new(exe);
        cmd.args([
            dll.as_os_str(),
            eroot.as_os_str(),
            staged.as_os_str(),
            output.as_os_str(),
        ]);
        cmd.current_dir(&base)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(system) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", system);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let status = cmd.status().map_err(|_| ProjectError::Unavailable)?;
        if !status.success() {
            return Err(ProjectError::Failed);
        }
        let output = read_bounded(&output).map_err(|_| ProjectError::Failed)?;
        if output.is_empty() {
            return Err(ProjectError::Failed);
        }
        Ok(decode(&output))
    })();
    let _ = fs::remove_dir_all(base);
    result
}
fn resolve(workspace: &Path, project: &str) -> Result<(PathBuf, PathBuf), ProjectError> {
    if project.is_empty() {
        return Err(ProjectError::Invalid);
    }
    let root = fs::canonicalize(workspace).map_err(|_| ProjectError::Missing)?;
    if !root.is_dir() {
        return Err(ProjectError::Invalid);
    }
    let mut target = root.clone();
    for part in Path::new(project).components() {
        match part {
            Component::CurDir => continue,
            Component::Normal(name)
                if !name.to_string_lossy().contains(':') && !ignored(&name.to_string_lossy()) =>
            {
                target.push(name)
            }
            _ => return Err(ProjectError::Denied),
        }
        checked_metadata(&target)?;
    }
    let target = fs::canonicalize(target).map_err(|_| ProjectError::Missing)?;
    relative(&root, &target)?;
    Ok((root, target))
}

pub fn load(workspace: &Path, project: &str, tools: &Path) -> Result<Snapshot, ProjectError> {
    let (root, target) = resolve(workspace, project)?;
    let relative_path = relative(&root, &target)?;
    if target.is_file() {
        let ext = target
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if ext.eq_ignore_ascii_case("e") || ext.eq_ignore_ascii_case("ec") {
            let text = parse_binary(&target, tools)?;
            return Ok(Snapshot {
                files: vec![json!({"path":relative_path,"text":text})],
                truncated: false,
                parsed: true,
            });
        }
    }
    read_text(&root, target, &mut BTreeMap::new())
}

fn read_text(
    root: &Path,
    target: PathBuf,
    hashes: &mut BTreeMap<String, String>,
) -> Result<Snapshot, ProjectError> {
    let mut truncated = false;
    let mut paths = Vec::new();
    if target.is_file() {
        if !is_text(&target) {
            return Err(ProjectError::Invalid);
        }
        paths.push(target);
    } else if target.is_dir() {
        // Only source files belong to an exported project; sibling asset text may be private.
        let src = target.join("src");
        let dir = if src.is_dir() {
            checked_metadata(&src)?;
            &src
        } else {
            &target
        };
        gather(dir, &mut paths, &mut truncated, 0)?;
        paths.sort();
    } else {
        return Err(ProjectError::Invalid);
    }
    let mut files = Vec::with_capacity(paths.len());
    let mut total = 0;
    for path in paths {
        let resolved = fs::canonicalize(&path).map_err(|_| ProjectError::Missing)?;
        let name = relative(root, &resolved)?;
        let len = checked_metadata(&path)?.len();
        if len > MAX_FILE_BYTES || total + len > MAX_TOTAL_BYTES {
            truncated = true;
            continue;
        }
        let bytes = read_bounded(&path)?;
        total += bytes.len() as u64;
        if total > MAX_TOTAL_BYTES {
            truncated = true;
            break;
        }
        if let Some(hash) = hashes.get_mut(&name) {
            // Exported source is UTF-8. Never write a lossy GBK preview back as UTF-8.
            std::str::from_utf8(&bytes).map_err(|_| ProjectError::Denied)?;
            *hash = crate::local_files::code_hash(&bytes);
        }
        files.push(json!({"path":name,"text":decode(&bytes)}));
    }
    if files.is_empty() {
        return Err(ProjectError::Invalid);
    }
    Ok(Snapshot {
        files,
        truncated,
        parsed: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp")
            .join(format!(
                "eaicoding-cli-project-{:016x}",
                rand::random::<u64>()
            ));
        fs::create_dir_all(&p).unwrap();
        p
    }
    #[test]
    fn rejects_parent_and_outside() {
        let root = temp();
        assert!(matches!(
            load(&root, "../escape", &root),
            Err(ProjectError::Denied)
        ));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn reads_text_tree_and_skips_private_content() {
        let root = temp();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join(".private")).unwrap();
        fs::write(root.join("src/a.txt"), "hello").unwrap();
        fs::write(root.join(".private/key.txt"), "secret").unwrap();
        let got = load(&root, ".", &root).unwrap();
        assert_eq!(got.files.len(), 1);
        assert_eq!(got.files[0]["text"], "hello");
        assert!(!got.parsed);
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_project_path() {
        use std::os::unix::fs::symlink;
        let root = temp();
        let outside = temp();
        fs::write(outside.join("a.txt"), "outside").unwrap();
        symlink(&outside, root.join("link")).unwrap();
        assert!(matches!(
            load(&root, "link/a.txt", &root),
            Err(ProjectError::Denied)
        ));
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }
    #[test]
    fn binary_readiness_requires_bundled_parser_and_runtime_archive() {
        let root = temp();
        for relative in [
            "eparser32/eparser32.exe",
            "ecodeparser/ECodeParser.dll",
            "eroot/e.zip",
        ] {
            let path = root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"fixture").unwrap();
        }
        assert!(binary_ready(&root));
        fs::remove_file(root.join("eroot/e.zip")).unwrap();
        assert!(!binary_ready(&root));
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "requires bundled Easy Language tools and a local temporary workspace"]
    fn bundled_console_project_is_parsed_without_mutation() {
        let tools = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools");
        let root = temp();
        let project = root.join("text");
        crate::epackager::create_project(&project, "控制台", false).unwrap();
        crate::epackager::add_source(
            &project,
            "程序集1",
            ".版本 2\n.程序集 程序集1\n.子程序 _启动子程序, 整数型\n返回 (0)\n",
        )
        .unwrap();
        let eroot =
            crate::eagent_tools::prepare_eroot(&tools.join("eroot/e.zip"), &root.join("eroot"))
                .unwrap();
        let binary = root.join("示例.e");
        let result = Command::new(tools.join("e-packager/e-packager.exe"))
            .current_dir(&root)
            .arg("--e-dir")
            .arg(eroot)
            .arg("pack")
            .arg(project)
            .arg(&binary)
            .output()
            .unwrap();
        assert!(result.status.success(), "{:?}", result);
        let before = fs::read(&binary).unwrap();
        let loaded = load(&root, "示例.e", &tools);
        assert_eq!(fs::read(&binary).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
        let snapshot = loaded.unwrap();
        assert!(snapshot.parsed);
        assert!(snapshot.files[0]["text"]
            .as_str()
            .unwrap()
            .contains("启动子程序"));
    }

    #[test]
    fn permit_checks_the_whole_batch_and_keeps_form_encoding() {
        let root = temp();
        crate::epackager::create_project(&root, "测试", true).unwrap();
        let form = "src/窗口.xml";
        let source = "src/模块.txt";
        let meta = root.join("project/_meta.json");
        let data =
            json!({"sourceFiles":[{"relativePath":source}],"formFiles":[{"relativePath":form}]});
        fs::write(&meta, data.to_string()).unwrap();
        fs::write(root.join(form), "\u{feff}<标题>旧</标题>\r\n").unwrap();
        fs::write(root.join(source), "哈哈哈").unwrap();
        fs::write(root.join("src/未登记.txt"), "只读").unwrap();
        assert!(matches!(
            Permit::open(&root, ".", &["src/未登记.txt".into()]),
            Err(ProjectError::Denied)
        ));
        let mut permit = Permit::open(&root, ".", &[form.into(), source.into()]).unwrap();
        permit.load().unwrap();
        let edit = json!({"path":form, "oldText":"旧", "newText":"$&"});
        let ambiguous = json!({"path":source, "oldText":"哈哈", "newText":"改"});
        let mut changed = Vec::new();
        assert_eq!(
            permit.commit(&[edit.clone(), ambiguous], &mut changed),
            Err(ProjectError::Denied)
        );
        assert!(changed.is_empty());
        let next = json!({"path":form, "oldText":"$&", "newText":"新"});
        permit.commit(&[edit, next], &mut changed).unwrap();
        assert_eq!(changed, [form]);
        assert_eq!(
            fs::read_to_string(root.join(form)).unwrap(),
            "\u{feff}<标题>新</标题>\r\n"
        );
        fs::write(meta, "{}").unwrap();
        let stale = json!({"path":source, "oldText":"哈哈哈", "newText":"改"});
        assert_eq!(
            permit.commit(&[stale], &mut changed),
            Err(ProjectError::Conflict)
        );
        assert_eq!(fs::read_to_string(root.join(source)).unwrap(), "哈哈哈");
        drop(permit);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn decodes_gbk() {
        assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4]), "中文");
    }
}
