//! Browser chrome cropping via Windows UI Automation (SPEC R22).
//!
//! The active window's captured bitmap is cropped to the document area
//! (control type = Document) so captures never include tabs, bookmarks, or the
//! address bar. Every step is best-effort: any failure falls back to the full
//! window, which is always valid.

use windows::core::Interface;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, TreeScope_Descendants, UIA_ControlTypePropertyId,
    UIA_DocumentControlTypeId,
};

/// A screen-space rectangle (left, top, width, height).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl ScreenRect {
    /// Intersection with another rect; None when they do not overlap.
    pub fn intersect(&self, other: &ScreenRect) -> Option<ScreenRect> {
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = (self.x + self.width).min(other.x + other.width);
        let bottom = (self.y + self.height).min(other.y + other.height);
        if right <= left || bottom <= top {
            return None;
        }
        Some(ScreenRect {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        })
    }
}

/// Maps a document rect (screen space) into bitmap-local coordinates of a
/// window captured at `window`; None when the crop is degenerate.
pub fn crop_bounds(window: ScreenRect, document: ScreenRect) -> Option<(u32, u32, u32, u32)> {
    let overlap = document.intersect(&window)?;
    // The document must cover a sane share of the window; tiny or stray
    // matches (e.g. a page element mis-typed as Document) are ignored.
    if overlap.width < 64 || overlap.height < 64 {
        return None;
    }
    let window_area = (window.width.max(1) as i64) * (window.height.max(1) as i64);
    let overlap_area = (overlap.width as i64) * (overlap.height as i64);
    if overlap_area * 100 < window_area * 25 {
        return None; // under 25% of the window: not a page area
    }
    Some((
        (overlap.x - window.x) as u32,
        (overlap.y - window.y) as u32,
        overlap.width as u32,
        overlap.height as u32,
    ))
}

/// Crops a top-down BGRA buffer; returns the cropped dimensions and pixels.
pub fn crop_bgra(
    width: u32,
    height: u32,
    bgra: &[u8],
    x: u32,
    y: u32,
    crop_width: u32,
    crop_height: u32,
) -> Result<(u32, u32, Vec<u8>), String> {
    if crop_width == 0 || crop_height == 0 {
        return Err("the selected region is empty".into());
    }
    if x + crop_width > width || y + crop_height > height {
        return Err("the selected region falls outside the capture".into());
    }
    let stride = (width as usize) * 4;
    let row = (crop_width as usize) * 4;
    let mut out = Vec::with_capacity(row * (crop_height as usize));
    for row_index in y..(y + crop_height) {
        let start = (row_index as usize) * stride + (x as usize) * 4;
        out.extend_from_slice(&bgra[start..start + row]);
    }
    Ok((crop_width, crop_height, out))
}

/// The browser document bounds for `hwnd_value` in screen coordinates, when
/// UI Automation can find them. Best-effort: None on any failure.
pub fn document_bounds(hwnd_value: isize) -> Option<ScreenRect> {
    if hwnd_value == 0 {
        return None;
    }
    unsafe {
        // MTA is appropriate for a worker thread; ignore "already initialized"
        // (S_FALSE / RPC_E_CHANGED_MODE) and only uninitialize when we did.
        let initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let result = document_bounds_inner(hwnd_value);
        if initialized {
            CoUninitialize();
        }
        result
    }
}

fn document_bounds_inner(hwnd_value: isize) -> Option<ScreenRect> {
    unsafe {
        let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL).ok()?;
        let hwnd = windows::Win32::Foundation::HWND(hwnd_value as *mut std::ffi::c_void);
        let root = automation.ElementFromHandle(hwnd).ok()?;

        let value = VARIANT::from(UIA_DocumentControlTypeId.0);
        let condition = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &value)
            .ok()?;
        let document = root.FindFirst(TreeScope_Descendants, &condition).ok()?;
        if document.as_raw().is_null() {
            return None;
        }
        let rect = document.CurrentBoundingRectangle().ok()?;
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0 || height <= 0 {
            return None;
        }
        Some(ScreenRect {
            x: rect.left,
            y: rect.top,
            width,
            height,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_bounds_maps_screen_space_to_bitmap_space() {
        let window = ScreenRect {
            x: 100,
            y: 50,
            width: 1000,
            height: 800,
        };
        // Document inset by the browser chrome.
        let document = ScreenRect {
            x: 100,
            y: 120,
            width: 1000,
            height: 730,
        };
        let (x, y, w, h) = crop_bounds(window, document).unwrap();
        assert_eq!((x, y, w, h), (0, 70, 1000, 730));
    }

    #[test]
    fn crop_bounds_clamps_partially_offscreen_documents() {
        let window = ScreenRect {
            x: 0,
            y: 0,
            width: 800,
            height: 600,
        };
        let document = ScreenRect {
            x: -100,
            y: 50,
            width: 900,
            height: 500,
        };
        let (x, y, w, h) = crop_bounds(window, document).unwrap();
        assert_eq!((x, y, w, h), (0, 50, 800, 500));
    }

    #[test]
    fn crop_bounds_rejects_tiny_or_stray_documents() {
        let window = ScreenRect {
            x: 0,
            y: 0,
            width: 1000,
            height: 800,
        };
        // Too small to be a page.
        assert!(crop_bounds(
            window,
            ScreenRect {
                x: 10,
                y: 10,
                width: 40,
                height: 40
            }
        )
        .is_none());
        // Under a quarter of the window.
        assert!(crop_bounds(
            window,
            ScreenRect {
                x: 10,
                y: 10,
                width: 400,
                height: 400
            }
        )
        .is_none());
        // No overlap at all.
        assert!(crop_bounds(
            window,
            ScreenRect {
                x: 2000,
                y: 2000,
                width: 500,
                height: 500
            }
        )
        .is_none());
    }

    #[test]
    fn crop_bgra_extracts_the_region_rows() {
        // 3×2 image, one byte-tag per pixel channel group for readability.
        #[rustfmt::skip]
        let bgra = [
            1, 0, 0, 255,  2, 0, 0, 255,  3, 0, 0, 255,
            4, 0, 0, 255,  5, 0, 0, 255,  6, 0, 0, 255,
        ];
        let (w, h, out) = crop_bgra(3, 2, &bgra, 1, 0, 2, 2).unwrap();
        assert_eq!((w, h), (2, 2));
        assert_eq!(out.len(), 16);
        assert_eq!(&out[0..4], &[2, 0, 0, 255]);
        assert_eq!(&out[4..8], &[3, 0, 0, 255]);
        assert_eq!(&out[8..12], &[5, 0, 0, 255]);
        assert_eq!(&out[12..16], &[6, 0, 0, 255]);
    }

    #[test]
    fn crop_bgra_rejects_out_of_bounds_selections() {
        let bgra = vec![0u8; 4 * 4 * 4];
        assert!(crop_bgra(4, 4, &bgra, 3, 3, 2, 2).is_err());
        assert!(crop_bgra(4, 4, &bgra, 0, 0, 0, 2).is_err());
    }
}
