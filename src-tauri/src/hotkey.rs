//! Summon-hotkey configuration.
//!
//! Default: Alt+Shift+A — a standard registerable chord, so it lives on
//! `tauri-plugin-global-shortcut` instead of the retired low-level hook
//! (see ADR-0011, which supersedes ADR-0008). The summon chord is the one
//! rebindable shortcut (Settings → Shortcuts); the fixed chords (snipping,
//! quick-copy) are documented there and stay put.

use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

use std::sync::{OnceLock, RwLock};

/// The parsed summon chord, warmed at startup and updated on a rebind. The
/// chord fires several times a day but the settings row does not need a read
/// (and a mutex wait behind a streaming persist) on every key press.
static SUMMON_CACHE: OnceLock<RwLock<Option<Shortcut>>> = OnceLock::new();

fn summon_cache() -> &'static RwLock<Option<Shortcut>> {
    SUMMON_CACHE.get_or_init(|| RwLock::new(None))
}

pub const DEFAULT_SHORTCUT_LABEL: &str = "Alt+Shift+A";

/// Where the rebindable summon chord lives.
pub const SUMMON_SETTING_KEY: &str = "window.summon_chord";

/// Global screen-selection hotkey (R21 extension). Fixed for v1; rebinding is
/// deferred (see ADR-0014).
pub const CAPTURE_SHORTCUT_LABEL: &str = "Alt+Shift+S";

/// Global quick-copy hotkey (R35): grabs the focused app's highlighted text
/// and prefills the composer with it. Fixed for v1, like the others.
pub const QUICK_COPY_SHORTCUT_LABEL: &str = "Alt+Shift+C";

/// Emitted (together with the toggle) whenever the summon chord fires, so the
/// UI can rotate the greeting and focus the composer.
pub const CHORD_EVENT: &str = "hotkey:pressed";

/// Emitted when registration fails (the chord may be taken by another app).
#[derive(Clone, serde::Serialize)]
pub struct HotkeyConflict {
    pub message: String,
}

pub const CONFLICT_EVENT: &str = "hotkey:conflict";

/// What a registered fixed chord does. The summon chord is matched by full
/// shortcut equality against the stored setting, never by key alone — a
/// rebound chord must keep working (the old key-only match would go dead).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    Snipping,
    QuickCopy,
}

/// Maps a fixed chord (Alt+Shift + key) to its action.
pub fn fixed_action(shortcut: &Shortcut) -> Option<HotkeyAction> {
    if shortcut.mods != (Modifiers::ALT | Modifiers::SHIFT) {
        return None;
    }
    match shortcut.key {
        Code::KeyS => Some(HotkeyAction::Snipping),
        Code::KeyC => Some(HotkeyAction::QuickCopy),
        _ => None,
    }
}

fn code_from_name(name: &str) -> Option<Code> {
    let upper = name.to_ascii_uppercase();
    let letters = [
        Code::KeyA,
        Code::KeyB,
        Code::KeyC,
        Code::KeyD,
        Code::KeyE,
        Code::KeyF,
        Code::KeyG,
        Code::KeyH,
        Code::KeyI,
        Code::KeyJ,
        Code::KeyK,
        Code::KeyL,
        Code::KeyM,
        Code::KeyN,
        Code::KeyO,
        Code::KeyP,
        Code::KeyQ,
        Code::KeyR,
        Code::KeyS,
        Code::KeyT,
        Code::KeyU,
        Code::KeyV,
        Code::KeyW,
        Code::KeyX,
        Code::KeyY,
        Code::KeyZ,
    ];
    if upper.len() == 1 {
        let byte = upper.as_bytes()[0];
        if byte.is_ascii_uppercase() {
            return Some(letters[(byte - b'A') as usize]);
        }
    }
    let digits = [
        Code::Digit0,
        Code::Digit1,
        Code::Digit2,
        Code::Digit3,
        Code::Digit4,
        Code::Digit5,
        Code::Digit6,
        Code::Digit7,
        Code::Digit8,
        Code::Digit9,
    ];
    if upper.len() == 1 {
        let byte = upper.as_bytes()[0];
        if byte.is_ascii_digit() {
            return Some(digits[(byte - b'0') as usize]);
        }
    }
    let functions = [
        Code::F1,
        Code::F2,
        Code::F3,
        Code::F4,
        Code::F5,
        Code::F6,
        Code::F7,
        Code::F8,
        Code::F9,
        Code::F10,
        Code::F11,
        Code::F12,
    ];
    upper
        .strip_prefix('F')
        .and_then(|n| n.parse::<usize>().ok())
        .and_then(|n| (1..=12).contains(&n).then(|| functions[n - 1]))
}

/// Parses "Alt+Shift+A"-style labels (any modifier order, case-insensitive)
/// into a registerable shortcut. Anything outside the supported grammar is
/// rejected: at least one of Ctrl/Alt/Win is required — a Shift-only or bare
/// chord would swallow ordinary typing — plus a letter, digit, or F1–F12.
/// Pure and unit-tested; the OS registration stays manual-QA.
pub fn parse_chord(label: &str) -> Option<Shortcut> {
    let mut modifiers = Modifiers::empty();
    let mut key: Option<Code> = None;
    for part in label.split('+') {
        let part = part.trim();
        if part.is_empty() {
            return None;
        }
        match part.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => modifiers |= Modifiers::CONTROL,
            "alt" => modifiers |= Modifiers::ALT,
            "shift" => modifiers |= Modifiers::SHIFT,
            "win" | "super" | "meta" => modifiers |= Modifiers::SUPER,
            other => {
                if key.is_some() {
                    return None;
                }
                key = Some(code_from_name(other)?);
            }
        }
    }
    let key = key?;
    if modifiers.is_empty() {
        return None;
    }
    let strong = modifiers.contains(Modifiers::CONTROL)
        || modifiers.contains(Modifiers::ALT)
        || modifiers.contains(Modifiers::SUPER);
    if !strong {
        return None;
    }
    Some(Shortcut::new(Some(modifiers), key))
}

/// The chord currently registered for summoning, resolved from the stored
/// setting (falling back to the default). Single source of truth for both the
/// startup registration and the press handler.
pub fn current_summon(app: &tauri::AppHandle) -> Shortcut {
    use tauri::Manager;
    if let Some(cached) = *summon_cache().read().expect("summon cache poisoned") {
        return cached;
    }
    let stored = app
        .try_state::<crate::AppState>()
        .and_then(|state| state.db.get_setting(SUMMON_SETTING_KEY).ok().flatten());
    let parsed = stored
        .as_deref()
        .and_then(parse_chord)
        .unwrap_or_else(default_summon);
    *summon_cache().write().expect("summon cache poisoned") = Some(parsed);
    parsed
}

/// Warms or updates the cache after a successful registration.
pub fn cache_summon(chord: Shortcut) {
    *summon_cache().write().expect("summon cache poisoned") = Some(chord);
}

pub fn default_summon() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyA)
}

/// Registers the summon chord, replacing whatever is currently registered.
/// On failure the previous chord is restored so the user is never left
/// without a summon shortcut.
pub fn rebind_summon(app: &tauri::AppHandle, chord: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let Some(next) = parse_chord(chord) else {
        return Err(
            "That chord is not supported — use Ctrl, Alt, or Win plus a letter, digit, or F-key."
                .into(),
        );
    };
    let previous = current_summon(app);
    if previous == next {
        cache_summon(next);
        return Ok(());
    }
    let _ = app.global_shortcut().unregister(previous);
    if let Err(err) = app.global_shortcut().register(next) {
        eprintln!("alli: failed to register {chord}: {err}");
        let _ = app.global_shortcut().register(previous);
        return Err(format!(
            "{chord} could not be registered — it may be taken by another app."
        ));
    }
    cache_summon(next);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_labels_in_any_order_and_case() {
        let expected = Some(Shortcut::new(
            Some(Modifiers::ALT | Modifiers::SHIFT),
            Code::KeyA,
        ));
        assert_eq!(parse_chord("Alt+Shift+A"), expected);
        assert_eq!(parse_chord("shift+alt+a"), expected);
        assert_eq!(
            parse_chord("Ctrl+Alt+Win+F5"),
            Some(Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER),
                Code::F5
            ))
        );
        assert_eq!(
            parse_chord("Ctrl+7"),
            Some(Shortcut::new(Some(Modifiers::CONTROL), Code::Digit7))
        );
    }

    #[test]
    fn rejects_weak_or_malformed_chords() {
        // Shift-only or bare chords would swallow ordinary typing.
        assert_eq!(parse_chord("Shift+A"), None);
        assert_eq!(parse_chord("A"), None);
        // No key, two keys, unknown key, empty parts.
        assert_eq!(parse_chord("Alt+Shift"), None);
        assert_eq!(parse_chord("Alt+A+B"), None);
        assert_eq!(parse_chord("Alt+Enter"), None);
        assert_eq!(parse_chord("Alt++A"), None);
        assert_eq!(parse_chord("Ctrl+F13"), None);
    }

    #[test]
    fn fixed_chords_match_only_exact_alt_shift_combo() {
        let key = |code| Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), code);
        assert_eq!(fixed_action(&key(Code::KeyS)), Some(HotkeyAction::Snipping));
        assert_eq!(
            fixed_action(&key(Code::KeyC)),
            Some(HotkeyAction::QuickCopy)
        );
        assert_eq!(fixed_action(&key(Code::KeyA)), None);
        assert_eq!(
            fixed_action(&Shortcut::new(Some(Modifiers::ALT), Code::KeyS)),
            None
        );
    }
}
