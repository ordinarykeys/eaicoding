//! Prepared text transactions. This module holds FILE_WRITE_LOCK once, never calls
//! the single-file commands, and keeps commit/rollback alive after caller cancellation.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

const MAX_EDITS: usize = 50;
const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_BATCH_BYTES: usize = 64 * 1024 * 1024;
const MAX_REVIEW_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BatchOperation {
    Update,
    Create,
    Delete,
    Move,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BatchReplacement {
    pub search: String,
    pub replace: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BatchEdit {
    pub path: String,
    pub operation: BatchOperation,
    pub expected_hash: Option<String>,
    pub content: Option<String>,
    pub replacements: Option<Vec<BatchReplacement>>,
    pub destination: Option<String>,
    pub encoding: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct BatchEditError {
    pub phase: String,
    pub path: Option<String>,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct BatchFileResult {
    pub path: String,
    pub operation: BatchOperation,
    pub destination: Option<String>,
    pub status: String,
    pub changed: bool,
    pub replacements: usize,
    pub bytes: usize,
    pub encoding: Option<String>,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub current_hash: Option<String>,
    pub destination_hash: Option<String>,
    pub code_hash: Option<String>,
}

/// Unlike SourceChange, after=None explicitly represents deletion. Content can be
/// omitted for large files or an external binary edit; hashes always describe bytes.
#[derive(Debug, Serialize)]
pub struct BatchSourceChange {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub content_omitted: bool,
}

#[derive(Debug, Serialize)]
pub struct BatchEditResult {
    pub success: bool,
    pub dry_run: bool,
    pub rolled_back: bool,
    pub partial: bool,
    pub files: Vec<BatchFileResult>,
    pub source_changes: Vec<BatchSourceChange>,
    /// Observed residual/external changes after a failed transaction, never a receipt
    /// of successful writes. UI turn review must not treat these as committed edits.
    pub partial_source_changes: Vec<BatchSourceChange>,
    pub errors: Vec<BatchEditError>,
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn optional_hash(bytes: Option<&[u8]>) -> Option<String> {
    bytes.map(hash)
}
fn label(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
fn failure(phase: &str, path: Option<&Path>, message: impl Into<String>) -> BatchEditError {
    BatchEditError {
        phase: phase.into(),
        path: path.map(label),
        message: message.into(),
    }
}
fn failed(dry_run: bool, error: BatchEditError) -> BatchEditResult {
    BatchEditResult {
        success: false,
        dry_run,
        rolled_back: false,
        partial: false,
        files: vec![],
        source_changes: vec![],
        partial_source_changes: vec![],
        errors: vec![error],
    }
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

// Inspect every ancestor, including the final leaf, without following links.
fn check_location(path: &Path) -> Result<(), String> {
    let ancestors: Vec<_> = path.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if is_link(&meta) {
                    return Err(format!(
                        "unsafe_path: 不允许符号链接或 reparse point：{}",
                        ancestor.display()
                    ));
                }
                if ancestor == path {
                    if !meta.is_file() {
                        return Err("unsafe_path: 目标必须是普通文件，不能是目录".into());
                    }
                } else if !meta.is_dir() {
                    return Err("unsafe_path: 父路径必须是已存在的目录".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && ancestor == path => {}
            Err(error) => {
                return Err(format!(
                    "unsafe_path: 路径或父目录不可用 {}：{error}",
                    ancestor.display()
                ))
            }
        }
    }
    Ok(())
}

fn check_spelling(raw: &str) -> Result<(), String> {
    let path = Path::new(raw);
    if raw.is_empty() || raw != raw.trim() || !path.is_absolute() {
        return Err("unsafe_path: 必须提供绝对文件路径".into());
    }
    // Device namespaces also bypass the usual Win32 checks for ADS/reserved names.
    let windows_form = raw.replace('/', "\\");
    if windows_form.starts_with("\\\\?\\")
        || windows_form.starts_with("\\\\.\\")
        || windows_form.starts_with("\\??\\")
    {
        return Err("unsafe_path: 不允许设备或 extended-length 路径".into());
    }
    for component in path.components() {
        match component {
            Component::ParentDir => return Err("unsafe_path: 不允许 .. 路径段".into()),
            Component::Normal(part) => {
                let text = part.to_str().ok_or("unsafe_path: 路径必须是 Unicode")?;
                if text.ends_with(['.', ' '])
                    || text.chars().any(|c| {
                        c.is_control() || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*')
                    })
                {
                    return Err("unsafe_path: 不允许 ADS、尾随点/空格或非法路径字符".into());
                }
                let stem = text.split('.').next().unwrap_or("").to_ascii_uppercase();
                if matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                ) || stem
                    .strip_prefix("COM")
                    .or_else(|| stem.strip_prefix("LPT"))
                    .is_some_and(|n| {
                        matches!(
                            n,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
                {
                    return Err("unsafe_path: 不允许 Windows 保留设备名".into());
                }
            }
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                use std::path::Prefix;
                if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(_, _)) {
                    return Err("unsafe_path: 不允许设备路径".into());
                }
            }
            _ => {}
        }
    }
    if path.file_name().is_none() {
        return Err("unsafe_path: 必须指定文件名".into());
    }
    Ok(())
}

pub(crate) fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
            return PathBuf::from(format!("\\\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix("\\\\?\\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn check_protected(path: &Path) -> Result<(), String> {
    let parts = path
        .components()
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect::<Vec<_>>();
    let file = parts.last().map(String::as_str).unwrap_or("");
    let protected_directory = parts
        .iter()
        .any(|part| matches!(part.as_str(), ".git" | ".eagent"))
        || parts.windows(2).any(|pair| {
            pair[0] == "project" && (pair[1].starts_with('.') || pair[1] == "_meta.json")
        });
    if protected_directory
        || matches!(
            file,
            "info.json" | ".source_identity.json" | ".call_bindings.json"
        )
    {
        return Err(
            "protected_path: 工程身份、隐藏 native 元数据和版本记录不能通过文本批量编辑修改".into(),
        );
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        extension.as_str(),
        "e" | "ec"
            | "exe"
            | "dll"
            | "fne"
            | "lib"
            | "obj"
            | "zip"
            | "7z"
            | "rar"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "ico"
            | "bmp"
            | "pdf"
            | "wav"
            | "mp3"
    ) {
        return Err("binary_file: 批量编辑仅支持文本，不能修改 .e/.ec 或其他二进制文件".into());
    }
    Ok(())
}

/// Shared with native history path planning if it needs the same canonical paths.
pub(crate) fn normalize_batch_edit_path(raw: &str) -> Result<PathBuf, String> {
    check_spelling(raw)?;
    let input = Path::new(raw);
    check_protected(input)?;
    check_location(input)?;
    let normalized = match fs::canonicalize(input) {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::canonicalize(input.parent().ok_or("unsafe_path: 缺少父目录")?)
                .map_err(|error| format!("unsafe_path: 父目录不可用：{error}"))?
                .join(input.file_name().ok_or("unsafe_path: 缺少文件名")?)
        }
        Err(error) => return Err(format!("unsafe_path: 规范化失败：{error}")),
    };
    let normalized = without_verbatim_prefix(normalized);
    check_location(&normalized)?;
    check_protected(&normalized)?;
    Ok(normalized)
}

fn path_key(path: &Path) -> String {
    let key = label(path).replace('\\', "/");
    #[cfg(windows)]
    {
        key.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        key
    }
}

#[derive(Debug, Clone, Copy)]
enum TextEncoding {
    Utf8,
    Gbk,
}
impl TextEncoding {
    fn label(self) -> String {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Gbk => "GBK",
        }
        .into()
    }
}
fn text_only(text: &str) -> Result<(), String> {
    if text
        .chars()
        .any(|c| (c < ' ' && !matches!(c, '\r' | '\n' | '\t' | '\u{c}')) || c == '\u{7f}')
    {
        return Err("binary_file: 文件包含非文本控制字符".into());
    }
    Ok(())
}
fn decode(bytes: &[u8]) -> Result<(String, TextEncoding), String> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        text_only(text)?;
        return Ok((text.into(), TextEncoding::Utf8));
    }
    let (text, bad) = encoding_rs::GBK.decode_without_bom_handling(bytes);
    if bad {
        return Err("encoding_error: 源文件不是有效 UTF-8 或 GBK，拒绝有损解码".into());
    }
    text_only(&text)?;
    let (encoded, _, bad) = encoding_rs::GBK.encode(&text);
    if bad || encoded.as_ref() != bytes {
        return Err("encoding_error: GBK 原始字节不能无损往返".into());
    }
    Ok((text.into_owned(), TextEncoding::Gbk))
}
fn selected_encoding(value: Option<&str>, fallback: TextEncoding) -> Result<TextEncoding, String> {
    match value.map(str::to_ascii_lowercase).as_deref() {
        None => Ok(fallback),
        Some("utf-8" | "utf8") => Ok(TextEncoding::Utf8),
        Some("gbk") => Ok(TextEncoding::Gbk),
        _ => Err("encoding_error: 只支持 UTF-8 或 GBK 编码".into()),
    }
}
fn encode(text: &str, encoding: TextEncoding) -> Result<Vec<u8>, String> {
    text_only(text)?;
    match encoding {
        TextEncoding::Utf8 => Ok(text.as_bytes().to_vec()),
        TextEncoding::Gbk => {
            let (bytes, _, bad) = encoding_rs::GBK.encode(text);
            let (roundtrip, decode_bad) = encoding_rs::GBK.decode_without_bom_handling(&bytes);
            if bad || decode_bad || roundtrip != text {
                return Err("encoding_error: 文本包含 GBK 无法无损表示的字符，请使用 UTF-8".into());
            }
            Ok(bytes.into_owned())
        }
    }
}
fn lf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}
fn line_endings(path: &Path, source: &str, content: &str) -> String {
    let name = label(path).to_ascii_lowercase();
    if name.ends_with(".e.txt") || name.ends_with(".epl") || source.contains("\r\n") {
        lf(content).replace('\n', "\r\n")
    } else {
        content.into()
    }
}

// Locate every replacement in the same original, rather than sequentially replacing
// text introduced by an earlier edit. Count overlapping occurrences as ambiguous too.
fn replace_many(source: &str, replacements: &[BatchReplacement]) -> Result<String, String> {
    if replacements.is_empty() || replacements.len() > 200 {
        return Err("invalid_edit: replacements 必须包含 1–200 项".into());
    }
    let source = lf(source);
    let mut spans = Vec::new();
    for replacement in replacements {
        let search = lf(&replacement.search);
        let start = crate::local_files::unique_search_start(&source, &search)
            .map_err(|reason| format!("replacement_not_unique: {reason}"))?;
        spans.push((start, start + search.len(), lf(&replacement.replace)));
    }
    spans.sort_by_key(|span| span.0);
    if spans.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err("replacement_overlap: 同一文件的替换区域不能重叠".into());
    }
    let mut result = String::new();
    let mut previous = 0;
    for (start, end, replacement) in spans {
        result.push_str(&source[previous..start]);
        result.push_str(&replacement);
        previous = end;
    }
    result.push_str(&source[previous..]);
    Ok(result)
}

fn snapshot(path: &Path) -> Result<Option<Vec<u8>>, String> {
    check_location(path)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.len() > MAX_FILE_BYTES as u64 {
                return Err("file_too_large: 每个文件最多 16 MiB".into());
            }
            let bytes = fs::read(path).map_err(|error| format!("read_failed: {error}"))?;
            if bytes.len() > MAX_FILE_BYTES {
                return Err("file_too_large: 文件读取时增长超过 16 MiB".into());
            }
            check_location(path)?;
            Ok(Some(bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("read_failed: {error}")),
    }
}

struct Change {
    path: PathBuf,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
    permissions: Option<fs::Permissions>,
    edit: usize,
}
impl Change {
    fn changed(&self) -> bool {
        self.before != self.after
    }
}
struct PlannedEdit {
    path: PathBuf,
    destination: Option<PathBuf>,
    operation: BatchOperation,
    source: usize,
    target: usize,
    replacements: usize,
    encoding: Option<String>,
}
struct Plan {
    edits: Vec<PlannedEdit>,
    changes: Vec<Change>,
}

fn validate_shape(edit: &BatchEdit) -> Result<(), String> {
    use BatchOperation::*;
    if edit.content.is_some() && edit.replacements.is_some() {
        return Err("invalid_edit: content 与 replacements 不能同时提供".into());
    }
    if let Some(replacements) = &edit.replacements {
        if replacements.is_empty() || replacements.len() > 200 {
            return Err("invalid_edit: replacements 必须包含 1–200 项".into());
        }
    }
    if edit.operation == Create {
        if edit.expected_hash.is_some() || edit.content.is_none() || edit.replacements.is_some() {
            return Err(
                "invalid_edit: create 必须提供 content，不能带 expected_hash 或 replacements"
                    .into(),
            );
        }
    } else {
        let expected = edit
            .expected_hash
            .as_deref()
            .ok_or("expected_hash_required: 已有源文件必须提供 read_file 的 code_hash")?;
        if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("invalid_edit: expected_hash 必须是 SHA-256".into());
        }
    }
    if edit.operation == Update && edit.content.is_none() && edit.replacements.is_none() {
        return Err("invalid_edit: update 需要 content 或 replacements".into());
    }
    if edit.operation == Delete
        && (edit.content.is_some() || edit.replacements.is_some() || edit.encoding.is_some())
    {
        return Err("invalid_edit: delete 不能包含文本修改或编码".into());
    }
    if (edit.operation == Move) != edit.destination.is_some() {
        return Err("invalid_edit: 仅 move 必须提供 destination".into());
    }
    Ok(())
}

fn preflight(edits: Vec<BatchEdit>) -> Result<Plan, BatchEditError> {
    if edits.is_empty() || edits.len() > MAX_EDITS {
        return Err(failure(
            "preflight",
            None,
            "invalid_edit: edits 必须包含 1–50 项",
        ));
    }
    let mut paths = Vec::new();
    let mut keys: HashSet<String> = HashSet::new();
    for edit in &edits {
        let error = |message| failure("preflight", Some(Path::new(&edit.path)), message);
        validate_shape(edit).map_err(error)?;
        let path = normalize_batch_edit_path(&edit.path).map_err(error)?;
        let destination = edit
            .destination
            .as_deref()
            .map(normalize_batch_edit_path)
            .transpose()
            .map_err(error)?;
        for candidate in std::iter::once(&path).chain(destination.iter()) {
            let key = path_key(candidate);
            if keys.iter().any(|other| {
                key == *other
                    || key.starts_with(&format!("{other}/"))
                    || other.starts_with(&format!("{key}/"))
            }) {
                return Err(failure("preflight", Some(candidate), "path_conflict: 源路径/目标重复或存在文件与目录重叠；同文件请使用一个 edit 的多个 replacements"));
            }
            keys.insert(key);
        }
        paths.push((path, destination));
    }
    let mut plan = Plan {
        edits: vec![],
        changes: vec![],
    };
    let mut batch_bytes = 0usize;
    for (index, (edit, (path, destination))) in edits.into_iter().zip(paths).enumerate() {
        let error = |message| failure("preflight", Some(&path), message);
        let before = snapshot(&path).map_err(error)?;
        if edit.operation == BatchOperation::Create {
            if before.is_some() {
                return Err(error("conflict: create 目标已存在".into()));
            }
        } else {
            let bytes = before
                .as_deref()
                .ok_or_else(|| error("not_found: 已有源文件不存在".into()))?;
            if !hash(bytes).eq_ignore_ascii_case(edit.expected_hash.as_deref().unwrap_or("")) {
                return Err(error(
                    "conflict: 源文件 code_hash 不匹配，请重新 read_file".into(),
                ));
            }
        }
        if let Some(target) = &destination {
            if snapshot(target)
                .map_err(|message| failure("preflight", Some(target), message))?
                .is_some()
            {
                return Err(failure(
                    "preflight",
                    Some(target),
                    "conflict: move 目标已存在",
                ));
            }
        }
        let (source, detected) = match before.as_deref() {
            Some(bytes) => decode(bytes).map_err(error)?,
            None => (
                String::new(),
                if path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("epl"))
                {
                    TextEncoding::Gbk
                } else {
                    TextEncoding::Utf8
                },
            ),
        };
        let encoding = selected_encoding(edit.encoding.as_deref(), detected).map_err(error)?;
        let after = if edit.operation == BatchOperation::Delete {
            None
        } else {
            let content = if let Some(content) = edit.content {
                content
            } else if let Some(replacements) = &edit.replacements {
                replace_many(&source, replacements).map_err(error)?
            } else {
                source.clone()
            };
            let output_path = destination.as_deref().unwrap_or(&path);
            // An unmodified move preserves the original bytes, including a BOM and mixed EOLs.
            if edit.operation == BatchOperation::Move
                && edit.replacements.is_none()
                && edit.encoding.is_none()
                && content == source
            {
                before.clone()
            } else {
                Some(
                    encode(&line_endings(output_path, &source, &content), encoding)
                        .map_err(error)?,
                )
            }
        };
        if after
            .as_ref()
            .is_some_and(|bytes| bytes.len() > MAX_FILE_BYTES)
        {
            return Err(error("file_too_large: 输出文件超过 16 MiB".into()));
        }
        batch_bytes = batch_bytes
            .saturating_add(before.as_ref().map_or(0, Vec::len))
            .saturating_add(after.as_ref().map_or(0, Vec::len));
        if batch_bytes > MAX_BATCH_BYTES {
            return Err(error(
                "batch_too_large: 原始与输出字节合计不能超过 64 MiB".into(),
            ));
        }
        let permissions = before
            .as_ref()
            .map(|_| fs::metadata(&path).map(|metadata| metadata.permissions()))
            .transpose()
            .map_err(|err| error(format!("read_failed: {err}")))?;
        if permissions.as_ref().is_some_and(fs::Permissions::readonly) {
            return Err(error("readonly_file: 源文件具有只读属性".into()));
        }
        let source_index = plan.changes.len();
        let target_index = if let Some(target) = &destination {
            // Commit destination before removing source, so a failed move never loses its bytes.
            plan.changes.push(Change {
                path: path.clone(),
                before,
                after: None,
                permissions: permissions.clone(),
                edit: index,
            });
            plan.changes.push(Change {
                path: target.clone(),
                before: None,
                after,
                permissions,
                edit: index,
            });
            source_index + 1
        } else {
            plan.changes.push(Change {
                path: path.clone(),
                before,
                after,
                permissions,
                edit: index,
            });
            source_index
        };
        plan.edits.push(PlannedEdit {
            path,
            destination,
            operation: edit.operation,
            source: source_index,
            target: target_index,
            replacements: edit.replacements.as_ref().map_or(0, Vec::len),
            encoding: (edit.operation != BatchOperation::Delete).then(|| encoding.label()),
        });
    }
    Ok(plan)
}

struct StagedFile {
    path: PathBuf,
    expected_hash: String,
}
impl Drop for StagedFile {
    fn drop(&mut self) {
        // Cleanup owns only the exact random file it created; do not follow a swapped
        // parent/link or delete a different file somebody installed at the temp name.
        if check_location(&self.path).is_err() {
            return;
        }
        if !fs::read(&self.path).is_ok_and(|bytes| hash(&bytes) == self.expected_hash) {
            return;
        }
        #[cfg(windows)]
        if let Ok(metadata) = fs::symlink_metadata(&self.path) {
            if metadata.permissions().readonly() {
                let mut permissions = metadata.permissions();
                permissions.set_readonly(false);
                let _ = fs::set_permissions(&self.path, permissions);
            }
        }
        let _ = fs::remove_file(&self.path);
    }
}
impl StagedFile {
    fn prepare(
        target: &Path,
        bytes: &[u8],
        permissions: Option<&fs::Permissions>,
    ) -> Result<Self, String> {
        check_location(target)?;
        let parent = target.parent().ok_or("unsafe_path: 缺少父目录")?;
        for _ in 0..8 {
            let path = parent.join(format!(
                ".eagent-batch-{}-{:016x}.tmp",
                std::process::id(),
                rand::random::<u64>()
            ));
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => {
                    let stage = Self {
                        path,
                        expected_hash: hash(bytes),
                    };
                    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
                        // A partially written stage is ours but its hash is not final yet.
                        drop(file);
                        if check_location(&stage.path).is_ok() {
                            let _ = fs::remove_file(&stage.path);
                        }
                        return Err(format!("prepare_failed: {error}"));
                    }
                    if let Some(permissions) = permissions {
                        file.set_permissions(permissions.clone())
                            .map_err(|error| format!("prepare_permissions_failed: {error}"))?;
                    }
                    drop(file);
                    return Ok(stage);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(format!("prepare_failed: {error}")),
            }
        }
        Err("prepare_failed: 无法分配唯一临时文件".into())
    }
}

#[cfg(windows)]
fn install(stage: &Path, target: &Path, replace: bool) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from = stage
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let to = target
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let flags = MOVEFILE_WRITE_THROUGH
        | if replace {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
        return Err(format!(
            "commit_failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}
#[cfg(not(windows))]
fn install(stage: &Path, target: &Path, replace: bool) -> Result<(), String> {
    if replace {
        fs::rename(stage, target)
    } else {
        fs::hard_link(stage, target)
    }
    .map_err(|error| format!("commit_failed: {error}"))
}

fn verify(path: &Path, expected: Option<&[u8]>) -> Result<(), String> {
    let canonical = normalize_batch_edit_path(&label(path))?;
    if path_key(&canonical) != path_key(path) {
        return Err("conflict: 路径位置已变化".into());
    }
    let current = snapshot(path)?;
    if optional_hash(current.as_deref()) != optional_hash(expected) {
        return Err("conflict: 提交或回滚前文件状态已变化；保留外部新改动".into());
    }
    Ok(())
}

fn commit(change: &Change, stage: Option<&StagedFile>) -> Result<(), String> {
    verify(&change.path, change.before.as_deref())?;
    if !change.changed() {
        return Ok(());
    }
    match &change.after {
        Some(_) => install(
            &stage.ok_or("prepare_failed: 缺少已准备的内容")?.path,
            &change.path,
            change.before.is_some(),
        ),
        None => fs::remove_file(&change.path).map_err(|error| format!("delete_failed: {error}")),
    }
}

fn rollback(change: &Change) -> Result<(), String> {
    // Prepare restoration before the last comparison, so slow staging cannot make
    // that comparison stale. Never restore over bytes other than our own output.
    let stage = change
        .before
        .as_ref()
        .map(|bytes| StagedFile::prepare(&change.path, bytes, change.permissions.as_ref()))
        .transpose()?;
    verify(&change.path, change.after.as_deref())?;
    match stage {
        Some(stage) => install(&stage.path, &change.path, change.after.is_some()),
        None => fs::remove_file(&change.path)
            .map_err(|error| format!("rollback_delete_failed: {error}")),
    }?;
    verify(&change.path, change.before.as_deref())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CommitEvent {
    BeforeCommit,
    AfterCommit,
    BeforeRollback,
}

fn observe(plan: &Plan, errors: &mut Vec<BatchEditError>) -> Vec<Option<Option<Vec<u8>>>> {
    plan.changes
        .iter()
        .map(|change| match snapshot(&change.path) {
            Ok(current) => Some(current),
            Err(message) => {
                errors.push(failure("observe", Some(&change.path), message));
                None
            }
        })
        .collect()
}
fn state_matches(current: &Option<Option<Vec<u8>>>, expected: &Option<Vec<u8>>) -> bool {
    current
        .as_ref()
        .is_some_and(|bytes| optional_hash(bytes.as_deref()) == optional_hash(expected.as_deref()))
}
fn review_text(bytes: Option<&[u8]>) -> (Option<String>, bool) {
    match bytes {
        None => (None, false),
        Some(bytes) if bytes.len() <= MAX_REVIEW_BYTES => match decode(bytes) {
            Ok((text, _)) => (Some(text), false),
            Err(_) => (None, true),
        },
        Some(_) => (None, true),
    }
}
fn source_change(change: &Change, after: Option<&[u8]>) -> Option<BatchSourceChange> {
    if optional_hash(change.before.as_deref()) == optional_hash(after) {
        return None;
    }
    let (before, before_omitted) = review_text(change.before.as_deref());
    let (after_text, after_omitted) = review_text(after);
    Some(BatchSourceChange {
        path: label(&change.path),
        before,
        after: after_text,
        before_hash: optional_hash(change.before.as_deref()),
        after_hash: optional_hash(after),
        content_omitted: before_omitted || after_omitted,
    })
}

fn report(
    plan: &Plan,
    dry_run: bool,
    success: bool,
    journal: &[usize],
    current: Vec<Option<Option<Vec<u8>>>>,
    errors: Vec<BatchEditError>,
) -> BatchEditResult {
    let restored = plan
        .changes
        .iter()
        .enumerate()
        .all(|(index, change)| state_matches(&current[index], &change.before));
    let files = plan
        .edits
        .iter()
        .enumerate()
        .map(|(edit_index, edit)| {
            let source = &plan.changes[edit.source];
            let target = &plan.changes[edit.target];
            let indices = [edit.source, edit.target];
            let unchanged = indices
                .iter()
                .all(|&index| state_matches(&current[index], &plan.changes[index].before));
            let known = indices.iter().all(|&index| current[index].is_some());
            let wanted_change = source.changed() || target.changed();
            let touched = journal
                .iter()
                .any(|&index| plan.changes[index].edit == edit_index);
            let status = if dry_run {
                if wanted_change {
                    "planned"
                } else {
                    "unchanged"
                }
            } else if success {
                if wanted_change {
                    "applied"
                } else {
                    "unchanged"
                }
            } else if !known {
                "unknown"
            } else if unchanged {
                if touched {
                    "rolled_back"
                } else {
                    "not_applied"
                }
            } else {
                "partial"
            };
            let current_hash = current[edit.source]
                .as_ref()
                .and_then(|bytes| optional_hash(bytes.as_deref()));
            let target_hash = current[edit.target]
                .as_ref()
                .and_then(|bytes| optional_hash(bytes.as_deref()));
            BatchFileResult {
                path: label(&edit.path),
                operation: edit.operation,
                destination: edit.destination.as_ref().map(|path| label(path)),
                status: status.into(),
                changed: if dry_run { wanted_change } else { !unchanged },
                replacements: edit.replacements,
                bytes: target.after.as_ref().map_or(0, Vec::len),
                encoding: edit.encoding.clone(),
                before_hash: optional_hash(source.before.as_deref()),
                after_hash: optional_hash(target.after.as_deref()),
                current_hash,
                destination_hash: edit.destination.as_ref().and(target_hash.clone()),
                code_hash: target_hash,
            }
        })
        .collect();
    let changes: Vec<_> = plan
        .changes
        .iter()
        .enumerate()
        .filter_map(|(index, change)| {
            if dry_run {
                source_change(change, change.after.as_deref())
            } else {
                current[index]
                    .as_ref()
                    .and_then(|after| source_change(change, after.as_deref()))
            }
        })
        .collect();
    let (source_changes, partial_source_changes) = if success {
        (changes, Vec::new())
    } else {
        (Vec::new(), changes)
    };
    BatchEditResult {
        success,
        dry_run,
        rolled_back: !dry_run && !success && !journal.is_empty() && restored,
        partial: !dry_run && !success && !restored,
        files,
        source_changes,
        partial_source_changes,
        errors,
    }
}

fn run_batch_with_hook(
    edits: Vec<BatchEdit>,
    dry_run: bool,
    mut hook: impl FnMut(CommitEvent, usize, &Path) -> Result<(), String>,
) -> BatchEditResult {
    let plan = match preflight(edits) {
        Ok(plan) => plan,
        Err(error) => return failed(dry_run, error),
    };
    if dry_run {
        let current = plan
            .changes
            .iter()
            .map(|change| Some(change.before.clone()))
            .collect();
        return report(&plan, true, true, &[], current, vec![]);
    }
    // Stage the whole batch before changing any requested path. A prepare failure
    // cleans its stages and returns a verified zero-write result.
    let mut stages = Vec::with_capacity(plan.changes.len());
    for change in &plan.changes {
        let staged = if change.changed() {
            change
                .after
                .as_ref()
                .map(|bytes| StagedFile::prepare(&change.path, bytes, change.permissions.as_ref()))
                .transpose()
        } else {
            Ok(None)
        };
        match staged {
            Ok(stage) => stages.push(stage),
            Err(message) => {
                let mut errors = vec![failure("prepare", Some(&change.path), message)];
                let current = observe(&plan, &mut errors);
                return report(&plan, false, false, &[], current, errors);
            }
        }
    }
    // Recheck all baselines after potentially slow preparation, before the first write.
    for change in &plan.changes {
        if let Err(message) = verify(&change.path, change.before.as_deref()) {
            let mut errors = vec![failure("prepare", Some(&change.path), message)];
            let current = observe(&plan, &mut errors);
            return report(&plan, false, false, &[], current, errors);
        }
    }
    let mut order = Vec::new();
    for edit in &plan.edits {
        if edit.destination.is_some() {
            order.push(edit.target);
        }
        order.push(edit.source);
    }
    let mut journal = Vec::new();
    let mut errors = Vec::new();
    for index in order {
        let change = &plan.changes[index];
        let result = (|| {
            hook(CommitEvent::BeforeCommit, index, &change.path)?;
            commit(change, stages[index].as_ref())?;
            // Journal immediately after the filesystem mutation, before a fallible
            // readback or test hook, so even readback failures attempt rollback.
            if change.changed() {
                journal.push(index);
            }
            hook(CommitEvent::AfterCommit, index, &change.path)?;
            verify(&change.path, change.after.as_deref())
        })();
        if let Err(message) = result {
            errors.push(failure("commit", Some(&change.path), message));
            break;
        }
    }
    if errors.is_empty() {
        let current = observe(&plan, &mut errors);
        if errors.is_empty()
            && plan
                .changes
                .iter()
                .enumerate()
                .all(|(index, change)| state_matches(&current[index], &change.after))
        {
            return report(&plan, false, true, &journal, current, errors);
        }
        errors.push(failure("commit", None, "conflict: 批量提交后状态发生变化"));
    }
    let mut failed_moves = HashSet::new();
    for &index in journal.iter().rev() {
        let change = &plan.changes[index];
        if failed_moves.contains(&change.edit) {
            errors.push(failure(
                "rollback",
                Some(&change.path),
                "rollback_skipped: move 源文件无法恢复，保留目标副本以避免丢失原始内容",
            ));
            continue;
        }
        let result =
            hook(CommitEvent::BeforeRollback, index, &change.path).and_then(|_| rollback(change));
        if let Err(message) = result {
            errors.push(failure("rollback", Some(&change.path), message));
            if plan.edits[change.edit].destination.is_some() {
                failed_moves.insert(change.edit);
            }
        }
    }
    let current = observe(&plan, &mut errors);
    report(&plan, false, false, &journal, current, errors)
}

#[tauri::command]
pub async fn apply_batch_edit_for_agent(
    edits: Vec<BatchEdit>,
    dry_run: Option<bool>,
    agent_permission: Option<serde_json::Value>,
) -> Result<BatchEditResult, String> {
    if let Some(permission) = agent_permission {
        // The dispatch gate deferred the canonicalizing check to here: await it
        // before taking the write lock or touching any file. The payload rebuilds
        // the camelCase IPC arguments, keeping absent optionals absent because the
        // approved plan never contains explicit nulls.
        crate::session_permissions::check_invoke_deferred(
            "apply_batch_edit_for_agent",
            serde_json::json!({
                "agentPermission": permission,
                "edits": crate::session_permissions::json_without_nulls(&edits)?,
                "dryRun": dry_run,
            }),
        )
        .await?;
    }
    let guard = crate::local_files::FILE_WRITE_LOCK.lock().await;
    // Move the guard into blocking work: abandoning an IPC future cannot release
    // the global lock while its filesystem transaction is still running.
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        run_batch_with_hook(edits, dry_run.unwrap_or(false), |_, _, _| Ok(()))
    })
    .await
    .map_err(|error| format!("batch_edit_task_failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let parent = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp/batch-edit-tests");
            fs::create_dir_all(&parent).unwrap();
            let root = parent.join(format!(
                "eaicoding-batch-{}-{:016x}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir(&root).unwrap();
            Self(without_verbatim_prefix(fs::canonicalize(root).unwrap()))
        }
        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
        fn write(&self, name: &str, bytes: impl AsRef<[u8]>) {
            fs::write(self.path(name), bytes).unwrap();
        }
        fn read(&self, name: &str) -> Vec<u8> {
            fs::read(self.path(name)).unwrap()
        }
        fn edit(&self, name: &str, operation: BatchOperation) -> BatchEdit {
            BatchEdit {
                path: label(&self.path(name)),
                operation,
                expected_hash: if operation == BatchOperation::Create {
                    None
                } else {
                    Some(hash(&self.read(name)))
                },
                content: None,
                replacements: None,
                destination: None,
                encoding: None,
            }
        }
        fn update(&self, name: &str, content: &str) -> BatchEdit {
            let mut edit = self.edit(name, BatchOperation::Update);
            edit.content = Some(content.into());
            edit
        }
        fn assert_no_stages(&self) {
            assert!(fs::read_dir(&self.0).unwrap().all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".eagent-batch-")));
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn run(edits: Vec<BatchEdit>, dry_run: bool) -> BatchEditResult {
        run_batch_with_hook(edits, dry_run, |_, _, _| Ok(()))
    }
    fn replacement(search: &str, replace: &str) -> BatchReplacement {
        BatchReplacement {
            search: search.into(),
            replace: replace.into(),
        }
    }

    #[test]
    fn batch_conflict_preflights_every_file_before_any_write() {
        let fixture = Fixture::new();
        fixture.write("a.txt", "original a");
        fixture.write("b.txt", "original b");
        let first = fixture.update("a.txt", "new a");
        let mut second = fixture.update("b.txt", "new b");
        second.expected_hash = Some(hash(b"stale baseline"));
        let result = run(vec![first, second], false);
        assert!(!result.success && !result.partial && !result.rolled_back);
        assert!(result.errors[0].message.starts_with("conflict:"));
        assert_eq!(fixture.read("a.txt"), b"original a");
        assert_eq!(fixture.read("b.txt"), b"original b");
        fixture.assert_no_stages();
    }

    #[test]
    fn dry_run_previews_changes_and_creates_no_staging_files() {
        let fixture = Fixture::new();
        fixture.write("a.txt", "before");
        let mut create = fixture.edit("created.txt", BatchOperation::Create);
        create.content = Some("created".into());
        let result = run(vec![fixture.update("a.txt", "after"), create], true);
        assert!(result.success && result.dry_run && !result.partial);
        assert_eq!(result.files[0].status, "planned");
        assert_eq!(result.source_changes[0].before.as_deref(), Some("before"));
        assert_eq!(result.source_changes[0].after.as_deref(), Some("after"));
        assert_eq!(fixture.read("a.txt"), b"before");
        assert!(!fixture.path("created.txt").exists());
        fixture.assert_no_stages();
    }

    #[test]
    fn gbk_crlf_and_multiple_replacements_preserve_unmodified_source() {
        let fixture = Fixture::new();
        let original = "首行\r\n甲 ＝ 1\r\n乙 ＝ 2\r\n保留尾部\r\n";
        fixture.write("source.epl", encode(original, TextEncoding::Gbk).unwrap());
        let mut edit = fixture.edit("source.epl", BatchOperation::Update);
        edit.replacements = Some(vec![
            replacement("甲 ＝ 1", "甲 ＝ 3"),
            replacement("乙 ＝ 2\n保留尾部", "乙 ＝ 4\n保留尾部"),
        ]);
        let result = run(vec![edit], false);
        assert!(result.success, "{:?}", result.errors);
        assert_eq!(result.files[0].encoding.as_deref(), Some("GBK"));
        assert_eq!(result.files[0].replacements, 2);
        let expected = "首行\r\n甲 ＝ 3\r\n乙 ＝ 4\r\n保留尾部\r\n";
        assert_eq!(
            fixture.read("source.epl"),
            encode(expected, TextEncoding::Gbk).unwrap()
        );
        assert_eq!(result.source_changes[0].before.as_deref(), Some(original));
        assert_eq!(result.source_changes[0].after.as_deref(), Some(expected));
        fixture.assert_no_stages();
    }

    #[test]
    fn replacements_match_original_simultaneously_not_previous_output() {
        let fixture = Fixture::new();
        fixture.write("source.txt", "alpha beta gamma");
        let mut edit = fixture.edit("source.txt", BatchOperation::Update);
        edit.replacements = Some(vec![
            replacement("alpha", "beta"),
            replacement("beta", "delta"),
        ]);
        assert!(run(vec![edit], false).success);
        assert_eq!(fixture.read("source.txt"), b"beta delta gamma");
    }

    #[test]
    fn ambiguous_overlapping_or_missing_replacements_leave_entire_batch_untouched() {
        let fixture = Fixture::new();
        fixture.write("first.txt", "keep");
        fixture.write("source.txt", "aaab unique word");
        for replacements in [
            vec![replacement("aa", "x")],
            vec![replacement("unique", "x"), replacement("unique word", "y")],
            vec![replacement("missing", "x")],
        ] {
            let mut edit = fixture.edit("source.txt", BatchOperation::Update);
            edit.replacements = Some(replacements);
            let result = run(vec![fixture.update("first.txt", "changed"), edit], false);
            assert!(!result.success && !result.partial);
            assert_eq!(fixture.read("first.txt"), b"keep");
            assert_eq!(fixture.read("source.txt"), b"aaab unique word");
            fixture.assert_no_stages();
        }
    }

    #[test]
    fn create_delete_move_and_utf8_bom_report_exact_changes_and_hashes() {
        let fixture = Fixture::new();
        fixture.write("delete.txt", "deleted");
        fixture.write("move.txt", "\u{feff}moved\r\nunchanged\n");
        let original_move = fixture.read("move.txt");
        let mut create = fixture.edit("created.txt", BatchOperation::Create);
        create.content = Some(String::new());
        let delete = fixture.edit("delete.txt", BatchOperation::Delete);
        let mut moved = fixture.edit("move.txt", BatchOperation::Move);
        moved.destination = Some(label(&fixture.path("destination.txt")));
        let result = run(vec![create, delete, moved], false);
        assert!(result.success, "{:?}", result.errors);
        assert_eq!(fixture.read("created.txt"), b"");
        assert!(!fixture.path("delete.txt").exists());
        assert!(!fixture.path("move.txt").exists());
        assert_eq!(fixture.read("destination.txt"), original_move);
        assert_eq!(result.files[2].destination_hash, Some(hash(&original_move)));
        assert_eq!(result.files[2].code_hash, Some(hash(&original_move)));
        assert_eq!(result.source_changes.len(), 4);
        assert!(result
            .source_changes
            .iter()
            .any(|change| change.path.ends_with("delete.txt") && change.after.is_none()));
        fixture.assert_no_stages();
    }

    #[test]
    fn move_can_patch_and_change_encoding_without_changing_original_until_commit() {
        let fixture = Fixture::new();
        fixture.write("source.txt", "原始\r\n目标\r\n");
        let mut edit = fixture.edit("source.txt", BatchOperation::Move);
        edit.destination = Some(label(&fixture.path("destination.epl")));
        edit.replacements = Some(vec![replacement("目标", "结果")]);
        edit.encoding = Some("gbk".into());
        let result = run(vec![edit], false);
        assert!(result.success, "{:?}", result.errors);
        assert!(!fixture.path("source.txt").exists());
        assert_eq!(
            fixture.read("destination.epl"),
            encode("原始\r\n结果\r\n", TextEncoding::Gbk).unwrap()
        );
    }

    #[test]
    fn duplicate_paths_aliases_and_move_destinations_are_rejected_before_writes() {
        let fixture = Fixture::new();
        fixture.write("source.txt", "before");
        for alias in [
            fixture.path("source.txt"),
            fixture.0.join(".").join("source.txt"),
        ] {
            let mut second = fixture.update("source.txt", "second");
            second.path = label(&alias);
            assert!(!run(vec![fixture.update("source.txt", "first"), second], false).success);
        }
        let mut moved = fixture.edit("source.txt", BatchOperation::Move);
        moved.destination = Some(label(&fixture.path("new.txt")));
        let mut create = fixture.edit("new.txt", BatchOperation::Create);
        create.content = Some("collision".into());
        let result = run(vec![moved, create], false);
        assert!(!result.success && result.errors[0].message.starts_with("path_conflict:"));
        assert_eq!(fixture.read("source.txt"), b"before");
        assert!(!fixture.path("new.txt").exists());
        fixture.assert_no_stages();
    }

    #[test]
    fn existing_create_or_move_target_is_never_overwritten() {
        let fixture = Fixture::new();
        fixture.write("source.txt", "source");
        fixture.write("exists.txt", "external");
        let mut create = fixture.edit("exists.txt", BatchOperation::Create);
        create.content = Some("new".into());
        assert!(!run(vec![create], false).success);
        let mut moved = fixture.edit("source.txt", BatchOperation::Move);
        moved.destination = Some(label(&fixture.path("exists.txt")));
        assert!(!run(vec![moved], false).success);
        assert_eq!(fixture.read("exists.txt"), b"external");
        assert_eq!(fixture.read("source.txt"), b"source");
    }

    #[test]
    fn lossy_encoding_and_binary_or_identity_files_fail_the_whole_plan() {
        let fixture = Fixture::new();
        fixture.write("first.txt", "keep");
        fs::create_dir(fixture.path("project")).unwrap();
        fs::create_dir(fixture.path(".eagent")).unwrap();
        for name in [
            "binary.e",
            "binary.EC",
            "info.json",
            "project/_meta.json",
            "project/.source_identity.json",
            ".eagent/private.txt",
            "binary.txt",
            "invalid.txt",
        ] {
            let bytes: &[u8] = if name == "binary.txt" {
                b"hello\0world"
            } else if name == "invalid.txt" {
                &[0xff, 0xff]
            } else {
                b"data"
            };
            fixture.write(name, bytes);
            let result = run(
                vec![
                    fixture.update("first.txt", "changed"),
                    fixture.update(name, "overwrite"),
                ],
                false,
            );
            assert!(!result.success, "{name}");
            assert_eq!(fixture.read("first.txt"), b"keep");
            assert_eq!(fixture.read(name), bytes);
        }
        let mut edit = fixture.update("first.txt", "emoji 😀");
        edit.encoding = Some("gbk".into());
        assert!(!run(vec![edit], false).success);
        assert_eq!(fixture.read("first.txt"), b"keep");
        fixture.assert_no_stages();
    }

    #[test]
    fn path_policy_rejects_relative_ads_reserved_names_missing_parents_and_directories() {
        let fixture = Fixture::new();
        for raw in [
            "relative.txt".into(),
            label(&fixture.path("text.txt:secret")),
            label(&fixture.path("CON.txt")),
            label(&fixture.path("bad.")),
            label(&fixture.path("missing/new.txt")),
            label(&fixture.0),
            label(&fixture.0.join("..").join("escape.txt")),
        ] {
            assert!(normalize_batch_edit_path(&raw).is_err(), "accepted {raw}");
        }
        #[cfg(windows)]
        for raw in [
            r"\\?\C:\temp\file.txt",
            r"\\.\C:\temp\file.txt",
            r"C:file.txt",
        ] {
            assert!(normalize_batch_edit_path(raw).is_err());
        }
    }

    #[test]
    fn commit_failure_rolls_back_updates_creates_deletes_and_moves() {
        let fixture = Fixture::new();
        fixture.write("update.txt", "before update");
        fixture.write("delete.txt", "before delete");
        fixture.write("move.txt", "before move");
        fixture.write("last.txt", "before last");
        let mut create = fixture.edit("created.txt", BatchOperation::Create);
        create.content = Some("new".into());
        let mut moved = fixture.edit("move.txt", BatchOperation::Move);
        moved.destination = Some(label(&fixture.path("destination.txt")));
        let last = fixture.path("last.txt");
        let result = run_batch_with_hook(
            vec![
                fixture.update("update.txt", "new update"),
                create,
                fixture.edit("delete.txt", BatchOperation::Delete),
                moved,
                fixture.update("last.txt", "new last"),
            ],
            false,
            |event, _, path| {
                if event == CommitEvent::BeforeCommit && path == last {
                    Err("injected commit failure".into())
                } else {
                    Ok(())
                }
            },
        );
        assert!(
            !result.success && result.rolled_back && !result.partial,
            "{:?}",
            result.errors
        );
        for (name, content) in [
            ("update.txt", "before update"),
            ("delete.txt", "before delete"),
            ("move.txt", "before move"),
            ("last.txt", "before last"),
        ] {
            assert_eq!(fixture.read(name), content.as_bytes());
        }
        assert!(!fixture.path("created.txt").exists() && !fixture.path("destination.txt").exists());
        assert!(result.source_changes.is_empty());
        fixture.assert_no_stages();
    }

    #[test]
    fn recheck_before_each_commit_preserves_a_racing_external_edit() {
        let fixture = Fixture::new();
        fixture.write("first.txt", "first");
        fixture.write("second.txt", "second");
        let second = fixture.path("second.txt");
        let result = run_batch_with_hook(
            vec![
                fixture.update("first.txt", "new first"),
                fixture.update("second.txt", "new second"),
            ],
            false,
            |event, _, path| {
                if event == CommitEvent::BeforeCommit && path == second {
                    fs::write(path, b"external edit").unwrap();
                }
                Ok(())
            },
        );
        assert!(!result.success && result.partial && !result.rolled_back);
        assert_eq!(fixture.read("first.txt"), b"first");
        assert_eq!(fixture.read("second.txt"), b"external edit");
        assert_eq!(result.files[0].status, "rolled_back");
        assert_eq!(result.files[1].current_hash, Some(hash(b"external edit")));
        fixture.assert_no_stages();
    }

    #[test]
    fn rollback_cas_refuses_to_overwrite_external_bytes_and_reports_actual_partial_state() {
        let fixture = Fixture::new();
        fixture.write("first.txt", "before");
        fixture.write("last.txt", "last");
        let first = fixture.path("first.txt");
        let last = fixture.path("last.txt");
        let result = run_batch_with_hook(
            vec![
                fixture.update("first.txt", "ours"),
                fixture.update("last.txt", "ours last"),
            ],
            false,
            |event, _, path| {
                if event == CommitEvent::BeforeCommit && path == last {
                    fs::write(&first, b"external newer").unwrap();
                    return Err("injected failure".into());
                }
                Ok(())
            },
        );
        assert!(!result.success && result.partial && !result.rolled_back);
        assert_eq!(fixture.read("first.txt"), b"external newer");
        assert_eq!(result.files[0].status, "partial");
        assert_eq!(result.files[0].current_hash, Some(hash(b"external newer")));
        assert!(result
            .errors
            .iter()
            .any(|error| error.phase == "rollback" && error.message.starts_with("conflict:")));
        assert_eq!(
            result.partial_source_changes[0].after.as_deref(),
            Some("external newer")
        );
        assert!(result.source_changes.is_empty());
        fixture.assert_no_stages();
    }

    #[test]
    fn rollback_never_overwrites_a_recreated_deleted_file_or_removes_changed_creation() {
        let fixture = Fixture::new();
        fixture.write("deleted.txt", "deleted baseline");
        fixture.write("last.txt", "last");
        let mut create = fixture.edit("created.txt", BatchOperation::Create);
        create.content = Some("created by batch".into());
        let deleted = fixture.path("deleted.txt");
        let created = fixture.path("created.txt");
        let last = fixture.path("last.txt");
        let result = run_batch_with_hook(
            vec![
                fixture.edit("deleted.txt", BatchOperation::Delete),
                create,
                fixture.update("last.txt", "changed"),
            ],
            false,
            |event, _, path| {
                if event == CommitEvent::BeforeCommit && path == last {
                    fs::write(&deleted, b"external recreated").unwrap();
                    fs::write(&created, b"external created edit").unwrap();
                    return Err("injected".into());
                }
                Ok(())
            },
        );
        assert!(!result.success && result.partial && !result.rolled_back);
        assert_eq!(fixture.read("deleted.txt"), b"external recreated");
        assert_eq!(fixture.read("created.txt"), b"external created edit");
        assert_eq!(
            result
                .errors
                .iter()
                .filter(|error| error.phase == "rollback")
                .count(),
            2
        );
        fixture.assert_no_stages();
    }

    #[test]
    fn failed_move_source_rollback_retains_destination_copy_and_reports_both_paths() {
        let fixture = Fixture::new();
        fixture.write("source.txt", "original move bytes");
        fixture.write("last.txt", "last");
        let mut moved = fixture.edit("source.txt", BatchOperation::Move);
        moved.destination = Some(label(&fixture.path("destination.txt")));
        let source = fixture.path("source.txt");
        let last = fixture.path("last.txt");
        let result = run_batch_with_hook(
            vec![moved, fixture.update("last.txt", "changed")],
            false,
            |event, _, path| {
                if event == CommitEvent::BeforeCommit && path == last {
                    fs::write(&source, b"external recreated source").unwrap();
                    return Err("injected".into());
                }
                Ok(())
            },
        );
        assert!(!result.success && result.partial);
        assert_eq!(fixture.read("source.txt"), b"external recreated source");
        assert_eq!(fixture.read("destination.txt"), b"original move bytes");
        assert_eq!(
            result.files[0].destination_hash,
            Some(hash(b"original move bytes"))
        );
        assert!(result
            .errors
            .iter()
            .any(|error| error.message.starts_with("rollback_skipped:")));
        fixture.assert_no_stages();
    }

    #[test]
    fn new_file_racing_creator_cannot_be_overwritten() {
        let fixture = Fixture::new();
        let mut create = fixture.edit("new.txt", BatchOperation::Create);
        create.content = Some("ours".into());
        let result = run_batch_with_hook(vec![create], false, |event, _, path| {
            if event == CommitEvent::BeforeCommit {
                fs::write(path, b"external creator").unwrap();
            }
            Ok(())
        });
        assert!(!result.success && result.partial);
        assert_eq!(fixture.read("new.txt"), b"external creator");
        fixture.assert_no_stages();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_leaf_and_parent_are_rejected_without_touching_the_target() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new();
        fixture.write("source.txt", "keep");
        fs::create_dir(fixture.path("real")).unwrap();
        symlink(fixture.path("source.txt"), fixture.path("link.txt")).unwrap();
        symlink(fixture.path("real"), fixture.path("linked")).unwrap();
        assert!(normalize_batch_edit_path(&label(&fixture.path("link.txt"))).is_err());
        assert!(normalize_batch_edit_path(&label(&fixture.path("linked/new.txt"))).is_err());
        assert_eq!(fixture.read("source.txt"), b"keep");
    }
}
