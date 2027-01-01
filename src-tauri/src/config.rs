use std::path::PathBuf;
use std::sync::Arc;

use tokio::fs;
use tokio::sync::Mutex;

use crate::error::AppResult;
use crate::models::{TextHistoryItem, TranslationHistoryItem, TranslatorSettings};

#[derive(Clone)]
pub struct ConfigStore {
    base_dir: PathBuf,
    keys: Arc<Mutex<(String, String)>>,
    pub notice: Arc<std::sync::OnceLock<String>>,
    settings_file: PathBuf,
    history_file: PathBuf,
    text_history_file: PathBuf,
    cache_file: PathBuf,
    text_history_lock: Arc<Mutex<()>>,
}

impl ConfigStore {
    pub fn new(base_dir: PathBuf) -> Self {
        let settings_file = base_dir.join("settings.json");
        let history_file = base_dir.join("history.json");
        let text_history_file = base_dir.join("text_history.json");
        let cache_file = base_dir.join("translate_cache.json");
        Self {
            base_dir,
            keys: Default::default(),
            notice: Default::default(),
            settings_file,
            history_file,
            text_history_file,
            cache_file,
            text_history_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn translate_cache_path(&self) -> PathBuf {
        self.cache_file.clone()
    }

    pub async fn ensure(&self) -> AppResult<()> {
        fs::create_dir_all(&self.base_dir).await?;
        if !fs::try_exists(&self.settings_file).await? {
            self.write_settings(&TranslatorSettings::default())?;
        }
        if fs::metadata(&self.history_file).await.is_err() {
            fs::write(&self.history_file, b"[]").await?;
        }
        if fs::metadata(&self.text_history_file).await.is_err() {
            fs::write(&self.text_history_file, b"[]").await?;
        }
        Ok(())
    }

    fn key_service(&self) -> String {
        let id = self
            .base_dir
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("com.harukaon.glance");
        format!("{id}.llm-api-key")
    }

    fn write_settings(&self, settings: &TranslatorSettings) -> AppResult<()> {
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new_in(&self.base_dir)?;
        file.write_all(&serde_json::to_vec_pretty(settings)?)?;
        file.as_file().sync_all()?;
        file.persist(&self.settings_file).map_err(|err| err.error)?;
        Ok(())
    }

    pub async fn load_settings(&self) -> AppResult<TranslatorSettings> {
        self.ensure().await?;
        let bytes = fs::read(&self.settings_file).await?;
        let mut settings: TranslatorSettings = match serde_json::from_slice(&bytes) {
            Ok(s) => s,
            Err(_) => {
                let backup = format!("settings-unreadable-{}.json", uuid::Uuid::new_v4());
                fs::rename(&self.settings_file, self.base_dir.join(&backup)).await?;
                self.notice
                    .set(format!(
                        "原设置格式错误，已保留在 {backup}，当前使用默认设置。"
                    ))
                    .ok();
                let defaults = TranslatorSettings::default();
                self.write_settings(&defaults)?;
                return Ok(defaults);
            }
        };
        // Known recordings produced by the old Mac Option-key recorder.
        #[cfg(target_os = "macos")]
        for combo in [&mut settings.hotkey, &mut settings.copy_hotkey]
            .into_iter()
            .chain(settings.popup_shortcut.iter_mut())
        {
            match combo.as_str() {
                "Alt+Super+Ç" => *combo = "Command+Option+C".into(),
                "Alt+Super+SS" => *combo = "Command+Option+S".into(),
                _ => {}
            }
        }
        let stored = settings.llm_config.api_key.clone();
        let key = crate::secure::load_key(&self.key_service(), &stored);
        if key.is_none() {
            self.notice
                .set("未能读取保存的 API Key。已保留原凭据，请检查钥匙串授权。".into())
                .ok();
        }
        settings.llm_config.api_key = key.unwrap_or_default();
        let legacy =
            !stored.is_empty() && !stored.starts_with("enc:v1:") && stored != "keychain:v1";
        *self.keys.lock().await = (
            if legacy {
                String::new()
            } else {
                settings.llm_config.api_key.clone()
            },
            stored,
        );
        if legacy && self.save_settings(&settings).await.is_err() {
            self.notice
                .set("无法迁移 API Key，已保留原配置。".into())
                .ok();
        }
        Ok(settings)
    }

    pub async fn save_settings(&self, settings: &TranslatorSettings) -> AppResult<()> {
        let mut keys = self.keys.lock().await;
        let mut stored = settings.clone();
        // Unrelated edits must never clear an inaccessible Keychain entry.
        let key = &settings.llm_config.api_key;
        if *key != keys.0 {
            let marker = crate::secure::save_key(&self.key_service(), key)?;
            *keys = (key.clone(), marker);
        }
        stored.llm_config.api_key.clone_from(&keys.1);
        self.write_settings(&stored)
    }

    pub async fn load_history(&self) -> AppResult<Vec<TranslationHistoryItem>> {
        self.ensure().await?;
        let bytes = fs::read(&self.history_file).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub async fn save_history(&self, history: &[TranslationHistoryItem]) -> AppResult<()> {
        self.ensure().await?;
        let bytes = serde_json::to_vec_pretty(history)?;
        fs::write(&self.history_file, bytes).await?;
        Ok(())
    }

    pub async fn load_text_history(&self) -> AppResult<Vec<TextHistoryItem>> {
        let _guard = self.text_history_lock.lock().await;
        self.load_text_history_unlocked().await
    }

    pub async fn append_text_history(&self, item: TextHistoryItem, limit: usize) -> AppResult<()> {
        let _guard = self.text_history_lock.lock().await;
        let mut history = self.load_text_history_unlocked().await?;
        history.push(item);
        let overflow = history.len().saturating_sub(limit);
        if overflow > 0 {
            history.drain(..overflow);
        }
        self.write_text_history_unlocked(&history).await
    }

    pub async fn clear_text_history(&self) -> AppResult<()> {
        let _guard = self.text_history_lock.lock().await;
        self.write_text_history_unlocked(&[]).await
    }

    async fn load_text_history_unlocked(&self) -> AppResult<Vec<TextHistoryItem>> {
        self.ensure().await?;
        let bytes = fs::read(&self.text_history_file).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    async fn write_text_history_unlocked(&self, history: &[TextHistoryItem]) -> AppResult<()> {
        self.ensure().await?;
        let bytes = serde_json::to_vec_pretty(history)?;
        fs::write(&self.text_history_file, bytes).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use chrono::Utc;

    use super::*;
    use crate::models::TextSourceSide;

    fn history_item(source: impl Into<String>) -> TextHistoryItem {
        let source = source.into();
        TextHistoryItem {
            id: source.clone(),
            created_at: Utc::now(),
            from_lang: "en".to_string(),
            to_lang: "zh-CHS".to_string(),
            engine: "bing".to_string(),
            source,
            translated: "译文".to_string(),
            source_side: TextSourceSide::Left,
        }
    }

    fn test_store(name: &str) -> ConfigStore {
        let dir = std::env::temp_dir().join(format!("glance-{name}-{}", uuid::Uuid::new_v4()));
        ConfigStore::new(dir)
    }

    #[tokio::test]
    async fn text_history_limit_keeps_newest_entries() {
        let store = test_store("history-limit");
        store
            .append_text_history(history_item("one"), 2)
            .await
            .unwrap();
        store
            .append_text_history(history_item("two"), 2)
            .await
            .unwrap();
        store
            .append_text_history(history_item("three"), 2)
            .await
            .unwrap();

        let history = store.load_text_history().await.unwrap();
        let sources: Vec<_> = history.iter().map(|item| item.source.as_str()).collect();
        assert_eq!(sources, ["two", "three"]);
        let _ = tokio::fs::remove_dir_all(&store.base_dir).await;
    }

    #[tokio::test]
    async fn concurrent_text_history_appends_do_not_lose_entries() {
        let store = Arc::new(test_store("history-concurrency"));
        let mut tasks = Vec::new();
        for index in 0..20 {
            let store = store.clone();
            tasks.push(tokio::spawn(async move {
                store
                    .append_text_history(history_item(index.to_string()), 100)
                    .await
                    .unwrap();
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }

        let history = store.load_text_history().await.unwrap();
        let ids: HashSet<_> = history.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(history.len(), 20);
        assert_eq!(ids.len(), 20);
        let _ = tokio::fs::remove_dir_all(&store.base_dir).await;
    }
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;
    #[tokio::test]
    async fn missing_fields_keep_bindings_and_switches_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(tmp.path().to_path_buf());
        fs::write(&store.settings_file,r#"{"fromLang":"ru","hotkey":"Command+Option+K","copyHotkey":"Alt+Super+Ç","pinOnTop":true}"#).await.unwrap();
        let mut settings = store.load_settings().await.unwrap();
        assert_eq!(settings.from_lang, "ru");
        assert!(settings.pin_on_top && settings.hotkey_enabled && settings.copy_hotkey_enabled);
        #[cfg(target_os = "macos")]
        assert_eq!(settings.copy_hotkey, "Command+Option+C");
        assert!(settings.github_update_notifications);
        settings.github_update_notifications = false;
        settings.hotkey_enabled = false;
        store.save_settings(&settings).await.unwrap();
        let read = store.load_settings().await.unwrap();
        assert_eq!(read.hotkey, "Command+Option+K");
        assert!(!read.hotkey_enabled);
        assert!(!read.github_update_notifications);
        assert!(read.copy_hotkey_enabled);
        assert!(store.notice.get().is_none());
    }
    #[tokio::test]
    async fn unreadable_config_is_preserved() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(tmp.path().to_path_buf());
        fs::write(&store.settings_file, b"broken").await.unwrap();
        store.load_settings().await.unwrap();
        assert!(store.notice.get().is_some());
        assert!(std::fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .any(|e| std::fs::read(e.path()).unwrap() == b"broken"));
    }
}
