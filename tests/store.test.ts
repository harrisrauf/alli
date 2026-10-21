import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/store";

describe("store", () => {
  it("has a defined initial state", () => {
    expect(new Store().get()).toEqual({
      providers: [],
      models: [],
      sessions: [],
      currentSessionId: null,
      messages: [],
      streamingMessageId: null,
      libraryOpen: false,
      settingsOpen: false,
      searchQuery: "",
      searchHits: [],
      messagesHasMore: false,
      capturePending: null,
      captureRequest: null,
      attachments: [],
      setupNeeded: false,
      error: null,
      notice: null,
      themeMode: "auto",
      reasoningEffort: "default",
      updateReady: null,
    });
  });

  it("merges partial updates immutably and notifies subscribers", () => {
    const store = new Store();
    const before = store.get();
    const listener = vi.fn();
    store.subscribe(listener);

    store.set({ error: "boom" });

    expect(store.get().error).toBe("boom");
    expect(store.get()).not.toBe(before);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(store.get());
  });

  it("stops notifying after unsubscribe", () => {
    const store = new Store();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    unsubscribe();
    store.set({ error: "x" });

    expect(listener).not.toHaveBeenCalled();
  });
});
