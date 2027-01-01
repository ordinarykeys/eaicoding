//! The worker can propose edits, but only this host can authorize and commit them.
use super::{
    checked_metadata, read_bounded, read_text, relative, resolve, ProjectError, Snapshot,
    MAX_FILE_BYTES,
};
use crate::local_files::{atomic_write_bytes_checked_with_limit, code_hash, unique_search_start};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[cfg(windows)]
fn lock(root: &Path) -> Result<std::os::windows::io::OwnedHandle, ProjectError> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
        System::Threading::CreateMutexW,
    };
    // Keep a named handle, not a file in the project. Process exit releases it even on timeout.
    let key = code_hash(root.to_string_lossy().to_lowercase().as_bytes());
    let name: Vec<u16> = format!("Global\\EAiCoding-CLI-{key}\0")
        .encode_utf16()
        .collect();
    let raw = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if raw.is_null() {
        return Err(ProjectError::Failed);
    }
    let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    if exists {
        return Err(ProjectError::Busy);
    }
    Ok(handle)
}

#[cfg(not(windows))]
fn lock(root: &Path) -> Result<std::fs::File, ProjectError> {
    let file = std::fs::File::open(root).map_err(|_| ProjectError::Failed)?;
    file.try_lock().map_err(|_| ProjectError::Busy)?;
    Ok(file)
}

pub struct Permit {
    root: PathBuf,
    manifest_hash: String,
    hashes: BTreeMap<String, String>,
    #[cfg(windows)]
    _lock: std::os::windows::io::OwnedHandle,
    #[cfg(not(windows))]
    _lock: std::fs::File,
}

fn manifest(root: &Path) -> Result<Vec<u8>, ProjectError> {
    checked_metadata(root)?;
    checked_metadata(&root.join("project"))?;
    read_bounded(&root.join("project/_meta.json"))
}

impl Permit {
    pub fn open(
        workspace: &Path,
        project: &str,
        writable: &[String],
    ) -> Result<Self, ProjectError> {
        let (_, root) = resolve(workspace, project)?;
        if !root.is_dir() || !crate::epackager::is_project(&root) {
            return Err(ProjectError::Denied);
        }
        let guard = lock(&root)?;
        checked_metadata(&root.join("info.json"))?;
        checked_metadata(&root.join("src"))?;
        let bytes = manifest(&root)?;
        let meta: Value =
            serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
                .map_err(|_| ProjectError::Invalid)?;
        let mut hashes = BTreeMap::new();
        for name in writable {
            let list = match Path::new(name).extension().and_then(|e| e.to_str()) {
                Some("txt") => "sourceFiles",
                Some("xml") => "formFiles",
                _ => return Err(ProjectError::Denied),
            };
            if !name.starts_with("src/")
                || name.contains([':', '*', '?', '\\'])
                || !meta[list].as_array().is_some_and(|files| {
                    files.iter().any(|file| {
                        file["relativePath"]
                            .as_str()
                            .is_some_and(|p| p.replace('\\', "/") == *name)
                    })
                })
            {
                return Err(ProjectError::Denied);
            }
            let (_, path) = resolve(&root, name)?;
            if !path.is_file() || relative(&root, &path)? != *name {
                return Err(ProjectError::Denied);
            }
            hashes.insert(name.clone(), String::new());
        }
        Ok(Self {
            root,
            manifest_hash: code_hash(&bytes),
            hashes,
            _lock: guard,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn load(&mut self) -> Result<Snapshot, ProjectError> {
        let snapshot = read_text(&self.root, self.root.clone(), &mut self.hashes)?;
        if self.hashes.values().any(String::is_empty) {
            return Err(ProjectError::Denied);
        }
        Ok(snapshot)
    }

    fn recheck(&self, name: &str) -> Result<(), ProjectError> {
        if code_hash(&manifest(&self.root)?) != self.manifest_hash {
            return Err(ProjectError::Conflict);
        }
        let (_, path) = resolve(&self.root, name)?;
        if path != self.root.join(name) {
            return Err(ProjectError::Denied);
        }
        Ok(())
    }

    pub fn commit(&self, edits: &[Value], changed: &mut Vec<String>) -> Result<(), ProjectError> {
        // Replay every proposal against the exact bytes observed by the worker before writing any file.
        let mut pending = BTreeMap::new();
        for edit in edits {
            let name = edit["path"].as_str().ok_or(ProjectError::Denied)?;
            let expected = self.hashes.get(name).ok_or(ProjectError::Denied)?;
            let old = edit["oldText"].as_str().ok_or(ProjectError::Denied)?;
            let new = edit["newText"].as_str().ok_or(ProjectError::Denied)?;
            if old.encode_utf16().count() > 12_000 || new.encode_utf16().count() > 12_000 {
                return Err(ProjectError::Denied);
            }
            if let std::collections::btree_map::Entry::Vacant(entry) = pending.entry(name) {
                self.recheck(name)?;
                let bytes = read_bounded(&self.root.join(name))?;
                if code_hash(&bytes) != *expected {
                    return Err(ProjectError::Conflict);
                }
                entry.insert(String::from_utf8(bytes).map_err(|_| ProjectError::Denied)?);
            }
            let text = pending.get_mut(name).ok_or(ProjectError::Failed)?;
            let body = text.trim_start_matches('\u{feff}');
            let at = text.len() - body.len()
                + unique_search_start(body, old).map_err(|_| ProjectError::Denied)?;
            text.replace_range(at..at + old.len(), new);
            if text.len() as u64 > MAX_FILE_BYTES {
                return Err(ProjectError::Denied);
            }
        }
        for (name, text) in pending {
            let expected = &self.hashes[name];
            if code_hash(text.as_bytes()) == *expected {
                continue;
            }
            self.recheck(name)?;
            atomic_write_bytes_checked_with_limit(
                &self.root.join(name),
                text.as_bytes(),
                Some(expected),
                MAX_FILE_BYTES,
                "source_too_large",
                || {
                    self.recheck(name)
                        .map_err(|_| "conflict: project changed".to_string())
                },
            )
            .map_err(|err| {
                if err.starts_with("conflict:") {
                    ProjectError::Conflict
                } else {
                    ProjectError::Failed
                }
            })?;
            changed.push(name.to_owned());
        }
        Ok(())
    }
}
