/** Horizontal distance (px) a truncated label must travel to reveal its end.
 * Returns null when the label fits (no animation needed). */
export function marqueeShift(scrollWidth: number, clientWidth: number): number | null {
  const overflow = scrollWidth - clientWidth;
  return overflow > 4 ? overflow : null;
}
