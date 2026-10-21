/** Shortcut capture (Settings → Shortcuts): turns a keydown into the chord
 * label the backend registers ("Ctrl+Alt+K"). Pure so the grammar is
 * unit-tested. Letters and digits read from `code`, so holding Shift cannot
 * turn them into punctuation. Returns null while the combo has no supported
 * key, and rejects Shift-only chords — they would swallow ordinary typing
 * (the backend parser enforces the same rule).
 */
export function chordFromEvent(event: KeyboardEvent): string | null {
  let key = "";
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(event.code)) key = event.code;
  if (!key) return null;
  if (!event.ctrlKey && !event.altKey && !event.metaKey) return null;

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Win");
  parts.push(key);
  return parts.join("+");
}
