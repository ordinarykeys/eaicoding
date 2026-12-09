use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs, path::{Component, Path, PathBuf}, sync::{LazyLock, Mutex}, time::Duration};
use tauri::{AppHandle, Manager};

static CACHE: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Serialize)]
pub struct SupportLibraryInspection {
    pub fne_path: String,
    pub file_sha256: String,
    pub metadata: Value,
    pub counts: Value,
    pub commands: Vec<Value>,
    pub data_types: Vec<Value>,
    pub coverage: Value,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExuiLibraryBinding {
    pub fne_path: String,
    pub file_sha256: String,
    pub guid: String,
    pub name: String,
    pub version: Value,
    pub key: String,
}

struct ProbeDirectory(PathBuf);
impl Drop for ProbeDirectory { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

fn datatype_name(value: &Value) -> String {
    match value.as_u64().unwrap_or(0) as u32 {
        0 => "无返回值".into(), 0x80000000 => "通用型".into(),
        0x80000101 => "字节型".into(), 0x80000201 => "短整数型".into(),
        0x80000301 => "整数型".into(), 0x80000401 => "长整数型".into(),
        0x80000501 => "小数型".into(), 0x80000601 => "双精度小数型".into(),
        0x80000002 => "逻辑型".into(), 0x80000003 => "日期时间型".into(),
        0x80000004 => "文本型".into(), 0x80000005 => "字节集".into(),
        0x80000006 => "子程序指针".into(), other => format!("库数据类型({other})"),
    }
}

fn enrich(metadata: &mut Value) {
    if let Some(commands) = metadata["commands"].as_array_mut() {
        for (index, command) in commands.iter_mut().enumerate() {
            command["index"] = json!(index);
            command["returnType"] = json!(datatype_name(&command["returnDataType"]));
            if let Some(parameters) = command["parameters"].as_array_mut() {
                for parameter in parameters {
                    let state = parameter["state"].as_u64().unwrap_or(0);
                    parameter["typeName"] = json!(datatype_name(&parameter["dataType"]));
                    parameter["optional"] = json!(state & 3 != 0);
                    parameter["defaultIsEmpty"] = json!(state & 2 != 0);
                    parameter["receiveVariable"] = json!(state & 4 != 0);
                    parameter["receiveVariableArray"] = json!(state & 8 != 0);
                    parameter["receiveVariableOrArray"] = json!(state & 16 != 0);
                    parameter["receiveArrayData"] = json!(state & 32 != 0);
                    parameter["receiveAllTypes"] = json!(state & 64 != 0);
                    parameter["receiveVariableOrValue"] = json!(state & 512 != 0);
                }
            }
        }
    }
    if let Some(types) = metadata["dataTypes"].as_array_mut() {
        for (index, datatype) in types.iter_mut().enumerate() {
            datatype["index"] = json!(index);
            if let Some(events) = datatype["events"].as_array_mut() {
                for event in events {
                    event["returnType"] = json!(datatype_name(&event["returnDataType"]));
                    if let Some(parameters) = event["parameters"].as_array_mut() {
                        for parameter in parameters {
                            parameter["typeName"] = json!(datatype_name(&parameter["dataType"]));
                            parameter["byRef"] = json!(parameter["state"].as_u64().unwrap_or(0) & 2 != 0);
                        }
                    }
                }
            }
        }
    }
}

fn selected(items: &Value, query: &str, limit: usize) -> (Vec<Value>, usize) {
    let matches: Vec<Value> = items.as_array().into_iter().flatten().filter(|item| {
        query.is_empty() || serde_json::to_string(item).unwrap_or_default().to_lowercase().contains(query)
    }).cloned().collect();
    let count = matches.len();
    (matches.into_iter().take(limit).collect(), count)
}

fn inspection(path: &Path, sha: String, raw: Value, query: Option<String>, max_items: Option<usize>) -> SupportLibraryInspection {
    let query = query.unwrap_or_default().trim().to_lowercase();
    let limit = max_items.unwrap_or(64).clamp(1, 4096);
    let (commands, matched_commands) = selected(&raw["commands"], &query, limit);
    let (data_types, matched_data_types) = selected(&raw["dataTypes"], &query, limit);
    let extracted_commands = raw["commands"].as_array().map_or(0, Vec::len);
    let extracted_types = raw["dataTypes"].as_array().map_or(0, Vec::len);
    let extraction_complete = raw["counts"]["commands"].as_u64() == Some(extracted_commands as u64)
        && raw["counts"]["dataTypes"].as_u64() == Some(extracted_types as u64)
        && !raw.to_string().contains("\"parametersTruncated\":true")
        && !raw.to_string().contains("\"eventsTruncated\":true")
        && !raw.to_string().contains("\"propertiesTruncated\":true");
    let truncated = !extraction_complete || commands.len() < matched_commands || data_types.len() < matched_data_types;
    let coverage = json!({"query":query,"max_items":limit,"extracted_commands":extracted_commands,
        "extracted_data_types":extracted_types,"matched_commands":matched_commands,"returned_commands":commands.len(),
        "matched_data_types":matched_data_types,"returned_data_types":data_types.len(),
        "extraction_complete":extraction_complete,"truncated":truncated,
        "constants":"count_only","method_indices":"indices refer to the complete binary command table"});
    SupportLibraryInspection { fne_path:path.to_string_lossy().into_owned(), file_sha256:sha,
        metadata:json!({"entrypoint":"GetNewInf","guid":raw["guid"],"name":raw["name"],"version":raw["version"],
            "required":raw["required"],"description":raw["description"],"dependencies":raw["dependencies"]}),
        counts:raw["counts"].clone(), commands, data_types, coverage,
        warnings: if extraction_complete {vec![]} else {vec!["元数据未完整导出，请查看 coverage 与各项截断标记".into()]},
    }
}

fn helper_path(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Ok(root) = app.path().resource_dir() { candidates.push(root.join("eagent-tools/support-library/support-library-probe.exe")); }
    #[cfg(debug_assertions)]
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/support-library/support-library-probe.exe"));
    candidates.into_iter().find(|path| path.is_file()).ok_or_else(|| "内置32位支持库元数据工具缺失".into())
}

pub async fn inspect_with_helper(helper: &Path, fne: &Path, output_root: &Path, query: Option<String>, max_items: Option<usize>) -> Result<SupportLibraryInspection, String> {
    let path = fs::canonicalize(fne).map_err(|e| format!("支持库不可访问：{e}"))?;
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("fne")) { return Err("仅支持FNE支持库".into()); }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > 128 * 1024 * 1024 { return Err("支持库超过128MB".into()); }
    let sha = format!("{:x}",Sha256::digest(&bytes));
    if let Some(raw) = CACHE.lock().map_err(|_| "metadata cache unavailable")?.get(&sha).cloned() {
        return Ok(inspection(&path,sha,raw,query,max_items));
    }
    let scratch = ProbeDirectory(output_root.join(format!("metadata-{}-{:016x}", std::process::id(), rand::random::<u64>())));
    fs::create_dir_all(&scratch.0).map_err(|e| e.to_string())?;
    let output_path = scratch.0.join("metadata.json");
    let mut command = tokio::process::Command::new(helper);
    command.args([path.as_os_str(),output_path.as_os_str(),std::ffi::OsStr::new("4096")]).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let output = tokio::time::timeout(Duration::from_secs(20),command.output()).await.map_err(|_| "支持库元数据读取超时")?.map_err(|e| format!("启动元数据工具失败：{e}"))?;
    if !output.status.success() { return Err(format!("支持库元数据工具失败：{} {}", output.status,String::from_utf8_lossy(&output.stderr))); }
    let result = fs::read(&output_path).map_err(|e| format!("元数据工具没有生成本次输出：{e}"))?;
    if result.len()>16*1024*1024 { return Err("支持库元数据超过16MB".into()); }
    let mut raw: Value = serde_json::from_slice(&result).map_err(|e| format!("支持库元数据JSON无效：{e}"))?;
    if raw["schemaVersion"] != 1 || !raw["guid"].is_string() || !raw["version"].is_object() { return Err("支持库元数据缺少身份字段".into()); }
    if format!("{:x}",Sha256::digest(fs::read(&path).map_err(|e|e.to_string())?)) != sha { return Err("读取期间支持库已变化".into()); }
    enrich(&mut raw);
    let mut cache=CACHE.lock().map_err(|_| "metadata cache unavailable")?;
    if cache.len()>=16 { cache.clear(); }
    cache.insert(sha.clone(),raw.clone());
    Ok(inspection(&path,sha,raw,query,max_items))
}

fn path_component_eq(a: Component<'_>, b: Component<'_>) -> bool {
    match (a, b) {
        (Component::Prefix(a), Component::Prefix(b)) => a.as_os_str().to_string_lossy().eq_ignore_ascii_case(&b.as_os_str().to_string_lossy()),
        (Component::RootDir, Component::RootDir) => true,
        (Component::Normal(a), Component::Normal(b)) => a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()),
        (Component::CurDir, Component::CurDir) => true,
        (Component::ParentDir, Component::ParentDir) => true,
        _ => false,
    }
}

fn relative_library_key(library_dir: &Path, fne_path: &Path) -> Result<String, String> {
    let fne_dir = fne_path.parent().ok_or("FNE has no parent directory")?;
    let base: Vec<_> = library_dir.components().collect();
    let target: Vec<_> = fne_dir.components().collect();
    let common = base.iter().zip(&target).take_while(|(a, b)| path_component_eq(**a, **b)).count();
    if common == 0 { return Err("当前易语言安装目录与内置 EXUI 库不在同一卷，无法安全创建相对库引用".into()); }
    let mut parts = vec!["..".to_string(); base.len() - common];
    parts.extend(target[common..].iter().map(|part| part.as_os_str().to_string_lossy().into_owned()));
    let stem = fne_path.file_stem().ok_or("EXUI FNE 文件名无效")?.to_string_lossy();
    parts.push(stem.into_owned());
    Ok(parts.join("\\"))
}

#[cfg(windows)]
async fn registered_easy_language_library_dir() -> Result<PathBuf, String> {
    let mut command = tokio::process::Command::new("reg.exe");
    command.args(["query", r"HKCU\Software\FlySky\E\Install", "/v", "Path", "/reg:32"]).kill_on_drop(true).creation_flags(0x08000000);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await.map_err(|_| "读取易语言安装路径超时")?.map_err(|e| format!("读取易语言安装路径失败：{e}"))?;
    if !output.status.success() { return Err(format!("未找到易语言 32 位安装路径注册表项：{}", String::from_utf8_lossy(&output.stderr).trim())); }
    let text = String::from_utf8(output.stdout.clone()).unwrap_or_else(|_| encoding_rs::GBK.decode(&output.stdout).0.into_owned());
    let mut value = None;
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        if fields.next() != Some("Path") { continue; }
        let Some(kind) = fields.next() else { continue; };
        if kind != "REG_SZ" && kind != "REG_EXPAND_SZ" { continue; }
        let marker = line.find(kind).ok_or("易语言注册表路径格式无效")? + kind.len();
        value = Some(line[marker..].trim().to_string());
        break;
    }
    let value = value.filter(|value| !value.is_empty()).ok_or("易语言注册表路径缺少 Path 值")?;
    let path = PathBuf::from(value);
    let library_dir = if path.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("lib")) { path } else { path.join("lib") };
    fs::canonicalize(&library_dir).map_err(|e| format!("易语言库目录不可访问：{}：{e}", library_dir.display()))
}

#[cfg(not(windows))]
async fn registered_easy_language_library_dir() -> Result<PathBuf, String> {
    Err("EXUI 库自动绑定目前只支持 Windows 易语言安装环境".into())
}

pub async fn prepare_exui_binding(project_root: &Path, e_root: &Path) -> Result<ExuiLibraryBinding, String> {
    if !project_root.is_dir() { return Err(format!("文本工程目录不存在：{}", project_root.display())); }
    let fne_path = fs::canonicalize(e_root.join("lib/ExuiKrnln.fne")).map_err(|e| format!("内置 EXUI++ FNE 缺失：{e}"))?;
    let bytes = fs::read(&fne_path).map_err(|e| format!("读取内置 EXUI++ FNE 失败：{e}"))?;
    let file_sha256 = format!("{:x}", Sha256::digest(&bytes));
    const BUNDLED_SHA256: &str = "c9738e78b5b9f52ec7bef0bc5a03b4f5c3face0715a4701a92688c42dacb31da";
    if file_sha256 != BUNDLED_SHA256 { return Err(format!("内置 EXUI++ FNE 哈希与已验证版本不符：{file_sha256}")); }
    let library_dir = registered_easy_language_library_dir().await?;
    let key = relative_library_key(&library_dir, &fne_path)?;
    let config_path = project_root.join("配置/支持库.config.json");
    let config_bytes = fs::read(&config_path).map_err(|e| format!("读取支持库配置失败：{}：{e}", config_path.display()))?;
    let config_bytes = config_bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&config_bytes);
    let mut libraries: Value = serde_json::from_slice(config_bytes).map_err(|e| format!("解析支持库配置失败：{e}"))?;
    let entries = libraries.as_array_mut().ok_or("支持库配置必须是数组")?;
    let matches: Vec<usize> = entries.iter().enumerate().filter_map(|(i, entry)| {
        (entry["Guid"].as_str().is_some_and(|guid| guid.trim_matches(['{', '}']).eq_ignore_ascii_case("5014D8FA6DCA40b68FA626D8186666EB"))).then_some(i)
    }).collect();
    if matches.len() != 1 { return Err(format!("支持库配置中应有且仅有一条已验证 EXUI++ GUID，实际 {} 条", matches.len())); }
    let entry = &mut entries[matches[0]];
    entry["Key"] = json!(key);
    entry["CmdCount"] = json!(1024);
    entry["Name"] = json!("EXUI++界面库20240921");
    entry["Version"] = json!({"Major":2024,"Minor":9});
    fs::write(&config_path, serde_json::to_vec_pretty(&libraries).map_err(|e| e.to_string())?).map_err(|e| format!("写入 EXUI 支持库路径失败：{e}"))?;
    Ok(ExuiLibraryBinding { fne_path: fne_path.to_string_lossy().into_owned(), file_sha256, guid: "5014D8FA6DCA40b68FA626D8186666EB".into(), name: "EXUI++界面库20240921".into(), version: json!({"major":2024,"minor":9,"build":21}), key })
}

#[tauri::command]
pub async fn inspect_support_library(app: AppHandle, fne_path: String, query: Option<String>, max_items: Option<usize>, easy_language_root: Option<String>, request_id: Option<String>) -> Result<SupportLibraryInspection,String> {
    crate::task_cancel::cancellable(request_id,async {
        let fne=PathBuf::from(&fne_path);
        let fne=if fne.is_absolute() {fne} else if let Some(root)=easy_language_root {PathBuf::from(root).join("lib").join(fne)} else {fne};
        let helper=helper_path(&app)?;
        let work=app.path().app_local_data_dir().map_err(|e|e.to_string())?.join("support-library");
        inspect_with_helper(&helper,&fne,&work,query,max_items).await
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn query_filters_before_output_budget_and_keeps_identity() {
        let mut raw=json!({"guid":"actual","version":{"major":2024},"counts":{"commands":100,"dataTypes":0},"commands":(0..100).map(|i|json!({"name":format!("command{i}")})).collect::<Vec<_>>(),"dataTypes":[]});
        enrich(&mut raw);
        let result=inspection(Path::new("actual.fne"),"sha".into(),raw,Some("command99".into()),Some(1));
        assert_eq!(result.commands.len(),1); assert_eq!(result.commands[0]["name"],"command99");
        assert_eq!(result.coverage["extraction_complete"],true); assert_eq!(result.coverage["truncated"],false);
    }
}
