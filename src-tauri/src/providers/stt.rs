//! Speech-to-text client (R24): the configured OpenAI-compatible
//! `/audio/transcriptions` endpoint. Lives inside the providers egress seam
//! (F7); the optional key is read from the credential store at call time (F1)
//! and the recording exists only for this one request.

use crate::secrets;

/// Configured STT endpoint (settings keys; the key comes from the keychain).
#[derive(Clone, PartialEq)]
pub struct SttTarget {
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
}

/// Debug must never print key material (F1).
impl std::fmt::Debug for SttTarget {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SttTarget")
            .field("base_url", &self.base_url)
            .field("model", &self.model)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// Local default: the Photon/parakeet server in tools/stt-server (dev-only;
/// any OpenAI-compatible endpoint works instead).
pub const DEFAULT_STT_BASE_URL: &str = "http://127.0.0.1:8765/v1";
pub const DEFAULT_STT_MODEL: &str = "moondream/parakeet-redux";
/// Credential-store entry name for the optional STT key.
pub const STT_KEY_ID: &str = "stt";

/// Resolves the target from settings plus the OS credential store.
pub fn resolve_target(db: &crate::db::Database) -> Result<SttTarget, String> {
    target_from_settings(db, secrets::get_api_key(STT_KEY_ID)?)
}

/// Pure part of `resolve_target` (settings only) — no keychain in tests.
pub fn target_from_settings(
    db: &crate::db::Database,
    api_key: Option<String>,
) -> Result<SttTarget, String> {
    let base_url = db
        .get_setting("stt.base_url")
        .map_err(|err| err.to_string())?
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_STT_BASE_URL.to_string());
    let model = db
        .get_setting("stt.model")
        .map_err(|err| err.to_string())?
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_STT_MODEL.to_string());
    Ok(SttTarget {
        base_url,
        model,
        api_key,
    })
}

/// POSTs the recording as multipart and returns the trimmed transcript.
pub async fn transcribe(
    target: &SttTarget,
    audio: Vec<u8>,
    mime: &str,
    file_name: &str,
) -> Result<String, String> {
    let url = format!(
        "{}/audio/transcriptions",
        target.base_url.trim_end_matches('/')
    );
    let part = reqwest::multipart::Part::bytes(audio)
        .file_name(file_name.to_string())
        .mime_str(mime)
        .map_err(|err| format!("could not prepare the recording: {err}"))?;
    let form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("model", target.model.clone());

    let mut request = crate::http::api_client()?.post(url).multipart(form);
    if let Some(key) = target
        .api_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
    {
        request = request.bearer_auth(key);
    }

    let response = request
        .send()
        .await
        .map_err(|err| format!("could not reach the speech endpoint: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(super::error_from_response(status, body));
    }

    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|err| format!("the speech endpoint returned no readable text: {err}"))?;
    let text = payload
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use wiremock::matchers::{body_string_contains, header_exists, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn target(server: &MockServer) -> SttTarget {
        SttTarget {
            base_url: format!("{}/v1", server.uri()),
            model: DEFAULT_STT_MODEL.to_string(),
            api_key: Some("test-key".into()),
        }
    }

    #[tokio::test]
    async fn posts_multipart_and_parses_the_transcript() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/audio/transcriptions"))
            .and(header_exists("authorization"))
            .and(body_string_contains(DEFAULT_STT_MODEL))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::json!({ "text": " hello world " })),
            )
            .mount(&server)
            .await;

        let text = transcribe(&target(&server), vec![1, 2, 3], "audio/webm", "voice.webm")
            .await
            .unwrap();
        assert_eq!(text, "hello world");
    }

    #[tokio::test]
    async fn surfaces_endpoint_errors() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
            .mount(&server)
            .await;

        let error = transcribe(&target(&server), vec![1], "audio/webm", "voice.webm")
            .await
            .unwrap_err();
        assert!(error.contains("500"), "error: {error}");
    }

    #[tokio::test]
    async fn accepts_codec_parameters_in_the_mime_type() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({ "text": "ok" })),
            )
            .mount(&server)
            .await;

        // Chromium recorders report `audio/webm;codecs=opus`.
        let text = transcribe(
            &target(&server),
            vec![1],
            "audio/webm;codecs=opus",
            "voice.webm",
        )
        .await
        .unwrap();
        assert_eq!(text, "ok");
    }

    #[test]
    fn debug_never_prints_the_key() {
        let target = SttTarget {
            base_url: "http://127.0.0.1:8765/v1".into(),
            model: DEFAULT_STT_MODEL.into(),
            api_key: Some("sk-secret-voice".into()),
        };
        let debug = format!("{target:?}");
        assert!(debug.contains("8765"));
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("sk-secret-voice"));
    }

    #[tokio::test]
    async fn respects_configured_settings_over_defaults() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.set_setting("stt.base_url", "http://example.test/v1")
            .unwrap();
        db.set_setting("stt.model", "custom/model").unwrap();

        let target = target_from_settings(&db, None).unwrap();
        assert_eq!(target.base_url, "http://example.test/v1");
        assert_eq!(target.model, "custom/model");
        assert_eq!(target.api_key, None);
    }

    #[test]
    fn defaults_apply_when_settings_are_absent() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        let target = target_from_settings(&db, None).unwrap();
        assert_eq!(target.base_url, DEFAULT_STT_BASE_URL);
        assert_eq!(target.model, DEFAULT_STT_MODEL);
    }
}
