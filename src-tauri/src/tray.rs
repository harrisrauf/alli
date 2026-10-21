//! System tray: left-click toggles the compact popup (hide only when focused,
//! otherwise bring forward); right-click menu carries Show compact / New Chat
//! / Settings / Quit.

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter,
};

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItemBuilder::with_id("show_compact", "Show compact").build(app)?;
    let new_chat = MenuItemBuilder::with_id("new_chat", "New Chat").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&show, &new_chat, &settings, &quit])
        .build()?;

    let mut builder = TrayIconBuilder::with_id("alli-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show_compact" => {
                let _ = crate::windows::show_compact(app);
            }
            "new_chat" => {
                let _ = app.emit("tray:new-chat", ());
            }
            "settings" => {
                let _ = crate::windows::expand(app);
                let _ = crate::windows::show_compact(app);
            }
            "quit" => {
                crate::windows::save_geometry(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                // Same first-press-brings-forward behavior as the chord.
                crate::windows::summon_toggle(app);
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

/// Idle/active tray state (PLAN M0 step 4). M1 turns this into the streaming dot.
pub fn set_activity(app: &AppHandle, active: bool) {
    if let Some(tray) = app.tray_by_id("alli-tray") {
        let label = if active {
            "Alli — working…"
        } else {
            "Alli"
        };
        let _ = tray.set_tooltip(Some(label));
    }
}
