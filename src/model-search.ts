/** Model-selector search matching.
 *
 * Slugs are messy (`z-ai/GLM-5.3-flash`), so matching normalizes both sides:
 * lowercase, and every non-alphanumeric character stripped. A query is split
 * into tokens; a model matches when every token appears somewhere in the
 * normalized provider label + model id. So "GLM 5.3", "glm5.3" and "zai flash"
 * all find `z-ai/GLM-5.3-flash`.
 */

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function matchesModelQuery(providerLabel: string, modelId: string, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;

  const haystack = normalize(`${providerLabel} ${modelId}`);
  const tokens = trimmed
    .split(/\s+/)
    .map(normalize)
    .filter((token) => token.length > 0);

  return tokens.every((token) => haystack.includes(token));
}
