// Keep the system registration separate from the user's saved combination.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::{
    app_state::SharedState,
    error::{AppError, AppResult},
    models::{CaptureMode, TranslatorSettings},
};

const NAMES: [&str; 3] = ["截图翻译", "截图复制", "弹出窗口"];
type Bindings = [Option<Shortcut>; 3];

#[derive(Default)]
pub struct Registry {
    actual: tokio::sync::Mutex<Bindings>,
    recording_until: Mutex<Option<Instant>>,
}

fn combos(s: &TranslatorSettings) -> [&str; 3] {
    [
        if s.hotkey_enabled { &s.hotkey } else { "" },
        if s.copy_hotkey_enabled {
            &s.copy_hotkey
        } else {
            ""
        },
        if s.popup_shortcut_enabled {
            s.popup_shortcut.as_deref().unwrap_or("")
        } else {
            ""
        },
    ]
}

fn parse(index: usize, combo: &str) -> AppResult<Option<Shortcut>> {
    if combo.is_empty() {
        return Ok(None);
    }
    combo
        .parse::<Shortcut>()
        .map(Some)
        .map_err(|_| AppError::User(format!("{}的按键无法识别，请重新录制", NAMES[index])))
}

fn desired(
    old: &TranslatorSettings,
    new: &TranslatorSettings,
    actual: Bindings,
) -> AppResult<Bindings> {
    let mut next = actual;
    let previous = combos(old);
    for (i, value) in combos(new).into_iter().enumerate() {
        if previous[i] != value {
            next[i] = parse(i, value)?;
        }
    }
    for (i, key) in next.iter().enumerate() {
        if key.is_none() {
            continue;
        }
        if let Some(other) = next[..i].iter().position(|item| item == key) {
            return Err(AppError::User(format!(
                "{}与{}使用了相同的快捷键，请换一组按键",
                NAMES[other], NAMES[i]
            )));
        }
    }
    Ok(next)
}

fn register(app: &AppHandle, i: usize, key: Shortcut) -> AppResult<()> {
    app.global_shortcut()
        .on_shortcut(key, move |app, _, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            let registry = app.state::<Registry>();
            if registry
                .recording_until
                .lock()
                .unwrap()
                .is_some_and(|end| Instant::now() < end)
            {
                let _ = app.emit_to("main", "shortcut:recorded", i);
                return;
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if i == 2 {
                    let _ = crate::commands::toggle_main_window_from_popup_shortcut(&app);
                } else {
                    let mode = if i == 0 {
                        CaptureMode::Translate
                    } else {
                        CaptureMode::CopyText
                    };
                    let _ = crate::commands::toggle_capture(app.clone(), app.state(), mode).await;
                }
            });
        })
        .map_err(|_| {
            AppError::User(format!(
                "{}快捷键注册失败，请检查系统或其他应用是否占用，或换一组按键",
                NAMES[i]
            ))
        })
}

#[tauri::command]
pub fn set_shortcut_recording(registry: State<'_, Registry>, active: bool) {
    *registry.recording_until.lock().unwrap() =
        active.then(|| Instant::now() + Duration::from_secs(25));
}

#[tauri::command]
pub async fn shortcut_status(
    registry: State<'_, Registry>,
    state: State<'_, SharedState>,
) -> AppResult<Vec<String>> {
    let live = *registry.actual.lock().await;
    let settings = state.settings.read().await;
    let mut warnings = Vec::new();
    for (i, key) in combos(&settings).into_iter().enumerate() {
        if !key.is_empty() && (live[i].is_none() || parse(i, key).ok().flatten() != live[i]) {
            warnings.push(format!("{}快捷键未能注册，请重新录制或停用", NAMES[i]));
        }
    }
    if let Some(warning) = state.config_store.notice.get() {
        warnings.push(warning.clone());
    }
    Ok(warnings)
}

pub async fn start(app: &AppHandle, settings: &TranslatorSettings) {
    let registry = app.state::<Registry>();
    let mut live = registry.actual.lock().await;
    for (i, combo) in combos(settings).into_iter().enumerate() {
        if let Ok(Some(key)) = parse(i, combo) {
            if !live.contains(&Some(key)) && register(app, i, key).is_ok() {
                live[i] = Some(key);
            } else {
                tracing::warn!("{}快捷键未能注册", NAMES[i]);
            }
        }
    }
}

// Only change affected bindings. On any failure the caller restores the
// snapshot, including when the registration succeeded but the disk write failed.
fn transition(app: &AppHandle, live: &mut Bindings, target: Bindings) -> AppResult<()> {
    for i in 0..3 {
        if live[i] == target[i] {
            continue;
        }
        if let Some(key) = live[i] {
            app.global_shortcut().unregister(key).map_err(|_| {
                AppError::User(format!("无法释放{}快捷键，请重启 Glance", NAMES[i]))
            })?;
            live[i] = None;
        }
    }
    for i in 0..3 {
        if live[i] == target[i] {
            continue;
        }
        if let Some(key) = target[i] {
            register(app, i, key)?;
            live[i] = Some(key);
        }
    }
    Ok(())
}

pub async fn save(
    app: &AppHandle,
    state: &SharedState,
    settings: &TranslatorSettings,
) -> AppResult<()> {
    let registry = app.state::<Registry>();
    let mut live = registry.actual.lock().await;
    let old = state.settings.read().await.clone();
    let before = *live;
    let target = desired(&old, settings, before)?;
    let result = async {
        transition(app, &mut live, target)?;
        state.config_store.save_settings(settings).await
    }
    .await;
    if let Err(err) = result {
        transition(app, &mut live, before)
            .map_err(|_| AppError::User("无法恢复原快捷键，请重启 Glance 后重新设置".into()))?;
        return Err(err);
    }
    *state.settings.write().await = settings.clone();
    if old.github_update_notifications != settings.github_update_notifications {
        crate::updates::set_enabled(app, settings.github_update_notifications);
    }
    if old.autostart != settings.autostart {
        crate::commands::apply_autostart(app, settings.autostart);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn switches_do_not_forget_combos() {
        let mut a = TranslatorSettings::default();
        a.popup_shortcut = Some("Alt+Shift+Z".into());
        let mut off = a.clone();
        off.copy_hotkey_enabled = false;
        off.popup_shortcut_enabled = false;
        let keys = combos(&a).map(|k| k.parse().ok());
        assert!(keys.iter().all(Option::is_some));
        let reduced = desired(&a, &off, keys).unwrap();
        assert_eq!(reduced, [keys[0], None, None]);
        assert_eq!(desired(&off, &a, reduced).unwrap(), keys);
        assert_eq!(a.copy_hotkey, off.copy_hotkey);
    }
    #[test]
    fn rejects_conflicts_including_aliases_and_invalid_keys() {
        let old = TranslatorSettings {
            hotkey: "Super+Alt+S".into(),
            ..Default::default()
        };
        let live = combos(&old).map(|k| k.parse().ok());
        let mut new = old.clone();
        new.copy_hotkey = "Option+Command+S".into();
        assert!(desired(&old, &new, live).is_err());
        new.copy_hotkey = "Alt+Super+Ç".into();
        assert!(desired(&old, &new, live).is_err());
        new.copy_hotkey_enabled = false;
        assert!(desired(&old, &new, live).is_ok());
    }
}
