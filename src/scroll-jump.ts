/** The floating jump affordance appears only while a reply is actively
 * streaming answer content and the user has scrolled away from it — never
 * while only the model's thinking is streaming. */
export function shouldOfferJump(
  streaming: boolean,
  contentStarted: boolean,
  userAway: boolean,
): boolean {
  return streaming && contentStarted && userAway;
}
