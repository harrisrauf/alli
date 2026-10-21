import { describe, expect, it } from "vitest";
import { chordFromEvent } from "../src/chords";

function key(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("shortcut capture labels", () => {
  it("builds modifier+key labels from the code, not the character", () => {
    expect(chordFromEvent(key({ code: "KeyK", ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+K");
    // Shift changes e.key ("a" → "A") but must never change the label.
    expect(chordFromEvent(key({ code: "KeyA", altKey: true, shiftKey: true }))).toBe("Alt+Shift+A");
    expect(chordFromEvent(key({ code: "Digit7", ctrlKey: true }))).toBe("Ctrl+7");
    expect(chordFromEvent(key({ code: "F5", metaKey: true }))).toBe("Win+F5");
  });

  it("rejects unsupported keys and modifier-less or shift-only combos", () => {
    expect(chordFromEvent(key({ code: "KeyK" }))).toBeNull();
    expect(chordFromEvent(key({ code: "KeyK", shiftKey: true }))).toBeNull();
    expect(chordFromEvent(key({ code: "F13", ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key({ code: "Enter", ctrlKey: true }))).toBeNull();
    expect(chordFromEvent(key({ code: "Escape" }))).toBeNull();
  });
});
