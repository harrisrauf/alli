//! Launch at sign in (R2). Alli owns both the intent (the `app.autostart`
//! setting, on by default) and the real OS state (the HKCU Run entry written by
//! tauri-plugin-autostart). The two drift whenever the entry disappears
//! outside Alli: an uninstall or registry cleanup, a reinstall to another
//! path, or the user turning it off in Task Manager. The previous one-shot
//! `app.autostart_initialized` flag could never recover from that, so every
//! release launch now reconciles intent and state instead.

use crate::db::Database;
use serde::Serialize;
use tauri_plugin_autostart::ManagerExt;

/// The persisted user intent; an absent value means enabled (first-run
/// default, R2). Only Settings writes it.
pub const SETTING_KEY: &str = "app.autostart";

const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
const STARTUP_APPROVED_KEY: &str =
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

/// What a launch must do about the startup entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Plan {
    Keep,
    Enable,
    Disable,
}

/// Reconciliation policy, kept pure so it is testable without the OS.
/// `entry_current` means the Run entry exists and points at this binary; if
/// so, a live Task Manager block is the user's explicit choice and is left
/// alone (Settings shows it instead of fighting it).
fn plan(setting_on: bool, entry_current: bool) -> Plan {
    match (setting_on, entry_current) {
        (true, false) => Plan::Enable, // missing or stale entry: (re)register
        (true, true) => Plan::Keep,
        (false, true) => Plan::Disable,
        (false, false) => Plan::Keep,
    }
}

/// The state the Settings row renders.
#[derive(Clone, Serialize)]
pub struct Status {
    /// False in dev builds, which never touch the login entry.
    pub supported: bool,
    /// The stored user intent.
    pub enabled: bool,
    /// The Run entry exists and points at this build's binary.
    pub registered: bool,
    /// Windows has the entry off (Task Manager or Startup settings).
    pub blocked: bool,
}

fn setting_enabled(db: &Database) -> bool {
    db.get_setting(SETTING_KEY)
        .ok()
        .flatten()
        .map(|value| value != "false")
        .unwrap_or(true)
}

/// The expected Run value, exactly as tauri-plugin-autostart writes it:
/// `"<exe> <args>"`. A mismatch means a stale entry (moved install) that must
/// be rewritten before Windows would launch the wrong binary.
fn expected_command() -> String {
    let exe = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    format!("{exe} --autostart")
}

fn entry_current(app: &tauri::AppHandle) -> bool {
    windows_registry::CURRENT_USER
        .open(RUN_KEY)
        .and_then(|key| key.get_string(app.package_info().name.clone()))
        .map(|value| value == expected_command())
        .unwrap_or(false)
}

fn task_manager_blocked(app: &tauri::AppHandle) -> bool {
    windows_registry::CURRENT_USER
        .open(STARTUP_APPROVED_KEY)
        .and_then(|key| key.get_value(app.package_info().name.clone()))
        .map(|value| last_eight_nonzero(value.as_ref()))
        .unwrap_or(false)
}

/// Windows writes twelve bytes per entry; a nonzero tail is the disable
/// timestamp left by Task Manager or Startup settings. Reads shorter than
/// twelve bytes are treated as unblocked, matching the plugin's own check.
fn last_eight_nonzero(bytes: &[u8]) -> bool {
    if bytes.len() < 12 {
        return false;
    }
    bytes[bytes.len() - 8..].iter().any(|byte| *byte != 0)
}

pub fn status(app: &tauri::AppHandle, db: &Database) -> Status {
    if cfg!(debug_assertions) {
        return Status {
            supported: false,
            enabled: setting_enabled(db),
            registered: false,
            blocked: false,
        };
    }
    Status {
        supported: true,
        enabled: setting_enabled(db),
        registered: entry_current(app),
        blocked: task_manager_blocked(app),
    }
}

/// Apply the toggle: persist the intent first (so a transient OS failure is
/// retried on the next launch), then update the login entry.
pub fn set(app: &tauri::AppHandle, db: &Database, enabled: bool) -> Result<Status, String> {
    db.set_setting(SETTING_KEY, if enabled { "true" } else { "false" })
        .map_err(|err| err.to_string())?;
    if !cfg!(debug_assertions) {
        let result = if enabled {
            app.autolaunch().enable()
        } else {
            app.autolaunch().disable()
        };
        if let Err(err) = result {
            eprintln!("alli: autostart update failed ({err})");
        }
    }
    Ok(status(app, db))
}

/// Called once at startup. Debug builds never register, so a dev binary can
/// never leave a stale entry pointing into `target/`.
pub fn reconcile(app: &tauri::AppHandle, db: &Database) {
    if cfg!(debug_assertions) {
        return;
    }
    match plan(setting_enabled(db), entry_current(app)) {
        Plan::Enable => {
            if let Err(err) = app.autolaunch().enable() {
                eprintln!("alli: autostart registration failed ({err})");
            }
        }
        Plan::Disable => {
            if let Err(err) = app.autolaunch().disable() {
                eprintln!("alli: autostart removal failed ({err})");
            }
        }
        Plan::Keep => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_or_stale_entry_is_reenabled() {
        assert_eq!(plan(true, false), Plan::Enable);
    }

    #[test]
    fn a_current_entry_is_left_alone() {
        assert_eq!(plan(true, true), Plan::Keep);
        assert_eq!(plan(false, false), Plan::Keep);
    }

    #[test]
    fn a_disabled_intent_removes_a_live_entry() {
        assert_eq!(plan(false, true), Plan::Disable);
    }

    #[test]
    fn task_manager_disable_timestamps_read_as_blocked() {
        assert!(last_eight_nonzero(&[
            0x02, 0, 0, 0, 0x41, 0x2f, 0, 0, 0, 0, 0, 0,
        ]));
        assert!(!last_eight_nonzero(&[
            0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ]));
    }

    #[test]
    fn short_or_absent_values_read_as_unblocked() {
        assert!(!last_eight_nonzero(&[0x03, 0, 0, 0]));
        assert!(!last_eight_nonzero(&[]));
    }
}
