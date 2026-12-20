use axum::http::header;
use serde::Deserialize;
use std::fmt;
use std::sync::OnceLock;

use crate::platform::{Error, bad};

use super::config::{
    GITHUB_EMAILS_URL, GITHUB_TOKEN_URL, GITHUB_USER_URL, GOOGLE_TOKEN_URL, GOOGLE_USERINFO_URL,
    HTTP_CONNECT_TIMEOUT, HTTP_TIMEOUT, OAUTH_USER_AGENT, OAuthConfig, Provider,
    ProviderCredentials,
};
use super::security::{normalize_optional_str, sanitize_optional_display_name, validate_email};

static HTTP_CLIENT: OnceLock<Result<reqwest::Client, ()>> = OnceLock::new();

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct VerifiedProfile {
    pub(super) provider: Provider,
    pub(super) subject: String,
    pub(super) email: String,
    pub(super) name: Option<String>,
    pub(super) login_hint: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct GoogleTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
}

impl fmt::Debug for GoogleTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GoogleTokenResponse")
            .field("has_access_token", &self.access_token.is_some())
            .finish()
    }
}

#[derive(Deserialize)]
pub(super) struct GoogleUserInfo {
    #[serde(default)]
    pub(super) sub: String,
    #[serde(default)]
    pub(super) email: Option<String>,
    #[serde(default)]
    pub(super) email_verified: Option<bool>,
    #[serde(default)]
    pub(super) name: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct GitHubTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

impl fmt::Debug for GitHubTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitHubTokenResponse")
            .field("has_access_token", &self.access_token.is_some())
            .field("error", &self.error)
            .finish()
    }
}

#[derive(Deserialize)]
pub(super) struct GitHubUser {
    pub(super) id: u64,
    #[serde(default)]
    pub(super) login: String,
    #[serde(default)]
    pub(super) name: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct GitHubEmail {
    pub(super) email: String,
    pub(super) primary: bool,
    pub(super) verified: bool,
}

pub(super) async fn exchange_google(
    config: &OAuthConfig,
    creds: &ProviderCredentials,
    code: &str,
    code_verifier: &str,
) -> Result<VerifiedProfile, Error> {
    let client = http_client()?;
    let redirect_uri = config.redirect_uri(Provider::Google);

    let token_res = client
        .post(GOOGLE_TOKEN_URL)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("code", code),
            ("client_id", creds.client_id.as_str()),
            ("client_secret", creds.client_secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|_| bad("Google 인증 서버와 통신하지 못했습니다."))?;

    if !token_res.status().is_success() {
        return Err(bad("Google 인증 토큰 교환에 실패했습니다."));
    }

    let token_body: GoogleTokenResponse = token_res
        .json()
        .await
        .map_err(|_| bad("Google 토큰 응답을 해석하지 못했습니다."))?;

    let access_token = token_body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("Google 액세스 토큰을 받지 못했습니다."))?;

    let info_res = client
        .get(GOOGLE_USERINFO_URL)
        .header(header::ACCEPT, "application/json")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("Google 사용자 정보를 가져오지 못했습니다."))?;

    if !info_res.status().is_success() {
        return Err(bad("Google 사용자 정보 조회에 실패했습니다."));
    }

    let userinfo: GoogleUserInfo = info_res
        .json()
        .await
        .map_err(|_| bad("Google 사용자 정보 응답을 해석하지 못했습니다."))?;

    verify_google_userinfo(userinfo)
}

pub(super) async fn exchange_github(
    config: &OAuthConfig,
    creds: &ProviderCredentials,
    code: &str,
    code_verifier: &str,
) -> Result<VerifiedProfile, Error> {
    let client = http_client()?;
    let redirect_uri = config.redirect_uri(Provider::Github);

    let token_res = client
        .post(GITHUB_TOKEN_URL)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("code", code),
            ("client_id", creds.client_id.as_str()),
            ("client_secret", creds.client_secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|_| bad("GitHub 인증 서버와 통신하지 못했습니다."))?;

    if !token_res.status().is_success() {
        return Err(bad("GitHub 인증 토큰 교환에 실패했습니다."));
    }

    let token_body: GitHubTokenResponse = token_res
        .json()
        .await
        .map_err(|_| bad("GitHub 토큰 응답을 해석하지 못했습니다."))?;

    if token_body.error.is_some() {
        return Err(bad("GitHub 인증 토큰 교환이 거부되었습니다."));
    }

    let access_token = token_body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("GitHub 액세스 토큰을 받지 못했습니다."))?;

    let user_res = client
        .get(GITHUB_USER_URL)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("GitHub 사용자 정보를 가져오지 못했습니다."))?;

    if !user_res.status().is_success() {
        return Err(bad("GitHub 사용자 정보 조회에 실패했습니다."));
    }

    let user: GitHubUser = user_res
        .json()
        .await
        .map_err(|_| bad("GitHub 사용자 정보 응답을 해석하지 못했습니다."))?;

    let emails_res = client
        .get(GITHUB_EMAILS_URL)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("GitHub 이메일 정보를 가져오지 못했습니다."))?;

    if !emails_res.status().is_success() {
        return Err(bad("GitHub 이메일 정보 조회에 실패했습니다."));
    }

    let emails: Vec<GitHubEmail> = emails_res
        .json()
        .await
        .map_err(|_| bad("GitHub 이메일 응답을 해석하지 못했습니다."))?;

    verify_github_profile(user, emails)
}

fn http_client() -> Result<&'static reqwest::Client, Error> {
    let result = HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(OAUTH_USER_AGENT)
            .build()
            .map_err(|_| ())
    });

    result
        .as_ref()
        .map_err(|_| bad("OAuth HTTP 클라이언트를 초기화하지 못했습니다."))
}

pub(super) fn verify_google_userinfo(info: GoogleUserInfo) -> Result<VerifiedProfile, Error> {
    let subject = info.sub.trim();
    if subject.is_empty() || subject.len() > 255 || subject.chars().any(char::is_control) {
        return Err(bad("Google 계정 식별자가 유효하지 않습니다."));
    }

    if info.email_verified != Some(true) {
        return Err(bad(
            "이메일 인증이 완료된 Google 계정만 사용할 수 있습니다.",
        ));
    }

    let raw_email = info
        .email
        .as_deref()
        .ok_or_else(|| bad("Google 계정에서 이메일 정보를 찾을 수 없습니다."))?;
    let email = validate_email(raw_email)?;
    let name = sanitize_optional_display_name(info.name.as_deref());

    Ok(VerifiedProfile {
        provider: Provider::Google,
        subject: subject.to_string(),
        email,
        name,
        login_hint: None,
    })
}

pub(super) fn verify_github_profile(
    user: GitHubUser,
    emails: Vec<GitHubEmail>,
) -> Result<VerifiedProfile, Error> {
    if user.id == 0 {
        return Err(bad("GitHub 계정 식별자가 유효하지 않습니다."));
    }

    let primary_verified = emails
        .into_iter()
        .find(|e| e.primary && e.verified)
        .ok_or_else(|| bad("인증된 기본 이메일이 설정된 GitHub 계정만 사용할 수 있습니다."))?;

    let email = validate_email(&primary_verified.email)?;
    let name = sanitize_optional_display_name(user.name.as_deref());
    let login_hint = normalize_optional_str(Some(user.login));

    Ok(VerifiedProfile {
        provider: Provider::Github,
        subject: user.id.to_string(),
        email,
        name,
        login_hint,
    })
}
