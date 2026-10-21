import { describe, expect, it } from "vitest";
import { boot } from "../src/snipping";
import type { Backend, SnippingInfo } from "../src/types";

function fakeBackend() {
  const showCallbacks: Array<(info: SnippingInfo) => void> = [];
  const applied: Array<{ x: number; y: number; width: number; height: number }> = [];
  let cancelled = 0;
  const backend: Pick<
    Backend,
    "onSnippingShow" | "snippingInfo" | "snippingApply" | "snippingCancel"
  > = {
    onSnippingShow: (cb) => {
      showCallbacks.push(cb);
      return () => {};
    },
    snippingInfo: async () => null,
    snippingApply: async (x, y, width, height) => {
      applied.push({ x, y, width, height });
      return { title: "Screen selection", width, height, source: "snipping" };
    },
    snippingCancel: async () => {
      cancelled += 1;
    },
  };
  return {
    backend,
    show: (info: SnippingInfo) => showCallbacks.forEach((cb) => cb(info)),
    applied,
    cancelled: () => cancelled,
  };
}

async function waitFor(check: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("snipping overlay", () => {
  it("shows the frozen frame and applies a drag as mapped coordinates", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const fake = fakeBackend();
    boot(root, fake.backend);

    fake.show({ data_url: "data:image/jpeg;base64,AAAA", width: 800, height: 400 });
    const shot = root.querySelector<HTMLImageElement>(".shot")!;
    expect(shot.getAttribute("src")).toBe("data:image/jpeg;base64,AAAA");
    // jsdom has no layout: give the image its display rect explicitly.
    shot.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 800,
        height: 400,
        right: 800,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const stage = root.querySelector<HTMLElement>(".stage")!;
    stage.dispatchEvent(new MouseEvent("mousedown", { clientX: 10, clientY: 10, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 110, clientY: 60, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 110, clientY: 60, bubbles: true }));
    await waitFor(() => fake.applied.length === 1);
    expect(fake.applied[0]).toEqual({ x: 10, y: 10, width: 100, height: 50 });
  });

  it("ignores stray clicks instead of cancelling", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const fake = fakeBackend();
    boot(root, fake.backend);
    fake.show({ data_url: "data:image/jpeg;base64,AAAA", width: 800, height: 400 });

    const stage = root.querySelector<HTMLElement>(".stage")!;
    stage.dispatchEvent(new MouseEvent("mousedown", { clientX: 10, clientY: 10, bubbles: true }));
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: 12, clientY: 11, bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.applied.length).toBe(0);
    expect(fake.cancelled()).toBe(0);
  });

  it("cancels on Escape and on right-click", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const fake = fakeBackend();
    boot(root, fake.backend);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitFor(() => fake.cancelled() === 1);
    window.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await waitFor(() => fake.cancelled() === 2);
  });

  it("drops the decoded frame on blur and refetches on the next focus", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const fake = fakeBackend();
    let infoCalls = 0;
    fake.backend.snippingInfo = async () => {
      infoCalls += 1;
      return { data_url: "data:image/jpeg;base64,BBBB", width: 100, height: 50 };
    };
    boot(root, fake.backend);
    fake.show({ data_url: "data:image/jpeg;base64,AAAA", width: 800, height: 400 });
    const shot = root.querySelector<HTMLImageElement>(".shot")!;

    window.dispatchEvent(new Event("blur"));
    expect(shot.getAttribute("src")).toBe(null);

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => shot.getAttribute("src") === "data:image/jpeg;base64,BBBB");
    expect(infoCalls).toBe(1);
  });
});
