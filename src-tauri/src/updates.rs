//! Check only the owner's public, stable GitHub Releases. No install or asset
//! execution is performed. The tray runs independently of hidden webview timers.
use std::{future::Future, sync::Mutex, time::Duration};
use tauri::{menu::MenuItem, AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::watch;

use crate::{
    app_state::SharedState,
    error::{AppError, AppResult},
    models::UpdateInfo,
};

const RELEASE_API: &str = "https://api.github.com/repos/DDR-DR/Glance/releases/latest";
const RELEASE_PAGE_URL: &str = "https://github.com/DDR-DR/Glance/releases";
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const UPDATE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
const UPDATE_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
/// 分段读超时：整体 20s 是兜底，代理半死不活时靠它早点放弃，别让连接挂着不放。
const UPDATE_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const UPDATE_NOTES_LIMIT: usize = 600;
const UPDATE_TAG_MAX_LEN: usize = 64;

// 兼容 v 前缀和旧的两段版本号。URL 始终由应用固定，发布说明只作为纯文本。
fn normalize_release_tag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let body = trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed);
    if body.len() > UPDATE_TAG_MAX_LEN {
        return None;
    }
    let mut tag = body.to_owned();
    let head = body.split(['-', '+']).next()?;
    if head.matches('.').count() == 1 {
        tag.insert_str(head.len(), ".0");
    }
    semver::Version::parse(&tag).ok()?;
    Some(tag)
}

/// 用系统默认浏览器打开本仓库的发布页。不收任何参数：要打开的是编译期常量，
/// 前端与 API 响应都改不了它。
#[tauri::command]
pub fn open_release_page() -> AppResult<()> {
    open_in_browser(RELEASE_PAGE_URL)
        .map_err(|err| AppError::Api(format!("failed to open the release page: {err}")))
}

/// 打开一个 URL。三个平台都不经过 shell：Windows 上原先那套 `cmd /C start "" <url>`
/// 的引号是 cmd 自己的规则，Rust 的参数转义是按 MSVC argv 做的，两套对不上——
/// 不含空格的参数 Rust 根本不加引号，`&` `|` `>` `%VAR%` 会被 cmd 当断句和展开；
/// 带引号的参数里再塞一个 `"` 还能把引号状态翻回来。走 rundll32 的
/// FileProtocolHandler 是同一个「按默认程序打开」入口，但没有 shell 解析器这一步。
fn open_in_browser(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .map(|_| ())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
    }
}

pub struct Monitor {
    enabled: watch::Sender<bool>,
    latest: Mutex<Option<UpdateInfo>>,
    item: MenuItem<tauri::Wry>,
    checking: tokio::sync::Mutex<()>,
}

pub fn start(app: &AppHandle, item: MenuItem<tauri::Wry>, enabled: bool) {
    let (tx, rx) = watch::channel(enabled);
    app.manage(Monitor {
        enabled: tx,
        latest: Default::default(),
        item,
        checking: Default::default(),
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        watch_releases(rx, || check(&app, true)).await;
    });
}

async fn watch_releases<F, R>(mut enabled: watch::Receiver<bool>, mut run: impl FnMut() -> F)
where
    F: Future<Output = R>,
{
    loop {
        let active = *enabled.borrow_and_update();
        if !active {
            if enabled.changed().await.is_err() {
                break;
            }
            continue;
        }
        // 关闭提醒时立即取消尚在进行的自动请求或计时，手动检查不受影响。
        tokio::select! {
            biased;
            changed = enabled.changed() => {
                if changed.is_err() { break; }
            }
            _ = async {
                let _ = run().await;
                tokio::time::sleep(CHECK_INTERVAL).await;
            } => {}
        }
    }
}

pub fn set_enabled(app: &AppHandle, enabled: bool) {
    let Some(monitor) = app.try_state::<Monitor>() else {
        return;
    };
    monitor.enabled.send_replace(enabled);
    if !enabled {
        *monitor.latest.lock().unwrap() = None;
        let _ = monitor.item.set_text("查看 GitHub 发布页");
    }
}

#[tauri::command]
pub fn cached_update(monitor: State<'_, Monitor>) -> Option<UpdateInfo> {
    monitor.latest.lock().unwrap().clone()
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> AppResult<Option<UpdateInfo>> {
    check(&app, false).await
}

async fn check(app: &AppHandle, automatic: bool) -> AppResult<Option<UpdateInfo>> {
    let monitor = app.state::<Monitor>();
    let _guard = monitor.checking.lock().await;
    let info = fetch(app).await?;
    if automatic && !*monitor.enabled.borrow() {
        return Ok(None);
    }
    let available = info
        .as_ref()
        .filter(|i| is_upgrade(&i.latest, &i.current))
        .cloned();
    *monitor.latest.lock().unwrap() = available.clone();
    let label = available
        .as_ref()
        .map(|i| format!("下载 Glance v{}", i.latest))
        .unwrap_or_else(|| "查看 GitHub 发布页".into());
    let _ = monitor.item.set_text(label);
    if automatic {
        let _ = app.emit_to("main", "updates:checked", &info);
        if let Some(release) = &available {
            notify_once(app, &monitor, release).await;
        }
    }
    Ok(info)
}

async fn notify_once(app: &AppHandle, monitor: &Monitor, release: &UpdateInfo) {
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let marker = dir.join("last-notified-release.txt");
    let previous = tokio::fs::read_to_string(&marker).await.unwrap_or_default();
    if !should_notify(&release.latest, &previous) || !*monitor.enabled.borrow() {
        return;
    }
    let result = app
        .notification()
        .builder()
        .title(format!("Glance v{} 可更新", release.latest))
        .body("DDR-DR/Glance 已发布新版本，请从 Glance 菜单或通用设置打开下载页。")
        .show();
    if result.is_ok() {
        let _ = tokio::fs::write(marker, &release.latest).await;
    }
}

fn should_notify(latest: &str, previous: &str) -> bool {
    let previous = previous.trim();
    semver::Version::parse(previous).is_err() || is_upgrade(latest, previous)
}

fn is_upgrade(latest: &str, current: &str) -> bool {
    let (Ok(latest), Ok(current)) = (
        semver::Version::parse(latest),
        semver::Version::parse(current),
    ) else {
        return false;
    };
    latest.pre.is_empty() && latest.cmp_precedence(&current).is_gt()
}

fn parse_release(payload: &serde_json::Value, current: String) -> AppResult<Option<UpdateInfo>> {
    if payload["draft"] == true || payload["prerelease"] == true {
        return Ok(None);
    }
    let invalid = || AppError::User("GitHub 发布版本号无效".into());
    let latest = payload["tag_name"]
        .as_str()
        .and_then(normalize_release_tag)
        .ok_or_else(invalid)?;
    let parsed = semver::Version::parse(&latest).map_err(|_| invalid())?;
    if !parsed.pre.is_empty() {
        return Ok(None);
    }
    Ok(Some(UpdateInfo {
        current,
        latest,
        notes: payload["body"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(UPDATE_NOTES_LIMIT)
            .collect(),
        published_at: payload["published_at"].as_str().unwrap_or("").to_owned(),
    }))
}

async fn fetch(app: &AppHandle) -> AppResult<Option<UpdateInfo>> {
    let state = app.state::<SharedState>();
    let proxy_url = {
        let settings = state.settings.read().await;
        match settings.proxy_mode {
            crate::models::ProxyMode::None => None,
            crate::models::ProxyMode::System => crate::builtin_translate::system_proxy_url(),
            crate::models::ProxyMode::Custom => Some(
                crate::builtin_translate::normalize_proxy(&settings.custom_proxy)
                    .ok_or_else(|| AppError::User("请检查自定义代理地址".into()))?,
            ),
        }
    };
    let mut builder = reqwest::Client::builder()
        .connect_timeout(UPDATE_CONNECT_TIMEOUT)
        .timeout(UPDATE_CHECK_TIMEOUT)
        .read_timeout(UPDATE_READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    builder = if let Some(url) = proxy_url {
        builder.proxy(reqwest::Proxy::all(url).map_err(|_| AppError::User("代理地址无效".into()))?)
    } else {
        builder.no_proxy()
    };
    let client = builder
        .build()
        .map_err(|_| AppError::User("无法初始化 GitHub 连接".into()))?;
    let response = client
        .get(RELEASE_API)
        .header("User-Agent", "Glance")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| AppError::User("无法连接 GitHub，请检查网络或代理".into()))?;
    match response.status().as_u16() {
        200 => {}
        404 => return Ok(None),
        403 | 429 => return Err(AppError::User("GitHub 请求受限，请稍后重试".into())),
        status => return Err(AppError::User(format!("GitHub 检查失败（HTTP {status}）"))),
    }
    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|_| AppError::User("无法读取 GitHub 发布信息".into()))?;
    parse_release(&payload, app.package_info().version.to_string())
}

#[cfg(test)]
mod update_tag_tests {
    use super::normalize_release_tag;

    #[test]
    fn accepts_ordinary_tag_shapes() {
        assert_eq!(normalize_release_tag("v0.2.30").as_deref(), Some("0.2.30"));
        assert_eq!(normalize_release_tag("0.2.30").as_deref(), Some("0.2.30"));
        assert_eq!(
            normalize_release_tag("  v0.2.30  ").as_deref(),
            Some("0.2.30")
        );
        assert_eq!(
            normalize_release_tag("v0.2.31-beta.2").as_deref(),
            Some("0.2.31-beta.2")
        );
        assert_eq!(
            normalize_release_tag("v1.0.0-alpha+001").as_deref(),
            Some("1.0.0-alpha+001")
        );
        // 两段号历史上出现过，别当解析失败。
        assert_eq!(normalize_release_tag("v0.2").as_deref(), Some("0.2.0"));
    }

    #[test]
    fn rejects_shell_and_url_metacharacters() {
        // 这一组是「前缀校验拦不住」的形状：都长得像 tag，但带元字符。
        for bad in [
            "v0.2.31&echo.pwned",
            "v0.2.31|calc",
            "v0.2.31>out.txt",
            "v0.2.31^&x",
            "v0.2.31%USERPROFILE%",
            "v0.2.31\" & start cmd",
            "v0.2.31 /c calc",
            "v0.2.31`id`",
            "v0.2.31\nrc.2",
            "https://evil.example/x",
            "../../etc/passwd",
        ] {
            assert_eq!(normalize_release_tag(bad), None, "不该放行 {:?}", bad);
        }
    }

    #[test]
    fn rejects_malformed_tags() {
        for bad in [
            "",
            "   ",
            "v",
            "v.",
            "v..",
            "0..2",
            "0.2.",
            "0.2.x",
            "0.2.31-",
            "0.2.31+",
            "nightly",
            "0.2.31!",
            "0.2.31_beta",
            "9".repeat(80).as_str(),
        ] {
            assert_eq!(normalize_release_tag(bad), None, "should reject {:?}", bad);
        }
    }
}

#[cfg(test)]
mod release_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn updates_only_come_from_the_owner() {
        assert_eq!(
            RELEASE_API,
            "https://api.github.com/repos/DDR-DR/Glance/releases/latest"
        );
        assert_eq!(
            RELEASE_PAGE_URL,
            "https://github.com/DDR-DR/Glance/releases"
        );
    }
    #[test]
    fn only_newer_stable_releases_trigger_an_alert() {
        assert!(is_upgrade("0.2.38", "0.2.37"));
        assert!(!is_upgrade("0.2.37+build.3", "0.2.37"));
        assert!(!is_upgrade("0.2.36", "0.2.37"));
        assert!(!is_upgrade("0.2.38-beta.1", "0.2.37"));
        for bad in [
            json!({"tag_name":"v1.0.0","draft":true}),
            json!({"tag_name":"v2.0.0","prerelease":true}),
            json!({"tag_name":"v3.0.0-alpha"}),
        ] {
            assert!(parse_release(&bad, "0.2.37".into()).unwrap().is_none());
        }
    }
    #[test]
    fn alerts_do_not_repeat_after_restart_or_republishing() {
        assert!(should_notify("0.2.38", ""));
        assert!(should_notify("0.2.39", "0.2.38"));
        assert!(!should_notify("0.2.38", "0.2.38\n"));
        assert!(!should_notify("0.2.38+rebuild", "0.2.38"));
        assert!(!should_notify("0.2.38", "0.2.39"));
    }

    #[tokio::test]
    async fn automatic_checks_stop_and_restart_with_the_preference() {
        use tokio::{sync::mpsc, time::timeout};
        let (enabled, rx) = watch::channel(false);
        let (started, mut calls) = mpsc::unbounded_channel();
        let worker = tokio::spawn(watch_releases(rx, move || {
            started.send(()).unwrap();
            std::future::pending::<()>()
        }));
        tokio::task::yield_now().await;
        assert!(calls.try_recv().is_err());
        for _ in 0..2 {
            enabled.send(true).unwrap();
            assert_eq!(
                timeout(Duration::from_secs(1), calls.recv()).await.unwrap(),
                Some(())
            );
            enabled.send(false).unwrap();
            tokio::task::yield_now().await;
            assert!(calls.try_recv().is_err());
        }
        drop(enabled);
        timeout(Duration::from_secs(1), worker)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn notes_are_bounded_and_remote_urls_are_not_forwarded() {
        let sample = json!({"tag_name":"v0.2.38","body":"更新".repeat(400),"html_url":"https://example.org/"});
        let info = parse_release(&sample, "0.2.37".into()).unwrap().unwrap();
        assert_eq!(info.latest, "0.2.38");
        assert_eq!(info.notes.chars().count(), 600);
        assert!(!serde_json::to_string(&info)
            .unwrap()
            .contains("example.org"));
    }
}
