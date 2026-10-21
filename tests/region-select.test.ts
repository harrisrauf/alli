import { describe, expect, it } from "vitest";
import { mapSelection } from "../src/region-select";

describe("region-select", () => {
  const rect = { left: 100, top: 50, width: 800, height: 400 };
  const natural = { width: 1600, height: 800 };

  it("maps a drag onto the image's natural pixels (2x display scale)", () => {
    const selection = mapSelection(200, 150, 400, 250, rect, natural);
    expect(selection).toEqual({ x: 200, y: 200, width: 400, height: 200 });
  });

  it("handles dragging up and to the left", () => {
    const selection = mapSelection(400, 250, 200, 150, rect, natural);
    expect(selection).toEqual({ x: 200, y: 200, width: 400, height: 200 });
  });

  it("clamps a selection that starts before the image to the visible part", () => {
    const selection = mapSelection(0, 0, 300, 250, rect, natural);
    // The drag begins 100 left / 50 above the image; only the intersection
    // (200×200 css = 400×400 natural) is cropped, anchored at (0, 0).
    expect(selection).toEqual({ x: 0, y: 0, width: 400, height: 400 });
  });

  it("rejects stray clicks and degenerate rects", () => {
    expect(mapSelection(200, 150, 203, 152, rect, natural)).toBeNull();
    expect(mapSelection(0, 0, 800, 400, { ...rect, width: 0 }, natural)).toBeNull();
  });

  it("never exceeds the natural bounds", () => {
    const selection = mapSelection(500, 250, 2000, 1200, rect, natural)!;
    expect(selection.x + selection.width).toBeLessThanOrEqual(natural.width);
    expect(selection.y + selection.height).toBeLessThanOrEqual(natural.height);
  });

  it("anchors an overshooting drag to the intersecting edge", () => {
    // Start inside, end past the right/bottom edge.
    const selection = mapSelection(500, 250, 5000, 5000, rect, natural)!;
    expect(selection.x + selection.width).toBe(natural.width);
    expect(selection.y + selection.height).toBe(natural.height);

    // Start before the left edge, end inside: crop starts at the image's edge.
    const leftward = mapSelection(-500, -500, 200, 150, rect, natural)!;
    expect(leftward).toEqual({ x: 0, y: 0, width: 200, height: 200 });
  });
});
