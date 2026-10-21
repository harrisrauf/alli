import { describe, expect, it } from "vitest";
import { matchesModelQuery } from "../src/model-search";

describe("model search matching", () => {
  it("matches normalized slugs with spaces, dots and hyphens ignored", () => {
    expect(matchesModelQuery("Z-ai", "z-ai/GLM-5.3-flash", "GLM 5.3")).toBe(true);
    expect(matchesModelQuery("Z-ai", "z-ai/GLM-5.3-flash", "glm5.3")).toBe(true);
    expect(matchesModelQuery("Z-ai", "z-ai/GLM-5.3-flash", "zai flash")).toBe(true);
  });

  it("matches on the provider label too", () => {
    expect(matchesModelQuery("Command Code", "deepseek/deepseek-v4.1-flash", "command")).toBe(
      true,
    );
  });

  it("rejects non-matches", () => {
    expect(matchesModelQuery("Z-ai", "z-ai/GLM-5.3-flash", "claude")).toBe(false);
    expect(matchesModelQuery("Z-ai", "z-ai/GLM-5.3-flash", "glm 4")).toBe(false);
  });

  it("treats an empty query as a match", () => {
    expect(matchesModelQuery("OpenAI", "gpt-6-luna", "")).toBe(true);
    expect(matchesModelQuery("OpenAI", "gpt-6-luna", "   ")).toBe(true);
  });
});
