//! Tauri command surface: thin, typed wrappers over db/chat/providers/secrets.

use crate::chat;
use crate::db::{Message, SearchHit, Session, Skill};
use crate::providers::ModelInfo;
use crate::secrets;
use crate::AppState;
use serde::Serialize;
use std::collections::BTreeMap;
use tauri::Manager;
use uuid::Uuid;

const DEFAULT_TITLE: &str = "New chat";
/// A single message is user prose; anything past this is a paste accident or a
/// hostile payload, not a question.
const MAX_MESSAGE_CHARS: usize = 200_000;

#[derive(Serialize)]
pub struct ProviderView {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub has_key: bool,
    pub is_default: bool,
}

fn provider_setting(id: &str, field: &str) -> String {
    format!("provider.{id}.{field}")
}

fn require_base_url(state: &tauri::State<'_, AppState>, id: &str) -> Result<String, String> {
    state
        .db
        .get_setting(&provider_setting(id, "base_url"))
        .map_err(|err| err.to_string())?
        .ok_or_else(|| format!("provider '{id}' is not configured"))
}

// --- app settings + window ------------------------------------------------

#[tauri::command]
pub fn settings_get(state: tauri::State<AppState>, key: String) -> Result<Option<String>, String> {
    state.db.get_setting(&key).map_err(|err| err.to_string())
}

/// The startup batch: every setting in one IPC round trip.
#[tauri::command]
pub fn settings_all(state: tauri::State<AppState>) -> Result<BTreeMap<String, String>, String> {
    state.db.all_settings().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn settings_set(
    state: tauri::State<AppState>,
    key: String,
    value: String,
) -> Result<(), String> {
    // The renderer may write interface state, but egress targets have rules:
    // provider endpoints change only through the provider form (one seam), and
    // endpoint URLs must be https (plain http only for this machine).
    if key.starts_with("provider.") {
        return Err("provider settings are managed through the provider form".into());
    }
    if matches!(key.as_str(), "stt.base_url" | "search.searxng_url") && !value.trim().is_empty() {
        crate::http::validate_endpoint(&value)?;
    }
    state
        .db
        .set_setting(&key, &value)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn window_pin_set(
    app: tauri::AppHandle,
    state: tauri::State<AppState>,
    pinned: bool,
) -> Result<(), String> {
    crate::windows::set_pinned(&app, pinned).map_err(|err| err.to_string())?;
    state
        .db
        .set_setting("window.pin", if pinned { "true" } else { "false" })
        .map_err(|err| err.to_string())
}

/// Launch-at-sign-in state for Settings (R2): the stored intent plus the real
/// registry state, so the row can explain a Windows-level block.
#[tauri::command]
pub fn autostart_get(
    app: tauri::AppHandle,
    state: tauri::State<AppState>,
) -> crate::autostart::Status {
    crate::autostart::status(&app, &state.db)
}

#[tauri::command]
pub fn autostart_set(
    app: tauri::AppHandle,
    state: tauri::State<AppState>,
    enabled: bool,
) -> Result<crate::autostart::Status, String> {
    crate::autostart::set(&app, &state.db, enabled)
}

/// Rebind the summon chord (Settings → Shortcuts). The old chord is restored
/// when the new one cannot be registered, so Alli is never left unsummonable.
#[tauri::command]
pub fn hotkey_set(
    app: tauri::AppHandle,
    state: tauri::State<AppState>,
    chord: String,
) -> Result<String, String> {
    let chord = chord.trim().to_string();
    crate::hotkey::rebind_summon(&app, &chord)?;
    state
        .db
        .set_setting(crate::hotkey::SUMMON_SETTING_KEY, &chord)
        .map_err(|err| err.to_string())?;
    Ok(chord)
}

/// Called by the frontend when a reply settles; condenses older context in the
/// background when the next prompt would cross the compaction threshold.
#[tauri::command]
pub fn chat_maybe_compact(app: tauri::AppHandle, session_id: String) {
    crate::chat::maybe_compact_after_turn(&app, &session_id);
}

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub fn update_ready(state: tauri::State<AppState>) -> Option<String> {
    state.update.version()
}

/// Apply the staged update. The NSIS updater installs the new version and
/// relaunches the app (`restart_after_install` stays on), so this call exits
/// the process by design — the UI only shows the chip while idle.
#[tauri::command]
pub fn update_install(state: tauri::State<AppState>) -> Result<(), String> {
    let Some(staged) = state.update.take() else {
        return Err("No update is ready.".into());
    };
    staged
        .update
        .install(&staged.bytes)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn window_expand(app: tauri::AppHandle) -> Result<(), String> {
    crate::windows::expand(&app).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn window_toggle_size(app: tauri::AppHandle) -> Result<(), String> {
    crate::windows::toggle_size(&app).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn window_hide(app: tauri::AppHandle) -> Result<(), String> {
    // hide_compact clears any pending capture and emits capture:state (F4).
    crate::windows::hide_compact(&app).map_err(|err| err.to_string())
}

/// The frontend painted its first frame; the backend shows the launch window
/// now (startup handshake, replacing the fixed setup delay).
#[tauri::command]
pub fn ui_ready(app: tauri::AppHandle) {
    crate::windows::mark_ui_ready(&app);
}

// --- capture (R21-R23, F4) --------------------------------------------------

#[derive(Serialize)]
pub struct CaptureInfo {
    pub title: String,
    pub width: u32,
    pub height: u32,
    /// "manual" (camera button) or "snipping" (screen selection); the UI
    /// prefills the composer only for snips.
    pub source: String,
}

/// Manual capture: targets the window the user was using before Alli took
/// focus. The image stays in Rust memory for the next model call; the UI only
/// receives the title/size plus the capture:state pulse (F4).
#[tauri::command]
pub async fn capture_request(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<CaptureInfo, String> {
    use tauri::Emitter;

    let emit =
        |phase: crate::capture::CapturePhase, title: Option<String>, message: Option<String>| {
            let _ = app.emit(
                "capture:state",
                crate::capture::CaptureStateEvent {
                    state: phase,
                    title,
                    message,
                    message_id: None,
                },
            );
        };

    emit(crate::capture::CapturePhase::Capturing, None, None);

    let target = match crate::capture::resolve_target(&state.capture) {
        Ok(target) => target,
        Err(message) => {
            emit(
                crate::capture::CapturePhase::Failed,
                None,
                Some(message.clone()),
            );
            return Err(message);
        }
    };

    let captured =
        match tokio::task::spawn_blocking(move || crate::capture::capture_window(target)).await {
            Ok(result) => result,
            Err(err) => {
                let message = format!("The capture task failed: {err}");
                emit(
                    crate::capture::CapturePhase::Failed,
                    None,
                    Some(message.clone()),
                );
                return Err(message);
            }
        };

    match captured {
        Ok(pending) => {
            let info = CaptureInfo {
                title: pending.title.clone(),
                width: pending.width,
                height: pending.height,
                source: pending.source.clone(),
            };
            state.capture.set_pending(pending);
            emit(
                crate::capture::CapturePhase::Captured,
                Some(info.title.clone()),
                None,
            );
            Ok(info)
        }
        Err(message) => {
            emit(
                crate::capture::CapturePhase::Failed,
                None,
                Some(message.clone()),
            );
            Err(message)
        }
    }
}

#[tauri::command]
pub fn capture_pending_clear(state: tauri::State<AppState>) {
    state.capture.clear();
}

/// Consent answer for a model-requested capture (ask mode, R21). Exactly one
/// answer per request; the live preconditions are re-checked because they can
/// change while the prompt is on screen.
#[tauri::command]
pub async fn capture_consent(
    app: tauri::AppHandle,
    message_id: String,
    allow: bool,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};

    let emit_declined = |message: Option<String>| {
        let _ = app.emit(
            "capture:state",
            crate::capture::CaptureStateEvent {
                state: crate::capture::CapturePhase::Declined,
                title: None,
                message,
                message_id: Some(message_id.clone()),
            },
        );
    };

    let session_id = {
        let state = app.state::<crate::AppState>();
        state.capture.take_request(&message_id)
    };
    let Some(session_id) = session_id else {
        return Err("no capture request is waiting for that message".into());
    };

    if !allow {
        emit_declined(None);
        return Ok(());
    }

    let (awareness, still_latest) = {
        let state = app.state::<crate::AppState>();
        let awareness = crate::persona::ScreenAwareness::parse(
            state
                .db
                .get_setting("screen.awareness")
                .ok()
                .flatten()
                .as_deref(),
        );
        let still_latest = state
            .db
            .list_messages(&session_id)
            .ok()
            .and_then(|messages| {
                messages
                    .into_iter()
                    .rfind(|message| message.kind == "normal")
                    .map(|message| message.id)
            })
            .map(|id| id == message_id)
            .unwrap_or(false);
        (awareness, still_latest)
    };
    if awareness == crate::persona::ScreenAwareness::Off {
        emit_declined(Some("Screen awareness was turned off.".into()));
        return Ok(());
    }
    if !still_latest {
        emit_declined(Some(
            "The conversation moved on, so the capture was declined.".into(),
        ));
        return Ok(());
    }
    if !crate::windows::main_visible(&app) {
        emit_declined(Some(
            "The window was hidden, so the capture was declined.".into(),
        ));
        return Ok(());
    }

    chat::capture_and_continue(&app, &session_id, &message_id).await
}

#[derive(Serialize)]
pub struct SnippingInfo {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

/// The frozen frame for the overlay (fetched on show; the show event already
/// carries it, so this is the missed-event fallback).
#[tauri::command]
pub fn snipping_info(state: tauri::State<AppState>) -> Result<Option<SnippingInfo>, String> {
    use base64::Engine as _;

    let Some((bytes, width, height, mime)) = state.capture.frame_preview() else {
        return Ok(None);
    };
    Ok(Some(SnippingInfo {
        data_url: format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        ),
        width,
        height,
    }))
}

/// Applies a selection (preview-pixel coordinates): crop, keep as the pending
/// capture, close the overlay, and summon Alli with the chip ready.
#[tauri::command]
pub async fn snipping_apply(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<CaptureInfo, String> {
    use tauri::Emitter;

    let frame = state
        .capture
        .take_frame()
        .ok_or_else(|| "no screen selection is open".to_string())?;
    let preview_dims = (frame.preview_width, frame.preview_height);
    let full_dims = (frame.width, frame.height);
    let pending = tokio::task::spawn_blocking(move || {
        let (sx, sy, sw, sh) =
            crate::capture::scale_region(x, y, width, height, preview_dims, full_dims)?;
        crate::capture::frame_to_pending(&frame, sx, sy, sw, sh)
    })
    .await
    .map_err(|err| err.to_string())?;
    let pending = match pending {
        Ok(pending) => pending,
        Err(message) => {
            // The frame is consumed by then; never strand the overlay on a
            // failed crop (a zombie full-screen window with a dead frame).
            crate::snipping::close(&app);
            return Err(message);
        }
    };

    let info = CaptureInfo {
        title: pending.title.clone(),
        width: pending.width,
        height: pending.height,
        source: pending.source.clone(),
    };
    state.capture.set_pending(pending);
    crate::snipping::close(&app);
    let _ = app.emit(
        "capture:state",
        crate::capture::CaptureStateEvent {
            state: crate::capture::CapturePhase::Captured,
            title: Some(info.title.clone()),
            message: None,
            message_id: None,
        },
    );
    crate::windows::show_compact(&app).map_err(|err| err.to_string())?;
    // The summon event drives the greeting rotation and the pending refresh;
    // emitting it keeps every show path (tray included) consistent.
    let _ = app.emit(crate::hotkey::CHORD_EVENT, ());
    Ok(info)
}

#[tauri::command]
pub fn snipping_cancel(app: tauri::AppHandle) {
    crate::snipping::cancel(&app);
}

/// Whether a capture is waiting for the next send (refreshed by the UI on
/// summon and on capture events, so the chip is right however Alli appeared).
#[tauri::command]
pub fn capture_pending_info(state: tauri::State<AppState>) -> Option<CaptureInfo> {
    state
        .capture
        .pending_info()
        .map(|(title, width, height, source)| CaptureInfo {
            title,
            width,
            height,
            source,
        })
}

// --- voice input (R24) ------------------------------------------------------

/// Transcribes one recording through the configured OpenAI-compatible STT
/// endpoint. The audio exists only for this call; the key is read from the
/// credential store at call time (F1). The payload arrives base64-encoded so
/// a recording does not serialize as a JSON number array (roughly a quarter
/// of the bytes of the array form).
#[tauri::command]
pub async fn transcribe(
    state: tauri::State<'_, AppState>,
    audio_base64: String,
    mime: String,
) -> Result<String, String> {
    const MAX_AUDIO_BYTES: usize = 10 * 1024 * 1024;
    let audio = decode_base64_capped(&audio_base64, MAX_AUDIO_BYTES, "the recording")?;
    if audio.is_empty() {
        return Err("the recording was empty".into());
    }
    let target = crate::providers::stt::resolve_target(&state.db)?;
    crate::providers::stt::transcribe(&target, audio, &mime, "voice.webm").await
}

/// Base64 payloads arrive from the webview; decode with a hard byte cap before
/// allocating anything near the claimed size.
fn decode_base64_capped(input: &str, max_bytes: usize, label: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    // 4 base64 chars carry 3 bytes; reject absurd payloads before decoding.
    let max_encoded = max_bytes
        .saturating_mul(4)
        .saturating_div(3)
        .saturating_add(8);
    if input.len() > max_encoded {
        return Err(format!("{label} is too large"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(input)
        .map_err(|_| format!("{label} could not be decoded"))?;
    if bytes.len() > max_bytes {
        return Err(format!("{label} is too large"));
    }
    Ok(bytes)
}

/// Stores (or clears) the optional STT API key in the OS credential store.
/// Nothing about the key ever reaches the database or the webview (F1).
#[tauri::command]
pub fn stt_key_set(key: String) -> Result<(), String> {
    if key.trim().is_empty() {
        return crate::secrets::delete_api_key(crate::providers::stt::STT_KEY_ID);
    }
    crate::secrets::set_api_key(crate::providers::stt::STT_KEY_ID, key.trim())
}

/// Whether a speech key is stored (boolean only — never the value, F1).
#[tauri::command]
pub fn stt_key_has() -> Result<bool, String> {
    Ok(crate::secrets::get_api_key(crate::providers::stt::STT_KEY_ID)?.is_some())
}

// --- providers ------------------------------------------------------------

#[tauri::command]
pub async fn providers_list(app: tauri::AppHandle) -> Result<Vec<ProviderView>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let db = &state.db;
        let entries = db
            .list_settings_with_prefix("provider.")
            .map_err(|err| err.to_string())?;
        let default_id = db.get_setting("default.provider_id").ok().flatten();

        let mut map: BTreeMap<String, ProviderView> = BTreeMap::new();
        for (key, value) in entries {
            let Some(rest) = key.strip_prefix("provider.") else {
                continue;
            };
            let Some((id, field)) = rest.rsplit_once('.') else {
                continue;
            };
            let entry = map.entry(id.to_string()).or_insert_with(|| ProviderView {
                id: id.to_string(),
                label: id.to_string(),
                base_url: String::new(),
                has_key: false,
                is_default: false,
            });
            match field {
                "label" => entry.label = value,
                "base_url" => entry.base_url = value,
                _ => {}
            }
        }

        Ok(map
            .into_values()
            .map(|mut view| {
                view.is_default = Some(view.id.clone()) == default_id;
                view.has_key = matches!(secrets::get_api_key(&view.id), Ok(Some(_)));
                view
            })
            .collect())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn provider_upsert(
    state: tauri::State<AppState>,
    id: String,
    label: String,
    base_url: String,
    api_key: Option<String>,
) -> Result<(), String> {
    let id = id.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("provider id must use letters, digits, '-' or '_'".into());
    }

    let base_url = base_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() {
        return Err("base URL is required".into());
    }
    crate::http::validate_endpoint(&base_url)?;

    let db = &state.db;
    db.set_setting(&provider_setting(id, "label"), label.trim())
        .map_err(|err| err.to_string())?;
    db.set_setting(&provider_setting(id, "base_url"), &base_url)
        .map_err(|err| err.to_string())?;

    if let Some(key) = api_key {
        let key = key.trim();
        if !key.is_empty() {
            secrets::set_api_key(id, key)?;
        }
    }

    if db
        .get_setting("default.provider_id")
        .map_err(|err| err.to_string())?
        .is_none()
    {
        db.set_setting("default.provider_id", id)
            .map_err(|err| err.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub fn provider_delete(state: tauri::State<AppState>, id: String) -> Result<(), String> {
    let db = &state.db;
    for field in ["label", "base_url"] {
        db.delete_setting(&provider_setting(&id, field))
            .map_err(|err| err.to_string())?;
    }
    secrets::delete_api_key(&id)?;

    if db
        .get_setting("default.provider_id")
        .ok()
        .flatten()
        .as_deref()
        == Some(id.as_str())
    {
        db.delete_setting("default.provider_id")
            .map_err(|err| err.to_string())?;
        db.delete_setting("default.model_id")
            .map_err(|err| err.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub async fn provider_test(state: tauri::State<'_, AppState>, id: String) -> Result<usize, String> {
    let base_url = require_base_url(&state, &id)?;
    let key = secrets::get_api_key(&id)?.unwrap_or_default();
    let models = crate::providers::list_models(&base_url, &key).await?;
    Ok(models.len())
}

#[tauri::command]
pub async fn models_fetch(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<Vec<ModelInfo>, String> {
    let base_url = require_base_url(&state, &id)?;
    let key = secrets::get_api_key(&id)?.unwrap_or_default();
    crate::providers::list_models(&base_url, &key).await
}

// --- sessions -------------------------------------------------------------

/// The session list: history (sessions with messages) plus the current
/// session even while it is still empty — the chat on screen is not history.
#[tauri::command]
pub async fn sessions_list(
    app: tauri::AppHandle,
    current_session_id: Option<String>,
) -> Result<Vec<Session>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .db
            .list_sessions(current_session_id.as_deref())
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn session_create(
    state: tauri::State<AppState>,
    provider_id: Option<String>,
    model_id: Option<String>,
) -> Result<Session, String> {
    let db = &state.db;
    let provider = provider_id.or_else(|| db.get_setting("default.provider_id").ok().flatten());
    let model = model_id.or_else(|| db.get_setting("default.model_id").ok().flatten());

    let id = Uuid::new_v4().to_string();
    db.create_session(&id, DEFAULT_TITLE, provider.as_deref(), model.as_deref())
        .map_err(|err| err.to_string())?;

    db.get_session(&id)
        .map_err(|err| err.to_string())?
        .ok_or_else(|| "failed to create the session".to_string())
}

#[tauri::command]
pub fn session_rename(
    state: tauri::State<AppState>,
    id: String,
    title: String,
) -> Result<(), String> {
    state
        .db
        .rename_session(&id, title.trim())
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn session_delete(
    app: tauri::AppHandle,
    state: tauri::State<AppState>,
    id: String,
) -> Result<(), String> {
    crate::chat::cancel_session(&app, &id);
    state.db.delete_session(&id).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn session_set_model(
    state: tauri::State<AppState>,
    id: String,
    provider_id: String,
    model_id: String,
) -> Result<(), String> {
    state
        .db
        .set_session_model(&id, &provider_id, &model_id)
        .map_err(|err| err.to_string())?;
    // The last selection is sticky for new sessions (SPEC R8).
    state
        .db
        .set_setting("default.provider_id", &provider_id)
        .map_err(|err| err.to_string())?;
    state
        .db
        .set_setting("default.model_id", &model_id)
        .map_err(|err| err.to_string())
}

#[derive(Serialize)]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub has_more: bool,
}

#[tauri::command]
pub async fn messages_list(
    app: tauri::AppHandle,
    session_id: String,
    limit: Option<usize>,
) -> Result<MessagePage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // A page larger than this is never useful and would let a bad caller make
        // the database materialize an unbounded result set.
        let limit = limit.map(|value| value.clamp(1, 500));
        let (messages, has_more) = match limit {
            Some(limit) => state
                .db
                .list_messages_page(&session_id, limit)
                .map_err(|err| err.to_string())?,
            None => (
                state
                    .db
                    .list_messages(&session_id)
                    .map_err(|err| err.to_string())?,
                false,
            ),
        };
        Ok(MessagePage { messages, has_more })
    })
    .await
    .map_err(|err| err.to_string())?
}

/// `/export_transcript` (R34): writes the full raw transcript as Markdown to a
/// user-chosen path via the native save dialog. Returns the path, or None when
/// the user cancels.
#[tauri::command]
pub async fn transcript_export(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    session_id: String,
    exported_at: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let session = state
        .db
        .get_session(&session_id)
        .map_err(|err| err.to_string())?
        .ok_or_else(|| "session not found".to_string())?;
    let messages = state
        .db
        .list_messages(&session_id)
        .map_err(|err| err.to_string())?;
    let markdown = crate::export::transcript_markdown(&session.title, &exported_at, &messages);
    let file_name = crate::export::export_file_name(&session.title);

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&file_name)
        .add_filter("Markdown", &["md"])
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let chosen = rx
        .await
        .map_err(|err| err.to_string())?
        .and_then(|file| file.into_path().ok());
    let Some(path) = chosen else {
        return Ok(None); // cancelled
    };

    let path_string = path.to_string_lossy().into_owned();
    tokio::task::spawn_blocking(move || std::fs::write(&path, markdown))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())?;
    Ok(Some(path_string))
}

#[tauri::command]
pub async fn search_messages(
    app: tauri::AppHandle,
    query: String,
) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .db
            .search_messages(&query, 50)
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

// --- skills (R25) ----------------------------------------------------------

#[derive(serde::Deserialize)]
pub struct SkillImportRequest {
    pub kind: String,
    pub value: String,
}

#[tauri::command]
pub async fn skills_list(app: tauri::AppHandle) -> Result<Vec<Skill>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.db.list_skills().map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Imports a skill from pasted text, a folder chosen in the native picker, or a
/// repo URL. `scripts/`, `assets/`, and `references/` are stripped at import by
/// construction — only the SKILL.md text is read (R25). The folder path comes
/// from the OS picker only: IPC cannot name an arbitrary directory to read.
#[tauri::command]
pub async fn skills_import(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    request: SkillImportRequest,
) -> Result<Skill, String> {
    use tauri_plugin_dialog::DialogExt;

    let skill = match request.kind.as_str() {
        "paste" => crate::skills::build_import("paste", &request.value)?,
        "folder" => {
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.dialog().file().pick_folder(move |folder| {
                let _ = tx.send(folder);
            });
            let picked = rx
                .await
                .map_err(|err| err.to_string())?
                .and_then(|folder| folder.into_path().ok());
            let Some(path) = picked else {
                return Err("no folder was chosen".into());
            };
            let text = crate::skills::read_skill_folder(&path)?;
            crate::skills::build_import("folder", &text)?
        }
        "url" => crate::skills::import_from_url(&request.value).await?,
        other => return Err(format!("unknown import kind '{other}'")),
    };
    if state
        .db
        .skill_name_exists(&skill.name)
        .map_err(|err| err.to_string())?
    {
        return Err(format!("a skill named \"{}\" already exists", skill.name));
    }
    state
        .db
        .insert_skill(&skill)
        .map_err(|err| err.to_string())?;
    Ok(skill)
}

#[tauri::command]
pub fn skills_set_enabled(
    state: tauri::State<AppState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    state
        .db
        .set_skill_enabled(&id, enabled)
        .map_err(|err| err.to_string())
}

/// Built-ins can be disabled but never deleted: they are the shipped set.
#[tauri::command]
pub fn skills_delete(state: tauri::State<AppState>, id: String) -> Result<(), String> {
    let skill = state
        .db
        .get_skill(&id)
        .map_err(|err| err.to_string())?
        .ok_or_else(|| "skill not found".to_string())?;
    if skill.source == "builtin" {
        return Err("built-in skills can be disabled, not deleted".into());
    }
    state.db.delete_skill(&id).map_err(|err| err.to_string())?;
    Ok(())
}

// --- web search (R26) -------------------------------------------------------

/// Stores (or clears) a keyed search backend's API key in the OS credential
/// store. Nothing about the key ever reaches the database or the webview (F1).
#[tauri::command]
pub fn search_key_set(backend: String, key: String) -> Result<(), String> {
    if !crate::search::is_keyed_backend(&backend) {
        return Err(format!("'{backend}' does not use an API key"));
    }
    if key.trim().is_empty() {
        return crate::secrets::delete_api_key(&crate::search::key_id(&backend));
    }
    crate::secrets::set_api_key(&crate::search::key_id(&backend), key.trim())
}

/// Whether a keyed search backend has a stored key (boolean only — F1).
#[tauri::command]
pub fn search_key_has(backend: String) -> Result<bool, String> {
    if !crate::search::is_keyed_backend(&backend) {
        return Ok(false);
    }
    Ok(crate::secrets::get_api_key(&crate::search::key_id(&backend))?.is_some())
}

// --- attachments (R37) ------------------------------------------------------

#[derive(Serialize)]
pub struct PickResult {
    /// The full pending set after the pick.
    pub attachments: Vec<crate::attachments::AttachmentInfo>,
    /// Human-readable reasons for files that were not attached.
    pub skipped: Vec<String>,
}

/// Opens the native picker (multi-select) and stages the chosen files for the
/// next send. Files are read into memory here, capped, and never written
/// anywhere; the UI receives names and kinds only.
#[tauri::command]
pub async fn attachments_pick(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<PickResult, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter(
            "Supported files",
            &crate::attachments::supported_extensions(),
        )
        .pick_files(move |paths| {
            let _ = tx.send(paths);
        });
    let picked = rx.await.map_err(|err| err.to_string())?.unwrap_or_default();

    let mut skipped = Vec::new();
    for file in picked {
        let Ok(path) = file.into_path() else {
            continue;
        };
        match crate::attachments::build_from_path(&path) {
            Ok(item) => {
                if let Err(reason) = state.attachments.push(item) {
                    skipped.push(reason);
                    break;
                }
            }
            Err(reason) => skipped.push(reason),
        }
    }
    Ok(PickResult {
        attachments: state.attachments.list(),
        skipped,
    })
}

/// Stages one pasted image (the webview's paste event carries the bytes; no
/// clipboard API is ever read). The sniff, not the claimed mime, decides the
/// content type.
#[tauri::command]
pub async fn attachments_add_image(
    app: tauri::AppHandle,
    bytes_base64: String,
    name: String,
) -> Result<Vec<crate::attachments::AttachmentInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let bytes = decode_base64_capped(
            &bytes_base64,
            crate::attachments::MAX_IMAGE_BYTES + 64,
            "the pasted image",
        )?;
        if bytes.is_empty() {
            return Err("the pasted image was empty".into());
        }
        let item = crate::attachments::build_from_paste(&name, bytes)?;
        state.attachments.push(item)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn attachments_remove(
    state: tauri::State<AppState>,
    id: String,
) -> Vec<crate::attachments::AttachmentInfo> {
    state.attachments.remove(&id)
}

#[tauri::command]
pub fn attachments_info(state: tauri::State<AppState>) -> Vec<crate::attachments::AttachmentInfo> {
    state.attachments.list()
}

// --- chat -----------------------------------------------------------------

#[tauri::command]
pub async fn message_send(
    app: tauri::AppHandle,
    session_id: String,
    text: String,
    skill_id: Option<String>,
) -> Result<Message, String> {
    if text.chars().count() > MAX_MESSAGE_CHARS {
        return Err("the message is too long".into());
    }
    // User-shared links are fetched before the turn starts so the model can
    // actually read the page (R26); content is framed as untrusted data (F3)
    // and never touches the database.
    let links = crate::reader::collect_link_blocks(&text).await;
    chat::send_message(&app, &session_id, &text, skill_id, links)
}

#[tauri::command]
pub fn message_stop(app: tauri::AppHandle, message_id: String) {
    chat::stop_generation(&app, &message_id);
}

#[tauri::command]
pub fn message_regenerate(app: tauri::AppHandle, message_id: String) -> Result<Message, String> {
    chat::regenerate(&app, &message_id)
}

#[tauri::command]
pub fn message_edit_resubmit(
    app: tauri::AppHandle,
    message_id: String,
    text: String,
) -> Result<Message, String> {
    if text.chars().count() > MAX_MESSAGE_CHARS {
        return Err("the message is too long".into());
    }
    chat::edit_resubmit(&app, &message_id, &text)
}

#[cfg(test)]
mod tests {
    use super::decode_base64_capped;
    use base64::Engine as _;

    #[test]
    fn base64_payloads_decode_and_respect_the_cap() {
        let encoded = base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3, 4]);
        assert_eq!(
            decode_base64_capped(&encoded, 4, "test").unwrap(),
            vec![1, 2, 3, 4]
        );
        assert!(decode_base64_capped(&encoded, 3, "test").is_err());
    }

    #[test]
    fn oversized_encodings_are_refused_before_decoding() {
        let encoded = "A".repeat(10_000);
        let error = decode_base64_capped(&encoded, 16, "test").unwrap_err();
        assert!(error.contains("too large"));
    }

    #[test]
    fn invalid_encodings_are_refused() {
        assert!(decode_base64_capped("not base64!!", 64, "test").is_err());
    }
}
