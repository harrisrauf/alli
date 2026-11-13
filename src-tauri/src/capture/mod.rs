//! Screen capture seam (SPEC R21–R23, ADR-0006).
//!
//! Captures live **in memory only**: they are never written to disk, never
//! persisted in SQLite (history keeps a text marker), and never logged. The
//! pipeline here produces a PNG for exactly one model call. The webview only
//! ever sees a window title and dimensions — with one deliberate exception:
//! the user-initiated region-select preview renders the user's own capture
//! in-app from memory (never disk/DB/logs; see decisions-log 2026-10-07).
//!
//! The Win32 glue (PrintWindow/BitBlt) is exercised by the manual QA scenario;
//! the pixel pipeline and geometry are pure and unit-tested.

use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::Mutex;

use serde::Serialize;

pub mod uia;

/// Longest-edge cap for the image sent to the model. Keeps payloads sane on
/// 4K screens while preserving enough detail for screen reading.
pub const MAX_CAPTURE_DIM: u32 = 1920;

/// Longest edge of the region-select preview shown in the app. The full
/// capture stays in memory; only this small JPEG crosses to the webview.
pub const REGION_PREVIEW_DIM: u32 = 1024;
/// Second-pass preview for the snipping overlay: encoded as lossless PNG so
/// the frozen screen reads as sharp as the real thing (the JPEG pass is fixed
/// at 4:2:2 chroma subsampling, which reads as slight softness on UI text).
/// Native resolution for monitors up to 4K; the encode cost is paid once,
/// off-thread, after the overlay is already interactive.
pub const REFINE_PREVIEW_DIM: u32 = 3840;
/// Screens at or below this longest edge get a single lossless PNG pass: the
/// PNG lands quickly enough that a small soft JPEG intermediate would only
/// add a visible blur window (measured ~135 ms of needless softness on a
/// 1080p screen). Larger screens keep the JPEG-first + PNG-refine pair.
pub const SINGLE_PASS_PNG_DIM: u32 = 2560;

/// Capture lifecycle phases carried by the `capture:state` event.
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CapturePhase {
    Capturing,
    Captured,
    Failed,
    Cleared,
    /// The model asked for a capture and the app is waiting for consent (ask mode).
    Requested,
    /// A request was declined by the user or auto-declined (window hidden).
    Declined,
}

#[derive(Clone, Serialize)]
pub struct CaptureStateEvent {
    pub state: CapturePhase,
    pub title: Option<String>,
    pub message: Option<String>,
    /// The assistant message that asked (requested/declined only).
    pub message_id: Option<String>,
}

/// A captured image held for the next model call only.
#[derive(Clone, PartialEq)]
pub struct PendingCapture {
    pub png: Vec<u8>,
    pub title: String,
    pub width: u32,
    pub height: u32,
    /// Where it came from: "manual" (camera button) or "snipping" (screen
    /// selection). The UI uses this to prefill the composer for snips only.
    pub source: String,
}

/// A full-resolution screen frame held while the snipping overlay is open.
/// Kept as raw BGRA so the only encodes on the hot path are the small preview
/// passes; the crop encodes just the selected region afterwards.
pub struct ScreenFrame {
    pub title: String,
    pub bgra: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// Latest preview for the overlay; `preview_mime` says how to label it
    /// (the fast pass is JPEG, the refine pass is PNG).
    pub preview_bytes: Vec<u8>,
    pub preview_mime: String,
    pub preview_width: u32,
    pub preview_height: u32,
}

/// What a model-requested capture should become (R21). Pure and unit-tested:
/// auto must capture without any consent interaction, ask must request, and a
/// hidden window always declines (R23).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureDecision {
    /// Screen capture is off entirely.
    Ignore,
    /// Hidden or minimized: auto-declined.
    Declined,
    /// Ask mode: wait for the user's consent.
    Request,
    /// Auto mode: capture immediately.
    AutoCapture,
}

pub fn capture_decision(
    awareness: crate::persona::ScreenAwareness,
    visible: bool,
) -> CaptureDecision {
    match awareness {
        crate::persona::ScreenAwareness::Off => CaptureDecision::Ignore,
        _ if !visible => CaptureDecision::Declined,
        crate::persona::ScreenAwareness::Ask => CaptureDecision::Request,
        crate::persona::ScreenAwareness::Auto => CaptureDecision::AutoCapture,
    }
}

/// In-memory capture state (managed in `AppState`).
#[derive(Default)]
pub struct CaptureStore {
    pending: Mutex<Option<PendingCapture>>,
    /// Screen frame held only while the snipping overlay is open.
    frame: Mutex<Option<ScreenFrame>>,
    /// Unanswered consent requests: assistant message id -> owning session id
    /// (ask mode). Only the latest request per session is kept.
    requests: Mutex<std::collections::HashMap<String, String>>,
    /// Last foreground window that was not ours — the window the user was
    /// actually using before Alli took focus.
    target: AtomicIsize,
}

impl CaptureStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the current foreground window (Win32 glue) unless it is Alli's.
    /// Only the window handle is read — no input, no titles, nothing stored.
    pub fn note_current_foreground(&self) {
        let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
        let value = hwnd.0 as isize;
        if value != 0 && !is_own_window(value) {
            self.target.store(value, Ordering::Relaxed);
        }
    }

    pub fn target(&self) -> isize {
        self.target.load(Ordering::Relaxed)
    }

    pub fn set_pending(&self, capture: PendingCapture) {
        *self.pending.lock().expect("capture lock poisoned") = Some(capture);
    }

    /// Consumes the pending capture (one model call only).
    pub fn take(&self) -> Option<PendingCapture> {
        self.pending.lock().expect("capture lock poisoned").take()
    }

    pub fn clear(&self) {
        *self.pending.lock().expect("capture lock poisoned") = None;
        *self.frame.lock().expect("capture lock poisoned") = None;
        self.requests.lock().expect("capture lock poisoned").clear();
    }

    /// Records a consent request; only the latest one per session survives.
    pub fn note_request(&self, message_id: &str, session_id: &str) {
        let mut requests = self.requests.lock().expect("capture lock poisoned");
        requests.retain(|_, value| value != session_id);
        requests.insert(message_id.to_string(), session_id.to_string());
    }

    /// Atomically consumes a consent request; answers are accepted exactly once.
    pub fn take_request(&self, message_id: &str) -> Option<String> {
        self.requests
            .lock()
            .expect("capture lock poisoned")
            .remove(message_id)
    }

    pub fn set_frame(&self, frame: ScreenFrame) {
        *self.frame.lock().expect("capture lock poisoned") = Some(frame);
    }

    /// Attaches an asynchronously encoded preview to the stored frame.
    /// Returns false when the frame is gone (apply/cancel won the race), so
    /// the caller can skip its event instead of resurrecting a dead session.
    pub fn set_preview(&self, bytes: Vec<u8>, width: u32, height: u32, mime: &str) -> bool {
        let mut frame = self.frame.lock().expect("capture lock poisoned");
        match frame.as_mut() {
            Some(frame) => {
                frame.preview_bytes = bytes;
                frame.preview_mime = mime.to_string();
                frame.preview_width = width;
                frame.preview_height = height;
                true
            }
            None => false,
        }
    }

    /// A copy of the frame's current preview for the overlay to display,
    /// labelled with its mime type. Empty while the first encode is still
    /// running — the overlay then waits for the `snipping:show` event instead
    /// of painting a bogus image.
    pub fn frame_preview(&self) -> Option<(Vec<u8>, u32, u32, String)> {
        self.frame
            .lock()
            .expect("capture lock poisoned")
            .as_ref()
            .filter(|frame| !frame.preview_bytes.is_empty())
            .map(|frame| {
                (
                    frame.preview_bytes.clone(),
                    frame.preview_width,
                    frame.preview_height,
                    frame.preview_mime.clone(),
                )
            })
    }

    /// Metadata for a pending capture (title, width, height, source).
    pub fn pending_info(&self) -> Option<(String, u32, u32, String)> {
        self.pending
            .lock()
            .expect("capture lock poisoned")
            .as_ref()
            .map(|capture| {
                (
                    capture.title.clone(),
                    capture.width,
                    capture.height,
                    capture.source.clone(),
                )
            })
    }

    pub fn take_frame(&self) -> Option<ScreenFrame> {
        self.frame.lock().expect("capture lock poisoned").take()
    }

    pub fn clear_frame(&self) {
        *self.frame.lock().expect("capture lock poisoned") = None;
    }
}

/// Fits (width, height) into `max_dim` on the longest edge, never upscaling
/// and never collapsing an axis to zero.
pub fn downscale_dims(width: u32, height: u32, max_dim: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest == 0 || longest <= max_dim {
        return (width, height);
    }
    let scale = max_dim as f64 / longest as f64;
    (
        ((width as f64 * scale).round() as u32).max(1),
        ((height as f64 * scale).round() as u32).max(1),
    )
}

/// Window titles are untrusted text: capped and stripped of control characters
/// before they reach the chip or the prompt marker (F3 hygiene).
pub fn sanitize_title(raw: &str) -> String {
    const MAX_TITLE_CHARS: usize = 120;
    let clean: String = raw
        .chars()
        .filter(|character| !character.is_control())
        .collect();
    let clean = clean.trim();
    if clean.is_empty() {
        return "Untitled window".into();
    }
    let mut capped: String = clean.chars().take(MAX_TITLE_CHARS).collect();
    if clean.chars().count() > MAX_TITLE_CHARS {
        capped.push('…');
    }
    capped
}

/// Encodes a 32-bit top-down BGRA buffer (GDI byte order) to PNG, scaled (box
/// filter) to fit `max_dim` on the longest edge. Returns bytes + dimensions.
pub fn encode_png(
    bgra: &[u8],
    width: u32,
    height: u32,
    max_dim: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "capture dimensions overflowed".to_string())?;
    if bgra.len() < expected {
        return Err("capture buffer was shorter than its dimensions".into());
    }

    let (target_w, target_h) = downscale_dims(width, height, max_dim);
    let rgba = if (target_w, target_h) == (width, height) {
        bgra_to_rgba(&bgra[..expected])
    } else {
        downsample_bgra_box(&bgra[..expected], width, height, target_w, target_h)
    };
    let image = image::RgbaImage::from_raw(target_w, target_h, rgba)
        .ok_or_else(|| "capture pixels did not match its dimensions".to_string())?;

    let mut png = Vec::new();
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|err| format!("could not encode the capture: {err}"))?;
    Ok((png, target_w, target_h))
}

/// Converts a 32-bit top-down BGRA buffer (GDI byte order) to PNG bytes.
/// GDI leaves the alpha byte at 0; captures are opaque, so alpha is forced 255.
pub fn png_from_bgra(width: u32, height: u32, bgra: &[u8]) -> Result<Vec<u8>, String> {
    encode_png(bgra, width, height, MAX_CAPTURE_DIM).map(|(png, _, _)| png)
}

/// Lossless preview for the snipping overlay's refine pass (see
/// REFINE_PREVIEW_DIM for why it is PNG rather than JPEG).
pub fn png_preview_from_bgra(
    bgra: &[u8],
    width: u32,
    height: u32,
    max_dim: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    encode_png(bgra, width, height, max_dim)
}

/// True when the window at `hwnd` belongs to this process.
pub fn is_own_window(hwnd_value: isize) -> bool {
    let hwnd = windows::Win32::Foundation::HWND(hwnd_value as *mut std::ffi::c_void);
    let mut pid = 0u32;
    unsafe {
        windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid == std::process::id()
}

/// Captures the window at `hwnd_value` into a pending capture (PNG, title).
/// Runs off the main thread; returns an error string fit for the UI.
pub fn capture_window(hwnd_value: isize) -> Result<PendingCapture, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowTextLengthW, GetWindowTextW, IsIconic, IsWindow, IsWindowVisible,
    };

    let hwnd = HWND(hwnd_value as *mut std::ffi::c_void);
    if hwnd_value == 0 || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err("The window you were using left the screen — try again.".into());
    }
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return Err("The window you were using is hidden — try again.".into());
    }
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Err("The window you were using is minimized — restore it, then try again.".into());
    }

    let length = unsafe { GetWindowTextLengthW(hwnd) }.max(0) as usize;
    let mut title_buffer = vec![0u16; length + 1];
    let copied = unsafe { GetWindowTextW(hwnd, &mut title_buffer) }.max(0) as usize;
    let title = sanitize_title(&String::from_utf16_lossy(&title_buffer[..copied]));

    let (width, height, bgra) = pixels_of_window(hwnd_value)?;
    // Browser chrome (tabs/bookmarks/address bar) is cropped out when UI
    // Automation finds the page area; the full window is the fallback (R22).
    let (width, height, bgra) = apply_document_crop(hwnd_value, width, height, bgra);
    let png = png_from_bgra(width, height, &bgra)?;
    Ok(PendingCapture {
        png,
        title,
        width,
        height,
        source: "manual".into(),
    })
}

/// Screen-space window rectangle from its handle.
fn window_screen_rect(hwnd_value: isize) -> Option<uia::ScreenRect> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let hwnd = HWND(hwnd_value as *mut std::ffi::c_void);
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    Some(uia::ScreenRect {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
    })
}

/// Crops the bitmap to the browser document area when UIA can find one.
fn apply_document_crop(
    hwnd_value: isize,
    width: u32,
    height: u32,
    bgra: Vec<u8>,
) -> (u32, u32, Vec<u8>) {
    let Some(window_rect) = window_screen_rect(hwnd_value) else {
        return (width, height, bgra);
    };
    let Some(document) = uia::document_bounds(hwnd_value) else {
        return (width, height, bgra);
    };
    let Some((x, y, crop_width, crop_height)) = uia::crop_bounds(window_rect, document) else {
        return (width, height, bgra);
    };
    match uia::crop_bgra(width, height, &bgra, x, y, crop_width, crop_height) {
        Ok((cropped_width, cropped_height, cropped)) => (cropped_width, cropped_height, cropped),
        Err(_) => (width, height, bgra),
    }
}

/// Which window a capture should target: the remembered non-Alli window when
/// it is still around, otherwise the current foreground if it is not Alli.
pub fn resolve_target(store: &CaptureStore) -> Result<isize, String> {
    let remembered = store.target();
    if remembered != 0 && window_alive(remembered) {
        return Ok(remembered);
    }
    let foreground =
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }.0 as isize;
    if foreground == 0 {
        return Err("No active window to capture.".into());
    }
    if is_own_window(foreground) {
        return Err("Switch to the window you want Alli to see, then press capture again.".into());
    }
    Ok(foreground)
}

fn window_alive(hwnd_value: isize) -> bool {
    let hwnd = windows::Win32::Foundation::HWND(hwnd_value as *mut std::ffi::c_void);
    unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd)) }.as_bool()
}

/// Fast BGRA→RGBA conversion into a fresh buffer (alpha forced opaque). The
/// chunked `extend_from_slice` form this replaces measured ~560 ms for a
/// 1440p frame in debug builds — that single loop made the snipping overlay
/// crawl, so it is written for indexed writes instead.
fn bgra_to_rgba(bgra: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; bgra.len()];
    let (pixels, _) = bgra.as_chunks::<4>();
    let (targets, _) = out.as_chunks_mut::<4>();
    for (pixel, target) in pixels.iter().zip(targets) {
        target[0] = pixel[2];
        target[1] = pixel[1];
        target[2] = pixel[0];
        target[3] = 255;
    }
    out
}

/// Box-filter downscale straight from BGRA into an RGBA buffer sized
/// `target_width × target_height`. The `image` crate's resize needs a
/// full-size RGBA intermediate first (another 14 MB conversion); this reads
/// the source once and writes only the target pixels.
fn downsample_bgra_box(
    bgra: &[u8],
    width: u32,
    height: u32,
    target_width: u32,
    target_height: u32,
) -> Vec<u8> {
    let mut out = vec![0u8; (target_width as usize) * (target_height as usize) * 4];
    let source_row = width as usize * 4;
    for target_y in 0..target_height {
        let y0 = (target_y as u64 * height as u64 / target_height as u64) as usize;
        let y1 = (((target_y as u64 + 1) * height as u64 / target_height as u64) as usize)
            .max(y0 + 1)
            .min(height as usize);
        for target_x in 0..target_width {
            let x0 = (target_x as u64 * width as u64 / target_width as u64) as usize;
            let x1 = (((target_x as u64 + 1) * width as u64 / target_width as u64) as usize)
                .max(x0 + 1)
                .min(width as usize);
            let (mut blue, mut green, mut red, mut count) = (0u32, 0u32, 0u32, 0u32);
            for y in y0..y1 {
                let mut index = y * source_row + x0 * 4;
                for _x in x0..x1 {
                    blue += bgra[index] as u32;
                    green += bgra[index + 1] as u32;
                    red += bgra[index + 2] as u32;
                    count += 1;
                    index += 4;
                }
            }
            let out_index = (target_y as usize * target_width as usize + target_x as usize) * 4;
            out[out_index] = (blue / count) as u8;
            out[out_index + 1] = (green / count) as u8;
            out[out_index + 2] = (red / count) as u8;
            out[out_index + 3] = 255;
        }
    }
    out
}

/// Downscales a raw BGRA screen frame into a small JPEG for the snipping
/// overlay. This is the only encode on the hot path — the full-resolution
/// frame stays in memory for the crop.
pub fn preview_from_bgra(
    bgra: &[u8],
    width: u32,
    height: u32,
    max_dim: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    preview_from_bgra_q(bgra, width, height, max_dim, 80)
}

/// `preview_from_bgra` with an explicit JPEG quality (the overlay's refine
/// pass trades quality for size differently than the first paint).
pub fn preview_from_bgra_q(
    bgra: &[u8],
    width: u32,
    height: u32,
    max_dim: u32,
    quality: u8,
) -> Result<(Vec<u8>, u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("the capture had no pixels".into());
    }
    let expected = (width as usize) * (height as usize) * 4;
    if bgra.len() < expected {
        return Err("the capture pixels did not match its dimensions".into());
    }
    let bgra = &bgra[..expected];
    let (target_width, target_height) = downscale_dims(width, height, max_dim);
    let rgba = if (target_width, target_height) == (width, height) {
        bgra_to_rgba(bgra)
    } else {
        downsample_bgra_box(bgra, width, height, target_width, target_height)
    };
    let image = image::RgbaImage::from_raw(target_width, target_height, rgba)
        .ok_or_else(|| "the capture pixels did not match its dimensions".to_string())?;
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(
        &mut std::io::Cursor::new(&mut out),
        quality,
    )
    .encode_image(&image::DynamicImage::ImageRgba8(image))
    .map_err(|err| format!("could not encode the preview: {err}"))?;
    Ok((out, target_width, target_height))
}

/// Crops a raw screen frame to the selected region and encodes the pending
/// PNG. Only the selected region is encoded — the expensive step stays small.
pub fn frame_to_pending(
    frame: &ScreenFrame,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<PendingCapture, String> {
    if width < 8 || height < 8 {
        return Err("select a larger region".into());
    }
    let (crop_width, crop_height, cropped) =
        uia::crop_bgra(frame.width, frame.height, &frame.bgra, x, y, width, height)?;
    let png = png_from_bgra(crop_width, crop_height, &cropped)?;
    Ok(PendingCapture {
        png,
        title: frame.title.clone(),
        width: crop_width,
        height: crop_height,
        source: "snipping".into(),
    })
}

/// Scales region-select coordinates (preview pixels) onto the full capture.
pub fn scale_region(
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    preview: (u32, u32),
    full: (u32, u32),
) -> Result<(u32, u32, u32, u32), String> {
    if preview.0 == 0 || preview.1 == 0 || width < 8 || height < 8 {
        return Err("select a larger region".into());
    }
    let scale_x = full.0 as f64 / preview.0 as f64;
    let scale_y = full.1 as f64 / preview.1 as f64;
    let scaled_x = ((x as f64) * scale_x).round() as u32;
    let scaled_y = ((y as f64) * scale_y).round() as u32;
    let scaled_width = ((width as f64) * scale_x).round() as u32;
    let scaled_height = ((height as f64) * scale_y).round() as u32;
    if scaled_x >= full.0 || scaled_y >= full.1 {
        return Err("the selected region falls outside the capture".into());
    }
    let scaled_width = scaled_width.min(full.0 - scaled_x);
    let scaled_height = scaled_height.min(full.1 - scaled_y);
    if scaled_width < 8 || scaled_height < 8 {
        return Err("the selected region is too small".into());
    }
    Ok((scaled_x, scaled_y, scaled_width, scaled_height))
}

/// Captures a physical screen rectangle (the monitor under the cursor) into a
/// raw BGRA buffer. BitBlt straight from the screen DC — no window machinery,
/// no PrintWindow, the fastest path Windows offers. The JPEG previews are
/// encoded separately afterwards so the overlay can appear before any encode.
pub fn capture_screen_bgra(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    let bgra = read_screen_pixels(x, y, width, height)?;
    Ok((bgra, width, height))
}

/// Reads a screen rectangle into a top-down BGRA buffer.
fn read_screen_pixels(x: i32, y: i32, width: u32, height: u32) -> Result<Vec<u8>, String> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HGDIOBJ, SRCCOPY,
    };

    if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
        return Err("the screen has no drawable area.".into());
    }

    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("Could not read the screen surface.".into());
        }
        let memory_dc = CreateCompatibleDC(Some(screen_dc));
        let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        let old = SelectObject(memory_dc, HGDIOBJ(bitmap.0));

        let copied = BitBlt(
            memory_dc,
            0,
            0,
            width as i32,
            height as i32,
            Some(screen_dc),
            x,
            y,
            SRCCOPY,
        )
        .is_ok();

        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        SelectObject(memory_dc, old);
        let lines = GetDIBits(
            memory_dc,
            bitmap,
            0,
            height,
            Some(buffer.as_mut_ptr() as *mut std::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        );

        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory_dc);
        ReleaseDC(None, screen_dc);

        if !copied || lines == 0 {
            return Err("Could not read the screen pixels.".into());
        }
        Ok(buffer)
    }
}

/// GDI capture: PrintWindow renders even occluded windows; BitBlt from the
/// screen is the fallback when a window refuses to render itself.
fn pixels_of_window(hwnd_value: isize) -> Result<(u32, u32, Vec<u8>), String> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, GetWindowDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    /// PW_RENDERFULLCONTENT — render DirectComposition content (Chromium).
    const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

    let hwnd = HWND(hwnd_value as *mut std::ffi::c_void);
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.map_err(|err| err.to_string())?;
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width <= 0 || height <= 0 {
        return Err("The window has no drawable area.".into());
    }

    unsafe {
        let window_dc = GetWindowDC(Some(hwnd));
        if window_dc.is_invalid() {
            return Err("Could not read the window surface.".into());
        }
        let memory_dc = CreateCompatibleDC(Some(window_dc));
        let bitmap = CreateCompatibleBitmap(window_dc, width, height);
        let old = SelectObject(memory_dc, HGDIOBJ(bitmap.0));

        let rendered = PrintWindow(hwnd, memory_dc, PW_RENDERFULLCONTENT).as_bool();
        let mut produced = rendered;
        if !rendered {
            // Some windows (older compositors) only expose their on-screen
            // pixels; copy them at the window's screen position instead.
            let screen_dc = GetDC(None);
            produced = BitBlt(
                memory_dc,
                0,
                0,
                width,
                height,
                Some(screen_dc),
                rect.left,
                rect.top,
                SRCCOPY,
            )
            .is_ok();
            ReleaseDC(None, screen_dc);
        }

        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // Negative height asks for a top-down buffer.
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        // The bitmap must not be selected into a DC when GetDIBits reads it.
        SelectObject(memory_dc, old);
        let lines = GetDIBits(
            memory_dc,
            bitmap,
            0,
            height as u32,
            Some(buffer.as_mut_ptr() as *mut std::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        );

        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory_dc);
        ReleaseDC(Some(hwnd), window_dc);

        if !produced {
            return Err(
                "The window did not render itself and the screen copy failed — try again.".into(),
            );
        }
        if lines == 0 {
            return Err("Could not read the window pixels.".into());
        }
        Ok((width as u32, height as u32, buffer))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downscale_never_upscales_and_keeps_aspect() {
        assert_eq!(downscale_dims(800, 600, 1920), (800, 600));
        assert_eq!(downscale_dims(1920, 1080, 1920), (1920, 1080));
        assert_eq!(downscale_dims(3840, 2160, 1920), (1920, 1080));
        assert_eq!(downscale_dims(1000, 4000, 1920), (480, 1920));
        // Degenerate sizes never collapse to zero.
        assert_eq!(downscale_dims(0, 0, 1920), (0, 0));
        assert_eq!(downscale_dims(1, 5000, 1920), (1, 1920));
    }

    #[test]
    fn bgra_pixels_convert_to_opaque_rgba_png() {
        // 2×1: red then green, GDI byte order (B,G,R,A) with zero alpha.
        let bgra = [0, 0, 255, 0, 0, 255, 0, 0];
        let png = png_from_bgra(2, 1, &bgra).unwrap();
        let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (2, 1));
        assert_eq!(decoded.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(decoded.get_pixel(1, 0).0, [0, 255, 0, 255]);
    }

    #[test]
    fn oversized_captures_are_downscaled_in_the_png() {
        let (width, height) = (4000u32, 2000u32);
        let bgra = vec![10u8; (width as usize) * (height as usize) * 4];
        let png = png_from_bgra(width, height, &bgra).unwrap();
        let decoded = image::load_from_memory(&png).unwrap();
        assert_eq!(decoded.width(), 1920);
        assert_eq!(decoded.height(), 960);
    }

    #[test]
    fn short_buffers_are_rejected() {
        let error = png_from_bgra(4, 4, &[0u8; 10]).unwrap_err();
        assert!(error.contains("shorter"));
    }

    #[test]
    fn titles_are_capped_and_stripped_of_control_characters() {
        assert_eq!(sanitize_title("  Notepad  "), "Notepad");
        assert_eq!(sanitize_title("line\nbreak\ttab"), "linebreaktab");
        assert_eq!(sanitize_title(""), "Untitled window");
        assert_eq!(sanitize_title("   \u{0007}  "), "Untitled window");
        let long = sanitize_title(&"x".repeat(300));
        assert_eq!(long.chars().count(), 121); // 120 chars + ellipsis
        assert!(long.ends_with('…'));
        // Exactly at the cap: no ellipsis, nothing lost.
        let exact = sanitize_title(&"x".repeat(120));
        assert_eq!(exact.chars().count(), 120);
        assert!(!exact.ends_with('…'));
    }

    #[test]
    fn phases_serialize_lowercase() {
        assert_eq!(
            serde_json::to_value(CapturePhase::Captured).unwrap(),
            serde_json::json!("captured")
        );
        assert_eq!(
            serde_json::to_value(CapturePhase::Cleared).unwrap(),
            serde_json::json!("cleared")
        );
        assert_eq!(
            serde_json::to_value(CapturePhase::Requested).unwrap(),
            serde_json::json!("requested")
        );
        assert_eq!(
            serde_json::to_value(CapturePhase::Declined).unwrap(),
            serde_json::json!("declined")
        );
    }

    #[test]
    fn frame_crops_encode_only_the_selected_region() {
        let (width, height) = (64u32, 48u32);
        let frame = ScreenFrame {
            title: "Screen selection".into(),
            bgra: vec![90u8; (width as usize) * (height as usize) * 4],
            width,
            height,
            preview_bytes: vec![],
            preview_mime: String::new(),
            preview_width: 64,
            preview_height: 48,
        };

        let pending = frame_to_pending(&frame, 10, 5, 20, 30).unwrap();
        assert_eq!((pending.width, pending.height), (20, 30));
        assert_eq!(pending.source, "snipping");
        let decoded = image::load_from_memory(&pending.png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (20, 30));
    }

    #[test]
    fn frame_crops_reject_bad_rectangles() {
        let frame = ScreenFrame {
            title: "Screen selection".into(),
            bgra: vec![0u8; 16 * 16 * 4],
            width: 16,
            height: 16,
            preview_bytes: vec![],
            preview_mime: String::new(),
            preview_width: 16,
            preview_height: 16,
        };
        // Too small to be a deliberate selection.
        assert!(frame_to_pending(&frame, 0, 0, 4, 4).is_err());
        // Out of bounds.
        assert!(frame_to_pending(&frame, 10, 10, 20, 20).is_err());
        // Empty selection.
        assert!(frame_to_pending(&frame, 0, 0, 0, 8).is_err());
    }

    #[test]
    fn consent_requests_are_consumed_once_and_bounded_per_session() {
        let store = CaptureStore::new();
        store.note_request("m1", "s1");
        store.note_request("m2", "s1"); // replaces the older request for s1
        assert!(store.take_request("m1").is_none(), "older request is gone");
        assert_eq!(store.take_request("m2").as_deref(), Some("s1"));
        assert!(store.take_request("m2").is_none(), "second answer rejected");

        store.note_request("m3", "s2");
        store.clear();
        assert!(
            store.take_request("m3").is_none(),
            "hide clears pending asks"
        );
    }

    #[test]
    fn frame_crops_enforce_each_boundary_independently() {
        let frame = ScreenFrame {
            title: "Screen selection".into(),
            bgra: vec![0u8; 16 * 16 * 4],
            width: 16,
            height: 16,
            preview_bytes: vec![],
            preview_mime: String::new(),
            preview_width: 16,
            preview_height: 16,
        };
        // Each minimum axis is checked on its own (the other axis in bounds).
        assert!(frame_to_pending(&frame, 0, 0, 4, 10).is_err()); // width too small only
        assert!(frame_to_pending(&frame, 0, 0, 10, 4).is_err()); // height too small only
                                                                 // Exact-boundary success (x + width == image_width).
        let pending = frame_to_pending(&frame, 8, 8, 8, 8).unwrap();
        assert_eq!((pending.width, pending.height), (8, 8));
        // Either axis out of bounds is rejected, not just both together.
        assert!(frame_to_pending(&frame, 9, 0, 8, 8).is_err()); // x over, y fine
        assert!(frame_to_pending(&frame, 0, 9, 8, 8).is_err()); // y over, x fine
    }

    #[test]
    fn frames_are_stored_consumed_and_cleared() {
        let store = CaptureStore::new();
        let frame = || ScreenFrame {
            title: "Screen selection".into(),
            bgra: vec![9],
            width: 8,
            height: 8,
            preview_bytes: vec![1],
            preview_mime: "image/jpeg".into(),
            preview_width: 4,
            preview_height: 4,
        };
        store.set_frame(frame());
        assert_eq!(store.take_frame().expect("frame").title, "Screen selection");
        assert!(store.take_frame().is_none(), "frame consumed once");
        store.set_frame(frame());
        store.clear_frame();
        assert!(store.take_frame().is_none(), "cleared frame is gone");
        store.set_frame(frame());
        store.set_pending(PendingCapture {
            png: vec![1],
            title: "Doc".into(),
            width: 2,
            height: 2,
            source: "manual".into(),
        });
        store.clear();
        assert!(store.take_frame().is_none(), "hide clears frames too");
        assert!(store.take().is_none(), "hide clears pending too");
    }

    #[test]
    fn capture_decisions_cover_every_mode() {
        use crate::persona::ScreenAwareness;

        assert_eq!(
            capture_decision(ScreenAwareness::Off, true),
            CaptureDecision::Ignore
        );
        assert_eq!(
            capture_decision(ScreenAwareness::Off, false),
            CaptureDecision::Ignore
        );
        assert_eq!(
            capture_decision(ScreenAwareness::Ask, false),
            CaptureDecision::Declined
        );
        assert_eq!(
            capture_decision(ScreenAwareness::Auto, false),
            CaptureDecision::Declined
        );
        assert_eq!(
            capture_decision(ScreenAwareness::Ask, true),
            CaptureDecision::Request
        );
        // Auto never asks: one continuous reply, no consent interaction.
        assert_eq!(
            capture_decision(ScreenAwareness::Auto, true),
            CaptureDecision::AutoCapture
        );
    }

    #[test]
    fn screen_previews_are_small_jpegs_at_bounded_dimensions() {
        let (width, height) = (2000u32, 1000u32);
        let bgra = vec![120u8; (width as usize) * (height as usize) * 4];

        let (jpeg, preview_width, preview_height) =
            preview_from_bgra(&bgra, width, height, 1024).unwrap();
        assert!(jpeg.len() < bgra.len() / 8, "preview should be tiny");
        assert_eq!((preview_width, preview_height), (1024, 512));
        let decoded = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1024, 512));

        // Never upsizes.
        let small = vec![0u8; 64 * 32 * 4];
        let (_, small_w, small_h) = preview_from_bgra(&small, 64, 32, 1024).unwrap();
        assert_eq!((small_w, small_h), (64, 32));

        // Empty frames are rejected.
        assert!(preview_from_bgra(&[], 0, 0, 1024).is_err());
    }

    #[test]
    fn png_refine_preview_is_lossless_and_capped() {
        let (width, height) = (800u32, 400u32);
        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        for (index, pixel) in bgra.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let x = (index as u32) % width;
            pixel[0] = 200; // blue (constant)
            pixel[1] = 40; // green (constant)
            pixel[2] = (x % 256) as u8; // red carries x (BGRA byte order)
            pixel[3] = 0; // GDI leaves alpha at 0; the encoder must force it opaque
        }

        let (png, preview_width, preview_height) =
            png_preview_from_bgra(&bgra, width, height, 3840).unwrap();
        assert_eq!((preview_width, preview_height), (width, height)); // native: never upscales
        let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
        let pixel = decoded.get_pixel(3, 2).0;
        assert_eq!(pixel[3], 255);
        assert_eq!(pixel[0], 3); // lossless: red channel carries x

        let (_, capped_width, capped_height) =
            png_preview_from_bgra(&bgra, width, height, 400).unwrap();
        assert_eq!((capped_width, capped_height), (400, 200));
    }

    /// Env-gated timing harness for the snipping hot path (ALLI_BENCH=1).
    /// Kept as a test so the numbers are reproducible and the alloy never
    /// hides behind a claim: the overlay must show instantly, so every hot
    /// step is measured here after touching it.
    #[test]
    fn bench_preview_hot_path() {
        if std::env::var("ALLI_BENCH").is_err() {
            return;
        }
        let (w, h) = (2560u32, 1440u32);
        let mut bgra = Vec::with_capacity((w as usize) * (h as usize) * 4);
        for y in 0..h {
            for x in 0..w {
                let v = ((x * 13 + y * 7) % 251) as u8;
                bgra.extend_from_slice(&[v, v.wrapping_add(37), v.wrapping_add(91), 255]);
            }
        }
        let start = std::time::Instant::now();
        let mut rgba = Vec::with_capacity(bgra.len());
        for pixel in bgra.as_chunks::<4>().0 {
            rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], 255]);
        }
        eprintln!(
            "bgra->rgba legacy loop: {} ms ({} MB out)",
            start.elapsed().as_millis(),
            rgba.len() / 1_048_576
        );
        let start = std::time::Instant::now();
        let _fast = bgra_to_rgba(&bgra);
        eprintln!("bgra->rgba fast loop: {} ms", start.elapsed().as_millis());
        for (dim, quality) in [(1024u32, 80u8), (1280, 80), (2560, 75), (2560, 80)] {
            let start = std::time::Instant::now();
            let (jpeg, pw, ph) = preview_from_bgra_q(&bgra, w, h, dim, quality).unwrap();
            eprintln!(
                "preview dim={dim} q={quality} -> {pw}x{ph}: {} ms, {} KB",
                start.elapsed().as_millis(),
                jpeg.len() / 1024
            );
        }
        let start = std::time::Instant::now();
        let png = png_from_bgra(w, h, &bgra).unwrap();
        eprintln!(
            "png refine {w}x{h}: {} ms, {} KB",
            start.elapsed().as_millis(),
            png.len() / 1024
        );
        let start = std::time::Instant::now();
        match read_screen_pixels(0, 0, w, h) {
            Ok(pixels) => eprintln!(
                "read_screen_pixels {w}x{h}: {} ms ({} MB)",
                start.elapsed().as_millis(),
                pixels.len() / 1_048_576
            ),
            Err(err) => eprintln!("read_screen_pixels skipped: {err}"),
        }
    }

    #[test]
    fn region_coordinates_scale_from_preview_to_full_capture() {
        // 2000×1000 full, 1000×500 preview: exactly 2×.
        let (x, y, w, h) = scale_region(10, 20, 100, 80, (1000, 500), (2000, 1000)).unwrap();
        assert_eq!((x, y, w, h), (20, 40, 200, 160));

        // Clamps to the full capture's edge.
        let (x, y, w, h) = scale_region(990, 490, 100, 100, (1000, 500), (2000, 1000)).unwrap();
        assert_eq!((x, y), (1980, 980));
        assert!(y + h <= 1000 && x + w <= 2000);

        // Bad inputs are rejected.
        assert!(scale_region(0, 0, 4, 4, (1000, 500), (2000, 1000)).is_err());
        assert!(scale_region(0, 0, 100, 80, (0, 0), (2000, 1000)).is_err());
        assert!(scale_region(1000, 0, 100, 80, (1000, 500), (2000, 1000)).is_err());
    }

    #[test]
    fn cancel_keeps_a_pending_capture() {
        let store = CaptureStore::new();
        store.set_pending(PendingCapture {
            png: vec![1],
            title: "Screen selection".into(),
            width: 4,
            height: 4,
            source: "snipping".into(),
        });
        // The cancel path clears the frame but must never drop the chip.
        store.set_frame(ScreenFrame {
            title: "Screen selection".into(),
            bgra: vec![0],
            width: 1,
            height: 1,
            preview_bytes: vec![],
            preview_mime: String::new(),
            preview_width: 1,
            preview_height: 1,
        });
        store.clear_frame();
        assert!(store.take_frame().is_none());
        assert!(store.take().is_some(), "pending capture survives cancel");
    }

    #[test]
    fn the_target_handle_is_reported() {
        let store = CaptureStore::new();
        assert_eq!(store.target(), 0);
        store.target.store(4242, Ordering::Relaxed);
        assert_eq!(store.target(), 4242);
    }

    #[test]
    fn pending_captures_are_consumed_once() {
        let store = CaptureStore::new();
        assert!(store.take().is_none());
        store.set_pending(PendingCapture {
            png: vec![1, 2, 3],
            title: "Notepad".into(),
            width: 10,
            height: 10,
            source: "manual".into(),
        });
        let taken = store.take().expect("pending capture");
        assert_eq!(taken.title, "Notepad");
        assert!(store.take().is_none(), "second take must be empty");
    }
}
