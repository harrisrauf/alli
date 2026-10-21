import { defineConfig } from "vite";
import { resolve } from "node:path";
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

// Vite options tailored for Tauri development (see https://vite.dev/config/).
export default defineConfig(() => ({
  // Prevent Vite from obscuring Rust errors.
  clearScreen: false,
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        // The screen-selection overlay is its own tiny page (Alt+Shift+S).
        snipping: resolve(__dirname, "snipping.html"),
      },
    },
  },
  server: {
    // Tauri expects a fixed port; fail if it is not available.
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // Do not watch the Rust side.
      ignored: ["**/src-tauri/**"],
    },
  },
}));
