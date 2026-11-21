//! Transcript export (R34): renders the full raw conversation as Markdown.
//! Writing happens only where the user points the native save dialog — nothing
//! leaves the machine, and this module touches no network or key material.

use crate::db::Message;

/// Renders the whole transcript. Condensed-memory markers are included as
/// blockquotes so the exported file matches what the app shows; thinking is
/// wrapped in a collapsed `<details>` block.
pub fn transcript_markdown(title: &str, exported_at: &str, messages: &[Message]) -> String {
    let title = title.trim();
    let title = if title.is_empty() {
        "Chat transcript"
    } else {
        title
    };
    let count = messages.iter().filter(|m| m.kind == "normal").count();

    let mut out = String::new();
    out.push_str(&format!("# {title}\n\n"));
    out.push_str(&format!("_Exported {exported_at} · {count} messages_\n"));

    for message in messages {
        if message.kind == "compaction_marker" {
            out.push_str("\n---\n\n> **⟪ Condensed memory ⟫**\n>\n");
            for line in message.content.trim().lines() {
                out.push_str("> ");
                out.push_str(line);
                out.push('\n');
            }
            continue;
        }
        if message.kind != "normal" || message.content.trim().is_empty() {
            continue;
        }

        let speaker = if message.role == "user" {
            "You"
        } else {
            "Alli"
        };
        out.push_str(&format!("\n---\n\n## {speaker}\n\n"));
        out.push_str(message.content.trim());
        out.push('\n');

        if !message.reasoning.trim().is_empty() {
            out.push_str("\n### Thinking\n\n");
            out.push_str(message.reasoning.trim());
            out.push('\n');
        }
        if message.interrupted {
            out.push_str("\n_(interrupted)_\n");
        }
    }

    out
}

/// A Windows-safe default file name for the save dialog: the session title
/// stripped of reserved characters, capped, always ending in `.md`.
pub fn export_file_name(title: &str) -> String {
    let mut clean = String::new();
    for character in title.chars() {
        let mapped = if "<>:\"/\\|?*".contains(character) || character.is_control() {
            '-'
        } else {
            character
        };
        if mapped == '-' && clean.ends_with('-') {
            continue;
        }
        clean.push(mapped);
    }
    clean = clean.trim().trim_matches('.').trim().to_string();
    if clean.is_empty() {
        clean = "chat-transcript".into();
    }
    if clean.chars().count() > 60 {
        clean = clean.chars().take(60).collect();
    }
    format!("{clean}.md")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, role: &str, content: &str) -> Message {
        Message {
            id: id.into(),
            session_id: "s".into(),
            role: role.into(),
            content: content.into(),
            created_at: 0,
            kind: "normal".into(),
            source: "text".into(),
            reasoning: String::new(),
            interrupted: false,
            sources: None,
        }
    }

    #[test]
    fn transcript_includes_roles_thinking_and_interrupts() {
        let mut assistant = message("a1", "assistant", "Hello there.");
        assistant.reasoning = "Line one\nLine two".into();
        assistant.interrupted = true;

        let markdown = transcript_markdown(
            "Tea chat",
            "Oct 6, 2026, 14:22",
            &[message("u1", "user", "Hi"), assistant],
        );

        assert!(markdown.starts_with("# Tea chat\n"));
        assert!(markdown.contains("_Exported Oct 6, 2026, 14:22 · 2 messages_"));
        assert!(markdown.contains("## You\n\nHi"));
        assert!(markdown.contains("## Alli\n\nHello there."));
        assert!(markdown.contains("### Thinking"));
        assert!(markdown.contains("Line one\nLine two"));
        assert!(!markdown.contains("<details"));
        assert!(markdown.contains("_(interrupted)_"));
    }

    #[test]
    fn transcript_renders_markers_as_blockquotes_and_skips_empty_replies() {
        let mut marker = message("c1", "system", "Likes tea.\nWorks in Rust.");
        marker.kind = "compaction_marker".into();
        let empty = message("a1", "assistant", "   ");

        let markdown = transcript_markdown("Chat", "now", &[marker, empty]);
        assert!(markdown.contains("> **⟪ Condensed memory ⟫**"));
        assert!(markdown.contains("> Likes tea."));
        assert!(markdown.contains("> Works in Rust."));
        assert!(!markdown.contains("## Alli"));
        assert!(markdown.contains("· 1 messages_"));
    }

    #[test]
    fn export_file_names_are_windows_safe() {
        assert_eq!(export_file_name("Plan: tea <Q3>?"), "Plan- tea -Q3-.md");
        assert_eq!(export_file_name(""), "chat-transcript.md");
        assert_eq!(export_file_name("  ...  "), "chat-transcript.md");
        assert_eq!(export_file_name(&"x".repeat(120)).len(), 63);
    }
}
