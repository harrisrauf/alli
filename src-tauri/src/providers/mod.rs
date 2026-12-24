//! Provider adapters. All outbound model HTTP lives here (sanctioned seam, F7).
//!
//! v1 supports the OpenAI-compatible protocol — which covers OpenAI, OpenRouter,
//! Command Code, Groq, and local servers (Ollama/LM Studio/llama.cpp) — plus the
//! Anthropic Messages API behind the same surface (added when needed).

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub mod stt;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
}

/// An in-memory image attached to one request (screen captures). Never
/// persisted; the base64 payload lives only for the call it belongs to.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatImage {
    /// e.g. "image/png"
    pub mime: String,
    pub data: String,
}

/// Debug must never print the payload: a future `{:?}` on history would leak
/// full captures into whatever collected it (F4).
impl std::fmt::Debug for ChatImage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ChatImage")
            .field("mime", &self.mime)
            .field("bytes", &self.data.len())
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    /// Vision content for this request only (screen captures and attached
    /// images). When non-empty, `content` serializes as OpenAI content parts
    /// (text + one image_url per image, in order).
    #[serde(default)]
    pub images: Vec<ChatImage>,
}

impl Serialize for ChatMessage {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;

        let mut map = serializer.serialize_map(Some(2))?;
        map.serialize_entry("role", &self.role)?;
        if self.images.is_empty() {
            map.serialize_entry("content", &self.content)?;
        } else {
            let mut parts = vec![serde_json::json!({ "type": "text", "text": self.content })];
            for image in &self.images {
                parts.push(serde_json::json!({
                    "type": "image_url",
                    "image_url": {
                        "url": format!("data:{};base64,{}", image.mime, image.data)
                    }
                }));
            }
            map.serialize_entry("content", &parts)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamChunk {
    Delta(String),
    /// The model's thinking, streamed separately from the answer.
    Reasoning(String),
    Done,
}

/// How a stream ended: cleanly, by user cancellation, or mid-stream failure
/// (both partial cases carry the text received so far so nothing is lost).
#[derive(Debug, Clone, PartialEq)]
pub enum StreamOutcome {
    Complete(String),
    Cancelled(String),
    Failed { partial: String, message: String },
}

/// One parsed SSE payload from the OpenAI-compatible streaming protocol.
#[derive(Debug, Clone, PartialEq)]
pub enum OpenAiSse {
    Delta(String),
    Reasoning(String),
    Done,
    Ignore,
    Error(String),
}

/// Byte-accurate SSE line decoder: multi-byte characters split across network
/// chunks are held until the line completes, so no replacement characters leak.
#[derive(Default)]
pub struct LineDecoder {
    buffer: Vec<u8>,
}

impl LineDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(bytes);
        let mut lines = Vec::new();
        let mut consumed = 0;

        while let Some(position) = self.buffer[consumed..]
            .iter()
            .position(|byte| *byte == b'\n')
        {
            let end = consumed + position;
            let mut line = String::from_utf8_lossy(&self.buffer[consumed..end]).into_owned();
            if line.ends_with('\r') {
                line.pop();
            }
            lines.push(line);
            consumed = end + 1;
        }

        if consumed > 0 {
            self.buffer.drain(..consumed);
        }

        lines
    }

    /// Decodes a trailing line that arrived without a final newline.
    pub fn flush(&mut self) -> Vec<String> {
        if self.buffer.is_empty() {
            return Vec::new();
        }
        let line = String::from_utf8_lossy(&self.buffer).into_owned();
        self.buffer.clear();
        vec![line]
    }
}

impl std::fmt::Debug for LineDecoder {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LineDecoder")
    }
}

enum LineAction {
    Continue,
    Done,
    Failed(String),
}

fn handle_sse_line(
    line: &str,
    full: &mut String,
    on_chunk: &mut impl FnMut(StreamChunk),
) -> LineAction {
    let Some(payload) = line.strip_prefix("data:") else {
        return LineAction::Continue;
    };

    match parse_openai_sse(payload) {
        OpenAiSse::Delta(text) => {
            full.push_str(&text);
            on_chunk(StreamChunk::Delta(text));
            LineAction::Continue
        }
        OpenAiSse::Reasoning(text) => {
            on_chunk(StreamChunk::Reasoning(text));
            LineAction::Continue
        }
        OpenAiSse::Done => {
            on_chunk(StreamChunk::Done);
            LineAction::Done
        }
        OpenAiSse::Error(message) => LineAction::Failed(message),
        OpenAiSse::Ignore => LineAction::Continue,
    }
}

/// Resolves as soon as the cancellation flag flips; used inside `select!` so a
/// stalled provider cannot block cancellation.
async fn wait_for_cancel(cancel: Arc<AtomicBool>) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
}

/// Provider error bodies are echoed to the UI; elide embedded data URLs so a
/// capture payload can never ride an error message (F4/F7 hygiene).
pub fn redact_data_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("data:") {
        out.push_str(&rest[..index]);
        out.push_str("[data omitted]");
        let tail = &rest[index + "data:".len()..];
        let end = tail
            .find(|character: char| {
                character.is_whitespace() || character == '"' || character == '\''
            })
            .unwrap_or(tail.len());
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn error_from_response(status: reqwest::StatusCode, body: String) -> String {
    let body = redact_data_urls(body.trim());
    let snippet: String = if body.chars().count() > 400 {
        body.chars().take(400).collect::<String>() + "…"
    } else {
        body
    };
    format!("provider returned {status}: {snippet}")
}

/// Parse one SSE `data:` payload (without the `data:` prefix).
pub fn parse_openai_sse(data: &str) -> OpenAiSse {
    let data = data.trim();
    if data.is_empty() {
        return OpenAiSse::Ignore;
    }
    if data == "[DONE]" {
        return OpenAiSse::Done;
    }

    let Ok(json) = serde_json::from_str::<serde_json::Value>(data) else {
        return OpenAiSse::Ignore;
    };

    if let Some(error) = json.get("error") {
        let message = error
            .get("message")
            .and_then(|value| value.as_str())
            .or_else(|| error.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| error.to_string());
        return OpenAiSse::Error(message);
    }

    // Answer tokens take precedence; `reasoning_content` is the model's
    // thinking and streams separately so it never pollutes the answer text.
    if let Some(text) = json
        .pointer("/choices/0/delta/content")
        .and_then(|value| value.as_str())
        .filter(|text| !text.is_empty())
    {
        return OpenAiSse::Delta(text.to_string());
    }

    match json
        .pointer("/choices/0/delta/reasoning_content")
        .and_then(|value| value.as_str())
    {
        Some(text) if !text.is_empty() => OpenAiSse::Reasoning(text.to_string()),
        _ => OpenAiSse::Ignore,
    }
}

/// Providers that tag models (OpenCode: chat, image, embedding, ...) only offer
/// chat models to the picker; untagged OpenAI-style payloads pass through.
fn model_id(entry: &serde_json::Value) -> Option<&str> {
    if let Some(kind) = entry.get("type").and_then(|value| value.as_str()) {
        if !kind.eq_ignore_ascii_case("chat") {
            return None;
        }
    }
    entry.get("id").and_then(|id| id.as_str())
}

/// Extra headers for provider requests. Anthropic's OpenAI compatibility layer
/// needs the Messages API version on `/models` (and accepts it on chat
/// completions). Chat requests also carry the conversation's Alli session UUID
/// in one common header so providers that require session affinity can group
/// turns without generating their own identifiers.
fn provider_headers<'a>(
    base_url: &str,
    session_id: Option<&'a str>,
) -> Vec<(&'static str, &'a str)> {
    let is_anthropic = reqwest::Url::parse(base_url)
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.eq_ignore_ascii_case("api.anthropic.com"))
        })
        .unwrap_or(false);
    let mut headers = Vec::new();
    if is_anthropic {
        headers.push(("anthropic-version", "2023-06-01"));
    }
    if let Some(session_id) = session_id {
        headers.push(("x-session-id", session_id));
    }
    headers
}

/// Where a provider's model list lives. Almost every OpenAI-compatible host
/// serves it at `{base}/models`; OpenCode's chat base is `/inference/openai/v1`
/// while its model list lives at `/inference/v1/models`.
fn models_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        let host = parsed.host_str().unwrap_or("");
        if host.eq_ignore_ascii_case("opencode.ai")
            && parsed
                .path()
                .trim_end_matches('/')
                .ends_with("/inference/openai/v1")
        {
            let prefix = trimmed.trim_end_matches("/openai/v1");
            return format!("{prefix}/v1/models");
        }
    }
    format!("{trimmed}/models")
}

/// GET {base_url}/models. Returns model ids, sorted for stable UI ordering.
pub async fn list_models(base_url: &str, api_key: &str) -> Result<Vec<ModelInfo>, String> {
    let url = models_url(base_url);
    let mut request = crate::http::api_client()?
        .get(url)
        .bearer_auth(api_key)
        .timeout(std::time::Duration::from_secs(30));
    for (name, value) in provider_headers(base_url, None) {
        request = request.header(name, value);
    }
    let response = request
        .send()
        .await
        .map_err(|err| format!("could not reach provider: {err}"))?;

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(error_from_response(status, body));
    }

    let json: serde_json::Value = response
        .json()
        .await
        .map_err(|err| format!("provider returned invalid JSON: {err}"))?;

    let mut models: Vec<ModelInfo> = json
        .get("data")
        .and_then(|data| data.as_array())
        .map(|entries| {
            entries
                .iter()
                .filter_map(model_id)
                .map(|id| ModelInfo { id: id.to_string() })
                .collect()
        })
        .unwrap_or_default();

    if models.is_empty() {
        // Some local servers return a bare array instead of { data: [...] }.
        if let Some(entries) = json.as_array() {
            models = entries
                .iter()
                .filter_map(model_id)
                .map(|id| ModelInfo { id: id.to_string() })
                .collect();
        }
    }

    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    Ok(models)
}

/// One chat completion request. `session_id` is Alli's existing session UUID;
/// it is sent as `x-session-id` so providers can group turns without generating
/// their own identifiers.
pub struct ChatRequest<'a> {
    pub base_url: &'a str,
    pub api_key: &'a str,
    pub model: &'a str,
    pub session_id: &'a str,
    pub messages: &'a [ChatMessage],
    pub reasoning_effort: Option<&'a str>,
}

/// POST {base_url}/chat/completions with stream=true, invoking `on_chunk` per
/// delta. Setup failures (unreachable, HTTP error) return Err; once the stream is
/// open, the outcome always carries the partial text so callers never lose work.
pub async fn stream_chat(
    request: ChatRequest<'_>,
    cancel: Arc<AtomicBool>,
    mut on_chunk: impl FnMut(StreamChunk) + Send,
) -> Result<StreamOutcome, String> {
    let ChatRequest {
        base_url,
        api_key,
        model,
        session_id,
        messages,
        reasoning_effort,
    } = request;
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "stream": true,
    });
    if let Some(effort) = reasoning_effort.filter(|value| !value.is_empty()) {
        body["reasoning_effort"] = serde_json::Value::String(effort.to_string());
    }

    let mut request = crate::http::api_client()?.post(url).bearer_auth(api_key);
    for (name, value) in provider_headers(base_url, Some(session_id)) {
        request = request.header(name, value);
    }
    let send = request.json(&body).send();

    let response = tokio::select! {
        _ = wait_for_cancel(cancel.clone()) => {
            return Ok(StreamOutcome::Cancelled(String::new()));
        }
        response = send => response.map_err(|err| format!("could not reach provider: {err}"))?,
    };

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(error_from_response(status, body));
    }

    let mut stream = response.bytes_stream();
    let mut decoder = LineDecoder::new();
    let mut full = String::new();
    let mut finished = false;
    let mut failure: Option<String> = None;

    'outer: loop {
        let next = tokio::select! {
            _ = wait_for_cancel(cancel.clone()) => {
                return Ok(StreamOutcome::Cancelled(full));
            }
            next = stream.next() => next,
        };

        let Some(next) = next else {
            break;
        };

        let bytes = match next {
            Ok(bytes) => bytes,
            Err(err) => {
                return Ok(StreamOutcome::Failed {
                    partial: full,
                    message: format!("stream interrupted: {err}"),
                });
            }
        };

        for line in decoder.push(&bytes) {
            match handle_sse_line(&line, &mut full, &mut on_chunk) {
                LineAction::Continue => {}
                LineAction::Done => {
                    finished = true;
                    break 'outer;
                }
                LineAction::Failed(message) => {
                    failure = Some(message);
                    break 'outer;
                }
            }
        }
    }

    if failure.is_none() && !finished {
        // A trailing line may arrive without a final newline.
        for line in decoder.flush() {
            match handle_sse_line(&line, &mut full, &mut on_chunk) {
                LineAction::Continue => {}
                LineAction::Done => finished = true,
                LineAction::Failed(message) => {
                    failure = Some(message);
                    break;
                }
            }
        }
    }

    if let Some(message) = failure {
        return Ok(StreamOutcome::Failed {
            partial: full,
            message,
        });
    }

    if !finished {
        on_chunk(StreamChunk::Done);
    }

    Ok(StreamOutcome::Complete(full))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const TEST_SESSION_ID: &str = "123e4567-e89b-42d3-a456-426614174000";

    fn test_request<'a>(
        base_url: &'a str,
        model: &'a str,
        messages: &'a [ChatMessage],
        reasoning_effort: Option<&'a str>,
    ) -> ChatRequest<'a> {
        ChatRequest {
            base_url,
            api_key: "test-key",
            model,
            session_id: TEST_SESSION_ID,
            messages,
            reasoning_effort,
        }
    }

    #[test]
    fn data_urls_are_redacted_from_error_snippets() {
        let redacted = redact_data_urls(
            r#"bad request: {"content":"data:image/png;base64,AAAA/BBB+CC==","x":1}"#,
        );
        assert!(redacted.contains("[data omitted]"));
        assert!(!redacted.contains("AAAA"));
        assert!(redacted.contains(r#""x":1}"#));

        // Plain text without payloads passes through untouched.
        assert_eq!(redact_data_urls("model not found"), "model not found");
    }

    #[test]
    fn chat_image_debug_never_prints_the_payload() {
        let image = ChatImage {
            mime: "image/png".into(),
            data: "SECRET-BASE64-PAYLOAD".into(),
        };
        let debug = format!("{image:?}");
        assert!(debug.contains("image/png"));
        assert!(debug.contains(&image.data.len().to_string()));
        assert!(!debug.contains("SECRET-BASE64-PAYLOAD"));
    }

    #[test]
    fn chat_message_serializes_text_and_multiple_images_as_parts() {
        let message = ChatMessage {
            role: "user".into(),
            content: "look at these".into(),
            images: vec![
                ChatImage {
                    mime: "image/png".into(),
                    data: "AAAA".into(),
                },
                ChatImage {
                    mime: "image/jpeg".into(),
                    data: "BBBB".into(),
                },
            ],
        };
        let value = serde_json::to_value(&message).unwrap();
        let parts = value["content"].as_array().expect("parts array");
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[0]["text"], "look at these");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        assert_eq!(parts[2]["image_url"]["url"], "data:image/jpeg;base64,BBBB");
    }

    #[test]
    fn chat_message_without_images_keeps_plain_string_content() {
        let message = ChatMessage {
            role: "user".into(),
            content: "hello".into(),
            images: Vec::new(),
        };
        let value = serde_json::to_value(&message).unwrap();
        assert_eq!(value["content"], "hello");
    }

    #[test]
    fn parses_openai_sse_deltas() {
        assert_eq!(
            parse_openai_sse(r#"{"choices":[{"delta":{"content":"Hel"}}]}"#),
            OpenAiSse::Delta("Hel".into())
        );
        assert_eq!(
            parse_openai_sse(r#"{"choices":[{"delta":{}}]}"#),
            OpenAiSse::Ignore
        );
        assert_eq!(parse_openai_sse("[DONE]"), OpenAiSse::Done);
        assert_eq!(parse_openai_sse("not json at all"), OpenAiSse::Ignore);
        assert_eq!(parse_openai_sse(""), OpenAiSse::Ignore);
    }

    #[test]
    fn parses_openai_reasoning_deltas() {
        assert_eq!(
            parse_openai_sse(r#"{"choices":[{"delta":{"reasoning_content":"hmm"}}]}"#),
            OpenAiSse::Reasoning("hmm".into())
        );
        // Answer content wins when a payload carries both.
        assert_eq!(
            parse_openai_sse(
                r#"{"choices":[{"delta":{"reasoning_content":"hmm","content":"Hi"}}]}"#
            ),
            OpenAiSse::Delta("Hi".into())
        );
        assert_eq!(
            parse_openai_sse(r#"{"choices":[{"delta":{"reasoning_content":""}}]}"#),
            OpenAiSse::Ignore
        );
    }

    #[test]
    fn parses_openai_error_payloads() {
        assert_eq!(
            parse_openai_sse(r#"{"error":{"message":"rate limited"}}"#),
            OpenAiSse::Error("rate limited".into())
        );
        assert_eq!(
            parse_openai_sse(r#"{"error":"boom"}"#),
            OpenAiSse::Error("boom".into())
        );
    }

    #[test]
    fn line_decoder_handles_split_multibyte_characters() {
        let mut decoder = LineDecoder::new();
        let bytes = "é".as_bytes();

        assert!(decoder.push(&bytes[..1]).is_empty());
        let lines = decoder.push(&[bytes[1], b'\n']);

        assert_eq!(lines, vec!["é".to_string()]);
    }

    #[test]
    fn line_decoder_flushes_a_trailing_line() {
        let mut decoder = LineDecoder::new();

        assert!(decoder.push(b"data: tail").is_empty());
        assert_eq!(decoder.flush(), vec!["data: tail".to_string()]);
    }

    #[tokio::test]
    async fn lists_models_from_openai_compatible_endpoint() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/v1/models"))
            .and(header("authorization", "Bearer test-key"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                r#"{"data":[{"id":"b-model"},{"id":"a-model"}]}"#,
                "application/json",
            ))
            .mount(&server)
            .await;

        let models = list_models(&format!("{}/v1", server.uri()), "test-key")
            .await
            .unwrap();

        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["a-model", "b-model"]);

        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(
            requests[0].headers.get("x-session-id").is_none(),
            "model listing is not a conversation turn and must not carry a session id"
        );
    }

    #[tokio::test]
    async fn lists_only_chat_models_when_type_is_tagged() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/v1/models"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                r#"{"data":[
                    {"id":"gpt-chat","type":"chat"},
                    {"id":"pic","type":"image"},
                    {"id":"embed","type":"embedding"},
                    {"id":"pick-me","type":"decision"},
                    {"id":"untagged"},
                    {"id":"other-chat","type":"chat"}
                ]}"#,
                "application/json",
            ))
            .mount(&server)
            .await;

        let models = list_models(&format!("{}/v1", server.uri()), "test-key")
            .await
            .unwrap();
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gpt-chat", "other-chat", "untagged"]);
    }

    #[test]
    fn anthropic_compatibility_requests_carry_the_version_header() {
        assert_eq!(
            provider_headers("https://api.anthropic.com/v1", None),
            vec![("anthropic-version", "2023-06-01")]
        );
        assert!(provider_headers("https://api.openai.com/v1", None).is_empty());
        assert!(provider_headers("not a url", None).is_empty());
    }

    #[test]
    fn resolves_model_list_urls_per_provider() {
        assert_eq!(
            models_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_url("https://opencode.ai/inference/openai/v1"),
            "https://opencode.ai/inference/v1/models"
        );
        assert_eq!(
            models_url("https://api.deepseek.com"),
            "https://api.deepseek.com/models"
        );
    }

    #[test]
    fn session_header_is_provider_neutral() {
        let session_id = "123e4567-e89b-42d3-a456-426614174000";
        assert_eq!(
            provider_headers("https://api.commandcode.ai/provider/v1", Some(session_id)),
            vec![("x-session-id", session_id)]
        );
        assert_eq!(
            provider_headers("https://api.openai.com/v1", Some(session_id)),
            vec![("x-session-id", session_id)]
        );
        assert_eq!(
            provider_headers("https://api.anthropic.com/v1", Some(session_id)),
            vec![
                ("anthropic-version", "2023-06-01"),
                ("x-session-id", session_id)
            ]
        );
    }

    #[tokio::test]
    async fn chat_requests_carry_the_alli_session_id_header() {
        let server = MockServer::start().await;
        let session_id = "123e4567-e89b-42d3-a456-426614174000";
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw("data: [DONE]\n\n", "text/event-stream"),
            )
            .mount(&server)
            .await;

        for _ in 0..2 {
            let outcome = stream_chat(
                ChatRequest {
                    base_url: &format!("{}/v1", server.uri()),
                    api_key: "test-key",
                    model: "test-model",
                    session_id,
                    messages: &[],
                    reasoning_effort: None,
                },
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(outcome, StreamOutcome::Complete(String::new()));
        }

        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 2);
        for request in requests {
            assert_eq!(
                request
                    .headers
                    .get("x-session-id")
                    .and_then(|value| value.to_str().ok()),
                Some(session_id)
            );
            assert!(
                request.headers.get("commandcode-session-id").is_none(),
                "session identity must use only the common header"
            );
        }
    }

    #[tokio::test]
    async fn streams_chat_deltas_and_returns_full_text() {
        let server = MockServer::start().await;
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n\
                    data: [DONE]\n\n";
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
            .mount(&server)
            .await;

        let mut chunks = Vec::new();
        let outcome = stream_chat(
            test_request(
                &format!("{}/v1", server.uri()),
                "test-model",
                &[ChatMessage {
                    role: "user".into(),
                    content: "hi".into(),
                    images: Vec::new(),
                }],
                None,
            ),
            Arc::new(AtomicBool::new(false)),
            |chunk| chunks.push(chunk),
        )
        .await
        .unwrap();

        assert_eq!(outcome, StreamOutcome::Complete("Hello".into()));
        assert_eq!(
            chunks,
            vec![
                StreamChunk::Delta("Hel".into()),
                StreamChunk::Delta("lo".into()),
                StreamChunk::Done
            ]
        );
    }

    #[tokio::test]
    async fn streams_reasoning_separately_from_the_answer() {
        let server = MockServer::start().await;
        let body = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think \"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hard\"}}]}\n\n\
                    data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}\n\n\
                    data: [DONE]\n\n";
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
            .mount(&server)
            .await;

        let mut chunks = Vec::new();
        let outcome = stream_chat(
            test_request(
                &format!("{}/v1", server.uri()),
                "test-model",
                &[ChatMessage {
                    role: "user".into(),
                    content: "hi".into(),
                    images: Vec::new(),
                }],
                None,
            ),
            Arc::new(AtomicBool::new(false)),
            |chunk| chunks.push(chunk),
        )
        .await
        .unwrap();

        // Reasoning never leaks into the persisted answer text.
        assert_eq!(outcome, StreamOutcome::Complete("Hello".into()));
        assert_eq!(
            chunks,
            vec![
                StreamChunk::Reasoning("think ".into()),
                StreamChunk::Reasoning("hard".into()),
                StreamChunk::Delta("Hello".into()),
                StreamChunk::Done
            ]
        );
    }

    #[tokio::test]
    async fn sends_reasoning_effort_only_when_requested() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .and(body_partial_json(
                serde_json::json!({ "reasoning_effort": "medium" }),
            ))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw("data: [DONE]\n\n", "text/event-stream"),
            )
            .mount(&server)
            .await;

        let outcome = stream_chat(
            test_request(
                &format!("{}/v1", server.uri()),
                "test-model",
                &[],
                Some("medium"),
            ),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(outcome, StreamOutcome::Complete(String::new()));

        let server2 = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw("data: [DONE]\n\n", "text/event-stream"),
            )
            .mount(&server2)
            .await;
        stream_chat(
            test_request(&format!("{}/v1", server2.uri()), "test-model", &[], None),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap();

        let requests = server2.received_requests().await.unwrap();
        let sent: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
        assert!(
            sent.get("reasoning_effort").is_none(),
            "no effort requested must mean no field sent: {sent}"
        );
    }

    #[tokio::test]
    async fn mid_stream_error_payload_fails_with_partial_text() {
        let server = MockServer::start().await;
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n\
                    data: {\"error\":{\"message\":\"rate limited\"}}\n\n";
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
            .mount(&server)
            .await;

        let outcome = stream_chat(
            test_request(&format!("{}/v1", server.uri()), "test-model", &[], None),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap();

        match outcome {
            StreamOutcome::Failed { partial, message } => {
                assert_eq!(partial, "Hel");
                assert!(message.contains("rate limited"), "message: {message}");
            }
            other => panic!("expected Failed, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn pre_cancelled_stream_returns_cancelled_immediately() {
        let server = MockServer::start().await;
        // Never responds within the test's patience; cancellation must not wait for it.
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(std::time::Duration::from_secs(30))
                    .set_body_raw("data: [DONE]\n\n", "text/event-stream"),
            )
            .mount(&server)
            .await;

        let cancel = Arc::new(AtomicBool::new(true));
        let started = std::time::Instant::now();
        let outcome = stream_chat(
            test_request(&format!("{}/v1", server.uri()), "test-model", &[], None),
            cancel,
            |_| {},
        )
        .await
        .unwrap();

        assert!(matches!(outcome, StreamOutcome::Cancelled(_)));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "cancellation must be observable without waiting for the provider"
        );
    }

    #[tokio::test]
    async fn reports_http_errors_with_status_and_body() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .respond_with(
                ResponseTemplate::new(401)
                    .set_body_raw(r#"{"error":{"message":"bad key"}}"#, "application/json"),
            )
            .mount(&server)
            .await;

        let err = stream_chat(
            ChatRequest {
                base_url: &format!("{}/v1", server.uri()),
                api_key: "nope",
                model: "test-model",
                session_id: TEST_SESSION_ID,
                messages: &[],
                reasoning_effort: None,
            },
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(err.contains("401"), "error should carry the status: {err}");
        assert!(
            err.contains("bad key"),
            "error should carry the body: {err}"
        );
    }

    /// Shared credentials for the ignored live tests. Reads the key at runtime;
    /// never prints or stores it.
    fn live_credentials() -> (String, String) {
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        let auth_path = std::env::var("COMMANDCODE_AUTH")
            .unwrap_or_else(|_| format!("{home}/.commandcode/auth.json"));
        let raw = std::fs::read_to_string(&auth_path)
            .unwrap_or_else(|err| panic!("could not read {auth_path}: {err}"));
        let json: serde_json::Value = serde_json::from_str(&raw).expect("auth.json is not JSON");
        let key = json
            .get("apiKey")
            .and_then(|value| value.as_str())
            .expect("auth.json has no apiKey")
            .to_string();
        let base = std::env::var("COMMANDCODE_API_BASE")
            .unwrap_or_else(|_| "https://api.commandcode.ai/provider/v1".to_string());
        (base, key)
    }

    /// Live smoke test against the CommandCode API (or any OpenAI-compatible
    /// endpoint). Ignored by default; run manually:
    ///   cargo test live_provider_smoke -- --ignored --nocapture
    /// Reads the key at runtime from `~/.commandcode/auth.json`; never logs it.
    #[tokio::test]
    #[ignore = "live network call; run manually with --ignored"]
    async fn live_provider_smoke() {
        let (base, key) = live_credentials();

        let models = list_models(&base, &key)
            .await
            .expect("model listing failed");
        eprintln!("live: {} models available", models.len());
        assert!(!models.is_empty());

        let outcome = stream_chat(
            ChatRequest {
                base_url: &base,
                api_key: &key,
                model: "deepseek/deepseek-v4.1-flash",
                session_id: TEST_SESSION_ID,
                messages: &[ChatMessage {
                    role: "user".into(),
                    content: "Reply with exactly: pong".into(),
                    images: Vec::new(),
                }],
                reasoning_effort: None,
            },
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .expect("streaming failed");

        match outcome {
            StreamOutcome::Complete(text) => {
                eprintln!("live: reply was {} chars", text.len());
                assert!(!text.trim().is_empty());
            }
            other => panic!("unexpected streaming outcome: {other:?}"),
        }
    }

    /// Live directive smoke (deepseek only — cheap-model rule): builds the real
    /// system prompt shape (persona + capture + skills catalog + search) and
    /// shows exactly how the model emits the directives. Ignored by default.
    ///   cargo test live_directive_smoke -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "live network call; run manually with --ignored"]
    async fn live_directive_smoke() {
        let (base, key) = live_credentials();

        let mut system = crate::persona::system_prompt(None, &[]);
        system.push_str(crate::persona::capture_directive(
            crate::persona::ScreenAwareness::Ask,
        ));
        system.push_str(&crate::skills::skills_directive(&[
            (
                "Summarize".to_string(),
                "Condense text into key points.".to_string(),
            ),
            (
                "Explain simply".to_string(),
                "Explain in plain language.".to_string(),
            ),
        ]));
        system.push_str(&crate::search::search_directive("Brave"));

        let run = |prompt: String| {
            let (base, key, system) = (base.clone(), key.clone(), system.clone());
            async move {
                stream_chat(
                    ChatRequest {
                        base_url: &base,
                        api_key: &key,
                        model: "deepseek/deepseek-v4.1-flash",
                        session_id: TEST_SESSION_ID,
                        messages: &[
                            ChatMessage {
                                role: "system".into(),
                                content: system,
                                images: Vec::new(),
                            },
                            ChatMessage {
                                role: "user".into(),
                                content: prompt,
                                images: Vec::new(),
                            },
                        ],
                        reasoning_effort: None,
                    },
                    Arc::new(AtomicBool::new(false)),
                    |_| {},
                )
                .await
                .expect("streaming failed")
            }
        };

        // 1. Skill use.
        let outcome = run(
            "Use the Summarize skill on this: 'Rust 1.92 ships a faster compiler and new lints; \
             the release also updates Cargo and docs.'"
                .into(),
        )
        .await;
        if let StreamOutcome::Complete(text) = outcome {
            let tail: String = text
                .chars()
                .rev()
                .take(260)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            eprintln!("live: skill reply tail =====\n{tail}\n=====");
            let (clean, requested) = crate::skills::extract_skill_request(&text);
            eprintln!(
                "live: skill extract => requested={requested:?}, clean tail={:?}",
                clean
                    .chars()
                    .rev()
                    .take(60)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect::<String>()
            );
        }

        // 2. Web search need.
        let outcome = run("What were the top tech news headlines today? If you would search, do what the app instructs.".into()).await;
        if let StreamOutcome::Complete(text) = outcome {
            let tail: String = text
                .chars()
                .rev()
                .take(260)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            eprintln!("live: search reply tail =====\n{tail}\n=====");
            let (_, query) = crate::search::extract_search_request(&text);
            eprintln!("live: search extract => query={query:?}");
        }
    }

    /// Live reasoning smoke (deepseek only — cheap-model rule). Ignored by
    /// default; run manually with `--ignored --nocapture`.
    #[tokio::test]
    #[ignore = "live network call; run manually with --ignored"]
    async fn live_reasoning_smoke() {
        let (base, key) = live_credentials();

        let mut reasoning_chunks = 0usize;
        let mut reasoning = String::new();
        let outcome = stream_chat(
            ChatRequest {
                base_url: &base,
                api_key: &key,
                model: "deepseek/deepseek-v4.1-flash",
                session_id: TEST_SESSION_ID,
                messages: &[ChatMessage {
                    role: "user".into(),
                    content: "What is 17*23? Think briefly, then answer.".into(),
                    images: Vec::new(),
                }],
                reasoning_effort: Some("low"),
            },
            Arc::new(AtomicBool::new(false)),
            |chunk| {
                if let StreamChunk::Reasoning(text) = chunk {
                    reasoning_chunks += 1;
                    reasoning.push_str(&text);
                }
            },
        )
        .await
        .expect("reasoning stream failed");

        match outcome {
            StreamOutcome::Complete(text) => {
                eprintln!(
                    "live: reasoning {} chunks/{} chars; answer {} chars",
                    reasoning_chunks,
                    reasoning.len(),
                    text.len()
                );
                assert!(reasoning_chunks > 0, "provider emitted no reasoning chunks");
                assert!(!text.trim().is_empty());
            }
            other => panic!("unexpected streaming outcome: {other:?}"),
        }
    }
}
