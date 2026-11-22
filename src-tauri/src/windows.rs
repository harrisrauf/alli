//! Window geometry helpers (pure, platform-free) plus the Tauri/Windows glue.
//!
//! The clamp logic is unit-tested here; the Win32 calls that *use* it are
//! exercised by the manual QA scenario in PLAN M0 (see the M0 ledger ruling).

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize};

use std::sync::atomic::{AtomicBool, Ordering};

/// Startup show handshake: the frontend marks its first paint, and the window
/// is shown only then (with a fallback). This keeps the transparent window from
/// flashing empty and keeps `setup` off the critical path.
static UI_READY: AtomicBool = AtomicBool::new(false);
static LAUNCH_PENDING: AtomicBool = AtomicBool::new(false);
const LAUNCH_FALLBACK_MS: u64 = 1500;

/// Compact-window bounds (SPEC R5). Every launch opens at exactly
/// `DEFAULT_COMPACT`×`DEFAULT_COMPACT`; resizing is session-only.
const COMPACT_MIN: u32 = 400;
const COMPACT_MAX: u32 = 700;
const DEFAULT_COMPACT: i32 = 500;
/// Placeholder expanded size until the real expanded shell lands (M6).
const EXPANDED_WIDTH: u32 = 1000;
const EXPANDED_HEIGHT: u32 = 700;

pub const MAIN_WINDOW: &str = "main";

/// Minimum visible overlap (in px) kept on-screen when a window is larger than a
/// monitor; guarantees the window can always be grabbed again after a layout change.
pub const MIN_VISIBLE: i32 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Clamp `rect` into a monitor. Prefers the monitor with the largest intersection;
/// if none intersect, centers on the first monitor (the primary by convention for
/// our callers). A rect larger than the chosen monitor keeps `MIN_VISIBLE` px on
/// screen instead of clamping in the impossible direction.
pub fn clamp_rect_to_monitors(rect: Rect, monitors: &[MonitorRect]) -> Rect {
    let Some(first) = monitors.first() else {
        return rect;
    };

    let mut best: Option<(i64, &MonitorRect)> = None;
    for m in monitors {
        let ix = (rect.x + rect.width).min(m.x + m.width) - rect.x.max(m.x);
        let iy = (rect.y + rect.height).min(m.y + m.height) - rect.y.max(m.y);
        let area = (ix.max(0) as i64) * (iy.max(0) as i64);
        if area > 0 && best.is_none_or(|(best_area, _)| area > best_area) {
            best = Some((area, m));
        }
    }

    let Some((_, m)) = best else {
        return Rect {
            x: first.x + (first.width - rect.width) / 2,
            y: first.y + (first.height - rect.height) / 2,
            width: rect.width,
            height: rect.height,
        };
    };

    Rect {
        x: clamp_axis(rect.x, rect.width, m.x, m.width),
        y: clamp_axis(rect.y, rect.height, m.y, m.height),
        width: rect.width,
        height: rect.height,
    }
}

fn clamp_axis(pos: i32, extent: i32, origin: i32, available: i32) -> i32 {
    if extent <= available {
        pos.clamp(origin, origin + available - extent)
    } else {
        pos.clamp(
            origin - extent + MIN_VISIBLE,
            origin + available - MIN_VISIBLE,
        )
    }
}

/// Compact and expanded geometry persist under separate key prefixes (R6), routed
/// by the window's current width. Expanded-mode events must never overwrite the
/// compact rect the user arranged.
pub fn geometry_key_prefix(width: u32) -> &'static str {
    if width > COMPACT_MAX {
        "window.expanded"
    } else {
        "window"
    }
}

// ---------------------------------------------------------------------------
// Tauri glue (thin; verified by the M0 manual QA scenario, not unit tests)
// ---------------------------------------------------------------------------

fn compact_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window(MAIN_WINDOW)
}

/// Position-only restore: size memory was dropped by owner decision — every
/// launch starts at exactly 500×500. Returns the remembered top-left corner.
fn saved_position(app: &AppHandle, prefix: &str) -> Option<(i32, i32)> {
    let state = app.try_state::<crate::AppState>()?;
    let get = |key: String| state.db.get_setting(&key).ok().flatten();

    Some((
        get(format!("{prefix}.x"))?.parse().ok()?,
        get(format!("{prefix}.y"))?.parse().ok()?,
    ))
}

fn monitor_rects(win: &tauri::WebviewWindow) -> Vec<MonitorRect> {
    win.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| MonitorRect {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width as i32,
            height: m.size().height as i32,
        })
        .collect()
}

fn apply_rect(win: &tauri::WebviewWindow, rect: Rect) -> tauri::Result<()> {
    win.set_size(PhysicalSize::new(rect.width as u32, rect.height as u32))?;
    win.set_position(PhysicalPosition::new(rect.x, rect.y))?;
    Ok(())
}

fn centered_compact_rect(win: &tauri::WebviewWindow, width: i32, height: i32) -> Rect {
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten());
    match monitor {
        Some(m) => Rect {
            x: m.position().x + (m.size().width as i32 - width) / 2,
            y: m.position().y + (m.size().height as i32 - height) / 2,
            width,
            height,
        },
        None => Rect {
            x: 0,
            y: 0,
            width,
            height,
        },
    }
}

/// Ensure the window still intersects a monitor before showing it: a monitor
/// unplugged while the app was running must not strand the window off-screen.
fn clamp_window_to_monitors(win: &tauri::WebviewWindow) {
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
        return;
    };
    let monitors = monitor_rects(win);
    if monitors.is_empty() {
        return;
    }

    let clamped = clamp_rect_to_monitors(
        Rect {
            x: pos.x,
            y: pos.y,
            width: size.width as i32,
            height: size.height as i32,
        },
        &monitors,
    );

    if clamped.x != pos.x || clamped.y != pos.y {
        let _ = win.set_position(PhysicalPosition::new(clamped.x, clamped.y));
    }
}

/// Windows raises for an already-visible window: a plain SetForegroundWindow
/// is refused by the foreground lock, so a window behind another app never
/// came forward. Attaching our input queue to the foreground thread's lifts
/// the lock for the duration of the raise (the classic recipe; the hidden
/// case worked only because ShowWindow itself activates).
#[cfg(target_os = "windows")]
fn force_foreground(hwnd: windows::Win32::Foundation::HWND) {
    unsafe {
        use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow, ShowWindow, SW_SHOW,
        };

        let foreground = GetForegroundWindow();
        let our_thread = GetCurrentThreadId();
        let foreground_thread = GetWindowThreadProcessId(foreground, None);
        let attached = foreground_thread != 0
            && foreground_thread != our_thread
            && AttachThreadInput(foreground_thread, our_thread, true).as_bool();

        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = SetForegroundWindow(hwnd);

        if attached {
            let _ = AttachThreadInput(foreground_thread, our_thread, false);
        }
    }
}

pub fn show_compact(app: &AppHandle) -> tauri::Result<()> {
    if let Some(win) = compact_window(app) {
        let was_visible = win.is_visible().unwrap_or(false);
        clamp_window_to_monitors(&win);
        win.show()?;
        win.unminimize()?;
        win.set_focus()?;

        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = win.hwnd() {
            force_foreground(hwnd);
        }

        // Session affinity (R13): the UI resets to the fresh-chat view at show
        // time when the user was away past the idle window, so the reset is
        // visible before typing instead of swapping mid-send (owner report).
        // Only on a hidden to visible transition.
        if !was_visible {
            let _ = app.emit("window:shown", ());
        }
    }
    Ok(())
}

pub fn hide_compact(app: &AppHandle) -> tauri::Result<()> {
    if let Some(win) = compact_window(app) {
        // A pending capture never survives hiding: one call, memory only (F4).
        // The emit lets the UI drop its chip no matter which path hid the app.
        if let Some(state) = app.try_state::<crate::AppState>() {
            state.capture.clear();
            let _ = app.emit(
                "capture:state",
                crate::capture::CaptureStateEvent {
                    state: crate::capture::CapturePhase::Cleared,
                    title: None,
                    message: None,
                    message_id: None,
                },
            );
        }
        // Session affinity: a fresh chat after idle only starts when the app
        // was actually hidden in between — idling with the window in view must
        // keep the conversation the user is looking at.
        let _ = app.emit("window:hidden", ());
        // Hiding Alli cancels an open snipping overlay too: a stranded frozen
        // screen with a dead frame is the worst possible state (zombie).
        crate::snipping::cancel(app);
        save_geometry(app);
        win.hide()?;
    }
    Ok(())
}

/// Whether the compact window is on screen and not minimized. Model-requested
/// captures while hidden or minimized are auto-declined (R23).
pub fn main_visible(app: &AppHandle) -> bool {
    compact_window(app)
        .map(|window| {
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
        })
        .unwrap_or(false)
}

/// Hardware permissions are only ever granted to Alli's own origin. A page that
/// somehow navigates the main webview elsewhere inherits the command surface,
/// but never the microphone or the camera.
fn permission_origin_allowed(uri: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(uri) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("");
    match parsed.scheme() {
        "tauri" => host == "localhost",
        "http" | "https" => {
            host == "tauri.localhost" || (host == "localhost" && parsed.port() == Some(1420))
        }
        _ => false,
    }
}

/// Answers WebView2's microphone/camera permission requests for our own
/// origin. WebView2's default prompt races `getUserMedia` (the first call can
/// reject before the user answers), which reads as "access denied even though
/// I allowed it". The OS-level microphone privacy setting still applies.
///
/// Attaching can fail while the WebView2 controller is still starting, so the
/// registration is retried off the main thread until it takes.
#[cfg(target_os = "windows")]
pub fn allow_capture_permissions(app: &AppHandle) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_CAMERA,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };

    let app = app.clone();
    // The retry sleeps for a second between attach attempts. Doing that on the
    // caller used to block Tauri's setup (and therefore the window show) for a
    // full second. The attach itself is dispatched to the main thread, so the
    // wait belongs on a worker.
    std::thread::spawn(move || {
        for delay_ms in [0u64, 1000] {
            if delay_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            }
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let Some(window) = handle.get_webview_window(MAIN_WINDOW) else {
                    eprintln!("alli: permission attach: main window not found");
                    return;
                };
                let result = window.with_webview(move |webview| unsafe {
                    eprintln!("alli: permission attach: closure ran");
                    let controller = webview.controller();
                    match controller.CoreWebView2() {
                        Ok(core) => {
                            let handler =
                                webview2_com::PermissionRequestedEventHandler::create(Box::new(
                                    |_sender, args| {
                                        if let Some(args) = args {
                                            let mut kind = COREWEBVIEW2_PERMISSION_KIND(0);
                                            let mut uri = windows::core::PWSTR::default();
                                            let kind_ok = args.PermissionKind(&mut kind).is_ok();
                                            let _ = args.Uri(&mut uri);
                                            let uri_text = if uri.is_null() {
                                                String::new()
                                            } else {
                                                uri.to_string().unwrap_or_default()
                                            };
                                            let allowed_origin = permission_origin_allowed(&uri_text);
                                            eprintln!(
                                                "alli: webview permission requested kind={:?} uri={uri_text} origin_ok={allowed_origin}",
                                                kind.0
                                            );
                                            if kind_ok
                                                && allowed_origin
                                                && (kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                                                    || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA)
                                            {
                                                match args
                                                    .SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)
                                                {
                                                    Ok(()) => eprintln!(
                                                        "alli: webview permission allowed"
                                                    ),
                                                    Err(err) => eprintln!(
                                                        "alli: webview permission allow failed: {err}"
                                                    ),
                                                }
                                            }
                                        }
                                        Ok(())
                                    },
                                ));
                            let mut token = 0;
                            match core.add_PermissionRequested(&handler, &mut token) {
                                Ok(()) => {
                                    // The registration holds its own reference; leaking one
                                    // more handler is intentional so it outlives this closure.
                                    std::mem::forget(handler);
                                    eprintln!("alli: permission attach: registered");
                                }
                                Err(err) => {
                                    eprintln!("alli: could not register permission handler: {err}");
                                }
                            }
                        }
                        Err(err) => {
                            eprintln!("alli: permission attach: CoreWebView2 unavailable: {err}");
                        }
                    }
                });
                if let Err(err) = result {
                    eprintln!("alli: permission attach: with_webview failed: {err}");
                }
            });
        }
    });
}

/// What pressing the summon chord (or clicking the tray icon) should do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SummonAction {
    Hide,
    Show,
}

/// Hide only when the compact window is visible AND focused; anything else —
/// hidden, behind another app, minimized — must come forward on the first
/// press. Toggling on visibility alone meant a visible-but-behind window ate
/// the first chord press to hide itself (owner report).
pub fn summon_action(visible: bool, focused: bool) -> SummonAction {
    if visible && focused {
        SummonAction::Hide
    } else {
        SummonAction::Show
    }
}

/// Whether the compact window is the foreground window. Checked directly via
/// Win32 (authoritative) with the Tauri query as a fallback.
pub fn compact_focused(app: &AppHandle) -> bool {
    let Some(win) = compact_window(app) else {
        return false;
    };
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = win.hwnd() {
        return unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() == hwnd };
    }
    win.is_focused().unwrap_or(false)
}

/// The summon chord and the tray icon share this behavior.
pub fn summon_toggle(app: &AppHandle) {
    let Some(win) = compact_window(app) else {
        return;
    };
    let visible = win.is_visible().unwrap_or(false);
    let focused = compact_focused(app);
    let action = summon_action(visible, focused);
    if cfg!(debug_assertions) {
        eprintln!("alli: summon visible={visible} focused={focused} action={action:?}");
    }
    match action {
        SummonAction::Hide => {
            let _ = hide_compact(app);
        }
        SummonAction::Show => {
            let _ = show_compact(app);
        }
    }
}

pub fn set_pinned(app: &AppHandle, pinned: bool) -> tauri::Result<()> {
    if let Some(win) = compact_window(app) {
        win.set_always_on_top(pinned)?;
    }
    Ok(())
}

/// Idempotent expand: save compact geometry, enlarge, center, unpin. Already
/// expanded → no-op (safe for "Add a model" during first-run).
pub fn expand(app: &AppHandle) -> tauri::Result<()> {
    let Some(win) = compact_window(app) else {
        return Ok(());
    };

    let is_expanded = win
        .outer_size()
        .map(|size| size.width > COMPACT_MAX)
        .unwrap_or(false);

    if !is_expanded {
        save_geometry(app);
        win.set_max_size(None::<PhysicalSize<u32>>)?;
        win.set_size(PhysicalSize::new(EXPANDED_WIDTH, EXPANDED_HEIGHT))?;
        win.center()?;
        win.set_always_on_top(false)?;
    }

    win.set_focus()?;
    Ok(())
}

/// Explicit-launch variant of `expand`: opens the (possibly hidden) window in
/// expanded mode without touching saved compact geometry. A cold start has no
/// compact rect to save yet — `expand()` would overwrite the remembered
/// position with the pre-show default.
/// Queues the explicit-launch show until the frontend has painted its first
/// frame, with a fallback for a page that never signals. Autostart launches do
/// not call this and stay hidden in the tray.
pub fn queue_launch_when_ready(app: &AppHandle) {
    LAUNCH_PENDING.store(true, Ordering::SeqCst);
    // The page may have signalled before setup reached this point.
    reveal_if_ready(app);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(LAUNCH_FALLBACK_MS));
        let inner = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            // A frontend that never signalled still gets a window after the
            // same grace period the old fixed delay provided.
            UI_READY.store(true, Ordering::SeqCst);
            reveal_if_ready(&inner);
        });
    });
}

/// The frontend painted its first frame. Called through the `ui_ready` command.
pub fn mark_ui_ready(app: &AppHandle) {
    UI_READY.store(true, Ordering::SeqCst);
    reveal_if_ready(app);
}

fn reveal_if_ready(app: &AppHandle) {
    let Some(win) = compact_window(app) else {
        return;
    };
    let ready = UI_READY.load(Ordering::SeqCst);
    let pending = LAUNCH_PENDING.load(Ordering::SeqCst);
    let visible = win.is_visible().unwrap_or(false);
    if !should_reveal(ready, pending, visible) {
        // A tray/summon show beat the handshake: the window is already up.
        if pending && visible {
            LAUNCH_PENDING.store(false, Ordering::SeqCst);
        }
        return;
    }
    LAUNCH_PENDING.store(false, Ordering::SeqCst);
    let _ = launch_expanded(app);
    let _ = app.emit(crate::hotkey::CHORD_EVENT, ());
}

fn should_reveal(ready: bool, pending: bool, visible: bool) -> bool {
    ready && pending && !visible
}

pub fn launch_expanded(app: &AppHandle) -> tauri::Result<()> {
    let Some(win) = compact_window(app) else {
        return Ok(());
    };
    win.set_max_size(None::<PhysicalSize<u32>>)?;
    win.set_size(PhysicalSize::new(EXPANDED_WIDTH, EXPANDED_HEIGHT))?;
    win.center()?;
    win.set_always_on_top(false)?;
    show_compact(app)?;
    Ok(())
}

/// M0 placeholder morph (toggles between compact and expanded bounds). The
/// header's expand control uses this; settings/first-run use `expand`.
pub fn toggle_size(app: &AppHandle) -> tauri::Result<()> {
    let Some(win) = compact_window(app) else {
        return Ok(());
    };

    let is_expanded = win
        .outer_size()
        .map(|size| size.width > COMPACT_MAX)
        .unwrap_or(false);

    if is_expanded {
        let pinned = app
            .try_state::<crate::AppState>()
            .and_then(|state| state.db.get_setting("window.pin").ok().flatten())
            .map(|value| value == "true")
            .unwrap_or(true);

        win.set_max_size(Some(PhysicalSize::new(COMPACT_MAX, COMPACT_MAX)))?;

        let (x, y) = saved_position(app, "window").unwrap_or_else(|| {
            let centered = centered_compact_rect(&win, DEFAULT_COMPACT, DEFAULT_COMPACT);
            (centered.x, centered.y)
        });
        let target = Rect {
            x,
            y,
            width: DEFAULT_COMPACT,
            height: DEFAULT_COMPACT,
        };
        let monitors = monitor_rects(&win);
        let target = if monitors.is_empty() {
            target
        } else {
            clamp_rect_to_monitors(target, &monitors)
        };
        apply_rect(&win, target)?;
        win.set_always_on_top(pinned)?;
        win.set_focus()?;
    } else {
        expand(app)?;
    }

    Ok(())
}

pub fn save_geometry(app: &AppHandle) {
    let Some(win) = compact_window(app) else {
        return;
    };
    // Events can fire before `setup` manages AppState; never panic on startup.
    let Some(state) = app.try_state::<crate::AppState>() else {
        return;
    };
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
        return;
    };

    let prefix = geometry_key_prefix(size.width);
    let _ = state
        .db
        .set_setting(&format!("{prefix}.x"), &pos.x.to_string());
    let _ = state
        .db
        .set_setting(&format!("{prefix}.y"), &pos.y.to_string());
}

/// Throttled variant for move/resize storms: at most one persist per 500 ms.
/// Hide/quit paths call the unthrottled `save_geometry` for a final write.
pub fn save_geometry_throttled(app: &AppHandle) {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    static LAST_SAVE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    let last_save = LAST_SAVE.get_or_init(|| Mutex::new(None));

    {
        let mut guard = last_save.lock().expect("geometry throttle lock poisoned");
        let now = Instant::now();
        if let Some(last) = *guard {
            if now.duration_since(last) < Duration::from_millis(500) {
                return;
            }
        }
        *guard = Some(now);
    }

    save_geometry(app);
}

pub fn restore_geometry(app: &AppHandle) -> tauri::Result<()> {
    let Some(win) = compact_window(app) else {
        return Ok(());
    };

    win.set_min_size(Some(PhysicalSize::new(COMPACT_MIN, COMPACT_MIN)))?;
    win.set_max_size(Some(PhysicalSize::new(COMPACT_MAX, COMPACT_MAX)))?;

    // Position is remembered; size deliberately is not — every launch opens at
    // exactly 500×500 (owner decision, supersedes the SPEC R5 size memory).
    let rect = match saved_position(app, "window") {
        Some((x, y)) => Rect {
            x,
            y,
            width: DEFAULT_COMPACT,
            height: DEFAULT_COMPACT,
        },
        None => centered_compact_rect(&win, DEFAULT_COMPACT, DEFAULT_COMPACT),
    };
    let monitors = monitor_rects(&win);
    let rect = if monitors.is_empty() {
        rect
    } else {
        clamp_rect_to_monitors(rect, &monitors)
    };
    apply_rect(&win, rect)?;

    let pinned = app
        .try_state::<crate::AppState>()
        .and_then(|state| state.db.get_setting("window.pin").ok().flatten())
        .map(|value| value == "true")
        .unwrap_or(true);
    win.set_always_on_top(pinned)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_launch_handshake_waits_for_paint_and_a_pending_launch() {
        assert!(should_reveal(true, true, false));
        assert!(!should_reveal(false, true, false));
        assert!(!should_reveal(true, false, false));
        assert!(!should_reveal(true, true, true));
    }

    #[test]
    fn hardware_permissions_are_limited_to_allis_own_origin() {
        assert!(permission_origin_allowed("http://tauri.localhost/"));
        assert!(permission_origin_allowed(
            "https://tauri.localhost/index.html"
        ));
        assert!(permission_origin_allowed("tauri://localhost/"));
        assert!(permission_origin_allowed("http://localhost:1420/"));
        assert!(!permission_origin_allowed("https://evil.example/"));
        assert!(!permission_origin_allowed(
            "http://tauri.localhost.evil.example/"
        ));
        assert!(!permission_origin_allowed("http://localhost:9999/"));
        assert!(!permission_origin_allowed("data:text/html,hi"));
        assert!(!permission_origin_allowed(""));
    }

    #[test]
    fn routes_geometry_keys_by_mode() {
        assert_eq!(geometry_key_prefix(COMPACT_MAX), "window");
        assert_eq!(geometry_key_prefix(COMPACT_MAX + 1), "window.expanded");
    }

    #[test]
    fn summon_hides_only_when_visible_and_focused() {
        // The reported bug: visible-but-behind must come forward, not hide.
        assert_eq!(summon_action(true, false), SummonAction::Show);
        assert_eq!(summon_action(true, true), SummonAction::Hide);
        assert_eq!(summon_action(false, false), SummonAction::Show);
        // Minimized-but-"visible" windows never report focus.
        assert_eq!(summon_action(false, true), SummonAction::Show);
    }

    const PRIMARY: MonitorRect = MonitorRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };

    #[test]
    fn keeps_rect_fully_inside() {
        let rect = Rect {
            x: 100,
            y: 100,
            width: 500,
            height: 500,
        };
        assert_eq!(clamp_rect_to_monitors(rect, &[PRIMARY]), rect);
    }

    #[test]
    fn clamps_partial_overflow_on_the_right_edge() {
        let rect = Rect {
            x: 1900,
            y: 100,
            width: 500,
            height: 500,
        };
        let out = clamp_rect_to_monitors(rect, &[PRIMARY]);

        assert_eq!(out.width, 500);
        assert_eq!(out.height, 500);
        assert!(out.x + MIN_VISIBLE <= PRIMARY.width);
    }

    #[test]
    fn clamps_partial_overflow_on_the_top_edge() {
        let rect = Rect {
            x: 100,
            y: -400,
            width: 500,
            height: 500,
        };
        let out = clamp_rect_to_monitors(rect, &[PRIMARY]);

        assert_eq!(out.y, 0);
    }

    #[test]
    fn centers_on_first_monitor_when_disjoint() {
        let rect = Rect {
            x: -5000,
            y: -5000,
            width: 500,
            height: 500,
        };
        let out = clamp_rect_to_monitors(rect, &[PRIMARY]);

        assert_eq!(out.x, (PRIMARY.width - rect.width) / 2);
        assert_eq!(out.y, (PRIMARY.height - rect.height) / 2);
    }

    #[test]
    fn prefers_the_monitor_with_the_largest_intersection() {
        let second = MonitorRect {
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let rect = Rect {
            x: 3800,
            y: 100,
            width: 500,
            height: 500,
        };
        let out = clamp_rect_to_monitors(rect, &[PRIMARY, second]);

        // Clamped against the second monitor, not centered on the primary.
        assert!(out.x > PRIMARY.width);
        assert!(out.x + MIN_VISIBLE <= second.x + second.width);
    }
}
