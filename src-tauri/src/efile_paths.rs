use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

fn read_info(root: &Path) -> Result<Value, String> {
    let path = root.join("info.json");
    let bytes =
        fs::read(&path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map_err(|error| format!("解析 {} 失败：{error}", path.display()))
}

pub(crate) fn bind_source_path(root: &Path, source: &Path) -> Result<(), String> {
    let absolute = if source.is_absolute() {
        source.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| error.to_string())?
            .join(source)
    };
    let path = root.join("info.json");
    let mut info = read_info(root)?;
    let fields = info.as_object_mut().ok_or("工程来源信息必须是对象")?;
    fields.insert(
        "sourcePath".into(),
        serde_json::json!(absolute.to_string_lossy()),
    );
    fields.insert(
        "sourceFileName".into(),
        serde_json::json!(absolute
            .file_name()
            .ok_or("工程来源缺少文件名")?
            .to_string_lossy()),
    );
    let text = serde_json::to_string_pretty(&info).map_err(|error| error.to_string())?;
    fs::write(&path, format!("\u{feff}{text}"))
        .map_err(|error| format!("写入 {} 失败：{error}", path.display()))
}

pub(crate) fn resolve_efile_output(root: &Path, explicit: Option<&str>) -> Result<PathBuf, String> {
    if let Some(output) = explicit.filter(|value| !value.trim().is_empty()) {
        return Ok(PathBuf::from(output));
    }
    let info = read_info(root)?;
    if let Some(source) = info["sourcePath"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    {
        let source = PathBuf::from(source);
        if !source.is_absolute()
            || !source
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("e"))
        {
            return Err("工程来源路径无效，请显式指定 .e 输出路径".into());
        }
        return Ok(source);
    }
    let name = info["sourceFileName"].as_str().unwrap_or("generated.e");
    if name.is_empty()
        || name.contains(['/', '\\', ':'])
        || !Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("e"))
    {
        return Err("工程来源文件名无效，请显式指定 .e 输出路径".into());
    }
    Ok(root.join(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_output_wins_and_bound_source_is_reused() {
        let root = std::env::temp_dir().join(format!(
            "eaicoding-efile-paths-{:016x}",
            rand::random::<u64>()
        ));
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("info.json"),
            serde_json::to_vec(&json!({
                "sourceFileName": "demo.e", "sourcePath": "",
            }))
            .unwrap(),
        )
        .unwrap();
        let source = root.join("original.e");
        bind_source_path(&root, &source).unwrap();
        assert_eq!(resolve_efile_output(&root, None).unwrap(), source);
        let explicit = root.join("copy.e");
        assert_eq!(
            resolve_efile_output(&root, Some(explicit.to_str().unwrap())).unwrap(),
            explicit
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unbound_project_uses_stable_source_file_name() {
        let root = std::env::temp_dir().join(format!(
            "eaicoding-efile-name-{:016x}",
            rand::random::<u64>()
        ));
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("info.json"),
            serde_json::to_vec(&json!({
                "sourceFileName": "stable.e", "sourcePath": "",
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            resolve_efile_output(&root, None).unwrap(),
            root.join("stable.e")
        );
        fs::remove_dir_all(root).unwrap();
    }
}
