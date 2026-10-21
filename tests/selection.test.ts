import { describe, expect, it } from "vitest";
import { formatSelectionQuote } from "../src/selection";

describe("selection quote formatting", () => {
  it("wraps a selection in a triple-quoted block with a blank line below", () => {
    expect(formatSelectionQuote("hello")).toBe('"""\nhello\n"""\n');
  });

  it("normalizes CRLF line endings", () => {
    expect(formatSelectionQuote("a\r\nb\r\n")).toBe('"""\na\nb\n"""\n');
  });

  it("returns null when there is nothing to quote", () => {
    expect(formatSelectionQuote("")).toBeNull();
    expect(formatSelectionQuote("  \n\t ")).toBeNull();
  });
});
