/** Smooth typewriter pacing for streamed answers.
 *
 * The provider delivers text in bursts; the UI holds back the full buffer and
 * reveals it at a steady rate, catching up exponentially when a burst lands.
 * `revealStep` is pure so the pacing is unit-testable.
 */

/** Characters to reveal this frame given the unrevealed backlog. */
export function revealStep(backlog: number, draining: boolean): number {
  if (backlog <= 0) return 0;
  // Draining (stream already finished): flush quickly so "done" is not delayed.
  const step = draining
    ? Math.max(2, Math.ceil(backlog / 2))
    : Math.max(1, Math.ceil(backlog / 8));
  return Math.min(backlog, step);
}

/** Clamps a reveal end index so it never splits a UTF-16 surrogate pair. */
export function revealEnd(text: string, end: number): number {
  const clamped = Math.max(0, Math.min(text.length, end));
  if (clamped === 0 || clamped >= text.length) return clamped;
  const before = text.charCodeAt(clamped - 1);
  const after = text.charCodeAt(clamped);
  const highBefore = before >= 0xd800 && before <= 0xdbff;
  const lowAfter = after >= 0xdc00 && after <= 0xdfff;
  return highBefore && lowAfter ? clamped + 1 : clamped;
}

/** Index before which the streamed text is safe to reveal. A trailing
 * potential app directive (`[[skill:…]]` / `[[search:…]]` / `[[capture]]`,
 * complete or still forming) is held back — the backend strips it when the
 * stream settles, so it must never flash in the chat. Mid-text mentions and
 * malformed brackets are ordinary text and stay visible. */
export function directiveHoldStart(text: string): number {
  const lastOpen = text.lastIndexOf("[[");
  if (lastOpen < 0) return text.length;
  const tail = text.slice(lastOpen);
  const forming = /^\[\[[a-zA-Z:]*$/.test(tail);
  const marker = /^\[\[(skill|search|capture)(:[^\]\n]*)?\]{0,2}$/i.test(tail);
  return forming || marker ? lastOpen : text.length;
}
