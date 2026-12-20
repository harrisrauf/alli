// In-memory backend used by Playwright UI-flow tests (`?mock=1`). Simulates the
// exact Backend contract, including token streaming, so the UI can be driven
// end-to-end without the Tauri shell.

import type {
  AttachmentInfo,
  Backend,
  CaptureInfo,
  CaptureStateEvent,
  ChatNotice,
  HotkeyConflict,
  Message,
  MessagePage,
  ModelInfo,
  ProviderView,
  SearchHit,
  SearchSourcesEvent,
  SearchStateEvent,
  SelectionPrefill,
  Session,
  Skill,
  SnippingInfo,
  StreamDelta,
  StreamDone,
  StreamError,
  StreamReasoning,
  StreamReplace,
  Unsubscribe,
  UpdateReady,
} from "./types";

function listeners<T>() {
  const callbacks = new Set<(payload: T) => void>();
  return {
    add(cb: (payload: T) => void): Unsubscribe {
      callbacks.add(cb);
      return () => callbacks.delete(cb);
    },
    emit(payload: T) {
      for (const cb of callbacks) cb(payload);
    },
  };
}

const deltaListeners = listeners<StreamDelta>();
const reasoningListeners = listeners<StreamReasoning>();
const doneListeners = listeners<StreamDone>();
const replaceListeners = listeners<StreamReplace>();
const selectionPrefillListeners = listeners<SelectionPrefill>();
const updateReadyListeners = listeners<UpdateReady>();
const errorListeners = listeners<StreamError>();
const noticeListeners = listeners<ChatNotice>();
const captureStateListeners = listeners<CaptureStateEvent>();
const snippingShowListeners = listeners<SnippingInfo>();
const summonListeners = listeners<void>();
const windowHiddenListeners = listeners<void>();
const windowShownListeners = listeners<void>();
const searchStateListeners = listeners<SearchStateEvent>();
const searchSourcesListeners = listeners<SearchSourcesEvent>();
const trayNewChatListeners = listeners<void>();
const conflictListeners = listeners<HotkeyConflict>();

/** Test hook: fires the summon event from Playwright. */
export function emitMockSummon(): void {
  summonListeners.emit();
}

/** Test hook: fires the window-hidden event (session affinity). */
export function emitMockWindowHidden(): void {
  windowHiddenListeners.emit();
}

/** Test hook: fires the hidden → visible transition (session affinity). */
export function emitMockWindowShown(): void {
  windowShownListeners.emit();
}

/** Test hook: fires live search progress for the transcript card. */
export function emitMockSearchState(payload: SearchStateEvent): void {
  searchStateListeners.emit(payload);
}

/** Test hook: fires favicons that arrived after the search answer started. */
export function emitMockSearchSources(payload: SearchSourcesEvent): void {
  searchSourcesListeners.emit(payload);
}

/** Test hook: fires a stream error (used for stale/foreign-session scoping). */
export function emitMockStreamError(payload: StreamError): void {
  errorListeners.emit(payload);
}

/** Test hook: fires a terminal done event for an arbitrary stream. */
export function emitMockStreamDone(payload: StreamDone): void {
  doneListeners.emit(payload);
}

/** Test hook: fires a mid-turn segment replacement (stripped directive). */
export function emitMockStreamReplace(payload: StreamReplace): void {
  replaceListeners.emit(payload);
}

/** Test hook: fires the quick-copy prefill (Alt+Shift+C grab). */
export function emitMockSelectionPrefill(payload: SelectionPrefill): void {
  selectionPrefillListeners.emit(payload);
}

/** Test hook: fires the staged-update event (R29 restart chip). */
export function emitMockUpdateReady(payload: UpdateReady): void {
  updateReadyListeners.emit(payload);
}

/** Test hook: fires a chat notice (compaction reload / failure). */
export function emitMockChatNotice(payload: ChatNotice): void {
  noticeListeners.emit(payload);
}

/** Test hook: fires a capture lifecycle pulse. */
export function emitMockCaptureState(payload: CaptureStateEvent): void {
  captureStateListeners.emit(payload);
}

/** Test hook: fires a hotkey registration conflict. */
export function emitMockHotkeyConflict(payload: HotkeyConflict): void {
  conflictListeners.emit(payload);
}

let counter = 0;
const id = (prefix: string) => `${prefix}-${++counter}`;

export function createMockBackend(
  options: {
    reasoningPacingMs?: number;
    answerPacingMs?: number;
    /** Simulate a Windows-level block (Task Manager start-apps toggle). */
    autostartBlocked?: boolean;
    /** Simulate a dev build, where launch-at-sign-in is unavailable. */
    autostartSupported?: boolean;
  } = {},
): Backend {
  const reasoningPacing = options.reasoningPacingMs ?? 15;
  const answerPacing = options.answerPacingMs ?? 25;
  const autostart = {
    supported: options.autostartSupported ?? true,
    enabled: true,
    blocked: options.autostartBlocked ?? false,
  };
  const attachments: AttachmentInfo[] = [];
  const settings = new Map<string, string>();
  const providers: ProviderView[] = [];
  const sessions: Session[] = [];
  const messages = new Map<string, Message[]>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let pendingCapture: CaptureInfo | null = null;
  const searchKeys = new Set<string>();
  const skills: Skill[] = [
    {
      id: "builtin-summarize",
      name: "Summarize",
      description: "Condense long text, a thread, or a document into a short set of key points.",
      body: "When summarizing: open with the single most important point.",
      enabled: true,
      source: "builtin",
      installed_at: 0,
    },
    {
      id: "builtin-explain-simply",
      name: "Explain simply",
      description: "Explain a concept, error, or document in plain language with an everyday analogy.",
      body: "When explaining simply: start with a one-sentence plain-language answer.",
      enabled: true,
      source: "builtin",
      installed_at: 0,
    },
    {
      id: "builtin-draft-reply",
      name: "Draft reply",
      description: "Draft a clear, appropriate reply to a message or email the user shares.",
      body: "When drafting a reply: match the tone of the original message.",
      enabled: true,
      source: "builtin",
      installed_at: 0,
    },
    {
      id: "builtin-translate",
      name: "Translate",
      description: "Translate text between languages, preserving tone, register, and formatting.",
      body: "When translating: preserve tone, register, and formatting.",
      enabled: true,
      source: "builtin",
      installed_at: 0,
    },
  ];

  /** Mirrors the Rust frontmatter subset: opening `---`, `name`, `description`
   * (frontmatter only), then a closing `---` line. */
  const parsePastedSkill = (text: string): { name: string; description: string } | null => {
    const normalized = text.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
    if (!normalized.trimStart().startsWith("---")) return null;
    const close = normalized.indexOf("\n---", 3);
    if (close < 0) return null;
    const front = normalized.slice(3, close);
    const scalar = (key: string): string | null => {
      const match = front.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, "m"));
      if (!match) return null;
      const value = match[1].trim().replace(/^["']|["']$/g, "");
      return value.length > 0 ? value : null;
    };
    const name = scalar("name");
    const description = scalar("description");
    if (!name || !description) return null;
    return { name, description };
  };

  const reply = (sessionId: string, assistantId: string, skillName?: string) => {
    const reasoningParts = ["Weighing", " the", " options."];
    // A skill turn mirrors the real engine: the reply pauses on a skill
    // directive, the backend strips it and replaces the live buffer, then the
    // continuation streams into the same message.
    const segments: string[][] = skillName
      ? [
          ["One moment", " — loading", " that skill.", `\n\n[[skill:${skillName}]]`],
          ["\n\nHere is your answer", " from the skill", "."],
        ]
      : [
          [
            "Hello",
            " from",
            " the",
            " mock",
            " backend",
            "!",
            "\n\n```bash\n",
            "echo alli\n",
            "```",
          ],
        ];
    let phase: "reasoning" | "answer" = "reasoning";
    let segment = 0;
    let index = 0;
    let content = "";
    const tick = () => {
      const list = messages.get(sessionId) ?? [];
      const target = list.find((m) => m.id === assistantId);
      if (phase === "reasoning") {
        if (index >= reasoningParts.length) {
          phase = "answer";
          index = 0;
        } else {
          const text = reasoningParts[index++];
          if (target) target.reasoning += text;
          reasoningListeners.emit({ message_id: assistantId, session_id: sessionId, text });
          timers.set(assistantId, setTimeout(tick, reasoningPacing));
          return;
        }
      }
      const parts = segments[segment] ?? [];
      if (index >= parts.length) {
        if (segment < segments.length - 1) {
          // The directive ended the segment: strip it (final line, exactly the
          // backend's contract), replace the live buffer, then continue.
          content = content.replace(/\n*\[\[skill:[^\]]*\]\]$/, "");
          if (target) target.content = content;
          replaceListeners.emit({
            message_id: assistantId,
            session_id: sessionId,
            content,
          });
          segment += 1;
          index = 0;
          timers.set(assistantId, setTimeout(tick, answerPacing));
          return;
        }
        doneListeners.emit({
          message_id: assistantId,
          session_id: sessionId,
          content,
          reasoning: target?.reasoning ?? "",
          cancelled: false,
        });
        return;
      }
      const text = parts[index++];
      content += text;
      if (target) target.content = content;
      deltaListeners.emit({ message_id: assistantId, session_id: sessionId, text });
      timers.set(assistantId, setTimeout(tick, answerPacing));
    };
    timers.set(assistantId, setTimeout(tick, reasoningPacing));
  };

  return {
    async settingsGet(key) {
      return settings.get(key) ?? null;
    },
    async settingsAll() {
      return Object.fromEntries(settings);
    },
    async settingsSet(key, value) {
      settings.set(key, value);
    },

    async providersList() {
      return providers.map((p) => ({ ...p }));
    },
    async providerUpsert(pid, label, baseUrl, apiKey) {
      const existing = providers.find((p) => p.id === pid);
      if (existing) {
        existing.label = label;
        existing.base_url = baseUrl;
        existing.has_key = existing.has_key || Boolean(apiKey);
      } else {
        providers.push({
          id: pid,
          label,
          base_url: baseUrl,
          has_key: Boolean(apiKey),
          is_default: providers.length === 0,
        });
      }
      if (!settings.has("default.provider_id")) settings.set("default.provider_id", pid);
    },
    async providerDelete(pid) {
      const index = providers.findIndex((p) => p.id === pid);
      if (index >= 0) providers.splice(index, 1);
    },
    async providerTest() {
      return 2;
    },
    async modelsFetch(): Promise<ModelInfo[]> {
      return [{ id: "mock-fast" }, { id: "mock-smart" }];
    },

    async sessionsList(currentSessionId) {
      // Mirrors the backend: history holds sessions with messages, plus the
      // current session even while it is still empty (the chat on screen).
      return sessions
        .filter((s) => (messages.get(s.id)?.length ?? 0) > 0 || s.id === currentSessionId)
        .map((s) => ({ ...s }));
    },
    async sessionCreate() {
      const session: Session = {
        id: id("session"),
        title: "New chat",
        created_at: Date.now(),
        updated_at: Date.now(),
        last_message_at: null,
        provider_id: settings.get("default.provider_id") ?? null,
        model_id: settings.get("default.model_id") ?? null,
      };
      sessions.unshift(session);
      messages.set(session.id, []);
      return { ...session };
    },
    async sessionRename(sessionId, title) {
      const session = sessions.find((s) => s.id === sessionId);
      if (session) session.title = title;
    },
    async sessionDelete(sessionId) {
      const index = sessions.findIndex((s) => s.id === sessionId);
      if (index >= 0) sessions.splice(index, 1);
      messages.delete(sessionId);
    },
    async sessionSetModel(sessionId, providerId, modelId) {
      const session = sessions.find((s) => s.id === sessionId);
      if (session) {
        session.provider_id = providerId;
        session.model_id = modelId;
      }
      settings.set("default.provider_id", providerId);
      settings.set("default.model_id", modelId);
    },

    async messagesList(sessionId, limit) {
      const all = (messages.get(sessionId) ?? []).map((m) => ({ ...m }));
      const take = limit && limit < all.length ? limit : all.length;
      const page: MessagePage = {
        messages: all.slice(all.length - take),
        has_more: all.length > take,
      };
      return page;
    },
    async transcriptExport() {
      return "mock-transcript.md";
    },
    async captureRequest() {
      const info: CaptureInfo = {
        title: "Mock Document",
        width: 1280,
        height: 720,
        source: "manual",
      };
      pendingCapture = info;
      captureStateListeners.emit({
        state: "capturing",
        title: null,
        message: null,
        message_id: null,
      });
      captureStateListeners.emit({
        state: "captured",
        title: info.title,
        message: null,
        message_id: null,
      });
      return info;
    },
    async capturePendingClear() {
      pendingCapture = null;
    },
    async capturePendingInfo() {
      return pendingCapture ? { ...pendingCapture } : null;
    },
    async captureConsent(messageId, allow) {
      if (!allow) {
        captureStateListeners.emit({
          state: "declined",
          title: null,
          message: null,
          message_id: messageId,
        });
      }
    },
    async snippingInfo() {
      return null;
    },
    async snippingApply(_x, _y, width, height) {
      const info: CaptureInfo = {
        title: "Screen selection",
        width,
        height,
        source: "snipping",
      };
      pendingCapture = info;
      captureStateListeners.emit({
        state: "captured",
        title: info.title,
        message: null,
        message_id: null,
      });
      return info;
    },
    async snippingCancel() {},
    async skillsList() {
      return skills.map((skill) => ({ ...skill }));
    },
    async skillsImport(request) {
      if (request.kind === "paste") {
        const parsed = parsePastedSkill(request.value);
        if (!parsed) {
          throw new Error("SKILL.md must start with `---` YAML frontmatter");
        }
        const skill: Skill = {
          id: id("skill"),
          name: parsed.name,
          description: parsed.description,
          body: request.value,
          enabled: true,
          source: "paste",
          installed_at: Date.now(),
        };
        skills.push(skill);
        return { ...skill };
      }
      // Folder/URL fetch paths are native; the mock accepts them as canned
      // successes so the UI flows stay testable end to end.
      const skill: Skill = {
        id: id("skill"),
        name: request.kind === "folder" ? "Folder skill" : "URL skill",
        description: `Imported from ${request.kind}.`,
        body: "Mock import.",
        enabled: true,
        source: request.kind,
        installed_at: Date.now(),
      };
      skills.push(skill);
      return { ...skill };
    },
    async skillsSetEnabled(skillId, enabled) {
      const skill = skills.find((s) => s.id === skillId);
      if (skill) skill.enabled = enabled;
    },
    async skillsDelete(skillId) {
      const skill = skills.find((s) => s.id === skillId);
      if (skill?.source === "builtin") {
        throw new Error("built-in skills can be disabled, not deleted");
      }
      const index = skills.findIndex((s) => s.id === skillId);
      if (index >= 0) skills.splice(index, 1);
    },
    async transcribe() {
      return "Hello from voice input.";
    },
    async sttKeySet() {},
    async sttKeyHas() {
      return false;
    },
    async searchKeySet(backend, key) {
      if (key.trim().length > 0) searchKeys.add(backend);
      else searchKeys.delete(backend);
    },
    async searchKeyHas(backend) {
      return searchKeys.has(backend);
    },
    async searchMessages(query) {
      const hits: SearchHit[] = [];
      for (const session of sessions) {
        for (const message of messages.get(session.id) ?? []) {
          const index = message.content.toLowerCase().indexOf(query.toLowerCase());
          if (query && index >= 0) {
            hits.push({
              message_id: message.id,
              session_id: session.id,
              session_title: session.title,
              snippet: message.content.slice(Math.max(0, index - 20), index + 40),
              created_at: message.created_at,
            });
          }
        }
      }
      return hits;
    },

    async messageSend(sessionId, text, skillId) {
      // Test hook: e2e reads which skill rode this send.
      (globalThis as Record<string, unknown>).__mockLastSkillId = skillId ?? null;
      // The real backend consumes the pending set; the marker row it writes is
      // mirrored here so UI tests see the same transcript shape.
      const rode = attachments.map((attachment) =>
        attachment.truncated ? `${attachment.name} (truncated)` : attachment.name,
      );
      attachments.splice(0);
      const list = messages.get(sessionId) ?? [];
      const user: Message = {
        id: id("user"),
        session_id: sessionId,
        role: "user",
        content: text,
        created_at: Date.now(),
        kind: "normal",
        source: rode.length > 0 ? "file" : "text",
        reasoning: "",
        interrupted: false,
      };
      const assistant: Message = {
        id: id("assistant"),
        session_id: sessionId,
        role: "assistant",
        content: "",
        created_at: Date.now() + 1,
        kind: "normal",
        source: "text",
        reasoning: "",
        interrupted: false,
      };
      if (rode.length > 0) {
        list.push(user, {
          id: id("marker"),
          session_id: sessionId,
          role: "system",
          content: `Attached ${rode.join(", ")}`,
          created_at: Date.now(),
          kind: "file_marker",
          source: "marker",
          reasoning: "",
          interrupted: false,
        }, assistant);
      } else {
        list.push(user, assistant);
      }
      messages.set(sessionId, list);
      pendingCapture = null; // consumed by the next send

      const session = sessions.find((s) => s.id === sessionId);
      if (session && session.title === "New chat") session.title = text.slice(0, 60);
      if (session) session.last_message_at = Date.now();

      reply(sessionId, assistant.id, skillId ? skills.find((s) => s.id === skillId)?.name : undefined);
      return { ...assistant };
    },
    async messageStop(messageId) {
      const timer = timers.get(messageId);
      if (timer) clearTimeout(timer);
      timers.delete(messageId);
      // Emit a terminal event, exactly like the Rust engine does on cancel.
      for (const [sessionId, list] of messages) {
        const target = list.find((m) => m.id === messageId);
        if (target) {
          target.interrupted = true;
          doneListeners.emit({
            message_id: messageId,
            session_id: sessionId,
            content: target.content,
            reasoning: target.reasoning,
            cancelled: true,
          });
          return;
        }
      }
    },
    async chatMaybeCompact() {},
    async messageRegenerate(messageId) {
      for (const [sessionId, list] of messages) {
        const index = list.findIndex((m) => m.id === messageId);
        if (index >= 0) {
          // Mirrors the backend: drop the old answer (and anything after it)
          // and start a fresh generation under a new message id.
          list.splice(index);
          const assistant: Message = {
            id: id("assistant"),
            session_id: sessionId,
            role: "assistant",
            content: "",
            created_at: Date.now(),
            kind: "normal",
            source: "text",
            reasoning: "",
            interrupted: false,
          };
          list.push(assistant);
          const session = sessions.find((s) => s.id === sessionId);
          if (session) session.last_message_at = Date.now();
          reply(sessionId, assistant.id);
          return { ...assistant };
        }
      }
      throw new Error("message not found");
    },
    async messageEditResubmit(messageId, text) {
      for (const [sessionId, list] of messages) {
        const index = list.findIndex((m) => m.id === messageId);
        if (index >= 0) {
          list[index].content = text;
          list.splice(index + 1);
          const assistant: Message = {
            id: id("assistant"),
            session_id: sessionId,
            role: "assistant",
            content: "",
            created_at: Date.now(),
            kind: "normal",
            source: "text",
            reasoning: "",
            interrupted: false,
          };
          list.push(assistant);
          reply(sessionId, assistant.id);
          return { ...assistant };
        }
      }
      throw new Error("message not found");
    },

    async windowHide() {},
    async uiReady() {},
    async windowExpand() {},
    async windowToggleSize() {},
    async windowPinSet() {},
    async autostartGet() {
      return { ...autostart, registered: autostart.enabled };
    },
    async autostartSet(enabled) {
      autostart.enabled = enabled;
      // Re-enabling rewrites the entry, which clears a Task Manager block.
      if (enabled) autostart.blocked = false;
      return { ...autostart, registered: autostart.enabled };
    },
    async attachmentsPick() {
      const skipped: string[] = [];
      if (attachments.length >= 3) {
        skipped.push("up to 3 attachments per message");
      } else {
        attachments.push({
          id: id("attach"),
          name: "notes.md",
          kind: "text",
          truncated: false,
        });
      }
      return { attachments: attachments.map((attachment) => ({ ...attachment })), skipped };
    },
    async attachmentsAddImage(bytesBase64, name) {
      if (bytesBase64.length === 0) throw new Error("the pasted image was empty");
      if (attachments.length >= 3) throw new Error("up to 3 attachments per message");
      attachments.push({
        id: id("attach"),
        name: name.trim() || "Pasted image.png",
        kind: "image",
        truncated: false,
      });
      return attachments.map((attachment) => ({ ...attachment }));
    },
    async attachmentsRemove(id) {
      const index = attachments.findIndex((attachment) => attachment.id === id);
      if (index >= 0) attachments.splice(index, 1);
      return attachments.map((attachment) => ({ ...attachment }));
    },
    async attachmentsInfo() {
      return attachments.map((attachment) => ({ ...attachment }));
    },
    async hotkeySet(chord) {
      settings.set("window.summon_chord", chord);
      return chord;
    },
    async appVersion() {
      return "0.1.0";
    },
    async updateReady() {
      return null;
    },
    async updateInstall() {},

    onSummon(cb) {
      return summonListeners.add(() => cb());
    },
    onWindowHidden(cb) {
      return windowHiddenListeners.add(() => cb());
    },
    onWindowShown(cb) {
      return windowShownListeners.add(() => cb());
    },
    onSearchState(cb) {
      return searchStateListeners.add((payload) => cb(payload));
    },
    onSearchSources(cb) {
      return searchSourcesListeners.add((payload) => cb(payload));
    },
    onTrayNewChat(cb) {
      return trayNewChatListeners.add(() => cb());
    },
    onHotkeyConflict(cb) {
      return conflictListeners.add(cb);
    },
    onStreamDelta(cb) {
      return deltaListeners.add(cb);
    },
    onStreamReasoning(cb) {
      return reasoningListeners.add(cb);
    },
    onStreamDone(cb) {
      return doneListeners.add(cb);
    },
    onStreamReplace(cb) {
      return replaceListeners.add(cb);
    },
    onSelectionPrefill(cb) {
      return selectionPrefillListeners.add(cb);
    },
    onUpdateReady(cb) {
      return updateReadyListeners.add(cb);
    },
    onStreamError(cb) {
      return errorListeners.add(cb);
    },
    onChatNotice(cb) {
      return noticeListeners.add(cb);
    },
    onCaptureState(cb) {
      return captureStateListeners.add(cb);
    },
    onSnippingShow(cb) {
      return snippingShowListeners.add(cb);
    },
  };
}
