/** The floating jump affordance appears only while a reply is actively
 * streaming answer content and the live edge is out of view: below the fold,
 * or above it after the reader scrolled back. Never while only the model's
 * thinking is streaming. */
export function shouldOfferJump(
  streaming: boolean,
  contentStarted: boolean,
  awayFromLiveEdge: boolean,
): boolean {
  return streaming && contentStarted && awayFromLiveEdge;
}

/** Distance to nudge a transcript so the target's top sits `margin` px above
 * the viewport's bottom edge. Zero when it is already that visible. Used once
 * when the start of a reply appears; never for continuous following. */
export function peekDelta(targetTop: number, viewportBottom: number, margin: number): number {
  return Math.max(0, Math.round(targetTop - (viewportBottom - margin)));
}
