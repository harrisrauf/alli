// Shared frontend types mirroring the Rust command surface.

export interface ProviderView {
  id: string;
  label: string;
  base_url: string;
  has_key: boolean;
  is_default: boolean;
}

export interface ModelInfo {
  id: string;
}

export interface Session {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  last_message_at: number | null;
  provider_id: string | null;
  model_id: string | null;
}

export interface Message {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: number;
  kind: string;
  source: string;
  /** The model's streamed thinking; empty for user messages. */
  reasoning: string;
  /** True when the user stopped this assistant reply mid-stream. */
  interrupted: boolean;
  /** Search markers carry the pages the turn read. */
  sources?: SearchSource[] | null;
}

export interface SearchHit {
  message_id: string;
  session_id: string;
  session_title: string;
  snippet: string;
  created_at: number;
}

export interface StreamDelta {
  message_id: string;
  session_id: string;
  text: string;
}

export interface StreamReasoning {
  message_id: string;
  session_id: string;
  text: string;
}

export interface StreamDone {
  message_id: string;
  session_id: string;
  content: string;
  reasoning: string;
  /** True when the user stopped the stream (vs a normal finish). */
  cancelled: boolean;
}

/** A stripped segment replacing the live stream buffer: emitted when a model
 * directive was consumed and the same reply continues (skill / web search), so
 * the raw marker never flashes past the strip point. */
export interface StreamReplace {
  message_id: string;
  session_id: string;
  content: string;
}

/** Quick-copy (R35): the focused app's highlighted text, grabbed on the
 * Alt+Shift+C chord. Emitted once, right after the window is raised; empty
 * text means nothing was selected. */
export interface SelectionPrefill {
  text: string;
}

/** One page a search turn read, rendered on the search card. */
export interface SearchSource {
  title: string;
  url: string;
  host: string;
  /** Data URL for the site's own favicon; absent falls back to a letter tile. */
  favicon?: string | null;
}

/** Live search progress for the transcript card. */
export interface SearchStateEvent {
  session_id: string;
  message_id: string;
  phase: "searching" | "sources" | "failed";
  query: string;
  sources: SearchSource[];
}

/** Favicons that arrive after the search answer has already started. */
export interface SearchSourcesEvent {
  session_id: string;
  /** The persisted search marker whose card should pick up the icons. */
  message_id: string;
  sources: SearchSource[];
}

/** An update finished downloading and verifying (R29): the UI offers a
 * restart into it while idle. */
export interface UpdateReady {
  version: string;
}

/** Launch-at-sign-in state (R2). `supported` is false in dev builds, which
 * never register; `blocked` means Windows (Task Manager) has the entry off. */
export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  registered: boolean;
  blocked: boolean;
}

/** One pending file attachment (R37). Content stays in Rust memory; the UI
 * only ever sees this descriptor. */
export interface AttachmentInfo {
  id: string;
  name: string;
  kind: "image" | "text";
  truncated: boolean;
}

/** Result of a native pick: the fresh pending set plus reasons for files that
 * were left out (unsupported, too large, over the cap). */
export interface PickAttachments {
  attachments: AttachmentInfo[];
  skipped: string[];
}

export interface StreamError {
  message_id: string;
  session_id: string;
  message: string;
  reasoning: string;
}

/** Non-fatal chat notice (e.g. compaction failed, or the message list should
 * refresh because a recap marker was added). */
export interface ChatNotice {
  session_id: string;
  message: string | null;
  reload: boolean;
}

/** A global chord failed to register; the message names the chord. */
export interface HotkeyConflict {
  message: string;
}

/** A window of the transcript (R33): newest page plus whether older messages
 * remain in the database. */
export interface MessagePage {
  messages: Message[];
  has_more: boolean;
}

/** Pending screen-capture metadata. The image itself never leaves Rust. */
export interface CaptureInfo {
  title: string;
  width: number;
  height: number;
  /** "manual" (camera button) or "snipping" (screen selection). */
  source: string;
}

/** Capture lifecycle pulse (R21/F4): capturing → captured | failed | declined | cleared | requested. */
export interface CaptureStateEvent {
  state: "capturing" | "captured" | "failed" | "declined" | "cleared" | "requested";
  title: string | null;
  message: string | null;
  /** The assistant message that asked (requested/declined only). */
  message_id: string | null;
}

/** The frozen frame shown by the screen-selection overlay. */
export interface SnippingInfo {
  data_url: string;
  width: number;
  height: number;
  /** Second near-native pass replacing an already-shown frame (event only). */
  refine?: boolean;
}

/** An instructions-only skill (R25). Built-ins can be disabled, not deleted. */
export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  /** "builtin" | "paste" | "folder" | "url" */
  source: string;
  installed_at: number;
}

export type SkillImportKind = "paste" | "folder" | "url";

export interface SkillImportRequest {
  kind: SkillImportKind;
  /** Pasted SKILL.md text, a folder path (empty = native picker), or a URL. */
  value: string;
}

export type Unsubscribe = () => void;

export interface Backend {
  settingsGet(key: string): Promise<string | null>;
  /** The whole settings table in one round trip (startup batch). */
  settingsAll(): Promise<Record<string, string>>;
  settingsSet(key: string, value: string): Promise<void>;

  providersList(): Promise<ProviderView[]>;
  providerUpsert(id: string, label: string, baseUrl: string, apiKey?: string): Promise<void>;
  providerDelete(id: string): Promise<void>;
  providerTest(id: string): Promise<number>;
  modelsFetch(id: string): Promise<ModelInfo[]>;

  sessionsList(currentSessionId?: string): Promise<Session[]>;
  sessionCreate(): Promise<Session>;
  sessionRename(id: string, title: string): Promise<void>;
  sessionDelete(id: string): Promise<void>;
  sessionSetModel(id: string, providerId: string, modelId: string): Promise<void>;

  messagesList(sessionId: string, limit?: number): Promise<MessagePage>;
  searchMessages(query: string): Promise<SearchHit[]>;
  transcriptExport(sessionId: string, exportedAt: string): Promise<string | null>;
  captureRequest(): Promise<CaptureInfo>;
  capturePendingClear(): Promise<void>;
  captureConsent(messageId: string, allow: boolean): Promise<void>;
  capturePendingInfo(): Promise<CaptureInfo | null>;
  snippingInfo(): Promise<SnippingInfo | null>;
  snippingApply(x: number, y: number, width: number, height: number): Promise<CaptureInfo>;
  snippingCancel(): Promise<void>;
  skillsList(): Promise<Skill[]>;
  skillsImport(request: SkillImportRequest): Promise<Skill>;
  skillsSetEnabled(id: string, enabled: boolean): Promise<void>;
  skillsDelete(id: string): Promise<void>;
  transcribe(audioBase64: string, mime: string): Promise<string>;
  sttKeySet(key: string): Promise<void>;
  sttKeyHas(): Promise<boolean>;
  searchKeySet(backend: string, key: string): Promise<void>;
  searchKeyHas(backend: string): Promise<boolean>;

  messageSend(sessionId: string, text: string, skillId?: string): Promise<Message>;
  messageStop(messageId: string): Promise<void>;
  /** The reply settled; the backend compacts older context in the background. */
  chatMaybeCompact(sessionId: string): Promise<void>;
  messageRegenerate(messageId: string): Promise<Message>;
  messageEditResubmit(messageId: string, text: string): Promise<Message>;

  windowHide(): Promise<void>;
  /** The first frame is painted; the backend shows the launch window. */
  uiReady(): Promise<void>;
  windowExpand(): Promise<void>;
  windowToggleSize(): Promise<void>;
  windowPinSet(pinned: boolean): Promise<void>;
  /** Read launch-at-sign-in state (R2): intent plus the real OS entry. */
  autostartGet(): Promise<AutostartStatus>;
  /** Flip launch-at-sign-in; resolves with the state after applying it. */
  autostartSet(enabled: boolean): Promise<AutostartStatus>;

  /** Native multi-select picker; files are staged in Rust memory (R37). */
  attachmentsPick(): Promise<PickAttachments>;
  /** Stage one pasted image (bytes from the webview paste event). */
  attachmentsAddImage(bytesBase64: string, name: string): Promise<AttachmentInfo[]>;
  /** Drop one pending attachment; resolves with the fresh set. */
  attachmentsRemove(id: string): Promise<AttachmentInfo[]>;
  /** The current pending set (re-sync after a reload or a send). */
  attachmentsInfo(): Promise<AttachmentInfo[]>;
  /** Rebind the summon chord (Settings → Shortcuts); resolves with the stored
   * chord, or rejects with a conflict message (old chord stays registered). */
  hotkeySet(chord: string): Promise<string>;
  appVersion(): Promise<string>;
  /** Version of the staged update, or null (also serves the initial chip state). */
  updateReady(): Promise<string | null>;
  /** Apply the staged update; the app restarts into the new version. */
  updateInstall(): Promise<void>;

  onSummon(cb: () => void): Unsubscribe;
  onWindowHidden(cb: () => void): Unsubscribe;
  /** The window became visible (hidden → visible transition). */
  onWindowShown(cb: () => void): Unsubscribe;
  /** Live search progress for the transcript card. */
  onSearchState(cb: (payload: SearchStateEvent) => void): Unsubscribe;
  /** Favicons that arrive after the search answer started. */
  onSearchSources(cb: (payload: SearchSourcesEvent) => void): Unsubscribe;
  onTrayNewChat(cb: () => void): Unsubscribe;
  onHotkeyConflict(cb: (payload: HotkeyConflict) => void): Unsubscribe;
  onStreamDelta(cb: (payload: StreamDelta) => void): Unsubscribe;
  onStreamReasoning(cb: (payload: StreamReasoning) => void): Unsubscribe;
  onStreamDone(cb: (payload: StreamDone) => void): Unsubscribe;
  onStreamReplace(cb: (payload: StreamReplace) => void): Unsubscribe;
  onStreamError(cb: (payload: StreamError) => void): Unsubscribe;
  /** Quick-copy (R35): prefill the composer with the grabbed selection. */
  onSelectionPrefill(cb: (payload: SelectionPrefill) => void): Unsubscribe;
  onUpdateReady(cb: (payload: UpdateReady) => void): Unsubscribe;
  onChatNotice(cb: (payload: ChatNotice) => void): Unsubscribe;
  onCaptureState(cb: (payload: CaptureStateEvent) => void): Unsubscribe;
  onSnippingShow(cb: (payload: SnippingInfo) => void): Unsubscribe;
}

export const PROVIDER_PRESETS = [
  { id: "commandcode", label: "Command Code", baseUrl: "https://api.commandcode.ai/provider/v1" },
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "groq", label: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "anthropic", label: "Anthropic (Claude)", baseUrl: "https://api.anthropic.com/v1" },
  {
    id: "gemini",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com" },
  { id: "xai", label: "xAI (Grok)", baseUrl: "https://api.x.ai/v1" },
  { id: "mistral", label: "Mistral AI", baseUrl: "https://api.mistral.ai/v1" },
  { id: "together", label: "Together AI", baseUrl: "https://api.together.xyz/v1" },
  { id: "cerebras", label: "Cerebras", baseUrl: "https://api.cerebras.ai/v1" },
  { id: "opencode", label: "OpenCode", baseUrl: "https://opencode.ai/inference/openai/v1" },
  { id: "ollama", label: "Ollama (local)", baseUrl: "http://127.0.0.1:11434/v1" },
  { id: "lmstudio", label: "LM Studio (local)", baseUrl: "http://127.0.0.1:1234/v1" },
  { id: "custom", label: "Custom (OpenAI-compatible)", baseUrl: "" },
] as const;
