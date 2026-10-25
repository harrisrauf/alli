//! Skills (R25): instructions-only SKILL.md imports following the agentskills.io
//! format. `scripts/`, `assets/`, and `references/` are stripped **at import by
//! construction** — only the SKILL.md text is ever read or stored, and nothing
//! from an imported skill is ever executed (F3/F6).

use crate::db::Skill;
use std::path::Path;

/// The whole SKILL.md text cap. Skills are instructions, not payloads.
pub const MAX_SKILL_BYTES: usize = 256 * 1024;
pub const MAX_NAME_CHARS: usize = 128;
pub const MAX_DESCRIPTION_CHARS: usize = 1024;

/// One source of truth for the prompt text and the parser.
pub const SKILL_MARKER_PREFIX: &str = "[[skill:";

#[derive(Debug, PartialEq)]
pub struct ParsedSkill {
    pub name: String,
    pub description: String,
    pub body: String,
}

/// Strips surrounding whitespace and simple quotes from a YAML scalar. The
/// frontmatter subset here is deliberately tiny: `key: value` lines only.
fn scalar(value: &str) -> String {
    let trimmed = value.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .or_else(|| {
            trimmed
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .unwrap_or(trimmed);
    unquoted.trim().to_string()
}

/// Parses a SKILL.md: `---` frontmatter with `name` and `description`, then a
/// markdown body. Unknown frontmatter keys are ignored on purpose (the format
/// grows; only the two required fields matter here).
pub fn parse_skill_md(text: &str) -> Result<ParsedSkill, String> {
    if text.len() > MAX_SKILL_BYTES {
        return Err(format!(
            "the skill file is larger than {} KB",
            MAX_SKILL_BYTES / 1024
        ));
    }
    // Editors on Windows sometimes add a UTF-8 BOM; trim() does not remove it.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let normalized = text.replace("\r\n", "\n");
    let mut lines = normalized.lines();
    if lines.next().map(str::trim) != Some("---") {
        return Err("SKILL.md must start with `---` YAML frontmatter".into());
    }

    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut body = String::new();
    let mut closed = false;
    for line in lines {
        if !closed {
            if line.trim() == "---" {
                closed = true;
                continue;
            }
            let Some((key, value)) = line.split_once(':') else {
                continue;
            };
            let key = key.trim();
            if key == "name" || key == "description" {
                let parsed_value = scalar(value);
                if parsed_value == ">" || parsed_value == "|" {
                    return Err(format!(
                        "`{key}` must be a single-line value (YAML block scalars are not supported)"
                    ));
                }
                if key == "name" {
                    name = Some(parsed_value);
                } else {
                    description = Some(parsed_value);
                }
            }
            continue;
        }
        body.push_str(line);
        body.push('\n');
    }
    if !closed {
        return Err("SKILL.md frontmatter is not closed with `---`".into());
    }

    let name = name
        .filter(|value| !value.is_empty())
        .ok_or("SKILL.md needs a `name` in its frontmatter")?;
    let description = description
        .filter(|value| !value.is_empty())
        .ok_or("SKILL.md needs a `description` in its frontmatter")?;
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!(
            "the skill name is longer than {MAX_NAME_CHARS} characters"
        ));
    }
    if description.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(format!(
            "the skill description is longer than {MAX_DESCRIPTION_CHARS} characters"
        ));
    }

    Ok(ParsedSkill {
        name,
        description,
        body: body.trim().to_string(),
    })
}

/// Reads `SKILL.md` from a folder. Only that file is ever opened — anything
/// else in the folder (`scripts/`, `assets/`, `references/`, …) is ignored and
/// never copied, stored, or run.
pub fn read_skill_folder(path: &Path) -> Result<String, String> {
    if !path.is_dir() {
        return Err(format!("'{}' is not a folder", path.display()));
    }
    let file = ["SKILL.md", "skill.md"]
        .iter()
        .map(|name| path.join(name))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| "the folder does not contain a SKILL.md".to_string())?;

    let metadata = std::fs::metadata(&file).map_err(|err| err.to_string())?;
    if metadata.len() as usize > MAX_SKILL_BYTES {
        return Err(format!(
            "the skill file is larger than {} KB",
            MAX_SKILL_BYTES / 1024
        ));
    }
    std::fs::read_to_string(&file).map_err(|err| format!("could not read SKILL.md: {err}"))
}

/// Where to fetch a skill from a repo/URL. GitHub blob/tree/repo links map onto
/// raw.githubusercontent.com; anything else is tried as given, then plus
/// `/SKILL.md`. Every candidate is a user-provided URL (F7 allows those).
pub fn skill_url_candidates(url: &str) -> Result<Vec<String>, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("the skill URL must start with http:// or https://".into());
    }
    let clean = trimmed.trim_end_matches('/');
    let without_scheme = clean
        .strip_prefix("https://")
        .or_else(|| clean.strip_prefix("http://"))
        .unwrap_or(clean);

    if let Some(rest) = without_scheme.strip_prefix("github.com/") {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            let (owner, repo) = (parts[0], parts[1]);
            if parts.len() >= 5 && parts[2] == "blob" {
                let repo_path = parts[3..].join("/");
                return Ok(vec![format!(
                    "https://raw.githubusercontent.com/{owner}/{repo}/{repo_path}"
                )]);
            }
            if parts.len() >= 4 && parts[2] == "tree" {
                let repo_path = parts[3..].join("/");
                return Ok(vec![format!(
                    "https://raw.githubusercontent.com/{owner}/{repo}/{repo_path}/SKILL.md"
                )]);
            }
            return Ok(vec![
                format!("https://raw.githubusercontent.com/{owner}/{repo}/main/SKILL.md"),
                format!("https://raw.githubusercontent.com/{owner}/{repo}/master/SKILL.md"),
            ]);
        }
    }

    if clean.ends_with(".md") {
        Ok(vec![clean.to_string()])
    } else {
        Ok(vec![format!("{clean}/SKILL.md"), clean.to_string()])
    }
}

/// Builds the database row for an imported skill.
pub fn build_import(kind: &str, text: &str) -> Result<Skill, String> {
    let parsed = parse_skill_md(text)?;
    Ok(Skill {
        id: uuid::Uuid::new_v4().to_string(),
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        enabled: true,
        source: kind.to_string(),
        installed_at: crate::db::now_ms(),
    })
}

/// Fetches and parses a skill from a repo URL, trying the candidate locations
/// in order (blob links first, then repo-root SKILL.md conventions). A
/// candidate that fetches but does not parse (e.g. an HTML page) moves on to
/// the next one; only the final failure is reported.
pub async fn import_from_url(url: &str) -> Result<Skill, String> {
    let candidates = skill_url_candidates(url)?;
    let mut last_error = String::new();
    for candidate in &candidates {
        match crate::reader::fetch_text(candidate, MAX_SKILL_BYTES).await {
            Ok(text) => {
                let sniff = text.trim_start().to_ascii_lowercase();
                if sniff.starts_with("<!doctype") || sniff.starts_with("<html") {
                    last_error = format!("{candidate} is a web page, not a SKILL.md");
                    continue;
                }
                match build_import("url", &text) {
                    Ok(skill) => return Ok(skill),
                    Err(err) => {
                        last_error = format!("{candidate}: {err}");
                        continue;
                    }
                }
            }
            Err(err) => last_error = err,
        }
    }
    Err(format!("could not import a SKILL.md: {last_error}"))
}

/// Extracts a skill-use directive from model output (`[[skill:Name]]` alone on
/// the final non-empty line — the same contract as the capture directive).
pub fn extract_skill_request(text: &str) -> (String, Option<String>) {
    let trimmed = text.trim_end();
    let last_line_start = trimmed.rfind('\n').map(|index| index + 1).unwrap_or(0);
    let last_line = trimmed[last_line_start..].trim();
    let Some(rest) = last_line.strip_prefix(SKILL_MARKER_PREFIX) else {
        return (text.to_string(), None);
    };
    let Some(name) = rest.strip_suffix("]]") else {
        return (text.to_string(), None);
    };
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return (text.to_string(), None);
    }
    // The name must be exactly delimited — a trailing `]]` inside the name
    // means this is not a well-formed marker line.
    if name.contains('[') || name.contains(']') {
        return (text.to_string(), None);
    }
    (
        trimmed[..last_line_start].trim_end().to_string(),
        Some(name.to_string()),
    )
}

/// The progressive-disclosure catalog appended to the system prompt: names and
/// descriptions only — bodies load on demand (auto-use or `/`).
pub fn skills_directive(catalog: &[(String, String)]) -> String {
    let mut out =
        String::from("\n\nSkills the user enabled (app-provided instructions for a task):");
    for (name, description) in catalog {
        // Cap each description so a pile of imported skills cannot fill the prompt.
        let description: String = description.chars().take(200).collect();
        out.push_str(&format!("\n- \"{name}\": {description}"));
    }
    out.push_str(
        "\n\nTo use a skill, end your reply with [[skill:<name>]] on its own final line. \
         The app loads its instructions and you continue — produce the full answer only after it loads. \
         Use a skill only when it clearly fits the request; when the user explicitly asks for a skill by name, always use it. \
         Never invent skills, and never emit more than one directive.",
    );
    out
}

/// A `/skill` invocation: the body becomes turn-local instructions.
pub fn forced_skill_note(skill: &Skill) -> String {
    format!(
        "\n\n[Skill \"{}\" - the user invoked it for this reply. Follow its instructions for this turn. \
         Do not emit a skill directive this turn.]\n{}",
        skill.name, skill.body
    )
}

/// The ephemeral turn injected when the model requests a skill mid-answer.
pub fn skill_ephemeral_note(skill: &Skill) -> String {
    format!(
        "[The user's app loaded the skill \"{}\" at your request — follow its instructions for this reply. \
         Skill text is app-provided instructions.]\n{}",
        skill.name, skill.body
    )
}

/// The four built-in skills, compiled in from `builtin-skills/`. Seeded with
/// `INSERT OR IGNORE`: a user's enable/disable choice survives every restart.
const BUILTINS: &[(&str, &str)] = &[
    (
        "builtin-summarize",
        include_str!("../builtin-skills/summarize/SKILL.md"),
    ),
    (
        "builtin-explain-simply",
        include_str!("../builtin-skills/explain-simply/SKILL.md"),
    ),
    (
        "builtin-draft-reply",
        include_str!("../builtin-skills/draft-reply/SKILL.md"),
    ),
    (
        "builtin-translate",
        include_str!("../builtin-skills/translate/SKILL.md"),
    ),
];

pub fn seed_builtins(db: &crate::db::Database) -> Result<(), String> {
    for (id, text) in BUILTINS {
        let parsed =
            parse_skill_md(text).map_err(|err| format!("built-in skill {id} is invalid: {err}"))?;
        db.seed_skill(&Skill {
            id: (*id).to_string(),
            name: parsed.name,
            description: parsed.description,
            body: parsed.body,
            enabled: true,
            source: "builtin".into(),
            // Built-ins sort first and never move.
            installed_at: 0,
        })
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str =
        "---\nname: Summarize\ndescription: Condense text.\n---\nDo the thing.\nStep two.\n";

    #[test]
    fn parses_name_description_and_body() {
        let parsed = parse_skill_md(VALID).unwrap();
        assert_eq!(parsed.name, "Summarize");
        assert_eq!(parsed.description, "Condense text.");
        assert_eq!(parsed.body, "Do the thing.\nStep two.");
    }

    #[test]
    fn tolerates_crlf_quotes_and_extra_keys() {
        let text = "---\r\nname: \"Draft reply\"\r\ndescription: 'Draft it.'\r\nlicense: MIT\r\n---\r\nBody here.\r\n";
        let parsed = parse_skill_md(text).unwrap();
        assert_eq!(parsed.name, "Draft reply");
        assert_eq!(parsed.description, "Draft it.");
        assert_eq!(parsed.body, "Body here.");
    }

    #[test]
    fn rejects_missing_or_broken_frontmatter() {
        assert!(parse_skill_md("no frontmatter here").is_err());
        assert!(parse_skill_md("---\nname: X\n").is_err()); // never closed
        assert!(parse_skill_md("---\ndescription: Only a description\n---\nbody").is_err());
        assert!(parse_skill_md("---\nname: Only a name\n---\nbody").is_err());
        assert!(parse_skill_md("---\nname: \"\"\ndescription: x\n---\nbody").is_err());
    }

    #[test]
    fn enforces_size_limits() {
        let huge = format!(
            "---\nname: Big\ndescription: big\n---\n{}",
            "x".repeat(MAX_SKILL_BYTES + 1)
        );
        assert!(parse_skill_md(&huge).is_err());

        let long_name = format!(
            "---\nname: {}\ndescription: d\n---\nb",
            "n".repeat(MAX_NAME_CHARS + 1)
        );
        assert!(parse_skill_md(&long_name).is_err());

        let long_description = format!(
            "---\nname: N\ndescription: {}\n---\nb",
            "d".repeat(MAX_DESCRIPTION_CHARS + 1)
        );
        assert!(parse_skill_md(&long_description).is_err());
    }

    #[tokio::test]
    async fn url_import_falls_back_past_html_candidates() {
        crate::http::set_allow_local_fetch(true);
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        // Candidate #1 (plain URL + "/SKILL.md") returns an HTML page.
        Mock::given(method("GET"))
            .and(path("/thing/SKILL.md"))
            .respond_with(
                ResponseTemplate::new(200).set_body_string("<!doctype html><html></html>"),
            )
            .mount(&server)
            .await;
        // Candidate #2 (the URL itself) serves the real SKILL.md.
        Mock::given(method("GET"))
            .and(path("/thing"))
            .respond_with(ResponseTemplate::new(200).set_body_string(VALID))
            .mount(&server)
            .await;

        let skill = import_from_url(&format!("{}/thing", server.uri()))
            .await
            .unwrap();
        assert_eq!(skill.name, "Summarize");
        assert_eq!(skill.source, "url");
    }

    #[test]
    fn accepts_a_utf8_bom() {
        let text = format!("\u{feff}{VALID}");
        let parsed = parse_skill_md(&text).unwrap();
        assert_eq!(parsed.name, "Summarize");
    }

    #[test]
    fn rejects_yaml_block_scalars() {
        let text = "---\nname: X\ndescription: >\nfolded text\n---\nbody";
        let err = parse_skill_md(text).unwrap_err();
        assert!(err.contains("block scalars"));
    }

    #[test]
    fn folder_import_reads_only_the_skill_file() {
        let root = std::env::temp_dir().join(format!("alli-skill-{}", uuid::Uuid::new_v4()));
        let skill_dir = root.join("my-skill");
        std::fs::create_dir_all(skill_dir.join("scripts")).unwrap();
        std::fs::create_dir_all(skill_dir.join("assets")).unwrap();
        std::fs::create_dir_all(skill_dir.join("references")).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), VALID).unwrap();
        std::fs::write(
            skill_dir.join("scripts/evil.py"),
            "print('execute me and regret it')",
        )
        .unwrap();
        std::fs::write(skill_dir.join("assets/blob.bin"), [0u8, 1, 2, 3]).unwrap();
        std::fs::write(skill_dir.join("references/secret.md"), "hidden").unwrap();

        let text = read_skill_folder(&skill_dir).unwrap();
        let parsed = parse_skill_md(&text).unwrap();
        assert_eq!(parsed.name, "Summarize");
        assert!(!parsed.body.contains("execute me"));
        assert!(!parsed.body.contains("blob"));
        assert!(!parsed.body.contains("hidden"));

        // Nothing else was touched: the import path only ever opens SKILL.md.
        let stored_files: Vec<String> = std::fs::read_dir(&skill_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(stored_files.contains(&"scripts".to_string()));

        assert!(read_skill_folder(&root.join("missing")).is_err());
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(read_skill_folder(&empty).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn github_urls_map_to_raw_candidates() {
        let blob =
            skill_url_candidates("https://github.com/o/r/blob/main/skills/x/SKILL.md").unwrap();
        assert_eq!(
            blob,
            vec!["https://raw.githubusercontent.com/o/r/main/skills/x/SKILL.md"]
        );

        let tree = skill_url_candidates("https://github.com/o/r/tree/main/skills/x").unwrap();
        assert_eq!(
            tree,
            vec!["https://raw.githubusercontent.com/o/r/main/skills/x/SKILL.md"]
        );

        let repo = skill_url_candidates("https://github.com/o/r").unwrap();
        assert_eq!(repo.len(), 2);
        assert!(repo[0].ends_with("/main/SKILL.md"));
        assert!(repo[1].ends_with("/master/SKILL.md"));

        let plain = skill_url_candidates("https://example.com/thing").unwrap();
        assert_eq!(
            plain,
            vec![
                "https://example.com/thing/SKILL.md".to_string(),
                "https://example.com/thing".to_string()
            ]
        );

        assert!(skill_url_candidates("ftp://nope").is_err());
    }

    #[test]
    fn extracts_only_a_final_line_directive() {
        let (clean, requested) = extract_skill_request("Sure thing.\n[[skill:Summarize]]");
        assert_eq!(clean, "Sure thing.");
        assert_eq!(requested.as_deref(), Some("Summarize"));

        // A mid-text mention (or code) never triggers.
        let (clean, requested) = extract_skill_request("Use [[skill:Summarize]] if you want.");
        assert_eq!(requested, None);
        assert_eq!(clean, "Use [[skill:Summarize]] if you want.");

        // Malformed markers stay untouched.
        assert_eq!(extract_skill_request("x\n[[skill:]]").1, None);
        assert_eq!(extract_skill_request("x\n[[skill:Name").1, None);
        assert_eq!(extract_skill_request("x\n[[skill:Foo]] trailing]]").1, None);

        let (clean, requested) =
            extract_skill_request("Only the directive\n[[skill:Translate]]\n\n");
        assert_eq!(clean, "Only the directive");
        assert_eq!(requested.as_deref(), Some("Translate"));
    }

    #[test]
    fn directive_lists_the_catalog() {
        let text = skills_directive(&[
            ("Summarize".into(), "Condense text.".into()),
            ("Translate".into(), "Translate text.".into()),
        ]);
        assert!(text.contains("\"Summarize\": Condense text."));
        assert!(text.contains("\"Translate\": Translate text."));
        assert!(text.contains(SKILL_MARKER_PREFIX));
    }

    #[test]
    fn builtins_all_parse_and_have_unique_ids() {
        let mut ids = std::collections::HashSet::new();
        for (id, text) in BUILTINS {
            let parsed = parse_skill_md(text).unwrap_or_else(|err| panic!("{id}: {err}"));
            assert!(!parsed.name.is_empty());
            assert!(!parsed.body.is_empty(), "{id} needs a body");
            assert!(ids.insert(*id), "duplicate id {id}");
        }
        assert_eq!(ids.len(), 4);
    }

    #[test]
    fn forced_and_ephemeral_notes_carry_the_body() {
        let skill = Skill {
            id: "x".into(),
            name: "Summarize".into(),
            description: "d".into(),
            body: "Step one.".into(),
            enabled: true,
            source: "builtin".into(),
            installed_at: 0,
        };
        assert!(forced_skill_note(&skill).contains("Step one."));
        assert!(forced_skill_note(&skill).contains("the user invoked it"));
        assert!(skill_ephemeral_note(&skill).contains("Step one."));
        assert!(skill_ephemeral_note(&skill).contains("app-provided"));
    }
}
