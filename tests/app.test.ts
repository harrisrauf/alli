import { describe, expect, it, vi } from "vitest";
import { createApp, liveSearchSuperseded, type App } from "../src/app";
import {
  createMockBackend,
  emitMockCaptureState,
  emitMockChatNotice,
  emitMockHotkeyConflict,
  emitMockSelectionPrefill,
  emitMockStreamDone,
  emitMockStreamError,
  emitMockUpdateReady,
  emitMockWindowHidden,
  emitMockWindowShown,
  emitMockSearchState,
  emitMockSearchSources,
} from "../src/mock";
import type { Backend, Message } from "../src/types";
import { GREETINGS, pickGreeting } from "../src/greeting";

async function mount(): Promise<{ root: HTMLElement; backend: Backend; app: App }> {
  const root = document.createElement("div");
  document.body.append(root);
  const backend = createMockBackend();
  const app = createApp(root, backend);
  await app.init();
  return { root, backend, app };
}

async function mountWith(backend: Backend): Promise<{ root: HTMLElement; app: App }> {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(root, backend);
  await app.init();
  return { root, app };
}

/** Installs a fake MediaRecorder + microphone so voice input is testable. */
function installFakeRecorder(): {
  instances: Array<{ emit: (text: string) => void; stop: () => void }>;
  calls: () => number;
  restore: () => void;
} {
  type Handler = (event: { data?: Blob }) => void;
  const instances: Array<{ emit: (text: string) => void; stop: () => void }> = [];
  let calls = 0;
  class FakeRecorder {
    handlers: Record<string, Handler[]> = {};
    state = "inactive";
    constructor(public stream: unknown) {
      const self = this;
      instances.push({
        emit(text: string) {
          for (const callback of self.handlers["dataavailable"] ?? []) {
            callback({ data: new Blob([text], { type: "audio/webm" }) });
          }
        },
        stop() {
          self.state = "inactive";
          for (const callback of self.handlers["stop"] ?? []) callback({});
        },
      });
    }
    addEventListener(type: string, callback: Handler) {
      (this.handlers[type] ??= []).push(callback);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      for (const callback of this.handlers["stop"] ?? []) callback({});
    }
  }

  const scope = globalThis as Record<string, unknown>;
  const originalRecorder = scope.MediaRecorder;
  const originalDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  scope.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: () => {
        calls += 1;
        return Promise.resolve({ getTracks: () => [] });
      },
    },
  });
  return {
    instances,
    calls: () => calls,
    restore: () => {
      scope.MediaRecorder = originalRecorder;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalDevices?.value,
      });
    },
  };
}

async function waitFor(check: () => boolean, timeout = 2500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function submitComposer(root: HTMLElement, text: string): void {
  const input = root.querySelector<HTMLInputElement>('[data-testid="compact-input"]')!;
  input.value = text;
  input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

/** Dispatches a paste event with one fake clipboard item, returning the event
 * so tests can assert whether the handler intercepted it. */
function pasteInto(
  target: HTMLTextAreaElement,
  item: { kind: string; type: string; file: unknown },
): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: {
        [Symbol.iterator]: function* () {
          yield { kind: item.kind, type: item.type, getAsFile: () => item.file };
        },
      },
    },
  });
  target.dispatchEvent(event);
  return event;
}

function fakeImageFile(bytes: number[]): File {
  return new File([new Uint8Array(bytes)], "clipboard.png", { type: "image/png" });
}

describe("app", () => {
  it("renders both layouts with stable test ids", async () => {
    const { root } = await mount();

    for (const id of [
      "compact-window",
      "compact-library",
      "compact-header-logo",
      "compact-model",
      "compact-think",
      "compact-pin",
      "compact-expand",
      "compact-close",
      "compact-monogram",
      "compact-greeting",
      "compact-input",
      "compact-send",
      "expanded-window",
      "expanded-monogram",
      "expanded-chrome",
      "expanded-wordmark",
      "sidebar-toggle",
      "expanded-compact",
      "expanded-close",
      "expanded-new-chat",
      "expanded-search",
      "expanded-session-list",
      "expanded-settings",
      "settings-page",
      "provider-form",
      "library-panel",
    ]) {
      expect(root.querySelector(`[data-testid="${id}"]`), `missing ${id}`).not.toBeNull();
    }
    expect(GREETINGS).toContain(
      root.querySelector('[data-testid="compact-greeting"]')!.textContent,
    );
  });

  it("shows the first-run setup card until a provider exists", async () => {
    const { root } = await mount();
    const card = root.querySelector<HTMLElement>('[data-testid="setup-card"]')!;
    expect(card.hidden).toBe(false);

    const preset = root.querySelector<HTMLSelectElement>('[data-testid="provider-preset"]')!;
    preset.value = "commandcode";
    preset.dispatchEvent(new Event("change"));
    root
      .querySelector<HTMLFormElement>('[data-testid="provider-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => card.hidden);
  });

  it("prefills the provider form from the first preset on open", async () => {
    const { root } = await mount();
    const id = root.querySelector<HTMLInputElement>('[data-testid="provider-id"]')!;
    const label = root.querySelector<HTMLInputElement>('[data-testid="provider-label"]')!;
    const url = root.querySelector<HTMLInputElement>('[data-testid="provider-url"]')!;
    expect(id.value).toBe("commandcode");
    expect(label.value).toBe("Command Code");
    expect(url.value).toBe("https://api.commandcode.ai/provider/v1");
  });

  it("offers the hosted provider presets and fills their endpoints", async () => {
    const { root } = await mount();
    const preset = root.querySelector<HTMLSelectElement>('[data-testid="provider-preset"]')!;
    const id = root.querySelector<HTMLInputElement>('[data-testid="provider-id"]')!;
    const label = root.querySelector<HTMLInputElement>('[data-testid="provider-label"]')!;
    const url = root.querySelector<HTMLInputElement>('[data-testid="provider-url"]')!;
    const expected: Array<[string, string, string]> = [
      ["anthropic", "Anthropic (Claude)", "https://api.anthropic.com/v1"],
      ["gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai"],
      ["deepseek", "DeepSeek", "https://api.deepseek.com"],
      ["xai", "xAI (Grok)", "https://api.x.ai/v1"],
      ["mistral", "Mistral AI", "https://api.mistral.ai/v1"],
      ["together", "Together AI", "https://api.together.xyz/v1"],
      ["cerebras", "Cerebras", "https://api.cerebras.ai/v1"],
      ["opencode", "OpenCode", "https://opencode.ai/inference/openai/v1"],
    ];
    for (const [value, labelText, baseUrl] of expected) {
      expect(Array.from(preset.options).some((option) => option.value === value)).toBe(true);
      preset.value = value;
      preset.dispatchEvent(new Event("change"));
      expect(id.value).toBe(value);
      expect(label.value).toBe(labelText);
      expect(url.value).toBe(baseUrl);
    }
  });

  it("shows the default model in a fresh chat instead of No model", async () => {
    const backend = createMockBackend();
    await backend.settingsSet("default.provider_id", "commandcode");
    await backend.settingsSet("default.model_id", "mock-model-flash");
    const { root } = await mountWith(backend);
    const chip = root.querySelector<HTMLElement>('[data-testid="expanded-model"]')!;
    expect(chip.textContent).toBe("mock-model-flash");
  });

  it("creates a session, streams a reply, and renders it", async () => {
    const { root } = await mount();

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    submitComposer(root, "hello there");

    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    expect(root.textContent).toContain("hello there");
  });

  it("signals the first frame so the launch window can show", async () => {
    const backend = createMockBackend();
    let readyCalls = 0;
    backend.uiReady = async () => {
      readyCalls += 1;
    };
    await mountWith(backend);
    expect(readyCalls).toBe(1);
  });

  it("renders a search card with sources and expands it in place", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "search-1",
          session_id: sessionId,
          role: "system",
          content: "rust async runtime",
          created_at: Date.now(),
          kind: "search_marker",
          source: "marker",
          reasoning: "",
          interrupted: false,
          sources: [
            {
              title: "Rust async book",
              url: "https://rust-lang.github.io/async-book/",
              host: "rust-lang.github.io",
            },
            { title: "Tokio tutorial", url: "https://tokio.rs/tokio/tutorial", host: "tokio.rs" },
            { title: "Bad source", url: "javascript:alert(1)", host: "evil.example" },
          ],
        },
      ],
    });

    await waitFor(() => root.querySelector('[data-testid="search-toggle-search-1"]') !== null);
    const toggle = root.querySelector<HTMLButtonElement>('[data-testid="search-toggle-search-1"]')!;
    expect(toggle.textContent).toContain("Searched the web");
    expect(toggle.textContent).toContain("rust async runtime");
    expect(toggle.textContent).toContain("3 sources");
    expect(
      toggle.querySelector<HTMLElement>(".search-card-title")!.classList.contains("shimmer"),
    ).toBe(false);

    const list = root.querySelector<HTMLElement>('[data-testid="search-sources-search-1"]')!;
    expect(list.hidden).toBe(true);
    toggle.click();
    expect(list.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // Only http(s) sources become links; a hostile scheme stays plain text.
    expect(list.querySelectorAll("a").length).toBe(2);
    expect(list.textContent).toContain("tokio.rs");
    expect(list.textContent).toContain("evil.example");
    toggle.click();
    expect(list.hidden).toBe(true);

    // Icons can arrive after the card rendered; patch it without a reload.
    emitMockSearchSources({
      session_id: sessionId,
      message_id: "search-1",
      sources: [
        {
          title: "Rust async book",
          url: "https://rust-lang.github.io/async-book/",
          host: "rust-lang.github.io",
          favicon: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
    });
    await waitFor(
      () =>
        root.querySelector('[data-testid="message-search-1"] .search-favicon img') !== null,
    );
  });

  it("drops the live search card when its persisted marker arrives", () => {
    const assistant: Message = {
      id: "assistant",
      session_id: "s",
      role: "assistant",
      content: "answer",
      created_at: 2,
      kind: "normal",
      source: "text",
      reasoning: "",
      interrupted: false,
    };
    const marker: Message = {
      ...assistant,
      id: "marker",
      role: "system",
      content: "gaza",
      kind: "search_marker",
      source: "marker",
      created_at: 1,
    };
    const live = { messageId: "assistant", query: "gaza" };
    expect(liveSearchSuperseded(live, [marker, assistant])).toBe(true);
    expect(liveSearchSuperseded(live, [assistant])).toBe(false);
    expect(liveSearchSuperseded({ ...live, query: "other" }, [marker, assistant])).toBe(false);
    expect(liveSearchSuperseded(null, [marker, assistant])).toBe(false);
  });

  it("shows live search progress above the streaming reply", async () => {
    const backend = createMockBackend({ reasoningPacingMs: 80, answerPacingMs: 250 });
    const { root, app } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "search please");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    const messageId = app.store.get().streamingMessageId!;
    const sessionId = app.store.get().currentSessionId!;

    emitMockSearchState({
      session_id: sessionId,
      message_id: messageId,
      phase: "searching",
      query: "tavily pricing",
      sources: [],
    });
    await waitFor(() => root.querySelector('[data-testid="live-search"]') !== null);
    expect(
      root.querySelector<HTMLElement>('[data-testid="live-search"]')!.textContent,
    ).toContain("Searching");
    expect(
      root
        .querySelector<HTMLElement>('[data-testid="live-search"] .search-card-title')!
        .classList.contains("shimmer"),
    ).toBe(true);
    expect(root.textContent).toContain("tavily pricing");

    emitMockSearchState({
      session_id: sessionId,
      message_id: messageId,
      phase: "sources",
      query: "tavily pricing",
      sources: [{ title: "Pricing", url: "https://tavily.com/pricing", host: "tavily.com" }],
    });
    await waitFor(() => (root.textContent ?? "").includes("Reading"));
    expect(
      root.querySelector<HTMLElement>('[data-testid="live-search"]')!.textContent,
    ).toContain("1 source");

    // The transient card clears when the turn settles.
    await waitFor(() => app.store.get().streamingMessageId === null, 8000);
    expect(root.querySelector('[data-testid="live-search"]')).toBeNull();
  });

  it("does not move the transcript while a reply streams", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    // jsdom has no layout: give the compact transcript real metrics
    // (600 px of content in a 300 px viewport, scrolled to the bottom).
    const surface = root.querySelector<HTMLElement>('[data-testid="compact-messages"]')!;
    let scrollHeight = 600;
    Object.defineProperty(surface, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(surface, "clientHeight", { get: () => 300, configurable: true });
    surface.scrollTop = 300;

    submitComposer(root, "stream please");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    const anchoredAt = surface.scrollTop;

    // New text lands below the fold. The reader stays put; the jump affordance
    // is what announces the live edge now.
    scrollHeight = 2000;
    const jump = root.querySelector<HTMLElement>('[data-testid="compact-jump"]')!;
    await waitFor(() => !jump.hidden);
    expect(surface.scrollTop).toBe(anchoredAt);
  });

  it("streams into the conversation while showing the stop affordance", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    submitComposer(root, "hi");

    await waitFor(() => root.textContent!.includes("Hello"));
    const send = root.querySelector<HTMLButtonElement>('[data-testid="compact-send"]')!;
    // While streaming the button is labeled Stop; after completion it returns to Send.
    await waitFor(() => send.getAttribute("aria-label") === "Send");
  });

  it("paints each live delta into the active layout and catches the other up on completion", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    const compact = root.querySelector<HTMLElement>('[data-testid="compact-messages"]')!;
    const expanded = root.querySelector<HTMLElement>('[data-testid="expanded-messages"]')!;
    let activePaintedMidStream = false;

    const observer = new MutationObserver(() => {
      const send = root.querySelector<HTMLButtonElement>('[data-testid="compact-send"]')!;
      const stillStreaming = send.getAttribute("aria-label") === "Stop";
      // The hidden surface no longer parses the same HTML on every tick; the
      // active one must still paint live.
      if (stillStreaming && (compact.textContent ?? "").includes("H")) {
        activePaintedMidStream = true;
      }
    });
    observer.observe(compact, { childList: true, subtree: true, characterData: true });

    submitComposer(root, "hi");
    const send = root.querySelector<HTMLButtonElement>('[data-testid="compact-send"]')!;
    // Wait until the stream is actually running before waiting for it to end -
    // the label is still "Send" for the moment between submit and first delta.
    await waitFor(() => root.textContent!.includes("Hello"));
    await waitFor(() => send.getAttribute("aria-label") === "Send");
    observer.disconnect();

    expect(activePaintedMidStream).toBe(true);
    expect(compact.textContent).toContain("mock backend!");
    expect(expanded.textContent).toContain("mock backend!");
  });

  it("asks the backend to compact after a reply settles", async () => {
    const { root, backend, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    const compact = vi.spyOn(backend, "chatMaybeCompact");
    submitComposer(root, "hi");
    const send = root.querySelector<HTMLButtonElement>('[data-testid="compact-send"]')!;
    await waitFor(() => root.textContent!.includes("mock backend!"));
    await waitFor(() => send.getAttribute("aria-label") === "Send");
    await waitFor(() => compact.mock.calls.length > 0);
    expect(compact).toHaveBeenCalledWith(app.store.get().currentSessionId);
  });

  it("hides the window on Escape", async () => {
    const { backend } = await mount();
    const hide = vi.spyOn(backend, "windowHide");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("renders command failures in the error bar and dismisses them", async () => {
    const { root, app } = await mount();
    const bar = root.querySelector<HTMLElement>('[data-testid="compact-error"]')!;
    expect(bar.hidden).toBe(true);

    app.store.set({ error: "No API key stored for provider 'commandcode'." });

    expect(bar.hidden).toBe(false);
    expect(bar.textContent).toContain("No API key stored");

    root.querySelector<HTMLButtonElement>('[data-testid="compact-error-dismiss"]')!.click();
    expect(bar.hidden).toBe(true);
  });

  it("opens and closes the settings modal", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    const overlay = root.querySelector<HTMLElement>('[data-testid="settings-overlay"]')!;
    expect(overlay.hidden).toBe(false);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

    expect(overlay.hidden).toBe(true);
  });

  it("opening settings does not rebuild the conversation", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));

    const before = root.querySelector<HTMLElement>(".msg-user .msg-content")!;

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    expect(root.querySelector<HTMLElement>(".msg-user .msg-content")).toBe(before);
    expect(before.isConnected).toBe(true);

    root.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click();
    expect(root.querySelector<HTMLElement>(".msg-user .msg-content")).toBe(before);
    expect(before.isConnected).toBe(true);
  });

  it("switches theme via the segmented control", async () => {
    const { root } = await mount();

    root.querySelector<HTMLButtonElement>('[data-testid="theme-dark"]')!.click();
    expect(document.documentElement.dataset.theme).toBe("dark");

    root.querySelector<HTMLButtonElement>('[data-testid="theme-auto"]')!.click();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("offers three palettes per mode and remembers each mode's choice", async () => {
    const { root, backend } = await mount();
    expect(document.documentElement.dataset.palette).toBe("paper");

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const select = root.querySelector<HTMLSelectElement>('[data-testid="palette-select"]')!;
    expect([...select.options].map((option) => option.value)).toEqual(["paper", "mist", "sand"]);
    expect(select.value).toBe("paper");

    select.value = "mist";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.documentElement.dataset.palette).toBe("mist");
    expect(await backend.settingsGet("appearance.palette_light")).toBe("mist");

    // Dark mode offers its own three and keeps its own choice.
    root.querySelector<HTMLButtonElement>('[data-testid="theme-dark"]')!.click();
    expect([...select.options].map((option) => option.value)).toEqual(["noir", "slate", "ember"]);
    expect(select.value).toBe("noir");
    expect(document.documentElement.dataset.palette).toBe("noir");

    select.value = "ember";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(document.documentElement.dataset.palette).toBe("ember");
    expect(await backend.settingsGet("appearance.palette_dark")).toBe("ember");

    // Back to light: the earlier light pick is still in effect.
    root.querySelector<HTMLButtonElement>('[data-testid="theme-light"]')!.click();
    expect(select.value).toBe("mist");
    expect(document.documentElement.dataset.palette).toBe("mist");
  });

  it("toggles launch at sign in and persists the choice", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const toggle = root.querySelector<HTMLInputElement>('[data-testid="autostart-toggle"]')!;
    const note = root.querySelector<HTMLElement>('[data-testid="autostart-note"]')!;
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(note.hidden).toBe(true);

    const calls: boolean[] = [];
    const original = backend.autostartSet.bind(backend);
    backend.autostartSet = async (enabled) => {
      calls.push(enabled);
      return original(enabled);
    };

    toggle.click();
    await waitFor(() => calls.length === 1);
    expect(calls[0]).toBe(false);
    expect(toggle.checked).toBe(false);

    toggle.click();
    await waitFor(() => calls.length === 2);
    expect(calls[1]).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(note.hidden).toBe(true);
  });

  it("explains a Task Manager block and clears it on re-enable", async () => {
    const { root } = await mountWith(createMockBackend({ autostartBlocked: true }));
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const toggle = root.querySelector<HTMLInputElement>('[data-testid="autostart-toggle"]')!;
    const note = root.querySelector<HTMLElement>('[data-testid="autostart-note"]')!;
    expect(toggle.checked).toBe(true);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("Task Manager");

    toggle.click();
    await waitFor(() => toggle.checked === false);
    expect(note.hidden).toBe(true);

    toggle.click();
    await waitFor(() => toggle.checked === true);
    expect(note.hidden).toBe(true);
  });

  it("disables the startup row in dev builds", async () => {
    const { root } = await mountWith(createMockBackend({ autostartSupported: false }));
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const toggle = root.querySelector<HTMLInputElement>('[data-testid="autostart-toggle"]')!;
    const note = root.querySelector<HTMLElement>('[data-testid="autostart-note"]')!;
    expect(toggle.disabled).toBe(true);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("installed builds");
  });

  it("rebinds the summon chord from the Shortcuts tab", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-shortcuts"]')!.click();
    const value = root.querySelector<HTMLElement>('[data-testid="summon-chord-value"]')!;
    const change = root.querySelector<HTMLButtonElement>('[data-testid="summon-chord-change"]')!;
    expect(value.textContent).toBe("Alt+Shift+A");

    // Esc cancels without touching the chord or closing settings.
    change.click();
    expect(change.textContent).toBe("Press keys…");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(change.textContent).toBe("Change");
    expect(root.querySelector<HTMLElement>('[data-testid="settings-overlay"]')!.hidden).toBe(false);

    // A supported combo rebinds through the backend and persists.
    change.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyK", ctrlKey: true, altKey: true, bubbles: true }),
    );
    await waitFor(() => value.textContent === "Ctrl+Alt+K");
    expect(await backend.settingsGet("window.summon_chord")).toBe("Ctrl+Alt+K");
  });

  it("keeps the old chord when the backend rejects the rebind", async () => {
    const backend = createMockBackend();
    backend.hotkeySet = async () => {
      throw new Error("Ctrl+Alt+K could not be registered — it may be taken by another app.");
    };
    const { root } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-shortcuts"]')!.click();
    const value = root.querySelector<HTMLElement>('[data-testid="summon-chord-value"]')!;
    root.querySelector<HTMLButtonElement>('[data-testid="summon-chord-change"]')!.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyK", ctrlKey: true, altKey: true, bubbles: true }),
    );
    await waitFor(() => (root.textContent ?? "").includes("may be taken by another app"));
    expect(value.textContent).toBe("Alt+Shift+A");
  });

  it("shows the app version on the About tab", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-app"]')!.click();
    await waitFor(
      () =>
        root.querySelector<HTMLElement>('[data-testid="about-version"]')!.textContent ===
        "Version 0.1.0",
    );
  });

  it("offers a restart chip for a staged update only while idle", async () => {
    const { root, app, backend } = await mount();
    let installed = 0;
    backend.updateInstall = async () => {
      installed += 1;
    };
    const chips = Array.from(root.querySelectorAll<HTMLElement>('[data-testid$="-update"]'));
    expect(chips.length).toBe(2);
    expect(chips.every((chip) => chip.hidden)).toBe(true);

    emitMockUpdateReady({ version: "0.1.1" });
    expect(chips.every((chip) => !chip.hidden)).toBe(true);
    expect(chips[0].textContent).toContain("Alli 0.1.1 is ready");

    // Mid-stream the chip withdraws; it returns when the turn settles.
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    expect(chips.every((chip) => chip.hidden)).toBe(true);
    await waitFor(() => app.store.get().streamingMessageId === null);
    expect(chips.every((chip) => !chip.hidden)).toBe(true);

    chips[0].click();
    expect(installed).toBe(1);
  });

  it("hides the mic while typing and restores it when cleared", async () => {
    const { root } = await mount();
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    const mic = root.querySelector<HTMLElement>('[data-testid="compact-mic"]')!;

    expect(mic.hidden).toBe(false);

    input.value = "hello";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(mic.hidden).toBe(true);

    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(mic.hidden).toBe(false);
  });

  it("model selector empty state opens settings instead of dead-ending", async () => {
    const { root } = await mount();

    root.querySelector<HTMLButtonElement>('[data-testid="compact-model"]')!.click();
    const add = root.querySelector<HTMLButtonElement>('[data-testid="model-add-provider"]')!;
    expect(add).not.toBeNull();

    add.click();

    expect(root.querySelector<HTMLElement>('[data-testid="settings-overlay"]')!.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>('[data-testid="model-menu"]')!.hidden).toBe(true);
  });

  it("closes the model menu on an outside click", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="compact-model"]')!.click();
    const menu = root.querySelector<HTMLElement>('[data-testid="model-menu"]')!;
    expect(menu.hidden).toBe(false);

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));

    expect(menu.hidden).toBe(true);
  });

  it("filters models by normalized slug search", async () => {
    const { root } = await mount();

    root.querySelector<HTMLButtonElement>('[data-testid="setup-card-add"]')!.click();
    const preset = root.querySelector<HTMLSelectElement>('[data-testid="provider-preset"]')!;
    preset.value = "commandcode";
    preset.dispatchEvent(new Event("change"));
    root
      .querySelector<HTMLFormElement>('[data-testid="provider-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => root.querySelector<HTMLElement>('[data-testid="setup-card"]')!.hidden);
    root.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click();

    root.querySelector<HTMLButtonElement>('[data-testid="compact-model"]')!.click();
    await waitFor(() => root.querySelector('[data-testid="model-mock-fast"]') !== null);

    const search = root.querySelector<HTMLInputElement>('[data-testid="model-search"]')!;
    expect(document.activeElement).toBe(search);

    search.value = "smart";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector('[data-testid="model-mock-smart"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="model-mock-fast"]')).toBeNull();

    search.value = "zzz";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.textContent).toContain("No models match this search");
  });

  it("selects a model from the flat grouped menu and closes it", async () => {
    const { root } = await mount();

    // Add a provider through the setup flow so the menu has content.
    root.querySelector<HTMLButtonElement>('[data-testid="setup-card-add"]')!.click();
    const preset = root.querySelector<HTMLSelectElement>('[data-testid="provider-preset"]')!;
    preset.value = "commandcode";
    preset.dispatchEvent(new Event("change"));
    root
      .querySelector<HTMLFormElement>('[data-testid="provider-form"]')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => root.querySelector<HTMLElement>('[data-testid="setup-card"]')!.hidden);
    root.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click();

    root.querySelector<HTMLButtonElement>('[data-testid="compact-model"]')!.click();
    await waitFor(() => root.querySelector('[data-testid="model-mock-fast"]') !== null);
    root.querySelector<HTMLButtonElement>('[data-testid="model-mock-fast"]')!.click();

    await waitFor(() => root.querySelector<HTMLElement>('[data-testid="model-menu"]')!.hidden);
    await waitFor(
      () =>
        root.querySelector<HTMLElement>('[data-testid="compact-model"]')!.textContent ===
        "mock-fast",
    );
  });

  it("swaps the wordmark with the theme and marks the active segment", async () => {
    const { root } = await mount();
    const img = root.querySelector<HTMLImageElement>('[data-testid="compact-wordmark"]')!;

    root.querySelector<HTMLButtonElement>('[data-testid="theme-dark"]')!.click();
    expect(img.getAttribute("src")).toContain("wordmark-white");
    expect(
      root.querySelector('[data-testid="theme-dark"]')!.getAttribute("aria-pressed"),
    ).toBe("true");

    root.querySelector<HTMLButtonElement>('[data-testid="theme-light"]')!.click();
    expect(img.getAttribute("src")).toContain("wordmark-black");

    root.querySelector<HTMLButtonElement>('[data-testid="theme-auto"]')!.click();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("fills the pin head only while pinned", async () => {
    const { root } = await mount();
    const pin = root.querySelector<HTMLButtonElement>('[data-testid="compact-pin"]')!;
    expect(pin.querySelector(".pin-head-fill")).not.toBeNull();
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(pin.title).toBe("Unpin from top");

    pin.click();
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(pin.title).toBe("Pin on top");

    pin.click();
    expect(pin.getAttribute("aria-pressed")).toBe("true");
  });

  it("collapses and restores the expanded sidebar", async () => {
    const { root } = await mount();
    const body = root.querySelector(".expanded-body")!;
    const toggle = root.querySelector<HTMLButtonElement>('[data-testid="sidebar-toggle"]')!;

    expect(body.classList.contains("sidebar-collapsed")).toBe(false);

    toggle.click();
    expect(body.classList.contains("sidebar-collapsed")).toBe(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    toggle.click();
    expect(body.classList.contains("sidebar-collapsed")).toBe(false);
  });

  it("toggling the library panel never re-renders the conversation", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    submitComposer(root, "keep me");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));

    const before = root.querySelector('[data-testid="compact-messages"]')!.firstElementChild;
    const library = root.querySelector<HTMLButtonElement>('[data-testid="compact-library"]')!;
    library.click(); // open
    library.click(); // close
    const after = root.querySelector('[data-testid="compact-messages"]')!.firstElementChild;

    expect(after).toBe(before);
  });

  it("deletes a session through the confirmation card", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    root.querySelector<HTMLButtonElement>('[data-testid^="library-delete-"]')!.click();
    expect(root.querySelector<HTMLElement>('[data-testid="confirm-overlay"]')!.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>('[data-testid="confirm-card"]')!.textContent).toContain(
      "Delete session?",
    );

    root.querySelector<HTMLButtonElement>('[data-testid="confirm-cancel"]')!.click();
    expect(root.querySelector<HTMLElement>('[data-testid="confirm-overlay"]')!.hidden).toBe(true);
    expect(root.querySelector('[data-testid^="library-item-"]')).not.toBeNull();

    root.querySelector<HTMLButtonElement>('[data-testid^="library-delete-"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length === 0);
  });

  it("renames a session through the confirmation card input", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    root.querySelector<HTMLButtonElement>('[data-testid^="library-rename-"]')!.click();
    const input = root.querySelector<HTMLInputElement>('[data-testid="confirm-input"]')!;
    expect(input.hidden).toBe(false);
    input.value = "Renamed session";
    root.querySelector<HTMLButtonElement>('[data-testid="confirm-accept"]')!.click();

    await waitFor(() => root.textContent!.includes("Renamed session"));
  });

  it("shows the tiny header logo once the chat begins", async () => {
    const { root } = await mount();
    const logo = root.querySelector<HTMLElement>('[data-testid="compact-header-logo"]')!;
    expect(logo.hidden).toBe(true);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));

    expect(logo.hidden).toBe(false);
  });

  it("asks before truncating on edit-and-resubmit", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "original");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));

    root.querySelector<HTMLButtonElement>('[data-testid^="edit-"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="edit-save"]')!.click();

    expect(root.querySelector<HTMLElement>('[data-testid="confirm-overlay"]')!.hidden).toBe(false);
    root.querySelector<HTMLButtonElement>('[data-testid="confirm-cancel"]')!.click();
    expect(root.querySelector<HTMLElement>('[data-testid="confirm-overlay"]')!.hidden).toBe(true);
  });

  it("cycles the thinking effort and persists it", async () => {
    const { root, backend } = await mount();
    const pill = root.querySelector<HTMLButtonElement>('[data-testid="compact-think"]')!;
    expect(pill.textContent).toBe("Think · Default");

    pill.click();
    expect(pill.textContent).toBe("Think · Low");
    pill.click();
    expect(pill.textContent).toBe("Think · Medium");
    pill.click();
    expect(pill.textContent).toBe("Think · High");
    pill.click();
    expect(pill.textContent).toBe("Think · Default");
    expect(await backend.settingsGet("chat.reasoning_effort")).toBe("default");
  });

  it("ignores stream errors that belong to another session", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "a");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    const assistantId = app.store.get().streamingMessageId!;
    const firstSession = app.store.get().currentSessionId!;

    // Move to another session; a stale error for the first session arrives.
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== firstSession);

    emitMockStreamError({
      message_id: assistantId,
      session_id: firstSession,
      message: "boom",
      reasoning: "",
    });

    expect(app.store.get().error).toBeNull();
    expect(root.querySelector<HTMLElement>('[data-testid="compact-error"]')!.hidden).toBe(true);
  });

  it("applies a terminal event after the reveal loop was detached", async () => {
    const { root, app, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "stay here");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    const assistantId = app.store.get().streamingMessageId!;
    const firstSession = app.store.get().currentSessionId!;

    // Leave the session while the stream is attached, then return to it.
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== firstSession);
    const item = root.querySelector<HTMLElement>(`[data-testid="library-item-${firstSession}"]`)!;
    item.querySelector<HTMLButtonElement>(".library-item-open")!.click();
    await waitFor(() => app.store.get().currentSessionId === firstSession);
    expect(app.store.get().streamingMessageId).toBeNull();

    // Stop the generator, then deliver a terminal event for the detached stream.
    await backend.messageStop(assistantId);
    emitMockStreamDone({
      message_id: assistantId,
      session_id: firstSession,
      content: "Final answer",
      reasoning: "final thought",
      cancelled: false,
    });

    await waitFor(
      () =>
        (app.store.get().messages.find((m) => m.id === assistantId)?.content ?? "") ===
        "Final answer",
    );
    expect(root.textContent).toContain("Final answer");
  });
  it("restores the persisted thinking effort on start", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const backend = createMockBackend();
    await backend.settingsSet("chat.reasoning_effort", "high");
    const app = createApp(root, backend);
    await app.init();

    expect(root.querySelector('[data-testid="compact-think"]')!.textContent).toBe("Think · High");
    expect(app.store.get().reasoningEffort).toBe("high");
  });

  it("falls back to Default when the stored effort is invalid", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const backend = createMockBackend();
    await backend.settingsSet("chat.reasoning_effort", "banana");
    const app = createApp(root, backend);
    await app.init();

    expect(root.querySelector('[data-testid="compact-think"]')!.textContent).toBe("Think · Default");
    expect(app.store.get().reasoningEffort).toBe("default");
  });

  it("reverts the effort pill when persisting fails", async () => {
    const { root, backend, app } = await mount();
    vi.spyOn(backend, "settingsSet").mockRejectedValueOnce(new Error("disk full"));
    const pill = root.querySelector<HTMLButtonElement>('[data-testid="compact-think"]')!;

    pill.click();

    await waitFor(() => app.store.get().error !== null);
    expect(app.store.get().reasoningEffort).toBe("default");
    expect(pill.textContent).toBe("Think · Default");
  });

  it("copies a code pane to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "code please");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    // Click the finalized pane, not the plain streaming one.
    await waitFor(() => app.store.get().streamingMessageId === null);
    await waitFor(() => root.querySelector(".msg-assistant .code-copy") !== null);

    const button = root.querySelector<HTMLButtonElement>(".msg-assistant .code-copy")!;
    button.click();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("echo alli"));
    expect(button.textContent).toBe("Copied ✓");
  });

  it("regenerates into a live stream under a fresh message id", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "again");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    // Regenerate is a no-op while a stream is attached; wait for the drain.
    await waitFor(() => app.store.get().streamingMessageId === null);

    const before = app.store.get().messages.map((m) => m.id);
    root.querySelector<HTMLButtonElement>('[data-testid^="regenerate-"]')!.click();

    await waitFor(() => app.store.get().streamingMessageId !== null);
    await waitFor(() => {
      const last = app.store.get().messages.at(-1);
      return last?.role === "assistant" && (last.content ?? "").includes("mock backend!");
    });
    const after = app.store.get().messages.map((m) => m.id);
    expect(after.at(-1)).not.toBe(before.at(-1));
    expect(app.store.get().streamingMessageId).toBeNull();
  });

  it("shows the three-dot loader from the start, then swaps to thinking and the bubble", async () => {
    const backend = createMockBackend({ reasoningPacingMs: 400, answerPacingMs: 200 });
    const { root } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hi");

    await waitFor(() => root.querySelector('[data-testid="thinking-loader"]') !== null);
    const loader = root.querySelector<HTMLElement>('[data-testid="thinking-loader"]')!;
    expect(loader.querySelectorAll(".thinking-dot").length).toBe(3);
    expect(loader.getAttribute("role")).toBe("status");
    expect(loader.getAttribute("aria-label")).toBe("Thinking");

    await waitFor(() => root.querySelector(".msg-thinking .thinking-text") !== null);
    await waitFor(() => root.querySelector('[data-testid="thinking-loader"]') === null);
    expect(root.querySelector(".msg-thinking .thinking-text")!.textContent).toContain("Weighing");
  });

  it("streams the model's thinking into a collapsible block", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hi");

    await waitFor(() => root.querySelector(".msg-thinking .thinking-text") !== null);
    const liveBlock = root.querySelector<HTMLElement>(".msg-thinking")!;
    const liveHeader = root.querySelector<HTMLButtonElement>(".msg-thinking .thinking-toggle")!;
    // Collapsed at all times; the shimmer marks the live phase.
    expect(liveBlock.classList.contains("collapsed")).toBe(true);
    expect(liveHeader.classList.contains("streaming")).toBe(true);
    expect(liveHeader.textContent).toBe("Thinking…");
    expect(root.querySelector(".msg-thinking .thinking-text")!.textContent).toContain("Weighing");

    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    // Finalization (store rebuild) is a distinct step from the last paint.
    await waitFor(
      () =>
        root.querySelector<HTMLElement>(".msg-thinking .thinking-toggle")?.textContent ===
        "Thought",
    );
    const block = root.querySelector<HTMLElement>(".msg-thinking")!;
    const doneHeader = block.querySelector<HTMLButtonElement>(".thinking-toggle")!;
    expect(block.classList.contains("collapsed")).toBe(true);

    doneHeader.click();
    expect(block.classList.contains("collapsed")).toBe(false);
    expect(doneHeader.getAttribute("aria-expanded")).toBe("true");
  });

  it("navigates the session timeline with Ctrl+J and Ctrl+L", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "first");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    const sessionA = app.store.get().currentSessionId!;

    // Only one session: both directions are no-ops.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
    expect(app.store.get().currentSessionId).toBe(sessionA);

    // Ctrl+L at the head with a non-empty session creates a new one.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true }));
    await waitFor(() => app.store.get().sessions.length === 2);
    const sessionB = app.store.get().currentSessionId!;
    expect(sessionB).not.toBe(sessionA);

    // At the head with an empty session, Ctrl+L is a no-op.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true }));
    expect(app.store.get().sessions.length).toBe(2);

    // Ctrl+J goes older; again is a no-op at the oldest end.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
    await waitFor(() => app.store.get().currentSessionId === sessionA);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
    expect(app.store.get().currentSessionId).toBe(sessionA);

    // Ctrl+L goes newer again.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true }));
    await waitFor(() => app.store.get().currentSessionId === sessionB);
  });

  it("starts a new session after the affinity window only when the app was hidden", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    const firstSession = app.store.get().currentSessionId!;

    // Within the window the session is reused.
    submitComposer(root, "still here");
    await waitFor(() => app.store.get().messages.length === 4);
    await waitFor(() => app.store.get().streamingMessageId === null);
    expect(app.store.get().sessions.length).toBe(1);

    // Idle with the window in view keeps the conversation on screen (the
    // "app is open and on the screen" case must never jump chats).
    (app as unknown as { lastUserActionAt: number }).lastUserActionAt =
      Date.now() - 16 * 60_000;
    submitComposer(root, "visible idle");
    await waitFor(() => app.store.get().messages.some((m) => m.content === "visible idle"));
    expect(app.store.get().sessions.length).toBe(1);
    await waitFor(() => app.store.get().streamingMessageId === null);

    // Went away (hidden) and came back past the window: a fresh session.
    emitMockWindowHidden();
    (app as unknown as { lastUserActionAt: number }).lastUserActionAt =
      Date.now() - 16 * 60_000;
    submitComposer(root, "after idle");
    await waitFor(() => app.store.get().sessions.length === 2);
    expect(app.store.get().currentSessionId).not.toBe(firstSession);
  });

  it("shows the fresh chat at return time after the idle window, before any send", async () => {
    const { root, backend, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    const oldSession = app.store.get().currentSessionId!;
    expect(oldSession).not.toBeNull();

    // Away past the window: the fresh chat is already on screen when Alli
    // comes back (it used to appear only when the next message was sent).
    (app as unknown as { lastUserActionAt: number }).lastUserActionAt =
      Date.now() - 16 * 60_000;
    emitMockWindowHidden();
    emitMockWindowShown();
    expect(app.store.get().currentSessionId).toBeNull();
    expect(app.store.get().messages).toHaveLength(0);

    // The reset itself creates nothing: the old chat is still the only session.
    const sessions = await backend.sessionsList();
    expect(sessions.map((session) => session.id)).toEqual([oldSession]);
    await waitFor(() => app.store.get().sessions.length === 1);

    // Sending from the fresh view creates the new session lazily, as always.
    submitComposer(root, "after idle");
    await waitFor(() => app.store.get().sessions.length === 2);
    expect(app.store.get().currentSessionId).not.toBe(oldSession);
  });

  it("keeps the current chat when Alli returns inside the idle window", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    const session = app.store.get().currentSessionId;

    (app as unknown as { lastUserActionAt: number }).lastUserActionAt =
      Date.now() - 5 * 60_000;
    emitMockWindowHidden();
    emitMockWindowShown();
    expect(app.store.get().currentSessionId).toBe(session);
    expect(app.store.get().messages.length).toBeGreaterThan(0);
  });

  it("picks files into chips, clears them on send, and marks the turn", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-attach"]')!.click();
    await waitFor(() => app.store.get().attachments.length === 1);
    expect(
      root.querySelectorAll('[data-testid="expanded-attach-chips"] .attach-chip').length,
    ).toBe(1);
    expect(root.textContent).toContain("notes.md");

    submitComposer(root, "summarize this file");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    // The send consumed the set: no chips, and the transcript carries the
    // marker row instead of the content (R37, capture discipline).
    expect(app.store.get().attachments).toHaveLength(0);
    expect(root.querySelectorAll(".attach-chip").length).toBe(0);
    expect(app.store.get().messages.some((message) => message.kind === "file_marker")).toBe(
      true,
    );
    expect(root.textContent).toContain("Attached notes.md");
  });

  it("removes a pending attachment from its chip", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-attach"]')!.click();
    await waitFor(() => app.store.get().attachments.length === 1);
    const chip = root.querySelector<HTMLElement>(".attach-chip")!;
    chip.querySelector<HTMLButtonElement>(".attach-chip-remove")!.click();
    await waitFor(() => app.store.get().attachments.length === 0);
    expect(root.querySelectorAll(".attach-chip").length).toBe(0);
  });

  it("attaches pasted images and leaves text pastes untouched", async () => {
    const { root, backend, app } = await mount();
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;
    const calls: Array<{ bytesBase64: string; name: string }> = [];
    const original = backend.attachmentsAddImage.bind(backend);
    backend.attachmentsAddImage = async (bytesBase64, name) => {
      calls.push({ bytesBase64, name });
      return original(bytesBase64, name);
    };

    // A text paste flows through natively: no call, not prevented.
    const textEvent = pasteInto(input, { kind: "string", type: "text/plain", file: null });
    expect(calls).toHaveLength(0);
    expect(textEvent.defaultPrevented).toBe(false);

    const imageEvent = pasteInto(input, {
      kind: "file",
      type: "image/png",
      file: fakeImageFile([137, 80, 78, 71]),
    });
    expect(imageEvent.defaultPrevented).toBe(true);
    await waitFor(() => calls.length === 1);
    expect([...atob(calls[0].bytesBase64)].map((char) => char.charCodeAt(0))).toEqual([
      137, 80, 78, 71,
    ]);
    expect(calls[0].name).toMatch(/^Pasted image \d{2}-\d{2}-\d{2}\.png$/);
    await waitFor(() => app.store.get().attachments.length === 1);
    expect(root.textContent).toContain("Pasted image");
    expect(
      root.querySelectorAll('[data-testid="expanded-attach-chips"] .attach-chip').length,
    ).toBe(1);
  });

  it("surfaces the attachment cap as an error", async () => {
    const { root, backend, app } = await mount();
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;
    const original = backend.attachmentsAddImage.bind(backend);
    let calls = 0;
    backend.attachmentsAddImage = async (bytes, name) => {
      calls += 1;
      return original(bytes, name);
    };
    for (let index = 0; index < 4; index += 1) {
      pasteInto(input, { kind: "file", type: "image/png", file: fakeImageFile([1, 2, 3]) });
      await waitFor(() => calls === index + 1);
    }
    await waitFor(() => app.store.get().attachments.length === 3);
    await waitFor(() =>
      (root.textContent ?? "").includes("up to 3 attachments per message"),
    );
  });

  it("hides abandoned empty chats from the list but keeps the current one", async () => {
    const { root, app } = await mount();
    const sidebar = (): HTMLElement =>
      root.querySelector<HTMLElement>('[data-testid="expanded-session-list"]')!;

    // A fresh chat is listed while it is the one on screen...
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => sidebar().querySelectorAll('[data-testid^="library-item-"]').length === 1);
    const firstEmpty = app.store.get().currentSessionId!;

    // ...but start another one and the abandoned empty chat drops out.
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== firstEmpty);
    await waitFor(() => sidebar().querySelectorAll('[data-testid^="library-item-"]').length === 1);
    const items = [...sidebar().querySelectorAll<HTMLElement>('[data-testid^="library-item-"]')];
    expect(items[0].dataset.testid).not.toContain(firstEmpty);
  });

  it("imports a pasted skill, toggles it, and keeps built-ins undeletable", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-skills"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="skill-row-"]').length === 4);

    // Built-ins are listed and carry no delete button.
    expect(root.querySelector('[data-testid="skill-delete-builtin-summarize"]')).toBe(null);

    // The paste/import area stays out of the way until Add new skill is clicked.
    const importBox = root.querySelector<HTMLElement>('[data-testid="skill-import-box"]')!;
    const addSkill = root.querySelector<HTMLButtonElement>('[data-testid="skill-add-toggle"]')!;
    expect(importBox.hidden).toBe(true);
    expect(addSkill.getAttribute("aria-expanded")).toBe("false");
    addSkill.click();
    expect(importBox.hidden).toBe(false);
    expect(addSkill.getAttribute("aria-expanded")).toBe("true");

    const paste = root.querySelector<HTMLTextAreaElement>('[data-testid="skill-paste"]')!;
    paste.value = "---\nname: Grocery list\ndescription: Turn a mess into a tidy list.\n---\nSort it.";
    root.querySelector<HTMLButtonElement>('[data-testid="skill-import-paste"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="skill-row-"]').length === 5);
    await waitFor(() => importBox.hidden === true);
    expect(paste.value).toBe("");
    const skills = await backend.skillsList();
    const imported = skills.find((skill) => skill.name === "Grocery list")!;
    expect(imported.source).toBe("paste");

    // Toggling it off survives the refresh (the row re-renders unchecked).
    const toggle = root.querySelector<HTMLInputElement>(
      `[data-testid="skill-toggle-${imported.id}"]`,
    )!;
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => {
      const rendered = root.querySelector<HTMLInputElement>(
        `[data-testid="skill-toggle-${imported.id}"]`,
      );
      return rendered !== null && rendered.checked === false;
    });

    // An invalid paste shows an inline error and adds nothing.
    addSkill.click();
    paste.value = "not a skill";
    root.querySelector<HTMLButtonElement>('[data-testid="skill-import-paste"]')!.click();
    await waitFor(
      () => root.querySelector<HTMLElement>('[data-testid="skills-error"]')!.hidden === false,
    );
    expect(root.querySelectorAll('[data-testid^="skill-row-"]').length).toBe(5);

    // Deleting the import works; the list shrinks back to the built-ins.
    root.querySelector<HTMLButtonElement>(`[data-testid="skill-delete-${imported.id}"]`)!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="skill-row-"]').length === 4);
  });

  it("offers skills on `/`, inserts one, and strips the command on send", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;
    input.value = "/sum";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const menu = root.querySelector<HTMLElement>('[data-testid="expanded-skill-menu"]')!;
    await waitFor(() => !menu.hidden);
    expect(menu.textContent).toContain("Summarize");

    // Enter picks the highlighted candidate and rewrites the input.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => input.value === "/Summarize ");

    input.value = "/Summarize make this tidy";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => root.textContent!.includes("make this tidy"));
    expect((globalThis as Record<string, unknown>).__mockLastSkillId).toBe("builtin-summarize");
  });

  it("never flashes the raw skill directive while the turn continues", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;
    input.value = "/Summarize tidy this up";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await waitFor(() => app.store.get().streamingMessageId !== null);
    // Watch every paint: the directive must never reach the chat, not even for
    // the moment between the strip and the continuation.
    let flashed = false;
    const deadline = Date.now() + 8000;
    while (app.store.get().streamingMessageId !== null && Date.now() < deadline) {
      if (root.textContent!.includes("[[skill:")) flashed = true;
      await new Promise((resolve) => window.setTimeout(resolve, 5));
    }
    expect(flashed).toBe(false);

    const assistant = app.store
      .get()
      .messages.filter((message) => message.role === "assistant")
      .at(-1)!;
    expect(assistant.content).toContain("Here is your answer from the skill.");
    expect(assistant.content).not.toContain("[[skill:");
  });

  it("blocks a bare /skill send and asks for text instead", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);

    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;
    input.value = "/Summarize";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // The send button (not Enter — the picker owns Enter while it is open).
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-send"]')!.click();

    // The text stays in the composer; a notice says what to do.
    await waitFor(() => app.store.get().notice !== null);
    expect(input.value).toBe("/Summarize");
    expect(app.store.get().notice).toContain("Add your text after the skill");
  });

  it("configures a keyed search backend and stores its key", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();

    const select = root.querySelector<HTMLSelectElement>('[data-testid="search-backend"]')!;
    select.value = "brave";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const keyInput = root.querySelector<HTMLInputElement>('[data-testid="search-key"]')!;
    keyInput.value = "brv-key-123";
    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await backend.settingsGet("search.backend")).toBe("brave");
    expect(await backend.searchKeyHas("brave")).toBe(true);
    // The staged key clears once stored; Remove appears, inside the same field wrapper.
    expect(keyInput.value).toBe("");
    const removeKey = root.querySelector<HTMLButtonElement>('[data-testid="search-key-remove"]')!;
    expect(removeKey.hidden).toBe(false);
    expect(keyInput.closest(".settings-key-field")?.contains(removeKey)).toBe(true);

    // Removing clears the stored key.
    root.querySelector<HTMLButtonElement>('[data-testid="search-key-remove"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await backend.searchKeyHas("brave")).toBe(false);
  });

  it("lists microphones and persists the pick", async () => {
    const enumerate = vi.fn().mockResolvedValue([
      { kind: "audioinput", deviceId: "mic-a", label: "USB Mic" },
      { kind: "audioinput", deviceId: "mic-b", label: "" },
      { kind: "videoinput", deviceId: "cam", label: "Webcam" },
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      value: { enumerateDevices: enumerate },
      configurable: true,
    });
    try {
      const { root, backend } = await mount();
      root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
      const select = root.querySelector<HTMLSelectElement>('[data-testid="mic-device"]')!;
      await waitFor(() => select.querySelectorAll("option").length === 3);
      expect([...select.options].map((option) => option.textContent)).toEqual([
        "System default",
        "USB Mic",
        "Microphone 2",
      ]);

      select.value = "mic-a";
      root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await backend.settingsGet("stt.mic_device")).toBe("mic-a");
    } finally {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it("reveals the save bar only while there are unsaved changes", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    const footer = root.querySelector<HTMLElement>('[data-testid="settings-footer"]')!;
    expect(footer.hidden).toBe(true);

    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-about"]')!.click();
    const name = root.querySelector<HTMLInputElement>('[data-testid="profile-name"]')!;
    name.value = "Ada";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(footer.hidden).toBe(false);

    // Saving settles everything: the bar leaves with the last edit.
    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
    expect(footer.hidden).toBe(true);

    // Abandoned edits don't leak: a fresh open starts clean and re-synced.
    name.value = "Grace";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    expect(footer.hidden).toBe(false);
    root.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    expect(footer.hidden).toBe(true);
    expect(name.value).toBe("Ada");
  });

  it("renders inline markers for skill loads and captures", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);

    const marker: Message = {
      id: "marker-1",
      session_id: app.store.get().currentSessionId!,
      role: "system",
      content: "Translate skill loaded",
      created_at: Date.now(),
      kind: "skill_marker",
      source: "marker",
      reasoning: "",
      interrupted: false,
    };
    app.store.set({ messages: [...app.store.get().messages, marker] });

    await waitFor(() => root.textContent!.includes("Translate skill loaded"));
    const row = root.querySelector<HTMLElement>('[data-testid="message-marker-1"]')!;
    expect(row.classList.contains("msg-inline-marker")).toBe(true);
  });

  it("shows the user turn immediately while a send is in flight", async () => {
    const { root, backend, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    const original = backend.messageSend.bind(backend);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend.messageSend = async (sessionId, text, skillId) => {
      await gate;
      return original(sessionId, text, skillId);
    };

    submitComposer(root, "slow send");
    // The optimistic row is on screen before the backend answers.
    await waitFor(() => root.textContent!.includes("slow send"));
    expect(app.store.get().messages.some((entry) => entry.id.startsWith("pending-"))).toBe(true);

    release();
    await waitFor(() =>
      app.store
        .get()
        .messages.some((entry) => entry.content === "slow send" && !entry.id.startsWith("pending-")),
    );
  });

  it("keeps sending in the session opened with Ctrl+J", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "first chat");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);
    const sessionA = app.store.get().currentSessionId!;

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== sessionA);

    // Backdate the navigated session: affinity must ignore message age.
    const stale = app.store
      .get()
      .sessions.map((session) =>
        session.id === sessionA
          ? { ...session, last_message_at: Date.now() - 60 * 60_000 }
          : session,
      );
    app.store.set({ sessions: stale });

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true }));
    await waitFor(() => app.store.get().currentSessionId === sessionA);
    // openSession refreshes the list asynchronously (the abandoned empty chat
    // drops out); wait for that refresh before asserting on the list.
    await waitFor(() => app.store.get().sessions.length === 1);

    submitComposer(root, "follow up");
    await waitFor(() => app.store.get().messages.some((m) => m.content === "follow up"));
    expect(app.store.get().currentSessionId).toBe(sessionA);
    // The abandoned empty chat (the second "New chat") is not history.
    expect(app.store.get().sessions.length).toBe(1);
  });

  it("persists the affinity window from settings when Save is clicked", async () => {
    const { root, backend } = await mount();
    const select = root.querySelector<HTMLSelectElement>('[data-testid="affinity-minutes"]')!;
    expect(select.value).toBe("15");

    select.value = "30";
    select.dispatchEvent(new Event("change"));
    expect(await backend.settingsGet("chat.affinity_minutes")).toBe(null);

    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("chat.affinity_minutes")).toBe("30");
    });
  });

  it("notes a user interrupt below the Thought block when the model was thinking", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const backend = createMockBackend({ reasoningPacingMs: 200, answerPacingMs: 200 });
    const app = createApp(root, backend);
    await app.init();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "stop me");
    await waitFor(() => root.querySelector(".msg-thinking") !== null);
    await backend.messageStop(app.store.get().streamingMessageId!);

    await waitFor(() => root.textContent!.includes("User interrupted"));
    const row = root.querySelector<HTMLElement>(".msg-assistant")!;
    const thinking = row.querySelector<HTMLElement>(".msg-thinking")!;
    const note = row.querySelector<HTMLElement>(".msg-note")!;
    // The note sits directly below the Thought block, and no empty bubble or
    // actions render because no answer content ever arrived.
    expect(thinking.nextElementSibling).toBe(note);
    expect(row.classList.contains("pending")).toBe(true);
  });

  it("notes a user interrupt below the message when the model wasn't thinking", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const backend = createMockBackend({ reasoningPacingMs: 1000, answerPacingMs: 1000 });
    const app = createApp(root, backend);
    await app.init();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "stop me");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    await backend.messageStop(app.store.get().streamingMessageId!);

    await waitFor(() => root.textContent!.includes("User interrupted"));
    const row = root.querySelector<HTMLElement>(".msg-assistant")!;
    expect(row.querySelector(".msg-thinking")).toBeNull();
    const note = row.querySelector<HTMLElement>(".msg-note")!;
    expect(note.previousElementSibling?.classList.contains("msg-content")).toBe(true);
  });

  it("restores the edited bubble in place on cancel", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "original");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);

    const before = root.querySelector<HTMLElement>(".msg-user .msg-content")!;
    const row = before.closest<HTMLElement>(".msg")!;
    root.querySelector<HTMLButtonElement>('[data-testid^="edit-"]')!.click();
    expect(row.classList.contains("editing")).toBe(true);
    expect(root.querySelector('[data-testid="edit-save"]')).not.toBeNull();

    root.querySelector<HTMLButtonElement>('[data-testid="edit-cancel"]')!.click();
    expect(row.classList.contains("editing")).toBe(false);
    expect(root.querySelector('[data-testid="edit-save"]')).toBeNull();
    // Same node restored — no rebuild, no scroll reset.
    expect(root.querySelector<HTMLElement>(".msg-user .msg-content")).toBe(before);
    expect(app.store.get().messages.length).toBe(2);
  });

  it("shows the idle wordmark and greeting in the expanded view", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    const monogram = root.querySelector<HTMLElement>('[data-testid="expanded-monogram"]')!;
    expect(monogram.hidden).toBe(false);
    expect(monogram.querySelector('[data-testid="expanded-greeting"]')).not.toBeNull();

    submitComposer(root, "hello");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => monogram.hidden);
  });

  it("never re-creates existing message rows when sending or completing", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "first");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    await waitFor(() => app.store.get().streamingMessageId === null);

    const compact = root.querySelector<HTMLElement>('[data-testid="compact-messages"]')!;
    const rows = (): HTMLElement[] => [...compact.querySelectorAll<HTMLElement>(".msg")];
    const firstRows = rows();
    expect(firstRows.length).toBe(2);

    submitComposer(root, "second");
    await waitFor(() => rows().length === 4);
    // Sending appended rows; the earlier conversation was not touched.
    expect(rows().slice(0, 2)).toEqual(firstRows);
    for (const row of firstRows) expect(row.isConnected).toBe(true);

    await waitFor(() => app.store.get().streamingMessageId === null);
    // Completion replaced only the streaming row.
    expect(rows().slice(0, 2)).toEqual(firstRows);
    expect(rows().length).toBe(4);
  });

  it("renders a compaction marker with an expandable recap", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "marker-1",
          session_id: sessionId,
          role: "system",
          content: "User prefers dark mode and works in Rust.",
          created_at: Date.now(),
          kind: "compaction_marker",
          source: "compaction",
          reasoning: "",
          interrupted: false,
        },
      ],
    });

    const marker = root.querySelector<HTMLElement>(".msg-marker")!;
    expect(marker).not.toBeNull();
    const toggle = marker.querySelector<HTMLButtonElement>(".marker-toggle")!;
    expect(toggle.textContent).toContain("Condensed memory");
    const recap = marker.querySelector<HTMLElement>(".marker-recap")!;
    expect(recap.hidden).toBe(true);

    toggle.click();
    expect(recap.hidden).toBe(false);
    expect(recap.textContent).toContain("dark mode");
  });

  it("persists the compaction threshold and toggle when Save is clicked", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    expect(
      root.querySelector<HTMLElement>('[data-testid="settings-panel-advanced"]')!.hidden,
    ).toBe(false);
    expect(
      root.querySelector<HTMLElement>('[data-testid="settings-panel-providers"]')!.hidden,
    ).toBe(true);

    const select = root.querySelector<HTMLSelectElement>('[data-testid="compact-threshold"]')!;
    expect(select.value).toBe("256000");
    select.value = "512000";
    select.dispatchEvent(new Event("change"));
    const toggle = root.querySelector<HTMLInputElement>('[data-testid="compact-enabled"]')!;
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));

    // Staged only — nothing persists until the explicit Save.
    expect(await backend.settingsGet("chat.compact_threshold_tokens")).toBe(null);
    expect(await backend.settingsGet("chat.compact_enabled")).toBe(null);

    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("chat.compact_threshold_tokens")).toBe("512000");
      expect(await backend.settingsGet("chat.compact_enabled")).toBe("false");
    });
  });

  it("surfaces a compaction failure notice in the error bar", async () => {
    const { root, app } = await mount();
    emitMockChatNotice({
      session_id: "s",
      message: "Couldn't condense older messages: boom.",
      reload: false,
    });
    expect(app.store.get().error).toContain("Couldn't condense");
    expect(root.querySelector<HTMLElement>('[data-testid="compact-error"]')!.hidden).toBe(false);
  });

  it("loads older messages on demand without dropping the window", async () => {
    const backend = createMockBackend();
    const original = backend.messagesList.bind(backend);
    const limits: number[] = [];
    backend.messagesList = async (sessionId, limit) => {
      const real = (await original(sessionId, undefined)).messages;
      const history: Message[] = [];
      for (let index = 0; index < 70; index += 1) {
        history.push({
          id: `old-${index}`,
          session_id: sessionId,
          role: index % 2 === 0 ? "user" : "assistant",
          content: `old message ${index}`,
          created_at: index,
          kind: "normal",
          source: "text",
          reasoning: "",
          interrupted: false,
        });
      }
      const all = [...history, ...real];
      limits.push(limit ?? 0);
      const take = limit && limit < all.length ? limit : all.length;
      return { messages: all.slice(all.length - take), has_more: all.length > take };
    };

    const { root } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(
      () => root.querySelectorAll('[data-testid="expanded-messages"] .msg').length > 0,
    );

    const loadMore = root.querySelector<HTMLButtonElement>('[data-testid="expanded-load-more"]')!;
    const loadMoreRow = loadMore.closest<HTMLElement>(".load-more-row")!;
    expect(loadMoreRow.hidden).toBe(false);
    expect(root.querySelectorAll('[data-testid="expanded-messages"] .msg').length).toBe(60);

    loadMore.click();
    await waitFor(
      () => root.querySelectorAll('[data-testid="expanded-messages"] .msg').length > 60,
    );
    expect(limits[limits.length - 1]).toBeGreaterThan(60);
    // The whole history is now in the window, so the control retires.
    expect(loadMoreRow.hidden).toBe(true);
  });

  it("exports the transcript from /export_transcript and shows a notice", async () => {
    const backend = createMockBackend();
    const exported: Array<{ sessionId: string; exportedAt: string }> = [];
    backend.transcriptExport = async (sessionId, exportedAt) => {
      exported.push({ sessionId, exportedAt });
      return "C:\\Exports\\chat.md";
    };

    const { root, app } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);

    submitComposer(root, "/export_transcript");
    await waitFor(() => exported.length === 1);
    expect(exported[0].sessionId).toBe(app.store.get().currentSessionId);
    expect(exported[0].exportedAt.length).toBeGreaterThan(0);
    expect(app.store.get().notice).toContain("Transcript exported");
    expect(app.store.get().messages.length).toBe(0); // no chat message was sent
    expect(root.querySelector<HTMLElement>('[data-testid="compact-notice"]')!.hidden).toBe(false);
  });

  it("persists the About you profile fields when Save is clicked", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-about"]')!.click();
    expect(
      root.querySelector<HTMLElement>('[data-testid="settings-panel-about"]')!.hidden,
    ).toBe(false);

    const name = root.querySelector<HTMLInputElement>('[data-testid="profile-name"]')!;
    name.value = "Ada";
    name.dispatchEvent(new Event("change"));
    const work = root.querySelector<HTMLInputElement>('[data-testid="profile-work"]')!;
    work.value = "engineer";
    work.dispatchEvent(new Event("change"));
    const instructions = root.querySelector<HTMLTextAreaElement>(
      '[data-testid="profile-instructions"]',
    )!;
    instructions.value = "Be brief.";
    instructions.dispatchEvent(new Event("change"));

    // Staged only — nothing persists until the explicit Save.
    expect(await backend.settingsGet("profile.name")).toBe(null);

    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("profile.name")).toBe("Ada");
      expect(await backend.settingsGet("profile.what_you_do")).toBe("engineer");
      expect(await backend.settingsGet("profile.instructions")).toBe("Be brief.");
    });
  });

  it("shares the composer draft across compact and expanded layouts", async () => {
    const { root } = await mount();
    const compact = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    const expanded = root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!;

    compact.value = "half-typed thought";
    compact.dispatchEvent(new Event("input", { bubbles: true }));
    expect(expanded.value).toBe("half-typed thought");

    expanded.value = "edited the other way";
    expanded.dispatchEvent(new Event("input", { bubbles: true }));
    expect(compact.value).toBe("edited the other way");
  });

  it("captures the active window into a chip and consumes it on send", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture"]')!.click();
    await waitFor(() => app.store.get().capturePending !== null);
    const chip = root.querySelector<HTMLElement>('[data-testid="expanded-capture-chip"]')!;
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toContain("Mock Document");
    // Manual captures never prefill the composer.
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!.value).toBe(
      "",
    );

    submitComposer(root, "what is this?");
    await waitFor(() => app.store.get().streamingMessageId !== null);
    expect(app.store.get().capturePending).toBe(null);
    expect(chip.hidden).toBe(true);
  });

  it("removes a pending capture from the chip", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture"]')!.click();
    await waitFor(() => app.store.get().capturePending !== null);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture-remove"]')!.click();
    await waitFor(() => app.store.get().capturePending === null);
    expect(root.querySelector<HTMLElement>('[data-testid="expanded-capture-chip"]')!.hidden).toBe(
      true,
    );
  });

  it("surfaces a capture failure in the error bar", async () => {
    const { root, app } = await mount();
    emitMockCaptureState({ state: "failed", title: null, message: "The window is minimized." });
    expect(app.store.get().error).toContain("minimized");
    expect(root.querySelector<HTMLElement>('[data-testid="compact-error"]')!.hidden).toBe(false);
  });

  it("clears the capture chip when the backend reports it cleared", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture"]')!.click();
    await waitFor(() => app.store.get().capturePending !== null);

    emitMockCaptureState({ state: "cleared", title: null, message: null });
    await waitFor(() => app.store.get().capturePending === null);
    expect(root.querySelector<HTMLElement>('[data-testid="expanded-capture-chip"]')!.hidden).toBe(
      true,
    );
  });

  it("clears the chip when the send itself fails", async () => {
    const backend = createMockBackend();
    backend.messageSend = async () => {
      throw new Error("provider unreachable");
    };
    const { root, app } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture"]')!.click();
    await waitFor(() => app.store.get().capturePending !== null);
    submitComposer(root, "hello");
    await waitFor(() => app.store.get().capturePending === null);
    expect(app.store.get().error).toContain("unreachable");
  });

  it("marks capture-backed user messages as not stored", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "u-cap",
          session_id: sessionId,
          role: "user",
          content: "what is this?",
          created_at: Date.now(),
          kind: "normal",
          source: "capture",
          reasoning: "",
          interrupted: false,
        },
      ],
    });

    const note = root.querySelector<HTMLElement>('[data-testid="capture-note-u-cap"]');
    expect(note?.textContent).toContain("not stored");
  });

  it("asks for consent on a requested capture and allows it", async () => {
    const backend = createMockBackend();
    const consentCalls: Array<{ messageId: string; allow: boolean }> = [];
    backend.captureConsent = async (messageId, allow) => {
      consentCalls.push({ messageId, allow });
    };
    const { root, app } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "assistant-1",
          session_id: sessionId,
          role: "assistant",
          content: "Let me look.",
          created_at: Date.now(),
          kind: "normal",
          source: "text",
          reasoning: "",
          interrupted: false,
        },
      ],
    });

    emitMockCaptureState({
      state: "requested",
      title: null,
      message: null,
      message_id: "assistant-1",
    });
    await waitFor(() => app.store.get().captureRequest !== null);
    const bar = root.querySelector<HTMLElement>('[data-testid="expanded-capture-ask"]')!;
    expect(bar.hidden).toBe(false);

    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture-ask-allow"]')!.click();
    await waitFor(() => consentCalls.length === 1);
    expect(consentCalls[0]).toEqual({ messageId: "assistant-1", allow: true });
    await waitFor(() => bar.hidden);
  });

  it("declines a requested capture and shows a notice when auto-declined", async () => {
    const backend = createMockBackend();
    const consentCalls: Array<{ messageId: string; allow: boolean }> = [];
    backend.captureConsent = async (messageId, allow) => {
      consentCalls.push({ messageId, allow });
    };
    const { root, app } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "assistant-2",
          session_id: sessionId,
          role: "assistant",
          content: "Let me look.",
          created_at: Date.now(),
          kind: "normal",
          source: "text",
          reasoning: "",
          interrupted: false,
        },
      ],
    });

    emitMockCaptureState({
      state: "requested",
      title: null,
      message: null,
      message_id: "assistant-2",
    });
    await waitFor(() => app.store.get().captureRequest !== null);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-capture-ask-decline"]')!.click();
    await waitFor(() => consentCalls.length === 1);
    expect(consentCalls[0].allow).toBe(false);

    emitMockCaptureState({
      state: "declined",
      title: null,
      message: "The window was hidden, so the capture was declined.",
      message_id: "assistant-2",
    });
    await waitFor(() => app.store.get().notice !== null);
    expect(app.store.get().notice).toContain("declined");
    expect(app.store.get().captureRequest).toBe(null);
  });

  it("no longer renders the in-app snipping button (Alt+Shift+S is the control)", async () => {
    const { root } = await mount();
    expect(root.querySelector('[data-testid="expanded-capture-region"]')).toBe(null);
    expect(root.querySelector('[data-testid="compact-capture-region"]')).toBe(null);
  });

  it("prefills What's this? when a snipping capture arrives", async () => {
    const backend = createMockBackend();
    backend.capturePendingInfo = async () => ({
      title: "Screen selection",
      width: 640,
      height: 480,
      source: "snipping",
    });
    const { root, app } = await mountWith(backend);

    emitMockCaptureState({
      state: "captured",
      title: "Screen selection",
      message: null,
      message_id: null,
    });
    await waitFor(() => app.store.get().capturePending !== null);
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    await waitFor(() => input.value === "What's this?");
    expect(
      root.querySelector<HTMLElement>('[data-testid="compact-capture-chip"]')!.hidden,
    ).toBe(false);
  });

  it("does not overwrite an existing draft when a snip arrives", async () => {
    const backend = createMockBackend();
    backend.capturePendingInfo = async () => ({
      title: "Screen selection",
      width: 640,
      height: 480,
      source: "snipping",
    });
    const { root, app } = await mountWith(backend);
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    input.value = "my own question";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    emitMockCaptureState({
      state: "captured",
      title: "Screen selection",
      message: null,
      message_id: null,
    });
    await waitFor(() => app.store.get().capturePending !== null);
    expect(input.value).toBe("my own question");
  });

  it("drops the prefill when the capture is cleared and prefills again on a new snip", async () => {
    const backend = createMockBackend();
    const { root, app } = await mountWith(backend);
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;

    // The mock keeps its own pending state, so drive its snippingApply.
    await backend.snippingApply(0, 0, 640, 480);
    await waitFor(() => app.store.get().capturePending !== null);
    await waitFor(() => input.value === "What's this?");

    root.querySelector<HTMLButtonElement>('[data-testid="compact-capture-remove"]')!.click();
    await waitFor(() => app.store.get().capturePending === null);
    expect(input.value).toBe("");

    await backend.snippingApply(0, 0, 640, 480);
    await waitFor(() => input.value === "What's this?");
  });

  it("names the failing chord on a hotkey conflict", async () => {
    const { root, app } = await mount();
    emitMockHotkeyConflict({
      message: "Alt+Shift+S could not be registered (it may be taken by another app).",
    });
    expect(app.store.get().error).toContain("Alt+Shift+S");
    expect(root.querySelector<HTMLElement>('[data-testid="compact-error"]')!.hidden).toBe(false);
  });

  it("persists the screen awareness mode immediately on change", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const select = root.querySelector<HTMLSelectElement>('[data-testid="screen-awareness"]')!;
    expect(select.value).toBe("ask");
    select.value = "off";
    select.dispatchEvent(new Event("change"));
    // No Save needed: a behavioral toggle must never go stale silently.
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("screen.awareness")).toBe("off");
    });
  });

  it("shows Copied with a tick on the message copy button, then reverts", async () => {
    const { root, app } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => app.store.get().currentSessionId !== null);
    const sessionId = app.store.get().currentSessionId!;
    app.store.set({
      messages: [
        {
          id: "asst-copy",
          session_id: sessionId,
          role: "assistant",
          content: "copy me",
          created_at: Date.now(),
          kind: "normal",
          source: "text",
          reasoning: "",
          interrupted: false,
        },
      ],
    });

    const button = root.querySelector<HTMLButtonElement>('[data-testid="copy-asst-copy"]')!;
    button.click();
    expect(button.textContent).toBe("Copied ✓");
    await waitFor(() => button.textContent === "Copy", 3000);
  });

  it("saves voice input settings and routes the key outside the DB", async () => {
    const backend = createMockBackend();
    const storedKeys: string[] = [];
    const setCalls: Array<[string, string]> = [];
    backend.sttKeySet = async (key) => {
      storedKeys.push(key);
    };
    const originalSet = backend.settingsSet.bind(backend);
    backend.settingsSet = async (key, value) => {
      setCalls.push([key, value]);
      return originalSet(key, value);
    };
    const { root } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();

    const url = root.querySelector<HTMLInputElement>('[data-testid="stt-base-url"]')!;
    url.value = "http://127.0.0.1:9999/v1";
    const model = root.querySelector<HTMLInputElement>('[data-testid="stt-model"]')!;
    model.value = "custom/voice";
    const key = root.querySelector<HTMLInputElement>('[data-testid="stt-key"]')!;
    key.value = "sk-voice";

    root.querySelector<HTMLButtonElement>('[data-testid="settings-save"]')!.click();
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("stt.base_url")).toBe("http://127.0.0.1:9999/v1");
      expect(await backend.settingsGet("stt.model")).toBe("custom/voice");
    });
    await vi.waitFor(() => expect(storedKeys).toEqual(["sk-voice"]));
    // The key goes to the credential store (sttKeySet), never into a setting.
    expect(setCalls.some(([, value]) => value.includes("sk-voice"))).toBe(false);
    expect(key.value).toBe("");
  });

  it("removes a stored voice key from the credential store", async () => {
    const backend = createMockBackend();
    const storedKeys: string[] = [];
    backend.sttKeySet = async (key) => {
      storedKeys.push(key);
    };
    backend.sttKeyHas = async () => true;
    const { root } = await mountWith(backend);
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-settings"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();

    const remove = root.querySelector<HTMLButtonElement>('[data-testid="stt-key-remove"]')!;
    // The keyring lookup is deferred to Settings open, so the Remove control
    // appears a tick after the panel does.
    await vi.waitFor(() => expect(remove.hidden).toBe(false));
    remove.click();
    await vi.waitFor(() => expect(storedKeys).toEqual([""]));
    await vi.waitFor(() => expect(remove.hidden).toBe(true));
  });

  it("transcribes a recording into the composer without sending", async () => {
    const backend = createMockBackend();
    const transmitted: Array<{ bytes: number; mime: string }> = [];
    backend.transcribe = async (audioBase64, mime) => {
      transmitted.push({ bytes: atob(audioBase64).length, mime });
      return "  hello from voice  ";
    };
    const { root, app } = await mountWith(backend);
    const recorder = installFakeRecorder();
    try {
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => recorder.instances.length === 1);
      recorder.instances[0].emit("pretend-audio");
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => transmitted.length === 1);
      await waitFor(() =>
        root
          .querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!
          .value.includes("hello from voice"),
      );

      // Review only: the transcript was never sent to the model.
      expect(app.store.get().messages.length).toBe(0);
      expect(transmitted[0].mime).toContain("audio/webm");
      expect(transmitted[0].bytes).toBeGreaterThan(0);
    } finally {
      recorder.restore();
    }
  });

  it("prefills the composer with a quoted selection on quick-copy", async () => {
    const { root, app } = await mount();
    emitMockSelectionPrefill({ text: "  Hello\r\nworld.  " });
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    await waitFor(() => input.value.includes("Hello"));

    // The requested shape: a triple-quoted block with a blank line for the
    // user's own question, mirrored into both layouts, caret below the quote.
    expect(input.value).toBe('"""\nHello\nworld.\n"""\n');
    expect(
      root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!.value,
    ).toBe(input.value);
    expect(document.activeElement).toBe(input);
    expect(app.store.get().messages.length).toBe(0);

    // Nothing selected: keep the draft, focus for typing, say why.
    input.value = "keep me";
    emitMockSelectionPrefill({ text: "   " });
    await waitFor(() => app.store.get().notice !== null);
    expect(input.value).toBe("keep me");
  });

  it("clears the snipping prefill with a single Backspace", async () => {
    const backend = createMockBackend();
    backend.capturePendingInfo = async () => ({
      title: "Mock Document",
      width: 640,
      height: 480,
      source: "snipping",
    });
    const { root } = await mountWith(backend);
    emitMockCaptureState({
      state: "captured",
      title: "Mock Document",
      message: null,
      message_id: null,
    });

    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    await waitFor(() => input.value === "What's this?");

    // One Backspace clears the whole prefill, in both mirrored layouts.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    await waitFor(() => input.value === "");
    expect(input.value).toBe("");
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="expanded-input"]')!.value).toBe(
      "",
    );

    // Once the user edits the text, Backspace is ordinary editing again.
    input.value = "What's this? add a note";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    expect(input.value).toBe("What's this? add a note");
  });

  it("ignores mic clicks while the permission prompt is open", async () => {
    const backend = createMockBackend();
    const { root } = await mountWith(backend);

    const scope = globalThis as Record<string, unknown>;
    const originalRecorder = scope.MediaRecorder;
    const originalDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    let permissionCalls = 0;
    let resolveStream: ((value: unknown) => void) | null = null;
    class LateRecorder {
      constructor(_stream: unknown) {}
      addEventListener() {}
      start() {}
      stop() {}
    }
    scope.MediaRecorder = LateRecorder;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => {
          permissionCalls += 1;
          return new Promise((resolve) => {
            resolveStream = resolve;
          });
        },
      },
    });

    try {
      const mic = root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!;
      mic.click();
      mic.click(); // must be ignored: the prompt is still open
      expect(permissionCalls).toBe(1);
      await waitFor(() => resolveStream !== null);
      resolveStream!({ getTracks: () => [] });
      await waitFor(() => expect(permissionCalls).toBe(1));
    } finally {
      scope.MediaRecorder = originalRecorder;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalDevices?.value,
      });
    }
  });

  it("reports an empty recording instead of inserting silence", async () => {
    const backend = createMockBackend();
    let transcribed = 0;
    backend.transcribe = async () => {
      transcribed += 1;
      return "unused";
    };
    const { root, app } = await mountWith(backend);
    const recorder = installFakeRecorder();
    try {
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => recorder.instances.length === 1);
      // Stop with no data ever emitted.
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => app.store.get().notice !== null);
      expect(app.store.get().notice).toContain("No speech detected");
      expect(transcribed).toBe(0);
      expect(root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!.value).toBe(
        "",
      );
    } finally {
      recorder.restore();
    }
  });

  it("surfaces a failed transcription and inserts nothing", async () => {
    const backend = createMockBackend();
    backend.transcribe = async () => {
      throw new Error("speech endpoint unreachable");
    };
    const { root, app } = await mountWith(backend);
    const recorder = installFakeRecorder();
    try {
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => recorder.instances.length === 1);
      recorder.instances[0].emit("pretend-audio");
      root.querySelector<HTMLButtonElement>('[data-testid="compact-mic"]')!.click();
      await waitFor(() => app.store.get().error !== null);
      expect(app.store.get().error).toContain("unreachable");
      expect(root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!.value).toBe(
        "",
      );
    } finally {
      recorder.restore();
    }
  });

  it("swaps the body font instantly and remembers it", async () => {
    const { root, backend } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="settings-tab-advanced"]')!.click();
    const select = root.querySelector<HTMLSelectElement>('[data-testid="mono-font"]')!;
    expect(select.value).toBe("commit");

    select.value = "jetbrains";
    select.dispatchEvent(new Event("change"));
    expect(document.documentElement.dataset.mono).toBe("jetbrains");
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("appearance.mono_font")).toBe("jetbrains");
    });

    // Sans-serif options live in their own group and apply the same way.
    expect([...select.querySelectorAll("optgroup")].map((group) => group.label)).toEqual([
      "Monospace",
      "Sans serif",
    ]);
    select.value = "inter";
    select.dispatchEvent(new Event("change"));
    expect(document.documentElement.dataset.mono).toBe("inter");
    await vi.waitFor(async () => {
      expect(await backend.settingsGet("appearance.mono_font")).toBe("inter");
    });

    // Restore the shared document state for later tests.
    document.documentElement.dataset.mono = "commit";
  });

  it("reuses session rows across list refreshes and reorders in place", async () => {
    const { root, app } = await mount();
    const sessions = (entries: Array<[string, string]>) =>
      entries.map(([id, title], index) => ({
        id,
        title,
        created_at: index,
        updated_at: index,
        last_message_at: index,
        provider_id: null,
        model_id: "mock-fast",
      }));

    app.store.set({ sessions: sessions([["a", "Alpha"], ["b", "Bravo"]]) });
    const sidebar = root.querySelector<HTMLElement>('[data-testid="expanded-session-list"]')!;
    const rowA = sidebar.querySelector<HTMLElement>('[data-testid="library-item-a"]')!;
    const rowB = sidebar.querySelector<HTMLElement>('[data-testid="library-item-b"]')!;
    expect([...sidebar.children].map((item) => item.getAttribute("data-testid"))).toEqual([
      "library-item-a",
      "library-item-b",
    ]);

    // New array, new objects, swapped order: nodes move, they are not rebuilt.
    app.store.set({ sessions: sessions([["b", "Bravo"], ["a", "Alpha"]]) });
    expect(sidebar.querySelector('[data-testid="library-item-a"]')).toBe(rowA);
    expect(sidebar.querySelector('[data-testid="library-item-b"]')).toBe(rowB);
    expect([...sidebar.children].map((item) => item.getAttribute("data-testid"))).toEqual([
      "library-item-b",
      "library-item-a",
    ]);
  });

  it("renames a session in place without duplicating rows", async () => {
    const { root, app } = await mount();
    const sessions = (title: string) => [
      {
        id: "a",
        title,
        created_at: 1,
        updated_at: 1,
        last_message_at: 1,
        provider_id: null,
        model_id: "mock-fast",
      },
    ];

    app.store.set({ sessions: sessions("Old name") });
    const sidebar = root.querySelector<HTMLElement>('[data-testid="expanded-session-list"]')!;
    const row = sidebar.querySelector<HTMLElement>('[data-testid="library-item-a"]')!;
    app.store.set({ sessions: sessions("New name") });

    expect(sidebar.querySelector('[data-testid="library-item-a"]')).toBe(row);
    expect(row.querySelector(".library-item-title")!.textContent).toBe("New name");
    expect(root.querySelectorAll('[data-testid="library-item-a"]').length).toBe(2); // panel + sidebar
  });

  it("keeps the load-more row first and messages in order on a cold render", async () => {
    const { root, app } = await mount();
    const messages = [0, 1, 2].map((index) => ({
      id: `m${index}`,
      session_id: "s",
      role: index % 2 === 0 ? "user" : "assistant",
      content: `Message ${index}`,
      created_at: index,
      kind: "normal",
      source: "text",
      reasoning: "",
      interrupted: false,
    }));
    app.store.set({ currentSessionId: "s", messages });

    const container = root.querySelector<HTMLElement>('[data-testid="compact-messages"]')!;
    expect(container.children[0].classList.contains("load-more-row")).toBe(true);
    expect(
      [...container.querySelectorAll<HTMLElement>(".msg")].map((node) => node.dataset.testid),
    ).toEqual(["message-m0", "message-m1", "message-m2"]);
  });

  it("sends on Enter and keeps Shift+Enter for newlines", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);

    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="compact-input"]')!;
    input.value = "enter sends";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));
    expect(input.value).toBe("");
    // Programmatic clear must restore the mic too (not just manual clearing).
    expect(root.querySelector<HTMLElement>('[data-testid="compact-mic"]')!.hidden).toBe(false);

    input.value = "shift enter stays";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
    );
    expect(input.value).toBe("shift enter stays");
  });

  it("searches across sessions", async () => {
    const { root } = await mount();
    root.querySelector<HTMLButtonElement>('[data-testid="expanded-new-chat"]')!.click();
    await waitFor(() => root.querySelectorAll('[data-testid^="library-item-"]').length > 0);
    submitComposer(root, "the pleasure principle");
    await waitFor(() => root.textContent!.includes("Hello from the mock backend!"));

    const search = root.querySelector<HTMLInputElement>('[data-testid="expanded-search"]')!;
    search.value = "pleasure";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    await waitFor(() => root.querySelectorAll('[data-testid^="hit-"]').length > 0);
  });
});

describe("greeting selection", () => {
  it("ships the canonical greeting first", () => {
    expect(GREETINGS[0]).toBe("Whats up, Pal");
    expect(GREETINGS.every((greeting) => greeting.length > 0)).toBe(true);
    expect(new Set(GREETINGS).size).toBe(GREETINGS.length);
  });

  it("returns the first greeting for random 0", () => {
    expect(pickGreeting(() => 0)).toBe(GREETINGS[0]);
  });

  it("clamps the final bucket to the last greeting", () => {
    expect(pickGreeting(() => 0.999)).toBe(GREETINGS[GREETINGS.length - 1]);
  });
});
