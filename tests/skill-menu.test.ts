import { describe, expect, it } from "vitest";
import { filterSkills, matchBareSkill, parseSkillCommand, slashToken } from "../src/skill-menu";

const skills = [
  { id: "builtin-summarize", name: "Summarize" },
  { id: "builtin-translate", name: "Translate" },
  { id: "builtin-explain-simply", name: "Explain simply" },
  { id: "builtin-draft-reply", name: "Draft reply" },
];

describe("slashToken", () => {
  it("extracts the token while it is still being typed", () => {
    expect(slashToken("/")).toBe("");
    expect(slashToken("/sum")).toBe("sum");
    expect(slashToken("/Explain")).toBe("Explain");
  });

  it("is null once the token ends or the text is not a command", () => {
    expect(slashToken("/sum marize")).toBe(null);
    expect(slashToken("/sum/mar")).toBe(null);
    expect(slashToken("hello /sum")).toBe(null);
    expect(slashToken("")).toBe(null);
  });
});

describe("filterSkills", () => {
  it("lists everything for an empty token, alphabetically", () => {
    expect(filterSkills(skills, "").map((skill) => skill.name)).toEqual([
      "Draft reply",
      "Explain simply",
      "Summarize",
      "Translate",
    ]);
  });

  it("prefers prefix matches over substring matches", () => {
    expect(filterSkills(skills, "tr").map((skill) => skill.name)).toEqual(["Translate"]);
    expect(filterSkills(skills, "exp").map((skill) => skill.name)).toEqual(["Explain simply"]);
    // Substring-only matches still surface ("pl" hits reply + simply),
    // alphabetically among equals.
    expect(filterSkills(skills, "pl").map((skill) => skill.name)).toEqual([
      "Draft reply",
      "Explain simply",
    ]);
  });

  it("is case-insensitive and can return nothing", () => {
    expect(filterSkills(skills, "SUM")[0].name).toBe("Summarize");
    expect(filterSkills(skills, "zzz")).toEqual([]);
  });
});

describe("parseSkillCommand", () => {
  it("recognizes an exact skill name and returns the rest", () => {
    const parsed = parseSkillCommand("/Summarize this and that", skills);
    expect(parsed?.skill.id).toBe("builtin-summarize");
    expect(parsed?.rest).toBe("this and that");

    const lower = parseSkillCommand("/translate\nline one\nline two", skills);
    expect(lower?.skill.id).toBe("builtin-translate");
    expect(lower?.rest).toBe("line one\nline two");
  });

  it("recognizes names with spaces and prefers the longest name prefix", () => {
    const spaced = parseSkillCommand("/Explain simply make it clear", skills);
    expect(spaced?.skill.id).toBe("builtin-explain-simply");
    expect(spaced?.rest).toBe("make it clear");

    const reply = parseSkillCommand("/Draft reply to this email", skills);
    expect(reply?.skill.id).toBe("builtin-draft-reply");
    expect(reply?.rest).toBe("to this email");

    // A shorter skill that is a prefix of a longer one never wins.
    const withShort = [...skills, { id: "short", name: "Explain" }];
    expect(parseSkillCommand("/Explain simply x", withShort)?.skill.id).toBe(
      "builtin-explain-simply",
    );
    expect(parseSkillCommand("/Explain x", withShort)?.skill.id).toBe("short");

    // The token must end at a boundary.
    expect(parseSkillCommand("/Summarizex nope", skills)).toBe(null);
  });

  it("requires text after the token (a bare command just sends as text)", () => {
    expect(parseSkillCommand("/summarize", skills)).toBe(null);
    expect(parseSkillCommand("/summarize ", skills)).toBe(null);
    expect(parseSkillCommand("/Explain simply", skills)).toBe(null);
  });

  it("flags bare skill invocations so the send can be blocked with guidance", () => {
    expect(matchBareSkill("/Summarize", skills)?.id).toBe("builtin-summarize");
    expect(matchBareSkill("  /translate  ", skills)?.id).toBe("builtin-translate");
    expect(matchBareSkill("/Explain simply", skills)?.id).toBe("builtin-explain-simply");
    expect(matchBareSkill("/Summarize now", skills)).toBe(null);
    expect(matchBareSkill("/nope", skills)).toBe(null);
    expect(matchBareSkill("hello", skills)).toBe(null);
  });

  it("ignores unknown tokens and mid-text slashes", () => {
    expect(parseSkillCommand("/nope whatever", skills)).toBe(null);
    expect(parseSkillCommand("see /summarize this", skills)).toBe(null);
  });
});
