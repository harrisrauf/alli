import { describe, expect, it } from "vitest";
import { directiveHoldStart, revealEnd, revealStep } from "../src/stream-reveal";

describe("stream reveal stepping", () => {
  it("reveals nothing when there is no backlog", () => {
    expect(revealStep(0, false)).toBe(0);
    expect(revealStep(-3, false)).toBe(0);
  });

  it("always advances at least one character per frame", () => {
    expect(revealStep(1, false)).toBe(1);
    expect(revealStep(2, false)).toBe(1);
  });

  it("catches up faster as the backlog grows", () => {
    expect(revealStep(16, false)).toBe(2);
    expect(revealStep(160, false)).toBe(20);
  });

  it("drains faster once the stream is done", () => {
    expect(revealStep(100, true)).toBeGreaterThan(revealStep(100, false));
    expect(revealStep(100, true)).toBe(50);
  });

  it("never overshoots the backlog", () => {
    for (const backlog of [1, 3, 7, 64, 999]) {
      for (const draining of [false, true]) {
        expect(revealStep(backlog, draining)).toBeLessThanOrEqual(backlog);
      }
    }
  });
});

describe("reveal end clamping", () => {
  it("clamps to the text length", () => {
    expect(revealEnd("abc", 0)).toBe(0);
    expect(revealEnd("abc", 2)).toBe(2);
    expect(revealEnd("abc", 99)).toBe(3);
  });

  it("never splits a surrogate pair for a frame", () => {
    // "a😀b" = a, high surrogate, low surrogate, b.
    expect(revealEnd("a😀b", 2)).toBe(3);
    expect(revealEnd("😀", 1)).toBe(2);
    expect(revealEnd("a😀b", 1)).toBe(1);
    expect(revealEnd("a😀b", 3)).toBe(3);
  });
});

describe("directive hold-back", () => {
  it("holds back complete and forming directive markers", () => {
    expect(directiveHoldStart("Answer.\n[[skill:Translate]]")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[Skill:Translate]]")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[SKILL:Trans")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[skill:Trans")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[skill:")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[s")).toBe(8);
    expect(directiveHoldStart("Answer.\n[[")).toBe(8);
    expect(directiveHoldStart("[[capture]]")).toBe(0);
    expect(directiveHoldStart("[[search:rust news]]")).toBe(0);
  });

  it("leaves ordinary text alone", () => {
    expect(directiveHoldStart("plain answer")).toBe(12);
    expect(directiveHoldStart("Use [[skill:X]] mid-text stays")).toBe(
      "Use [[skill:X]] mid-text stays".length,
    );
    expect(directiveHoldStart("array[[0]] access")).toBe("array[[0]] access".length);
    expect(directiveHoldStart("[[note]]")).toBe(8);
  });
});
