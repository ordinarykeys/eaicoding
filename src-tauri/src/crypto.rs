#[cfg(any(not(windows), test))]
use aes_gcm::aead::OsRng;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
#[cfg(any(not(windows), test))]
use rand::RngCore;
use sha2::{Digest, Sha256};

// Versioned values are protected by the platform backend. Windows uses
// user-scoped DPAPI; the old unversioned AES format remains decrypt-only for
// migration. Non-Windows builds retain that fallback until an OS keychain
// backend is available, so the crate remains cross-platform compilable.
const DPAPI_PREFIX: &str = "v1:dpapi:";

#[cfg(any(not(windows), test))]
fn aes_encrypt(key: &[u8; 32], plaintext: &[u8]) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("cipher init error: {e}"))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
        .map_err(|e| format!("encrypt error: {e}"))?;
    let mut combined = nonce_bytes.to_vec();
    combined.extend_from_slice(&ciphertext);
    Ok(B64.encode(combined))
}

fn aes_decrypt(key: &[u8; 32], encoded: &str) -> Result<String, String> {
    let combined = B64
        .decode(encoded)
        .map_err(|e| format!("base64 decode error: {e}"))?;
    if combined.len() < 28 {
        return Err("Invalid encrypted data: payload too short".to_string());
    }
    let (nonce_bytes, ciphertext) = combined.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("cipher init error: {e}"))?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
        .map_err(|e| format!("decrypt error: {e}"))?;
    String::from_utf8(plaintext).map_err(|e| format!("utf8 error: {e}"))
}

/// Legacy key derivation is retained only to read pre-v1 values. New values
/// on Windows never derive a key from host or account names.
fn legacy_key(passphrase: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(passphrase.as_bytes());
    hasher.update(b"eaicoding-desktop-salt-2024");
    hasher.finalize().into()
}

fn legacy_machine_seed() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "eaicoding-default".to_string());
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "default-user".to_string());
    format!("{host}-{user}")
}

#[cfg(windows)]
#[repr(C)]
struct DataBlob {
    cb_data: u32,
    pb_data: *mut u8,
}

#[cfg(windows)]
#[link(name = "Crypt32")]
extern "system" {
    fn CryptProtectData(
        data_in: *const DataBlob,
        description: *const u16,
        optional_entropy: *const DataBlob,
        reserved: *mut std::ffi::c_void,
        prompt: *const std::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
    fn CryptUnprotectData(
        data_in: *const DataBlob,
        description: *mut *mut u16,
        optional_entropy: *const DataBlob,
        reserved: *mut std::ffi::c_void,
        prompt: *const std::ffi::c_void,
        flags: u32,
        data_out: *mut DataBlob,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "Kernel32")]
extern "system" {
    fn LocalFree(memory: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
}

#[cfg(windows)]
fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let input = DataBlob {
        cb_data: plaintext.len() as u32,
        pb_data: plaintext.as_ptr() as *mut u8,
    };
    let mut output = DataBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    // CRYPTPROTECT_UI_FORBIDDEN: this command cannot display a prompt.
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0x1,
            &mut output,
        )
    };
    if ok == 0 || output.pb_data.is_null() {
        return Err("Windows DPAPI 加密失败".into());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec() };
    unsafe {
        LocalFree(output.pb_data.cast());
    }
    Ok(bytes)
}

#[cfg(windows)]
fn dpapi_decrypt(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let input = DataBlob {
        cb_data: ciphertext.len() as u32,
        pb_data: ciphertext.as_ptr() as *mut u8,
    };
    let mut output = DataBlob {
        cb_data: 0,
        pb_data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0x1,
            &mut output,
        )
    };
    if ok == 0 || output.pb_data.is_null() {
        return Err("Windows DPAPI 解密失败".into());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec() };
    unsafe {
        LocalFree(output.pb_data.cast());
    }
    Ok(bytes)
}

/// Encrypt with Windows DPAPI when available. On other platforms the legacy
/// AES backend is kept as a compatibility fallback until an OS keychain is added.
#[tauri::command]
pub fn encrypt_secret(plaintext: String) -> Result<String, String> {
    #[cfg(windows)]
    {
        return Ok(format!(
            "{DPAPI_PREFIX}{}",
            B64.encode(dpapi_encrypt(plaintext.as_bytes())?)
        ));
    }
    #[cfg(not(windows))]
    {
        aes_encrypt(&legacy_key(&legacy_machine_seed()), plaintext.as_bytes())
    }
}

/// Decrypt v1 DPAPI values first, then fall back to the unversioned legacy
/// AES format so existing credentials can be migrated by their next save.
#[tauri::command]
pub fn decrypt_secret(encrypted: String) -> Result<String, String> {
    if let Some(encoded) = encrypted.strip_prefix(DPAPI_PREFIX) {
        #[cfg(windows)]
        {
            let bytes = B64
                .decode(encoded)
                .map_err(|e| format!("base64 decode error: {e}"))?;
            return String::from_utf8(dpapi_decrypt(&bytes)?)
                .map_err(|e| format!("utf8 error: {e}"));
        }
        #[cfg(not(windows))]
        {
            let _ = encoded;
            return Err("该凭据由 Windows DPAPI 保护，无法在此平台解密".into());
        }
    }
    aes_decrypt(&legacy_key(&legacy_machine_seed()), &encrypted)
}

/// Re-encrypt a legacy secret on Windows while preserving values that already
/// use the current format. Other platforms keep their existing AES format.
pub fn migrate_secret(encrypted: String) -> Result<String, String> {
    if encrypted.is_empty() || encrypted.starts_with(DPAPI_PREFIX) {
        return Ok(encrypted);
    }
    #[cfg(windows)]
    {
        return encrypt_secret(decrypt_secret(encrypted)?);
    }
    #[cfg(not(windows))]
    {
        Ok(encrypted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_keeps_existing_api_contract() {
        let encrypted = encrypt_secret("fixture-secret".into()).unwrap();
        #[cfg(windows)]
        assert!(encrypted.starts_with(DPAPI_PREFIX));
        #[cfg(not(windows))]
        assert!(!encrypted.starts_with(DPAPI_PREFIX));
        assert_eq!(decrypt_secret(encrypted).unwrap(), "fixture-secret");
    }

    #[test]
    fn legacy_unversioned_ciphertext_remains_readable() {
        let encrypted = aes_encrypt(&legacy_key(&legacy_machine_seed()), b"legacy-secret").unwrap();
        assert!(!encrypted.starts_with(DPAPI_PREFIX));
        assert_eq!(decrypt_secret(encrypted).unwrap(), "legacy-secret");
    }

    #[test]
    fn migration_upgrades_legacy_secrets_and_is_idempotent() {
        let legacy = aes_encrypt(&legacy_key(&legacy_machine_seed()), b"legacy-secret").unwrap();
        let migrated = migrate_secret(legacy.clone()).unwrap();
        #[cfg(windows)]
        assert!(migrated.starts_with(DPAPI_PREFIX));
        #[cfg(not(windows))]
        assert_eq!(migrated, legacy);
        assert_eq!(decrypt_secret(migrated.clone()).unwrap(), "legacy-secret");
        assert_eq!(migrate_secret(migrated.clone()).unwrap(), migrated);
        assert_eq!(migrate_secret(String::new()).unwrap(), "");
    }
}
