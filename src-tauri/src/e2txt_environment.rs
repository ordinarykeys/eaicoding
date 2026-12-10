use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

static PREPARE: Mutex<()> = Mutex::new(());

fn u32_at(bytes: &[u8], offset: usize) -> Result<usize, String> {
    let value = bytes
        .get(offset..offset + 4)
        .ok_or("e2txt PE 表超出文件范围")?;
    Ok(u32::from_le_bytes(value.try_into().unwrap()) as usize)
}

// Redirect only the registry import in a cached copy. The shipped executable stays intact.
fn bind_registry_import(mut bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.get(..2) != Some(b"MZ") {
        return Err("e2txt 不是有效的 PE 文件".into());
    }
    let pe = u32_at(&bytes, 0x3c)?;
    if bytes.get(pe..pe + 6) != Some(b"PE\0\0\x4c\x01") {
        return Err("e2txt 绑定只支持随包 x86 工具".into());
    }
    let section_count = u16::from_le_bytes(
        bytes
            .get(pe + 6..pe + 8)
            .ok_or("缺少 PE 节数")?
            .try_into()
            .unwrap(),
    ) as usize;
    let optional_size = u16::from_le_bytes(
        bytes
            .get(pe + 20..pe + 22)
            .ok_or("缺少 PE 头大小")?
            .try_into()
            .unwrap(),
    ) as usize;
    let optional = pe + 24;
    let rva_offset = |rva: usize| -> Result<usize, String> {
        for index in 0..section_count {
            let section = optional + optional_size + index * 40;
            let start = u32_at(&bytes, section + 12)?;
            let size = u32_at(&bytes, section + 16)?;
            if rva >= start && rva - start < size {
                return Ok(u32_at(&bytes, section + 20)? + rva - start);
            }
        }
        Err("e2txt 导入地址不在有效 PE 节中".into())
    };
    let table = rva_offset(u32_at(&bytes, optional + 104)?)?;
    for index in 0..256 {
        let name_rva = u32_at(&bytes, table + index * 20 + 12)?;
        if name_rva == 0 {
            break;
        }
        let name = rva_offset(name_rva)?;
        if bytes
            .get(name..name + 13)
            .is_some_and(|name| name.eq_ignore_ascii_case(b"ADVAPI32.dll\0"))
        {
            bytes[name..name + 13].copy_from_slice(b"e2txtreg.dll\0");
            return Ok(bytes);
        }
    }
    Err("e2txt 缺少预期的注册表导入，拒绝使用本机 IDE 环境回退".into())
}

pub(crate) fn prepare(e2txt: &Path, cache: &Path) -> Result<PathBuf, String> {
    let _guard = PREPARE.lock().map_err(|error| error.to_string())?;
    let source = fs::read(e2txt).map_err(|error| error.to_string())?;
    let shim = fs::read(e2txt.with_file_name("e2txtreg.dll"))
        .map_err(|error| format!("内置回编环境绑定组件缺失：{error}"))?;
    let mut identity = Sha256::new();
    identity.update(&source);
    identity.update(&shim);
    let directory = cache.join(format!("{:x}", identity.finalize()));
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let exe = directory.join("e2txt.exe");
    let patched = bind_registry_import(source)?;
    if fs::read(&exe).ok().as_ref() != Some(&patched) {
        fs::write(&exe, &patched).map_err(|error| error.to_string())?;
    }
    let dll = directory.join("e2txtreg.dll");
    if fs::read(&dll).ok().as_ref() != Some(&shim) {
        fs::write(dll, shim).map_err(|error| error.to_string())?;
    }
    Ok(exe)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changes_only_the_registry_import_of_the_shipped_converter() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/eagent-tools/e2txt/e2txt.exe");
        let original = fs::read(path).unwrap();
        let patched = bind_registry_import(original.clone()).unwrap();
        assert_eq!(patched.len(), original.len());
        let differences = original
            .iter()
            .zip(&patched)
            .filter(|(a, b)| a != b)
            .count();
        assert!(differences > 0 && differences <= 8);
        assert!(patched.windows(13).any(|name| name == b"e2txtreg.dll\0"));
        assert!(bind_registry_import(b"invalid".to_vec()).is_err());
    }
}
