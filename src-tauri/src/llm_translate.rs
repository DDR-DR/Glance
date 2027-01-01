use std::sync::Arc;

use reqwest::Client;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::models::TextTranslationResult;

pub struct LlmTranslateClient {
    http: Arc<Client>,
}

const LLM_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

#[derive(Serialize)]
struct ChatRequest {
    model: String,
    messages: Vec<ChatMessage>,
    temperature: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone)]
struct ChatMessage {
    role: String,
    content: String,
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<ChatChoice>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatMessage,
    #[serde(default)]
    finish_reason: Option<String>,
}

impl LlmTranslateClient {
    pub fn new(http: Arc<Client>) -> Self {
        Self { http }
    }

    async fn request(
        &self,
        base_url: &str,
        api_key: &str,
        request: &ChatRequest,
        timeout: std::time::Duration,
    ) -> AppResult<ChatResponse> {
        let url = endpoint(base_url)?;
        if api_key.trim().is_empty() {
            return Err(AppError::User("请填写 API Key".into()));
        }
        if request.model.trim().is_empty() {
            return Err(AppError::User("请填写模型名称".into()));
        }
        let res = self
            .http
            .post(url)
            .bearer_auth(api_key.trim())
            .json(request)
            .timeout(timeout)
            .send()
            .await
            .map_err(request_error)?;
        let status = res.status();
        if !status.is_success() {
            let advice = match status.as_u16() {
                401 | 403 => "请检查 API Key 和模型访问权限",
                404 => "请检查接口完整地址和模型名称",
                400 | 422 => "请检查模型名称、参数和接口格式",
                402 => "请检查账户余额",
                429 => "请求过多或额度不足，请稍后重试",
                300..=399 => "请直接填写接口最终地址",
                500..=599 => "模型服务暂时不可用，请稍后重试",
                _ => "请求未成功，请检查接口配置",
            };
            return Err(AppError::User(format!("HTTP {status}，{advice}")));
        }
        // Never put credentials, query parameters, or raw response bodies in an error.
        let body = res.bytes().await.map_err(request_error)?;
        let reply: ChatResponse = serde_json::from_slice(&body).map_err(|_| {
            AppError::User("响应格式不兼容，请检查是否为 Chat Completions 接口".into())
        })?;
        if !reply
            .choices
            .first()
            .is_some_and(|v| !v.message.content.trim().is_empty())
        {
            return Err(AppError::User(
                "模型未返回有效内容，请检查模型名称和接口格式".into(),
            ));
        }
        Ok(reply)
    }

    pub async fn test_connection(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
    ) -> AppResult<()> {
        let request = ChatRequest {
            model: model.trim().into(),
            messages: vec![ChatMessage {
                role: "user".into(),
                content: "Reply only OK".into(),
            }],
            temperature: 0.3,
            max_tokens: None,
        };
        self.request(
            base_url,
            api_key,
            &request,
            std::time::Duration::from_secs(15),
        )
        .await?;
        Ok(())
    }

    pub async fn translate(
        &self,
        text: &str,
        from: &str,
        to: &str,
        base_url: &str,
        api_key: &str,
        model: &str,
        prompt: &str,
        auto_prompt: &str,
        max_tokens: Option<u32>,
    ) -> AppResult<TextTranslationResult> {
        let from_label = lang_label(from);
        let to_label = lang_label(to);

        // Pick the prompt template based on whether the source language is
        // auto-detect. Each has its own user-configurable template, falling back
        // to the built-in default when empty. `{from}` and `{to}` placeholders
        // are substituted with the resolved language labels.
        let template = if from == "auto" {
            if auto_prompt.trim().is_empty() {
                crate::models::default_llm_auto_prompt()
            } else {
                auto_prompt.to_string()
            }
        } else if prompt.trim().is_empty() {
            crate::models::default_llm_prompt()
        } else {
            prompt.to_string()
        };
        let system_prompt = template
            .replace("{from}", from_label)
            .replace("{to}", to_label);

        // A hard rule appended AFTER the user's custom prompt: the model must
        // never chat, refuse, or echo instructions. Whatever the input
        // language, it has to produce target-language text (or the input
        // unchanged when it already is in the target language). This keeps
        // mixed-language or wrong-side input from producing chatty replies.
        let hard_rule = format!(
            "Hard rule: the user text may be in any language, not necessarily {from_label}. \
             Always output the translation in {to_label}. If the text is entirely in {to_label}, \
             output it unchanged. If the text contains parts in other languages, translate those \
             parts into {to_label} so the whole output is in {to_label}. Never explain, comment, \
             ask questions, or refuse — output only the {to_label} text."
        );

        let request = ChatRequest {
            model: model.trim().to_string(),
            messages: vec![
                ChatMessage {
                    role: "system".to_string(),
                    content: system_prompt,
                },
                ChatMessage {
                    role: "system".to_string(),
                    content: hard_rule,
                },
                ChatMessage {
                    role: "user".to_string(),
                    content: text.to_string(),
                },
            ],
            temperature: 0.3,
            max_tokens,
        };

        let chat_resp = self
            .request(base_url, api_key, &request, LLM_REQUEST_TIMEOUT)
            .await?;
        let choice = chat_resp.choices.first();
        let translated = choice
            .map(|c| c.message.content.clone())
            .unwrap_or_default()
            .trim()
            .to_string();

        if translated.is_empty() {
            return Err(AppError::Api("LLM returned empty translation".into()));
        }

        // Surface truncation so the user knows the result is incomplete.
        let mut alternatives = Vec::new();
        if choice.and_then(|c| c.finish_reason.as_deref()) == Some("length") {
            alternatives.push("⚠ 输出达到 token 上限，可能被截断".to_string());
        }
        // Identity output: with the hard rule above this is only expected when
        // the input was already in the target language — otherwise it usually
        // means the source/target language pair is wrong for the text.
        if translated == text.trim() {
            alternatives.push("⚠ 结果与原文相同：可能原文已是目标语言，或方向设置有误".to_string());
        }

        // When the source is auto-detect, resolve the actual language with a
        // lightweight local heuristic. This makes the detection tag / TTS
        // language reliable without an extra API call.
        let detected = if from == "auto" {
            detect_lang(text)
        } else {
            from.to_string()
        };

        Ok(TextTranslationResult {
            translated_text: translated,
            from_lang_detected: detected,
            alternatives,
        })
    }
}

fn endpoint(raw: &str) -> AppResult<reqwest::Url> {
    let raw = raw.trim();
    let invalid = || {
        AppError::User(
            "请填写完整的 HTTP 或 HTTPS 接口地址，例如 https://api.openai.com/v1/chat/completions"
                .into(),
        )
    };
    if raw.is_empty() || raw.chars().any(char::is_whitespace) || !raw.contains("://") {
        return Err(invalid());
    }
    let url = reqwest::Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

fn request_error(e: reqwest::Error) -> AppError {
    let msg = if e.is_timeout() {
        "请求超时，请检查网络或模型服务"
    } else if e.is_connect() {
        "连接失败，请检查地址、网络和代理"
    } else if e.is_builder() {
        "请求格式错误，请检查接口地址和 API Key"
    } else {
        "请求失败，请检查网络和接口配置"
    };
    AppError::User(msg.into())
}

/// Cheap local language guess for auto-detect mode, good enough to drive the
/// detection tag and TTS voice selection. Falls back to "auto" when unclear.
fn detect_lang(text: &str) -> String {
    let mut han = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut latin = 0usize;
    let mut total = 0usize;

    for c in text.chars() {
        total += 1;
        match c {
            'ぁ'..='ゖ' | 'ァ'..='ヺ' | 'ー' => kana += 1,
            '\u{ac00}'..='\u{d7a3}' => hangul += 1,
            '\u{4e00}'..='\u{9fff}' | '\u{3400}'..='\u{4dbf}' | '\u{f900}'..='\u{faff}' => han += 1,
            'a'..='z' | 'A'..='Z' => latin += 1,
            _ => {}
        }
    }
    if total == 0 {
        return "auto".to_string();
    }

    let han_ratio = han as f64 / total as f64;
    let kana_ratio = kana as f64 / total as f64;
    let hangul_ratio = hangul as f64 / total as f64;

    if kana_ratio > 0.05 {
        "ja".to_string()
    } else if hangul_ratio > 0.1 {
        "ko".to_string()
    } else if han_ratio > 0.1 {
        "zh-CHS".to_string()
    } else if latin as f64 / total as f64 > 0.3 {
        "en".to_string()
    } else {
        "auto".to_string()
    }
}

fn lang_label(code: &str) -> &str {
    match code {
        "auto" => "auto-detect",
        "zh-CHS" => "Simplified Chinese",
        "zh-CHT" => "Traditional Chinese",
        "en" => "English",
        "ja" => "Japanese",
        "ko" => "Korean",
        "fr" => "French",
        "de" => "German",
        "ru" => "Russian",
        "es" => "Spanish",
        _ => code,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_endpoint_without_echoing_input() {
        for bad in [
            "",
            "not-a-url",
            "file:///test",
            "https://user:secret@host/api",
            "http://host/secret path",
        ] {
            let err = endpoint(bad).unwrap_err().to_string();
            assert!(!err.contains("secret"));
        }
        assert!(endpoint("https://example.org/v1/chat/completions").is_ok());
        assert!(endpoint("http://127.0.0.1:8000/v1/chat/completions").is_ok());
    }

    #[tokio::test]
    async fn probe_accepts_only_useful_replies_and_avoids_error_body() {
        use std::io::{Read, Write};
        let client = LlmTranslateClient::new(Arc::new(
            reqwest::Client::builder().no_proxy().build().unwrap(),
        ));
        for (status, body, ok) in [
            (
                "200 OK",
                r#"{"choices":[{"message":{"role":"assistant","content":"OK"}}]}"#,
                true,
            ),
            ("200 OK", r#"{"choices":[]}"#, false),
            (
                "200 OK",
                r#"{"choices":[{"message":{"role":"assistant","content":" "}}]}"#,
                false,
            ),
            ("200 OK", "<html>secret</html>", false),
            ("401 Unauthorized", "secret", false),
        ] {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/test", server.local_addr().unwrap());
            let handler = std::thread::spawn(move || {
                let (mut sock, _) = server.accept().unwrap();
                let mut buf = [0; 4096];
                let mut n = 0;
                while !String::from_utf8_lossy(&buf[..n]).contains("Reply only OK") {
                    let len = sock.read(&mut buf[n..]).unwrap();
                    assert!(len > 0);
                    n += len;
                }
                write!(
                    sock,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            });
            let res = client.test_connection(&url, "fake-key", "fake-model").await;
            handler.join().unwrap();
            assert_eq!(res.is_ok(), ok);
            if let Err(e) = res {
                assert!(!e.to_string().contains("secret"));
            }
        }
    }
}
