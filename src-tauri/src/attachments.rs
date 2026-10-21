//! User-chosen file attachments for one turn (R37). Files are read only when
//! the user picks them (native dialog) or pastes an image (the webview's own
//! paste event); the bytes live in memory until the send consumes them, are
//! capped, framed as untrusted data (F3), and never written to disk or the DB.

use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;

/// Attachments one message may carry.
pub const MAX_ATTACHMENTS_PER_TURN: usize = 3;
/// Raw cap for one image attachment.
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// Bytes read from one text file before the character cap applies.
pub const MAX_TEXT_READ_BYTES: usize = 512 * 1024;
/// Characters inlined from one text file.
pub const MAX_TEXT_CHARS_PER_FILE: usize = 16 * 1024;
/// Characters inlined across all text attachments of one turn.
pub const MAX_TEXT_CHARS_TOTAL: usize = 32 * 1024;

const NAME_CHAR_CAP: usize = 120;
const SNIFF_BYTES: usize = 8 * 1024;

const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];
const TEXT_EXTENSIONS: &[&str] = &[
    "txt", "text", "md", "markdown", "csv", "tsv", "json", "jsonl", "log", "yaml", "yml", "toml",
    "ini", "cfg", "conf", "xml", "html", "htm", "css", "scss", "js", "jsx", "ts", "tsx", "mjs",
    "cjs", "rs", "py", "go", "java", "kt", "cs", "c", "h", "cpp", "hpp", "cc", "sql", "sh", "bash",
    "zsh", "ps1", "bat", "cmd", "rb", "php", "swift", "lua", "r", "pl",
];

/// Image bytes and text bytes never arrive as anything else: the sniff decides
/// the type, not the claimed extension.
enum Kind {
    Image,
    Text,
    Unsupported,
}

/// What the UI needs to render a chip.
#[derive(Clone, Debug, Serialize)]
pub struct AttachmentInfo {
    pub id: String,
    pub name: String,
    /// "image" | "text"
    pub kind: String,
    pub truncated: bool,
}

pub enum Content {
    Image { bytes: Vec<u8>, mime: String },
    Text { text: String, truncated: bool },
}

pub struct PendingAttachment {
    pub id: String,
    pub name: String,
    pub content: Content,
}

/// Content never reaches a log line: the Debug form carries the descriptor
/// only (same discipline as `ChatImage`).
impl std::fmt::Debug for PendingAttachment {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PendingAttachment")
            .field("name", &self.name)
            .field("kind", &self.info().kind)
            .field("truncated", &self.truncated())
            .finish()
    }
}

impl PendingAttachment {
    pub fn info(&self) -> AttachmentInfo {
        AttachmentInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: match &self.content {
                Content::Image { .. } => "image",
                Content::Text { .. } => "text",
            }
            .into(),
            truncated: self.truncated(),
        }
    }

    pub fn truncated(&self) -> bool {
        match &self.content {
            Content::Image { .. } => false,
            Content::Text { truncated, .. } => *truncated,
        }
    }
}

/// The full open-dialog filter (images first, then the text family).
pub fn supported_extensions() -> Vec<&'static str> {
    IMAGE_EXTENSIONS
        .iter()
        .chain(TEXT_EXTENSIONS.iter())
        .copied()
        .collect()
}

/// Magic-byte sniff for the image formats vision models accept. Returns the
/// mime the request must use, so a wrongly named file can never ride as the
/// wrong content type.
pub fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn classify(name: &str) -> Kind {
    let ext = extension(name);
    if IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        Kind::Image
    } else if TEXT_EXTENSIONS.contains(&ext.as_str()) {
        Kind::Text
    } else {
        Kind::Unsupported
    }
}

/// A NUL byte in the head of a file marks it binary; text files never carry
/// one, so a mislabelled .exe cannot slip in as text.
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(SNIFF_BYTES).any(|byte| *byte == 0)
}

/// Names come from the filesystem and are display-only: basename, control
/// characters stripped, capped. (Same discipline as window titles.)
pub fn sanitize_name(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw);
    let cleaned: String = base.chars().filter(|ch| !ch.is_control()).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "Attachment".into();
    }
    trimmed.chars().take(NAME_CHAR_CAP).collect()
}

fn cap_chars(text: String, budget: usize) -> (String, bool) {
    if text.chars().count() <= budget {
        return (text, false);
    }
    (text.chars().take(budget).collect(), true)
}

fn image_from(name: String, bytes: Vec<u8>) -> Result<PendingAttachment, String> {
    let Some(mime) = sniff_image(&bytes) else {
        return Err(format!(
            "{name}: not a recognized image (png, jpg, webp, gif)"
        ));
    };
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(format!("{name}: larger than 10 MB"));
    }
    Ok(PendingAttachment {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        content: Content::Image {
            bytes,
            mime: mime.into(),
        },
    })
}

/// The paste path: only image data arrives here (the composer intercepts
/// image paste; text pastes are left to the browser).
pub fn build_from_paste(name: &str, bytes: Vec<u8>) -> Result<PendingAttachment, String> {
    image_from(sanitize_name(name), bytes)
}

/// Reads one user-picked path into a pending attachment, with bounded memory:
/// a head sniff decides the type first, then only the bytes that may be kept
/// are read.
pub fn build_from_path(path: &Path) -> Result<PendingAttachment, String> {
    let name = sanitize_name(&path.to_string_lossy());
    let mut file =
        std::fs::File::open(path).map_err(|err| format!("{name}: could not be opened ({err})"))?;

    let mut head = vec![0u8; SNIFF_BYTES];
    let read = file
        .read(&mut head)
        .map_err(|err| format!("{name}: could not be read ({err})"))?;
    head.truncate(read);

    match classify(&name) {
        Kind::Image => {
            let size = file
                .metadata()
                .map_err(|err| format!("{name}: could not be read ({err})"))?
                .len();
            if size > MAX_IMAGE_BYTES as u64 {
                return Err(format!("{name}: larger than 10 MB"));
            }
            let mut bytes = head;
            file.read_to_end(&mut bytes)
                .map_err(|err| format!("{name}: could not be read ({err})"))?;
            image_from(name, bytes)
        }
        Kind::Unsupported => Err(format!(
            "{name}: not a supported file type (images and text/code files can be attached)"
        )),
        Kind::Text => {
            let mut bytes = head;
            let remaining = (MAX_TEXT_READ_BYTES as u64).saturating_sub(bytes.len() as u64);
            file.take(remaining + 1)
                .read_to_end(&mut bytes)
                .map_err(|err| format!("{name}: could not be read ({err})"))?;
            let read_truncated = bytes.len() > MAX_TEXT_READ_BYTES;
            bytes.truncate(MAX_TEXT_READ_BYTES);
            text_from(name, &bytes, read_truncated)
        }
    }
}

fn text_from(
    name: String,
    bytes: &[u8],
    read_truncated: bool,
) -> Result<PendingAttachment, String> {
    if looks_binary(bytes) {
        return Err(format!(
            "{name}: looks like a binary file; text and images only"
        ));
    }
    let text = String::from_utf8_lossy(bytes).to_string();
    let (text, char_truncated) = cap_chars(text, MAX_TEXT_CHARS_PER_FILE);
    Ok(PendingAttachment {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        content: Content::Text {
            text,
            truncated: read_truncated || char_truncated,
        },
    })
}

/// In-memory attachment state (managed in `AppState`), cleared by the send.
#[derive(Default)]
pub struct AttachmentStore {
    pending: Mutex<Vec<PendingAttachment>>,
}

impl AttachmentStore {
    pub fn list(&self) -> Vec<AttachmentInfo> {
        self.pending
            .lock()
            .expect("attachment lock poisoned")
            .iter()
            .map(PendingAttachment::info)
            .collect()
    }

    /// Adds one attachment, enforcing the per-turn count and the shared text
    /// budget (text beyond the budget is truncated, never silently dropped).
    pub fn push(&self, mut item: PendingAttachment) -> Result<Vec<AttachmentInfo>, String> {
        let mut pending = self.pending.lock().expect("attachment lock poisoned");
        if pending.len() >= MAX_ATTACHMENTS_PER_TURN {
            return Err(format!(
                "up to {MAX_ATTACHMENTS_PER_TURN} attachments per message"
            ));
        }
        if let Content::Text { text, truncated } = item.content {
            let used: usize = pending
                .iter()
                .map(|existing| match &existing.content {
                    Content::Text { text, .. } => text.chars().count(),
                    Content::Image { .. } => 0,
                })
                .sum();
            let remaining = MAX_TEXT_CHARS_TOTAL.saturating_sub(used);
            if remaining == 0 {
                return Err("the text attachments already fill the 32k-character budget".into());
            }
            let (text, cut) = cap_chars(text, remaining);
            item.content = Content::Text {
                text,
                truncated: truncated || cut,
            };
        }
        pending.push(item);
        Ok(pending.iter().map(PendingAttachment::info).collect())
    }

    pub fn remove(&self, id: &str) -> Vec<AttachmentInfo> {
        let mut pending = self.pending.lock().expect("attachment lock poisoned");
        pending.retain(|item| item.id != id);
        pending.iter().map(PendingAttachment::info).collect()
    }

    /// One send takes the whole set; the caller owns (and drops) it.
    pub fn take(&self) -> Vec<PendingAttachment> {
        std::mem::take(&mut *self.pending.lock().expect("attachment lock poisoned"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];

    fn text_item(name: &str, body: &str) -> PendingAttachment {
        text_from(name.into(), body.as_bytes(), false).expect("text builds")
    }

    #[test]
    fn image_sniffing_reads_magic_bytes_not_extensions() {
        assert_eq!(sniff_image(PNG), Some("image/png"));
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF, 0x00]), Some("image/jpeg"));
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(b"WEBP");
        assert_eq!(sniff_image(&webp), Some("image/webp"));
        assert_eq!(sniff_image(b"GIF89a......"), Some("image/gif"));
        assert_eq!(sniff_image(b"not an image at all"), None);
    }

    #[test]
    fn a_mislabelled_image_is_rejected() {
        let error = image_from("photo.png".into(), b"plain text".to_vec()).unwrap_err();
        assert!(error.contains("not a recognized image"));
    }

    #[test]
    fn text_extension_classification_is_case_insensitive() {
        assert!(matches!(classify("ReadMe.MD"), Kind::Text));
        assert!(matches!(classify("report.Csv"), Kind::Text));
        assert!(matches!(classify("logo.PNG"), Kind::Image));
        assert!(matches!(classify("setup.exe"), Kind::Unsupported));
        assert!(matches!(classify("no-extension"), Kind::Unsupported));
    }

    #[test]
    fn binary_text_is_rejected_by_the_nul_sniff() {
        let error = text_from("fake.txt".into(), b"PK\x03\x04\x00\x00data", false).unwrap_err();
        assert!(error.contains("binary"));
    }

    #[test]
    fn names_are_basenames_with_control_characters_stripped() {
        assert_eq!(sanitize_name("C:\\docs\\report.csv"), "report.csv");
        assert_eq!(sanitize_name("line\nbreak.md"), "linebreak.md");
        assert_eq!(sanitize_name("   "), "Attachment");
        assert_eq!(sanitize_name(&"x".repeat(300)).chars().count(), 120);
    }

    #[test]
    fn text_is_capped_per_file_with_a_safe_character_boundary() {
        let body = "é".repeat(20);
        let (capped, truncated) = cap_chars(body, 5);
        assert!(truncated);
        assert_eq!(capped, "ééééé");
    }

    #[test]
    fn path_reading_is_bounded_and_marks_truncation() {
        let dir = std::env::temp_dir().join(format!("alli-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("big.txt");
        std::fs::write(&big, "a".repeat(MAX_TEXT_READ_BYTES + 64)).unwrap();
        let item = build_from_path(&big).expect("reads");
        let Content::Text { text, truncated } = &item.content else {
            panic!("expected text");
        };
        assert!(*truncated);
        assert_eq!(text.len(), MAX_TEXT_CHARS_PER_FILE);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unsupported_paths_are_refused_with_a_readable_reason() {
        let dir = std::env::temp_dir().join(format!("alli-attach-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("setup.exe");
        std::fs::write(&exe, [0u8, 1, 2, 3]).unwrap();
        let error = build_from_path(&exe).unwrap_err();
        assert!(error.contains("not a supported file type"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_store_caps_the_set_at_three() {
        let store = AttachmentStore::default();
        for index in 0..MAX_ATTACHMENTS_PER_TURN {
            store
                .push(text_item(&format!("file{index}.md"), "hello"))
                .expect("room");
        }
        let error = store.push(text_item("fourth.md", "hello")).unwrap_err();
        assert!(error.contains("up to 3 attachments"));
    }

    #[test]
    fn the_store_truncates_text_into_the_shared_budget_and_refuses_at_zero() {
        let store = AttachmentStore::default();
        let full = "x".repeat(MAX_TEXT_CHARS_PER_FILE);
        let half = "y".repeat(MAX_TEXT_CHARS_PER_FILE / 2);
        store.push(text_item("a.md", &full)).unwrap(); // 16k
        store.push(text_item("b.md", &half)).unwrap(); // 24k
        let list = store.push(text_item("c.md", &full)).unwrap(); // 8k left: truncated
        assert_eq!(list.len(), 3);
        assert!(list[2].truncated);

        // Exactly at the budget: the next text file is refused with a reason
        // instead of silently attaching an empty one.
        let store = AttachmentStore::default();
        store.push(text_item("a.md", &full)).unwrap();
        store.push(text_item("b.md", &full)).unwrap();
        let error = store.push(text_item("c.md", "hello")).unwrap_err();
        assert!(error.contains("32k-character budget"));
    }

    #[test]
    fn remove_and_take_work_by_identity() {
        let store = AttachmentStore::default();
        let list = store.push(text_item("keep.md", "a")).unwrap();
        let keep_id = list[0].id.clone();
        let list = store.push(text_item("drop.md", "b")).unwrap();
        let drop_id = list[1].id.clone();
        let after = store.remove(&drop_id);
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, keep_id);
        assert_eq!(store.take().len(), 1);
        assert!(store.list().is_empty());
    }

    #[test]
    fn image_info_reports_kind_and_no_truncation() {
        let item = image_from("sketch.png".into(), PNG.to_vec()).unwrap();
        let info = item.info();
        assert_eq!(info.kind, "image");
        assert!(!info.truncated);
        assert_eq!(info.name, "sketch.png");
    }
}
