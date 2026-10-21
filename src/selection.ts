/** Quick-copy (R35): the composer block for a grabbed selection.
 *
 * The highlighted text arrives wrapped in a triple-quoted block with a blank
 * line below it, so the user types their question under the quote and the
 * model can tell pasted context from the request. Pure so the format is
 * unit-tested; blank input returns null (nothing to prefill).
 */
export function formatSelectionQuote(text: string): string | null {
  const trimmed = text.replace(/\r\n?/g, "\n").trim();
  if (!trimmed) return null;
  return `"""\n${trimmed}\n"""\n`;
}
