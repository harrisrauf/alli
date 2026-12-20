import { describe, expect, it } from "vitest";
import { peekDelta, shouldOfferJump } from "../src/scroll-jump";

describe("jump affordance", () => {
  it("stays hidden unless a reply is actively streaming", () => {
    expect(shouldOfferJump(false, true, true)).toBe(false);
  });

  it("stays hidden while only the thinking is streaming", () => {
    expect(shouldOfferJump(true, false, true)).toBe(false);
  });

  it("stays hidden while the live edge is in view", () => {
    expect(shouldOfferJump(true, true, false)).toBe(false);
  });

  it("shows once answer content streams and the live edge is out of view", () => {
    expect(shouldOfferJump(true, true, true)).toBe(true);
  });
});

describe("one-shot peek", () => {
  it("returns zero when the target is already inside the bottom margin", () => {
    expect(peekDelta(500, 800, 96)).toBe(0);
  });

  it("nudges just enough to put the target top above the bottom edge", () => {
    expect(peekDelta(760, 800, 96)).toBe(56);
  });
});
