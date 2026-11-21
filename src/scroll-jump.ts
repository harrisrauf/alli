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
