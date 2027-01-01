use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::easy_language_sdk::{probe_easy_language_env, EasyLanguageEnvProbe};

/// Directory markers that identify the project root while walking up from the workspace.
/// Only `.git`: tooling directories such as `.codegraph` also exist in home directories
/// and would silently promote an unrelated ancestor to project root.
const PROJECT_ROOT_MARKERS: &[&str] = &[".git"];
/// Instruction files loaded from every directory between the project root and the workspace.
const BASE_CANDIDATES: &[&str] = &["AGENTS.md", "CLAUDE.md"];
/// Local overlays loaded after the base candidates of the same directory.
const LOCAL_CANDIDATES: &[&str] = &["AGENTS.local.md", "CLAUDE.local.md"];
const MAX_INSTRUCTION_FILES: usize = 32;
/// One source file above this size is reported but never read into the prompt.
const MAX_SOURCE_BYTES: u64 = 262_144;
const MAX_ROOT_DEPTH: usize = 24;

#[derive(Debug, Clone, Serialize)]
pub struct InstructionFile {
    pub path: String,
    pub display_path: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceInstructions {
    pub project_root: String,
    pub workspace_root: String,
    pub files: Vec<InstructionFile>,
    pub oversized: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct PreparedWorkspaceInstructions {
    pub files: Vec<PreparedInstructionSource>,
    pub oversized: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreparedInstructionSource {
    pub display: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreparedAgentContext {
    pub instructions: PreparedWorkspaceInstructions,
    pub probe: Option<EasyLanguageEnvProbe>,
}

fn canonical_directory(path: &Path) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("工作区目录不可访问：{}：{error}", path.display()))?;
    if !canonical.is_dir() {
        return Err(format!("工作区不是目录：{}", canonical.display()));
    }
    Ok(canonical)
}

/// Walk up from the workspace until a project marker is found. Discovery stops at the
/// first marker so a nested checkout keeps its own root; no marker keeps the workspace.
fn find_project_root(workspace: &Path) -> PathBuf {
    let mut current = workspace.to_path_buf();
    for _ in 0..MAX_ROOT_DEPTH {
        if PROJECT_ROOT_MARKERS
            .iter()
            .any(|marker| current.join(marker).exists())
        {
            return current;
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => break,
        }
    }
    workspace.to_path_buf()
}

/// Directories from the project root down to the workspace, broadest first.
fn directory_chain(root: &Path, leaf: &Path) -> Vec<PathBuf> {
    if leaf == root || !leaf.starts_with(root) {
        return vec![leaf.to_path_buf()];
    }
    let mut chain = vec![leaf.to_path_buf()];
    let mut current = leaf;
    while current != root {
        let Some(parent) = current.parent() else {
            break;
        };
        if !parent.starts_with(root) {
            break;
        }
        chain.push(parent.to_path_buf());
        current = parent;
    }
    chain.reverse();
    chain
}

fn display_path(root: &Path, file: &Path) -> String {
    let root = without_verbatim_prefix(root);
    let file = without_verbatim_prefix(file);
    file.strip_prefix(&root)
        .unwrap_or(&file)
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Windows canonical paths carry a `\\?\` verbatim prefix; prompts and display paths
/// should show the plain form.
fn without_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

fn collect(workspace_root: &str) -> Result<WorkspaceInstructions, String> {
    let workspace = canonical_directory(Path::new(workspace_root))?;
    let project_root = find_project_root(&workspace);
    let mut files = Vec::new();
    let mut oversized = Vec::new();
    let mut notes = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for directory in directory_chain(&project_root, &workspace) {
        for name in BASE_CANDIDATES.iter().chain(LOCAL_CANDIDATES.iter()) {
            let path = directory.join(name);
            let Ok(entry_metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !entry_metadata.file_type().is_symlink() && !entry_metadata.is_file() {
                continue;
            }
            let Ok(canonical) = fs::canonicalize(&path) else {
                continue;
            };
            if !canonical.starts_with(&project_root)
                || !canonical
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|actual| actual.eq_ignore_ascii_case(name))
            {
                continue;
            }
            let Ok(metadata) = fs::metadata(&canonical) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            if !seen.insert(canonical.clone()) {
                continue;
            }
            let display = display_path(&project_root, &path);
            if metadata.len() > MAX_SOURCE_BYTES {
                oversized.push(display);
                continue;
            }
            if files.len() >= MAX_INSTRUCTION_FILES {
                notes.push(format!(
                    "指令文件超过 {MAX_INSTRUCTION_FILES} 个，已忽略 {display}"
                ));
                continue;
            }
            files.push(InstructionFile {
                path: canonical.to_string_lossy().into_owned(),
                display_path: display,
                bytes: metadata.len(),
            });
        }
    }
    Ok(WorkspaceInstructions {
        project_root: without_verbatim_prefix(&project_root)
            .to_string_lossy()
            .into_owned(),
        workspace_root: without_verbatim_prefix(&workspace)
            .to_string_lossy()
            .into_owned(),
        files,
        oversized,
        notes,
    })
}

fn read_instruction_sources(workspace_root: &str) -> Result<PreparedWorkspaceInstructions, String> {
    read_collected_instruction_sources(collect(workspace_root)?)
}

fn read_collected_instruction_sources(
    collected: WorkspaceInstructions,
) -> Result<PreparedWorkspaceInstructions, String> {
    let project_root = fs::canonicalize(&collected.project_root)
        .map_err(|error| format!("项目目录不可访问：{error}"))?;
    let mut result = PreparedWorkspaceInstructions {
        files: Vec::with_capacity(collected.files.len()),
        oversized: collected.oversized,
        notes: collected.notes,
    };
    for file in collected.files {
        let path = PathBuf::from(&file.path);
        let canonical = match fs::canonicalize(&path) {
            Ok(path)
                if path == Path::new(&file.path)
                    && path.starts_with(&project_root)
                    && path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            BASE_CANDIDATES
                                .iter()
                                .chain(LOCAL_CANDIDATES.iter())
                                .any(|candidate| name.eq_ignore_ascii_case(candidate))
                        }) =>
            {
                path
            }
            _ => {
                result.notes.push(format!(
                    "指令文件在读取前发生变化，已跳过 {}",
                    file.display_path
                ));
                continue;
            }
        };
        let mut bytes = Vec::new();
        let read = fs::File::open(&canonical)
            .and_then(|file| file.take(MAX_SOURCE_BYTES + 1).read_to_end(&mut bytes));
        if let Err(error) = read {
            result.notes.push(format!(
                "读取指令文件失败，已跳过 {}：{error}",
                file.display_path
            ));
            continue;
        }
        if bytes.len() as u64 > MAX_SOURCE_BYTES {
            result.oversized.push(file.display_path);
            continue;
        }
        let content = match String::from_utf8(bytes) {
            Ok(content) => content,
            Err(error) => encoding_rs::GBK.decode(&error.into_bytes()).0.into_owned(),
        };
        result.files.push(PreparedInstructionSource {
            display: file.display_path,
            content,
        });
    }
    Ok(result)
}

#[tauri::command]
pub async fn prepare_agent_context(
    app: tauri::AppHandle,
    workspace_root: String,
    agent_permission: Option<serde_json::Value>,
) -> Result<PreparedAgentContext, String> {
    if agent_permission.is_none() {
        return Err("Agent 上下文预加载需要有效调用许可".into());
    }
    let instruction_root = workspace_root.clone();
    let instructions =
        tauri::async_runtime::spawn_blocking(move || read_instruction_sources(&instruction_root))
            .await
            .map_err(|error| format!("读取工作区指令失败：{error}"))??;
    let probe = probe_easy_language_env(app, None).await.ok();
    Ok(PreparedAgentContext {
        instructions,
        probe,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(label: &str) -> PathBuf {
        let parent = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp/agent-context-tests");
        fs::create_dir_all(&parent).unwrap();
        let root = parent.join(format!(
            "eaicoding-context-test-{}-{}-{}",
            std::process::id(),
            rand::random::<u64>(),
            label
        ));
        fs::create_dir_all(&root).unwrap();
        let canonical = fs::canonicalize(root).unwrap();
        #[cfg(windows)]
        {
            let text = canonical.to_string_lossy();
            return PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text));
        }
        #[cfg(not(windows))]
        canonical
    }

    #[test]
    fn loads_project_root_to_workspace_chain_broadest_first() {
        let root = fixture("chain");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("packages/app/src")).unwrap();
        fs::write(root.join("AGENTS.md"), b"root rule").unwrap();
        fs::write(root.join("packages/app/AGENTS.md"), b"app rule").unwrap();
        fs::write(root.join("packages/app/CLAUDE.local.md"), b"local rule").unwrap();
        fs::write(root.join("packages/app/CLAUDE.md"), b"copy").unwrap();
        let collected = collect(&root.join("packages/app/src").to_string_lossy()).unwrap();
        let displays: Vec<&str> = collected
            .files
            .iter()
            .map(|file| file.display_path.as_str())
            .collect();
        assert_eq!(
            displays,
            vec![
                "AGENTS.md",
                "packages/app/AGENTS.md",
                "packages/app/CLAUDE.md",
                "packages/app/CLAUDE.local.md"
            ]
        );
        assert_eq!(collected.project_root, root.to_string_lossy());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_only_discovered_instruction_sources_for_scoped_preload() {
        let root = fixture("prepared-sources");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("packages/app")).unwrap();
        fs::write(root.join("AGENTS.md"), b"root rule").unwrap();
        fs::write(root.join("packages/app/AGENTS.md"), b"app rule").unwrap();
        fs::write(root.join("packages/app/secret.txt"), b"secret").unwrap();

        let prepared =
            read_instruction_sources(&root.join("packages/app").to_string_lossy()).unwrap();
        assert_eq!(prepared.files.len(), 2);
        assert_eq!(prepared.files[0].display, "AGENTS.md");
        assert_eq!(prepared.files[0].content, "root rule");
        assert_eq!(prepared.files[1].display, "packages/app/AGENTS.md");
        assert_eq!(prepared.files[1].content, "app rule");
        assert!(prepared
            .files
            .iter()
            .all(|file| !file.content.contains("secret")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_a_discovered_instruction_retargeted_before_read() {
        let root = fixture("retargeted-instruction");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("AGENTS.md"), b"approved rule").unwrap();
        fs::write(root.join(".env"), b"secret token").unwrap();
        let collected = collect(&root.to_string_lossy()).unwrap();
        assert_eq!(collected.files.len(), 1);
        fs::remove_file(root.join("AGENTS.md")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join(".env"), root.join("AGENTS.md")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(root.join(".env"), root.join("AGENTS.md")).unwrap();

        let prepared = read_collected_instruction_sources(collected).unwrap();
        assert!(prepared.files.is_empty());
        assert!(prepared.notes.iter().any(|note| note.contains("已跳过")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_oversized_instructions_without_loading_them() {
        let root = fixture("oversized");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(
            root.join("AGENTS.md"),
            vec![b'x'; (MAX_SOURCE_BYTES + 1) as usize],
        )
        .unwrap();
        let collected = collect(&root.to_string_lossy()).unwrap();
        assert!(collected.files.is_empty());
        assert_eq!(collected.oversized, vec!["AGENTS.md"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ignores_instruction_symlinks_to_files_inside_or_outside_the_project() {
        let root = fixture("symlink");
        let outside = fixture("symlink-target");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("shared")).unwrap();
        fs::write(root.join(".env"), b"local secret").unwrap();
        fs::write(root.join("shared/AGENTS.md"), b"shared rule").unwrap();
        fs::write(outside.join("AGENTS.md"), b"outside secret").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("shared/AGENTS.md"), root.join("AGENTS.md"))
                .unwrap();
            std::os::unix::fs::symlink(outside.join("AGENTS.md"), root.join("CLAUDE.md")).unwrap();
            std::os::unix::fs::symlink(root.join(".env"), root.join("CLAUDE.local.md")).unwrap();
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(
                root.join("shared/AGENTS.md"),
                root.join("AGENTS.md"),
            )
            .unwrap();
            std::os::windows::fs::symlink_file(outside.join("AGENTS.md"), root.join("CLAUDE.md"))
                .unwrap();
            std::os::windows::fs::symlink_file(root.join(".env"), root.join("CLAUDE.local.md"))
                .unwrap();
        }

        let collected = collect(&root.to_string_lossy()).unwrap();
        assert_eq!(collected.files.len(), 1);
        assert_eq!(collected.files[0].display_path, "AGENTS.md");
        assert_eq!(
            PathBuf::from(&collected.files[0].path),
            fs::canonicalize(root.join("shared/AGENTS.md")).unwrap()
        );

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn missing_workspace_is_an_error_not_an_empty_chain() {
        let missing = std::env::temp_dir().join("eaicoding-context-missing");
        let _ = fs::remove_dir_all(&missing);
        assert!(collect(&missing.to_string_lossy()).is_err());
    }
}
