// Pure selection math for the snipping overlay (unit-tested).

export interface SelectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NaturalSize {
  width: number;
  height: number;
}

/**
 * Maps a drag (pointer client coordinates) onto the frozen image's natural
 * pixel space; null when the selection is a stray click (under 8px on either
 * axis in image pixels).
 */
export function mapSelection(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  rect: DisplayRect,
  natural: NaturalSize,
): SelectionRect | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const scaleX = natural.width / rect.width;
  const scaleY = natural.height / rect.height;
  // Clamp BOTH edges to the image box before scaling: a drag that overshoots
  // the left/up edge must crop exactly the visible intersection.
  const left = Math.min(rect.width, Math.max(0, Math.min(startX, endX) - rect.left));
  const right = Math.min(rect.width, Math.max(0, Math.max(startX, endX) - rect.left));
  const top = Math.min(rect.height, Math.max(0, Math.min(startY, endY) - rect.top));
  const bottom = Math.min(rect.height, Math.max(0, Math.max(startY, endY) - rect.top));

  const x = Math.round(left * scaleX);
  const y = Math.round(top * scaleY);
  const width = Math.min(Math.round(natural.width - x), Math.round((right - left) * scaleX));
  const height = Math.min(Math.round(natural.height - y), Math.round((bottom - top) * scaleY));
  if (width < 8 || height < 8) return null;
  return { x, y, width, height };
}
