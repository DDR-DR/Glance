//! Protects the LLM API key at rest.
//!
//! On Windows the value is protected with the DPAPI
//! (`CryptProtectData`/`CryptUnprotectData`), so it is only readable by the
//! current Windows user account. Encrypted values are stored as
//! `enc:v1:<base64>`. Values without the prefix are treated as legacy
//! plaintext and returned unchanged (they get encrypted on the next save).
//! On macOS the secret is stored in the user's login Keychain and the settings
//! file only contains the `keychain:v1` marker. Linux keeps the legacy
//! plaintext behavior until a platform secret store is added.

#[cfg(target_os = "macos")]
pub fn save_key(service: &str, value: &str) -> crate::error::AppResult<String> {
    use security_framework::passwords::{delete_generic_password, set_generic_password};
    if value.is_empty() {
        match delete_generic_password(service, "default") {
            Ok(()) => (),
            Err(e) if e.code() == -25300 => (), // errSecItemNotFound
            Err(_) => {
                return Err(crate::error::AppError::User(
                    "无法更新钥匙串，请检查访问权限".into(),
                ))
            }
        }
        return Ok(String::new());
    }
    set_generic_password(service, "default", value.as_bytes())
        .map_err(|_| crate::error::AppError::User("无法写入钥匙串，API Key 未保存".into()))?;
    Ok("keychain:v1".into())
}

#[cfg(target_os = "macos")]
pub fn load_key(service: &str, stored: &str) -> Option<String> {
    if stored != "keychain:v1" {
        return Some(stored.to_owned());
    }
    let bytes = security_framework::passwords::get_generic_password(service, "default").ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(not(target_os = "macos"))]
pub fn save_key(_service: &str, value: &str) -> crate::error::AppResult<String> {
    #[cfg(target_os = "windows")]
    if !value.is_empty() {
        if let Some(enc) = encrypt_windows(value) {
            return Ok(format!("enc:v1:{enc}"));
        }
    }
    Ok(value.to_owned())
}

#[cfg(not(target_os = "macos"))]
pub fn load_key(_service: &str, stored: &str) -> Option<String> {
    #[cfg(target_os = "windows")]
    if let Some(b64) = stored.strip_prefix("enc:v1:") {
        return decrypt_windows(b64);
    }
    Some(stored.to_owned())
}

#[cfg(target_os = "windows")]
fn encrypt_windows(plain: &str) -> Option<String> {
    use base64::Engine;
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let bytes = plain.as_bytes();
    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return None;
    }
    let data = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let encoded = base64::engine::general_purpose::STANDARD.encode(data);
    unsafe {
        let _ = LocalFree(out_blob.pbData as HLOCAL);
    }
    Some(encoded)
}

#[cfg(target_os = "windows")]
fn decrypt_windows(b64: &str) -> Option<String> {
    use base64::Engine;
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return None;
    }
    let data = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let text = String::from_utf8(data.to_vec()).ok();
    unsafe {
        let _ = LocalFree(out_blob.pbData as HLOCAL);
    }
    text
}
