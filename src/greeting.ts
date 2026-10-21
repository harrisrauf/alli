export const GREETINGS = [
  "Whats up, Pal",
  "How can I help?",
  "What are we doing today?",
  "At your service.",
  "Ready when you are.",
];

/** Pick a greeting from the shared list; clamps the final bucket (random() < 1). */
export function pickGreeting(random: () => number = Math.random): string {
  const index = Math.min(Math.floor(random() * GREETINGS.length), GREETINGS.length - 1);
  return GREETINGS[Math.max(index, 0)];
}
