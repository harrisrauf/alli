mod attachments;
mod autostart;
mod capture;
mod chat;
mod commands;
pub mod context;
mod db;
mod export;
mod hotkey;
mod http;
mod persona;
mod providers;
mod reader;
mod search;
mod secrets;
mod selection;
mod skills;
mod snipping;
mod tray;
mod updater;
mod windows;

use std::path::PathBuf;
use tauri::{Emitter, Manager, WindowEvent};

pub struct AppState {
    pub db: db::Database,
    pub chat: chat::ChatState,
    /// Screen-capture state: memory-only pending image + last foreign window
    /// handle (only the handle is tracked — never input, F4/F5).
    pub capture: capture::CaptureStore,
    /// User-chosen file attachments for the next send (R37): memory-only,
    /// capped, dropped when the turn consumes them.
    pub attachments: attachments::AttachmentStore,
    /// Background update check: the staged (downloaded, verified) update.
    pub update: updater::UpdateStore,
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(dir) = std::env::var("ALLI_DATA_DIR") {
        return PathBuf::from(dir);
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Registers the global chords. Returns the labels that failed so the UI can
/// say which one is taken. The summon chord comes from the stored setting
/// (Settings → Shortcuts), defaulting to Alt+Shift+A.
fn register_shortcuts(app: &tauri::AppHandle) -> Vec<String> {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

    let summon = hotkey::current_summon(app);
    let summon_label = app
        .try_state::<AppState>()
        .and_then(|state| {
            state
                .db
                .get_setting(hotkey::SUMMON_SETTING_KEY)
                .ok()
                .flatten()
        })
        .unwrap_or_else(|| hotkey::DEFAULT_SHORTCUT_LABEL.to_string());
    let mut failed = Vec::new();
    let chords = [
        (summon, summon_label),
        (
            Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyS),
            hotkey::CAPTURE_SHORTCUT_LABEL.to_string(),
        ),
        (
            Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyC),
            hotkey::QUICK_COPY_SHORTCUT_LABEL.to_string(),
        ),
    ];
    for (shortcut, label) in chords {
        if let Err(err) = app.global_shortcut().register(shortcut) {
            eprintln!("failed to register {label}: {err}");
            failed.push(label);
        }
    }
    failed
}

fn init_db(app: &tauri::AppHandle) -> db::Database {
    let dir = data_dir(app);

    let result = std::fs::create_dir_all(&dir)
        .map_err(|err| err.to_string())
        .and_then(|_| db::Database::open(&dir.join("alli.db")).map_err(|err| err.to_string()))
        .and_then(|database| {
            database
                .migrate()
                .map_err(|err| err.to_string())
                .map(|_| database)
        });

    let database = match result {
        Ok(database) => database,
        Err(err) => {
            // Never panic the resident app because local storage is unavailable:
            // fall back to in-memory storage and surface the problem in the UI.
            eprintln!("alli: database unavailable ({err}); using in-memory storage");
            let database =
                db::Database::open_in_memory().expect("in-memory database must be creatable");
            let _ = database.migrate();
            let _ = database.set_setting(
                "startup.error",
                &format!("Local storage is unavailable ({err}). Changes will not be saved."),
            );
            database
        }
    };

    // Built-in skills ship with the app; seeding is idempotent and never
    // overwrites a user's enable/disable choice (R25).
    if let Err(err) = skills::seed_builtins(&database) {
        eprintln!("alli: built-in skills could not be seeded ({err})");
    }

    database
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // A second launch is an explicit "open the app": expanded, like a
            // desktop/Start-menu launch, and surfaced (not left in the tray).
            let _ = windows::launch_expanded(app);
            let _ = app.emit(hotkey::CHORD_EVENT, ());
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            // The login launch is marked so the app stays in the tray instead
            // of opening a window at every sign-in.
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    // The summon chord is the (rebindable) stored shortcut —
                    // matched in full, never by key alone, so a rebound chord
                    // keeps working. Alt+Shift+S = screen selection into the
                    // chat; Alt+Shift+C = quick-copy. Nothing else is observed
                    // (F5).
                    let pressed = *shortcut;
                    if pressed == hotkey::current_summon(app) {
                        // Bring forward on the first press; hide only when
                        // the window is already focused (owner report).
                        windows::summon_toggle(app);
                        let _ = app.emit(hotkey::CHORD_EVENT, ());
                        return;
                    }
                    match hotkey::fixed_action(&pressed) {
                        Some(hotkey::HotkeyAction::Snipping) => snipping::start(app),
                        Some(hotkey::HotkeyAction::QuickCopy) => {
                            // Grab while the other app still has focus, then
                            // raise Alli and hand the text over. The popup is
                            // raised eagerly if the copy is slow (or there is
                            // no selection) — it must never wait on the
                            // clipboard; the prefill follows when it lands.
                            let worker_app = app.clone();
                            std::thread::spawn(move || {
                                let pending_app = worker_app.clone();
                                let text = selection::grab_selection(move || {
                                    let show_app = pending_app.clone();
                                    let _ = pending_app.run_on_main_thread(move || {
                                        let _ = windows::show_compact(&show_app);
                                    });
                                });
                                let ui_app = worker_app.clone();
                                let _ = worker_app.run_on_main_thread(move || {
                                    // Idempotent when the eager raise already
                                    // happened; guarantees a popup on every path.
                                    let _ = windows::show_compact(&ui_app);
                                    let _ = ui_app.emit(
                                        "selection:prefill",
                                        selection::SelectionPrefill {
                                            text: text.unwrap_or_default(),
                                        },
                                    );
                                });
                            });
                        }
                        None => {}
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            commands::settings_get,
            commands::settings_all,
            commands::settings_set,
            commands::autostart_get,
            commands::autostart_set,
            commands::attachments_pick,
            commands::attachments_add_image,
            commands::attachments_remove,
            commands::attachments_info,
            commands::window_pin_set,
            commands::window_expand,
            commands::window_toggle_size,
            commands::window_hide,
            commands::ui_ready,
            commands::chat_maybe_compact,
            commands::hotkey_set,
            commands::app_version,
            commands::update_ready,
            commands::update_install,
            commands::providers_list,
            commands::provider_upsert,
            commands::provider_delete,
            commands::provider_test,
            commands::models_fetch,
            commands::sessions_list,
            commands::session_create,
            commands::session_rename,
            commands::session_delete,
            commands::session_set_model,
            commands::messages_list,
            commands::search_messages,
            commands::skills_list,
            commands::skills_import,
            commands::skills_set_enabled,
            commands::skills_delete,
            commands::search_key_set,
            commands::search_key_has,
            commands::message_send,
            commands::message_stop,
            commands::message_regenerate,
            commands::message_edit_resubmit,
            commands::transcript_export,
            commands::capture_request,
            commands::capture_pending_clear,
            commands::capture_consent,
            commands::snipping_info,
            commands::snipping_apply,
            commands::snipping_cancel,
            commands::capture_pending_info,
            commands::transcribe,
            commands::stt_key_set,
            commands::stt_key_has
        ])
        .setup(|app| {
            let database = init_db(app.handle());

            // SPEC R2: launch at sign in is on by default. Reconcile the stored
            // intent against the real registry state every launch, so a vanished
            // or stale entry heals instead of staying broken forever (release
            // builds only; a dev binary never touches the login entry).
            autostart::reconcile(app.handle(), &database);

            app.manage(AppState {
                db: database,
                chat: chat::ChatState::new(),
                capture: capture::CaptureStore::new(),
                attachments: attachments::AttachmentStore::default(),
                update: updater::UpdateStore::new(),
            });

            // R29: check for updates shortly after launch, then every 6 h.
            updater::spawn_background_checks(app.handle().clone());

            // Track the last non-Alli foreground window (handle only, no input);
            // captures target it so clicking "capture" in Alli still captures
            // the window the user was actually looking at.
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut interval = tokio::time::interval(std::time::Duration::from_millis(800));
                    loop {
                        interval.tick().await;
                        if let Some(state) = handle.try_state::<AppState>() {
                            state.capture.note_current_foreground();
                        }
                    }
                });
            }
            tray::setup_tray(app.handle())?;
            tray::set_activity(app.handle(), false);

            // The snipping overlay is a second WebView2. Pre-create it after
            // the main window has had time to paint, never on the startup path;
            // the first snip creates it on demand if the user beats this timer.
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2000));
                    let inner = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if let Err(err) = snipping::create_window(&inner) {
                            eprintln!("alli: overlay pre-create failed: {err}");
                        }
                    });
                });
            }
            // Dev diagnostic: the overlay page acks each pass it painted.
            {
                use tauri::Listener as _;
                let ack_handle = app.handle().clone();
                ack_handle.listen("snipping:ack", move |event| {
                    if cfg!(debug_assertions) {
                        eprintln!("snipping: page ack {}", event.payload());
                    }
                });
            }

            // Voice input needs the microphone; answer WebView2's permission
            // request for our own window (see windows::allow_capture_permissions).
            #[cfg(target_os = "windows")]
            windows::allow_capture_permissions(app.handle());

            for chord in register_shortcuts(app.handle()) {
                let _ = app.handle().emit(
                    hotkey::CONFLICT_EVENT,
                    hotkey::HotkeyConflict {
                        message: format!(
                            "{chord} could not be registered (it may be taken by another app)."
                        ),
                    },
                );
            }

            windows::restore_geometry(app.handle())?;

            // An explicit launch (desktop shortcut, Start menu, a second
            // launch handled by single-instance) opens expanded, but only once
            // the frontend has painted. The transparent window must never show
            // an empty frame, and setup must never sleep waiting for WebView2.
            // The marked login launch (`--autostart`) stays silently in the tray.
            if !std::env::args().any(|arg| arg == "--autostart") {
                windows::queue_launch_when_ready(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if window.label() == snipping::WINDOW_LABEL {
                    // Alt+F4 on the overlay is a cancel, never a close.
                    snipping::cancel(window.app_handle());
                } else {
                    // Route through the single hide path so the pending capture
                    // is cleared (F4) on the title-bar close too.
                    let _ = windows::hide_compact(window.app_handle());
                    windows::save_geometry(window.app_handle());
                }
            }
            WindowEvent::Moved(_) if window.label() != snipping::WINDOW_LABEL => {
                windows::save_geometry_throttled(window.app_handle());
            }
            WindowEvent::Focused(false) if window.label() == snipping::WINDOW_LABEL => {
                // Clicking another monitor's window strands a per-monitor
                // overlay; losing focus means the user moved on — cancel.
                snipping::cancel(window.app_handle());
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
