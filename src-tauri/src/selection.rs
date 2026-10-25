//! Quick-copy selection grab (Alt+Shift+C): reads the text the user has
//! highlighted in whatever app is focused, so the summon chord can hand it to
//! the composer as a quoted block.
//!
//! Mechanism: a synthesized Ctrl+C followed by one clipboard read. That is the
//! only method with universal coverage (UIA TextPattern would avoid the
//! clipboard but stalls on hung apps, and the popup must feel instant).
//! Before copying, the previous clipboard is snapshotted **only when it held
//! plain text**; afterwards that text is restored, so pressing the chord never
//! destroys a copied snippet. Non-text clipboards (images, files) are left
//! with the fresh copy rather than risk lossy restoration.
//!
//! Timing: the chord fires on key down, so the grab first waits for those keys
//! to be released (a Ctrl+C injected while Alt/Shift are held is not Copy),
//! then polls the clipboard tightly. Most apps land the copy in 30–100 ms; if
//! nothing has landed within ~180 ms the window is raised anyway — the popup
//! never waits on the clipboard — and the prefill follows when it arrives.
//!
//! Discipline (F5): fires only on the explicit chord press, reads exactly once,
//! observes nothing else, and the grabbed text is emitted to the UI once —
//! never logged, persisted, or sent anywhere else.

/// Ceiling for a grabbed selection; a rogue 5 MB selection must not wedge the
/// composer (or the provider request that follows a send).
pub const MAX_SELECTION_CHARS: usize = 32_000;

/// Read attempts after the clipboard sequence number changed. The owner of the
/// copy (a browser, an editor) can still hold the clipboard open for a few
/// milliseconds after publishing the data, and an immediate OpenClipboard then
/// fails even though the text is on its way. Failing here used to surface as
/// "nothing was selected". Ten attempts at 10 ms covers the observed window.
const READ_ATTEMPTS: usize = 10;
const READ_RETRY: std::time::Duration = std::time::Duration::from_millis(10);

/// Retries a clipboard read while the copier still holds it open. Pure enough
/// to unit test: `read` is any fallible one-shot read.
fn read_with_retry(
    mut read: impl FnMut() -> Option<String>,
    attempts: usize,
    pause: std::time::Duration,
) -> Option<String> {
    for attempt in 0..attempts {
        if let Some(text) = read() {
            return Some(text);
        }
        if attempt + 1 < attempts {
            std::thread::sleep(pause);
        }
    }
    None
}

/// Emitted with the grabbed selection right after the window is raised.
#[derive(Clone, serde::Serialize)]
pub struct SelectionPrefill {
    pub text: String,
}

/// Trims the grabbed text, normalizes line endings, and caps the length with an
/// honest marker. `None` for blank input — the chord with nothing selected
/// must not prefill anything.
pub fn normalize_selection(raw: &str) -> Option<String> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > MAX_SELECTION_CHARS {
        let cut: String = trimmed.chars().take(MAX_SELECTION_CHARS).collect();
        return Some(format!("{cut}\n[…selection truncated]"));
    }
    Some(trimmed.to_string())
}

#[cfg(target_os = "windows")]
mod win {
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
        GetClipboardSequenceNumber, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };
    use windows::Win32::System::Ole::CF_UNICODETEXT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
        KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_C, VK_CONTROL, VK_MENU, VK_SHIFT,
    };

    /// Clipboard formats that mean "plain text only, safe to restore": CF_TEXT,
    /// CF_OEMTEXT, CF_UNICODETEXT, and the accompanying CF_LOCALE.
    const PLAIN_TEXT_FORMATS: [u32; 4] = [1, 7, 13, 16];

    fn key(vk: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    /// One synthesized Ctrl+C into the foreground app (never a hook, F5).
    fn send_ctrl_c() {
        let inputs = [
            key(VK_CONTROL, KEYBD_EVENT_FLAGS(0)),
            key(VK_C, KEYBD_EVENT_FLAGS(0)),
            key(VK_C, KEYEVENTF_KEYUP),
            key(VK_CONTROL, KEYEVENTF_KEYUP),
        ];
        let _ = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    }

    fn clipboard_is_plain_text() -> bool {
        unsafe {
            if OpenClipboard(None).is_err() {
                return false;
            }
            let mut format = 0u32;
            let mut plain = false;
            for _ in 0..32 {
                format = EnumClipboardFormats(format);
                if format == 0 {
                    break;
                }
                if !PLAIN_TEXT_FORMATS.contains(&format) {
                    plain = false;
                    break;
                }
                plain = true;
            }
            let _ = CloseClipboard();
            plain
        }
    }

    fn read_clipboard_text() -> Option<String> {
        unsafe {
            if OpenClipboard(None).is_err() {
                #[cfg(debug_assertions)]
                dev_log("read failed: OpenClipboard");
                return None;
            }
            let result = (|| {
                let handle = match GetClipboardData(CF_UNICODETEXT.0 as u32) {
                    Ok(handle) => handle,
                    Err(_) => {
                        #[cfg(debug_assertions)]
                        dev_log("read failed: no CF_UNICODETEXT (delayed render not there yet?)");
                        return None;
                    }
                };
                if handle.is_invalid() {
                    #[cfg(debug_assertions)]
                    dev_log("read failed: invalid CF_UNICODETEXT handle");
                    return None;
                }
                let ptr = GlobalLock(HGLOBAL(handle.0)) as *const u16;
                if ptr.is_null() {
                    #[cfg(debug_assertions)]
                    dev_log("read failed: GlobalLock");
                    return None;
                }
                // Bound the scan by the allocation: a process can publish a
                // handle without a terminator, and walking off the end would
                // read unrelated memory into the composer.
                let allocated = GlobalSize(HGLOBAL(handle.0)) / 2;
                let bound = if allocated == 0 {
                    512 * 1024usize
                } else {
                    allocated
                };
                let mut len = 0usize;
                while len < bound && *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                let text = String::from_utf16_lossy(slice);
                let _ = GlobalUnlock(HGLOBAL(handle.0));
                Some(text)
            })();
            let _ = CloseClipboard();
            result
        }
    }

    fn write_clipboard_text(text: &str) -> Option<()> {
        unsafe {
            if OpenClipboard(None).is_err() {
                return None;
            }
            let _ = EmptyClipboard();
            let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
            let handle = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2).ok()?;
            let ptr = GlobalLock(handle) as *mut u16;
            if ptr.is_null() {
                let _ = GlobalFree(Some(handle));
                let _ = CloseClipboard();
                return None;
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(handle);
            // On success the system owns the memory — never free it.
            if SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(handle.0))).is_err() {
                let _ = GlobalFree(Some(handle));
                let _ = CloseClipboard();
                return None;
            }
            let _ = CloseClipboard();
            Some(())
        }
    }

    /// The previous clipboard text, only when the clipboard held plain text.
    fn previous_text() -> Option<String> {
        if !clipboard_is_plain_text() {
            return None;
        }
        read_clipboard_text()
    }

    /// Wait for the user to let go of the chord keys. The handler fires on key
    /// down, and a Ctrl+C injected while Alt/Shift are still held arrives as
    /// Ctrl+Alt+Shift+C — which no app treats as Copy. Owners often release C
    /// first and keep the modifiers down for a beat (owner report), so the
    /// wait is generous rather than a short race; if the chord is somehow held
    /// forever, clear it logically as a last resort so the copy can land.
    fn wait_for_chord_release() {
        // Debug-only stopwatch: release builds keep the wait (behavior) but
        // skip the logging that would otherwise leave this binding unused.
        #[cfg(debug_assertions)]
        let started = std::time::Instant::now();
        for _ in 0..500 {
            let held = unsafe {
                [VK_MENU, VK_SHIFT, VK_C]
                    .iter()
                    .any(|vk| (GetAsyncKeyState(vk.0 as i32) as u16) & 0x8000 != 0)
            };
            if !held {
                #[cfg(debug_assertions)]
                if started.elapsed() > std::time::Duration::from_millis(700) {
                    dev_log(&format!(
                        "chord released after {} ms",
                        started.elapsed().as_millis()
                    ));
                }
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        #[cfg(debug_assertions)]
        dev_log("chord still held after 2.5 s - clearing it logically");
        for vk in [VK_MENU, VK_SHIFT, VK_C] {
            unsafe { keybd_event(vk.0 as u8, 0, KEYEVENTF_KEYUP, 0) };
        }
    }

    #[cfg(debug_assertions)]
    fn dev_log(message: &str) {
        eprintln!("alli: quick-copy {message}");
    }

    /// How long the copy gets before Alli pops up even without a clipboard
    /// change: the popup must feel instant, and a late copy still lands in the
    /// composer afterwards (owner report: the empty-selection case stared at a
    /// blank screen for the whole poll).
    const EAGER_SHOW: std::time::Duration = std::time::Duration::from_millis(180);
    /// Total wait for the clipboard to change. Most apps copy in 30–100 ms;
    /// the rest only exists for slow targets and the no-selection case, where
    /// the "nothing selected" notice should not lag far behind the popup.
    const COPY_DEADLINE: std::time::Duration = std::time::Duration::from_millis(500);

    /// Grabs the selection. `on_pending` fires at most once, when the copy has
    /// had its fair chance and nothing landed yet — the caller raises the
    /// window there, then emits the prefill when this returns.
    pub fn grab(on_pending: impl FnOnce()) -> Option<String> {
        wait_for_chord_release();
        let previous = previous_text();
        let before = unsafe { GetClipboardSequenceNumber() };
        send_ctrl_c();
        #[cfg(debug_assertions)]
        log_injection_context();
        let start = std::time::Instant::now();
        let mut on_pending = Some(on_pending);
        #[cfg(debug_assertions)]
        let mut eager_fired = false;
        let fast_phase = std::time::Duration::from_millis(120);
        let mut changed = false;
        while start.elapsed() < COPY_DEADLINE {
            let step = if start.elapsed() < fast_phase { 4 } else { 12 };
            std::thread::sleep(std::time::Duration::from_millis(step));
            if unsafe { GetClipboardSequenceNumber() } != before {
                changed = true;
                break;
            }
            if start.elapsed() >= EAGER_SHOW {
                if let Some(callback) = on_pending.take() {
                    #[cfg(debug_assertions)]
                    {
                        eager_fired = true;
                    }
                    callback();
                }
            }
        }
        #[cfg(debug_assertions)]
        dev_log(&format!(
            "poll ended after {} ms (changed={changed}, eager={eager_fired})",
            start.elapsed().as_millis()
        ));
        if !changed {
            // One last look: a copy that landed exactly on the deadline wins.
            changed = unsafe { GetClipboardSequenceNumber() } != before;
        }
        if !changed {
            #[cfg(debug_assertions)]
            dev_log("no clipboard change after Ctrl+C (no selection, or the app declined to copy)");
            return None;
        }
        #[cfg(debug_assertions)]
        let mut read_attempts = 0usize;
        let text = super::read_with_retry(
            || {
                #[cfg(debug_assertions)]
                {
                    read_attempts += 1;
                }
                read_clipboard_text()
            },
            super::READ_ATTEMPTS,
            super::READ_RETRY,
        );
        #[cfg(debug_assertions)]
        dev_log(&format!("read settled on attempt {read_attempts}"));
        let Some(text) = text else {
            #[cfg(debug_assertions)]
            dev_log("clipboard changed but reading text failed");
            return None;
        };
        #[cfg(debug_assertions)]
        dev_log(&format!(
            "read {} chars (previous plain text: {})",
            text.chars().count(),
            previous.is_some()
        ));
        if let Some(previous) = previous {
            let _ = write_clipboard_text(&previous);
        }
        let normalized = super::normalize_selection(&text);
        #[cfg(debug_assertions)]
        dev_log(&match &normalized {
            Some(grabbed) => format!("grabbed {} chars", grabbed.chars().count()),
            None => "clipboard held only whitespace".to_string(),
        });
        normalized
    }

    /// Debug-only: is our own window the foreground at injection time? That is
    /// the difference between "the copy never reached the page" and "the page
    /// declined to copy". No titles or content are logged.
    #[cfg(debug_assertions)]
    fn log_injection_context() {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };

        let hwnd = unsafe { GetForegroundWindow() };
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        dev_log(&format!(
            "injected with foreground self={} (pid {pid}, ours {})",
            pid == std::process::id(),
            std::process::id()
        ));
    }
}

/// Reads the current selection of the foreground app. Single-shot; call only
/// from the chord's worker thread (it sleeps briefly while the target copies).
/// `on_pending` fires once if the copy is taking its time — raise the window
/// there so the popup never waits on the clipboard.
#[cfg(target_os = "windows")]
pub fn grab_selection(on_pending: impl FnOnce()) -> Option<String> {
    win::grab(on_pending)
}

#[cfg(not(target_os = "windows"))]
pub fn grab_selection(_on_pending: impl FnOnce()) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_selections_prefill_nothing() {
        assert_eq!(normalize_selection(""), None);
        assert_eq!(normalize_selection("   \n\t "), None);
    }

    #[test]
    fn selections_are_trimmed_and_line_ends_normalized() {
        assert_eq!(
            normalize_selection("  hello\r\nworld\r\n  ").as_deref(),
            Some("hello\nworld")
        );
    }

    #[test]
    fn oversized_selections_are_capped_with_a_marker() {
        let huge = "x".repeat(MAX_SELECTION_CHARS + 500);
        let out = normalize_selection(&huge).expect("non-empty");
        assert!(out.starts_with(&"x".repeat(64)));
        assert!(out.ends_with("[…selection truncated]"));
        assert_eq!(out.matches('x').count(), MAX_SELECTION_CHARS);
    }

    #[test]
    fn a_locked_clipboard_is_retried_until_the_copier_lets_go() {
        let mut calls = 0;
        let text = read_with_retry(
            || {
                calls += 1;
                if calls < 3 {
                    None
                } else {
                    Some("selected".into())
                }
            },
            5,
            std::time::Duration::from_millis(0),
        );
        assert_eq!(text.as_deref(), Some("selected"));
        assert_eq!(calls, 3);
    }

    #[test]
    fn a_read_that_never_settles_gives_up_within_the_attempt_budget() {
        let mut calls = 0;
        let text = read_with_retry(
            || {
                calls += 1;
                None
            },
            4,
            std::time::Duration::from_millis(0),
        );
        assert_eq!(text, None);
        assert_eq!(calls, 4);
    }
}
