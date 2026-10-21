import { describe, expect, it } from "vitest";
import { marqueeShift } from "../src/marquee";

describe("marquee shift", () => {
  it("returns null when the label already fits", () => {
    expect(marqueeShift(100, 100)).toBeNull();
    expect(marqueeShift(103, 100)).toBeNull();
  });

  it("returns the overflow distance when the label is truncated", () => {
    expect(marqueeShift(140, 100)).toBe(40);
    expect(marqueeShift(1000, 100)).toBe(900);
  });
});
