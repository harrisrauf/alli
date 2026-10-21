// Minimal typed store: immutable updates + subscriptions. No framework.

import type { AttachmentInfo, CaptureInfo, Message, ModelInfo, ProviderView, SearchHit, Session } from "./types";

export interface StoreState {
  providers: ProviderView[];
  models: ModelInfo[];
  sessions: Session[];
  currentSessionId: string | null;
  messages: Message[];
  streamingMessageId: string | null;
  libraryOpen: boolean;
  settingsOpen: boolean;
  searchQuery: string;
  searchHits: SearchHit[];
  messagesHasMore: boolean;
  capturePending: CaptureInfo | null;
  captureRequest: { messageId: string } | null;
  /** Pending file attachments for the next send (R37); content lives in Rust. */
  attachments: AttachmentInfo[];
  setupNeeded: boolean;
  error: string | null;
  notice: string | null;
  themeMode: string;
  reasoningEffort: string;
  /** Version of a downloaded update waiting for the user's restart (null when
   * none) — drives the "restart to update" chip. */
  updateReady: string | null;
}

const initialState: StoreState = {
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
};

export type Listener = (state: StoreState) => void;

export class Store {
  private state: StoreState = { ...initialState };
  private listeners = new Set<Listener>();

  get(): StoreState {
    return this.state;
  }

  set(partial: Partial<StoreState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
