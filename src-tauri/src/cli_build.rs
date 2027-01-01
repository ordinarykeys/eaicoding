#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[derive(Debug)]
pub struct BuildError {
    pub code: &'static str,
    pub message: String,
}

impl BuildError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub fn ready(tools: &Path) -> bool {
    let Ok(root) = fs::canonicalize(tools) else {
        return false;
    };
    ["e-packager/e-packager.exe", "ecl/ecl.exe", "eroot/e.zip"]
        .iter()
        .all(|relative| {
            fs::canonicalize(root.join(relative))
                .is_ok_and(|path| path.starts_with(&root) && path.is_file())
        })
}

fn ensure_project_safe(project: &Path) -> Result<PathBuf, BuildError> {
    let root = fs::canonicalize(project)
        .map_err(|_| BuildError::new("missing_dependency", "工程目录不可访问"))?;
    if !root.is_dir() || !crate::epackager::is_project(&root) {
        return Err(BuildError::new("missing_dependency", "不是有效的文本工程"));
    }
    let mut pending = vec![root.clone()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(&dir)
            .map_err(|_| BuildError::new("missing_dependency", "工程文件不可读取"))?
        {
            let entry =
                entry.map_err(|_| BuildError::new("missing_dependency", "工程文件不可读取"))?;
            let ty = crate::cli_project::checked_metadata(&entry.path()).map_err(|_| {
                BuildError::new("missing_dependency", "工程包含链接或不可读文件，已拒绝构建")
            })?;
            if ty.is_dir() {
                pending.push(entry.path());
            }
        }
    }
    let manifest = crate::epackager::read_json(&root.join("project/_meta.json"))
        .map_err(|_| BuildError::new("missing_dependency", "工程清单无效"))?;
    for kind in ["sourceFiles", "formFiles"] {
        for entry in manifest[kind].as_array().into_iter().flatten() {
            let name = entry["relativePath"]
                .as_str()
                .unwrap_or_default()
                .replace('\\', "/");
            if !name.starts_with("src/")
                || name.contains(':')
                || name.split('/').any(|part| matches!(part, "" | "." | ".."))
            {
                return Err(BuildError::new(
                    "missing_dependency",
                    "工程清单包含非法源码路径",
                ));
            }
        }
    }
    let meta = crate::epackager::read_json(&root.join("project/.module.json"))
        .map_err(|_| BuildError::new("missing_dependency", "工程元数据无效"))?;
    if let Some(deps) = meta
        .get("dependencies")
        .and_then(serde_json::Value::as_array)
    {
        for dep in deps {
            for key in ["path", "resolvedPath"] {
                if let Some(value) = dep
                    .get(key)
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    let candidate = Path::new(value);
                    // With --e-dir, pack resolves FNEs only in the bundled lib directory.
                    // Validate the local listing instead of the exporting machine’s path.
                    const CORE_LISTING: &str = "elib/系统核心支持库.txt";
                    let exported_core = key == "resolvedPath"
                        && dep["kind"] == "elib"
                        && dep["fileName"] == "krnln"
                        && dep["guid"] == "d09f2340818511d396f6aaf844c7e325"
                        && dep["path"] == ""
                        && dep["localWorkspace"] == CORE_LISTING
                        && candidate.is_absolute()
                        && candidate.ends_with("lib/krnln.fne");
                    let candidate = if exported_core {
                        root.join(CORE_LISTING)
                    } else if candidate.is_absolute() {
                        candidate.to_path_buf()
                    } else {
                        root.join(candidate)
                    };
                    let canonical = fs::canonicalize(candidate)
                        .map_err(|_| BuildError::new("missing_dependency", "工程依赖不可访问"))?;
                    if !canonical.starts_with(&root) || (exported_core && !canonical.is_file()) {
                        return Err(BuildError::new(
                            "missing_dependency",
                            "拒绝使用工程目录外部依赖",
                        ));
                    }
                }
            }
        }
    }
    Ok(root)
}

fn run_tool(
    exe: &Path,
    cwd: &Path,
    args: &[std::ffi::OsString],
) -> Result<std::process::Output, String> {
    let mut command = Command::new(exe);
    command
        .current_dir(cwd)
        .env_remove("EAICODING_API_KEY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(args);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command.output().map_err(|_| "无法启动构建工具".to_string())
}

pub fn run(
    project: &Path,
    tools: &Path,
    output: &Path,
    mut record: impl FnMut(&'static str, &'static str, Option<&Path>),
) -> Result<(), BuildError> {
    if !ready(tools) {
        return Err(BuildError::new(
            "build_unavailable",
            "缺少内置 e-packager、ECL 或 eroot",
        ));
    }
    if !output.is_absolute() || output.exists() {
        return Err(BuildError::new(
            "build_unavailable",
            "输出目录必须是不存在的绝对路径",
        ));
    }
    let project = ensure_project_safe(project)?;
    let parent = output
        .parent()
        .ok_or_else(|| BuildError::new("build_unavailable", "输出目录路径无效"))?;
    let parent = fs::canonicalize(parent)
        .map_err(|_| BuildError::new("build_unavailable", "输出目录父路径不可访问"))?;
    if parent.starts_with(&project) {
        return Err(BuildError::new(
            "build_unavailable",
            "输出目录不能位于原工程中",
        ));
    }
    fs::create_dir(output)
        .map_err(|_| BuildError::new("build_unavailable", "无法创建独立输出目录"))?;
    let eroot_dir = output.join(".eroot");
    let result = build(project, tools, output, &eroot_dir, &mut record);
    let _ = fs::remove_dir_all(eroot_dir);
    result
}

fn build(
    project: PathBuf,
    tools: &Path,
    output: &Path,
    eroot_dir: &Path,
    record: &mut impl FnMut(&'static str, &'static str, Option<&Path>),
) -> Result<(), BuildError> {
    let eroot = crate::eagent_tools::prepare_eroot(&tools.join("eroot/e.zip"), eroot_dir)
        .ok_or_else(|| BuildError::new("build_unavailable", "无法准备随包 eroot"))?;
    let packed = output.join("project.e");
    let packer = tools.join("e-packager/e-packager.exe");
    let pack_args = [
        "--e-dir".into(),
        eroot.as_os_str().into(),
        "pack".into(),
        // e-packager expects a Win32 path, not the verbatim prefix returned by canonicalize.
        crate::batch_edit::without_verbatim_prefix(project).into_os_string(),
        packed.as_os_str().into(),
    ];
    let pack = run_tool(&packer, output, &pack_args);
    let pack_ok = pack.as_ref().is_ok_and(|r| r.status.success())
        && fs::metadata(&packed).is_ok_and(|m| m.is_file() && m.len() > 0);
    if !pack_ok {
        record("pack", "failed", None);
        return Err(BuildError::new(
            "pack_failed",
            "e-packager 未成功生成有效 .e 文件",
        ));
    }
    record("pack", "passed", Some(&packed));
    let compiled = output.join("project.exe");
    let ecl = tools.join("ecl/ecl.exe");
    let result = run_tool(
        &ecl,
        ecl.parent().unwrap_or(tools),
        &[
            "make".into(),
            packed.as_os_str().into(),
            compiled.as_os_str().into(),
            "-epath".into(),
            eroot.join("e.exe").into_os_string(),
            "-nologo".into(),
            "-s".into(),
        ],
    );
    let compile_ok = result
        .as_ref()
        .is_ok_and(|r| r.status.success() || r.status.code() == Some(1))
        && crate::ecode_parser::hash_nonempty_pe_file(&compiled).is_ok();
    if !compile_ok {
        record("compile", "failed", None);
        let error = result
            .as_ref()
            .ok()
            .and_then(crate::ecode_parser::first_ecl_error);
        let mut message = "ECL 未成功生成有效 EXE".to_string();
        let mut code = "compile_failed";
        if let Some(error) = error {
            let detail: String = error.message.chars().take(256).collect();
            if [
                "找不到支持库",
                "未找到支持库",
                "无法载入支持库",
                "找不到模块",
                "缺少支持库",
            ]
            .iter()
            .any(|marker| detail.contains(marker))
            {
                code = "missing_dependency";
            }
            message = format!("ECL: {detail}");
            if let Some(line) = error.line {
                message.push_str(&format!("（编译器行号 {line}）"));
            }
        }
        return Err(BuildError::new(code, message));
    }
    record("compile", "passed", Some(&compiled));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp")
            .join(format!("cli-build-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn ready_requires_every_bundled_tool() {
        let root = temp();
        for path in ["e-packager/e-packager.exe", "ecl/ecl.exe", "eroot/e.zip"] {
            let full = root.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, b"x").unwrap();
        }
        assert!(ready(&root));
        fs::remove_file(root.join("ecl/ecl.exe")).unwrap();
        assert!(!ready(&root));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn rejects_external_manifest_and_dependency_paths() {
        let root = temp();
        let project = root.join("text");
        crate::epackager::create_project(&project, "测试", false).unwrap();
        assert!(ensure_project_safe(&project).is_ok());
        fs::write(root.join("outside.ec"), b"external").unwrap();
        let module = project.join("project/.module.json");
        fs::write(&module, r#"{"dependencies":[{"path":"../outside.ec"}]}"#).unwrap();
        assert_eq!(
            ensure_project_safe(&project).unwrap_err().code,
            "missing_dependency"
        );
        fs::write(module, "{}").unwrap();
        fs::write(
            project.join("project/_meta.json"),
            r#"{"formFiles":[{"relativePath":"src/../../outside.xml"}]}"#,
        )
        .unwrap();
        assert!(ensure_project_safe(&project).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn accepts_only_exported_packaged_core_library_hint() {
        let root = temp();
        let project = root.join("text");
        crate::epackager::create_project(&project, "测试", false).unwrap();
        let local = project.join("elib/系统核心支持库.txt");
        fs::create_dir_all(local.parent().unwrap()).unwrap();
        fs::write(&local, b"core library listing").unwrap();
        let module = project.join("project/.module.json");
        let mut meta = crate::epackager::read_json(&module).unwrap();
        let dep = &mut meta["dependencies"][0];
        dep["localWorkspace"] = serde_json::json!("elib/系统核心支持库.txt");
        dep["resolvedPath"] = serde_json::json!(root.join("old/lib/krnln.fne"));
        crate::epackager::write_json(&module, &meta).unwrap();
        assert!(ensure_project_safe(&project).is_ok());

        for (field, value) in [
            ("kind", serde_json::json!("ecom")),
            ("guid", serde_json::json!("other")),
            ("fileName", serde_json::json!("other")),
            ("path", serde_json::json!("../outside.ec")),
            (
                "resolvedPath",
                serde_json::json!(root.join("lib/other.fne")),
            ),
            ("localWorkspace", serde_json::json!("../outside.txt")),
        ] {
            let mut invalid = meta.clone();
            invalid["dependencies"][0][field] = value;
            crate::epackager::write_json(&module, &invalid).unwrap();
            assert_eq!(
                ensure_project_safe(&project).unwrap_err().code,
                "missing_dependency",
                "{field}"
            );
        }
        fs::remove_file(local).unwrap();
        crate::epackager::write_json(&module, &meta).unwrap();
        assert!(ensure_project_safe(&project).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "requires bundled Easy Language tools"]
    fn builds_temporary_console_project_with_bundled_tools() {
        let tools = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools");
        let root = temp();
        let project = root.join("project");
        crate::epackager::create_project(&project, "CLI 测试", false).unwrap();
        crate::epackager::add_source(
            &project,
            "程序集1",
            ".版本 2\n.程序集 程序集1\n.子程序 _启动子程序, 整数型\n返回 (0)\n",
        )
        .unwrap();
        let output = root.join("build");
        let mut events = Vec::new();
        run(&project, &tools, &output, |stage, status, artifact| {
            events.push((stage, status, artifact.map(Path::to_path_buf)))
        })
        .unwrap();
        assert!(output.join("project.e").is_file());
        assert!(output.join("project.exe").is_file());
        assert_eq!(
            events
                .iter()
                .map(|event| (event.0, event.1))
                .collect::<Vec<_>>(),
            vec![("pack", "passed"), ("compile", "passed")]
        );
        fs::remove_dir_all(root).unwrap();
    }
}
