// The screen-selection overlay page (Alt+Shift+S). The window is pre-created
// hidden at startup; Rust freezes the monitor under the cursor and pushes the
// frame in via `snipping:show`. A drag applies the crop; Esc or right-click
// cancels. All selection math lives in region-select.ts (unit-tested) and the
// crop itself happens in Rust on the full-resolution frame.

import "./snipping.css";
import { emit } from "@tauri-apps/api/event";
import { tauriBackend } from "./ipc";
import { mapSelection } from "./region-select";
import type { Backend, SnippingInfo } from "./types";

type SnippingBackend = Pick<
  Backend,
  "onSnippingShow" | "snippingInfo" | "snippingApply" | "snippingCancel"
>;

export function boot(root: HTMLElement, backend: SnippingBackend): void {
  const stage = document.createElement("div");
  stage.className = "stage";

  const shot = document.createElement("img");
  shot.className = "shot";
  shot.alt = "";
  shot.draggable = false;

  // Dims the screen until a drag starts; then the selection's ring shadow
  // takes over so the selected area reads bright.
  const dim = document.createElement("div");
  dim.className = "dim";

  const selection = document.createElement("div");
  selection.className = "selection";
  selection.hidden = true;

  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "Drag to select a region — Esc or right-click to cancel";

  stage.append(shot, dim, selection);
  root.append(stage, hint);

  let current: SnippingInfo | null = null;
  let dragging = false;
  let startX = 0;
  let startY = 0;

  const show = (info: SnippingInfo | null): void => {
    if (!info) return;
    const wasShowing = current !== null;
    current = info;
    // Native passes must map source pixels 1:1 onto the device grid. With a
    // fractional devicePixelRatio (Windows custom scaling, e.g. 1.04), the
    // default `width:100%` lays the image out at innerWidth CSS px and
    // Chromium resamples it — visibly soft. Sizing by width / dpr restores an
    // exact 1:1 raster; smaller previews (large-screen JPEG fill) keep the
    // stretch so they still cover the screen.
    const dpr = window.devicePixelRatio || 1;
    const fits =
      Math.abs(info.width / dpr - window.innerWidth) <= 2 &&
      Math.abs(info.height / dpr - window.innerHeight) <= 2;
    if (fits) {
      shot.style.width = `${info.width / dpr}px`;
      shot.style.height = `${info.height / dpr}px`;
    } else {
      shot.style.width = "100%";
      shot.style.height = "100%";
    }
    shot.src = info.data_url;
    // Dev diagnostic: tell Rust which pass the page painted (the overlay is
    // invisible to everyone else; tiny payload on purpose).
    void emit("snipping:ack", {
      refine: Boolean(info.refine),
      width: info.width,
      height: info.height,
      dpr,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }).catch(() => {});
    // The refine pass swaps in a sharper image after the first preview; it
    // must not reset a selection the user already started. A fresh show does.
    if (!info.refine || !wasShowing) {
      dragging = false;
      selection.hidden = true;
      dim.hidden = false;
    }
  };

  backend.onSnippingShow((info) => show(info));
  // Fallback for a missed show event (hotkey during the first moments) and for
  // a spurious blur that raced the show.
  window.addEventListener("focus", () => {
    if (current) return;
    void backend
      .snippingInfo()
      .then(show)
      .catch(() => {});
  });
  // Never keep a decoded screenshot alive in a hidden webview.
  window.addEventListener("blur", () => {
    current = null;
    shot.removeAttribute("src");
  });

  const position = (x1: number, y1: number, x2: number, y2: number): void => {
    const rect = shot.getBoundingClientRect();
    selection.style.left = `${Math.min(x1, x2) - rect.left}px`;
    selection.style.top = `${Math.min(y1, y2) - rect.top}px`;
    selection.style.width = `${Math.abs(x2 - x1)}px`;
    selection.style.height = `${Math.abs(y2 - y1)}px`;
  };

  stage.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    dragging = true;
    startX = event.clientX;
    startY = event.clientY;
    selection.hidden = false;
    dim.hidden = true;
    position(startX, startY, startX, startY);
    event.preventDefault();
  });
  window.addEventListener("mousemove", (event) => {
    if (!dragging) return;
    position(startX, startY, event.clientX, event.clientY);
  });
  window.addEventListener("mouseup", (event) => {
    if (!dragging || event.button !== 0) return;
    dragging = false;
    if (!current) return;
    const rect = shot.getBoundingClientRect();
    const mapped = mapSelection(startX, startY, event.clientX, event.clientY, rect, {
      width: current.width,
      height: current.height,
    });
    if (!mapped) {
      selection.hidden = true;
      dim.hidden = false;
      return; // a stray click is not a cancel
    }
    selection.hidden = true;
    void backend.snippingApply(mapped.x, mapped.y, mapped.width, mapped.height).catch(() => {});
  });
  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    void backend.snippingCancel().catch(() => {});
  });
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    void backend.snippingCancel().catch(() => {});
  });
}

const root = document.getElementById("snipping");
if (root) boot(root, tauriBackend);
