//! e-packager owns the editable bundle and native identity metadata.
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

pub(crate) fn is_project(root: &Path) -> bool {
    root.join("info.json").is_file()
        && root.join("project/_meta.json").is_file()
        && root.join("src").is_dir()
}

pub(crate) fn read_json(path: &Path) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map_err(|error| format!("解析 {} 失败：{error}", path.display()))
}

pub(crate) fn write_text(path: &Path, text: &str) -> Result<(), String> {
    fs::create_dir_all(path.parent().ok_or("工程文件路径无效")?)
        .map_err(|error| error.to_string())?;
    let text = text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n");
    fs::write(path, format!("\u{feff}{text}"))
        .map_err(|error| format!("写入 {} 失败：{error}", path.display()))
}

pub(crate) fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    write_text(
        path,
        &serde_json::to_string_pretty(value).map_err(|error| error.to_string())?,
    )
}

pub(crate) fn create_project(root: &Path, name: &str, windows: bool) -> Result<(), String> {
    if root.join("info.json").exists() {
        return Err("拒绝覆盖已有文本工程".into());
    }
    for directory in ["src", "project", "image", "audio", "text"] {
        fs::create_dir_all(root.join(directory)).map_err(|error| error.to_string())?;
    }
    write_json(
        &root.join("info.json"),
        &json!({"version":1,"sourceFileKind":"e","sourceFileName":format!("{name}.e"),"sourcePath":"","toolUrl":"https://github.com/aiqinxuancai/e-packager"}),
    )?;
    write_json(
        &root.join("project/_meta.json"),
        &json!({
            "formatVersion":8,"sourceFileKind":"e","projectSubsystem":if windows {"windows"} else {"console"},
            "programTextFormat":"ide-literals-v1","programIdentityFormat":"native-views-v1","programCallFormat":"provenance-v1","constantTextFormat":"ide-long-text-v1",
            "sourceFiles":[],"formFiles":[],"windowBindings":[],"folders":[],"rootChildKeys":[],"folderAllocatedKey":0,
            "systemInfo":{"fileType":1,"compileMajor":5,"compileMinor":6,"compileType":if windows {0} else {1},"unknown1":1,"unknown2":1,"unknown3":0,"unknownType":458753,"reserved":[0,0,0,0,0,0,0,0],"extensionBytes":[]}
        }),
    )?;
    write_json(
        &root.join("project/.module.json"),
        &json!({"projectName":name,"versionText":"1.7","sourcePath":"","dependencies":[{"kind":"elib","name":"系统核心支持库","fileName":"krnln","guid":"d09f2340818511d396f6aaf844c7e325","versionText":"5.7","path":"","resolvedPath":"","reExport":false}]}),
    )?;
    for file in [".source_identity.json", ".call_bindings.json"] {
        write_json(
            &root.join("project").join(file),
            &json!({"formatVersion":1,"pages":{}}),
        )?;
    }
    for kind in ["image", "audio"] {
        write_json(&root.join(kind).join("list.json"), &json!({"items":[]}))?;
    }
    write_json(
        &root.join("text/list.json"),
        &json!({"formatVersion":1,"constants":[]}),
    )?;
    for file in [
        ".全局变量.txt",
        ".数据类型.txt",
        ".DLL声明.txt",
        ".常量.txt",
    ] {
        write_text(&root.join("src").join(file), "")?;
    }
    Ok(())
}

pub(crate) fn add_source(root: &Path, assembly: &str, code: &str) -> Result<PathBuf, String> {
    if assembly.is_empty()
        || assembly
            .chars()
            .any(|ch| matches!(ch, '/' | '\\' | ':' | '\0'))
    {
        return Err("程序集名不能用于文件路径".into());
    }
    let relative = format!("src/{assembly}.txt");
    let key = format!("class:{assembly}");
    write_text(&root.join(&relative), code)?;
    let path = root.join("project/_meta.json");
    let mut meta = read_json(&path)?;
    meta["sourceFiles"].as_array_mut().ok_or("sourceFiles 必须是数组")?.push(json!({"key":key,"logicalName":assembly,"relativePath":relative,"literalFormat":"ide","callBindings":false,"identityBindings":false}));
    meta["rootChildKeys"]
        .as_array_mut()
        .ok_or("rootChildKeys 必须是数组")?
        .push(json!(key));
    write_json(&path, &meta)?;
    Ok(root.join(relative))
}

pub(crate) async fn run(
    executable: &Path,
    e_root: &Path,
    args: &[String],
    current_dir: &Path,
) -> Result<(bool, String, String), String> {
    let mut command = tokio::process::Command::new(executable);
    command
        // Global options go first: upstream otherwise pairs --no-tool-output with the next flag.
        .arg("--e-dir")
        .arg(e_root)
        .args(args)
        .current_dir(current_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let child = command
        .spawn()
        .map_err(|error| format!("启动 e-packager 失败：{error}"))?;
    let _process_tree =
        crate::process_tree::ProcessTree::attach(child.id().ok_or("e-packager 缺少进程ID")?)?;
    let output = tokio::time::timeout(Duration::from_secs(300), child.wait_with_output())
        .await
        .map_err(|_| "e-packager 超过5分钟，已停止本次进程".to_string())?
        .map_err(|error| format!("读取 e-packager 结果失败：{error}"))?;
    let decode = |bytes: &[u8]| {
        String::from_utf8(bytes.to_vec())
            .unwrap_or_else(|_| encoding_rs::GBK.decode(bytes).0.into_owned())
    };
    Ok((
        output.status.success(),
        decode(&output.stdout),
        decode(&output.stderr),
    ))
}

pub(crate) async fn update_dependencies(
    executable: &Path,
    e_root: &Path,
    project: &Path,
    paths: &[String],
) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let helper = executable
        .parent()
        .and_then(Path::parent)
        .ok_or("工具目录无效")?
        .join("support-library/support-library-probe.exe");
    let mut args = vec!["update".into(), project.to_string_lossy().into_owned()];
    let mut seen = std::collections::HashSet::new();
    let mut libraries = Vec::new();
    for value in paths {
        let path =
            fs::canonicalize(value).map_err(|error| format!("依赖不可访问 {value}：{error}"))?;
        if !seen.insert(path.to_string_lossy().to_lowercase()) {
            continue;
        }
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("fne"))
        {
            let info = crate::support_library::inspect_with_helper(
                &helper,
                &path,
                &project.join(".eagent/support-library"),
                None,
                Some(1),
            )
            .await?;
            if libraries.iter().any(
                |previous: &crate::support_library::SupportLibraryInspection| {
                    crate::support_library::same_guid(
                        &previous.metadata["guid"],
                        &info.metadata["guid"],
                    ) && previous.file_sha256 != info.file_sha256
                },
            ) {
                return Err(format!(
                    "输入包含同一GUID的不同支持库版本：{}",
                    path.display()
                ));
            }
            libraries.push(info);
            args.extend(["--add-elib".into(), path.to_string_lossy().into_owned()]);
        } else {
            args.extend(["--add-ecom".into(), path.to_string_lossy().into_owned()]);
        }
    }
    let (success, stdout, stderr) = run(executable, e_root, &args, project).await?;
    if !success {
        return Err(format!("更新工程依赖失败：{stdout}\n{stderr}"));
    }
    if libraries.is_empty() {
        return Ok(());
    }
    // Upstream update drops explicit FNE paths and may retain an older version.
    let module_path = project.join("project/.module.json");
    let mut module = read_json(&module_path)?;
    let entries = module["dependencies"]
        .as_array_mut()
        .ok_or("dependencies 必须是数组")?;
    for info in libraries {
        let entry = entries
            .iter_mut()
            .find(|entry| {
                entry["kind"] == "elib"
                    && crate::support_library::same_guid(&entry["guid"], &info.metadata["guid"])
            })
            .ok_or_else(|| format!("新增支持库未出现在工程依赖中：{}", info.fne_path))?;
        entry["fileName"] = json!(crate::support_library::supplied_library_key(
            e_root,
            Path::new(&info.fne_path)
        )?);
        entry["resolvedPath"] = json!(info.fne_path);
        entry["name"] = info.metadata["name"].clone();
        entry["versionText"] = json!(format!(
            "{}.{}",
            info.metadata["version"]["major"]
                .as_u64()
                .ok_or("支持库版本缺少major")?,
            info.metadata["version"]["minor"]
                .as_u64()
                .ok_or("支持库版本缺少minor")?
        ));
    }
    write_json(&module_path, &module)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "native roundtrip; set EAICODING_EPACKAGER_SOURCE, ROOT and WORK"]
    fn native_roundtrip_fixture() {
        let source = PathBuf::from(std::env::var("EAICODING_EPACKAGER_SOURCE").unwrap());
        let e_root = PathBuf::from(std::env::var("EAICODING_EPACKAGER_ROOT").unwrap());
        let work = PathBuf::from(std::env::var("EAICODING_EPACKAGER_WORK").unwrap());
        fs::create_dir(&work).unwrap();
        let executable = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/eagent-tools/e-packager/e-packager.exe");
        let original = fs::read(&source).unwrap();
        let project = work.join("project");
        tauri::async_runtime::block_on(async {
            for args in [
                vec![
                    "unpack".into(),
                    source.to_string_lossy().into_owned(),
                    project.to_string_lossy().into_owned(),
                    "--no-tool-output".into(),
                ],
                vec![
                    "pack".into(),
                    project.to_string_lossy().into_owned(),
                    work.join("unchanged.e").to_string_lossy().into_owned(),
                ],
            ] {
                let (success, stdout, stderr) =
                    run(&executable, &e_root, &args, &work).await.unwrap();
                assert!(success, "{stdout}\n{stderr}");
            }
            assert_eq!(fs::read(work.join("unchanged.e")).unwrap(), original);
            let path = project.join("src/窗口程序集_启动窗口.txt");
            let mut code = fs::read_to_string(&path).unwrap();
            code.push_str("\r\n' EAiCoding native roundtrip: edited source\r\n");
            write_text(&path, &code).unwrap();
            let map = crate::ecode_project::summarize(&project, false, Some(0)).unwrap();
            assert!(map.success && !map.source_files.is_empty() && map.windows.len() == 3);
            for args in [
                vec![
                    "pack".into(),
                    project.to_string_lossy().into_owned(),
                    work.join("edited.e").to_string_lossy().into_owned(),
                ],
                vec![
                    "unpack".into(),
                    work.join("edited.e").to_string_lossy().into_owned(),
                    work.join("readback").to_string_lossy().into_owned(),
                    "--no-tool-output".into(),
                ],
            ] {
                let (success, stdout, stderr) =
                    run(&executable, &e_root, &args, &work).await.unwrap();
                assert!(success, "{stdout}\n{stderr}");
            }
            let readback =
                fs::read_to_string(work.join("readback/src/窗口程序集_启动窗口.txt")).unwrap();
            assert!(readback.contains("EAiCoding native roundtrip: edited source"));
            for window in ["_启动窗口", "_自定义渲染", "_验证窗口"] {
                let relative = format!("src/{window}.xml");
                assert!(
                    fs::read(project.join(&relative)).unwrap()
                        == fs::read(work.join("readback").join(&relative)).unwrap(),
                    "window identities, payloads and event bindings changed: {window}"
                );
            }
        });
        assert_eq!(fs::read(source).unwrap(), original);
    }

    #[test]
    #[ignore = "generated bundle toolchain; requires EAICODING_EPACKAGER_ROOT and WORK"]
    fn generated_console_fixture() {
        let e_root = PathBuf::from(std::env::var("EAICODING_EPACKAGER_ROOT").unwrap());
        let work = PathBuf::from(std::env::var("EAICODING_EPACKAGER_WORK").unwrap());
        let project = work.join("console");
        create_project(&project, "控制台程序", false).unwrap();
        add_source(&project, "程序集1", ".版本 2\r\n.程序集 程序集1\r\n.子程序 _启动子程序, 整数型\r\n标准输出 (, 到文本 ({79,75}))\r\n返回 (0)\r\n").unwrap();
        let executable = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/eagent-tools/e-packager/e-packager.exe");
        tauri::async_runtime::block_on(async {
            let external = work.join("external/spec.fne");
            fs::create_dir_all(external.parent().unwrap()).unwrap();
            fs::copy(e_root.join("lib/spec.fne"), &external).unwrap();
            update_dependencies(
                &executable,
                &e_root,
                &project,
                &[external.to_string_lossy().into_owned()],
            )
            .await
            .unwrap();
            let module = read_json(&project.join("project/.module.json")).unwrap();
            let library = module["dependencies"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| {
                    entry["resolvedPath"]
                        .as_str()
                        .is_some_and(|path| path.contains("external"))
                })
                .unwrap();
            assert_ne!(
                library["fileName"], "spec",
                "explicit library must not degrade to installation lookup"
            );
            let args = vec![
                "pack".into(),
                project.to_string_lossy().into_owned(),
                work.join("console.e").to_string_lossy().into_owned(),
            ];
            let (success, stdout, stderr) =
                run(&executable, &e_root, &args, &project).await.unwrap();
            assert!(success, "{stdout}\n{stderr}");
            let args = vec![
                "unpack".into(),
                work.join("console.e").to_string_lossy().into_owned(),
                work.join("console-readback").to_string_lossy().into_owned(),
                "--no-tool-output".into(),
            ];
            let (success, stdout, stderr) = run(&executable, &e_root, &args, &work).await.unwrap();
            assert!(success, "{stdout}\n{stderr}");
        });
        let meta = read_json(&work.join("console-readback/project/_meta.json")).unwrap();
        assert_eq!(meta["systemInfo"]["compileType"], 1);
        assert!(
            fs::read_to_string(work.join("console-readback/src/程序集1.txt"))
                .unwrap()
                .contains("标准输出")
        );
    }
    #[test]
    fn new_projects_have_native_metadata_and_editable_source() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-packager-{:016x}", rand::random::<u64>()));
        create_project(&root, "控制台", false).unwrap();
        add_source(
            &root,
            "程序集1",
            ".版本 2\n.程序集 程序集1\n.子程序 _启动子程序, 整数型\n返回 (0)\n",
        )
        .unwrap();
        assert!(is_project(&root));
        let meta = read_json(&root.join("project/_meta.json")).unwrap();
        assert_eq!(meta["systemInfo"]["compileType"], 1);
        assert_eq!(meta["sourceFiles"][0]["relativePath"], "src/程序集1.txt");
        assert!(add_source(&root, "../坏路径", "").is_err());
        assert!(create_project(&root, "覆盖", false).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
