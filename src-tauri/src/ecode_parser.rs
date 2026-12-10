use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

use crate::eagent_tools::detect_eagent_tools;

// ---------------------------------------------------------------------------
// Cross-platform helper: hide the console window on Windows only.
// tokio::process::Command exposes .creation_flags() on Windows when the
// std::os::windows::process::CommandExt trait is in scope, but we wrap it
// here so the rest of the code compiles cleanly on all platforms.
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    cmd.kill_on_drop(true).creation_flags(0x08000000) // CREATE_NO_WINDOW
}

#[cfg(not(target_os = "windows"))]
fn hide_window(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    cmd.kill_on_drop(true)
}

fn decode_tool_output(bytes: &[u8]) -> String {
    decode_tool_output_with_preference(bytes, false)
}

fn decode_tool_output_with_preference(bytes: &[u8], prefer_gbk: bool) -> String {
    if bytes.is_empty() {
        return String::new();
    }

    if let Some(text) = decode_utf16ish_tool_output(bytes) {
        return text;
    }

    if prefer_gbk {
        let (text, _, had_errors) = encoding_rs::GBK.decode(bytes);
        if !had_errors {
            return text.to_string();
        }
    }

    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => text,
        Err(_) => encoding_rs::GBK.decode(bytes).0.to_string(),
    }
}

fn decode_utf16ish_tool_output(bytes: &[u8]) -> Option<String> {
    let (body, little_endian) = if bytes.starts_with(&[0xff, 0xfe]) {
        (&bytes[2..], true)
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        (&bytes[2..], false)
    } else {
        let sample_len = bytes.len().min(512);
        if sample_len < 8 {
            return None;
        }
        let even_nuls = bytes[..sample_len]
            .iter()
            .step_by(2)
            .filter(|byte| **byte == 0)
            .count();
        let odd_nuls = bytes[..sample_len]
            .iter()
            .skip(1)
            .step_by(2)
            .filter(|byte| **byte == 0)
            .count();
        let pairs = sample_len / 2;
        if odd_nuls * 2 > pairs {
            (bytes, true)
        } else if even_nuls * 2 > pairs {
            (bytes, false)
        } else {
            return None;
        }
    };

    let words: Vec<u16> = body
        .chunks_exact(2)
        .map(|chunk| {
            if little_endian {
                u16::from_le_bytes([chunk[0], chunk[1]])
            } else {
                u16::from_be_bytes([chunk[0], chunk[1]])
            }
        })
        .collect();

    String::from_utf16(&words).ok()
}

fn join_non_empty(parts: &[&str]) -> String {
    parts
        .iter()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("创建目录失败 {}：{}", parent.display(), err))?;
    }
    Ok(())
}

pub(crate) fn copy_dir_all(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|err| format!("创建目录失败 {}：{}", to.display(), err))?;
    for entry in
        fs::read_dir(from).map_err(|err| format!("读取目录失败 {}：{}", from.display(), err))?
    {
        let entry = entry.map_err(|err| format!("读取目录项失败：{}", err))?;
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_dir_all(&source, &target)?;
        } else {
            fs::copy(&source, &target).map_err(|err| {
                format!(
                    "复制文件失败 {} -> {}：{}",
                    source.display(),
                    target.display(),
                    err
                )
            })?;
        }
    }
    Ok(())
}

// Always build into a fresh sibling. Existing user artifacts never count as
// evidence of success and survive a failed or cancelled compiler invocation.
struct PendingArtifact(PathBuf);
impl PendingArtifact {
    fn new(output: &Path) -> Self {
        let ext = output.extension().unwrap_or_default().to_string_lossy();
        Self(output.with_file_name(format!(
            "eaicoding-pending-{:016x}.{}",
            rand::random::<u64>(),
            ext
        )))
    }
    fn publish(&self, output: &Path) -> Result<(), String> {
        fs::copy(&self.0, output)
            .map_err(|e| format!("保存构建结果失败 {}：{}", output.display(), e))?;
        Ok(())
    }
}
impl Drop for PendingArtifact {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn list_files(root: &Path, limit: usize) -> Vec<String> {
    fn visit(path: &Path, out: &mut Vec<String>, limit: usize) {
        if out.len() >= limit {
            return;
        }
        let Ok(entries) = fs::read_dir(path) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                visit(&path, out, limit);
            } else {
                out.push(path.to_string_lossy().to_string());
            }
            if out.len() >= limit {
                break;
            }
        }
    }

    let mut files = Vec::new();
    visit(root, &mut files, limit);
    files
}

#[cfg(test)]
fn wait_for_path(path: &Path, timeout: Duration, poll_interval: Duration) -> bool {
    let started = Instant::now();

    loop {
        if path.exists() {
            return true;
        }

        let elapsed = started.elapsed();
        if elapsed >= timeout {
            return false;
        }

        thread::sleep(poll_interval.min(timeout.saturating_sub(elapsed)));
    }
}

/// Async variant: polling with tokio::time::sleep keeps the (up to 10s) wait
/// from pinning a tokio worker thread the way thread::sleep did.
async fn wait_for_path_async(path: &Path, timeout: Duration, poll_interval: Duration) -> bool {
    let started = Instant::now();

    loop {
        if path.exists() {
            return true;
        }

        let elapsed = started.elapsed();
        if elapsed >= timeout {
            return false;
        }

        tokio::time::sleep(poll_interval.min(timeout.saturating_sub(elapsed))).await;
    }
}

fn module_file_sha256(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| format!("读取文件失败 {}：{}", path.display(), error))?;
    Ok(sha256_hex(&bytes))
}

fn stage_module_file(source: &Path, target: &Path) -> Result<(), String> {
    use std::io::Write;
    let source_bytes = fs::read(source)
        .map_err(|err| format!("读取模块失败 {}：{}", source.display(), err))?;
    let source_hash = sha256_hex(&source_bytes);
    let check_existing = || -> Result<(), String> {
        let target_bytes = fs::read(target)
            .map_err(|err| format!("读取已安装模块失败 {}：{}", target.display(), err))?;
        let target_hash = sha256_hex(&target_bytes);
        if source_hash != target_hash {
            return Err(format!(
                "模块同名但内容不同，拒绝覆盖安装环境：source={} target={} source_sha256={} target_sha256={}",
                source.display(), target.display(), source_hash, target_hash
            ));
        }
        Ok(())
    };
    // create_new closes the check/copy race: an existing file is never overwritten.
    let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(target) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return check_existing(),
        Err(error) => return Err(format!("放置模块失败 {} -> {}：{}", source.display(), target.display(), error)),
    };
    if let Err(error) = file.write_all(&source_bytes).and_then(|_| file.flush()) {
        drop(file);
        let _ = fs::remove_file(target);
        return Err(format!("写入模块失败 {}：{}", target.display(), error));
    }
    Ok(())
}

fn stage_module_dependencies(e_root: &Path, module_paths: &[String]) -> Result<Vec<String>, String> {
    if module_paths.is_empty() { return Ok(Vec::new()); }
    let ecom_dir = e_root.join("ecom");
    fs::create_dir_all(&ecom_dir)
        .map_err(|err| format!("创建模块目录失败 {}：{}", ecom_dir.display(), err))?;
    let mut staged = Vec::new();
    for module_path in module_paths {
        let source = PathBuf::from(module_path);
        if source.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("fne")) { continue; }
        if !source.is_file() { return Err(format!("模块文件不存在：{}", source.display())); }
        let file_name = source.file_name()
            .ok_or_else(|| format!("无法识别模块文件名：{}", source.display()))?;
        let target = ecom_dir.join(file_name);
        stage_module_file(&source, &target)?;
        staged.push(target.to_string_lossy().to_string());
    }
    Ok(staged)
}

fn module_display_name(source: &Path) -> String {
    let stem = source
        .file_stem()
        .map(|item| item.to_string_lossy().to_string())
        .unwrap_or_else(|| "模块".to_string());

    if stem.contains("精易") {
        "精易模块".to_string()
    } else {
        stem
    }
}

fn escape_json_string(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "\"\"".to_string())
        .trim_matches('"')
        .to_string()
}

fn write_ecode_module_refs(
    ecode_dir: &Path,
    module_paths: &[String],
) -> Result<Vec<String>, String> {
    if module_paths.is_empty() {
        return Ok(Vec::new());
    }

    let module_dir = ecode_dir.join("模块");
    fs::create_dir_all(&module_dir)
        .map_err(|err| format!("创建模块引用目录失败 {}：{}", module_dir.display(), err))?;

    let mut refs = Vec::new();
    for module_path in module_paths {
        let source = PathBuf::from(module_path);
        if source.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("fne")) { continue; }
        if !source.exists() {
            return Err(format!("模块文件不存在：{}", source.display()));
        }

        let display_name = module_display_name(&source);
        let desc_path = module_dir.join(format!("{}.desc.json", display_name));
        let content = format!(
            "{{\n    \"Source\": \"{}\"\n}}\n",
            escape_json_string(&source.to_string_lossy())
        );
        fs::write(&desc_path, content)
            .map_err(|err| format!("写入模块引用失败 {}：{}", desc_path.display(), err))?;
        refs.push(desc_path.to_string_lossy().to_string());
    }

    Ok(refs)
}

fn normalize_e_code_for_template(code: &str) -> String {
    let trimmed = code.trim();
    if trimmed.contains(".版本") && trimmed.contains(".程序集") {
        return trimmed.to_string();
    }

    let body = trimmed
        .lines()
        .map(|line| {
            if line.trim().is_empty() {
                String::new()
            } else {
                format!("    {}", line)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        ".版本 2\n\n.程序集 程序集1\n\n.子程序 _启动子程序, 整数型, , 本子程序在程序启动后最先执行\n\n{}\n\n    返回 (0)",
        body
    )
}

fn default_generated_efile_path(app: &AppHandle, timestamp: u128) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("获取应用数据目录失败：{}", err))?
        .join("auto-runs")
        .join(format!("run-{}", timestamp))
        .join("generated.e"))
}

fn default_exported_ecode_dir(app: &AppHandle, source: &Path) -> Result<PathBuf, String> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|err| format!("系统时间异常：{}", err))?
        .as_millis();
    let stem = source
        .file_stem()
        .map(|item| item.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".to_string());

    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("获取应用数据目录失败：{}", err))?
        .join("ecode")
        .join(format!("{}-{}", stem, timestamp)))
}

// ---------------------------------------------------------------------------
// parse_efile
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
pub struct ParseResult {
    pub success: bool,
    pub output: String,
    pub summary: Option<serde_json::Value>,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_sha256: Option<String>,
}

/// Parse an .e or .ec file using eparser32.exe + ECodeParser.dll
///
/// Usage: `eparser32.exe <ECodeParser.dll> <eroot> <input.e|.ec> <output.txt>`
#[tauri::command]
pub async fn parse_efile(
    app: AppHandle,
    file_path: String,
    request_id: Option<String>,
) -> Result<ParseResult, String> {
    crate::task_cancel::cancellable(request_id, parse_efile_inner(app, file_path)).await
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn create_unique_parse_output_dir(root: &Path) -> Result<PathBuf, String> {
    let runs = root.join("parse-runs");
    fs::create_dir_all(&runs).map_err(|err| format!("创建解析输出目录失败：{}", err))?;
    for _ in 0..8 {
        let path = runs.join(format!("{}-{:016x}", std::process::id(), rand::random::<u64>()));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("创建解析输出目录失败：{}", error)),
        }
    }
    Err("无法分配唯一解析输出目录".into())
}

#[cfg(test)]
fn is_mz_pe_image(bytes: &[u8]) -> bool {
    if bytes.len() < 64 || &bytes[..2] != b"MZ" { return false; }
    let offset = u32::from_le_bytes([bytes[0x3c], bytes[0x3d], bytes[0x3e], bytes[0x3f]]) as usize;
    bytes.get(offset..offset.saturating_add(4)) == Some(b"PE\0\0")
}

fn should_publish_compile(status_ok: bool, source_unchanged: bool, output_is_valid_pe: bool) -> bool {
    status_ok && source_unchanged && output_is_valid_pe
}

fn hash_nonempty_pe_file(path: &Path) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path).map_err(|err| format!("读取构建产物失败 {}：{}", path.display(), err))?;
    let length = file.metadata().map_err(|err| err.to_string())?.len();
    if length < 64 { return Err(format!("构建产物不是有效PE文件（长度不足）：{}", path.display())); }
    let mut header = [0u8; 64];
    file.read_exact(&mut header).map_err(|err| err.to_string())?;
    if &header[..2] != b"MZ" { return Err(format!("构建产物缺少MZ签名：{}", path.display())); }
    let offset = u32::from_le_bytes([header[0x3c], header[0x3d], header[0x3e], header[0x3f]]) as u64;
    if offset.saturating_add(4) > length { return Err(format!("构建产物PE头偏移越界：{}", path.display())); }
    file.seek(SeekFrom::Start(offset)).map_err(|err| err.to_string())?;
    let mut signature = [0u8; 4];
    file.read_exact(&mut signature).map_err(|err| err.to_string())?;
    if &signature != b"PE\0\0" { return Err(format!("构建产物缺少PE签名：{}", path.display())); }
    file.seek(SeekFrom::Start(0)).map_err(|err| err.to_string())?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|err| err.to_string())?;
        if read == 0 { break; }
        digest.update(&buffer[..read]);
    }
    Ok(digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

fn read_verified_parser_output(
    input: &Path,
    input_sha256: &str,
    output_path: &Path,
) -> Result<(String, String), String> {
    let current_input = fs::read(input)
        .map_err(|error| format!("无法复核解析输入身份：{}", error))?;
    if sha256_hex(&current_input) != input_sha256 {
        return Err("解析期间输入文件发生变化，已拒绝返回结果".into());
    }
    let bytes = fs::read(output_path)
        .map_err(|error| format!("解析器未生成本次输出文件 {}：{}", output_path.display(), error))?;
    if bytes.is_empty() { return Err("解析器返回成功但本次输出文件为空".into()); }
    let output_sha256 = sha256_hex(&bytes);
    let output = decode_tool_output(&bytes);
    if output.trim_start_matches('﻿').trim().is_empty() {
        return Err("解析器本次输出没有有效文本内容".into());
    }
    Ok((output, output_sha256))
}

async fn parse_efile_inner(app: AppHandle, file_path: String) -> Result<ParseResult, String> {
    let _environment = crate::env_sync::environment_guard().await;
    let detected = detect_eagent_tools(app.clone());
    let exe = detected
        .eparser_exe
        .path
        .ok_or_else(|| "内置 eparser32.exe 缺失，请重新安装应用".to_string())?;
    let dll = detected
        .eparser_dll
        .path
        .ok_or_else(|| "内置 ECodeParser.dll 缺失，请重新安装应用".to_string())?;
    let root = detected
        .e_root
        .path
        .ok_or_else(|| "内置易语言运行环境缺失或解压失败，请重新安装应用".to_string())?;

    let input = PathBuf::from(&file_path);
    if !input.is_file() {
        return Err(format!("Input file not found: {}", file_path));
    }
    let input_bytes = tokio::fs::read(&input)
        .await
        .map_err(|err| format!("Failed to read parser input: {}", err))?;
    let input_sha256 = sha256_hex(&input_bytes);
    crate::support_library::prepare_efile_libraries(&app, &input, Path::new(&root))?;

    // Never reuse a sibling output or sidecar: every invocation gets a fresh directory.
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("获取应用数据目录失败：{}", err))?;
    let output_dir = create_unique_parse_output_dir(&data_dir)?;
    let output_path = output_dir.join("parsed.txt");
    let output_str = output_path.to_string_lossy().to_string();

    let mut cmd = tokio::process::Command::new(&exe);
    cmd.args([&dll, &root, &file_path, &output_str]);
    let result = hide_window(&mut cmd)
        .output()
        .await
        .map_err(|e| format!("Failed to run eparser32: {}", e))?;

    let stdout = decode_tool_output(&result.stdout);
    let stderr = decode_tool_output(&result.stderr);
    let base_failure = |error: String| ParseResult {
        success: false,
        output: stdout.clone(),
        summary: None,
        error: Some(error),
        output_path: None,
        input_sha256: Some(input_sha256.clone()),
        output_sha256: None,
    };

    if !result.status.success() {
        return Ok(base_failure(stderr));
    }

    let (output_content, output_sha256) = match read_verified_parser_output(
        &input,
        &input_sha256,
        &output_path,
    ) {
        Ok(value) => value,
        Err(error) => return Ok(base_failure(error)),
    };

    let summary_path = output_dir.join("summary.json");
    let summary: Option<serde_json::Value> = tokio::fs::read(&summary_path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());

    Ok(ParseResult {
        success: true,
        output: output_content,
        summary,
        error: (!stderr.is_empty()).then_some(stderr),
        output_path: Some(output_path.to_string_lossy().to_string()),
        input_sha256: Some(input_sha256),
        output_sha256: Some(output_sha256),
    })
}

// ---------------------------------------------------------------------------
// compile_efile
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
pub struct CompileResult {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
    pub output_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_sha256: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ECodeProjectResult {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
    pub source_path: Option<String>,
    pub ecode_dir: Option<String>,
    pub output_path: Option<String>,
    pub files: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ECodeDeclaration {
    pub kind: String,
    pub name: String,
    pub signature: String,
    pub line: usize,
    pub fields: Vec<String>,
    pub scope: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ECodeProjectFile {
    pub path: String,
    pub relative_path: String,
    pub kind: String,
    pub bytes: u64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ECodeProjectObject {
    pub path: String,
    pub relative_path: String,
    pub kind: String,
    pub content: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ECodeCoverage {
    #[serde(default)]
    pub schema_version: u32,
    pub complete: bool,
    pub enumeration_complete: bool,
    pub scan_limit: usize,
    pub scanned_file_count: usize,
    pub indexed_source_file_count: usize,
    pub returned_source_file_count: usize,
    pub omitted_source_file_count: usize,
    pub skipped_module_file_count: usize,
    pub failed_paths: Vec<serde_json::Value>,
    pub truncation_reasons: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ECodeSourceIndexEntry {
    pub path: String,
    pub relative_path: String,
    pub kind: String,
    pub bytes: u64,
    pub assembly: Option<String>,
    pub subprogram_names: Vec<String>,
    pub declaration_names: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ECodeSubprogramSummary {
    pub name: String,
    pub signature: String,
    pub line: usize,
    pub line_count: usize,
    pub locals: Vec<String>,
    pub calls: Vec<String>,
    #[serde(default)]
    pub parameters: Vec<ECodeDeclaration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calls_note: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ECodeSourceFileSummary {
    pub path: String,
    pub relative_path: String,
    pub kind: String,
    pub chars: usize,
    pub lines: usize,
    pub support_libraries: Vec<String>,
    pub assembly: Option<String>,
    pub assembly_variables: Vec<String>,
    pub subprograms: Vec<ECodeSubprogramSummary>,
    #[serde(default)]
    pub declarations: Vec<ECodeDeclaration>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ECodeProjectMapResult {
    #[serde(default)]
    pub schema_version: u32,
    pub success: bool,
    pub ecode_dir: String,
    pub source_file_count: usize,
    pub skipped_module_file_count: usize,
    pub support_libraries: Vec<String>,
    pub assemblies: Vec<String>,
    pub entrypoints: Vec<String>,
    pub recommended_read_order: Vec<String>,
    pub source_files: Vec<ECodeSourceFileSummary>,
    #[serde(default)]
    pub project_files: Vec<ECodeProjectFile>,
    #[serde(default)]
    pub source_index: Vec<ECodeSourceIndexEntry>,
    #[serde(default)]
    pub windows: Vec<ECodeProjectObject>,
    #[serde(default)]
    pub configurations: Vec<ECodeProjectObject>,
    #[serde(default)]
    pub module_references: Vec<ECodeProjectObject>,
    #[serde(default)]
    pub resources: Vec<ECodeProjectFile>,
    #[serde(default)]
    pub coverage: Option<ECodeCoverage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calls_note: Option<String>,
    pub summary: String,
}

#[tauri::command]
pub async fn summarize_ecode_project_for_agent(
    ecode_dir: String,
    include_modules: Option<bool>,
    max_files: Option<usize>,
) -> Result<ECodeProjectMapResult, String> {
    crate::ecode_project::summarize(
        Path::new(&ecode_dir),
        include_modules.unwrap_or(false),
        max_files,
    )
}

fn e2txt_base_args() -> Vec<String> {
    vec![
        "-log".to_string(),
        "-enc".to_string(),
        "UTF-8".to_string(),
        "-ns".to_string(),
        "2".to_string(),
        "-e".to_string(),
    ]
}

fn validate_ecode_project_before_generate(ecode_dir: &Path) -> Result<(), String> {
    let mut findings = Vec::new();
    validate_ecode_source_declarations(ecode_dir, ecode_dir, &mut findings)?;

    if findings.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "文本工程源码预检查失败：\n{}\n\n修复建议：.全局变量/.程序集变量/.局部变量 只能声明名称、类型、数组和备注等字段，不要在声明行写默认值；请在启动子程序或窗口创建完毕事件中赋值，然后重新 build_ecode_project。",
            findings.join("\n")
        ))
    }
}

fn normalize_ecode_project_text_files(ecode_dir: &Path) -> Result<(), String> {
    normalize_ecode_text_file_line_endings(ecode_dir)?;
    Ok(())
}

/// True if the file contains any line ending that is not already CRLF:
/// a bare LF (not preceded by CR) or a bare CR (not followed by LF).
fn has_non_crlf_line_ending(bytes: &[u8]) -> bool {
    for (index, byte) in bytes.iter().enumerate() {
        match byte {
            b'\n' => {
                if index == 0 || bytes[index - 1] != b'\r' {
                    return true;
                }
            }
            b'\r' => {
                if index + 1 >= bytes.len() || bytes[index + 1] != b'\n' {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn normalize_ecode_text_file_line_endings(dir: &Path) -> Result<(), String> {
    for entry in
        fs::read_dir(dir).map_err(|err| format!("读取目录失败 {}：{}", dir.display(), err))?
    {
        let entry = entry.map_err(|err| format!("读取目录项失败：{}", err))?;
        let path = entry.path();
        if path.is_dir() {
            normalize_ecode_text_file_line_endings(&path)?;
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|item| item.to_str()) else {
            continue;
        };
        if !(file_name.ends_with(".e.txt")
            || file_name.ends_with(".config.json")
            || file_name.ends_with(".desc.json")
            || file_name.ends_with(".list.txt"))
        {
            continue;
        }

        let bytes =
            fs::read(&path).map_err(|err| format!("读取文件失败 {}：{}", path.display(), err))?;
        if !has_non_crlf_line_ending(&bytes) {
            // Already pure CRLF (or no line breaks) — skip the decode/rewrite.
            continue;
        }
        let text = decode_tool_output(&bytes);
        let normalized = text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\n', "\r\n");
        fs::write(&path, normalized.as_bytes())
            .map_err(|err| format!("写入规范化文本失败 {}：{}", path.display(), err))?;
    }
    Ok(())
}

fn validate_ecode_source_declarations(
    root: &Path,
    dir: &Path,
    findings: &mut Vec<String>,
) -> Result<(), String> {
    for entry in
        fs::read_dir(dir).map_err(|err| format!("读取目录失败 {}：{}", dir.display(), err))?
    {
        let entry = entry.map_err(|err| format!("读取目录项失败：{}", err))?;
        let path = entry.path();
        if path.is_dir() {
            validate_ecode_source_declarations(root, &path, findings)?;
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|item| item.to_str()) else {
            continue;
        };
        if !file_name.ends_with(".e.txt") {
            continue;
        }

        let text = fs::read_to_string(&path)
            .map_err(|err| format!("读取文本源码失败 {}：{}", path.display(), err))?;
        for (index, line) in text.lines().enumerate() {
            let trimmed = line.trim_start_matches('\u{feff}').trim();
            if declaration_line_has_initializer(trimmed) {
                let relative = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .to_string();
                findings.push(format!(
                    "{}:{} 声明行包含默认值：{}",
                    relative,
                    index + 1,
                    trimmed
                ));
            }
        }
    }
    Ok(())
}

fn declaration_line_has_initializer(line: &str) -> bool {
    let line = line.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
    let Some((directive, fields)) = line.split_once(char::is_whitespace) else {
        return false;
    };
    if !matches!(directive, ".全局变量" | ".程序集变量" | ".局部变量") {
        return false;
    }

    // Only assignments before the free-form remark are unambiguous initializers.
    // Commas inside quoted array dimensions belong to the same field.
    let mut field = 0;
    let mut quote_end = None;
    for ch in fields.chars() {
        if let Some(end) = quote_end {
            if ch == end {
                quote_end = None;
            }
            continue;
        }
        match ch {
            '"' => quote_end = Some('"'),
            '“' => quote_end = Some('”'),
            ',' | '，' => {
                field += 1;
                if field == 4 {
                    break;
                }
            }
            '=' | '＝' => return true,
            _ => {}
        }
    }
    false
}

fn e2txt_succeeded(exit_ok: bool, stdout: &str, stderr: &str) -> bool {
    // e2txt can report SUCC and emit a .e after dropping invalid event code.
    // Its parser error records must invalidate that output, even on exit 0.
    let has_parser_error = stdout.lines().chain(stderr.lines()).any(|line| {
        let lower = line.trim().to_ascii_lowercase();
        let tagged_error = lower
            .split_once('[')
            .map(|(_, level)| {
                level.starts_with("错误]")
                    || level.starts_with("error]")
                    || level.starts_with("fatal]")
            })
            .unwrap_or(false);
        tagged_error
            || lower.starts_with("err:")
            || lower.starts_with("error:")
            || lower.starts_with("fatal:")
    });
    exit_ok && (stdout.contains("SUCC:") || stderr.contains("SUCC:")) && !has_parser_error
}

async fn run_e2txt(
    e2txt: &str,
    e_root: &Path,
    args: Vec<String>,
    current_dir: Option<&Path>,
) -> Result<(bool, String, String), String> {
    let cache = e_root.parent().ok_or("随包运行目录无效")?.join("e2txt-bound");
    let bound = crate::e2txt_environment::prepare(Path::new(e2txt), &cache)?;
    let mut cmd = tokio::process::Command::new(bound);
    cmd.env("EAICODING_E_ROOT", e_root);
    cmd.args(&args);
    if let Some(current_dir) = current_dir {
        cmd.current_dir(current_dir);
    }

    let output = hide_window(&mut cmd)
        .output()
        .await
        .map_err(|err| format!("启动 e2txt 失败：{}", err))?;
    let stdout = decode_tool_output(&output.stdout);
    let stderr = decode_tool_output(&output.stderr);
    let success = e2txt_succeeded(output.status.success(), &stdout, &stderr);
    Ok((success, stdout, stderr))
}

#[tauri::command]
pub async fn export_efile_to_ecode(
    app: AppHandle,
    source_path: String,
    output_dir: Option<String>,
    request_id: Option<String>,
) -> Result<ECodeProjectResult, String> {
    crate::task_cancel::cancellable(
        request_id,
        export_efile_to_ecode_inner(app, source_path, output_dir),
    )
    .await
}

async fn export_efile_to_ecode_inner(
    app: AppHandle,
    source_path: String,
    output_dir: Option<String>,
) -> Result<ECodeProjectResult, String> {
    let _environment = crate::env_sync::environment_guard().await;
    let detected = detect_eagent_tools(app.clone());
    let e2txt = detected
        .e2txt_exe
        .path
        .ok_or_else(|| "内置 e2txt.exe 缺失，请重新安装应用".to_string())?;

    let source = PathBuf::from(&source_path);
    if !source.exists() {
        return Err(format!("Source file not found: {}", source_path));
    }

    let ecode_dir = match output_dir {
        Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
        _ => default_exported_ecode_dir(&app, &source)?,
    };
    fs::create_dir_all(&ecode_dir)
        .map_err(|err| format!("创建文本工程目录失败 {}：{}", ecode_dir.display(), err))?;

    let mut args = e2txt_base_args();
    args.extend([
        "-src".to_string(),
        source.to_string_lossy().to_string(),
        "-dst".to_string(),
        ecode_dir.to_string_lossy().to_string(),
        "-mode".to_string(),
        "e2t".to_string(),
    ]);

    let current_dir = PathBuf::from(&e2txt)
        .parent()
        .map(|path| path.to_path_buf());
    let e_root = detected.e_root.path.ok_or("随包易语言环境缺失")?;
    crate::support_library::prepare_efile_libraries(&app, &source, Path::new(&e_root))?;
    let (success, stdout, stderr) = run_e2txt(&e2txt, Path::new(&e_root), args, current_dir.as_deref()).await?;

    Ok(ECodeProjectResult {
        success,
        stdout,
        stderr,
        source_path: Some(source.to_string_lossy().to_string()),
        ecode_dir: Some(ecode_dir.to_string_lossy().to_string()),
        output_path: None,
        files: list_files(&ecode_dir, 200),
    })
}

#[tauri::command]
pub async fn generate_efile_from_ecode(
    app: AppHandle,
    ecode_dir: String,
    output_path: String,
    request_id: Option<String>,
) -> Result<ECodeProjectResult, String> {
    crate::task_cancel::cancellable(
        request_id,
        generate_efile_from_ecode_inner(app, ecode_dir, output_path),
    )
    .await
}

async fn generate_efile_from_ecode_inner(
    app: AppHandle,
    ecode_dir: String,
    output_path: String,
) -> Result<ECodeProjectResult, String> {
    let _environment = crate::env_sync::environment_guard().await;
    let detected = detect_eagent_tools(app.clone());
    let e2txt = detected
        .e2txt_exe
        .path
        .ok_or_else(|| "内置 e2txt.exe 缺失，请重新安装应用".to_string())?;

    let ecode_dir = PathBuf::from(&ecode_dir);
    if !ecode_dir.exists() {
        return Err(format!("文本工程目录不存在：{}", ecode_dir.display()));
    }
    if let Err(err) = validate_ecode_project_before_generate(&ecode_dir) {
        return Ok(ECodeProjectResult {
            success: false,
            stdout: String::new(),
            stderr: err,
            source_path: None,
            ecode_dir: Some(ecode_dir.to_string_lossy().to_string()),
            output_path: None,
            files: list_files(&ecode_dir, 200),
        });
    }
    if let Err(err) = normalize_ecode_project_text_files(&ecode_dir) {
        return Ok(ECodeProjectResult {
            success: false,
            stdout: String::new(),
            stderr: err,
            source_path: None,
            ecode_dir: Some(ecode_dir.to_string_lossy().to_string()),
            output_path: None,
            files: list_files(&ecode_dir, 200),
        });
    }

    let output = if output_path.trim().is_empty() {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|err| format!("系统时间异常：{}", err))?
            .as_millis();
        default_generated_efile_path(&app, timestamp)?
    } else {
        PathBuf::from(&output_path)
    };
    ensure_parent_dir(&output)?;

    let pending = PendingArtifact::new(&output);
    let mut args = e2txt_base_args();
    args.extend([
        "-src".to_string(),
        ecode_dir.to_string_lossy().to_string(),
        "-dst".to_string(),
        pending.0.to_string_lossy().to_string(),
        "-mode".to_string(),
        "t2e".to_string(),
    ]);

    let current_dir = PathBuf::from(&e2txt)
        .parent()
        .map(|path| path.to_path_buf());
    let e_root = detected.e_root.path.ok_or("随包易语言环境缺失")?;
    crate::support_library::prepare_project_libraries(&app, &ecode_dir, Path::new(&e_root))?;
    let (success, stdout, stderr) = run_e2txt(&e2txt, Path::new(&e_root), args, current_dir.as_deref()).await?;
    let output_ready = wait_for_path_async(
        &pending.0,
        Duration::from_secs(10),
        Duration::from_millis(100),
    )
    .await;
    if success && output_ready {
        pending.publish(&output)?;
    }
    let stderr = if success && !output_ready {
        if stderr.trim().is_empty() {
            "e2txt 已返回成功，但目标 .e 文件在等待 10 秒后仍未出现。".to_string()
        } else {
            format!(
                "{}\n{}",
                stderr, "e2txt 已返回成功，但目标 .e 文件在等待 10 秒后仍未出现。"
            )
        }
    } else {
        stderr
    };

    Ok(ECodeProjectResult {
        success: success && output_ready,
        stdout,
        stderr,
        source_path: None,
        ecode_dir: Some(ecode_dir.to_string_lossy().to_string()),
        output_path: (success && output_ready).then(|| output.to_string_lossy().to_string()),
        files: list_files(&ecode_dir, 200),
    })
}

#[tauri::command]
pub async fn generate_efile_from_code(
    app: AppHandle,
    code: String,
    output_path: String,
    module_paths: Option<Vec<String>>,
    request_id: Option<String>,
) -> Result<ECodeProjectResult, String> {
    crate::task_cancel::cancellable(
        request_id,
        generate_efile_from_code_inner(app, code, output_path, module_paths),
    )
    .await
}

async fn generate_efile_from_code_inner(
    app: AppHandle,
    code: String,
    output_path: String,
    module_paths: Option<Vec<String>>,
) -> Result<ECodeProjectResult, String> {
    let detected = detect_eagent_tools(app.clone());
    let template_dir = detected
        .ecode_template_dir
        .path
        .ok_or_else(|| "内置文本工程模板缺失，请重新安装应用".to_string())?;

    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|err| format!("系统时间异常：{}", err))?
        .as_millis();
    let work_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("获取应用数据目录失败：{}", err))?
        .join("generated-ecode")
        .join(format!("project-{}", timestamp));

    copy_dir_all(Path::new(&template_dir), &work_dir)?;
    let module_refs = write_ecode_module_refs(&work_dir, module_paths.as_deref().unwrap_or(&[]))?;
    crate::support_library::write_project_library_refs(&app, &work_dir, module_paths.as_deref().unwrap_or(&[])).await?;

    let code_file = work_dir.join("代码").join("程序集1.static.e.txt");
    fs::write(&code_file, normalize_e_code_for_template(&code))
        .map_err(|err| format!("写入文本源码失败 {}：{}", code_file.display(), err))?;

    let output_path = if output_path.trim().is_empty() {
        default_generated_efile_path(&app, timestamp)?
            .to_string_lossy()
            .to_string()
    } else {
        output_path
    };

    let mut result =
        generate_efile_from_ecode_inner(app, work_dir.to_string_lossy().to_string(), output_path)
            .await?;
    if !module_refs.is_empty() {
        result.stdout = format!(
            "已写入模块引用：\n{}\n\n{}",
            module_refs.join("\n"),
            result.stdout
        );
    }
    Ok(result)
}

/// Compile an .e project through ecl.exe. ecl is optional and may be unusable on
/// modern Windows, but this path is explicit and does not drive the GUI IDE.
#[derive(Serialize)]
pub struct GuiProjectResult {
    #[serde(flatten)]
    project: ECodeProjectResult,
    layout_path: String,
    window_count: usize,
    control_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    library_binding: Option<crate::support_library::ExuiLibraryBinding>,
}

#[tauri::command]
pub async fn generate_gui_project(
    app: AppHandle,
    project: crate::gui_project::GuiProject,
    output_path: Option<String>,
    module_paths: Option<Vec<String>>,
    request_id: Option<String>,
) -> Result<GuiProjectResult, String> {
    crate::task_cancel::cancellable(request_id, async {
        project.validate()?;
        let tools = detect_eagent_tools(app.clone());
        let template = tools
            .ecode_template_dir
            .path
            .ok_or("内置文本工程模板缺失")?;
        let id = format!("{}-{:016x}", std::process::id(), rand::random::<u64>());
        let work_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| e.to_string())?
            .join("generated-ecode")
            .join(format!("gui-{}", id));
        copy_dir_all(Path::new(&template), &work_dir)?;
        let layout_path = crate::gui_project::write_gui_project(&work_dir, &project)?;
        let library_binding = if project.backend == "exui" {
            let root = tools.e_root.path.as_deref().ok_or("内置易语言运行环境缺失，无法绑定EXUI库")?;
            let _environment = crate::env_sync::environment_guard().await;
            crate::eagent_tools::ensure_exui_runtime(&app, Path::new(root))?;
            Some(crate::support_library::prepare_exui_binding(&work_dir, Path::new(root)).await?)
        } else { None };
        write_ecode_module_refs(&work_dir, module_paths.as_deref().unwrap_or(&[]))?;
        crate::support_library::write_project_library_refs(&app, &work_dir, module_paths.as_deref().unwrap_or(&[])).await?;
        let output = output_path
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| work_dir.join("窗口程序.e").to_string_lossy().to_string());
        let result =
            generate_efile_from_ecode_inner(app, work_dir.to_string_lossy().to_string(), output)
                .await?;
        Ok(GuiProjectResult {
            project: result,
            layout_path,
            window_count: project.windows.len(),
            control_count: project.windows.iter().map(|w| w.controls.len()).sum(),
            library_binding,
        })
    })
    .await
}

#[tauri::command]
pub async fn compile_efile(
    app: AppHandle,
    source_path: String,
    output_path: Option<String>,
    static_link: Option<bool>,
    module_paths: Option<Vec<String>>,
    request_id: Option<String>,
) -> Result<CompileResult, String> {
    crate::task_cancel::cancellable(
        request_id,
        compile_efile_inner(
            app,
            source_path,
            output_path,
            static_link,
            module_paths,
        ),
    )
    .await
}

async fn compile_efile_inner(
    app: AppHandle,
    source_path: String,
    output_path: Option<String>,
    static_link: Option<bool>,
    module_paths: Option<Vec<String>>,
) -> Result<CompileResult, String> {
    let _environment = crate::env_sync::compile_guard()?;
    let detected = detect_eagent_tools(app.clone());
    let ecl_exe = detected
        .ecl_exe
        .path
        .ok_or_else(|| "内置 ecl.exe 缺失，无法执行命令行编译检查".to_string())?;
    let e_root = detected.e_root.path
        .ok_or_else(|| "内置易语言运行环境缺失或解压失败，请重新安装应用".to_string())?;
    let e_exe = detected.e_exe.path
        .ok_or_else(|| "内置易语言运行环境缺失或解压失败，请重新安装应用".to_string())?;

    let source = PathBuf::from(&source_path);
    if !source.is_file() {
        return Err(format!("Source file not found: {}", source_path));
    }
    let input_sha256 = module_file_sha256(&source)?;
    crate::support_library::prepare_efile_libraries(&app, &source, Path::new(&e_root))?;

    let output = output_path
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(|| source.with_extension("exe"));
    ensure_parent_dir(&output)?;
    let pending = PendingArtifact::new(&output);

    let staged_modules = stage_module_dependencies(
        Path::new(&e_root),
        module_paths.as_deref().unwrap_or(&[]),
    )?;

    let mut args = vec![
        "make".to_string(),
        source.to_string_lossy().to_string(),
        pending.0.to_string_lossy().to_string(),
        "-epath".to_string(),
        e_exe.clone(),
        "-nologo".to_string(),
    ];
    if static_link.unwrap_or(true) {
        args.push("-s".to_string());
    } else {
        args.push("-d".to_string());
    }

    let mut cmd = tokio::process::Command::new(&ecl_exe);
    cmd.args(&args);
    if let Some(parent) = PathBuf::from(&ecl_exe).parent() {
        cmd.current_dir(parent);
    }

    let timeout = if static_link.unwrap_or(true) {
        180
    } else {
        120
    };
    let result = tokio::time::timeout(Duration::from_secs(timeout), hide_window(&mut cmd).output())
        .await
        .map_err(|_| format!("ecl 编译超时（{} 秒）", timeout))?
        .map_err(|err| format!("启动 ecl.exe 失败：{}", err))?;

    let mut stdout = decode_tool_output_with_preference(&result.stdout, true);
    let mut stderr = decode_tool_output_with_preference(&result.stderr, true);
    let exit_code = result.status.code();
    let status_ok = result.status.success() || matches!(exit_code, Some(1));
    let output_sha256 = hash_nonempty_pe_file(&pending.0).ok();
    let output_exists = output_sha256.is_some();
    let source_unchanged = module_file_sha256(&source)
        .map(|hash| hash == input_sha256)
        .unwrap_or(false);
    if should_publish_compile(status_ok, source_unchanged, output_exists) {
        crate::support_library::stage_exui_core(&source, Path::new(&e_root), &output)?;
        pending.publish(&output)?;
    }
    if status_ok && output_exists && !source_unchanged {
        stderr = format!(
            "编译期间源文件发生变化，拒绝发布结果。source={} input_sha256={} current_sha256={}",
            source.display(),
            input_sha256,
            module_file_sha256(&source).unwrap_or_else(|_| "unavailable".into())
        );
    }

    if !staged_modules.is_empty() {
        stdout = format!(
            "已同步/放置依赖模块：\n{}\n\n{}",
            staged_modules.join("\n"),
            stdout
        );
    }

    if !status_ok {
        let detail = join_non_empty(&[stderr.as_str(), stdout.as_str()]);
        stderr = format!(
            "ecl.exe 编译失败，退出码：{}。\n{}",
            exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "被系统终止".to_string()),
            if detail.is_empty() {
                "没有捕获到编译器输出；请检查生成的 .e 和模块依赖。".to_string()
            } else {
                detail
            }
        );
    }

    if status_ok && !output_exists {
        if stderr.trim().is_empty() {
            stderr = format!(
                "ecl.exe 未生成有效PE目标 EXE：{}。",
                pending.0.display()
            );
        }
        let detail = [stderr.trim(), stdout.trim()]
            .into_iter()
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        stderr = format!(
            "ecl.exe 未生成目标 EXE：{}\n退出码：{}\n静态链接：{}\n{}",
            output.display(),
            exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "未知".to_string()),
            static_link.unwrap_or(true),
            if detail.is_empty() {
                "没有捕获到编译器输出；请检查源码是否使用了未引用的模块/支持库，或打开详情查看生成的 .e。".to_string()
            } else {
                format!("编译器输出：\n{}", detail)
            }
        );
    }

    let success = should_publish_compile(status_ok, source_unchanged, output_exists);
    Ok(CompileResult {
        success,
        stdout,
        stderr,
        output_path: success.then(|| output.to_string_lossy().to_string()),
        source_path: Some(source.to_string_lossy().to_string()),
        input_sha256: Some(input_sha256),
        output_sha256: success.then(|| output_sha256.unwrap_or_default()),
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn fne_dependencies_are_not_written_as_ec_module_descriptions() {
        let root = std::env::temp_dir().join(format!("eaicoding-fne-dependency-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap(); let fne = root.join("demo.fne"); std::fs::write(&fne, b"fne").unwrap();
        let paths = vec![fne.to_string_lossy().into_owned()];
        assert!(super::write_ecode_module_refs(&root, &paths).unwrap().is_empty());
        assert!(super::stage_module_dependencies(&root, &paths).unwrap().is_empty());
        assert!(!root.join("模块/demo.desc.json").exists()); assert!(!root.join("ecom/demo.fne").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn e2txt_rejects_parser_errors_even_when_it_outputs_succ() {
        let errors = [
            "2026-10-16 [错误] [ TxtSourceLoader::ParseCodeRange ] 未知的方法类型: 被激活",
            "2026-10-16 [错误] 未知的对象属性: 字体加粗",
            "[ERROR] unknown function",
            "ERR: cannot parse method",
        ];
        for error in errors {
            assert!(!super::e2txt_succeeded(true, "SUCC: generated.e", error));
            assert!(!super::e2txt_succeeded(
                true,
                &format!("{}\nSUCC: generated.e", error),
                ""
            ));
        }
        assert!(super::e2txt_succeeded(
            true,
            "SUCC: generated.e",
            "[警告] optional setting"
        ));
        assert!(super::e2txt_succeeded(
            true,
            "SUCC: generated.e",
            "[信息] [行代码] 调试输出 (“[错误]”）"
        ));
        assert!(super::e2txt_succeeded(true, "", "SUCC: generated.e"));
        assert!(!super::e2txt_succeeded(false, "SUCC: generated.e", ""));
        assert!(!super::e2txt_succeeded(true, "output exists", ""));
    }

    use super::{
        declaration_line_has_initializer, decode_tool_output_with_preference,
        normalize_ecode_project_text_files, validate_ecode_project_before_generate, wait_for_path,
    };
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn parser_output_directory_is_unique_per_invocation() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/yi-fixes/native")
            .join(format!("parse-runs-{:016x}", rand::random::<u64>()));
        let first = super::create_unique_parse_output_dir(&root).unwrap();
        let second = super::create_unique_parse_output_dir(&root).unwrap();
        assert_ne!(first, second);
        fs::write(first.join("parsed.txt"), b"prior output").unwrap();
        assert!(!second.join("parsed.txt").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parser_output_verification_rejects_changed_input_and_empty_output() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/yi-fixes/native")
            .join(format!("parse-verify-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        let input = root.join("input.e");
        let output = root.join("parsed.txt");
        fs::write(&input, b"input-v1").unwrap();
        fs::write(&output, "parsed output").unwrap();
        let identity = super::sha256_hex(&fs::read(&input).unwrap());
        assert!(super::read_verified_parser_output(&input, "wrong-hash", &output).is_err());
        fs::write(&output, b"").unwrap();
        assert!(super::read_verified_parser_output(&input, &identity, &output).is_err());
        fs::write(&output, "parsed output").unwrap();
        fs::write(&input, b"input-v2").unwrap();
        assert!(super::read_verified_parser_output(&input, &identity, &output).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn parser_file_output_decodes_gbk_without_losing_content() {
        let source = "解析器输出：窗口标题与命令参数";
        let (encoded, _, invalid) = encoding_rs::GBK.encode(source);
        assert!(!invalid);
        assert_eq!(super::decode_tool_output(&encoded), source);
    }

    #[test]
    fn compile_publish_gate_rejects_changed_input_or_invalid_output() {
        assert!(super::should_publish_compile(true, true, true));
        assert!(!super::should_publish_compile(true, false, true));
        assert!(!super::should_publish_compile(true, true, false));
        assert!(!super::should_publish_compile(false, true, true));
    }

    #[test]
    fn compile_output_requires_real_mz_pe_signature_and_hashes_complete_file() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp/yi-fixes/native")
            .join(format!("pe-probe-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        let valid_path = root.join("valid.exe");
        let invalid_path = root.join("invalid.exe");
        let mut bytes = vec![0u8; 128];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        bytes[64..68].copy_from_slice(b"PE\0\0");
        fs::write(&valid_path, &bytes).unwrap();
        fs::write(&invalid_path, b"MZ but no PE header").unwrap();
        assert!(super::is_mz_pe_image(&bytes));
        assert_eq!(super::hash_nonempty_pe_file(&valid_path).unwrap(), super::sha256_hex(&bytes));
        assert!(super::hash_nonempty_pe_file(&invalid_path).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn build_staging_preserves_old_artifact_until_new_output_exists() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-artifact-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        let output = root.join("program.exe");
        fs::write(&output, b"previous build").unwrap();
        let pending_path;
        {
            let pending = super::PendingArtifact::new(&output);
            pending_path = pending.0.clone();
            assert!(!pending.0.exists());
            assert!(pending.publish(&output).is_err());
            assert_eq!(fs::read(&output).unwrap(), b"previous build");
            fs::write(&pending.0, b"new build").unwrap();
            pending.publish(&output).unwrap();
            assert_eq!(fs::read(&output).unwrap(), b"new build");
        }
        assert!(!pending_path.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn staging_modules_from_active_installation_does_not_overwrite_itself() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-module-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(root.join("ecom")).unwrap();
        let module = root.join("ecom/test.ec");
        fs::write(&module, b"module contents").unwrap();
        super::stage_module_dependencies(&root, &[module.to_string_lossy().to_string()]).unwrap();
        assert_eq!(fs::read(&module).unwrap(), b"module contents");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn staging_modules_rejects_same_name_with_different_hash() {
        let root =
            std::env::temp_dir().join(format!("eaicoding-module-conflict-{:016x}", rand::random::<u64>()));
        let source_root = root.join("source");
        let install_root = root.join("install");
        fs::create_dir_all(source_root.join("ecom")).unwrap();
        fs::create_dir_all(install_root.join("ecom")).unwrap();
        let source = source_root.join("ecom/test.ec");
        let target = install_root.join("ecom/test.ec");
        fs::write(&source, b"new module").unwrap();
        fs::write(&target, b"different installed module").unwrap();
        let error = super::stage_module_dependencies(
            &install_root,
            &[source.to_string_lossy().to_string()],
        )
        .unwrap_err();
        assert!(error.contains("source="));
        assert!(error.contains("target="));
        assert!(error.contains("source_sha256="));
        assert!(error.contains("target_sha256="));
        assert_eq!(fs::read(&target).unwrap(), b"different installed module");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn wait_for_path_handles_delayed_file_creation() {
        let temp_root = std::env::temp_dir().join(format!(
            "ecode-parser-wait-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        fs::create_dir_all(&temp_root).expect("create temp dir");
        let delayed_file = temp_root.join("delayed.e");

        let writer_path = delayed_file.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            fs::write(&writer_path, b"ok").expect("write delayed file");
        });

        let observed = wait_for_path(
            &delayed_file,
            Duration::from_secs(2),
            Duration::from_millis(25),
        );
        handle.join().expect("join delayed writer");

        assert!(observed, "wait_for_path should observe the delayed file");

        let _ = fs::remove_file(&delayed_file);
        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn variable_declarations_allow_arrays_and_free_text_remarks() {
        for line in [
            r#".程序集变量 Matrix, 小数型, , "4,4""#,
            r#".局部变量 矩阵, 小数型, , "4,4""#,
            r#".全局变量 缓冲, 字节型, 公开, "2,3,4", 备注含逗号, 引号"和等号="#,
            r#".局部变量 数组, 整数型, 静态, "4,4", "默认值" = 0"#,
            r#".全局变量 URL_主站, 文本型, , , "http://example.com?a=b""#,
            ".局部变量 默认值, 文本型, , , “abc”",
            ".局部变量 空数组, 整数型, , \"0\"",
            ".程序集变量 浏览器, 队长chrome类",
        ] {
            assert!(!declaration_line_has_initializer(line), "{line}");
        }
    }

    #[test]
    fn variable_declarations_reject_explicit_initializers_before_remarks() {
        for line in [
            r#".全局变量 URL_主站 = "http://example.com", 文本型"#,
            ".程序集变量 次数, 整数型 ＝ 1",
            ".局部变量 默认值, 文本型 = “abc”",
            r#".局部变量 缓冲, 字节型, 静态, "4,4" = 0"#,
            "    .局部变量\t值, 整数型 = 1",
        ] {
            assert!(declaration_line_has_initializer(line), "{line}");
        }
        assert!(!declaration_line_has_initializer(".常量 默认值, 1"));
        assert!(!declaration_line_has_initializer("值 ＝ 1"));
    }

    #[test]
    fn precheck_handles_arrays_and_reports_real_initializer_with_file_and_line() {
        let temp_root = std::env::temp_dir().join(format!(
            "ecode-parser-precheck-{:016x}",
            rand::random::<u64>()
        ));
        let code_dir = temp_root.join("代码");
        fs::create_dir_all(&code_dir).expect("create source dir");
        let source = code_dir.join("窗口程序集_启动窗口.form.e.txt");
        let valid = concat!(
            "\u{feff}.版本 2\r\n",
            ".程序集变量 Matrix, 小数型, , \"4,4\"\r\n",
            ".局部变量 矩阵, 小数型, , \"4,4\", 备注, \"示例\" = 0\r\n",
        );
        fs::write(&source, valid).expect("write valid source");
        validate_ecode_project_before_generate(&temp_root).expect("arrays and remarks are valid");
        assert_eq!(fs::read_to_string(&source).unwrap(), valid);

        fs::write(&source, format!("{valid}.局部变量 次数, 整数型 = 1\r\n"))
            .expect("write invalid source");
        let err = validate_ecode_project_before_generate(&temp_root).unwrap_err();
        assert!(err.contains("窗口程序集_启动窗口.form.e.txt:4"));
        assert!(err.contains("声明行包含默认值"));
        assert!(!err.contains("Matrix"));
        assert!(!err.contains("矩阵"));
        fs::remove_dir_all(&temp_root).expect("remove fixture");
    }

    #[test]
    fn normalizes_ecode_text_files_to_crlf() {
        let temp_root = std::env::temp_dir().join(format!(
            "ecode-parser-crlf-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        fs::create_dir_all(temp_root.join("代码")).expect("create temp dir");
        let source = temp_root
            .join("代码")
            .join("窗口程序集_启动窗口.form.e.txt");
        fs::write(&source, ".版本 2\n.程序集 窗口程序集_启动窗口\n").expect("write source");

        normalize_ecode_project_text_files(&temp_root).expect("normalize");
        let bytes = fs::read(&source).expect("read normalized");
        assert!(bytes.windows(2).any(|item| item == b"\r\n"));
        assert!(!bytes
            .windows(2)
            .any(|item| item[0] != b'\r' && item[1] == b'\n'));

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn decodes_gbk_ecl_output_when_requested() {
        let (encoded, _, _) = encoding_rs::GBK.encode("错误(10031): 变量指定格式错误");
        let decoded = decode_tool_output_with_preference(&encoded, true);
        assert!(decoded.contains("错误(10031)"));
        assert!(decoded.contains("变量指定格式错误"));
    }

    #[test]
    fn decodes_utf16le_ecl_output_before_gbk_fallback() {
        let mut encoded = vec![0xff, 0xfe];
        for unit in "写出可执行文件成功".encode_utf16() {
            encoded.extend_from_slice(&unit.to_le_bytes());
        }

        let decoded = decode_tool_output_with_preference(&encoded, true);
        assert!(decoded.contains("写出可执行文件成功"));
    }
}
