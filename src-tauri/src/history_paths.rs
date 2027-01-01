use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryNativePathsRequest {
    pub command: String,
    pub args: Value,
    pub workspace_root: String,
}

#[derive(Debug, Serialize)]
pub struct HistoryNativePathsResult {
    pub args: Value,
    pub paths: Vec<String>,
}

fn argument(args: &Map<String, Value>, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(format!("history_native_path_argument:{key}")),
    }
}

fn absolute_path(value: &Path, base: &Path) -> Result<PathBuf, String> {
    if !value.is_absolute()
        && (value.has_root() || matches!(value.components().next(), Some(Component::Prefix(_))))
    {
        return Err("history_native_path_ambiguous".into());
    }
    let path = if value.is_absolute() {
        value.to_path_buf()
    } else {
        base.join(value)
    };
    let mut normalized = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir => {
                if normalized.file_name().is_none() || !normalized.pop() {
                    return Err("history_native_path_invalid".into());
                }
            }
            _ => normalized.push(part.as_os_str()),
        }
    }
    Ok(normalized)
}

fn set_path(
    args: &mut Map<String, Value>,
    key: &str,
    fallback: Option<PathBuf>,
    base: &Path,
) -> Result<PathBuf, String> {
    let raw = argument(args, key)?
        .map(PathBuf::from)
        .or(fallback)
        .ok_or_else(|| format!("history_native_path_required:{key}"))?;
    let path = absolute_path(&raw, base)?;
    args.insert(
        key.into(),
        Value::String(path.to_string_lossy().into_owned()),
    );
    Ok(path)
}

fn require_new_directory(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("history_native_path_stat:{error}")),
        Ok(_) => Err(format!(
            "history_native_directory_exists:{}",
            path.display()
        )),
    }
}

fn compile_companions(source: &Path, output: &Path) -> Result<Vec<PathBuf>, String> {
    let bytes = fs::read(source).map_err(|error| format!("history_native_source_read:{error}"))?;
    let protected = format!(
        "{}\\ExuiKrnln",
        crate::eagent_tools::EXUI_VERSION_DIR.replace('/', "\\")
    );
    let uses_exui = [protected.as_str(), crate::eagent_tools::EXUI_LIBRARY_KEY]
        .iter()
        .any(|key| {
            bytes
                .windows(key.len())
                .any(|part| part.eq_ignore_ascii_case(key.as_bytes()))
        });
    // This is the exact project-side file written by support_library::stage_exui_core.
    Ok(if uses_exui {
        vec![output.with_file_name("ExuiKrnln_Win32_20240921.lib")]
    } else {
        Vec::new()
    })
}

fn plan_native_paths(
    data_root: &Path,
    request: HistoryNativePathsRequest,
    id: &str,
) -> Result<HistoryNativePathsResult, String> {
    let mut args = request
        .args
        .as_object()
        .cloned()
        .ok_or("history_native_args_not_object")?;
    let workspace = PathBuf::from(&request.workspace_root);
    if !request.workspace_root.is_empty() && !workspace.is_absolute() {
        return Err("history_native_workspace_not_absolute".into());
    }
    let base = if request.workspace_root.is_empty() {
        std::env::current_dir().map_err(|error| error.to_string())?
    } else {
        absolute_path(&workspace, &workspace)?
    };
    let default_output = || {
        data_root
            .join("auto-runs")
            .join(format!("run-{id}"))
            .join("generated.e")
    };
    let mut paths = Vec::new();
    match request.command.as_str() {
        "write_text_file" | "apply_text_patch_for_agent" | "edit_window_controls_for_agent" => {
            paths.push(set_path(&mut args, "filePath", None, &base)?)
        }
        "generate_efile_from_code" | "generate_gui_project" => {
            let gui = request.command == "generate_gui_project";
            // The UI planner chooses a fresh scope. Never accept a model-supplied workDir.
            let work = if request.workspace_root.is_empty() {
                data_root
                    .join("generated-ecode")
                    .join(format!("{}-{id}", if gui { "gui" } else { "project" }))
            } else {
                base.join(".eagent").join("generated").join(id)
            };
            require_new_directory(&work)?;
            args.remove("work_dir");
            args.insert(
                "workDir".into(),
                Value::String(work.to_string_lossy().into_owned()),
            );
            let fallback = if gui {
                work.join("窗口程序.e")
            } else {
                default_output()
            };
            let output = set_path(&mut args, "outputPath", Some(fallback), &base)?;
            paths.extend([work, output]);
        }
        "generate_efile_from_ecode" => {
            let project = set_path(&mut args, "ecodeDir", None, &base)?;
            let output = crate::efile_paths::resolve_efile_output(
                &project,
                argument(&args, "outputPath")?.as_deref(),
            )?;
            paths.push(set_path(&mut args, "outputPath", Some(output), &base)?);
        }
        "export_efile_to_ecode" => {
            let source = set_path(&mut args, "sourcePath", None, &base)?;
            let stem = source
                .file_stem()
                .unwrap_or_else(|| std::ffi::OsStr::new("project"))
                .to_string_lossy();
            let fallback = data_root.join("ecode").join(format!("{stem}-{id}"));
            let output = set_path(&mut args, "outputDir", Some(fallback), &base)?;
            require_new_directory(&output)?;
            paths.push(output);
        }
        "compile_efile" => {
            let source = set_path(&mut args, "sourcePath", None, &base)?;
            let output = set_path(
                &mut args,
                "outputPath",
                Some(source.with_extension("exe")),
                &base,
            )?;
            paths.extend(compile_companions(&source, &output)?);
            paths.push(output);
        }
        _ => {
            return Err(format!(
                "history_native_command_unsupported:{}",
                request.command
            ))
        }
    }
    // No directory enumeration or writes occur here. History prepare validates links/canonical paths.
    Ok(HistoryNativePathsResult {
        args: Value::Object(args),
        paths: paths
            .into_iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
    })
}

#[tauri::command]
pub async fn session_history_native_paths(
    app: AppHandle,
    request: HistoryNativePathsRequest,
) -> Result<HistoryNativePathsResult, String> {
    let data_root = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    let id = format!(
        "{}-{}-{:016x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_millis(),
        std::process::id(),
        rand::random::<u64>()
    );
    tokio::task::spawn_blocking(move || plan_native_paths(&data_root, request, &id))
        .await
        .map_err(|error| format!("history_native_path_task:{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "eaicoding-history-paths-{:016x}",
                rand::random::<u64>()
            ));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
        fn plan(
            &self,
            command: &str,
            args: Value,
            workspace: bool,
        ) -> Result<HistoryNativePathsResult, String> {
            plan_native_paths(
                &self.0.join("app-local"),
                HistoryNativePathsRequest {
                    command: command.into(),
                    args,
                    workspace_root: if workspace {
                        self.0.to_string_lossy().into_owned()
                    } else {
                        String::new()
                    },
                },
                "fixture",
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn code_plan_freezes_generated_sources_and_exact_configured_output() {
        let f = Fixture::new();
        let plan = f
            .plan(
                "generate_efile_from_code",
                json!({"code":"source", "outputPath":"build/custom.e", "workDir":"untrusted"}),
                true,
            )
            .unwrap();
        let work = f.0.join(".eagent").join("generated").join("fixture");
        let output = f.0.join("build").join("custom.e");
        assert_eq!(
            plan.paths,
            vec![work.to_string_lossy(), output.to_string_lossy()]
        );
        assert_eq!(plan.args["workDir"], work.to_string_lossy().as_ref());
        assert_eq!(plan.args["outputPath"], output.to_string_lossy().as_ref());
        assert_eq!(plan.args["code"], "source");
        assert!(!work.exists());
        assert!(!plan
            .paths
            .contains(&f.0.join("build").to_string_lossy().into_owned()));
    }

    #[test]
    fn gui_and_console_defaults_include_the_whole_new_generated_project() {
        let f = Fixture::new();
        let gui = f
            .plan(
                "generate_gui_project",
                json!({"project":{},"work_dir":"bad"}),
                true,
            )
            .unwrap();
        let work = f.0.join(".eagent").join("generated").join("fixture");
        assert_eq!(
            gui.args["outputPath"],
            work.join("窗口程序.e").to_string_lossy().as_ref()
        );
        assert!(gui.args.get("work_dir").is_none());
        assert!(gui.paths.contains(&work.to_string_lossy().into_owned()));
        let code = f
            .plan("generate_efile_from_code", json!({}), false)
            .unwrap();
        assert!(code.paths.contains(
            &f.0.join("app-local")
                .join("generated-ecode")
                .join("project-fixture")
                .to_string_lossy()
                .into_owned()
        ));
        assert!(code.paths.contains(
            &f.0.join("app-local")
                .join("auto-runs")
                .join("run-fixture")
                .join("generated.e")
                .to_string_lossy()
                .into_owned()
        ));
        assert!(!f.0.join("app-local").exists());
    }

    #[test]
    fn export_plans_only_a_new_directory_and_refuses_existing_even_when_empty() {
        let f = Fixture::new();
        let plan = f
            .plan("export_efile_to_ecode", json!({"sourcePath":"old.e"}), true)
            .unwrap();
        let expected = f.0.join("app-local").join("ecode").join("old-fixture");
        assert_eq!(plan.paths, vec![expected.to_string_lossy()]);
        assert_eq!(plan.args["outputDir"], expected.to_string_lossy().as_ref());
        assert!(!expected.exists());
        fs::create_dir(f.0.join("existing")).unwrap();
        assert!(f
            .plan(
                "export_efile_to_ecode",
                json!({"sourcePath":"old.e","outputDir":"existing"}),
                true
            )
            .unwrap_err()
            .contains("directory_exists"));
    }

    #[test]
    fn compile_plan_has_only_executable_and_actual_protected_exui_companion() {
        let f = Fixture::new();
        let source = f.0.join("source.e");
        fs::write(&source, b"ordinary source").unwrap();
        let ordinary = f
            .plan("compile_efile", json!({"sourcePath":source}), true)
            .unwrap();
        assert_eq!(
            ordinary.paths,
            vec![source.with_extension("exe").to_string_lossy()]
        );
        fs::write(&source, crate::eagent_tools::EXUI_LIBRARY_KEY.as_bytes()).unwrap();
        let plan = f
            .plan(
                "compile_efile",
                json!({"sourcePath":source,"outputPath":"build/app.exe"}),
                true,
            )
            .unwrap();
        let output = f.0.join("build").join("app.exe");
        let companion = output.with_file_name("ExuiKrnln_Win32_20240921.lib");
        assert_eq!(
            plan.paths,
            vec![companion.to_string_lossy(), output.to_string_lossy()]
        );
        assert!(!plan
            .paths
            .contains(&f.0.join("build").to_string_lossy().into_owned()));
    }

    #[test]
    fn repack_and_text_write_do_not_protect_source_or_output_parents() {
        let f = Fixture::new();
        let repack = f
            .plan(
                "generate_efile_from_ecode",
                json!({"ecodeDir":"user/project", "outputPath":"build/app.e"}),
                true,
            )
            .unwrap();
        assert_eq!(
            repack.paths,
            vec![f.0.join("build").join("app.e").to_string_lossy()]
        );
        assert_eq!(
            repack.args["ecodeDir"],
            f.0.join("user").join("project").to_string_lossy().as_ref()
        );
        let write = f
            .plan(
                "apply_text_patch_for_agent",
                json!({"filePath":"src/../src/a.txt", "expectedHash":"baseline"}),
                true,
            )
            .unwrap();
        assert_eq!(
            write.paths,
            vec![f.0.join("src").join("a.txt").to_string_lossy()]
        );
        assert_eq!(write.args["expectedHash"], "baseline");
    }

    #[test]
    fn window_edits_protect_only_the_exact_xml_and_preserve_the_plan() {
        let f = Fixture::new();
        let operations = json!([{"op":"delete","target":{"name":"B"}}]);
        let plan = f
            .plan(
                "edit_window_controls_for_agent",
                json!({
                    "filePath":"src/main.xml", "expectedHash":"a".repeat(64),
                    "operations":operations, "dryRun":false
                }),
                true,
            )
            .unwrap();
        assert_eq!(
            plan.paths,
            vec![f.0.join("src").join("main.xml").to_string_lossy()]
        );
        assert_eq!(plan.args["operations"], operations);
        assert_eq!(plan.args["expectedHash"], "a".repeat(64));
        assert_eq!(std::fs::read_dir(&f.0).unwrap().count(), 0);
    }

    #[test]
    fn unknown_commands_and_non_string_paths_fail_without_disk_mutation() {
        let f = Fixture::new();
        assert!(f.plan("unknown", json!({}), true).is_err());
        assert!(f
            .plan("write_text_file", json!({"filePath":1}), true)
            .is_err());
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 0);
    }
}
