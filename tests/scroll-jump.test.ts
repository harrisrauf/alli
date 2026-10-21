import { describe, expect, it } from "vitest";
import { shouldOfferJump } from "../src/scroll-jump";

describe("jump affordance", () => {
  it("stays hidden unless a reply is actively streaming", () => {
    expect(shouldOfferJump(false, true, true)).toBe(false);
  });

  it("stays hidden while only the thinking is streaming", () => {
    expect(shouldOfferJump(true, false, true)).toBe(false);
  });

  it("stays hidden while the user is following the reply", () => {
    expect(shouldOfferJump(true, true, false)).toBe(false);
  });

  it("shows once answer content streams and the user scrolled away", () => {
    expect(shouldOfferJump(true, true, true)).toBe(true);
  });
});
