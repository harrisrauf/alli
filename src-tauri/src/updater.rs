//! Background update checks against GitHub Releases (R29).
//!
//! The app is resident, so there is no separate updater process: shortly after
//! launch and every six hours it fetches the static `latest.json` manifest
//! attached to the latest GitHub release, verifies the minisign signature and
//! downloads the bundle in the background. Nothing restarts by itself — the UI
//! shows a "restart to update" chip only while idle, and the click hands the
//! installer off (the NSIS updater installs and relaunches the app updated).
//!
//! Privacy: the check is a plain GET for a public manifest; no identifying
//! data beyond the HTTP request itself is sent, and no content ever leaves the
//! machine through this path. While the repository is private the manifest
//! answers 404 — treated as "no update" so pre-launch builds are unaffected;
//! the feed starts working the day the repo is public.

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const UPDATE_READY_EVENT: &str = "update:ready";
const CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);
const FIRST_CHECK_DELAY: std::time::Duration = std::time::Duration::from_secs(8);

/// Payload of `update:ready`; the chip shows this version.
#[derive(Clone, serde::Serialize)]
pub struct UpdateReady {
    pub version: String,
}

/// A downloaded, signature-verified update waiting for the user's restart.
pub struct StagedUpdate {
    pub version: String,
    pub update: Update,
    pub bytes: Vec<u8>,
}

#[derive(Default)]
pub struct UpdateStore {
    staged: Mutex<Option<StagedUpdate>>,
}

impl UpdateStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn version(&self) -> Option<String> {
        self.staged
            .lock()
            .ok()
            .and_then(|staged| staged.as_ref().map(|entry| entry.version.clone()))
    }

    pub fn take(&self) -> Option<StagedUpdate> {
        self.staged.lock().ok().and_then(|mut staged| staged.take())
    }
}

/// Starts the schedule: one check shortly after launch, then every six hours.
pub fn spawn_background_checks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            check_now(&app).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// One check: fetch the manifest, verify + download the bundle, stage it and
/// tell the UI. Every failure (offline, private-repo 404, signature mismatch)
/// is silent by design — an update is a convenience, never a nag.
pub async fn check_now(app: &AppHandle) {
    if app
        .try_state::<crate::AppState>()
        .map(|state| state.update.version().is_some())
        .unwrap_or(false)
    {
        return; // already staged
    }
    let Ok(updater) = app.updater() else {
        return;
    };
    let Ok(Some(update)) = updater.check().await else {
        return;
    };
    let version = update.version.clone();
    let Ok(bytes) = update.download(|_, _| {}, || {}).await else {
        return;
    };
    let Some(state) = app.try_state::<crate::AppState>() else {
        return;
    };
    match state.update.staged.lock() {
        Ok(mut staged) => {
            *staged = Some(StagedUpdate {
                version: version.clone(),
                update,
                bytes,
            });
        }
        Err(_) => return,
    }
    #[cfg(debug_assertions)]
    eprintln!("alli: update {version} staged");
    let _ = app.emit(UPDATE_READY_EVENT, UpdateReady { version });
}
