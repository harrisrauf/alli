//! Global screen-selection overlay (Alt+Shift+S — R21 extension).
//!
//! The hotkey freezes the monitor under the cursor and shows a Snipping-Tool
//! style overlay. The window is pre-created hidden at startup, so the work
//! between hotkey and visible overlay is one BitBlt plus placement + show —
//! the preview exists only asynchronously after the overlay is already up
//! (a transparent window means the user sees the live screen behind the dim
//! veil until the frozen frame lands). The selection lands in Alli's composer
//! as a pending capture with "What's this?" prefilled; the image rides exactly
//! one model call (F4).

use std::time::Instant;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder,
};

pub const WINDOW_LABEL: &str = "snipping";
/// Carries a frozen preview into the overlay page (filled on every show).
pub const SHOW_EVENT: &str = "snipping:show";

#[derive(Clone, serde::Serialize)]
pub struct SnippingShow {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    /// True for the second, near-native pass that replaces an already-shown
    /// frame — the page must not reset an in-progress selection for it.
    pub refine: bool,
}

/// Dev-only stage timing: the overlay must appear within milliseconds of the
/// hotkey, so every stage logs its offset in debug builds.
fn mark(started: Instant, label: &str) {
    if cfg!(debug_assertions) {
        eprintln!("snipping: {label} +{}ms", started.elapsed().as_millis());
    }
}

/// Pre-creates the hidden overlay window. Called once at startup.
pub fn create_window(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(WINDOW_LABEL).is_some() {
        return Ok(());
    }
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("snipping.html".into()))
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(false)
        // Same hardening as the main window (tauri.conf.json): no Chromium
        // background networking (R32 zero-telemetry pass).
        .additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-background-networking",
        )
        .build()?;
    Ok(())
}

/// Fire-and-forget start: freeze the screen, then show the overlay. Failures
/// surface through the normal capture:state error bar.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = start_inner(&app).await {
            let _ = app.emit(
                "capture:state",
                crate::capture::CaptureStateEvent {
                    state: crate::capture::CapturePhase::Failed,
                    title: None,
                    message: Some(message),
                    message_id: None,
                },
            );
            // Never leave the user with a hidden overlay after a failed start,
            // and never hold the raw frame afterwards (tens of MB).
            cancel(&app);
        }
    });
}

async fn start_inner(app: &AppHandle) -> Result<(), String> {
    // The overlay is normally pre-created a moment after launch. If the user
    // snips faster than that, create it now rather than failing the chord.
    if app.get_webview_window(WINDOW_LABEL).is_none() {
        create_window(app).map_err(|err| format!("could not create the overlay: {err}"))?;
    }
    // Re-pressing the hotkey while the overlay is open would capture the
    // overlay itself; treat it as a no-op (Snipping Tool behaves the same).
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            return Ok(());
        }
    }

    let started = Instant::now();

    // The pulse is half of the capture indicator (F4); it fires even when Alli
    // is hidden, which is harmless.
    let _ = app.emit(
        "capture:state",
        crate::capture::CaptureStateEvent {
            state: crate::capture::CapturePhase::Capturing,
            title: None,
            message: None,
            message_id: None,
        },
    );

    let cursor = app.cursor_position().map_err(|err| err.to_string())?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(|err| err.to_string())?
        .ok_or_else(|| "no monitor under the cursor".to_string())?;
    let position = monitor.position();
    let size = monitor.size();
    let (x, y, width, height) = (position.x, position.y, size.width, size.height);

    // 1. Freeze first: the overlay must not be on screen while we screenshot,
    //    or the freeze would contain the overlay itself. This is one BitBlt.
    let (bgra, width, height) = tokio::task::spawn_blocking(move || {
        crate::capture::capture_screen_bgra(x, y, width, height)
    })
    .await
    .map_err(|err| err.to_string())??;
    mark(started, "freeze");

    let state = app
        .try_state::<crate::AppState>()
        .ok_or_else(|| "app state is not ready".to_string())?;
    state.capture.set_frame(crate::capture::ScreenFrame {
        title: "Screen selection".into(),
        bgra: bgra.clone(),
        width,
        height,
        preview_bytes: Vec::new(),
        preview_mime: String::new(),
        preview_width: 0,
        preview_height: 0,
    });

    // 2. Show immediately: placement + show is the only work left between the
    //    hotkey and an overlay on screen. The window is transparent, so the
    //    first frame is the live screen behind the dim veil — the frozen
    //    image replaces it a moment later (no encode blocks this path).
    let window = app
        .get_webview_window(WINDOW_LABEL)
        .ok_or_else(|| "the snipping window is missing".to_string())?;
    window
        .set_position(PhysicalPosition::new(position.x, position.y))
        .map_err(|err| err.to_string())?;
    window
        .set_size(PhysicalSize::new(size.width, size.height))
        .map_err(|err| err.to_string())?;
    window.show().map_err(|err| err.to_string())?;
    if window.set_focus().is_err() {
        // Focus can be refused by Windows' foreground rules; the overlay is
        // still usable and the same Win32 nudge the compact window uses
        // usually lands it (Esc needs the keyboard).
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                let _ = windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow(hwnd);
            }
        }
    }
    mark(started, "shown");

    // 3. Encode off-thread, after the overlay is already up: a small fast pass
    //    so the frozen screen lands quickly, then a near-native refine so it
    //    reads crisp rather than upscaled-soft. Both writes go through
    //    `set_preview`, which fails once apply/cancel consumed the frame — a
    //    cancelled session never gets a stray image or event.
    let app_for_preview = app.clone();
    tokio::task::spawn_blocking(move || {
        use base64::Engine as _;

        let Some(state) = app_for_preview.try_state::<crate::AppState>() else {
            return;
        };
        let emit = |bytes: &[u8], width: u32, height: u32, mime: &str, refine: bool| {
            let data_url = format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            );
            if let Err(err) = app_for_preview.emit_to(
                WINDOW_LABEL,
                SHOW_EVENT,
                SnippingShow {
                    data_url,
                    width,
                    height,
                    refine,
                },
            ) {
                eprintln!(
                    "snipping: {} emit failed: {err}",
                    if refine { "refine" } else { "preview" }
                );
            }
        };

        // Small screens: one lossless PNG pass. Until it lands the overlay
        // shows the live screen through the dim veil — crisp — so there is
        // never a soft intermediate image to see.
        if width.max(height) <= crate::capture::SINGLE_PASS_PNG_DIM {
            if let Ok((png, preview_width, preview_height)) = crate::capture::png_preview_from_bgra(
                &bgra,
                width,
                height,
                crate::capture::REFINE_PREVIEW_DIM,
            ) {
                if state.capture.set_preview(
                    png.clone(),
                    preview_width,
                    preview_height,
                    "image/png",
                ) {
                    emit(&png, preview_width, preview_height, "image/png", false);
                    mark(started, "preview");
                    if cfg!(debug_assertions) {
                        eprintln!(
                            "snipping: preview payload {} KB ({}x{})",
                            png.len() / 1024,
                            preview_width,
                            preview_height
                        );
                    }
                }
            }
            return;
        }

        // Large screens: a quick JPEG fill first, then the lossless refine.
        // Fast pass: a small JPEG (bounded size, lands immediately).
        match crate::capture::preview_from_bgra(
            &bgra,
            width,
            height,
            crate::capture::REGION_PREVIEW_DIM,
        ) {
            Ok((jpeg, preview_width, preview_height)) => {
                if !state.capture.set_preview(
                    jpeg.clone(),
                    preview_width,
                    preview_height,
                    "image/jpeg",
                ) {
                    return; // applied or cancelled while encoding
                }
                emit(&jpeg, preview_width, preview_height, "image/jpeg", false);
                mark(started, "preview");
                if cfg!(debug_assertions) {
                    eprintln!(
                        "snipping: preview payload {} KB ({}x{})",
                        jpeg.len() / 1024,
                        preview_width,
                        preview_height
                    );
                }
            }
            Err(_) => return,
        }

        // Refine pass: lossless PNG at native resolution. JPEG's 4:2:2 chroma
        // subsampling reads as slight softness over UI text; PNG is
        // pixel-exact at a size real screens keep modest.
        if let Ok((png, preview_width, preview_height)) = crate::capture::png_preview_from_bgra(
            &bgra,
            width,
            height,
            crate::capture::REFINE_PREVIEW_DIM,
        ) {
            if state
                .capture
                .set_preview(png.clone(), preview_width, preview_height, "image/png")
            {
                emit(&png, preview_width, preview_height, "image/png", true);
                mark(started, "refine");
                if cfg!(debug_assertions) {
                    eprintln!(
                        "snipping: refine payload {} KB ({}x{})",
                        png.len() / 1024,
                        preview_width,
                        preview_height
                    );
                }
            }
        }
    });

    // Dev-only: auto-close so a measurement run never leaves an overlay behind.
    if cfg!(debug_assertions) && std::env::var("ALLI_SNIP_BENCH").is_ok() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            cancel(&app);
        });
    }
    Ok(())
}

/// Hides the overlay (apply or cancel).
pub fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.hide();
    }
}

/// Cancels any open snipping session: drops the frame and hides the overlay.
/// The single cleanup path for cancel, blur, Alt+F4, and window-hide.
pub fn cancel(app: &AppHandle) {
    if let Some(state) = app.try_state::<crate::AppState>() {
        state.capture.clear_frame();
    }
    close(app);
}
