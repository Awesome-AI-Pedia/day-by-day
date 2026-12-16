//! 记事本 V1。远端只保存两份密钥密文和加密笔记，解锁密钥只在本机使用。
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use anyhow::{anyhow, ensure, Context, Result};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::{Mutex, MutexGuard};
use tauri::State;
use zeroize::Zeroizing;

// Moving a key into or out of a session only moves its pointer.
type Key = Box<Zeroizing<[u8; 32]>>;
const BAD_CONFIG: &str = "记事本密钥配置损坏或版本不兼容";
const BAD_CIPHER: &str = "笔记密文已损坏、被修改或属于其他记事本";
const LOCKED: &str = "请先解锁此记事本";
const NONCE: usize = 12;
const OVERHEAD: usize = NONCE + 16;
// RILI1. + base64url(salt || password box || recovery box || authentication box).
const SALT: usize = 16;
const PASSWORD_END: usize = SALT + 32 + OVERHEAD;
const RECOVERY_END: usize = PASSWORD_END + 32 + OVERHEAD;
const CONFIG_SIZE: usize = RECOVERY_END + OVERHEAD;

#[derive(Serialize)]
pub struct Created {
    config: String,
    recovery: String,
}

fn random(bytes: &mut [u8]) -> Result<()> {
    getrandom::fill(bytes).map_err(|_| anyhow!("无法生成安全随机数"))
}

fn new_key() -> Result<Key> {
    let mut key = Key::default();
    random(&mut key[..])?;
    Ok(key)
}

fn derive(password: &str, salt: &[u8]) -> Result<Key> {
    // V1 uses fixed RFC 9106 parameters. Remote input cannot increase memory cost.
    let params = Params::new(65536, 3, 4, Some(32)).unwrap();
    let mut memory = Zeroizing::new(vec![Block::default(); params.block_count()]);
    let mut key = Key::default();
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into_with_memory(password.as_bytes(), salt, &mut key[..], &mut memory[..])
        .map_err(|_| anyhow!("无法派生密码密钥"))?;
    Ok(key)
}

fn seal(key: &Key, msg: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    let mut nonce = [0; NONCE];
    random(&mut nonce)?;
    let ciphertext = Aes256Gcm::new((&***key).into())
        .encrypt(Nonce::from_slice(&nonce), Payload { msg, aad })
        .map_err(|_| anyhow!("无法加密数据"))?;
    let mut result = Vec::with_capacity(NONCE + ciphertext.len());
    result.extend_from_slice(&nonce);
    result.extend_from_slice(&ciphertext);
    Ok(result)
}

fn open(key: &Key, bytes: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    ensure!(bytes.len() >= OVERHEAD, BAD_CIPHER);
    let (nonce, msg) = bytes.split_at(NONCE);
    Aes256Gcm::new((&***key).into())
        .decrypt(Nonce::from_slice(nonce), Payload { msg, aad })
        .map_err(|_| anyhow!(BAD_CIPHER))
}

fn config_bytes(config: &str) -> Result<[u8; CONFIG_SIZE]> {
    let encoded = config.strip_prefix("RILI1.").context(BAD_CONFIG)?;
    let mut bytes = [0; CONFIG_SIZE];
    ensure!(
        B64.decode_slice(encoded, &mut bytes).ok() == Some(CONFIG_SIZE),
        BAD_CONFIG
    );
    Ok(bytes)
}

pub(crate) fn validate_config(config: &str) -> Result<()> {
    config_bytes(config).map(|_| ())
}

fn make_config(salt: &[u8], password: &Key, key: &Key) -> Result<Created> {
    let rescue = new_key()?;
    let mut data = salt.to_vec();
    data.extend(seal(password, &key[..], b"RILI1.password")?);
    data.extend(seal(&rescue, &key[..], b"RILI1.recovery")?);
    // Authenticate both wrappers even when only one of them is used to unlock.
    let check = seal(key, b"", &data)?;
    data.extend(check);
    Ok(Created {
        config: format!("RILI1.{}", B64.encode(data)),
        recovery: format!("RILI-{}", B64.encode(&rescue[..])),
    })
}

fn unwrap_key(config: &str, password: &str) -> Result<Key> {
    let bytes = config_bytes(config)?;
    let mut rescue = Key::default();
    let recovered = password
        .trim()
        .strip_prefix("RILI-")
        .filter(|encoded| B64.decode_slice(encoded, &mut rescue[..]).ok() == Some(32))
        .and_then(|_| {
            open(
                &rescue,
                &bytes[PASSWORD_END..RECOVERY_END],
                b"RILI1.recovery",
            )
            .ok()
        });
    let plain = Zeroizing::new(match recovered {
        Some(key) => key,
        None => open(
            &derive(password, &bytes[..SALT])?,
            &bytes[SALT..PASSWORD_END],
            b"RILI1.password",
        )
        .map_err(|_| anyhow!("主密码或恢复密钥不正确，或密钥配置已损坏"))?,
    });
    let mut key = Key::default();
    key.copy_from_slice(&plain);
    Ok(key)
}

fn note_header(config: &str) -> String {
    format!("NOTE1.{}.", B64.encode(Sha256::digest(config.as_bytes())))
}

fn encrypt_note(config: &str, key: &Key, plain: &str) -> Result<String> {
    let header = note_header(config);
    let bytes = seal(key, plain.as_bytes(), header.as_bytes())?;
    Ok(header + &B64.encode(bytes))
}

fn cipher_bytes(header: &str, cipher: &str) -> Result<Vec<u8>> {
    let data = B64
        .decode(cipher.strip_prefix(header).context(BAD_CIPHER)?)
        .map_err(|_| anyhow!(BAD_CIPHER))?;
    ensure!(data.len() >= OVERHEAD, BAD_CIPHER);
    Ok(data)
}

pub(crate) fn validate_cipher(config: &str, cipher: &str) -> Result<()> {
    validate_config(config)?;
    cipher_bytes(&note_header(config), cipher).map(|_| ())
}

#[derive(Default)]
struct Session {
    generation: u64,
    unlocked: Option<(String, Key)>,
}

#[derive(Default)]
pub struct Vault {
    session: Mutex<Session>,
    // A single expensive password derivation or system dialog at a time.
    authentication: Mutex<()>,
}

impl Vault {
    fn state(&self) -> Result<MutexGuard<'_, Session>> {
        self.session
            .lock()
            .map_err(|_| anyhow!("记事本状态异常，请重新启动心迹"))
    }

    fn lock(&self) -> Result<u64> {
        let mut session = self.state()?;
        session.unlocked = None;
        session.generation = session.generation.wrapping_add(1);
        Ok(session.generation)
    }

    fn activate(&self, generation: u64, config: &str, key: Key) -> Result<()> {
        let bytes = config_bytes(config)?;
        open(&key, &bytes[RECOVERY_END..], &bytes[..RECOVERY_END])
            .map_err(|_| anyhow!(BAD_CONFIG))?;
        let mut state = self.state()?;
        // A late Touch ID callback must never undo a subsequent lock.
        ensure!(generation == state.generation, "记事本已重新锁定");
        state.unlocked = Some((config.to_owned(), key));
        Ok(())
    }

    fn with_key<T>(&self, config: &str, f: impl FnOnce(&Key) -> Result<T>) -> Result<T> {
        let state = self.state()?;
        let (active, key) = state.unlocked.as_ref().context(LOCKED)?;
        ensure!(active == config, LOCKED);
        f(key)
    }

    fn create(&self, password: &str) -> Result<Created> {
        ensure!(
            password.trim().chars().count() >= 8,
            "主密码至少需要 8 个字符"
        );
        let generation = self.lock()?;
        let mut salt = [0; SALT];
        random(&mut salt)?;
        let key = new_key()?;
        let created = make_config(&salt, &derive(password, &salt)?, &key)?;
        self.activate(generation, &created.config, key)?;
        Ok(created)
    }

    fn unlock(&self, config: &str, password: &str) -> Result<()> {
        let generation = self.lock()?;
        self.activate(generation, config, unwrap_key(config, password)?)
    }

    fn decrypt(&self, config: &str, cipher: &str) -> Result<String> {
        self.with_key(config, |key| {
            let header = note_header(config);
            let data = cipher_bytes(&header, cipher)?;
            String::from_utf8(open(key, &data, header.as_bytes())?).context(BAD_CIPHER)
        })
    }
}

#[cfg(target_os = "macos")]
fn touch(config: &str, source: Option<&Vault>, key: &mut Key) -> Result<()> {
    use std::ffi::c_void;
    extern "C" {
        fn rili_vault_touch(
            source: *const c_void,
            fingerprint: *const u8,
            key: *mut u8,
            read_key: unsafe extern "C" fn(*const c_void, *mut u8) -> i32,
        ) -> i32;
    }
    struct Enrollment<'a> {
        vault: &'a Vault,
        config: &'a str,
    }
    unsafe extern "C" fn read_key(source: *const c_void, output: *mut u8) -> i32 {
        // Swift returns the same non-null enrollment pointer and 32-byte buffer
        // passed below. The callback runs before rili_vault_touch returns.
        let enrollment = unsafe { &*source.cast::<Enrollment>() };
        let result = enrollment.vault.with_key(enrollment.config, |key| {
            unsafe { std::ptr::copy_nonoverlapping(key.as_ptr(), output, 32) };
            Ok(())
        });
        i32::from(result.is_err())
    }
    let enrollment = source.map(|vault| Enrollment { vault, config });
    let ptr = enrollment
        .as_ref()
        .map_or(std::ptr::null(), |e| std::ptr::from_ref(e).cast());
    let fingerprint = Sha256::digest(config.as_bytes());
    // Swift reads a 32-byte fingerprint and reads or writes a 32-byte key
    // synchronously. Neither pointer is retained past this call.
    match unsafe { rili_vault_touch(ptr, fingerprint.as_ptr(), key.as_mut_ptr(), read_key) } {
        0 => Ok(()),
        1 => Err(anyhow!(
            "本机 Touch ID 不可用，请检查指纹设置或使用主密码、恢复密钥"
        )),
        2 => Err(anyhow!(
            "此记事本尚未在本机启用 Touch ID，请先用主密码或恢复密钥解锁"
        )),
        4 => Err(anyhow!(LOCKED)),
        _ => Err(anyhow!(
            "Touch ID 已取消或验证失败。若已更改指纹，请用主密码或恢复密钥解锁后重新启用"
        )),
    }
}

#[cfg(not(target_os = "macos"))]
fn touch(_: &str, _: Option<&Vault>, _: &mut Key) -> Result<()> {
    Err(anyhow!("本机不支持 Touch ID，请使用主密码或恢复密钥"))
}

async fn authenticate<T: Send + 'static>(
    app: tauri::AppHandle,
    operation: impl FnOnce(&Vault) -> Result<T> + Send + 'static,
) -> Result<T, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let vault = app.state::<Vault>();
        let _guard = vault
            .authentication
            .try_lock()
            .map_err(|_| "正在验证，请稍候")?;
        operation(&vault).map_err(|e| e.to_string())
    })
    .await
    .map_err(|_| "记事本验证任务意外中断".to_string())?
}

#[tauri::command]
pub async fn vault_create(app: tauri::AppHandle, password: String) -> Result<Created, String> {
    let password = Zeroizing::new(password);
    authenticate(app, move |v| v.create(&password)).await
}

#[tauri::command]
pub async fn vault_unlock(
    app: tauri::AppHandle,
    config: String,
    password: String,
) -> Result<(), String> {
    let password = Zeroizing::new(password);
    authenticate(app, move |v| v.unlock(&config, &password)).await
}

#[tauri::command]
pub async fn vault_enable_touch(app: tauri::AppHandle, config: String) -> Result<(), String> {
    authenticate(app, move |v| {
        v.with_key(&config, |_| Ok(()))?;
        touch(&config, Some(v), &mut Key::default())
    })
    .await
}

#[tauri::command]
pub async fn vault_touch(app: tauri::AppHandle, config: String) -> Result<(), String> {
    authenticate(app, move |v| {
        let generation = v.lock()?;
        validate_config(&config)?;
        let mut key = Key::default();
        touch(&config, None, &mut key)?;
        v.activate(generation, &config, key)
    })
    .await
}

#[tauri::command(async)]
pub fn vault_lock(state: State<Vault>) -> Result<(), String> {
    state.lock().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn vault_seal(state: State<Vault>, config: String, plain: String) -> Result<String, String> {
    let plain = Zeroizing::new(plain);
    state
        .with_key(&config, |key| encrypt_note(&config, key, &plain))
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn vault_open(state: State<Vault>, config: String, cipher: String) -> Result<String, String> {
    state.decrypt(&config, &cipher).map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) fn test_config() -> String {
    make_config(&[1; SALT], &Key::default(), &Key::default())
        .unwrap()
        .config
}

#[cfg(test)]
pub(crate) fn test_cipher(config: &str, plain: &str) -> String {
    encrypt_note(config, &Key::default(), plain).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_password_recovery_and_lock() {
        let vault = Vault::default();
        let password = "山中落雨，凌晨三点";
        assert!(vault.create("太短").is_err());
        let Created { config, recovery } = vault.create(password).unwrap();
        assert!(!config.contains(password));
        assert!(!config.contains(&recovery));
        let plain = "私密内容\n🚲";
        let cipher = vault
            .with_key(&config, |k| encrypt_note(&config, k, plain))
            .unwrap();
        assert!(!cipher.contains(plain));
        assert_ne!(
            cipher,
            vault
                .with_key(&config, |k| encrypt_note(&config, k, plain))
                .unwrap()
        );
        assert_eq!(vault.decrypt(&config, &cipher).unwrap(), plain);
        vault.lock().unwrap();
        assert!(vault.decrypt(&config, &cipher).is_err());
        assert!(vault.unlock(&config, "incorrect").is_err());
        assert!(vault.decrypt(&config, &cipher).is_err());
        vault.unlock(&config, password).unwrap();
        assert_eq!(vault.decrypt(&config, &cipher).unwrap(), plain);
        let another_device = Vault::default();
        another_device.unlock(&config, &recovery).unwrap();
        assert_eq!(another_device.decrypt(&config, &cipher).unwrap(), plain);
        let mut modified = config_bytes(&config).unwrap();
        modified[SALT] ^= 1;
        let altered = format!("RILI1.{}", B64.encode(modified));
        assert!(another_device.unlock(&altered, &recovery).is_err());
    }

    #[test]
    fn vault_rejects_truncated_modified_or_unrelated_notes() {
        let vault = Vault::default();
        let config = test_config();
        let other = test_config();
        let cipher = test_cipher(&config, "内容");
        let generation = vault.lock().unwrap();
        vault.activate(generation, &config, Key::default()).unwrap();
        validate_cipher(&config, &cipher).unwrap();
        assert!(validate_cipher(&other, &cipher).is_err());
        assert!(validate_config("RILI1.ABC").is_err());
        assert!(vault.decrypt(&other, &cipher).is_err());
        assert!(vault.decrypt(&config, "NOTE1.").is_err());
        let header = note_header(&config);
        let mut bytes = cipher_bytes(&header, &cipher).unwrap();
        bytes[NONCE] ^= 1;
        assert!(vault
            .decrypt(&config, &(header + &B64.encode(bytes)))
            .is_err());
    }

    #[test]
    fn vault_lock_cancels_pending_authentication() {
        let vault = Vault::default();
        let generation = vault.lock().unwrap();
        vault.lock().unwrap();
        assert!(vault
            .activate(generation, &test_config(), Key::default())
            .is_err());
        assert!(vault.state().unwrap().unlocked.is_none());
    }
}
