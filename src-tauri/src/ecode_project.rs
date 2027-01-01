//! Bounded whole-project metadata scan. Output limits never limit source discovery.
use crate::ecode_lexer::{collect_calls, split_fields, CALLS_NOTE};
use crate::ecode_parser::{
    ECodeCoverage, ECodeDeclaration, ECodeProjectFile, ECodeProjectMapResult, ECodeProjectObject,
    ECodeSourceFileSummary, ECodeSourceIndexEntry, ECodeSubprogramSummary,
};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

const SCAN_LIMIT: usize = 20_000;
const FILE_BYTES_LIMIT: u64 = 8 * 1024 * 1024;
const TOTAL_TEXT_BYTES_LIMIT: u64 = 128 * 1024 * 1024;
pub const SCHEMA_VERSION: u32 = 2;

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('/', "\\")
}
fn issue(coverage: &mut ECodeCoverage, path: &Path, operation: &str, error: impl ToString) {
    coverage.failed_paths.push(serde_json::json!({"path":path.to_string_lossy(),"operation":operation,"error":error.to_string()}));
}
fn truncate(coverage: &mut ECodeCoverage, reason: &str) {
    if !coverage
        .truncation_reasons
        .iter()
        .any(|item| item == reason)
    {
        coverage.truncation_reasons.push(reason.to_string());
    }
}
fn excluded_directory(name: Option<&str>) -> bool {
    name.is_some_and(|name| {
        [
            ".git",
            ".tmp",
            ".cache",
            ".codegraph",
            "node_modules",
            "target",
        ]
        .iter()
        .any(|excluded| name.eq_ignore_ascii_case(excluded))
    })
}
fn paths(
    root: &Path,
    directory: &Path,
    result: &mut Vec<PathBuf>,
    coverage: &mut ECodeCoverage,
    depth: usize,
) {
    if depth > 96 {
        coverage.enumeration_complete = false;
        issue(
            coverage,
            directory,
            "enumerate",
            "directory depth exceeds 96",
        );
        return;
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => {
            coverage.enumeration_complete = false;
            issue(coverage, directory, "enumerate", error);
            return;
        }
    };
    let mut entries: Vec<_> = entries.collect();
    entries.sort_by_key(|entry| entry.as_ref().ok().map(|item| item.file_name()));
    for entry in entries {
        if result.len() >= coverage.scan_limit {
            coverage.enumeration_complete = false;
            truncate(coverage, "scan_file_limit");
            return;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                coverage.enumeration_complete = false;
                issue(coverage, directory, "directory_entry", error);
                continue;
            }
        };
        let path = entry.path();
        let kind = match entry.file_type() {
            Ok(kind) => kind,
            Err(error) => {
                issue(coverage, &path, "file_type", error);
                continue;
            }
        };
        if kind.is_symlink() {
            coverage.enumeration_complete = false;
            issue(
                coverage,
                &path,
                "enumerate",
                "symbolic link was not followed",
            );
            continue;
        }
        if kind.is_dir() {
            if excluded_directory(entry.file_name().to_str()) {
                continue;
            }
            paths(root, &path, result, coverage, depth + 1);
        } else if kind.is_file() {
            result.push(path);
        }
    }
    let _ = root;
}
fn module_path(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .any(|part| {
            let name = part.as_os_str().to_string_lossy();
            name == "模块" || name.eq_ignore_ascii_case("ecom")
        })
}
fn project_relative(root: &Path, path: &Path) -> String {
    let normalized = relative(root, path)
        .replace(char::from(92), "/")
        .to_ascii_lowercase();
    let mut parts: Vec<_> = normalized.split('/').collect();
    // Each ecom/<name>/ directory is itself an e-packager directory project.
    while parts.len() >= 3 && parts[0] == "ecom" {
        parts.drain(..2);
    }
    parts.join("/")
}
fn file_kind(root: &Path, path: &Path) -> &'static str {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let rel = project_relative(root, path);
    if name.ends_with(".e.txt") {
        "source"
    } else if name.ends_with(".form.json") {
        "form"
    } else if rel.starts_with("src/") && name.ends_with(".txt") {
        "source"
    } else if rel.starts_with("src/") && name.ends_with(".xml") {
        "form"
    } else if rel == "project/.module.json" || (rel == "info.json" && module_path(root, path)) {
        "module"
    } else if rel.starts_with("project/") && name.starts_with('.') {
        "native_metadata"
    } else if name.ends_with(".config.json")
        || rel.starts_with("配置/")
        || rel.starts_with("project/")
    {
        "config"
    } else if name.ends_with(".desc.json") {
        "module"
    } else if rel.starts_with("image/") || rel.starts_with("audio/") || rel.starts_with("text/") {
        if name == "list.json" {
            "resource_index"
        } else {
            "resource"
        }
    } else if rel.starts_with("elib/") || rel.starts_with("header/") {
        "interface"
    } else if rel.starts_with("tool/") || rel.starts_with("pack/") {
        "artifact"
    } else if rel.starts_with("资源/")
        || rel.starts_with("resources/")
        || rel.starts_with("resource/")
    {
        "resource"
    } else if name.ends_with(".json") || name.ends_with(".list.txt") {
        "metadata"
    } else {
        "resource"
    }
}

/// Match the source-path classification used by the project map before an
/// internal Agent source read is allowed.
pub(crate) fn is_readable_source_path(root: &Path, path: &Path, include_modules: bool) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let components: Vec<_> = relative.components().collect();
    !components
        .iter()
        .take(components.len().saturating_sub(1))
        .any(|component| excluded_directory(component.as_os_str().to_str()))
        && file_kind(root, path) == "source"
        && (include_modules || !module_path(root, path))
}

fn source_kind(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let special = name
        .trim_start_matches('.')
        .trim_end_matches(".txt")
        .trim_end_matches(".e");
    if name.ends_with(".form.e.txt") {
        "窗口程序集"
    } else if name.ends_with(".class.e.txt") {
        "类模块"
    } else if name.ends_with(".static.e.txt") {
        "程序集"
    } else if special == "全局变量" {
        "全局变量"
    } else if special == "常量" {
        "常量"
    } else if matches!(special, "自定义类型" | "数据类型") {
        "自定义类型"
    } else if special == "DLL声明" {
        "DLL声明"
    } else if name.starts_with("窗口程序集") {
        "窗口程序集"
    } else {
        "源码"
    }
    .to_string()
}
fn text(bytes: &[u8]) -> Result<String, String> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok(text.trim_start_matches('\u{feff}').to_string());
    }
    let (decoded, _, errors) = encoding_rs::GBK.decode(bytes);
    if errors {
        Err("文本既不是 UTF-8 也不是有效 GBK".into())
    } else {
        Ok(decoded.into_owned())
    }
}
fn unique(items: &mut Vec<String>, value: String) {
    if !value.is_empty() && !items.contains(&value) {
        items.push(value);
    }
}
fn source(root: &Path, path: &Path, content: &str) -> ECodeSourceFileSummary {
    let mut summary = ECodeSourceFileSummary {
        path: path.to_string_lossy().into_owned(),
        relative_path: relative(root, path),
        kind: source_kind(path),
        chars: content.chars().count(),
        lines: content.lines().count(),
        support_libraries: Vec::new(),
        assembly: None,
        assembly_variables: Vec::new(),
        subprograms: Vec::new(),
        declarations: Vec::new(),
    };
    let mut current: Option<usize> = None;
    let mut type_scope: Option<String> = None;
    let mut external_scope: Option<String> = None;
    for (line_index, line) in content.lines().enumerate() {
        let line = line.trim_start_matches('\u{feff}').trim();
        let directive = line.split_once(char::is_whitespace);
        if let Some((kind, tail)) = directive {
            let kind = kind.trim_start_matches('.');
            if matches!(
                kind,
                "版本"
                    | "支持库"
                    | "程序集"
                    | "程序集变量"
                    | "子程序"
                    | "参数"
                    | "局部变量"
                    | "全局变量"
                    | "常量"
                    | "数据类型"
                    | "成员"
                    | "DLL命令"
                    | "图片"
                    | "声音"
            ) && line.starts_with('.')
            {
                let fields = split_fields(tail);
                let name = fields.first().cloned().unwrap_or_default();
                if matches!(
                    kind,
                    "程序集" | "数据类型" | "DLL命令" | "全局变量" | "常量"
                ) {
                    current = None;
                }
                if kind == "程序集" {
                    summary.assembly = Some(name.clone());
                    if summary.kind == "源码" {
                        summary.kind = if name.starts_with("窗口程序集") {
                            "窗口程序集"
                        } else if fields.get(1).is_some_and(|base| !base.is_empty()) {
                            "类模块"
                        } else {
                            "程序集"
                        }
                        .into();
                    }
                    type_scope = None;
                    external_scope = None;
                }
                if kind == "数据类型" {
                    type_scope = Some(name.clone());
                    external_scope = None;
                }
                if kind == "DLL命令" {
                    external_scope = Some(name.clone());
                    type_scope = None;
                }
                if kind == "子程序" {
                    type_scope = None;
                    external_scope = None;
                    summary.subprograms.push(ECodeSubprogramSummary {
                        name: name.clone(),
                        signature: line.into(),
                        line: line_index + 1,
                        line_count: 0,
                        locals: Vec::new(),
                        calls: Vec::new(),
                        parameters: Vec::new(),
                        calls_note: Some(CALLS_NOTE.into()),
                    });
                    current = Some(summary.subprograms.len() - 1);
                }
                let scope = match kind {
                    "参数" | "局部变量" => current
                        .map(|index| summary.subprograms[index].name.clone())
                        .or_else(|| external_scope.clone()),
                    "成员" => type_scope.clone(),
                    "全局变量" | "常量" | "数据类型" | "DLL命令" | "版本" | "支持库" | "程序集" => {
                        None
                    }
                    _ => summary.assembly.clone(),
                };
                let declaration = ECodeDeclaration {
                    kind: kind.into(),
                    name,
                    signature: line.into(),
                    line: line_index + 1,
                    fields,
                    scope,
                };
                if kind == "参数" {
                    if let Some(index) = current {
                        summary.subprograms[index]
                            .parameters
                            .push(declaration.clone());
                    }
                }
                if kind == "局部变量" {
                    if let Some(index) = current {
                        summary.subprograms[index].locals.push(tail.trim().into());
                    }
                }
                if kind == "程序集变量" {
                    summary.assembly_variables.push(tail.trim().into());
                }
                if kind == "支持库" {
                    unique(&mut summary.support_libraries, tail.trim().into());
                }
                summary.declarations.push(declaration);
                continue;
            }
        }
        if let Some(index) = current {
            collect_calls(line, &mut summary.subprograms[index].calls);
        }
    }
    for index in 0..summary.subprograms.len() {
        let start = summary.subprograms[index].line;
        let end = summary
            .subprograms
            .get(index + 1)
            .map_or(summary.lines, |next| next.line.saturating_sub(1));
        summary.subprograms[index].line_count = end.saturating_sub(start) + 1;
    }
    summary
}

pub fn summarize(
    root: &Path,
    include_modules: bool,
    max_files: Option<usize>,
) -> Result<ECodeProjectMapResult, String> {
    summarize_with_limit(root, include_modules, max_files, SCAN_LIMIT)
}
fn summarize_with_limit(
    root: &Path,
    include_modules: bool,
    max_files: Option<usize>,
    scan_limit: usize,
) -> Result<ECodeProjectMapResult, String> {
    if !root.is_dir() {
        return Err(format!("文本工程目录不存在：{}", root.display()));
    }
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    let mut coverage = ECodeCoverage {
        schema_version: SCHEMA_VERSION,
        complete: true,
        enumeration_complete: true,
        scan_limit,
        scanned_file_count: 0,
        indexed_source_file_count: 0,
        returned_source_file_count: 0,
        omitted_source_file_count: 0,
        skipped_module_file_count: 0,
        failed_paths: Vec::new(),
        truncation_reasons: Vec::new(),
    };
    let mut discovered = Vec::new();
    paths(&root, &root, &mut discovered, &mut coverage, 0);
    discovered.sort_by_key(|path| {
        (
            usize::from(file_kind(&root, path) != "source"),
            relative(&root, path),
        )
    });
    let mut result = ECodeProjectMapResult {
        schema_version: SCHEMA_VERSION,
        success: true,
        ecode_dir: root.to_string_lossy().into_owned(),
        source_file_count: 0,
        skipped_module_file_count: 0,
        support_libraries: Vec::new(),
        assemblies: Vec::new(),
        entrypoints: Vec::new(),
        recommended_read_order: Vec::new(),
        source_files: Vec::new(),
        project_files: Vec::new(),
        source_index: Vec::new(),
        windows: Vec::new(),
        configurations: Vec::new(),
        module_references: Vec::new(),
        resources: Vec::new(),
        coverage: None,
        calls_note: Some(CALLS_NOTE.into()),
        summary: String::new(),
    };
    let mut libraries = BTreeSet::new();
    let mut assemblies = BTreeSet::new();
    let mut text_bytes = 0u64;
    let mut subprogram_count = 0usize;
    let return_limit = match max_files {
        Some(0) => usize::MAX,
        Some(limit) => limit.clamp(1, 500),
        None => 40,
    };
    for path in discovered {
        coverage.scanned_file_count += 1;
        let kind = file_kind(&root, &path);
        let bytes = match path.metadata() {
            Ok(meta) => meta.len(),
            Err(error) => {
                issue(&mut coverage, &path, "metadata", error);
                0
            }
        };
        let mut file = ECodeProjectFile {
            path: path.to_string_lossy().into_owned(),
            relative_path: relative(&root, &path),
            kind: kind.into(),
            bytes,
            status: "listed".into(),
            error: None,
        };
        let in_module = module_path(&root, &path);
        if in_module && !include_modules && !matches!(kind, "module" | "config" | "metadata") {
            if kind == "source" {
                coverage.skipped_module_file_count += 1;
            }
            file.status = "excluded_module".into();
            result.project_files.push(file);
            continue;
        }
        if kind == "source" {
            result.source_file_count += 1;
        }
        if matches!(kind, "native_metadata" | "interface" | "artifact") {
            file.status = "metadata_only".into();
        } else if kind != "resource" {
            if bytes > FILE_BYTES_LIMIT || text_bytes.saturating_add(bytes) > TOTAL_TEXT_BYTES_LIMIT
            {
                file.status = "truncated".into();
                file.error = Some("text byte budget exceeded".into());
                truncate(&mut coverage, "text_byte_limit");
            } else {
                text_bytes += bytes;
                let read = fs::read(&path)
                    .map_err(|error| error.to_string())
                    .and_then(|bytes| text(&bytes));
                match read {
                    Err(error) => {
                        file.status = "failed".into();
                        file.error = Some(error.clone());
                        issue(&mut coverage, &path, "read_text", error);
                    }
                    Ok(content) if kind == "source" => {
                        let summary = source(&root, &path, &content);
                        libraries.extend(summary.support_libraries.iter().cloned());
                        assemblies.extend(summary.assembly.iter().cloned());
                        for sub in &summary.subprograms {
                            if sub.name.starts_with('_')
                                || sub.name.contains("创建完毕")
                                || sub.name.contains("被单击")
                                || sub.name.contains("周期事件")
                            {
                                result.entrypoints.push(format!(
                                    "{}:{} {}",
                                    summary.relative_path, sub.line, sub.name
                                ));
                            }
                        }
                        subprogram_count += summary.subprograms.len();
                        result.source_index.push(ECodeSourceIndexEntry {
                            path: summary.path.clone(),
                            relative_path: summary.relative_path.clone(),
                            kind: summary.kind.clone(),
                            bytes,
                            assembly: summary.assembly.clone(),
                            subprogram_names: summary
                                .subprograms
                                .iter()
                                .map(|sub| sub.name.clone())
                                .collect(),
                            declaration_names: summary
                                .declarations
                                .iter()
                                .map(|decl| decl.name.clone())
                                .collect(),
                        });
                        if result.source_files.len() < return_limit {
                            result.source_files.push(summary);
                        }
                        file.status = "indexed".into();
                    }
                    Ok(content)
                        if kind == "form"
                            && path
                                .extension()
                                .and_then(|ext| ext.to_str())
                                .is_some_and(|ext| ext.eq_ignore_ascii_case("xml")) =>
                    {
                        match crate::ecode_xml::summarize(&content) {
                            Ok(content) => {
                                result.windows.push(ECodeProjectObject {
                                    path: file.path.clone(),
                                    relative_path: file.relative_path.clone(),
                                    kind: kind.into(),
                                    content,
                                });
                                file.status = "parsed".into();
                            }
                            Err(error) => {
                                file.status = "failed".into();
                                file.error = Some(error.clone());
                                issue(&mut coverage, &path, "parse_xml", error);
                            }
                        }
                    }
                    Ok(content) => {
                        let json = serde_json::from_str::<serde_json::Value>(&content);
                        match json {
                            Ok(content) => {
                                if kind == "module" {
                                    if let Some(dependencies) = content
                                        .get("dependencies")
                                        .and_then(serde_json::Value::as_array)
                                    {
                                        for dependency in dependencies {
                                            if dependency
                                                .get("kind")
                                                .and_then(serde_json::Value::as_str)
                                                == Some("elib")
                                            {
                                                if let Some(name) = dependency
                                                    .get("fileName")
                                                    .and_then(serde_json::Value::as_str)
                                                {
                                                    libraries.insert(name.into());
                                                }
                                            }
                                        }
                                    }
                                }
                                let object = ECodeProjectObject {
                                    path: file.path.clone(),
                                    relative_path: file.relative_path.clone(),
                                    kind: kind.into(),
                                    content,
                                };
                                match kind {
                                    "form" => result.windows.push(object),
                                    "module" => result.module_references.push(object),
                                    _ => result.configurations.push(object),
                                };
                                file.status = "parsed".into();
                            }
                            Err(_) if path.extension().is_some_and(|ext| ext == "txt") => {
                                result.configurations.push(ECodeProjectObject {
                                    path: file.path.clone(),
                                    relative_path: file.relative_path.clone(),
                                    kind: kind.into(),
                                    content: serde_json::Value::String(content),
                                });
                                file.status = "parsed".into();
                            }
                            Err(error) => {
                                file.status = "failed".into();
                                file.error = Some(error.to_string());
                                issue(&mut coverage, &path, "parse_json", error);
                            }
                        }
                    }
                }
            }
        }
        if kind == "resource" {
            result.resources.push(file.clone());
        }
        result.project_files.push(file);
    }
    coverage.indexed_source_file_count = result.source_index.len();
    coverage.returned_source_file_count = result.source_files.len();
    coverage.omitted_source_file_count = result
        .source_index
        .len()
        .saturating_sub(result.source_files.len());
    if coverage.omitted_source_file_count > 0 {
        truncate(&mut coverage, "returned_source_file_limit");
    }
    coverage.complete = coverage.enumeration_complete
        && coverage.failed_paths.is_empty()
        && coverage.truncation_reasons.is_empty();
    result.support_libraries = libraries.into_iter().collect();
    result.assemblies = assemblies.into_iter().collect();
    result.recommended_read_order = result
        .source_index
        .iter()
        .take(12)
        .map(|file| file.path.clone())
        .collect();
    result.skipped_module_file_count = coverage.skipped_module_file_count;
    result.summary = format!("地图v{}：发现源码{}个，已索引{}个，返回{}个；跳过模块源码{}个；子程序{}个；窗口{}个，配置{}个，模块描述{}个，资源{}个。coverage.complete={}。",SCHEMA_VERSION,result.source_file_count,result.source_index.len(),result.source_files.len(),result.skipped_module_file_count,subprogram_count,result.windows.len(),result.configurations.len(),result.module_references.len(),result.resources.len(),coverage.complete);
    result.coverage = Some(coverage);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/yi-fixes/native")
            .join(format!("project-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&path).unwrap();
        path
    }
    fn epackager_fixture() -> PathBuf {
        let root = fixture();
        for directory in [
            "src",
            "project",
            "ecom/lib/src",
            "ecom/lib/project",
            "ecom/lib/ecom/leaf/src",
            "image",
            "audio",
            "text",
            "elib",
            "tool",
        ] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        let bom = char::from_u32(0xfeff).unwrap();
        for (name, content) in [
            ("info.json", "{\"sourceFileKind\":\"e\"}"),
            ("project/_meta.json", "{\"formatVersion\":8,\"windowBindings\":[{\"className\":\"窗口程序集W\",\"formName\":\"W\"}]}"),
            ("project/.module.json", "{\"dependencies\":[{\"kind\":\"elib\",\"fileName\":\"krnln\"},{\"kind\":\"ecom\",\"localWorkspace\":\"ecom/lib\"}]}"),
            ("src/窗口程序集W.txt", ".版本 2\n.支持库 spec\n.程序集 窗口程序集W\n.子程序 _W_创建完毕\nSave()\n"),
            ("src/.常量.txt", ".版本 2\n.常量 标题, \"你好\"\n"),
            ("src/.全局变量.txt", ".版本 2\n.全局变量 G, 整数型\n"),
            ("src/.数据类型.txt", ".版本 2\n.数据类型 T\n.成员 X, 整数型\n"),
            ("src/.DLL声明.txt", ".版本 2\n.DLL命令 Api, 整数型, \"x.dll\"\n.参数 Arg, 整数型\n"),
            ("src/W.xml", "<窗口 名称=\"W\" 宽度=\"640\"><按钮 名称=\"保存\" 左边=\"4\" 顶边=\"8\"><按钮.事件 名称=\"被单击\" 处理器=\"窗口程序集W::Save\"/></按钮></窗口>"),
            ("ecom/lib/info.json", "{\"sourceFileKind\":\"ec\",\"sourceFileName\":\"lib.ec\"}"),
            ("ecom/lib/project/_meta.json", "{\"formatVersion\":8}"),
            ("ecom/lib/src/M.txt", ".程序集 M\n.子程序 ModuleCall\n"),
            ("ecom/lib/src/M.xml", "<窗口 名称=\"ModuleWindow\"/>"),
            ("ecom/lib/ecom/leaf/info.json", "{\"sourceFileKind\":\"ec\"}"),
            ("ecom/lib/ecom/leaf/src/L.txt", ".程序集 L\n.子程序 LeafCall\n"),
            ("image/list.json", "{\"items\":[{\"logicalName\":\"图标\",\"relativePath\":\"image/icon.bin\"}]}"),
            ("audio/list.json", "{\"items\":[]}"),
            ("text/list.json", "{\"constants\":[{\"name\":\"长文本\",\"relativePath\":\"text/constant.txt\"}]}"),
        ] {
            fs::write(root.join(name), format!("{bom}{content}")).unwrap();
        }
        for name in [
            "image/icon.bin",
            "audio/clip.bin",
            "tool/e-packager.exe",
            "project/.native_source.bin",
        ] {
            fs::write(root.join(name), [0, 255, 1]).unwrap();
        }
        fs::write(
            root.join("text/constant.txt"),
            ".子程序 ResourceIsNotSource",
        )
        .unwrap();
        fs::write(root.join("elib/接口.txt"), ".子程序 InterfaceIsNotSource").unwrap();
        // Native caches are intentionally listed without JSON parsing or text-budget charges.
        fs::write(
            root.join("project/.native_source_map.json"),
            vec![b'!'; FILE_BYTES_LIMIT as usize + 1],
        )
        .unwrap();
        fs::write(root.join("project/.source_identity.json"), "{invalid-cache").unwrap();
        root
    }

    #[test]
    fn source_discovery_skips_case_variants_of_excluded_directories() {
        let root = fixture();
        let git_source = root.join(".GIT/src/hidden.e.txt");
        let target_source = root.join("Target/src/hidden.e.txt");
        fs::create_dir_all(git_source.parent().unwrap()).unwrap();
        fs::create_dir_all(target_source.parent().unwrap()).unwrap();
        fs::write(&git_source, ".子程序 HiddenGit").unwrap();
        fs::write(&target_source, ".子程序 HiddenTarget").unwrap();

        let result = summarize(&root, false, Some(0)).unwrap();
        assert_eq!(result.source_file_count, 0);
        assert!(!result
            .project_files
            .iter()
            .any(|file| file.path == git_source.to_string_lossy()
                || file.path == target_source.to_string_lossy()));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn epackager_bom_sources_xml_modules_and_resources_keep_complete_coverage() {
        let root = epackager_fixture();
        let limited = summarize(&root, false, Some(1)).unwrap();
        assert_eq!(limited.source_index.len(), 5);
        assert_eq!(limited.source_files.len(), 1);
        assert_eq!(limited.source_file_count, 5);
        assert_eq!(limited.skipped_module_file_count, 2);
        assert_eq!(limited.windows.len(), 1);
        assert_eq!(limited.windows[0].content["name"], "W");
        assert_eq!(
            limited.windows[0].content["controls"][1]["bounds"]["top"],
            8
        );
        assert_eq!(limited.windows[0].content["controls"][1]["parent"], "W");
        assert_eq!(limited.resources.len(), 3);
        assert_eq!(limited.module_references.len(), 3);
        assert_eq!(limited.support_libraries, vec!["krnln", "spec"]);
        let resource_index = limited
            .configurations
            .iter()
            .find(|item| item.relative_path.ends_with("image\\list.json"))
            .unwrap();
        assert_eq!(resource_index.kind, "resource_index");
        assert_eq!(resource_index.content["items"][0]["logicalName"], "图标");
        assert_eq!(
            limited.coverage.as_ref().unwrap().omitted_source_file_count,
            4
        );
        for cache in limited
            .project_files
            .iter()
            .filter(|file| file.kind == "native_metadata")
        {
            assert_eq!(cache.status, "metadata_only");
            assert!(cache.error.is_none());
        }
        assert!(limited
            .project_files
            .iter()
            .any(|file| file.relative_path.ends_with("lib\\src\\M.xml")
                && file.status == "excluded_module"));
        let full = summarize(&root, false, Some(0)).unwrap();
        assert!(full.coverage.unwrap().complete);
        assert!(full.source_files.iter().any(|file| file.kind == "DLL声明"
            && file.declarations.iter().any(|decl| decl.name == "Api")));
        assert!(full
            .source_files
            .iter()
            .any(|file| file.kind == "自定义类型"
                && file
                    .declarations
                    .iter()
                    .any(|decl| decl.scope.as_deref() == Some("T"))));
        let modules = summarize(&root, true, Some(0)).unwrap();
        assert_eq!(modules.source_index.len(), 7);
        assert_eq!(modules.windows.len(), 2);
        assert_eq!(modules.skipped_module_file_count, 0);
        assert!(modules.coverage.unwrap().complete);
        assert!(modules
            .source_index
            .iter()
            .any(|file| file.assembly.as_deref() == Some("L")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn broken_xml_marks_coverage_partial_without_losing_source_index() {
        let root = epackager_fixture();
        fs::write(
            root.join("src/W.xml"),
            "<窗口 名称=\"W\"><按钮 名称=\"B\"></窗口>",
        )
        .unwrap();
        let result = summarize(&root, false, Some(0)).unwrap();
        assert_eq!(result.source_index.len(), 5);
        assert!(result.windows.is_empty());
        let coverage = result.coverage.unwrap();
        assert!(!coverage.complete);
        assert_eq!(coverage.failed_paths.len(), 1);
        assert_eq!(coverage.failed_paths[0]["operation"], "parse_xml");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires EAGENT_EPACKAGER_SAMPLE pointing to an unpacked e-packager sample"]
    fn scans_real_epackager_sample() {
        let root = PathBuf::from(
            std::env::var("EAGENT_EPACKAGER_SAMPLE").expect("set EAGENT_EPACKAGER_SAMPLE"),
        );
        let main = summarize(&root, false, Some(0)).unwrap();
        assert!(
            main.coverage.as_ref().unwrap().complete,
            "{:#?}",
            main.coverage
        );
        assert_eq!(main.source_index.len(), 17);
        assert_eq!(main.skipped_module_file_count, 6);
        assert_eq!(main.windows.len(), 3);
        let window = main
            .windows
            .iter()
            .find(|window| window.content["name"] == "_启动窗口")
            .unwrap();
        assert_eq!(window.content["node_count"], 572);
        assert_eq!(window.content["control_count"], 565);
        assert_eq!(window.content["menu_count"], 7);
        assert!(window.content["event_count"].as_u64().unwrap() > 150);
        assert!(window.content.to_string().len() < 1_000_000);
        assert!(main
            .project_files
            .iter()
            .any(|file| file.kind == "native_metadata"
                && file.bytes > 7_000_000
                && file.status == "metadata_only"));
        let modules = summarize(&root, true, Some(0)).unwrap();
        assert!(modules.coverage.as_ref().unwrap().complete);
        assert_eq!(modules.source_index.len(), 23);
        export_real_sample_map(&modules);
    }

    #[test]
    #[ignore = "requires EAGENT_EPACKAGER_PROGRAM_SAMPLE pointing to an unpacked .e project"]
    fn scans_real_epackager_program_sample() {
        let root = PathBuf::from(
            std::env::var("EAGENT_EPACKAGER_PROGRAM_SAMPLE")
                .expect("set EAGENT_EPACKAGER_PROGRAM_SAMPLE"),
        );
        let main = summarize(&root, false, Some(0)).unwrap();
        let coverage = main.coverage.as_ref().unwrap();
        assert!(coverage.complete, "{coverage:#?}");
        assert!(!main.source_index.is_empty());
        assert!(!main.windows.is_empty());
        assert!(main
            .project_files
            .iter()
            .any(|file| file.kind == "native_metadata" && file.status == "metadata_only"));

        let modules = summarize(&root, true, Some(0)).unwrap();
        assert!(modules.coverage.as_ref().unwrap().complete);
        assert!(modules.source_index.len() >= main.source_index.len());
        export_real_sample_map(&modules);
    }

    fn export_real_sample_map(map: &ECodeProjectMapResult) {
        if let Ok(output) = std::env::var("EAGENT_ECODE_MAP_OUTPUT") {
            fs::write(output, serde_json::to_vec(map).unwrap()).unwrap();
        }
    }

    #[test]
    fn scans_full_source_set_and_sidecars_independently_of_return_budget() {
        let root = fixture();
        for directory in ["代码", "窗口", "配置", "模块", "资源"] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        for index in 0..45 {
            fs::write(root.join(format!("代码/{index:02}.e.txt")),format!(".支持库 lib{index}\n.程序集 A{index}\n.子程序 Save{index}\n.参数 value, 整数型, 参考 数组\nFoo(Bar())\n")).unwrap();
        }
        fs::write(
            root.join("窗口/main.form.json"),
            r#"{"Name":"main","Unknown":{"keep":1},"Controls":[{"Name":"ok"}]}"#,
        )
        .unwrap();
        fs::write(
            root.join("配置/system.config.json"),
            r#"{"ProjectType":0,"Unknown":42}"#,
        )
        .unwrap();
        fs::write(
            root.join("模块/lib.desc.json"),
            r#"{"Source":"module.ec","Unknown":true}"#,
        )
        .unwrap();
        fs::write(root.join("模块/excluded.e.txt"), ".子程序 Excluded").unwrap();
        fs::write(root.join("资源/image.bin"), [0, 255, 1]).unwrap();
        let limited = summarize(&root, false, Some(1)).unwrap();
        assert_eq!(limited.source_files.len(), 1);
        assert_eq!(limited.source_index.len(), 45);
        assert_eq!(limited.support_libraries.len(), 45);
        assert_eq!(limited.source_file_count, 45);
        assert_eq!(limited.skipped_module_file_count, 1);
        assert_eq!(limited.windows[0].content["Unknown"]["keep"], 1);
        assert_eq!(limited.configurations[0].content["Unknown"], 42);
        assert_eq!(limited.module_references[0].content["Unknown"], true);
        assert_eq!(limited.resources[0].bytes, 3);
        let full = summarize(&root, false, Some(0)).unwrap();
        assert_eq!(full.source_files.len(), 45);
        assert!(full.coverage.unwrap().complete);
        let with_modules = summarize(&root, true, Some(0)).unwrap();
        assert_eq!(with_modules.source_files.len(), 46);
        let coverage = limited.coverage.unwrap();
        assert!(!coverage.complete);
        assert_eq!(coverage.omitted_source_file_count, 44);
        assert!(coverage.enumeration_complete);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn declarations_keep_parameters_members_arrays_and_all_calls() {
        let mut content = String::from(".程序集 A\n.程序集变量 矩阵, 小数型, , \"4,4\"\n.全局变量 Global, 整数型\n.常量 C, 1\n.数据类型 T\n.成员 Member, 文本型\n.子程序 Save, 整数型, 公开\n.参数 Arg, 文本型, 可空 参考 数组\n.局部变量 Local, 整数型\n");
        for index in 0..32 {
            content.push_str(&format!("Call{index}()\n"));
        }
        content.push_str("' Phantom()\nLog (\"Fake()\")\n");
        let parsed = source(Path::new("."), Path::new("x.e.txt"), &content);
        assert_eq!(parsed.subprograms[0].parameters[0].name, "Arg");
        assert_eq!(
            parsed.subprograms[0].parameters[0].fields[2],
            "可空 参考 数组"
        );
        assert_eq!(parsed.subprograms[0].calls.len(), 33);
        let member = parsed
            .declarations
            .iter()
            .find(|decl| decl.kind == "成员")
            .unwrap();
        assert_eq!(member.scope.as_deref(), Some("T"));
        assert_eq!(
            parsed
                .declarations
                .iter()
                .find(|decl| decl.name == "矩阵")
                .unwrap()
                .fields[3],
            "\"4,4\""
        );
    }
    #[test]
    fn invalid_metadata_and_scan_cap_are_explicit_partial_coverage() {
        let root = fixture();
        fs::write(root.join("a.form.json"), "{bad").unwrap();
        fs::write(root.join("b.e.txt"), ".子程序 B").unwrap();
        let bad = summarize(&root, false, Some(0)).unwrap();
        let coverage = bad.coverage.unwrap();
        assert!(!coverage.complete);
        assert_eq!(coverage.failed_paths.len(), 1);
        assert_eq!(bad.source_index.len(), 1);
        let capped = summarize_with_limit(&root, false, Some(0), 1).unwrap();
        let coverage = capped.coverage.unwrap();
        assert!(!coverage.enumeration_complete);
        assert!(coverage
            .truncation_reasons
            .iter()
            .any(|reason| reason == "scan_file_limit"));
        fs::remove_dir_all(root).unwrap();
    }
}
