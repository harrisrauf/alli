import "./styles.css";
import { createApp } from "./app";
import { tauriBackend } from "./ipc";
import type { Backend } from "./types";

async function boot(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) {
    return;
  }

  // The mock backend exists for the test build only; a shipped build never
  // loads it even if the webview URL grows a ?mock=1 (E2E builds set VITE_E2E).
  const useMock =
    import.meta.env.VITE_E2E === "1" && new URLSearchParams(location.search).has("mock");
  let backend: Backend = tauriBackend;

  if (useMock) {
    // Test support only: keep the mock out of the production path, load it on demand.
    const { createMockBackend, emitMockSummon, emitMockCaptureState, emitMockSelectionPrefill, emitMockUpdateReady, emitMockWindowHidden, emitMockWindowShown } =
      await import("./mock");
    backend = createMockBackend();
    (window as unknown as Record<string, unknown>).__emitMockSummon = emitMockSummon;
    (window as unknown as Record<string, unknown>).__emitMockCaptureRequest = (messageId: string) =>
      emitMockCaptureState({
        state: "requested",
        title: null,
        message: null,
        message_id: messageId,
      });
    (window as unknown as Record<string, unknown>).__emitMockSelectionPrefill =
      emitMockSelectionPrefill;
    (window as unknown as Record<string, unknown>).__emitMockUpdateReady = emitMockUpdateReady;
    (window as unknown as Record<string, unknown>).__emitMockWindowHidden = emitMockWindowHidden;
    (window as unknown as Record<string, unknown>).__emitMockWindowShown = emitMockWindowShown;
  }

  const app = createApp(root, backend);
  await app.init();
  if (useMock) {
    // Perf harness: exposed only after init settles, so measurements never
    // race the app's own startup writes.
    (window as unknown as Record<string, unknown>).__alli = app;
  }
}

void boot();
