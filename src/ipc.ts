// Tauri IPC client: the single frontend gateway to backend commands and events.
// Components never call `invoke` directly (sanctioned seam).

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AttachmentInfo,
  AutostartStatus,
  Backend,
  CaptureInfo,
  CaptureStateEvent,
  ChatNotice,
  HotkeyConflict,
  Message,
  MessagePage,
  ModelInfo,
  PickAttachments,
  ProviderView,
  SearchHit,
  Session,
  Skill,
  SnippingInfo,
  StreamDelta,
  StreamDone,
  StreamError,
  StreamReasoning,
  StreamReplace,
  SelectionPrefill,
  Unsubscribe,
  UpdateReady,
} from "./types";

function subscribe<T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn> {
  return listen<T>(event, (e) => cb(e.payload));
}

function asUnsubscribe(unlisten: Promise<UnlistenFn>): Unsubscribe {
  return () => {
    void unlisten.then((fn) => fn());
  };
}

export const tauriBackend: Backend = {
  settingsGet: (key) => invoke<string | null>("settings_get", { key }),
  settingsAll: () => invoke<Record<string, string>>("settings_all"),
  settingsSet: (key, value) => invoke("settings_set", { key, value }),

  providersList: () => invoke<ProviderView[]>("providers_list"),
  providerUpsert: (id, label, baseUrl, apiKey) =>
    invoke("provider_upsert", { id, label, baseUrl, apiKey: apiKey ?? null }),
  providerDelete: (id) => invoke("provider_delete", { id }),
  providerTest: (id) => invoke<number>("provider_test", { id }),
  modelsFetch: (id) => invoke<ModelInfo[]>("models_fetch", { id }),

  sessionsList: (currentSessionId) =>
    invoke<Session[]>("sessions_list", { currentSessionId: currentSessionId ?? null }),
  sessionCreate: () => invoke<Session>("session_create", { providerId: null, modelId: null }),
  sessionRename: (id, title) => invoke("session_rename", { id, title }),
  sessionDelete: (id) => invoke("session_delete", { id }),
  sessionSetModel: (id, providerId, modelId) =>
    invoke("session_set_model", { id, providerId, modelId }),

  messagesList: (sessionId, limit) =>
    invoke<MessagePage>("messages_list", { sessionId, limit: limit ?? null }),
  searchMessages: (query) => invoke<SearchHit[]>("search_messages", { query }),
  transcriptExport: (sessionId, exportedAt) =>
    invoke<string | null>("transcript_export", { sessionId, exportedAt }),
  captureRequest: () => invoke<CaptureInfo>("capture_request"),
  capturePendingClear: () => invoke("capture_pending_clear"),
  captureConsent: (messageId, allow) =>
    invoke("capture_consent", { messageId, allow }),
  capturePendingInfo: () => invoke<CaptureInfo | null>("capture_pending_info"),
  snippingInfo: () => invoke<SnippingInfo | null>("snipping_info"),
  snippingApply: (x, y, width, height) =>
    invoke<CaptureInfo>("snipping_apply", { x, y, width, height }),
  snippingCancel: () => invoke("snipping_cancel"),
  skillsList: () => invoke<Skill[]>("skills_list"),
  skillsImport: (request) => invoke<Skill>("skills_import", { request }),
  skillsSetEnabled: (id, enabled) => invoke("skills_set_enabled", { id, enabled }),
  skillsDelete: (id) => invoke("skills_delete", { id }),
  transcribe: (audioBase64, mime) => invoke<string>("transcribe", { audioBase64, mime }),
  sttKeySet: (key) => invoke("stt_key_set", { key }),
  sttKeyHas: () => invoke<boolean>("stt_key_has"),
  searchKeySet: (backend, key) => invoke("search_key_set", { backend, key }),
  searchKeyHas: (backend) => invoke<boolean>("search_key_has", { backend }),

  messageSend: (sessionId, text, skillId) =>
    invoke<Message>("message_send", { sessionId, text, skillId: skillId ?? null }),
  messageStop: (messageId) => invoke("message_stop", { messageId }),
  chatMaybeCompact: (sessionId) => invoke("chat_maybe_compact", { sessionId }),
  messageRegenerate: (messageId) => invoke<Message>("message_regenerate", { messageId }),
  messageEditResubmit: (messageId, text) =>
    invoke<Message>("message_edit_resubmit", { messageId, text }),

  windowHide: () => invoke("window_hide"),
  uiReady: () => invoke("ui_ready"),
  windowExpand: () => invoke("window_expand"),
  windowToggleSize: () => invoke("window_toggle_size"),
  windowPinSet: (pinned) => invoke("window_pin_set", { pinned }),
  autostartGet: () => invoke<AutostartStatus>("autostart_get"),
  autostartSet: (enabled) => invoke<AutostartStatus>("autostart_set", { enabled }),
  attachmentsPick: () => invoke<PickAttachments>("attachments_pick"),
  attachmentsAddImage: (bytesBase64, name) =>
    invoke<AttachmentInfo[]>("attachments_add_image", { bytesBase64, name }),
  attachmentsRemove: (id) => invoke<AttachmentInfo[]>("attachments_remove", { id }),
  attachmentsInfo: () => invoke<AttachmentInfo[]>("attachments_info"),
  hotkeySet: (chord) => invoke<string>("hotkey_set", { chord }),
  appVersion: () => invoke<string>("app_version"),
  updateReady: () => invoke<string | null>("update_ready"),
  updateInstall: () => invoke("update_install"),

  onSummon: (cb) => asUnsubscribe(subscribe("hotkey:pressed", cb)),
  onWindowHidden: (cb) => asUnsubscribe(subscribe("window:hidden", cb)),
  onWindowShown: (cb) => asUnsubscribe(subscribe("window:shown", cb)),
  onSearchState: (cb) => asUnsubscribe(subscribe("search:state", cb)),
  onSearchSources: (cb) => asUnsubscribe(subscribe("search:sources", cb)),
  onTrayNewChat: (cb) => asUnsubscribe(subscribe("tray:new-chat", cb)),
  onHotkeyConflict: (cb) => asUnsubscribe(subscribe<HotkeyConflict>("hotkey:conflict", cb)),
  onStreamDelta: (cb) => asUnsubscribe(subscribe<StreamDelta>("stream:delta", cb)),
  onStreamReasoning: (cb) => asUnsubscribe(subscribe<StreamReasoning>("stream:reasoning", cb)),
  onStreamDone: (cb) => asUnsubscribe(subscribe<StreamDone>("stream:done", cb)),
  onStreamReplace: (cb) => asUnsubscribe(subscribe<StreamReplace>("stream:replace", cb)),
  onSelectionPrefill: (cb) => asUnsubscribe(subscribe<SelectionPrefill>("selection:prefill", cb)),
  onUpdateReady: (cb) => asUnsubscribe(subscribe<UpdateReady>("update:ready", cb)),
  onStreamError: (cb) => asUnsubscribe(subscribe<StreamError>("stream:error", cb)),
  onChatNotice: (cb) => asUnsubscribe(subscribe<ChatNotice>("chat:notice", cb)),
  onCaptureState: (cb) => asUnsubscribe(subscribe<CaptureStateEvent>("capture:state", cb)),
  onSnippingShow: (cb) => asUnsubscribe(subscribe<SnippingInfo>("snipping:show", cb)),
};
