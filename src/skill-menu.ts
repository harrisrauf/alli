// Slash-command math for the composer's skill picker. Pure and unit-tested;
// the DOM code only decides where to paint.

export interface SkillOption {
  id: string;
  name: string;
}

/** The `/token` currently being typed, or null when the text is not one. */
export function slashToken(text: string): string | null {
  const match = text.match(/^\/([^\s/]*)$/);
  return match ? match[1] : null;
}

/** Candidates for the token, best match first (prefix before substring). */
export function filterSkills(skills: SkillOption[], token: string): SkillOption[] {
  const needle = token.toLowerCase();
  const scored: Array<{ skill: SkillOption; rank: number }> = [];
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    if (needle && !name.includes(needle)) continue;
    const rank = needle ? (name.startsWith(needle) ? 0 : 1) : 0;
    scored.push({ skill, rank });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name))
    .map((entry) => entry.skill);
}

/** Matches a message that is ONLY a slash and a known skill name (longest
 * prefix, no text after). These cannot run a skill — the app blocks the send
 * and tells the user to add their text instead of quietly sending literal
 * text to the model. */
export function matchBareSkill(text: string, skills: SkillOption[]): SkillOption | null {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  let best: SkillOption | null = null;
  for (const skill of skills) {
    if (lower === `/${skill.name.toLowerCase()}`) {
      if (!best || skill.name.length > best.name.length) best = skill;
    }
  }
  return best;
}

/** Parses a full message for a leading `/name` the skills list recognizes.
 * Names may contain spaces: the longest matching name prefix wins, the token
 * must end at a boundary, and visible text must follow it (a bare
 * `/summarize` just sends as text). */
export function parseSkillCommand(
  text: string,
  skills: SkillOption[],
): { skill: SkillOption; rest: string } | null {
  const lower = text.toLowerCase();
  let best: SkillOption | null = null;
  for (const skill of skills) {
    const prefix = `/${skill.name.toLowerCase()}`;
    if (!lower.startsWith(prefix)) continue;
    const next = text.charAt(prefix.length);
    if (next !== "" && !/\s/.test(next)) continue;
    if (!best || skill.name.length > best.name.length) best = skill;
  }
  if (!best) return null;
  const rest = text.slice(best.name.length + 1).trim();
  if (rest.length === 0) return null;
  return { skill: best, rest };
}
