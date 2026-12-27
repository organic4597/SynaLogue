//! Signed requests to the registry service. Errors never carry a URL: the path
//! of a registration is itself a secret.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use argon2::password_hash::rand_core::{OsRng, RngCore};
use ed25519_dalek::SigningKey;
use reqwest::{Method, header};
use serde_json::Value;

use super::sign::{self, RequestClaims};

/// Longest answer read: 500 account states fit many times over.
const MAX_ANSWER: usize = 1024 * 1024;

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

pub(crate) fn random_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    sign::b64(&bytes)
}

#[derive(Debug)]
pub(crate) enum Failure {
    /// No answer, or one that cannot be read.
    Unreachable(String),
    Refused {
        code: String,
        message: String,
        retry_after: Option<u64>,
        /// The registry's clock, to compare with ours.
        time: Option<i64>,
    },
}

impl Failure {
    pub(crate) fn code(&self) -> &str {
        match self {
            Failure::Unreachable(_) => "unreachable",
            Failure::Refused { code, .. } => code,
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Unreachable(why) => write!(f, "중앙 서버에 연결하지 못했습니다 ({why})."),
            Failure::Refused {
                message,
                code,
                time,
                ..
            } => {
                write!(f, "{message} [{code}]")?;
                if let Some(theirs) = time
                    && code == "expired"
                {
                    write!(
                        f,
                        " 이 서버의 시계가 {}초 어긋나 있습니다. 시간 동기화(NTP)를 확인하세요.",
                        now() - theirs
                    )?;
                }
                Ok(())
            }
        }
    }
}

/// `https` only, except a loopback address used for tests and development.
pub(crate) fn check_url(raw: &str) -> Result<String, &'static str> {
    let url = raw.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(url).map_err(|_| "주소 형식이 올바르지 않습니다.")?;
    let loopback = parsed.scheme() == "http" && parsed.host_str() == Some("127.0.0.1");
    if parsed.scheme() != "https" && !loopback {
        return Err("주소는 https:// 로 시작해야 합니다.");
    }
    if parsed.path() != "/" || parsed.query().is_some() || !parsed.username().is_empty() {
        return Err("주소에는 경로를 붙이지 않습니다.");
    }
    Ok(url.to_string())
}

pub(crate) fn http() -> Result<reqwest::Client, Failure> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .user_agent("SynaLogue-server")
        .build()
        .map_err(|e| Failure::Unreachable(e.without_url().to_string()))
}

#[derive(Clone)]
pub(crate) struct Registry {
    url: String,
    /// The server ID; `None` for the requests made before there is one.
    server_id: Option<String>,
    key: SigningKey,
}

impl Registry {
    pub(crate) fn new(url: &str, server_id: Option<&str>, key: SigningKey) -> Self {
        Self {
            url: url.to_string(),
            server_id: server_id.map(str::to_string),
            key,
        }
    }

    pub(crate) async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, Failure> {
        let bytes = body.map(|b| b.to_string().into_bytes()).unwrap_or_default();
        let iss = match &self.server_id {
            Some(id) => id.clone(),
            None => format!("key:{}", sign::public_key(&self.key)),
        };
        let iat = now();
        let jti = random_token();
        let token = sign::request_token(
            &self.key,
            &RequestClaims {
                iss: &iss,
                aud: &self.url,
                htm: method.as_str(),
                htu: path,
                bsh: &sign::body_hash(&bytes),
                iat,
                exp: iat + 60,
                jti: &jti,
            },
        );
        let mut request = http()?
            .request(method, format!("{}{path}", self.url))
            .bearer_auth(token);
        if body.is_some() {
            request = request
                .header(header::CONTENT_TYPE, "application/json")
                .body(bytes);
        }
        let mut answer = request
            .send()
            .await
            .map_err(|e| Failure::Unreachable(e.without_url().to_string()))?;
        let status = answer.status();
        let retry_after = answer
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok());
        let mut read = Vec::new();
        while let Some(chunk) = answer
            .chunk()
            .await
            .map_err(|e| Failure::Unreachable(e.without_url().to_string()))?
        {
            if read.len() + chunk.len() > MAX_ANSWER {
                return Err(Failure::Unreachable("answer too large".into()));
            }
            read.extend_from_slice(&chunk);
        }
        let value: Value = if read.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&read).unwrap_or(Value::Null)
        };
        if status.is_success() {
            return Ok(value);
        }
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
        Err(Failure::Refused {
            code: text("error").unwrap_or_else(|| format!("http_{}", status.as_u16())),
            message: text("message")
                .unwrap_or_else(|| "중앙 서버가 요청을 처리하지 못했습니다.".into()),
            retry_after,
            time: value.get("time").and_then(Value::as_i64),
        })
    }
}
